// Which price of an item is shown, on the website and in the CMS.
import { isoTime, type Db } from '../db.ts';
import type { PriceKind } from './find.ts';
import { daysBetween, today } from './page.ts';

export const KINDS = ['currency', 'commodity', 'share'] as const satisfies PriceKind[];
/** After this many days an outlet's price only counts when nobody has a newer one. */
const FRESH_DAYS = 3;
export const ON_HOME = 5;
/**
 * Whether an item, `i` in the query, is on the homepage: a currency when at least one outlet has chosen it. As long as there is no outlet of
 * currencies, nobody can choose, and the column counts as it does for the other kinds.
 */
export const IS_HOME = `case when i.kind = 'currency' and exists (select 1 from price_sources where kind = 'currency')
  then exists (select 1 from price_home where item_id = i.id) else i.on_home end`;
export const NOT_FOUND = 'Not found in any outlet.';

export interface Price {
  sourceId: string | null; sourceName: string; sourceUrl: string | null;
  value: number; selling: number | null; changePercent: number | null; asOf: string;
}
interface ItemRow { id: string; kind: PriceKind; name: string; code: string; unit: string; decimals: number; position: number; onHome: boolean; visible: boolean; problem: string | null }
interface NewestRow extends Omit<Price, 'changePercent'> {
  itemId: string; enabled: boolean; day: string; before: number | null;
  /** Of the outlet. */
  onHome: boolean; shortName: string; page: string | null; typed: boolean;
  /** Among the outlets. */
  place: number;
}
export interface HomeOutlet {
  sourceId: string; name: string; sourceName: string; sourceUrl: string | null;
  /** With an address of its own when an admin typed one for this price. */
  prices: { itemId: string; value: number; selling: number | null; asOf: string; sourceUrl?: string }[];
}

/** Every item of the site with the price that is shown and those of the other outlets. */
export async function readItems(db: Pick<Db, 'query'>, where = 'true', values: unknown[] = []) {
  const { rows: items } = await db.query<ItemRow & { homes: string[] }>(
    // An item that only ever got prices by hand is not expected in an outlet, so that is no problem.
    `select id, kind, name, code, unit, decimals, position, ${IS_HOME} as "onHome", visible,
       array(select source_id from price_home where item_id = i.id) as homes,
       case when problem = '${NOT_FOUND}' and exists (select 1 from price_values where item_id = i.id)
         and not exists (select 1 from price_values where item_id = i.id and source_id is not null and (not by_hand or read_at is not null)) then null else problem end as problem
     from price_items i where ${where} order by position, name, id`, values);
  if (!items.length) return [];
  const { rows: newest } = await db.query<NewestRow>(
    `select o.item as "itemId", o.source as "sourceId", coalesce(o.name, v.typed_name) as "sourceName", coalesce(v.typed_url, o.url) as "sourceUrl", o.url as page, o.enabled,
       v.value, v.selling, v.by_hand as typed, ${isoTime('v.as_of')} as "asOf", v.day::text as day, b.value as before,
       coalesce(o.on_home, false) as "onHome", o.short_name as "shortName",
       (dense_rank() over (order by o.position, o.name, o.source))::int as place
     from (
       select i.id as item, s.id as source, s.name, s.url, s.enabled, s.position, s.on_home, s.short_name from price_items i join price_sources s on s.kind = i.kind where i.id = any($1::uuid[])
       union all select id, null, null, null, true, 0, false, '' from unnest($1::uuid[]) as x (id)) o
     cross join lateral (select * from price_values where item_id = o.item and status = 'live'
       and origin = coalesce(o.source, '00000000-0000-0000-0000-000000000000') order by day desc limit 1) v
     left join lateral (select value from price_values where item_id = o.item and status = 'live' and origin = v.origin and day < v.day order by day desc limit 1) b on true
     order by o.position, o.name, o.source`, [items.map((i) => i.id)]);
  const now = today();
  const price = (r: NewestRow): Price => ({
    sourceId: r.sourceId, sourceName: r.sourceName, sourceUrl: r.sourceUrl, value: r.value, selling: r.selling,
    changePercent: r.before === null ? null : Number(((r.value / r.before - 1) * 100).toFixed(4)), asOf: r.asOf });
  return items.map(({ homes, ...item }) => {
    const mine = newest.filter((r) => r.itemId === item.id);
    const outlets = mine.filter((r) => r.sourceId !== null);
    const typed = mine.find((r) => r.sourceId === null);
    const fresh = outlets.filter((r) => r.enabled && daysBetween(r.day, now) <= FRESH_DAYS);
    const read = fresh[0] ?? outlets.reduce<NewestRow | undefined>((best, r) => (!best || r.day > best.day ? r : best), undefined);
    const shown = typed && (!read || typed.day >= read.day) ? typed : read;
    return { item, price: shown ? price(shown) : null, others: fresh.filter((r) => r !== shown).map(price), fresh,
      /** The outlets that show this currency on the homepage. */
      homes,
      latest: outlets.map(({ sourceId, value, selling, asOf, typed: byHand }) => ({ sourceId: sourceId!, value, selling, asOf, typed: byHand })) };
  });
}

/** The banks a visitor can choose from, in the outlets' order, with their prices. On the homepage only the chosen banks, each with its own chosen currencies. */
function bankOutlets(items: Awaited<ReturnType<typeof readItems>>, home: boolean): HomeOutlet[] {
  const outlets = new Map<string, HomeOutlet>();
  const banks = items.flatMap(({ item, fresh, homes }) => fresh.filter((r) => !home || (r.onHome && homes.includes(r.sourceId!))).map((r) => ({ r, item })));
  // The sort keeps the currencies of one bank in theirs.
  for (const { r, item } of banks.sort((a, b) => a.r.place - b.r.place)) {
    const id = r.sourceId!;
    const outlet = outlets.get(id) ?? { sourceId: id, name: r.shortName || r.sourceName, sourceName: r.sourceName, sourceUrl: r.page, prices: [] };
    outlet.prices.push({ itemId: item.id, value: r.value, selling: r.selling, asOf: r.asOf, ...(r.sourceUrl && r.sourceUrl !== r.page ? { sourceUrl: r.sourceUrl } : {}) });
    outlets.set(id, outlet);
  }
  return [...outlets.values()];
}

/** What visitors see. On the homepage only the chosen items and banks, and without the other outlets of each item. */
export async function readMarkets(db: Pick<Db, 'query'>, home: boolean) {
  const all = (await readItems(db, 'i.visible')).filter((i) => i.price);
  return KINDS.flatMap((kind) => {
    const mine = all.filter((i) => i.item.kind === kind);
    const outlets = kind === 'currency' ? bankOutlets(mine, home) : null;
    // What at least one of the banks there has chosen, which can be more than five. Without any bank, one price for each currency that was chosen somewhere.
    const chosen = !home ? mine
      : outlets?.length ? mine.filter((i) => outlets.some((o) => i.homes.includes(o.sourceId)))
      : mine.filter((i) => i.item.onHome).slice(0, ON_HOME);
    const items = chosen.map(({ item: { id, name, code, unit, decimals }, price, others }) => (
      { id, kind, name, code, unit, decimals, price: price!, others: home ? [] : others }));
    // Of all of them, so that one sentence can sum up the day. Counted as shown, with two decimals.
    const ways = mine.flatMap(({ price }) => (price!.changePercent === null ? [] : [Math.sign(Math.round(price!.changePercent * 100))]));
    const count = (way: number) => ways.filter((w) => w === way).length;
    return items.length ? [{ kind, items, total: mine.length, moves: { up: count(1), down: count(-1), same: count(0) },
      ...(outlets ? { outlets } : {}) }] : [];
  });
}

/** From the outlet that is shown. Null when visitors cannot see the item. */
export async function readHistory(db: Pick<Db, 'query'>, id: string) {
  const [item] = await readItems(db, 'i.visible and i.id = $1', [id]);
  if (!item?.price) return null;
  return (await db.query<{ asOf: string; value: number }>(
    `select ${isoTime('as_of')} as "asOf", value from (
       select as_of, day, value from price_values where item_id = $1 and status = 'live' and origin = coalesce($2::uuid, '00000000-0000-0000-0000-000000000000')
       order by day desc limit 1000) v order by day`, [id, item.price.sourceId])).rows;
}
