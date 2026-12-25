// What an article must look like, and how it is saved. The CMS and the newsroom's drafts both go through here.
import { z } from 'zod';

import { isId } from './content.ts';
import type { Db } from './db.ts';
import { articleKind, learnLevel, topicSlug } from './editorial.ts';
import { ApiError } from './errors.ts';

type Client = Pick<Db, 'query'>;
const invalid = (message: string) => new ApiError('invalid', message);

export const text = (max: number, what: string) =>
  z.string({ error: `${what} is missing.` }).trim().max(max, { error: `${what} can have at most ${max.toLocaleString('en')} characters.` });
export const needed = (max: number, what: string) => text(max, what).refine((s) => s !== '', { error: `${what} is missing.` });

export const isHttps = (value: string) => {
  if (value.length > 2000 || /[\s"'<>\\]/.test(value) || !value.startsWith('https://')) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.hostname.includes('.');
  } catch {
    return false;
  }
};
/** Null, or an empty field, means none. */
export const webAddress = (what: string) => z.string().trim().nullable()
  .refine((v) => !v || isHttps(v), { error: `${what} must be a full address that starts with https://.` }).transform((v) => v || null);
export const ids = (max: number, tooMany: string) => z.array(z.string()).max(max, { error: tooMany })
  .refine((list) => list.every(isId), { error: 'Please choose items from the list.' }).transform((list) => [...new Set(list.map((i) => i.toLowerCase()))]);
const oneId = (what: string) => z.string().nullable()
  .refine((v) => v === null || isId(v), { error: `Please choose ${what} from the list.` }).transform((v) => v?.toLowerCase() ?? null);

const sources = z.array(z.strictObject({ name: needed(100, 'The name of a source'), url: webAddress('The address of a source') }))
  .max(10, { error: 'An article can have at most 10 sources.' })
  .refine((list) => new Set(list.map((s) => s.url ?? s.name.toLowerCase())).size === list.length, { error: 'The same source is listed twice.' });

export const articleInput = z.strictObject({
  kind: articleKind,
  topic: topicSlug.nullable(),
  title: needed(200, 'The title'),
  summary: text(500, 'The summary'),
  keyPoints: z.array(text(300, 'A point of the short version')).transform((points) => points.filter(Boolean))
    .refine((points) => points.length <= 3, { error: 'The short version can have at most 3 points.' }),
  body: text(60_000, 'The text')
    .refine((s) => !/<\/?[a-z][^<>]*>|<!--/i.test(s), { error: 'The text contains HTML code. Please paste it as plain text.' })
    .refine((s) => !/\]\(\s*(?!https:\/\/)/i.test(s), { error: 'Links in the text must start with https://.' }),
  imageUrl: webAddress('The picture'),
  imageAlt: text(300, 'The picture description'),
  imageCredit: text(200, 'The picture credit'),
  // Optional, because an older version of the website does not send these three. Left out means unchanged, or empty in a new article.
  sources: sources.optional(),
  seoTitle: text(70, 'The title for search engines').optional(),
  seoDescription: text(170, 'The description for search engines').optional(),
  level: learnLevel.nullable(),
  writerId: oneId('the writer'),
  videoId: oneId('the video'),
  termIds: ids(20, 'An article can have at most 20 words to know.'),
  figureIds: ids(10, 'An article can have at most 10 figures.'),
  isSample: z.boolean(),
  visibility: z.enum(['public', 'private']),
});
export type ArticleInput = z.output<typeof articleInput>;

const COLUMNS = {
  kind: 'kind', topic: 'topic', title: 'title', summary: 'summary', keyPoints: 'key_points', body: 'body', imageUrl: 'image_url',
  imageAlt: 'image_alt', imageCredit: 'image_credit', sources: 'sources', seoTitle: 'seo_title', seoDescription: 'seo_description',
  level: 'level', writerId: 'writer_id', videoId: 'video_id', isSample: 'is_sample', visibility: 'visibility',
} satisfies Partial<Record<keyof ArticleInput, string>>;

/** Columns and their values, for insert and update. */
export function columnsOf(values: Partial<ArticleInput>): { column: string; value: unknown }[] {
  return (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).filter((n) => values[n] !== undefined)
    .map((n) => ({ column: COLUMNS[n], value: n === 'sources' ? JSON.stringify(values[n]) : values[n] }));
}

/** What the publishing rules look at. `sources` as stored. */
export const PUBLISH_COLUMNS = `kind, topic, summary, body, level, visibility, sources, is_sample as "isSample"`;
export type Publishable = Pick<ArticleInput, 'kind' | 'topic' | 'summary' | 'body' | 'level' | 'visibility' | 'isSample'> & { sources?: unknown[] };

const lacksSource = (a: Publishable) => a.visibility === 'public' && a.kind === 'news' && !a.isSample && !a.sources?.length;

/** `old`: the article before this change. News that was public before sources were asked for can still be corrected. */
export function checkPublish(a: Publishable, old?: Publishable) {
  if (a.visibility !== 'public') return;
  const noSource = lacksSource(a) && !(old && lacksSource(old));
  if (noSource && old?.visibility === 'public') throw invalid('Public news must name at least one source.');
  const missing = [
    !a.summary && 'a summary', !a.body && 'the text', !a.topic && a.kind !== 'opinion' && 'a topic',
    !a.level && a.kind === 'explainer' && 'a level', noSource && 'a source',
  ].filter((m) => m !== false);
  if (missing.length) {
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}` : missing[0];
    throw invalid(`Before this can be public, please add ${list}.`);
  }
}

export const allExist = async (client: Client, table: 'terms' | 'figures', list: string[]) =>
  // The locks keep the rows from being deleted before the links to them are saved.
  (await client.query(`select id from ${table} where id = any($1::uuid[]) for key share`, [list])).rows.length === list.length;

export async function checkLinks(client: Client, values: Partial<ArticleInput>) {
  if (values.writerId && !(await client.query('select 1 from writers where id = $1 for key share', [values.writerId])).rows.length) {
    throw invalid('That writer no longer exists. Please choose another one.');
  }
  if (values.videoId && !(await client.query(`select 1 from content where id = $1 and kind = 'video' for key share`, [values.videoId])).rows.length) {
    throw invalid('That video no longer exists. Please choose another one.');
  }
  if (values.termIds && !(await allExist(client, 'terms', values.termIds))) throw invalid('One of the words to know no longer exists. Please check the list.');
  if (values.figureIds && !(await allExist(client, 'figures', values.figureIds))) throw invalid('One of the figures no longer exists. Please check the list.');
}

export async function saveLinks(client: Client, articleId: string, values: Partial<ArticleInput>) {
  for (const [list, table, column] of [[values.termIds, 'article_terms', 'term_id'], [values.figureIds, 'article_figures', 'figure_id']] as const) {
    if (!list) continue;
    await client.query(`delete from ${table} where article_id = $1`, [articleId]);
    await client.query(
      `insert into ${table} (article_id, ${column}, position) select $1, x.id, x.n from unnest($2::uuid[]) with ordinality as x (id, n)`,
      [articleId, list]);
  }
}

/** Adds an article with its links and returns its id. Run it in a transaction, after checkPublish. */
export async function insertArticle(client: Client, values: ArticleInput): Promise<string> {
  await checkLinks(client, values);
  const columns = columnsOf(values);
  const { rows: [row] } = await client.query(
    `insert into content (${columns.map((c) => c.column).join(', ')}) values (${columns.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
    columns.map((c) => c.value));
  await saveLinks(client, row.id, values);
  return row.id;
}
