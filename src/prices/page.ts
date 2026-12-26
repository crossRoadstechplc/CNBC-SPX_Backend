// Turns a web page into lines and tables, and reads numbers, units and days. Outlets write these texts, so odd input must neither be slow
// nor become a wrong number: whatever can be read in two ways is not read at all.
import { decodeEntities, oneLine, tokens } from '../newsroom/html.ts';

const MAX_LINES = 5000;
const MAX_COLUMNS = 60;

export interface Line { text: string; table: boolean }
export interface Row { cells: string[]; line: number }
export interface Table { title: string; rows: Row[] }
/** `about`: the title and the main heading, so what the whole page is about. */
export interface Page { lines: Line[]; tables: Table[]; about: string }

const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'em', 'font', 'i', 'img', 'label', 'mark', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'wbr']);

interface OpenTable {
  table: Table;
  row: string[] | null;
  cell: { text: string; columns: number; rows: number } | null;
  caption: string | null;
  /** Cells that reach down into the next rows, by column. */
  down: Map<number, { text: string; left: number }>;
}

export function readPage(html: string): Page {
  const page: Page = { lines: [], tables: [], about: '' };
  const open: OpenTable[] = [];
  let line = '';
  /** The heading right before a table is its title. */
  let heading = '';
  let inScript = false;
  let titleAt = 0;

  const clean = (text: string, max: number) => oneLine(decodeEntities(text), max);
  const flush = (isHeading = false) => {
    const text = clean(line, 5000);
    line = '';
    if (!text) return;
    if (page.lines.length < MAX_LINES) page.lines.push({ text, table: false });
    heading = isHeading ? text.slice(0, 200) : '';
  };
  const reach = (t: OpenTable) => {
    for (let below; (below = t.down.get(t.row!.length)); ) {
      t.row!.push(below.text);
      if (--below.left <= 0) t.down.delete(t.row!.length - 1);
    }
  };
  const endCell = (t: OpenTable) => {
    if (!t.cell || !t.row) return;
    const { columns, rows } = t.cell;
    const text = clean(t.cell.text, 500);
    t.cell = null;
    for (let i = 0; i < columns && t.row.length < MAX_COLUMNS; i++) {
      if (rows > 1) t.down.set(t.row.length, { text, left: rows - 1 });
      t.row.push(text);
    }
  };
  const endRow = (t: OpenTable) => {
    endCell(t);
    if (!t.row) return;
    if (t.row.length < MAX_COLUMNS) reach(t);
    const cells = t.row;
    t.row = null;
    if (!cells.some(Boolean) || page.lines.length >= MAX_LINES) return;
    t.table.rows.push({ cells, line: page.lines.length });
    page.lines.push({ text: cells.filter((c, i) => c && c !== cells[i - 1]).join(' | '), table: true });
  };

  for (const token of tokens(html)) {
    const t = open.at(-1);
    if ('text' in token) {
      if (inScript) continue;
      if (!t) line += token.text;
      else if (t.caption !== null) t.caption += token.text;
      else if (t.cell) t.cell.text += token.text;
      continue;
    }
    const { name, close } = token;
    if (name === 'script') {
      inScript = !close;
      continue;
    }
    if (name === 'title') {
      // The reader of tags leaves its text out, because it is not on the page itself.
      if (!close) titleAt = token.end;
      else if (!page.about) page.about = clean(html.slice(titleAt, token.start), 300);
      continue;
    }
    if (name === 'table') {
      if (close) {
        if (t) {
          endRow(t);
          open.pop();
        }
        continue;
      }
      if (!t) flush();
      const table: Table = { title: t ? '' : heading, rows: [] };
      heading = '';
      page.tables.push(table);
      open.push({ table, row: null, cell: null, caption: null, down: new Map() });
      continue;
    }
    if (!t) {
      // A space, so that a footnote or a second number never grows onto the first one.
      if (INLINE.has(name)) line += ' ';
      else {
        if (close && name === 'h1') page.about += ` ${clean(line, 300)}`;
        flush(close && /^h[1-6]$/.test(name));
      }
      continue;
    }
    if (name === 'caption') {
      if (!close) t.caption = '';
      else if (t.caption !== null) {
        t.table.title = clean(t.caption, 200);
        t.caption = null;
      }
    } else if (name === 'tr') {
      endRow(t);
      if (!close) t.row = [];
    } else if (name === 'td' || name === 'th') {
      endCell(t);
      if (close) continue;
      t.row ??= [];
      if (t.row.length >= MAX_COLUMNS) continue;
      reach(t);
      const span = (which: string, max: number) => Math.min(max, Math.max(1, Number(new RegExp(`\\b${which}\\s*=\\s*["']?(\\d{1,4})`, 'i').exec(token.attributes)?.[1] ?? 1)));
      t.cell = { text: '', columns: span('colspan', 30), rows: span('rowspan', 200) };
    } else if (t.cell) t.cell.text += ' ';
  }
  while (open.length) endRow(open.pop()!);
  flush();
  return page;
}

// ---------------------------------------------------------------- numbers

/** "1,234.50", "1 234.50", "162,1768" and "1.234,50", but nothing that is only partly a number. */
export function plainNumber(text: string): number | null {
  if (text.length > 30) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text) || /^\d{1,3}( \d{3})+(\.\d+)?$/.test(text)) return Number(text.replace(/[, ]/g, ''));
  if (/^\d{1,3}(\.\d{3})+,\d+$/.test(text) || /^\d+,\d+$/.test(text)) return Number(text.replaceAll('.', '').replace(',', '.'));
  return null;
}

export interface Unit { money: string | null; per: string | null }
const MONEY: [string, RegExp][] = [
  // "USd" with a small d is the cent, a hundredth of "USD".
  ['cent', /\bUSd\b/], ['cent', /\bUSc\b|¢|\bcents?\b|\bUSX\b/i], ['birr', /\bETB\b|\bbirr\b|\bbr\b|ብር/i], ['usd', /\bUSD\b|(?<![A-RT-Z])\$|\bdollars?\b/i],
  ['eur', /€|\bEUR\b|\beuros?\b/i], ['gbp', /£|\bGBP\b/i], ['kes', /\bKES\b|\bKSh\b/i], ['cny', /\bCNY\b|\bRMB\b|\byuan\b/i], ['inr', /₹|\bINR\b/i]];
const PER: [string, RegExp][] = [
  ['kilogram', /\b(kgs?|kilos?|kilograms?)\b/i], ['pound', /\b(lbs?|pounds?)\b/i], ['ounce', /\b(oz|ozt|ounces?)\b/i], ['barrel', /\b(bbls?|barrels?)\b/i],
  ['tonne', /\b(mt|t|tonnes?|tons?)\b/i], ['quintal', /\b(quintals?|qtl)\b/i], ['bushel', /\b(bushels?|bu)\b/i], ['gram', /\b(g|gr|grams?)\b/i]];
export const unitOf = (text: string): Unit => ({
  money: MONEY.find(([, words]) => words.test(text))?.[0] ?? null, per: PER.find(([, words]) => words.test(text))?.[0] ?? null });
/** False only when both say something and it is not the same. */
export const sameUnit = (a: Unit, b: Unit) => (!a.money || !b.money || a.money === b.money) && (!a.per || !b.per || a.per === b.per);

/** The unit when a text is nothing but one, with both the money and the amount: "ETB per gram", but not "ETB" or "ETB per 100 grams". */
export function onlyUnit(text: string): Unit | null {
  let rest = text;
  const take = (list: [string, RegExp][]) => {
    const kinds = new Set<string>();
    for (const [kind, pattern] of list) {
      if (!pattern.test(rest)) continue;
      kinds.add(kind);
      rest = rest.replace(new RegExp(pattern.source, `g${pattern.flags}`), ' ');
    }
    return kinds.size === 1 ? [...kinds][0]! : null;
  };
  const money = take(MONEY);
  const per = take(PER);
  return money && per && !/[\p{L}\p{N}%]/u.test(rest.replace(/\b(per|an?|in|us|troy|metric)\b/gi, ' ')) ? { money, per } : null;
}

/** A cell that holds one number and at most a unit. A percent or anything with a sign is a change and not a price. */
export function numberIn(cell: string): { value: number; words: string } | null {
  const [, before = '', number, after = ''] = /^([^\d]{0,20}?)(\d[\d., ]*\d|\d)([^\d]{0,20})$/.exec(cell) ?? [];
  if (!number || /[%+\-\u2212\u2013\u2014()▲▼↑↓*~<>]/.test(before + after)) return null;
  const value = plainNumber(number);
  if (value === null) return null;
  const words = `${before} ${after}`.trim();
  const { money, per } = unitOf(words);
  return words && !money && !per ? null : { value, words };
}

// ---------------------------------------------------------------- days

const DAY_MS = 86_400_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATES = new RegExp(
  `\\b${MONTH}\\.? {0,2}(\\d{1,2})(?:st|nd|rd|th)?,? {0,2}(\\d{4})\\b|\\b(\\d{1,2})(?:st|nd|rd|th)?[ \\-/]{0,2}${MONTH}[.,]?[ \\-/]{0,2}(\\d{4})\\b`
  + '|\\b(\\d{4})[\\-/.](\\d{1,2})[\\-/.](\\d{1,2})\\b|(?<![\\d.])(\\d{1,2})[\\-/.](\\d{1,2})[\\-/.](\\d{4})\\b(?![.\\-/]\\d)', 'gi');

/** Today in Addis Ababa, always UTC+3, as "2026-12-25". */
export const today = (now = Date.now()) => new Date(now + 3 * 3_600_000).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

function dayOf(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1990 && year < 2200 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
}

export interface Found { day: string | null; at: number; end: number }
/** `day` is null for a date that can be read in two ways, such as 03/04/2026, unless only one of them was in the last days. */
export function datesIn(text: string, now: string): Found[] {
  const found: Found[] = [];
  for (const m of text.matchAll(DATES)) {
    const place = { at: m.index, end: m.index + m[0].length };
    const month = (word: string) => MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;
    if (m[10]) {
      const both = [dayOf(+m[12]!, +m[11]!, +m[10]), dayOf(+m[12]!, +m[10], +m[11]!)].filter((d) => d !== null);
      const all = [...new Set(both)];
      const recent = all.filter((d) => daysBetween(d, now) >= 0 && daysBetween(d, now) <= 10);
      if (all.length) found.push({ day: all.length === 1 ? all[0]! : recent.length === 1 ? recent[0]! : null, ...place });
      continue;
    }
    const day = m[1] ? dayOf(+m[3]!, month(m[1]), +m[2]!) : m[4] ? dayOf(+m[6]!, month(m[5]!), +m[4]) : dayOf(+m[7]!, +m[8]!, +m[9]!);
    if (day) found.push({ day, ...place });
  }
  return found;
}

const NEAR = 600;
const FAR = 3000;
const AFTER = 300;
const SAYS_WHEN = /applicable|\bas (?:of|at|on)|effective|updated?|valid|\bdate\b|(?:rates?|prices?) (?:for|on|of)/i;
const OLDEST_DAYS = 10;

/**
 * The day that the prices on a line are for: the nearest date before it, or one after it that says so. Rows of tables in between do not
 * count as distance. Without any date it is today, because the page was read today.
 */
export function dayAt(lines: Line[], at: number, now: string): { day: string } | { wrong: string } {
  let found: Found | undefined;
  let distance = 0;
  // Rows of a table with a date in each are looked at by their column (tables.ts), so the line itself does not count.
  for (let i = at - 1; i >= 0 && distance < FAR && !found; i--) {
    const { text, table } = lines[i]!;
    // Two dates in one row belong to that row, such as the day a company was listed.
    const dates = table && text.split(' | ').length > 2 ? [] : datesIn(text, now);
    if (dates.length && (distance < NEAR || SAYS_WHEN.test(text))) found = dates.at(-1);
    if (!table) distance += text.length;
  }
  distance = 0;
  for (let i = at + 1; i < lines.length && distance < AFTER && !found; i++) {
    const { text, table } = lines[i]!;
    if (table) continue;
    if (SAYS_WHEN.test(text)) found = datesIn(text, now)[0];
    distance += text.length;
  }
  return checkDay(found ? found.day : now, now);
}

export function checkDay(day: string | null, now: string): { day: string } | { wrong: string } {
  if (day === null) return { wrong: 'the date on the page can be read in two ways' };
  if (daysBetween(day, now) < 0) return { wrong: `the page gives a day that has not come yet (${day})` };
  if (daysBetween(day, now) > OLDEST_DAYS) return { wrong: `the prices on the page are old (${day})` };
  return { day };
}
