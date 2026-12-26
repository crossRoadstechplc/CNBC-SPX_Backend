// Finds the price of an item in the tables of a page, without AI. Wrong numbers are worse than none: whatever is not clear is left out,
// with a reason that an admin can read.
import { checkDay, datesIn, dayAt, numberIn, sameUnit, unitOf, type Page, type Table } from './page.ts';

export type PriceKind = 'currency' | 'commodity' | 'share';
export interface Wanted { id: string; kind: PriceKind; name: string; code: string; unit: string }
export interface Reading { value: number; selling: number | null; day: string }
/** `unclear`: the AI may look at it. `wrong`: the numbers themselves are no good, so the AI is not asked about them. */
export type Result = { price: Reading } | { unclear: true } | { wrong: string };

// ---------------------------------------------------------------- names

/** Codes that are also ordinary words are left out. */
const CURRENCIES = new Set(Intl.supportedValuesOf('currency').filter((c) => !['ALL', 'TOP', 'TRY', 'CUP', 'ETB'].includes(c)));
export const words = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\bs\.? ?c\.?$|\bshare company$/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const inOrder = (text: string) => words(text).split(' ').sort().join(' ');
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wholeCode = (code: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(code)}(?![\\p{L}\\p{N}])`, 'u');

/** Whether a cell names this item and nothing else. `per` is 100 for "100 JPY". */
export function names(cell: string, item: Wanted): { per: number } | null {
  let text = cell.trim();
  let per = 1;
  if (!text || text.length > 150) return null;
  if (item.kind === 'currency') {
    const numbers = text.match(/\d+/g) ?? [];
    if (numbers.length > 1 || (numbers.length === 1 && !['1', '10', '100', '1000'].includes(numbers[0]!))) return null;
    if (numbers.length) {
      per = Number(numbers[0]);
      text = text.replace(/\d+/, ' ').replace(/\(\s*\)/, ' ').trim();
    }
  }
  // "Gold (USD/oz)": the unit is checked on its own.
  else text = text.replace(/\(([^()]*)\)/g, (all, inside: string) => (Object.values(unitOf(inside)).some(Boolean) ? ' ' : all)).trim();
  if (item.code && text.toUpperCase() === item.code.toUpperCase()) return { per };
  if (inOrder(text) === inOrder(item.name) && words(text)) return { per };
  const place = item.code ? wholeCode(item.code).exec(text) : null;
  if (!place) return null;
  const rest = `${text.slice(0, place.index)} ${text.slice(place.index + item.code.length)}`;
  if (item.kind === 'currency') {
    // A pair such as EUR/USD is the price of one in the other, and ETB/USD is the wrong way round.
    if ((rest.match(/[A-Z]{3,}/g) ?? []).some((w) => CURRENCIES.has(w))) return null;
    if (/\bETB\b|\bbirr\b/i.test(text.slice(0, place.index))) return null;
    return { per };
  }
  // Codes of companies and goods are often ordinary words, so here the rest must be the name, or stand apart from the code.
  if (inOrder(rest) === inOrder(item.name)) return { per };
  return new RegExp(`^${escaped(item.code)}\\s*[-\\u2013\\u2014:(|]|\\(${escaped(item.code)}\\)`).test(text) ? { per } : null;
}

/** Whether a line of text speaks of this item, and where. */
export function mentions(text: string, item: Wanted): { at: number; end: number }[] {
  const patterns: RegExp[] = [];
  if (item.code) patterns.push(new RegExp(wholeCode(item.code).source, 'gu'));
  const parts = words(item.name).split(' ').filter(Boolean).map(escaped);
  if (parts.length) patterns.push(new RegExp(`(?<![\\p{L}\\p{N}])${parts.join('[^\\p{L}\\p{N}]{1,3}')}(?![\\p{L}\\p{N}])`, 'giu'));
  return patterns.flatMap((p) => [...text.matchAll(p)].map((m) => ({ at: m.index, end: m.index + m[0].length }))).sort((a, b) => a.at - b.at);
}
export const otherCurrency = (text: string, code: string) => (text.match(/(?<![A-Za-z])[A-Z]{3}(?![A-Za-z])/g) ?? []).some((w) => w !== code && CURRENCIES.has(w));

// ---------------------------------------------------------------- numbers that belong together

/** Banks keep a few percent between the two. More means that two numbers do not belong together. */
const MAX_SPREAD = 1.15;
export function currencyProblem(buying: number, selling: number | null): string | null {
  if (!(buying > 0) || buying >= 1e6) return 'the buying price makes no sense';
  if (selling === null) return null;
  if (selling < buying) return `buying (${buying}) is higher than selling (${selling})`;
  return selling / buying > MAX_SPREAD ? `buying (${buying}) and selling (${selling}) are too far apart` : null;
}

const HEADS = /\b(buy|sell|purchas|sale|price|rate|last|clos|open|high|low|code|currency|name|symbol|ticker|company|security|commodity|product|item|unit|change|chg|volume|date|cash|transaction|spread)|መግዣ|መሸጫ|ዋጋ/i;
const BUYING = /\bbuy|\bpurchas|\bbid\b|መግዣ/i;
const SELLING = /\bsell|\bsale|\bask\b|\boffer\b|መሸጫ/i;
/** Not what the item costs today. */
export const NOT_NOW = /average|weighted|\bavg\b|previous|\bprev\b|yesterday|last (week|month|year)|histor|archive|parallel|black|forecast|\bmid\b/i;
const BEST = /\b(last|latest|clos(?:e|ing)|current|today)/i;
const PRICE = /\b(price|rate|spot|settle(?:ment)?)\b|ዋጋ/i;
const NO_PRICE = /change|\bchg|%|percent|\bopen|\bhigh|\blow|volume|\bvol\b|turnover|\bcap|\bshares?\b|trades?\b|deals|\bdate\b|\btime\b|year|\bytd|week|month|number|\bno\b|rank|\bbid\b|\bask\b|quantity|\bqty\b|\bunits?\b|traded|\bsell|\bbuy|\bp\/?e\b|dividend|nominal|\bpar\b/i;
const plainHead = (head: string) => head.replace(/\blast trade[ds]?( price)?\b/i, 'last price').replace(/\b(share|unit) price\b|\bprice per (share|unit)\b/i, 'price');
const IS_UNIT = /\bunits?\b|\bquantity\b|\bmeasure/i;

interface Hit { section: number; rank: number; result: Result }

function readRow(table: Table, headers: string[], section: string, r: number, item: Wanted, per: number, page: Page, now: string): { rank: number; result: Result } | null {
  const row = table.rows[r]!;
  const numbers = row.cells.map(numberIn);
  // One cell over several columns is one number.
  const at = numbers.flatMap((n, i) => (n && !(i && row.cells[i] === row.cells[i - 1] && headers[i] === headers[i - 1]) ? [i] : []));
  if (!at.length) return null;
  const head = (i: number) => headers[i] ?? '';
  const about = (i: number) => `${section} ${head(i)}`;
  const unitAt = headers.findIndex((h, i) => IS_UNIT.test(h) && !PRICE.test(h) && row.cells[i]);

  const dateAt = headers.findIndex((h, i) => /\bdate\b|updated|as of/i.test(h) && !/list|found|matur|issue/i.test(h) && datesIn(row.cells[i] ?? '', now).length === 1);
  const done = (value: number, selling: number | null): Result => {
    const day = dateAt >= 0 ? checkDay(datesIn(row.cells[dateAt]!, now)[0]!.day, now) : dayAt(page.lines, row.line, now);
    return 'wrong' in day ? day : { price: { value, selling, day: day.day } };
  };

  if (item.kind === 'currency') {
    const labelled = headers.some((h) => BUYING.test(h) || SELLING.test(h));
    const pairs: [number, number | null][] = [];
    if (labelled) {
      const buying = headers.flatMap((h, i) => (BUYING.test(h) && !SELLING.test(h) ? [i] : []));
      for (const i of buying) {
        const next = buying.find((b) => b > i) ?? Infinity;
        // Usually right after it. With only one of each, the order does not matter.
        const sells = headers.flatMap((h, s) => (SELLING.test(h) && !BUYING.test(h) && (buying.length === 1 || (s > i && s < next)) ? [s] : []));
        if (sells.length > 1) return { rank: 1, result: { unclear: true } };
        pairs.push([i, sells[0] ?? null]);
      }
    } else if (at.length === 2) pairs.push([at[0]!, at[1]!]);
    const now_ = pairs.filter(([i]) => !NOT_NOW.test(about(i)));
    if (pairs.length && !now_.length) return null;
    const rankOf = (i: number) => {
      if (/cash/i.test(section) !== /transaction/i.test(section)) return /cash/i.test(section) ? 0 : 1;
      return /cash/i.test(head(i)) && !/transaction/i.test(head(i)) ? 0 : 1;
    };
    const filled = now_.filter(([i]) => numbers[i]).sort((a, b) => rankOf(a[0]) - rankOf(b[0]));
    if (!filled.length) return now_.length ? null : { rank: 1, result: { unclear: true } };
    const [b, s] = filled[0]!;
    const rank = rankOf(b);
    const [buying, selling] = [numbers[b]!, s === null ? null : numbers[s]];
    if (s !== null && !selling) return { rank, result: { wrong: 'the selling price is missing' } };
    let units = per;
    if (unitAt >= 0) {
      const n = numbers[unitAt]?.value;
      if (n !== undefined && ![1, 10, 100, 1000].includes(n)) return { rank, result: { wrong: 'the number of units is not clear' } };
      if (n !== undefined) units = Math.max(n, per);
    }
    for (const n of [buying, selling]) {
      if (n && (unitOf(n.words).money ?? 'birr') !== 'birr') return { rank, result: { wrong: 'the price is not in birr' } };
    }
    const exact = (n: number) => Number((n / units).toPrecision(12));
    const problem = currencyProblem(exact(buying.value), selling ? exact(selling.value) : null);
    return { rank, result: problem ? { wrong: problem } : done(exact(buying.value), selling ? exact(selling.value) : null) };
  }

  let column: number;
  const own = unitOf(item.unit);
  if (headers.some((h) => PRICE.test(h) || BEST.test(h) || NO_PRICE.test(h))) {
    const usable = at.filter((i) => !NO_PRICE.test(plainHead(head(i))) && !NOT_NOW.test(about(i)));
    let best = usable.filter((i) => BEST.test(head(i)));
    if (!best.length) best = usable.filter((i) => PRICE.test(head(i)));
    // "Price (ETB)" next to "Price (USD)".
    if (best.length > 1) {
      const fitting = best.filter((i) => unitOf(head(i)).money === own.money && own.money);
      if (fitting.length) best = fitting;
    }
    if (!best.length) return usable.length || !at.some((i) => NOT_NOW.test(about(i))) ? { rank: 1, result: { unclear: true } } : null;
    if (best.length > 1) return { rank: 1, result: { unclear: true } };
    column = best[0]!;
  } else {
    if (NOT_NOW.test(section)) return null;
    if (at.length !== 1) return { rank: 1, result: { unclear: true } };
    column = at[0]!;
  }
  const { value, words: beside } = numbers[column]!;
  if (!(value > 0)) return { rank: 1, result: { wrong: 'the price is zero' } };
  const nameCell = row.cells.find((c) => names(c, item)) ?? '';
  const places = [beside, unitAt >= 0 ? row.cells[unitAt]! : '', head(column), nameCell.replace(item.name, ''), section].map(unitOf);
  const unit = { money: places.find((u) => u.money)?.money ?? null, per: item.kind === 'share' ? null : places.find((u) => u.per)?.per ?? null };
  if (!sameUnit(unit, own)) return { rank: 1, result: { wrong: `the page gives it in ${[unit.money, unit.per].filter(Boolean).join(' per ')} and not in ${item.unit}` } };
  return { rank: 1, result: done(value, null) };
}

/** Null when no table has a row for it. Cash prices come first, and then the first table. */
export function findInTables(page: Page, item: Wanted, now: string): Result | null {
  const hits: Hit[] = [];
  let sections = 0;
  for (const table of page.tables) {
    let headers: string[] = [];
    let section = table.title;
    let dataSince = true;
    sections++;
    for (const [r, { cells }] of table.rows.entries()) {
      const filled = [...new Set(cells.filter(Boolean))];
      const named = cells.filter((c) => c && !numberIn(c)).slice(0, 4).map((c) => names(c, item)).find((n) => n !== null);
      if (!cells.some(numberIn)) {
        if (named) continue;
        if (filled.length === 1 && !HEADS.test(filled[0]!.replace(/\b(cash|transaction|rates?|prices?)\b/gi, ''))) {
          section = filled[0]!;
          sections++;
          dataSince = true;
        } else if (cells.some((c) => HEADS.test(c))) {
          if (dataSince) {
            headers = [];
            if (r) sections++;
          }
          headers = Array.from({ length: Math.max(cells.length, headers.length) }, (_, i) => (
            headers[i] && headers[i] !== cells[i] ? `${headers[i]} ${cells[i] ?? ''}` : cells[i] || headers[i] || ''));
          dataSince = false;
        }
        continue;
      }
      dataSince = true;
      // No real page has an item this often.
      if (!named || hits.length >= 100) continue;
      const hit = readRow(table, headers, section, r, item, named.per, page, now);
      if (hit) hits.push({ section: sections, ...hit });
    }
  }
  const first = hits.sort((a, b) => a.rank - b.rank || a.section - b.section)[0];
  if (!first) return null;
  const same = hits.filter((h) => h.rank === first.rank && h.section === first.section);
  if (same.some((h) => JSON.stringify(h.result) !== JSON.stringify(first.result))) return { wrong: 'it is on the page twice with different prices' };
  return first.result;
}
