// The CMS side of articles, topics, writers, words, market figures and the homepage. admin.ts has already checked
// that the caller is an admin before any route here runs.
import express, { type Router } from 'express';
import { z } from 'zod';

import { isId } from './content.ts';
import { transaction, type Db } from './db.ts';
import {
  articleKind, learnLevel, listArticles, readArticle, readFigures, readFilter, readTopics, TERM, TOPICS, topicSlug, WRITER,
} from './editorial.ts';
import { ApiError } from './errors.ts';
import { checkHomepage, getHomepage, homepageSettings, readHomepageSettings } from './homepage.ts';
import { json, parse } from './http.ts';
import { countSamples, deleteSamples } from './samples/manage.ts';

const invalid = (message: string) => new ApiError('invalid', message);
const text = (max: number, what: string) =>
  z.string({ error: `${what} is missing.` }).trim().max(max, { error: `${what} can have at most ${max.toLocaleString('en')} characters.` });
const needed = (max: number, what: string) => text(max, what).refine((s) => s !== '', { error: `${what} is missing.` });

const isHttps = (value: string) => {
  if (value.length > 2000 || /[\s"'<>\\]/.test(value) || !value.startsWith('https://')) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.hostname.includes('.');
  } catch {
    return false;
  }
};
/** Null, or an empty field, means no picture. */
const picture = (what: string) => z.string().trim().nullable()
  .refine((v) => !v || isHttps(v), { error: `${what} must be a full address that starts with https://.` }).transform((v) => v || null);
const ids = (max: number, tooMany: string) => z.array(z.string()).max(max, { error: tooMany })
  .refine((list) => list.every(isId), { error: 'Please choose items from the list.' }).transform((list) => [...new Set(list.map((i) => i.toLowerCase()))]);
const oneId = (what: string) => z.string().nullable()
  .refine((v) => v === null || isId(v), { error: `Please choose ${what} from the list.` }).transform((v) => v?.toLowerCase() ?? null);

const articleInput = z.strictObject({
  kind: articleKind,
  topic: topicSlug.nullable(),
  title: needed(200, 'The title'),
  summary: text(500, 'The summary'),
  keyPoints: z.array(text(300, 'A point of the short version')).transform((points) => points.filter(Boolean))
    .refine((points) => points.length <= 3, { error: 'The short version can have at most 3 points.' }),
  body: text(60_000, 'The text')
    .refine((s) => !/<\/?[a-z][^<>]*>|<!--/i.test(s), { error: 'The text contains HTML code. Please paste it as plain text.' })
    .refine((s) => !/\]\(\s*(?!https:\/\/)/i.test(s), { error: 'Links in the text must start with https://.' }),
  imageUrl: picture('The picture'),
  imageAlt: text(300, 'The picture description'),
  imageCredit: text(200, 'The picture credit'),
  level: learnLevel.nullable(),
  writerId: oneId('the writer'),
  videoId: oneId('the video'),
  termIds: ids(20, 'An article can have at most 20 words to know.'),
  figureIds: ids(10, 'An article can have at most 10 figures.'),
  isSample: z.boolean(),
  visibility: z.enum(['public', 'private']),
});
type ArticleInput = z.output<typeof articleInput>;

const COLUMNS = {
  kind: 'kind', topic: 'topic', title: 'title', summary: 'summary', keyPoints: 'key_points', body: 'body', imageUrl: 'image_url',
  imageAlt: 'image_alt', imageCredit: 'image_credit', level: 'level', writerId: 'writer_id', videoId: 'video_id',
  isSample: 'is_sample', visibility: 'visibility',
} satisfies Partial<Record<keyof ArticleInput, string>>;

const topicInput = z.strictObject({
  name: needed(60, 'The name'), intro: text(300, 'The introduction'), visible: z.boolean(),
  figureIds: ids(3, 'A topic can show at most 3 figures.'),
}).partial();
const writerInput = z.strictObject({
  name: needed(100, 'The name'), role: text(100, 'The role'), bio: text(1000, 'The text about the writer'),
  photoUrl: picture('The photo'), isSample: z.boolean(),
});
const termInput = z.strictObject({ term: needed(100, 'The word'), meaning: needed(1000, 'The meaning'), isSample: z.boolean() });
const figureInput = z.strictObject({
  name: needed(100, 'The name'),
  group: z.enum(['currency', 'shares', 'commodities', 'bonds'], { error: 'Please choose a group.' }),
  unit: text(30, 'The unit'),
  decimals: z.int({ error: 'Decimals must be a whole number.' }).min(0, { error: 'Decimals must be between 0 and 6.' }).max(6, { error: 'Decimals must be between 0 and 6.' }),
  source: needed(100, 'The source'),
  position: z.int({ error: 'The position must be a whole number.' }).min(0, { error: 'The position cannot be below 0.' }).max(100_000, { error: 'The position is too high.' }),
  onBoard: z.boolean(), visible: z.boolean(), isSample: z.boolean(),
});
const DAY = 86_400_000;
const valueInput = z.strictObject({
  asOf: z.union([z.iso.datetime({ offset: true }), z.iso.date()], { error: 'Please enter a valid date and time.' })
    .refine((v) => Date.parse(v) > Date.UTC(1900, 0, 1), { error: 'Please enter a valid date and time.' })
    // Places ahead of the server's clock may already have tomorrow's date.
    .refine((v) => Date.parse(v) < Date.now() + DAY, { error: 'The time of a value cannot be in the future.' }),
  value: z.number({ error: 'Please enter a number.' }).min(-1e12, { error: 'That number is too low.' }).max(1e12, { error: 'That number is too high.' }),
});
const orderInput = z.strictObject({ level: learnLevel, articleIds: ids(500, 'That is too many articles.') });

export function editorialAdminRoutes(db: Db, removeFile: (name: string) => Promise<unknown>): Router {
  const router = express.Router();
  const body = express.json({ limit: '1mb' });
  const gone = (what: string) => new ApiError('not_found', `This ${what} no longer exists.`);
  const idOf = (value: unknown, what: string): string => {
    if (!isId(value)) throw gone(what);
    return value;
  };

  // ---------------------------------------------------------------- articles

  type Client = Pick<Db, 'query'>;
  const allExist = async (client: Client, table: 'terms' | 'figures', list: string[]) =>
    // The locks keep the rows from being deleted before the links to them are saved.
    (await client.query(`select id from ${table} where id = any($1::uuid[]) for key share`, [list])).rows.length === list.length;

  async function checkLinks(client: Client, values: Partial<ArticleInput>) {
    if (values.writerId && !(await client.query('select 1 from writers where id = $1 for key share', [values.writerId])).rows.length) {
      throw invalid('That writer no longer exists. Please choose another one.');
    }
    if (values.videoId && !(await client.query(`select 1 from content where id = $1 and kind = 'video' for key share`, [values.videoId])).rows.length) {
      throw invalid('That video no longer exists. Please choose another one.');
    }
    if (values.termIds && !(await allExist(client, 'terms', values.termIds))) throw invalid('One of the words to know no longer exists. Please check the list.');
    if (values.figureIds && !(await allExist(client, 'figures', values.figureIds))) throw invalid('One of the figures no longer exists. Please check the list.');
  }

  function checkPublish(a: Pick<ArticleInput, 'kind' | 'topic' | 'summary' | 'body' | 'level' | 'visibility'>) {
    if (a.visibility !== 'public') return;
    const missing = [
      !a.summary && 'a summary', !a.body && 'the text', !a.topic && a.kind !== 'opinion' && 'a topic',
      !a.level && a.kind === 'explainer' && 'a level',
    ].filter((m) => m !== false);
    if (missing.length) {
      const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}` : missing[0];
      throw invalid(`Before this can be public, please add ${list}.`);
    }
  }

  async function saveLinks(client: Client, articleId: string, values: Partial<ArticleInput>) {
    for (const [list, table, column] of [[values.termIds, 'article_terms', 'term_id'], [values.figureIds, 'article_figures', 'figure_id']] as const) {
      if (!list) continue;
      await client.query(`delete from ${table} where article_id = $1`, [articleId]);
      await client.query(
        `insert into ${table} (article_id, ${column}, position) select $1, x.id, x.n from unnest($2::uuid[]) with ordinality as x (id, n)`,
        [articleId, list]);
    }
  }
  const columnsOf = (values: Partial<ArticleInput>) =>
    (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).filter((n) => values[n] !== undefined);

  router.get('/articles', json(async (req) => listArticles(db, true, readFilter(req.query), req.query.cursor)));

  router.get('/articles/:id', json(async (req) => {
    const article = await readArticle(db, idOf(req.params.id, 'article'), true);
    if (!article) throw gone('article');
    return article;
  }));

  router.post('/articles', body, json(async (req) => {
    const values = parse(articleInput, req.body);
    if (values.kind !== 'explainer') values.level = null;
    checkPublish(values);
    return transaction(db, async (client) => {
      await checkLinks(client, values);
      const names = columnsOf(values);
      const { rows: [row] } = await client.query(
        `insert into content (${names.map((n) => COLUMNS[n]).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
        names.map((n) => values[n]));
      await saveLinks(client, row.id, values);
      return readArticle(client, row.id, true);
    });
  }));

  router.patch('/articles/:id', body, json(async (req) => {
    const id = idOf(req.params.id, 'article');
    const values = parse(articleInput.partial(), req.body);
    return transaction(db, async (client) => {
      const { rows: [old] } = await client.query(
        `select kind, topic, summary, body, level, visibility from content where id = $1 and kind <> 'video' for update`, [id]);
      if (!old) throw gone('article');
      if ((values.kind ?? old.kind) !== 'explainer') values.level = null;
      const next = { ...old, ...values };
      checkPublish(next);
      await checkLinks(client, values);
      const names = columnsOf(values);
      if (names.length) {
        await client.query(
          `update content set ${names.map((n, i) => `${COLUMNS[n]} = $${i + 2}`).join(', ')}
             ${next.level === old.level ? '' : ', learn_position = null'} where id = $1`, [id, ...names.map((n) => values[n])]);
      }
      await saveLinks(client, id, values);
      return readArticle(client, id, true);
    });
  }));

  router.delete('/articles/:id', json(async (req) => {
    const { rowCount } = await db.query(`delete from content where id = $1 and kind <> 'video'`, [idOf(req.params.id, 'article')]);
    if (!rowCount) throw gone('article');
  }));

  // Explainers that are not in the list, such as one added meanwhile, keep their order after the others.
  router.put('/explainers/order', body, json(async (req) => {
    const { level, articleIds } = parse(orderInput, req.body);
    await transaction(db, async (client) => {
      const { rows } = await client.query(
        `select id from content where kind = 'explainer' and level = $1 order by learn_position nulls last, created_at, id for update`, [level]);
      const known = rows.map((r) => r.id as string);
      if (!articleIds.every((a) => known.includes(a))) {
        throw invalid('One of these explainers was deleted or moved to another level. Please reload the page.');
      }
      const order = [...articleIds, ...known.filter((k) => !articleIds.includes(k))];
      await client.query(
        `update content set learn_position = x.n from unnest($1::uuid[]) with ordinality as x (id, n) where content.id = x.id`, [order]);
    });
  }));

  // ---------------------------------------------------------------- topics

  router.get('/topics', json(async () => readTopics(db, true)));

  router.patch('/topics/:slug', body, json(async (req) => {
    const slug = TOPICS.find((t) => t === req.params.slug);
    if (!slug) throw gone('topic');
    const { figureIds, ...values } = parse(topicInput, req.body);
    return transaction(db, async (client) => {
      await client.query('select 1 from topics where slug = $1 for update', [slug]);
      await client.query('update topics set name = coalesce($2, name), intro = coalesce($3, intro), visible = coalesce($4, visible) where slug = $1',
        [slug, values.name ?? null, values.intro ?? null, values.visible ?? null]);
      if (figureIds) {
        if (!(await allExist(client, 'figures', figureIds))) throw invalid('One of the figures no longer exists. Please choose another one.');
        await client.query('delete from topic_figures where topic = $1', [slug]);
        await client.query(
          'insert into topic_figures (topic, figure_id, position) select $1, x.id, x.n from unnest($2::uuid[]) with ordinality as x (id, n)', [slug, figureIds]);
      }
      return (await readTopics(client, true)).find((t) => t.slug === slug);
    });
  }));

  // ---------------------------------------------------------------- writers and words

  /** POST adds, PUT /:id replaces all values, DELETE /:id removes. */
  function simple(path: string, what: string, table: string, output: string, schema: z.ZodType<Record<string, unknown>>, columns: Record<string, string>) {
    const names = Object.keys(columns);
    const pick = (input: unknown) => {
      const values = parse(schema, input);
      return names.map((n) => values[n]);
    };
    router.post(path, body, json(async (req) => (await db.query(
      `insert into ${table} (${names.map((n) => columns[n]).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning ${output}`,
      pick(req.body))).rows[0]));
    router.put(`${path}/:id`, body, json(async (req) => {
      const { rows: [row] } = await db.query(
        `update ${table} set ${names.map((n, i) => `${columns[n]} = $${i + 2}`).join(', ')} where id = $1 returning ${output}`,
        [idOf(req.params.id, what), ...pick(req.body)]);
      if (!row) throw gone(what);
      return row;
    }));
    router.delete(`${path}/:id`, json(async (req) => {
      const { rowCount } = await db.query(`delete from ${table} where id = $1`, [idOf(req.params.id, what)]);
      if (!rowCount) throw gone(what);
    }));
  }

  router.get('/writers', json(async () => (await db.query(`select ${WRITER} from writers order by lower(name), id`)).rows));
  simple('/writers', 'writer', 'writers', WRITER, writerInput, { name: 'name', role: 'role', bio: 'bio', photoUrl: 'photo_url', isSample: 'is_sample' });
  simple('/terms', 'word', 'terms', TERM, termInput, { term: 'term', meaning: 'meaning', isSample: 'is_sample' });

  // ---------------------------------------------------------------- market figures

  const FIGURE_COLUMNS = {
    name: 'name', group: 'market_group', unit: 'unit', decimals: 'decimals', source: 'source', position: 'position',
    onBoard: 'on_board', visible: 'visible', isSample: 'is_sample',
  } satisfies Record<keyof z.output<typeof figureInput>, string>;
  const FILLED = 'The values of this figure arrive automatically, so they cannot be added or deleted by hand.';
  const isAutomatic = async (id: string) => Boolean((await db.query('select 1 from figures where id = $1 and feed is not null', [id])).rows.length);
  const oneFigure = async (id: string) => (await readFigures(db, 'f.id = $1', [id]))[0];

  router.get('/figures', json(async () => readFigures(db)));

  router.post('/figures', body, json(async (req) => {
    const values = parse(figureInput, req.body);
    const names = Object.keys(FIGURE_COLUMNS) as (keyof typeof FIGURE_COLUMNS)[];
    const { rows: [row] } = await db.query(
      `insert into figures (${names.map((n) => FIGURE_COLUMNS[n]).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
      names.map((n) => values[n]));
    return oneFigure(row.id);
  }));

  router.put('/figures/:id', body, json(async (req) => {
    const id = idOf(req.params.id, 'figure');
    const values = parse(figureInput, req.body);
    const names = Object.keys(FIGURE_COLUMNS) as (keyof typeof FIGURE_COLUMNS)[];
    const { rows: [old] } = await db.query('select market_group, unit, source, feed from figures where id = $1', [id]);
    if (old?.feed && (values.group !== old.market_group || values.unit !== old.unit || values.source !== old.source || values.isSample)) {
      throw invalid('This figure is filled automatically, so its group, unit, source and sample mark cannot be changed.');
    }
    const { rowCount } = await db.query(
      `update figures set ${names.map((n, i) => `${FIGURE_COLUMNS[n]} = $${i + 2}`).join(', ')} where id = $1`, [id, ...names.map((n) => values[n])]);
    if (!rowCount) throw gone('figure');
    return oneFigure(id);
  }));

  router.delete('/figures/:id', json(async (req) => {
    const id = idOf(req.params.id, 'figure');
    if (await isAutomatic(id)) throw invalid('This figure is filled automatically and cannot be deleted. You can hide it instead.');
    const { rowCount } = await db.query('delete from figures where id = $1', [id]);
    if (!rowCount) throw gone('figure');
  }));

  router.post('/figures/:id/values', body, json(async (req) => {
    const id = idOf(req.params.id, 'figure');
    const { asOf, value } = parse(valueInput, req.body);
    if (await isAutomatic(id)) throw invalid(FILLED);
    const { rowCount } = await db.query(
      `insert into figure_values (figure_id, as_of, value) select id, $2, $3 from figures where id = $1
       on conflict (figure_id, as_of) do update set value = excluded.value`, [id, new Date(asOf), value]);
    if (!rowCount) throw gone('figure');
    return oneFigure(id);
  }));

  router.delete('/figure-values/:id', json(async (req) => {
    const id = idOf(req.params.id, 'value');
    const { rows: [value] } = await db.query('select figure_id from figure_values where id = $1', [id]);
    if (value && await isAutomatic(value.figure_id)) throw invalid(FILLED);
    const { rowCount } = await db.query('delete from figure_values where id = $1', [id]);
    if (!rowCount) throw gone('value');
  }));

  // ---------------------------------------------------------------- homepage and samples

  router.get('/homepage', json(async () => readHomepageSettings(db)));

  router.put('/homepage/draft', body, json(async (req) => {
    const settings = parse(homepageSettings, req.body);
    await checkHomepage(db, settings);
    await db.query('update homepage set draft = $1', [JSON.stringify(settings)]);
  }));

  router.get('/homepage/preview', json(async () => getHomepage(db, 'draft')));

  router.post('/homepage/publish', json(async () => {
    await db.query('update homepage set published = draft, published_at = now()');
  }));

  router.get('/samples', json(async () => ({ count: await countSamples(db) })));
  router.delete('/samples', json(async () => {
    const { deleted, files } = await deleteSamples(db);
    for (const file of files) await removeFile(file);
    return { deleted };
  }));

  return router;
}
