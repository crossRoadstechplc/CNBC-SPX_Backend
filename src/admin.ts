import express, { type Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { CONTENT, isId, listContent, listReported, requireId } from './content.ts';
import { transaction, type Db } from './db.ts';
import { editorialAdminRoutes } from './editorial-admin.ts';
import { ApiError } from './errors.ts';
import { topicSlug } from './editorial.ts';
import { json, parse } from './http.ts';
import type { Sessions } from './session.ts';
import { MAX_BYTES, newVideoName, videoCheck, type VideoStorage } from './storage.ts';

const text = (max: number) => z.string().max(max).transform((s) => s.trim());
const input = z.strictObject({
  topic: topicSlug.nullable().optional(),
  isSample: z.boolean().optional(),
  title: text(1000),
  caption: text(20_000),
  synopsis: text(100_000),
  transcript: text(1_000_000),
  source: z.enum(['youtube', 'upload']),
  youtubeId: z.string().nullable(),
  videoPath: z.string().nullable(),
  visibility: z.enum(['public', 'private']),
});
type Input = z.output<typeof input>;

const COLUMNS: Record<keyof Input, string> = {
  topic: 'topic', isSample: 'is_sample',
  title: 'title', caption: 'caption', synopsis: 'synopsis', transcript: 'transcript', source: 'source',
  youtubeId: 'youtube_id', videoPath: 'video_path', visibility: 'visibility',
};
const IDLE_UPLOAD_MS = 60_000;

export function adminRoutes(db: Db, sessions: Sessions, storage: VideoStorage, more: Router[], maxBytes = MAX_BYTES): Router {
  const router = express.Router();
  // Runs before any body is read. The moderation functions in the database check it again.
  router.use(async (req, res, next) => {
    await sessions.requireAdmin(req, res);
    next();
  });
  const body = express.json({ limit: '5mb' });
  const gone = () => new ApiError('not_found', 'This item no longer exists.');
  const requireFile = async (name: string | null | undefined) => {
    if (name && !(await storage.exists(name))) throw new ApiError('invalid', 'That video file is missing. Please upload it again.');
  };
  /** The item is already saved or gone, so a file that cannot be removed must not turn that into an error. */
  const removeFile = (name: string) =>
    storage.remove(name).catch((error: Error) => console.error(`Could not remove video ${name}:`, error.message));

  router.use(editorialAdminRoutes(db, removeFile));
  for (const routes of more) router.use(routes);

  router.get('/content', json(async (req) => listContent(db, 'created_at', req.query.cursor)));

  router.get('/content/:id', json(async (req) => {
    if (!isId(req.params.id)) throw gone();
    const { rows: [row] } = await db.query(`select ${CONTENT} from content where id = $1 and kind = 'video'`, [req.params.id]);
    if (!row) throw gone();
    return row;
  }));

  router.post('/content', body, json(async (req) => {
    const values = parse(input, req.body);
    await requireFile(values.videoPath);
    const names = (Object.keys(values) as (keyof Input)[]).filter((n) => values[n] !== undefined);
    const { rows: [row] } = await db.query(
      `insert into content (${names.map((n) => COLUMNS[n]).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})
       returning ${CONTENT}`, names.map((n) => values[n]));
    return row;
  }));

  router.patch('/content/:id', body, json(async (req, res) => {
    if (!isId(req.params.id)) throw gone();
    const id = req.params.id;
    const values = parse(input.partial(), req.body);
    const names = (Object.keys(values) as (keyof Input)[]).filter((n) => values[n] !== undefined);
    const { before, row } = await transaction(db, async (client) => {
      const { rows: [old] } = await client.query(`select video_path, awaiting_review as waited from content where id = $1 and kind = 'video' for update`, [id]);
      if (!old) throw gone();
      if (values.videoPath !== old.video_path) await requireFile(values.videoPath);
      const { rows: [updated] } = names.length
        ? await client.query(
          `update content set ${names.map((n, i) => `${COLUMNS[n]} = $${i + 2}`).join(', ')} where id = $1 returning ${CONTENT}`,
          [id, ...names.map((n) => values[n])])
        : await client.query(`select ${CONTENT} from content where id = $1`, [id]);
      // The database has just taken it off the review list.
      if (old.waited && updated.visibility === 'public') await client.query('update content set reviewed_by = $2 where id = $1', [id, res.locals.user.id]);
      return { before: old.video_path as string | null, row: updated };
    });
    if (before && before !== row.videoPath) await removeFile(before);
    return row;
  }));

  router.delete('/content/:id', json(async (req) => {
    if (!isId(req.params.id)) throw gone();
    const { rows: [row] } = await db.query(`delete from content where id = $1 and kind = 'video' returning video_path`, [req.params.id]);
    if (!row) throw gone();
    if (row.video_path) await removeFile(row.video_path);
  }));

  // The file itself is the request body, so it can be passed on as it arrives.
  router.post('/videos', json(async (req, res) => {
    const name = newVideoName(typeof req.query.fileName === 'string' ? req.query.fileName : '');
    if (Number(req.headers['content-length'] ?? 0) > maxBytes) {
      throw new ApiError('invalid', 'The video must be 500 MB or smaller.', 413);
    }
    await receive(req, name, storage, maxBytes);
    // Cancelled just after the last byte arrived: nobody will ever learn this file's name.
    if (res.destroyed) await removeFile(name);
    return { videoPath: name };
  }));

  router.get('/reports', json(async (req, res) => listReported(db, res.locals.user.id, req.query.cursor)));

  const hidden = z.strictObject({ hidden: z.boolean() });
  router.put('/comments/:id/hidden', body, json(async (req, res) => {
    await db.query('select admin_set_comment_hidden($1, $2, $3)',
      [res.locals.user.id, requireId(req.params.id), parse(hidden, req.body).hidden]);
  }));
  router.delete('/comments/:id/reports', json(async (req, res) => {
    await db.query('select admin_dismiss_reports($1, $2)', [res.locals.user.id, requireId(req.params.id)]);
  }));
  router.post('/comments/:id/ban-author', json(async (req, res) => {
    await db.query('select admin_ban_comment_author($1, $2)', [res.locals.user.id, requireId(req.params.id)]);
  }));

  return router;
}

async function receive(req: Request, name: string, storage: VideoStorage, maxBytes: number) {
  const check = videoCheck(name.split('.').pop()!, maxBytes);
  const interrupted = () => {
    if (!req.complete) check.destroy(new ApiError('invalid', 'The upload was interrupted. Please try again.'));
  };
  req.once('close', interrupted);
  // Frees the space of an upload that has stalled.
  req.socket.setTimeout(IDLE_UPLOAD_MS, () => req.destroy());
  // Not pipeline(): that would close the connection on a failed check, before the reason can be sent.
  req.pipe(check);
  try {
    await storage.save(name, check);
  } catch (error) {
    req.unpipe(check);
    check.destroy();
    req.resume();
    throw error;
  } finally {
    req.off('close', interrupted);
    req.socket.setTimeout(0);
  }
}
