// What the AI is asked when the tables did not answer, and the check of what it says. A number counts only when it stands in the page's
// own text right behind the item's name.
import { z } from 'zod';

import { DATA, data } from '../newsroom/prompts.ts';
import { currencyProblem, mentions, otherCurrency, type Reading, type Wanted } from './find.ts';
import { datesIn, dayAt, plainNumber, sameUnit, unitOf, type Page } from './page.ts';

const MAX_TEXT = 20_000;
const REACH = 160;

export const pricesAnswer = z.object({
  prices: z.array(z.object({
    item: z.int().min(0).max(1000).describe('Number of the item in the list.'),
    value: z.number().describe('The price today. For a currency: the buying price.'),
    selling: z.number().nullable().describe('Only for a currency: the selling price. Otherwise null.'),
    unit: z.string().describe('The words on the page that say in which money and for which amount the price is. Empty when the page does not say.'),
    quote: z.string().describe('The exact words of the page, copied letter for letter, from the name of the item to its price. At most 200 characters.'),
  })),
});
export type PricesAnswer = z.output<typeof pricesAnswer>;

export const PRICES_SYSTEM = `You copy prices from the text of a web page into a list. You never calculate, convert, estimate or remember a price.

For each item in the list, give today's price only when the page states it clearly. Use the last or closing price of the newest day, never a change, a percent,
an opening, highest, lowest, previous or average price, a volume or a number of shares. For currencies give the buying and the selling price for cash, in birr.
Leave out every item that the page does not state, that you are not sure about, or whose price is given in another unit. Leaving an item out is right and normal.

${DATA}`;

/** The parts of the page around the items, or null when it does not speak of any. Then there is nothing to ask. */
export function pageText(page: Page, items: Wanted[]): string | null {
  const wanted = new Set<number>();
  let last = -10;
  for (const [i, { text }] of page.lines.entries()) {
    if (!items.some((item) => mentions(text, item).length)) continue;
    for (let n = Math.max(last + 1, i - 3); n <= Math.min(page.lines.length - 1, i + 5); n++) wanted.add(n);
    last = i;
  }
  if (!wanted.size) return null;
  const all = page.lines.map((l) => l.text).join('\n');
  if (all.length <= MAX_TEXT) return all;
  // The first rows of a table say what its columns are.
  for (const { rows } of page.tables) if (rows.some((r) => wanted.has(r.line))) for (const r of rows.slice(0, 3)) wanted.add(r.line);
  return [...wanted].sort((a, b) => a - b).map((n) => page.lines[n]!.text).join('\n').slice(0, MAX_TEXT);
}

export const pricesPrompt = (items: Wanted[], text: string, now: string) => `Today is ${now}.

The items:
${data(items.map((i, n) => `[${n}] ${i.name}${i.code ? ` (${i.code})` : ''}, ${i.kind}, in ${i.unit || 'an unknown unit'}`).join('\n'))}

The page:
${data(text)}`;

const flat = (text: string) => text.replace(/[\s|]+/g, ' ').trim();

/** Every number right behind a name that can be a price: no percent, change, date, or part of a word. */
function pricesIn(rest: string, now: string): { value: number; at: number; end: number }[] {
  const dates = datesIn(rest, now);
  return [...rest.matchAll(/\d+(?:[.,]\d+)*/g)].flatMap((m) => {
    const end = m.index + m[0].length;
    const value = plainNumber(m[0]);
    const before = rest.slice(Math.max(0, m.index - 2), m.index);
    if (m.index > REACH || value === null || /^\s?%/.test(rest.slice(end, end + 2)) || /[+\-\u2212\u2013▲▼↑↓.,\p{L}\d]$/u.test(before) || /[+\-\u2212▲▼↑↓]\s$/.test(before)
      || /^\p{L}/u.test(rest.slice(end, end + 2)) || dates.some((d) => m.index < d.end && end > d.at)) return [];
    return [{ value, at: m.index, end }];
  });
}

/** The page as one text, with the place where each line starts. */
function flatten(page: Page): { text: string; starts: number[] } {
  const starts: number[] = [];
  const parts: string[] = [];
  let length = 0;
  for (const line of page.lines) {
    starts.push(length);
    const part = `${flat(line.text)} `;
    parts.push(part);
    length += part.length;
  }
  return { text: parts.join(''), starts };
}

/**
 * Whether any answer about this item could pass the check below. It cannot when the page only names it, such as in a menu on a day
 * without prices, and then the AI need not be asked.
 */
export function canAnswer(page: Page, item: Wanted, all: Wanted[], now: string): boolean {
  const { text } = flatten(page);
  return mentions(text, item).slice(0, 200).some(({ end }) => {
    const rest = text.slice(end, end + REACH + 40);
    const numbers = pricesIn(rest, now);
    const free = (to: number) => !all.some((other) => other.id !== item.id && mentions(rest.slice(0, to), other).length)
      && !(item.kind === 'currency' && otherCurrency(rest.slice(0, to).replace(/\bETB\b/g, ' '), item.code));
    if (item.kind !== 'currency') return numbers.some((n) => n.value > 0 && free(n.end));
    return numbers.some((buying, i) => numbers.slice(i + 1).some((selling) => !currencyProblem(buying.value, selling.value) && free(selling.end)));
  });
}

/** The price, when the page really says it. `all` are the other items too, because a number behind another name is not this one's. */
export function verify(page: Page, item: Wanted, all: Wanted[], said: PricesAnswer['prices'][number], now: string): Reading | null {
  const quote = flat(said.quote);
  if (!quote || quote.length > 300 || !(said.value > 0)) return null;
  const { text, starts } = flatten(page);
  const at = text.indexOf(quote);
  if (at < 0 || (at > 0 && /[\p{L}\p{N}.,]/u.test(text[at - 1]!) && /^[\p{L}\p{N}]/u.test(quote))) return null;

  const named = mentions(quote, item)[0];
  if (!named) return null;
  // On to the end of the word that the quote may have cut: "1,8" of "1,877.86" is no number of the page.
  const rest = text.slice(at + named.end, at + quote.length + /^[\d.,]*(\s?%)?/.exec(text.slice(at + quote.length))![0].length);
  const numbers = pricesIn(rest, now);
  const isNumber = (value: number, from: number) => numbers.find((n) => n.value === value && n.at >= from);
  const value = isNumber(said.value, 0);
  if (!value) return null;
  let end = value.end;
  if (item.kind === 'currency') {
    // One number alone could be either.
    if (said.selling === null || currencyProblem(said.value, said.selling)) return null;
    const selling = isNumber(said.selling, value.end);
    if (!selling || otherCurrency(rest.slice(0, selling.at).replace(/\bETB\b/g, ' '), item.code)) return null;
    end = selling.end;
  }
  const between = rest.slice(0, end);
  if (all.some((other) => other.id !== item.id && mentions(between, other).length)) return null;
  const own = item.kind === 'currency' ? { money: 'birr', per: null } : unitOf(item.unit);
  // Behind a currency's code its own name usually follows, which is no unit.
  for (const told of item.kind === 'currency' ? [said.unit] : [said.unit, rest]) {
    const unit = unitOf(told);
    if (!sameUnit(item.kind === 'commodity' ? unit : { ...unit, per: null }, own)) return null;
  }
  const line = starts.findLastIndex((s) => s <= at + named.at);
  const day = dayAt(page.lines, line, now);
  return 'wrong' in day ? null : { value: said.value, selling: item.kind === 'currency' ? said.selling : null, day: day.day };
}
