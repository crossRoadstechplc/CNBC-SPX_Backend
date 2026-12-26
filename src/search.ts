// The search over everything: stories, videos with their transcripts, lessons, words, prices and topics. Only what every visitor may see, in
// the results, in the excerpts and in the totals.
import { CONTENT_CARD } from './content.ts';
import type { Db } from './db.ts';
import { SUMMARY, TERM } from './editorial.ts';
import { readItems } from './prices/shown.ts';

/** Results of one group. The total counts all of them. */
const MOST = 20;
const EXCERPT = 140;
/** Characters before the match, when there is enough text after it. */
const LEAD = 45;

/** What was typed, as words. Null when there is too little to search for. */
export function readQuery(input: unknown): { query: string; words: string[] } | null {
  // Control characters, em dashes (no page shows one), and the marks that separate words in Ethiopic text count as spaces.
  const query = (typeof input === 'string' ? input : '').normalize('NFC').replace(/[\p{C}\u1361\u1362\u2014\u2015]+/gu, ' ').trim().slice(0, 100).trim();
  if ([...query].length < 2) return null;
  return { query, words: [...new Set(query.split(/\s+/))].slice(0, 8) };
}
const escaped = (text: string) => text.replace(/[\\%_]/g, '\\$&');
/** For `ilike`: the text with anything around it. */
export const pattern = (text: string) => `%${escaped(text)}%`;

/** $1 all words, $2 all of it together, $3 the same as a beginning. */
const score = (title: string, about: string) =>
  `case when ${title} ilike $3 then 4 when ${title} ilike $2 then 3 when ${title} ilike all($1::text[]) then 2 when ${about} ilike all($1::text[]) then 1 else 0 end`;

/** Around the first word ($4) that the title does not have, from the first of these texts that has it. No row when the title has them all. */
const excerptOf = (title: string, texts: string) => `left join lateral (
  select substr(f.t, greatest(f.at - 200, 1), least(f.at - 1, 200)) as before, substr(f.t, f.at, 300) as after, f.at > 201 as "cutBefore", char_length(f.t) > f.at + 299 as "cutAfter"
  from (select x.t, x.n, (select min(nullif(strpos(lower(x.t), lower(w)), 0)) from unnest($4::text[]) w where strpos(lower(${title}), lower(w)) = 0) as at
    from unnest(array[${texts}]) with ordinality x (t, n)) f
  where f.at is not null order by f.n limit 1) e on true`;
const PART = 'to_json(e) as excerpt';
interface Part { before: string; after: string; cutBefore: boolean; cutAfter: boolean }

/** At most 140 characters, cut between words where that is possible. */
export function excerpt(part: Part | null): string {
  if (!part?.after) return '';
  const flat = (text: string) => [...text.replace(/\s+/g, ' ')];
  const [before, after] = [flat(part.before.trimStart()), flat(part.after.trimEnd())];
  const room = EXCERPT - 2;
  let start = before.slice(-Math.min(before.length, Math.max(LEAD, room - after.length)));
  let end = after.slice(0, room - start.length);
  const [cutStart, cutEnd] = [part.cutBefore || start.length < before.length, part.cutAfter || end.length < after.length];
  if (cutStart) {
    const space = start.indexOf(' ');
    if (space >= 0) start = start.slice(space + 1);
  }
  if (cutEnd && after[end.length] !== ' ') {
    const space = end.lastIndexOf(' ');
    if (space > 0) end = end.slice(0, space);
  }
  return `${cutStart ? '…' : ''}${start.join('')}${end.join('').trimEnd()}${cutEnd ? '…' : ''}`;
}

/** The text of an article without its marks. */
const PLAIN_BODY = String.raw`regexp_replace(regexp_replace(a.body, '\[([^][\n]+)\]\(https://[^\s()<>"]+(?:\([^\s()<>"]*\)[^\s()<>"]*)*\)', '\1', 'g'), '\*\*|^(?:##|-|>)[ \t]+', '', 'gn')`;
const SOURCE_NAMES = `(select string_agg(s->>'name', ', ') from jsonb_array_elements(a.sources) s)`;
const KIND_WORDS = `case i.kind when 'currency' then 'currency currencies exchange rates' when 'commodity' then 'commodity commodities' else 'shares stocks' end`;

export async function searchAll(db: Db, input: unknown) {
  const asked = readQuery(input);
  if (!asked) return { groups: [] };
  const { query, words } = asked;
  const [every, together, first] = [words.map(pattern), pattern(query), `${escaped(query)}%`];
  const values = [every, together, first];
  const [articles, videos, terms, topics, prices] = await Promise.all([
    // First only which ones, so that nothing long is carried through the sorting. Their cards and excerpts are made for the few that are shown.
    db.query(
      `with found as (
         select a.id, a.kind = 'explainer' as lesson, a.published_at, ${score('a.title', 'a.summary')} as score
         from content a left join writers w on w.id = a.writer_id
         where a.kind <> 'video' and a.visibility = 'public'
           and concat_ws(' ', a.title, a.summary, array_to_string(a.key_points, ' '), a.body, w.name, ${SOURCE_NAMES}) ilike all($1::text[])),
       ranked as (select *, row_number() over (partition by lesson order by score desc, published_at desc, id desc) as place, count(*) over (partition by lesson)::int as total from found)
       select r.lesson, r.total, ${PART}, to_json(card) as item from ranked r join content a on a.id = r.id left join writers w on w.id = a.writer_id
       cross join lateral (select ${SUMMARY}) card
       ${excerptOf('a.title', `a.summary, array_to_string(a.key_points, ' '), ${PLAIN_BODY}, w.name, ${SOURCE_NAMES}`)}
       where r.place <= ${MOST} order by r.place`, [...values, words]),
    // Transcripts are long, so they are only opened when the short texts do not have all the words.
    db.query(
      `with found as (
         select id, published_at, ${score('title', 'caption')} as score from content
         where kind = 'video' and visibility = 'public' and (concat_ws(' ', title, caption, synopsis) ilike all($1::text[])
           or concat_ws(' ', title, caption, synopsis, transcript) ilike all($1::text[]))),
       ranked as (select *, count(*) over ()::int as total from found order by score desc, published_at desc, id desc limit ${MOST})
       select r.total, ${PART}, to_json(card) as item from ranked r join content v on v.id = r.id
       cross join lateral (select ${CONTENT_CARD} from content where id = v.id) card
       ${excerptOf('v.title', 'v.caption, v.synopsis, v.transcript')}
       order by r.score desc, r.published_at desc, r.id desc`, [...values, words]),
    db.query(
      `select count(*) over ()::int as total, to_json(card) as item from terms t cross join lateral (select ${TERM} from terms where id = t.id) card
       where concat_ws(' ', t.term, t.meaning) ilike all($1::text[]) order by ${score('t.term', 't.meaning')} desc, t.created_at desc, t.id limit ${MOST}`, values),
    db.query(
      `select slug, name from topics where visible and name ilike all($1::text[]) order by ${score('name', "''")} desc, position`, values),
    readItems(db, `i.visible and concat_ws(' ', i.name, i.code, ${KIND_WORDS}) ilike all($1::text[])`, [every]),
  ]);

  const hits = (type: 'article' | 'video', rows: any[]) => rows.map((r) => ({ type, [type]: r.item, excerpt: excerpt(r.excerpt) }));
  const group = (kind: string, total: number | undefined, results: object[]) => (results.length ? [{ kind, total: total ?? results.length, results }] : []);
  const [stories, lessons] = [articles.rows.filter((r) => !r.lesson), articles.rows.filter((r) => r.lesson)];
  const typed = query.toLowerCase();
  const points = ({ name, code }: { name: string; code: string }) => {
    const names = [name.toLowerCase(), code.toLowerCase()];
    if (names.some((n) => n.startsWith(typed))) return 3;
    if (names.some((n) => n.includes(typed))) return 2;
    return words.every((w) => names.some((n) => n.includes(w.toLowerCase()))) ? 1 : 0;
  };
  // An item without a price, or whose only price still waits for an admin, is not on the site.
  const priced = prices.filter((p) => p.price).sort((a, b) => points(b.item) - points(a.item));
  return {
    groups: [
      ...group('stories', stories[0]?.total, hits('article', stories)),
      ...group('videos', videos.rows[0]?.total, hits('video', videos.rows)),
      ...group('lessons', lessons[0]?.total, hits('article', lessons)),
      ...group('words', terms.rows[0]?.total, terms.rows.map((r) => ({ type: 'term', term: r.item }))),
      ...group('prices', priced.length, priced.slice(0, MOST).map(({ item: { id, kind, name, code, unit, decimals }, price }) => (
        { type: 'price', item: { id, kind, name, code, unit, decimals, price } }))),
      ...group('topics', topics.rows.length, topics.rows.map((topic) => ({ type: 'topic', topic }))),
    ],
  };
}
