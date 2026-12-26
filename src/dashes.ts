// The owner's rule: no text on any page has an em dash. This turns one into the punctuation that a person would have chosen instead, in
// everything that is saved (parse) and in every answer (json, both in http.ts), so that older texts are covered too.

const MARK = '\u2014';
const ANY = /[\u2014\u2015]|&(?:mdash|horbar|#0*821[23]|#x0*201[45]);/i;
const ALL = new RegExp(ANY, 'gi');
/** Whether a text has any. Also for a whole JSON answer at once. */
export const hasDash = (text: string) => ANY.test(text);

const ONE_ADDRESS = /^https?:\/\/[^\s/?#\u2014\u2015]+(?:[/?#]\S*)?$/i;
/** An address in a Markdown link, any other address in a text, or a dash with everything that belongs to it. An address ends before a dash, unless its path goes on. */
const TOKEN = new RegExp([
  String.raw`\]\(\s*https?:\/\/(?:[^\s()]|\([^\s()]*\))*\)`,
  String.raw`https?:\/\/[^\s<>"()/${MARK}]+(?:\/(?:[^\s<>"${MARK}]|(?<![)\]])${MARK}(?=[\p{L}\p{N}_%]))*)?`,
  String.raw`${MARK}(?:[^\S\r\n]*${MARK})*[^\S\r\n]*`].join('|'), 'giu');

const DAY_OR_MONTH = `(?:(?:Jan|Febr)uary|March|April|May|June|July|August|(?:Septem|Octo|Novem|Decem)ber|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|Mon|Tue|Wed|Thu|Fri|Sat|Sun)`;
const RANGE_START = new RegExp(String.raw`(?:(?:^|[^\p{L}\p{N}])${DAY_OR_MONTH}|\p{N}(?:%|°[CF]?|st|nd|rd|th|am|pm|bn|km|kg|[kmb])?)$`, 'iu');
const RANGE_END = new RegExp(String.raw`^(?:[$€£~]?\p{N}|${DAY_OR_MONTH}(?![\p{L}\p{N}]))`, 'u');
/** All that stands before a dash which begins a line: its marks, a number of a list, an opening quote. */
const LINE_START = /^\s*(?:(?:#{1,6}|>|[-*\u2022]|\d{1,3}[.)])\s+)*["'\u201C\u2018\u00AB([]*(?:\*\*)?["'\u201C\u2018\u00AB([]*$/;
const ETHIOPIC = /[\u1200-\u135A\u1369-\u139F\u2D80-\u2DDF\uAB01-\uAB2E]/;
/** Punctuation that already separates. The Ethiopic marks are at the end. */
const STOPS = /[.,:;?!\u2026\u1361-\u1368]/;
/** How much of a line is looked at. Enough for a word and its marks, and it keeps long transcripts fast. */
const NEAR = 60;

const trimSpaces = (text: string) => {
  let end = text.length;
  while (end > 0 && /[^\S\r\n]/.test(text[end - 1]!)) end--;
  return text.slice(0, end);
};
const boldMarks = (text: string) => text.split('**').length - 1;

export interface DashOptions {
  /** Also an en dash with spaces around it, which is the same thing in disguise. For what the AI writes; ranges like 2020\u20132025 stay. */
  en?: boolean;
  /** Never longer than before, for a text that fills its field to the last character. */
  tight?: boolean;
}

/** The text without em dashes (U+2014, U+2015 and their HTML names). Everything else stays letter for letter, above all addresses, marks and line breaks. */
export function withoutDashes(input: string, { en = false, tight = false }: DashOptions = {}): string {
  const wanted = en ? input.replace(/(?<=^|\s)\u2013(?=\s|$)/gm, MARK) : input;
  if (!hasDash(wanted) || ONE_ADDRESS.test(input)) return input;
  const text = wanted.replace(ALL, MARK);

  let out = '';
  /** The end of the line so far, whether that is all of it, and whether bold text is open there. */
  let near = '', whole = true, bold = false;
  /** Whether the line above is an item of a list. */
  let list = false;
  const add = (part: string) => {
    out += part;
    const from = part.lastIndexOf('\n') + 1;
    const last = part.slice(from);
    if (from) {
      const lines = (near + part.slice(0, from - 1)).split('\n');
      list = (whole || lines.length > 1) && /^\s*- /.test(lines.at(-1)!);
      [near, whole, bold] = ['', true, false];
    }
    if (boldMarks(last) % 2) bold = !bold;
    if (near.length + last.length > NEAR) whole = false;
    near = (near + last).slice(-NEAR);
  };

  let from = 0;
  for (const match of text.matchAll(TOKEN)) {
    const [found] = match;
    if (found[0] !== MARK) {
      // The same address for every browser, without the sign.
      if (found[0] !== ']' && found.includes(MARK)) {
        add(text.slice(from, match.index) + found.replaceAll(MARK, encodeURIComponent(MARK)));
        from = match.index + found.length;
      }
      continue;
    }
    const between = text.slice(from, match.index);
    const kept = trimSpaces(between);
    const spaces = between.slice(kept.length);
    add(kept);
    from = match.index + found.length;

    const room = spaces.length + found.length;
    const after = text.slice(from, from + NEAR);
    const next = after[0] === undefined || after[0] === '\n' || after[0] === '\r' ? '' : after[0];
    const fit = (separator: string) => (tight && separator.length > room ? '-' : separator);
    const put = (separator: string) => add(fit(separator));

    const closes = after.startsWith('**') && bold;
    if (closes && near.endsWith('**')) { add('-'); continue; }
    if (whole && LINE_START.test(`${near}${spaces}`)) {
      const marks = near.trim();
      if (!next) { if (!marks) add(`${spaces}-`); continue; }
      if (marks) { add(/["'\u201C\u2018\u00AB(*[]$/.test(near) && !/^\s*\*$/.test(near) ? '' : spaces); continue; }
      // One of several lines that start like this is a list. A single one is a speaker, or who said the line above.
      const item = list || new RegExp(`^[^\\n]*\\n[^\\S\\n]*${MARK}`).test(text.slice(from, from + 2000));
      const digit = /\p{N}/u.test(next) && !/\s$/.test(found);
      add(spaces + (digit ? '-' : item ? (tight && room - spaces.length < 2 ? '' : '- ') : ''));
      continue;
    }

    if (!next) {
      // A sentence that goes on in the next line.
      if (/[\p{L}\p{N}]$/u.test(near) && /^\r?\n[^\S\n]*\p{Ll}/u.test(after)) add(',');
      continue;
    }
    const opened = bold && near.endsWith('**');
    if (opened || /[([{\u201C\u2018\u00AB]$/.test(near) || /(?:^|[\s([])["']$/.test(near)) {
      if (opened && !/\s\*\*$/.test(near) && near !== '**') add(' ');
      continue;
    }
    const closingQuote = /["'\u201D\u2019\u00BB]/.test(next) && !/^["'][\p{L}\p{N}]/u.test(after);
    if (closingQuote || /[)\]}]/.test(next)) continue;

    const words = near.replace(/[*"'\u201D\u2019\u00BB)\]]+$/, '');
    const start = after.replace(/^[*"'\u201C\u2018\u00AB([]+/, '');
    const quoted = /["'\u201D\u2019\u00BB]\**$/.test(near);
    const before = words.at(-1) ?? '';
    if (closes) {
      // The bold text ends here, so the space goes behind its mark.
      add(`${STOPS.test(before) ? '' : ETHIOPIC.test(before) ? fit(' -') : ','}**`);
      from += 2;
      if (!tight && /^[\p{L}\p{N}]/u.test(text.slice(from, from + 2))) add(' ');
      continue;
    }
    if (STOPS.test(next)) continue;
    if (STOPS.test(before)) {
      put((quoted && /^\p{Lu}/u.test(start)) || (before === '.' && /^\p{Ll}/u.test(start)) ? ' - ' : ' ');
    } else if (RANGE_START.test(words) && RANGE_END.test(start)) put(spaces ? ' - ' : '-');
    else if (spaces && !/\s$/.test(found) && /\p{N}/u.test(next)) add(`${spaces}-`);
    else if (!spaces && !/\s$/.test(found) && /(?:^|[^\p{L}\p{N}])[A-Z]$/u.test(words) && /^[A-Z](?![\p{L}\p{N}])/u.test(start) && !/I$/.test(words)) add('-');
    else if (!ETHIOPIC.test(before) && !ETHIOPIC.test(start[0] ?? '') && /[\p{L}\p{N}\p{M}%\u00B0]/u.test(before) && /^[$\u20AC\u00A3]?[\p{L}\p{N}]/u.test(start)) put(', ');
    else put(' - ');
  }
  add(text.slice(from));
  return out;
}

/** Never touched: what a person signs in with, and what only computers read. */
const NOT_TEXT = new Set(['password', 'email', 'token', 'verifier', 'nextCursor', 'videoPath', 'youtubeId']);
const DEEPEST = 30;

/** The same for every text inside a value, such as the body of a request. A value that is a text itself stays, because nobody can say what it is. */
export function cleanTexts<T>(value: T, options?: DashOptions): T {
  const walk = (part: unknown, name: string, depth: number): unknown => {
    if (typeof part === 'string') return depth === 0 || NOT_TEXT.has(name) ? part : withoutDashes(part, options);
    if (typeof part !== 'object' || part === null || depth > DEEPEST) return part;
    if (Array.isArray(part)) return part.map((p) => walk(p, name, depth + 1));
    return Object.getPrototypeOf(part) === Object.prototype ? Object.fromEntries(Object.entries(part).map(([key, p]) => [key, walk(p, key, depth + 1)])) : part;
  };
  return walk(value, '', 0) as T;
}
