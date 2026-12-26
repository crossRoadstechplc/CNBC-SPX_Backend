// The price of a commodity that stands right under its label instead of in a table: "24 Karat (ETB per gram)" and then "18,000.50".
import { NOT_NOW, words, type Result, type Wanted } from './find.ts';
import { dayAt, numberIn, onlyUnit, sameUnit, unitOf, type Page, type Unit } from './page.ts';

const MAX_LABEL = 150;

/** The name and the unit of a label. The unit has to be stated in full, with money and amount, in brackets or as the last words. */
function split(label: string): { name: string; unit: Unit } | null {
  const [, before = '', inside = ''] = /^([^()]+)\(([^()]+)\)\s*:?$/.exec(label) ?? [];
  if (before) {
    const unit = onlyUnit(inside);
    return unit && { name: before, unit };
  }
  const parts = label.replace(/:$/, '').split(/\s+/);
  for (let i = Math.max(1, parts.length - 8); i < parts.length; i++) {
    const unit = onlyUnit(parts.slice(i).join(' '));
    if (unit) return { name: parts.slice(0, i).join(' '), unit };
  }
  return null;
}

/** The page's own heading may complete the name ("Gold" and "24 Karat"), but every word of the label has to be in it. */
function isLabelOf(name: string, item: Wanted, about: Set<string>): boolean {
  if (item.code && name.trim().toUpperCase() === item.code.toUpperCase()) return true;
  const wanted = words(item.name).split(' ').filter(Boolean);
  const label = words(name).split(' ').filter(Boolean);
  return label.length > 0 && label.every((w) => wanted.includes(w)) && wanted.every((w) => label.includes(w) || about.has(w));
}

/** Null when no label with the item's unit has a number. A label with another unit is another price, and no mistake. */
export function findUnderLabel(page: Page, item: Wanted, now: string): Result | null {
  const own = onlyUnit(item.unit);
  if (item.kind !== 'commodity' || !own) return null;
  const about = new Set(words(page.about).split(' '));
  const found: Result[] = [];
  for (const [i, { text, table }] of page.lines.entries()) {
    if (table || text.length > MAX_LABEL || found.length >= 100) continue;
    // The number on the same line, or alone on the next one.
    const [, before, number] = /^(.*[\p{L})][:\s]*)(?<=[:\s])([^\p{L}\s]{0,3}\d[\d., ]*)$/u.exec(text) ?? [];
    const next = page.lines[i + 1];
    const beside = number ?? (next && !next.table ? next.text : '');
    if (!/\d/.test(beside) || beside.length > 60) continue;
    const label = split((before ?? text).trim());
    if (!label || label.unit.money !== own.money || label.unit.per !== own.per || !isLabelOf(label.name, item, about)) continue;
    const above = page.lines[i - 1];
    if (NOT_NOW.test(text) || (above && !above.table && above.text.length <= 60 && NOT_NOW.test(above.text))) continue;
    const price = numberIn(beside.trim());
    if (!price || !(price.value > 0) || !sameUnit(unitOf(price.words), own)) continue;
    const day = dayAt(page.lines, i, now);
    found.push('wrong' in day ? day : { price: { value: price.value, selling: null, day: day.day } });
  }
  const [first] = found;
  if (!first) return null;
  return found.some((f) => JSON.stringify(f) !== JSON.stringify(first)) ? { wrong: 'it is on the page twice with different prices' } : first;
}
