import express, { type Router } from 'express';
import { z } from 'zod';

import { isoTime, type Db } from './db.ts';
import { ApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';
import type { Sessions } from './session.ts';
import type { VideoStorage } from './storage.ts';

const PAGE_SIZE = 20;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CURSOR = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f-]{36})$/i;

export const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export function requireId(value: unknown): string {
  if (!isId(value)) throw new ApiError('invalid', 'Please check the values and try again.');
  return value;
}

// The names on the right are the ones in the app's types. Author IDs are deliberately not among them.
// CONTENT is for videos only: every query with it must also say kind = 'video'.
const content = (transcript: string) => `id, topic, is_sample as "isSample", title, caption, synopsis, ${transcript}, source,
  youtube_id as "youtubeId", video_path as "videoPath",
  visibility, like_count as "likeCount", share_count as "shareCount", view_count as "viewCount", comment_count as "commentCount",
  ${isoTime('created_at')} as "createdAt", ${isoTime('published_at')} as "publishedAt"`;
export const CONTENT = content('transcript');
/** For pages that show many cards at once: transcripts can be very long, and only the video's own page shows them. */
export const CONTENT_CARD = content("'' as transcript");
export const COMMENT = `id, content_id as "contentId", author_name as "authorName", false as "isGuest", is_mine as "isMine",
  body, hidden, ${isoTime('created_at')} as "createdAt"`;

export function parseCursor(cursor: unknown): [string | null, string | null] {
  if (cursor === undefined || cursor === '') return [null, null];
  const match = typeof cursor === 'string' ? CURSOR.exec(cursor) : null;
  if (!match || !isId(match[2])) throw new ApiError('invalid', 'This page could not be loaded. Please start again.');
  return [match[1]!, match[2]];
}

export const PAGE_LIMIT = PAGE_SIZE + 1;
/** Rows were fetched with one extra, which only tells whether there is a next page. */
export function toPage<R extends { id: string }>(rows: R[], time: keyof R, size = PAGE_SIZE) {
  const items = rows.slice(0, size);
  const last = items.at(-1);
  return { items, nextCursor: last && rows.length > size ? `${String(last[time])}|${last.id}` : null };
}

export async function listContent(db: Db, order: 'published_at' | 'created_at', cursor: unknown) {
  const { rows } = await db.query(
    `select ${CONTENT} from content
     where kind = 'video' and ${order === 'published_at' ? "visibility = 'public'" : 'true'}
       and ($1::timestamptz is null or (content.${order}, content.id) < ($1::timestamptz, $2::uuid))
     order by content.${order} desc, content.id desc limit ${PAGE_SIZE + 1}`, parseCursor(cursor));
  return toPage(rows, order === 'published_at' ? 'publishedAt' : 'createdAt');
}

export async function listComments(db: Db, userId: string | null, contentId: string, cursor: unknown) {
  const { rows } = await db.query(
    `select ${COMMENT} from list_comments($1, $2, $3, $4, ${PAGE_SIZE + 1}) as c order by c.created_at desc, c.id desc`,
    [userId, contentId, ...parseCursor(cursor)]);
  return toPage(rows, 'createdAt');
}

export async function listReported(db: Db, userId: string, cursor: unknown) {
  const { rows } = await db.query(
    `select ${COMMENT}, content_title as "contentTitle", report_count as "reportCount", reasons,
       (select case when k.kind = 'video' then 'video' else 'article' end from content k where k.id = c.content_id) as "contentType"
     from admin_list_reported($1, $2, $3, ${PAGE_SIZE + 1}) as c order by c.created_at desc, c.id desc`,
    [userId, ...parseCursor(cursor)]);
  return toPage(rows, 'createdAt');
}

export function contentRoutes(db: Db, sessions: Sessions, storage: VideoStorage, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  const body = express.json({ limit: '20kb' });
  const gone = () => new ApiError('not_found', 'This video is no longer available.');

  router.get('/content', json(async (req) => listContent(db, 'published_at', req.query.cursor)));

  // A private item and one that never existed get the same answer.
  router.get('/content/:id', json(async (req) => {
    if (!isId(req.params.id)) throw gone();
    const { rows: [row] } = await db.query(`select ${CONTENT} from content where id = $1 and kind = 'video' and visibility = 'public'`, [req.params.id]);
    if (!row) throw gone();
    return row;
  }));

  router.get('/content/:id/video-url', json(async (req, res) => {
    if (!isId(req.params.id)) throw gone();
    const user = await sessions.currentUser(req, res);
    const { rows: [row] } = await db.query(
      `select video_path from content where id = $1 and source = 'upload' and (visibility = 'public' or $2)`,
      [req.params.id, user?.isAdmin ?? false]);
    if (!row) throw gone();
    return { url: await storage.signedUrl(row.video_path) };
  }));

  router.get('/content/:id/like', json(async (req, res) => {
    const id = requireId(req.params.id);
    const user = await sessions.currentUser(req, res);
    if (!user) return { liked: false };
    const { rows: [row] } = await db.query('select has_liked($1, $2) as liked', [user.id, id]);
    return row;
  }));

  const like = z.strictObject({ liked: z.boolean() });
  router.put('/content/:id/like', limit('like'), body, json(async (req, res) => {
    const user = await sessions.requireUser(req, res);
    const { liked } = parse(like, req.body);
    const { rows: [row] } = await db.query(
      'select liked, like_count as "likeCount" from set_liked($1, $2, $3)', [user.id, requireId(req.params.id), liked]);
    return row;
  }));

  // The one action that needs no account.
  const loggedOutShare = limit('shareLoggedOut');
  router.post('/content/:id/shares', limit('share'), async (req, res, next) => {
    if (await sessions.currentUser(req, res)) next();
    else await loggedOutShare(req, res, next);
  }, json(async (req, res) => {
    const user = await sessions.currentUser(req, res);
    const { rows: [row] } = await db.query('select record_share($1, $2) as "shareCount"', [user?.id ?? null, requireId(req.params.id)]);
    return row;
  }));

  router.get('/content/:id/comments', json(async (req, res) => {
    const id = requireId(req.params.id);
    const user = await sessions.currentUser(req, res);
    return listComments(db, user?.id ?? null, id, req.query.cursor);
  }));

  const comment = z.strictObject({ body: z.string().refine((s) => [...s.trim()].length <= 2000, { error: 'Comments must be between 1 and 2000 characters.' }) });
  router.post('/content/:id/comments', limit('comment'), body, json(async (req, res) => {
    const user = await sessions.requireUser(req, res);
    const input = parse(comment, req.body);
    const { rows: [row] } = await db.query(
      `select ${COMMENT} from add_comment($1, $2, $3)`, [user.id, requireId(req.params.id), input.body]);
    return row;
  }));

  router.delete('/comments/:id', json(async (req, res) => {
    const user = await sessions.requireUser(req, res);
    await db.query('select delete_own_comment($1, $2)', [user.id, requireId(req.params.id)]);
  }));

  const report = z.strictObject({ reason: z.string().refine((s) => [...s.trim()].length <= 500, { error: 'Please give a reason of up to 500 characters.' }) });
  router.post('/comments/:id/reports', limit('report'), body, json(async (req, res) => {
    const user = await sessions.requireUser(req, res);
    const { reason } = parse(report, req.body);
    await db.query('select report_comment($1, $2, $3)', [user.id, requireId(req.params.id), reason]);
  }));

  router.post('/comments/:id/block-author', limit('report'), json(async (req, res) => {
    const user = await sessions.requireUser(req, res);
    await db.query('select block_comment_author($1, $2)', [user.id, requireId(req.params.id)]);
  }));

  return router;
}
