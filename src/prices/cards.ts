// Pages without tables that give each currency a card of its own: "USD/ETB  Cash  162.10 / 165.30  Effective date: Dec 25, 2026".
// The pair says which currency it is and that the price is in birr, the first number is buying and the second selling.
import { currencyProblem, findInTables, NOT_NOW, type Result, type Wanted } from './find.ts';
import { findUnderLabel } from './labels.ts';
import { checkDay, datesIn, numberIn, unitOf, type Page } from './page.ts';

/** Longer than any card, and too short to reach far into the text behind the last one. */
const MAX_CARD = 400;
const PAIR = /(?<![\p{L}\p{N}/])(?:(\d+)[ \t]+)?([A-Z]{3,5})[ \t]?\/[ \t]?([A-Z]{3,5})(?![\p{L}\p{N}/])/gu;
const EFFECTIVE = /\beffective(?: date| on| from)?\b\s*:?\s*/i;
const NUMBER = '((?:(?<![A-Za-z])(?:[A-Z]{3}|[Bb]irr|[Bb]r\\.?|US\\$)|[$€£¥])?\\s?\\d[\\d.,]*(?:\\s?(?:[A-Za-z]{2,4}\\b|[$€£¥%]))?)';
const PRICES = new RegExp(`^([^\\d/]{0,60}?)\\s*${NUMBER}\\s*/\\s*${NUMBER}(?![\\d.,A-Za-z%]|\\s*/)`);
const STREET = /parallel|black|street|unofficial|informal|\bp2p\b|crypto/i;

interface Card { from: string; units: number; text: string }

/** From each pair of currencies up to the next one, so that a card never gets the date or the numbers of another. */
function split(page: Page): Card[] {
  const text = page.lines.map((l) => l.text).join('\n');
  const pairs = [...text.matchAll(PAIR)];
  return pairs.flatMap((pair, i) => {
    const start = pair.index + pair[0].length;
    // A number in front is an amount only at the start of a line. Elsewhere it can be the end of the card before.
    const amount = pair[1] && (pair.index === 0 || text[pair.index - 1] === '\n') ? Number(pair[1]) : 1;
    // ETB/USD is the wrong way round, and USD/EUR is not in birr.
    return pair[3] === 'ETB' && pair[2] !== 'ETB'
      ? [{ from: pair[2]!, units: amount, text: text.slice(start, Math.min(start + MAX_CARD, pairs[i + 1]?.index ?? Infinity)).replace(/\s+/g, ' ').trim() }] : [];
  });
}

const known = new WeakMap<Page, Card[]>();
/** Empty for a page without cards: a pair of currencies in a sentence is none, because no card there says from when it is. */
function cardsOf(page: Page): Card[] {
  let cards = known.get(page);
  if (!cards) {
    cards = split(page);
    if (!cards.some((c) => EFFECTIVE.test(c.text) && PRICES.test(c.text))) cards = [];
    known.set(page, cards);
  }
  return cards;
}
export const hasCards = (page: Page) => cardsOf(page).length > 0;

/** Null when the card gives no price, or one that is never used. */
function readCard({ units, text }: Card, now: string): { cash: boolean; type: string; result: Result } | null {
  const label = EFFECTIVE.exec(text);
  // What counts ends with the card's own date. Behind the last card comes the rest of the page.
  const own = label ? text.slice(0, label.index) : text;
  const [, type = '', first = '', second = ''] = PRICES.exec(text) ?? [];
  const words = (first ? type : own).trim();
  if (STREET.test(own) || NOT_NOW.test(own)) return null;
  const cash = /\bcash\b/i.test(words) && !/\bnon.?cash\b/i.test(words);
  const done = (result: Result) => ({ cash, type: words.toLowerCase(), result });
  // "- / -", or a pair that is only mentioned.
  if (!first) return label && /\d/.test(own) ? done({ wrong: 'the two prices on its card are not clear' }) : null;
  const [buying, selling] = [numberIn(first.trim()), numberIn(second.trim())];
  if (!buying || !selling || /[+\-\u2212\u2013\u2014▲▼↑↓]\s*$/.test(type)) return done({ wrong: 'the two prices on its card are not clear' });
  if (units !== 1 || /\b(?:per|units?)\b\D{0,10}\d/i.test(own)) return done({ wrong: 'the number of units is not clear' });
  if ([buying, selling].some((n) => (unitOf(n.words).money ?? 'birr') !== 'birr')) return done({ wrong: 'the price is not in birr' });
  const problem = currencyProblem(buying.value, selling.value);
  if (problem) return done({ wrong: problem });
  const after = label ? text.slice(label.index + label[0].length) : '';
  const [date] = datesIn(after, now);
  // Right behind its label. Any other date, such as when the page was collected, says nothing about the price.
  if (!date || date.at > 0) return done({ wrong: 'its card has no effective date' });
  const day = checkDay(date.day, now);
  return done('wrong' in day ? day : { price: { value: buying.value, selling: selling.value, day: day.day } });
}

function findInCards(page: Page, item: Wanted, now: string): Result | null {
  if (item.kind !== 'currency' || !item.code) return null;
  const mine = cardsOf(page).filter((c) => c.from === item.code).slice(0, 100).map((c) => readCard(c, now)).filter((c) => c !== null);
  const first = mine.find((c) => c.cash) ?? mine[0];
  if (!first) return null;
  const same = mine.filter((c) => (first.cash ? c.cash : c.type === first.type));
  if (same.some((c) => JSON.stringify(c.result) !== JSON.stringify(first.result))) return { wrong: 'it is on the page twice with different prices' };
  return first.result;
}

/** Without AI: in the tables, and for what no table gives, a currency in cards and a commodity under a label. */
export function findPrice(page: Page, item: Wanted, now: string): Result | null {
  const inTables = findInTables(page, item, now);
  return inTables && !('unclear' in inTables) ? inTables : findInCards(page, item, now) ?? findUnderLabel(page, item, now) ?? inTables;
}
