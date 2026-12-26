// Invented content for the tests and the preview. It is no part of the server. Running it again adds only what is missing and never changes a row that is there.
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

import { transaction, type Db } from '../../src/db.ts';
import { LEARN } from './learn.ts';
import { DOLLAR, FIGURES, FIVE, TERMS, TOPIC_FIGURES, VIDEO_TOPICS, WRITERS, type SampleArticle } from './lists.ts';
import { NEWS_A } from './news-a.ts';
import { NEWS_B } from './news-b.ts';
import { OPINION } from './opinion.ts';

export const DAYS = 60;
const HOUR = 3_600_000;

/** Always the same id for the same sample, on every computer. */
export function sampleId(key: string): string {
  const hex = createHash('sha256').update(`cnbc-spx-sample:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Said in the text itself too, so that it goes along when somebody copies it. */
const NOTE = {
  news: 'This is a sample article, written to show how the page looks. The people, places, events and numbers in it are invented.',
  opinion: 'This is a sample opinion by an invented writer. It is not the view of a real person.',
  explainer: 'This is a sample explainer. The examples and numbers in it are invented to keep the sums simple.',
};
export const ARTICLES: SampleArticle[] = [...NEWS_A, ...NEWS_B, ...OPINION, ...LEARN]
  .map((a) => ({ ...a, body: `${a.body}\n\n${NOTE[a.kind]}` }));

/** Hours before now. News topics take turns, so the newest stories are not all about one topic. */
function age(article: SampleArticle): number {
  if (article.kind === 'news') {
    const sameTopic = ARTICLES.filter((a) => a.kind === 'news' && a.topic === article.topic).indexOf(article);
    return 2 + (sameTopic * 6 + Object.keys(TOPIC_FIGURES).indexOf(article.topic)) * 7;
  }
  // The first explainer is the oldest, which is what puts it first in its level.
  return article.kind === 'opinion' ? 5 + OPINION.findIndex((a) => a.key === article.key) * 26
    : 200 - LEARN.findIndex((a) => a.key === article.key) * 12;
}

/** A calm random walk that is the same every time. Never far from its round start. */
export function sampleValues(key: string, start: number, step: number, decimals: number): number[] {
  let state = createHash('sha256').update(key).digest().readUInt32LE(0) || 1;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
  let value = start;
  return Array.from({ length: DAYS }, () => {
    value *= 1 + ((random() - 0.5) * 2 * step - ((value - start) / start) * 4) / 100;
    return Number(value.toFixed(decimals));
  });
}

export interface Plan {
  added: Record<'writers' | 'terms' | 'figures' | 'articles', number>;
  alreadyThere: number;
  topicsWithNewFigures: string[];
  fillsTodayInFive: boolean;
  videoTopics: { id: string; topic: string; title: string }[];
}

class DryRun extends Error {}

/** A dry run does the same work and then takes everything back, so what it reports is exactly what would happen. */
export async function addSamples(db: Db, { dryRun = false, now = Date.now() } = {}): Promise<Plan> {
  let plan: Plan | undefined;
  try {
    await transaction(db, async (client) => {
      plan = await add(client, now);
      if (dryRun) throw new DryRun();
    });
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return plan!;
}

async function add(client: PoolClient, now: number): Promise<Plan> {
  // Two runs at the same time wait for each other.
  await client.query("select pg_advisory_xact_lock(hashtext('cnbc-spx-samples'))");
  const plan: Plan = { added: { writers: 0, terms: 0, figures: 0, articles: 0 }, alreadyThere: 0, topicsWithNewFigures: [], fillsTodayInFive: false, videoTopics: [] };
  const insert = async (what: keyof Plan['added'], table: string, values: Record<string, unknown>) => {
    const names = Object.keys(values);
    const { rowCount } = await client.query(
      `insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) on conflict do nothing`, Object.values(values));
    if (rowCount) plan.added[what]++;
    else plan.alreadyThere++;
    return Boolean(rowCount);
  };

  for (const { key, ...writer } of WRITERS) await insert('writers', 'writers', { id: sampleId(`writer-${key}`), ...writer, is_sample: true });

  // A word that editors wrote themselves is used as it is.
  const termIds = new Map<string, string>();
  for (const [key, [term, meaning]] of Object.entries(TERMS)) {
    await insert('terms', 'terms', { id: sampleId(`term-${key}`), term, meaning, is_sample: true });
    const { rows: [row] } = await client.query(
      'select id from terms where id = $1 or lower(term) = lower($2) order by (id = $1) desc limit 1', [sampleId(`term-${key}`), term]);
    termIds.set(key, row.id);
  }

  // The newest value is from the last noon, in UTC.
  const lastNoon = Math.floor((now / HOUR - 12) / 24) * 24 * HOUR + 12 * HOUR;
  for (const [i, f] of FIGURES.entries()) {
    const id = sampleId(`figure-${f.key}`);
    const isNew = await insert('figures', 'figures', {
      id, name: f.name, market_group: f.group, unit: f.unit, decimals: f.decimals, source: 'Sample data', position: (i + 1) * 10,
      on_board: f.onBoard, visible: true, is_sample: true });
    if (!isNew) continue;
    const values = sampleValues(f.key, f.start, f.step, f.decimals);
    await client.query('insert into figure_values (figure_id, as_of, value) select $1, * from unnest($2::timestamptz[], $3::float8[])',
      [id, values.map((_, day) => new Date(lastNoon - (DAYS - 1 - day) * 24 * HOUR)), values]);
  }

  const { rows: [dollar] } = await client.query(`select id from figures where feed = 'usd_official'`);
  const figureId = (key: string): string => (key === DOLLAR ? dollar.id : sampleId(`figure-${key}`));

  for (const a of ARTICLES) {
    const id = sampleId(`article-${a.key}`);
    const { rows: [video] } = await client.query(`select id from content where kind = 'video' and youtube_id = $1 order by created_at, id limit 1`, [a.video ?? null]);
    const time = new Date(now - age(a) * HOUR);
    const isNew = await insert('articles', 'content', {
      id, kind: a.kind, topic: a.topic, title: a.title, summary: a.summary, key_points: a.keyPoints, body: a.body, level: a.level ?? null,
      writer_id: a.writer ? sampleId(`writer-${a.writer}`) : null, video_id: video?.id ?? null, is_sample: true, visibility: 'public',
      created_at: time, published_at: time });
    if (!isNew) continue;
    const link = (table: string, column: string, ids: string[]) => client.query(
      `insert into ${table} (article_id, ${column}, position) select $1, x.id, x.n from unnest($2::uuid[]) with ordinality as x (id, n)`, [id, ids]);
    await link('article_terms', 'term_id', a.terms.map((t) => termIds.get(t)!));
    await link('article_figures', 'figure_id', a.figures.map(figureId));
  }

  for (const [topic, keys] of Object.entries(TOPIC_FIGURES)) {
    const { rowCount } = await client.query(
      `insert into topic_figures (topic, figure_id, position) select $1, x.id, x.n from unnest($2::uuid[]) with ordinality as x (id, n)
       where not exists (select 1 from topic_figures where topic = $1)`, [topic, keys.map(figureId)]);
    if (rowCount) plan.topicsWithNewFigures.push(topic);
  }

  // Both versions, so that publishing the draft later does not empty it again.
  const five = JSON.stringify(FIVE.map(({ article, line }) => ({ articleId: sampleId(`article-${article}`), line })));
  const { rowCount: filled } = await client.query(
    `update homepage set draft = jsonb_set(draft, '{five}', $1::jsonb), published = jsonb_set(published, '{five}', $1::jsonb)
     where draft->'five' = '[]' and published->'five' = '[]'`, [five]);
  plan.fillsTodayInFive = Boolean(filled);

  for (const { id, youtubeId, topic, title } of VIDEO_TOPICS) {
    const { rowCount } = await client.query(
      `update content set topic = $3 where id = $1 and youtube_id = $2 and kind = 'video' and topic is null`, [id, youtubeId, topic]);
    if (rowCount) plan.videoTopics.push({ id, topic, title });
  }
  return plan;
}
