// What everybody can read besides single videos: topics, articles, Learn, words, market figures and search.
// Every query here returns public items only, also to admins. The admin side is in editorial-admin.ts.
import express, { type Router } from 'express';
import { z } from 'zod';

import { CONTENT, CONTENT_CARD, isId, PAGE_LIMIT, parseCursor, toPage } from './content.ts';
import { isoTime, type Db } from './db.ts';
import { ApiError } from './errors.ts';
import { getHomepage } from './homepage.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';
import type { Sessions } from './session.ts';

export const TOPICS = ['economics', 'policy', 'finance', 'markets', 'industries', 'technology'] as const;
export const KINDS = ['news', 'opinion', 'explainer'] as const;
export const LEVELS = ['basics', 'first', 'further'] as const;
export const topicSlug = z.enum(TOPICS);
export const articleKind = z.enum(KINDS);
export const learnLevel = z.enum(LEVELS);
export type Kind = (typeof KINDS)[number];
export type Level = (typeof LEVELS)[number];

export const WRITER = `id, name, role, bio, photo_url as "photoUrl", is_sample as "isSample"`;
export const TERM = `id, term, meaning, is_sample as "isSample"`;

/** ArticleSummary in the app's types. For `from content a`, always with a condition that leaves videos out. */
export const SUMMARY = `a.id, a.kind, a.topic, a.title, a.summary, a.image_url as "imageUrl", a.image_alt as "imageAlt", a.level,
  (select to_json(w) from (select ${WRITER} from writers where id = a.writer_id) w) as writer,
  (select v.youtube_id from content v where v.id = a.video_id and v.kind = 'video' and v.visibility = 'public') as "youtubeId",
  a.reading_minutes as "readingMinutes", a.is_sample as "isSample", a.visibility,
  a.like_count as "likeCount", a.share_count as "shareCount", a.comment_count as "commentCount",
  ${isoTime('a.created_at')} as "createdAt", ${isoTime('a.published_at')} as "publishedAt"`;

/** The order inside one learning level. */
export const LEARN_ORDER = 'a.learn_position nulls last, a.created_at, a.id';

const FIGURE = `f.id, f.name, f.market_group as "group", f.unit, f.decimals, f.source, f.position, f.on_board as "onBoard",
  f.visible, f.is_sample as "isSample", f.feed is not null as automatic, newest.value,
  case when before.value <> 0 then round(((newest.value - before.value) / abs(before.value) * 100)::numeric, 2)::float8 end as "changePercent",
  ${isoTime('newest.as_of')} as "asOf"`;
const FIGURE_FROM = `figures f
  left join lateral (select value, as_of from figure_values where figure_id = f.id order by as_of desc limit 1) newest on true
  left join lateral (select value from figure_values where figure_id = f.id order by as_of desc offset 1 limit 1) before on true`;

/** What visitors may see. An automatic figure appears with its first value. */
export const SHOWN = '(f.visible and (f.feed is null or exists (select 1 from figure_values where figure_id = f.id)))';

/** `where` is fixed text from our own code, never input. */
export async function readFigures(db: Pick<Db, 'query'>, where = 'true', values: unknown[] = [], order = 'f.position, f.name, f.id') {
  return (await db.query(`select ${FIGURE} from ${FIGURE_FROM} where ${where} order by ${order}`, values)).rows;
}

export async function readTopics(db: Pick<Db, 'query'>, everything: boolean) {
  return (await db.query(
    `select t.slug, t.name, t.intro, t.visible, array(
       select x.figure_id from topic_figures x join figures f on f.id = x.figure_id
       where x.topic = t.slug and ($1 or ${SHOWN}) order by x.position) as "figureIds"
     from topics t where $1 or t.visible order by t.position`, [everything])).rows;
}

export interface ArticleFilter { kind?: Kind; topic?: string }
const filter = z.object({ kind: articleKind.optional(), topic: topicSlug.optional() });
export const readFilter = (query: Record<string, unknown>): ArticleFilter => parse(filter, query);

export async function listArticles(db: Db, everything: boolean, { kind, topic }: ArticleFilter, cursor: unknown) {
  const time = everything ? 'created_at' : 'published_at';
  const { rows } = await db.query(
    `select ${SUMMARY} from content a
     where ${everything ? "a.kind <> 'video' and not a.awaiting_review" : "a.kind <> 'video' and a.visibility = 'public'"}
       and ($3::text is null or a.kind = $3) and ($4::text is null or a.topic = $4)
       and ($1::timestamptz is null or (a.${time}, a.id) < ($1::timestamptz, $2::uuid))
     order by a.${time} desc, a.id desc limit ${PAGE_LIMIT}`, [...parseCursor(cursor), kind ?? null, topic ?? null]);
  return toPage(rows, everything ? 'createdAt' : 'publishedAt');
}

/** When the text last changed, but never before it appeared: a draft may have been finished long before. */
const UPDATED = isoTime('greatest(a.updated_at, a.published_at)');

/** Whole articles, in the order of the ids. Visitors do not get a private video or hidden figures that are linked to them. */
export async function readArticles(db: Pick<Db, 'query'>, ids: string[], everything: boolean) {
  const { rows } = await db.query(
    `select ${SUMMARY}, a.key_points as "keyPoints", a.body, a.image_credit as "imageCredit", a.sources, a.seo_title as "seoTitle",
       a.seo_description as "seoDescription", ${UPDATED} as "updatedAt", a.video_id
     from content a where a.id = any($1::uuid[]) and a.kind <> 'video' and ($2 or a.visibility = 'public')
     order by array_position($1::uuid[], a.id)`, [ids, everything]);
  if (!rows.length) return [];
  const videoIds = rows.map((r) => r.video_id).filter((v) => v !== null);
  const videos = videoIds.length
    ? (await db.query(`select ${CONTENT} from content where id = any($1::uuid[]) and kind = 'video' and ($2 or visibility = 'public')`, [videoIds, everything])).rows
    : [];
  const { rows: terms } = await db.query(
    `select x.article_id, t.id, t.term, t.meaning, t.is_sample as "isSample" from article_terms x join terms t on t.id = x.term_id
     where x.article_id = any($1::uuid[]) order by x.position`, [ids]);
  const { rows: links } = await db.query('select article_id, figure_id from article_figures where article_id = any($1::uuid[]) order by position', [ids]);
  const figures = links.length ? await readFigures(db, `f.id = any($1::uuid[]) and ($2 or ${SHOWN})`, [links.map((l) => l.figure_id), everything]) : [];
  return rows.map(({ video_id: videoId, ...article }) => ({
    ...article,
    video: videos.find((v) => v.id === videoId) ?? null,
    terms: terms.filter((t) => t.article_id === article.id).map(({ article_id: _, ...term }) => term),
    figures: links.filter((l) => l.article_id === article.id).flatMap((l) => figures.filter((f) => f.id === l.figure_id)),
  }));
}

/** The whole article, or null. */
export const readArticle = async (db: Pick<Db, 'query'>, id: string, everything: boolean) => (await readArticles(db, [id], everything))[0] ?? null;

/** All three levels, in order, also when one is still empty. */
export async function readLearnPath(db: Db, topic: string | null = null) {
  const { rows } = await db.query(
    `select ${SUMMARY} from content a where a.kind = 'explainer' and a.visibility = 'public' and ($1::text is null or a.topic = $1)
     order by ${LEARN_ORDER} limit 300`, [topic]);
  return LEVELS.map((level) => ({ level, articles: rows.filter((r) => r.level === level) }));
}

async function readTopicPage(db: Db, slug: string) {
  const topic = (await readTopics(db, false)).find((t) => t.slug === slug);
  if (!topic) return null;
  const [figures, articles, learn, videos] = await Promise.all([
    readFigures(db, `${SHOWN} and f.id = any($1::uuid[])`, [topic.figureIds], 'array_position($1::uuid[], f.id)'),
    listArticles(db, false, { kind: 'news', topic: slug }, undefined),
    readLearnPath(db, slug),
    listTopicVideos(db, slug, undefined),
  ]);
  return { topic, figures, articles, explainers: learn.flatMap((l) => l.articles).slice(0, 9), videos: videos.items };
}

async function listTopicVideos(db: Db, topic: string, cursor: unknown) {
  const { rows } = await db.query(
    `select ${CONTENT_CARD} from content where kind = 'video' and visibility = 'public' and topic = $3
       and ($1::timestamptz is null or (content.published_at, content.id) < ($1::timestamptz, $2::uuid))
     order by content.published_at desc, content.id desc limit ${PAGE_LIMIT}`, [...parseCursor(cursor), topic]);
  return toPage(rows, 'publishedAt');
}

const FOUND = { article: 15, video: 10, term: 5 };

/** Finds items that have every word somewhere, as part of a word too, so it works in any language and script. */
export async function search(db: Db, input: unknown) {
  // Control characters, and the marks that separate words in Ethiopic text, count as spaces.
  const query = (typeof input === 'string' ? input : '').normalize('NFC').replace(/[\p{C}\u1361\u1362]+/gu, ' ').trim().slice(0, 100).trim();
  if ([...query].length < 2) return [];
  const pattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const words = [...new Set(query.split(/\s+/))].slice(0, 8).map(pattern);
  const values = [words, pattern(query)];
  const score = (title: string, about: string) =>
    `case when ${title} ilike $2 then 3 when ${title} ilike all($1::text[]) then 2 when ${about} ilike $2 then 1 else 0 end as score`;
  const [articles, videos, terms] = await Promise.all([
    db.query(`select ${SUMMARY}, ${score('a.title', 'a.summary')} from content a
      where a.kind <> 'video' and a.visibility = 'public'
        and concat_ws(' ', a.title, a.summary, array_to_string(a.key_points, ' '), a.body) ilike all($1::text[])
      order by score desc, a.published_at desc, a.id limit ${FOUND.article}`, values),
    db.query(`select ${CONTENT_CARD}, ${score('title', 'caption')} from content
      where kind = 'video' and visibility = 'public' and concat_ws(' ', title, caption, synopsis) ilike all($1::text[])
      order by score desc, content.published_at desc, id limit ${FOUND.video}`, values),
    db.query(`select ${TERM}, ${score('term', 'meaning')} from terms
      where concat_ws(' ', term, meaning) ilike all($1::text[]) order by score desc, lower(term) limit ${FOUND.term}`, values),
  ]);
  const tag = (type: keyof typeof FOUND, rows: any[]) => rows.map(({ score: points, ...item }) => ({ points, result: { type, [type]: item } }));
  return [...tag('article', articles.rows), ...tag('video', videos.rows), ...tag('term', terms.rows)]
    .sort((a, b) => b.points - a.points).map((r) => r.result);
}

export function editorialRoutes(db: Db, sessions: Sessions, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  const gone = (what: string) => new ApiError('not_found', `This ${what} is no longer available.`);

  router.get('/homepage', json(async () => getHomepage(db, 'published')));
  router.get('/topics', json(async () => readTopics(db, false)));
  router.get('/topics/:slug', json(async (req) => {
    const page = await readTopicPage(db, String(req.params.slug));
    if (!page) throw gone('topic');
    return page;
  }));
  router.get('/topics/:slug/videos', json(async (req) =>
    listTopicVideos(db, parse(topicSlug, req.params.slug, 'There is no such topic.'), req.query.cursor)));

  router.get('/articles', json(async (req) => listArticles(db, false, readFilter(req.query), req.query.cursor)));
  // A private article and one that never existed get the same answer.
  router.get('/articles/:id', json(async (req) => {
    const article = isId(req.params.id) ? await readArticle(db, req.params.id, false) : null;
    if (!article) throw gone('article');
    return article;
  }));

  router.get('/learn', json(async () => readLearnPath(db)));
  router.get('/terms', json(async () => (await db.query(`select ${TERM} from terms order by lower(term), id`)).rows));

  router.get('/figures', json(async () => readFigures(db, SHOWN)));
  router.get('/figures/:id/history', json(async (req, res) => {
    if (!isId(req.params.id)) throw gone('figure');
    const { rows: [figure] } = await db.query('select visible from figures where id = $1', [req.params.id]);
    // Admins also manage the values of hidden figures with this list.
    if (!figure || (!figure.visible && !(await sessions.currentUser(req, res))?.isAdmin)) throw gone('figure');
    const { rows } = await db.query(
      `select id, ${isoTime('as_of')} as "asOf", value from figure_values where figure_id = $1 order by figure_values.as_of desc limit 365`,
      [req.params.id]);
    return rows.reverse();
  }));

  // Every public page with its own address, for the website's sitemap. The answer is the same for everybody, so it may be kept for a moment.
  router.get('/sitemap', json(async (_req, res) => {
    const { rows } = await db.query(
      `select case when a.kind = 'video' then 'video' else 'article' end as type, a.id, a.title, nullif(a.kind, 'video') as kind,
         ${isoTime('a.published_at')} as "publishedAt", ${UPDATED} as "updatedAt"
       from content a where a.visibility = 'public' and not a.is_sample order by a.published_at desc, a.id desc limit 5000`);
    res.set('Cache-Control', 'public, max-age=300');
    return rows;
  }));

  router.get('/search', limit('search'), json(async (req) => search(db, req.query.q)));
  return router;
}
