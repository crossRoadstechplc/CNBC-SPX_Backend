// Compares a draft with its sources. The AI is not trusted: these checks find what an editor should look at.
import { withoutDashes } from '../dashes.ts';

export interface Source { name: string; url: string; title: string; text: string; published: number | null }

/** The same letters for texts that only differ in quotes, dashes, spaces or capitals. */
export const plain = (text: string) => text.normalize('NFKC').replace(/[\u2018\u2019\u201A\u2032`\u00B4]/g, "'").replace(/[\u201C\u201D\u201E\u2033\u00AB\u00BB]/g, '"')
  .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\s\u200B]+/g, ' ').trim().toLowerCase();

const wordsOf = (text: string) => plain(text).match(/[\p{L}\p{N}]+(?:[.,'][\p{L}\p{N}]+)*/gu) ?? [];

/** Whether these words stand in the source just like this. Very short ones prove nothing. The AI may not write em dashes, so a source counts without its own too. */
export function isInSource(quote: string, source: Source): boolean {
  const wanted = plain(quote).replace(/^["'.\s]+|["'.,;:\s]+$/g, '');
  const text = `${source.title}\n${source.text}`;
  return wordsOf(wanted).length >= 3 && [text, withoutDashes(text, { en: true })].some((t) => plain(t).includes(wanted));
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
  'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
/** 1,250.0 and 1250 are the same number. */
function numbersIn(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [match] of plain(text).matchAll(/\d+(?:[.,]\d+)*/g)) {
    const value = Number(match.replace(/,(?=\d{3}(?!\d))/g, '').replace(',', '.'));
    found.set(Number.isNaN(value) ? match : String(value), match);
  }
  return found;
}

export function unknownNumbers(text: string, sources: Source[]): string[] {
  const known = new Set<string>();
  let left = plain(text);
  for (const s of sources) {
    const all = `${s.title} ${s.text}`;
    for (const n of numbersIn(all).keys()) known.add(n);
    for (const word of wordsOf(all)) if (WORDS.includes(word)) known.add(String(WORDS.indexOf(word)));
    // "On Tuesday" may become a full date: one of the days up to the report.
    for (const day of s.published === null ? [] : [0, 1, 2, 3, 4, 5, 6, 7].map((d) => new Date(s.published! - d * 86_400_000))) {
      known.add(String(day.getUTCFullYear()));
      const month = day.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' }).toLowerCase();
      left = left.replaceAll(new RegExp(`\\b${day.getUTCDate()} ${month}\\b|\\b${month} ${day.getUTCDate()}\\b`, 'g'), ' ');
    }
  }
  return [...numbersIn(left)].filter(([n]) => !known.has(n)).map(([, written]) => written);
}

const RUN = 12;
/** Passages of 12 words or more that stand in a source in the same order. Words in quotation marks are meant to. */
export function copiedPassages(text: string, sources: Source[]): string[] {
  const seen = new Set<string>();
  for (const s of sources) {
    const words = wordsOf(`${s.title}\n${s.text}`);
    for (let i = 0; i + RUN <= words.length; i++) seen.add(words.slice(i, i + RUN).join(' '));
  }
  const found: string[] = [];
  for (const part of text.split(/\n+/).flatMap((line) => plain(line).split(/"[^"]{1,600}"/))) {
    const words = wordsOf(part);
    let from = -1;
    for (let i = 0; i <= words.length; i++) {
      const same = i + RUN <= words.length && seen.has(words.slice(i, i + RUN).join(' '));
      if (same && from < 0) from = i;
      if (!same && from >= 0) {
        found.push(words.slice(from, Math.min(i - 1 + RUN, from + 20)).join(' '));
        from = -1;
      }
    }
  }
  return found;
}

/** Words in quotation marks that no source has. One or two words are a name or a term, not a quotation. */
export const inventedQuotes = (text: string, sources: Source[]) =>
  text.split(/\n+/).flatMap((line) => [...plain(line).matchAll(/"([^"]{1,600})"/g)]).map((m) => m[1]!.trim())
    .filter((q) => wordsOf(q).length >= 3 && !sources.some((s) => isInSource(q, s)));

/** Only links to the sources stay. Of any other, the words stay. */
export function onlySourceLinks(text: string, urls: string[]): string {
  const same = (url: string) => urls.find((u) => u.replace(/\/$/, '') === url.replace(/\/$/, ''));
  return text
    .replace(/!?\[([^\]\n]{0,500})\]\(\s*([^()\s]{0,2000}(?:\([^()\s]{0,500}\)[^()\s]{0,500})?)[^()\n]{0,300}\)/g, (_, words: string, url: string) => (same(url) ? `[${words}](${same(url)})` : words))
    .replace(/(\]\()?\b(?:https?:\/\/|www\.)[^\s)\]]+/gi, (whole, inLink?: string) => (inLink ? whole : ''));
}
export const noLinks = (text: string) => onlySourceLinks(text, []);

const short = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}...` : text);

/** Everything an editor should look at, in plain words. The AI gets the same list for its second try. */
export function findWarnings(draft: { title: string; body: string; all: string }, sources: Source[], unconfirmed: number): string[] {
  const numbers = unknownNumbers(draft.all, sources);
  return [
    ...(numbers.length ? [`These numbers are in no source: ${numbers.slice(0, 10).join(', ')}.`] : []),
    ...inventedQuotes(draft.all, sources).slice(0, 3).map((q) => `This quotation is in no source: "${short(q)}"`),
    ...copiedPassages(draft.all, sources).slice(0, 3).map((p) => `Too close to a source: "${short(p)}"`),
    ...(sources.some((s) => plain(s.title) === plain(draft.title)) ? ['The title is the same as in a source.'] : []),
    ...(sources.some((s) => plain(draft.body).includes(plain(s.name))) ? [] : ['The text does not name a source.']),
    ...(unconfirmed ? [`${unconfirmed === 1 ? 'One fact has a quote that was' : `${unconfirmed} facts have quotes that were`} not found word for word in the source.`] : []),
  ];
}
export const ONE_SOURCE = 'Only one source reports this.';
