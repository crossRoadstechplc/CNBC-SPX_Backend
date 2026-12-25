// Everything that waits for a person. Publishing here and in the normal editor are the only ways out of the list to the public.
import express, { type Router } from 'express';
import { z } from 'zod';

import { checkPublish, PUBLISH_COLUMNS } from '../article-input.ts';
import { CONTENT, isId, PAGE_LIMIT, parseCursor, toPage } from '../content.ts';
import { isoTime, transaction, type Db } from '../db.ts';
import { readArticles } from '../editorial.ts';
import { ApiError } from '../errors.ts';
import type { HomepageSettings } from '../homepage.ts';
import { json, parse } from '../http.ts';

type Client = Pick<Db, 'query'>;
const NO_NOTES = { homePlace: 'none', fiveLine: '', placeReason: '', facts: [], warnings: [] };

/** ReviewItem in the app's types, in the order of the rows. */
async function toItems(db: Client, rows: { id: string; kind: string; since: string }[]) {
  const ids = (video: boolean) => rows.filter((r) => (r.kind === 'video') === video).map((r) => r.id);
  const articles = await readArticles(db, ids(false), true);
  const { rows: videos } = await db.query(`select ${CONTENT} from content where id = any($1::uuid[]) and kind = 'video'`, [ids(true)]);
  const { rows: notes } = await db.query(
    `select article_id, home_place as "homePlace", five_line as "fiveLine", place_reason as "placeReason", facts, warnings
     from draft_notes where article_id = any($1::uuid[])`, [ids(false)]);
  return rows.flatMap(({ id, kind, since }): object[] => {
    if (kind === 'video') {
      const video = videos.find((v) => v.id === id);
      return video ? [{ type: 'video', id, waitingSince: since, video }] : [];
    }
    const article = articles.find((a) => a.id === id);
    const { article_id: _, ...found } = notes.find((n) => n.article_id === id) ?? { article_id: id, ...NO_NOTES };
    return article ? [{ type: 'article', id, waitingSince: since, article, notes: found }] : [];
  });
}

const place = z.strictObject({
  homePlace: z.enum(['top', 'five', 'none'], { error: 'Please choose a place on the homepage.' }),
  fiveLine: z.string().trim().max(200, { error: 'A line in "Today in five" can have at most 200 characters.' }),
});

/** Changes only that one place, in what visitors see and in the draft that an editor may be working on. */
async function putOnHomepage(client: Client, id: string, { homePlace, fiveLine }: z.output<typeof place>) {
  if (homePlace === 'none') return;
  const { rows: [row] } = await client.query<{ draft: HomepageSettings; published: HomepageSettings }>('select draft, published from homepage for update');
  const { draft, published } = row!;
  // Lines of deleted articles are invisible, so they must not push out one that shows.
  const { rows } = await client.query<{ id: string }>('select id from content where id = any($1::uuid[])', [[...draft.five, ...published.five].map((f) => f.articleId)]);
  const there = new Set(rows.map((r) => r.id));
  const change = (s: HomepageSettings): HomepageSettings => (homePlace === 'top' ? { ...s, topStoryId: id } : {
    ...s, five: [{ articleId: id, line: fiveLine }, ...s.five.filter((f) => f.articleId.toLowerCase() !== id && there.has(f.articleId.toLowerCase()))].slice(0, 5),
  });
  await client.query('update homepage set draft = $1, published = $2', [JSON.stringify(change(draft)), JSON.stringify(change(published))]);
}

export function reviewRoutes(db: Db): Router {
  const router = express.Router();
  const body = express.json({ limit: '10kb' });
  const over = () => new ApiError('invalid', 'This no longer waits for review. Another admin may have published or rejected it. Please reload the page.', 409);

  /** The row, locked, so that two admins cannot both decide. */
  async function waiting(client: Client, value: unknown) {
    if (!isId(value)) throw over();
    const { rows: [row] } = await client.query(`select id, ${PUBLISH_COLUMNS} from content where id = $1 and awaiting_review for update`, [value]);
    if (!row) throw over();
    return row;
  }

  const type = z.enum(['article', 'video']).optional();
  router.get('/review', json(async (req) => {
    const only = parse(type, req.query.type);
    const { rows } = await db.query(
      `select id, kind, ${isoTime('awaiting_since')} as since from content
       where awaiting_review and ($3::text is null or (kind = 'video') = ($3 = 'video'))
         and ($1::timestamptz is null or (awaiting_since, id) < ($1::timestamptz, $2::uuid))
       order by awaiting_since desc, id desc limit ${PAGE_LIMIT}`, [...parseCursor(req.query.cursor), only ?? null]);
    const { items, nextCursor } = toPage(rows, 'since');
    return { items: await toItems(db, items), nextCursor };
  }));

  router.get('/review/count', json(async () => (await db.query(
    `select (select count(*) from content where awaiting_review and kind <> 'video')::integer as articles,
       (select count(*) from content where awaiting_review and kind = 'video')::integer as videos,
       (select count(distinct comment_id) from comment_reports where dismissed_at is null)::integer as reports`)).rows[0]));

  router.get('/review/:id', json(async (req) => {
    const { rows } = isId(req.params.id)
      ? await db.query(`select id, kind, ${isoTime('awaiting_since')} as since from content where id = $1 and awaiting_review`, [req.params.id]) : { rows: [] };
    const [item] = await toItems(db, rows);
    if (!item) throw new ApiError('not_found', 'This no longer waits for review.');
    return item;
  }));

  router.post('/review/:id/publish', body, json(async (req, res) => {
    const where = req.body === undefined ? undefined : parse(place, req.body);
    await transaction(db, async (client) => {
      const row = await waiting(client, req.params.id);
      if (row.kind !== 'video') checkPublish({ ...row, visibility: 'public' }, row);
      // The database takes it off the list. It also refuses a video without a synopsis or transcript.
      await client.query(`update content set visibility = 'public', reviewed_by = $2 where id = $1`, [row.id, res.locals.user.id]);
      if (where && row.kind !== 'video') await putOnHomepage(client, row.id, where);
    });
  }));

  router.post('/review/:id/reject', json(async (req, res) => {
    await transaction(db, async (client) => {
      const row = await waiting(client, req.params.id);
      if (row.kind === 'video') {
        await client.query('update content set awaiting_review = false, reviewed_by = $2, reviewed_at = now() where id = $1', [row.id, res.locals.user.id]);
        return;
      }
      await client.query(`update news_items set status = 'rejected' where article_id = $1`, [row.id]);
      await client.query('delete from content where id = $1', [row.id]);
    });
  }));

  return router;
}
