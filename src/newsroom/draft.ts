// From one story to one private article that waits for review. Nothing here can publish: the visibility is written out below, the
// database refuses a public row that waits, and only src/newsroom/review.ts and the normal editor, used by a person, change it.
import type { PoolClient } from 'pg';

import { articleInput, insertArticle, type ArticleInput } from '../article-input.ts';
import { withoutDashes } from '../dashes.ts';
import { transaction, type Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { parse } from '../http.ts';
import type { Ai } from './ai.ts';
import { findWarnings, isInSource, noLinks, ONE_SOURCE, onlySourceLinks, type Source } from './checks.ts';
import { oneLine } from './html.ts';
import { DRAFT_SYSTEM, draftAnswer, draftPrompt, retryPrompt, type DraftAnswer } from './prompts.ts';

const MAX_SOURCE = 15_000;

interface OwnItem { id: string; label: string }
export interface Own { videos: OwnItem[]; terms: OwnItem[]; figures: OwnItem[] }

/** What a draft may link to: only our own public items that are not samples. */
export async function readOwn(db: Db): Promise<Own> {
  const read = async (sql: string) => (await db.query<OwnItem>(sql)).rows;
  return {
    videos: await read(`select id, title as label from content where kind = 'video' and visibility = 'public' and not is_sample order by published_at desc limit 30`),
    terms: await read('select id, term as label from terms where not is_sample order by lower(term) limit 80'),
    figures: await read(`select id, name || case when unit = '' then '' else ' (' || unit || ')' end as label from figures where visible and not is_sample order by position limit 30`),
  };
}

interface Fact { statement: string; quote: string; sourceName: string; sourceUrl: string; confirmed: boolean }
export interface Draft {
  article: ArticleInput;
  notes: { homePlace: DraftAnswer['homePlace']; fiveLine: string; placeReason: string; facts: Fact[]; warnings: string[] };
}

/** Ends at a word, so that a text that is too long for its field stays readable. */
const fit = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max + 1).replace(/\s+\S*$/, '').slice(0, max).trim());
const line = (text: string, max: number) => oneLine(withoutDashes(noLinks(text), { en: true }), max);

/** One text from its parts: list items on lines that follow each other, everything else with an empty line between. */
const joined = (parts: string[]) => parts.map((p) => p.trim()).filter(Boolean)
  .reduce((text, part, i, all) => `${text}${i === 0 ? '' : part.startsWith('- ') && all[i - 1]!.startsWith('- ') ? '\n' : '\n\n'}${part}`, '');

/** Turns an answer into an article and notes, or into the reason why it cannot be one. */
function judge(answer: DraftAnswer, sources: Source[], own: Own): { draft: Draft; warnings: string[] } | { problem: string } {
  const pick = (list: OwnItem[], numbers: number[], max: number) => [...new Set(numbers)].map((n) => list[n]?.id).filter((id) => id !== undefined).slice(0, max);
  const facts = answer.facts.slice(0, 12).flatMap(({ statement, quote, source }): Fact[] => {
    const from = sources[source];
    const [said, words] = [oneLine(statement, 500), oneLine(quote, 600)];
    return from && said ? [{ statement: withoutDashes(said, { en: true }), quote: withoutDashes(words, { en: true }), sourceName: from.name, sourceUrl: from.url, confirmed: isInSource(words, from) }] : [];
  });
  const body = withoutDashes(onlySourceLinks(joined(answer.body).replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]/gu, ''), sources.map((s) => s.url)).trim(), { en: true });
  let article: ArticleInput;
  try {
    // The same rules as for a person. Everything that decides about publishing is set here and not taken from the answer.
    article = parse(articleInput, {
      kind: answer.kind, topic: answer.topic, level: answer.kind === 'explainer' ? answer.level : null,
      title: line(answer.title, 1000), summary: line(answer.summary, 2000),
      keyPoints: answer.keyPoints.map((p) => line(p, 1000)).filter(Boolean).slice(0, 3), body,
      seoTitle: fit(line(answer.seoTitle, 1000), 70), seoDescription: fit(line(answer.seoDescription, 1000), 170),
      sources: sources.map(({ name, url }) => ({ name, url })),
      imageUrl: null, imageAlt: '', imageCredit: '', writerId: null,
      videoId: (answer.video === null ? null : own.videos[answer.video]?.id) ?? null,
      termIds: pick(own.terms, answer.terms, 5), figureIds: pick(own.figures, answer.figures, 3),
      isSample: false, visibility: 'private',
    });
  } catch (error) {
    if (error instanceof ApiError) return { problem: error.message };
    throw error;
  }
  if (!article.summary) return { problem: 'The summary is missing.' };
  if (article.body.length < 300) return { problem: 'The text is far too short.' };
  if (article.kind === 'explainer' && !article.level) return { problem: 'An explainer needs a level.' };

  const fiveLine = fit(line(answer.fiveLine, 1000), 200);
  const all = [article.title, article.summary, ...article.keyPoints, article.body, article.seoTitle, article.seoDescription, fiveLine].join('\n');
  const warnings = findWarnings({ title: article.title, body: article.body, all }, sources, facts.filter((f) => !f.confirmed).length);
  if (/[^\n#]## /.test(article.body)) warnings.push('A heading is in the middle of a paragraph. Put it on a line of its own.');
  if (!facts.length) warnings.push('The draft names no facts with their sources.');
  return {
    warnings,
    draft: {
      article,
      notes: {
        homePlace: answer.homePlace, fiveLine, placeReason: line(answer.placeReason, 600), facts,
        warnings: [...warnings, ...(new Set(sources.map((s) => s.name)).size === 1 ? [ONE_SOURCE] : [])],
      },
    },
  };
}

/** Asks for a draft, and once more when the checks find something. Null when neither answer makes a usable article. */
export async function writeDraft(ai: Ai, sources: Source[], own: Own, signal: AbortSignal, beforeRetry: () => Promise<unknown>): Promise<Draft | null> {
  const labels = (list: OwnItem[]) => list.map((i) => i.label);
  const prompt = draftPrompt(
    sources.map((s) => ({ name: s.name, title: s.title, text: s.text.slice(0, MAX_SOURCE), date: s.published === null ? 'date not known' : dateOf(s.published) })),
    { videos: labels(own.videos), terms: labels(own.terms), figures: labels(own.figures) });
  const job = { system: DRAFT_SYSTEM, schema: draftAnswer, signal };
  // Compared with what the AI was shown.
  const shown = sources.map((s) => ({ ...s, text: s.text.slice(0, MAX_SOURCE) }));

  const answer = await ai.answer({ ...job, prompt });
  const first = judge(answer, shown, own);
  if ('draft' in first && !first.warnings.length) return first.draft;
  await beforeRetry();
  let second: ReturnType<typeof judge>;
  try {
    second = judge(await ai.answer({ ...job, prompt: retryPrompt(prompt, answer, 'problem' in first ? [first.problem] : first.warnings) }), shown, own);
  } catch (error) {
    // A first draft with warnings is better than none, also when the service has just stopped working.
    if (signal.aborted || !('draft' in first)) throw error;
    return first.draft;
  }
  if (!('draft' in second)) return 'draft' in first ? first.draft : null;
  return 'draft' in first && first.warnings.length < second.warnings.length ? first.draft : second.draft;
}

/** As people in Addis Ababa see the date. */
export const dateOf = (time: number) => new Date(time).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Addis_Ababa' });

/** `mayStill` runs first in the same transaction and throws when the round has to end. */
export const saveDraft = (db: Db, { article, notes }: Draft, itemIds: string[], mayStill: (client: PoolClient) => Promise<void>) =>
  transaction(db, async (client) => {
    await mayStill(client);
    const id = await insertArticle(client, { ...article, visibility: 'private' });
    await client.query('update content set awaiting_review = true, awaiting_since = now() where id = $1', [id]);
    await client.query('insert into draft_notes (article_id, home_place, five_line, place_reason, facts, warnings) values ($1, $2, $3, $4, $5, $6)',
      [id, notes.homePlace, notes.fiveLine, notes.placeReason, JSON.stringify(notes.facts), JSON.stringify(notes.warnings)]);
    const { rowCount } = await client.query(`update news_items set status = 'drafted', article_id = $1 where id = any($2::uuid[]) and status in ('new', 'skipped')`, [id, itemIds]);
    if (rowCount !== itemIds.length) throw new Error('A story was already used.');
    return id;
  });

