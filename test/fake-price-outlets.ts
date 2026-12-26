// For the preview: invented outlets of prices, and prices of the last days. Nothing leaves this computer.
import { setTimeout as sleep } from 'node:timers/promises';

import type { Db } from '../src/db.ts';
import { AiUnavailable, type Ai } from '../src/newsroom/ai.ts';
import { today } from '../src/prices/page.ts';
import type { PricesOptions } from '../src/prices/prices.ts';
import { fakeInternet } from './fake-outlets.ts';
import { goods, oneTable, shares, threeTables } from './fake-price-pages.ts';
import { fakePriceAi } from './fake-prices.ts';

const BANK_ONE = 'https://bank-one.example/rates';
const BANK_TWO = 'https://bank-two.example/rates';
const BANK_FOUR = 'https://bank-four.example/rates';
const BANK_FIVE = 'https://bank-five.example/rates';
/** What Bank Four does not trade in. */
const NOT_AT_FOUR = ['AED', 'CNY', 'SAR', 'JPY'];
const MARKET = 'https://market.example/list';
const GOODS = 'https://goods.example/list';
const CURRENCIES: Record<string, number> = { USD: 160, EUR: 187, GBP: 213, AED: 44, CNY: 23, SAR: 43, CHF: 200, CAD: 114, JPY: 1.05 };
const SHARES: Record<string, [string, number]> = {
  TELE: ['Ethio Telecom', 400], AWAB: ['Awash Bank', 2200], BOAX: ['Bank of Abyssinia', 1880], GDAB: ['Gadaa Bank', 1040], WGBX: ['Wegagen Bank', 1070],
  ABAYB: ['Abay Bank', 1250], AWIN: ['Awash Insurance', 1430] };
const COMMODITIES: Record<string, [string, number, string]> = {
  ARABICA: ['Coffee Arabica', 3.4, 'USD per pound'], SESAME: ['Sesame', 1490, 'USD per tonne'], BRENT: ['Crude oil Brent', 71, 'USD per barrel'] };

export function startFakePrices() {
  const net = fakeInternet();
  const robot = fakePriceAi();
  const stand = { jumps: false, aiFails: false, options: {} as PricesOptions, ai: null as unknown as Ai };
  let round = 0;
  /** A little more or less with every round, around what addPrices has put in. */
  const move = (value: number, seed: number) => value * (stand.jumps ? 1.2 : 1) * (1 + Math.sin(round + seed) / 100);
  const bank = (factor: number, without: string[] = []) => Object.entries(CURRENCIES).filter(([code]) => !without.includes(code)).map(([code, value], i): [string, string, string] => {
    // The euro of the first bank stays where the held jump is.
    const buying = move(value * factor * (code === 'EUR' && factor === 1 ? 1.18 : 1), i);
    return [code, buying.toFixed(4), (buying * 1.02).toFixed(4)];
  });
  const market = () => shares(today(), Object.entries(SHARES).map(([code, [name, value]], i) => [code, name, move(value, i).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), '1.00']));
  const list = () => `${goods(today(), Object.values(COMMODITIES).map(([name, value, unit], i) => [name, move(value, i).toFixed(2), unit]))}<h2>Grain</h2><div>Wheat</div><div>${move(212, 5).toFixed(2)} USD per tonne</div>`;
  const pages: Record<string, () => string> = {
    [BANK_ONE]: () => oneTable(today(), bank(1)), [BANK_TWO]: () => threeTables(today(), bank(1.01), bank(1.012, ['JPY'])), 'https://bank-three.example/rates': () => oneTable(today(), bank(0.99)),
    [BANK_FOUR]: () => oneTable(today(), bank(0.995, NOT_AT_FOUR)), [BANK_FIVE]: () => oneTable(today(), bank(1.005)),
    [MARKET]: market, 'https://market-two.example/list': market, [GOODS]: list, 'https://goods-two.example/list': list };
  stand.options = {
    web: {
      pauseMs: 300,
      transport: (url, signal) => {
        const page = pages[url.href];
        if (page) {
          round++;
          net.pages.set(url.href, { body: page() });
        }
        return net.transport(url, signal);
      },
    },
  };
  stand.ai = {
    async answer(job) {
      await sleep(1500, undefined, { signal: job.signal });
      if (stand.aiFails) throw new AiUnavailable('Today\'s requests of the AI plan are used up (429). The stories stay for a later round.', new Date(Date.now() + 2.5 * 3_600_000));
      return robot.ai.answer(job);
    },
  };
  return stand;
}

export async function addPrices(db: Db) {
  await db.query('delete from price_sources');
  await db.query(
    `insert into price_sources (kind, name, short_name, on_home, url, enabled, position, last_checked_at, last_success_at, page_since) values
       ('currency', 'Practice Bank One', 'Bank One', true, '${BANK_ONE}', true, 1, now(), now(), now() - interval '30 days'), ('currency', 'Practice Bank Two', 'Bank Two', true, '${BANK_TWO}', true, 2, now(), now(), now() - interval '30 days'),
       ('currency', 'Practice Bank Closed', 'Closed', false, 'https://bank-closed.example/', true, 3, null, null, now()),
       ('currency', 'Practice Bank Four', 'Bank Four', true, '${BANK_FOUR}', true, 4, now(), now(), now() - interval '30 days'), ('currency', 'Practice Bank Five', 'Bank Five', false, '${BANK_FIVE}', true, 5, now(), now(), now() - interval '30 days'),
       ('currency', 'Practice Bank Six', 'Bank Six', true, null, true, 6, null, null, now() - interval '30 days'),
       ('commodity', 'Practice Goods', '', false, '${GOODS}', true, 1, now(), now(), now() - interval '30 days'), ('share', 'Practice Exchange', '', false, '${MARKET}', true, 1, now(), now(), now() - interval '30 days')`);
  // Each bank has its own currencies on the homepage. The shilling is chosen at one, but has no price.
  for (const [bank, codes] of [['One', 'USD EUR GBP AED CNY'], ['Two', 'USD EUR SAR CAD'], ['Closed', 'USD EUR'], ['Four', 'USD GBP KES'], ['Five', 'USD CHF JPY'], ['Six', 'GBP']] as const) {
    await db.query(`insert into price_home (source_id, item_id) select s.id, i.id from price_sources s, price_items i where s.name = $1 and i.kind = 'currency' and i.code = any($2)`,
      [`Practice Bank ${bank}`, codes.split(' ')]);
  }
  await db.query(`update price_items set meaning_since = now() - interval '30 days'`);
  // Tomorrow, so that nobody is surprised by numbers that change while they look.
  await db.query(`update prices set last_run_at = now(), next_main_at = now() + interval '1 day', next_share_at = now() + interval '1 day'`);
  const add = (source: string, code: string, value: number, selling: number | null, ago: number, status = 'live', reason: string | null = null, previous: number | null = null) => db.query(
    `insert into price_values (item_id, source_id, value, selling, day, as_of, status, reason, previous, saved_at)
     select i.id, s.id, round($3::numeric, 4), round($4::numeric, 4), $5, $5::date::timestamp at time zone 'UTC', $6, $7, $8, now() - $9 * interval '1 day'
     from price_items i join price_sources s on s.kind = i.kind where i.code = $2 and s.url = $1`,
    [source, code, value, selling, today(Date.now() - ago * 86_400_000), status, reason, previous, ago]);
  for (let ago = 20; ago >= 0; ago--) {
    const at = (value: number, seed: number) => value * (1 + Math.sin(ago / 3 + seed) / 60);
    for (const [i, [code, value]] of Object.entries(CURRENCIES).entries()) {
      const [one, two] = [at(value, i), at(value * 1.012, i + 1)];
      // The franc's first price at the first bank waits, and the euro there has jumped today.
      if (code !== 'CHF' && !(code === 'EUR' && ago === 0)) await add(BANK_ONE, code, one, one * 1.02, ago);
      if (ago < 10) await add(BANK_TWO, code, two, two * 1.02, ago);
      if (ago < 5 && !NOT_AT_FOUR.includes(code)) await add(BANK_FOUR, code, two * 0.99, two * 1.01, ago);
      if (ago < 5) await add(BANK_FIVE, code, two * 1.005, two * 1.025, ago);
    }
    if (ago === 0) continue;
    for (const [i, [code, [, value]]] of Object.entries(SHARES).entries()) await add(MARKET, code, at(value, i), null, ago);
    for (const [i, [code, [, value]]] of Object.entries(COMMODITIES).entries()) await add(GOODS, code, at(value, i), null, ago);
    await add(GOODS, 'WHEAT', at(212, 5), null, ago);
  }
  const { rows: [euro] } = await db.query<{ value: number }>(
    `select v.value from price_values v join price_items i on i.id = v.item_id join price_sources s on s.id = v.source_id where i.code = 'EUR' and s.url = $1 order by v.day desc limit 1`, [BANK_ONE]);
  await add(BANK_ONE, 'EUR', 220.66, 225.0732, 0, 'held', 'jump', euro!.value);
  await add(BANK_ONE, 'CHF', 200, 204, 0, 'held', 'first');
  await db.query(
    `insert into price_values (item_id, by_hand, typed_name, value, day, as_of, status) select id, true, 'Typed for the preview', 2650.4 + n, $1::date - n, ($1::date - n)::timestamp at time zone 'UTC', 'live'
     from price_items, generate_series(0, 1) as n where code = 'GOLD'`, [today()]);
  // By hand: the only price of a bank without a page, and one in a bank that is also read, in place of what was read today.
  for (const [bank, code, value, selling] of [['Practice Bank Six', 'GBP', 214.5, 218.8], ['Practice Bank Two', 'EUR', 190.2, 194]] as const) {
    await db.query(
      `insert into price_values (item_id, source_id, by_hand, value, selling, day, as_of, status) select i.id, s.id, true, $3, $4, $5::date, $5::date::timestamp at time zone 'UTC', 'live'
       from price_items i, price_sources s where i.code = $2 and s.name = $1
       on conflict (item_id, origin, day) where status = 'live' do update set by_hand = true, read_at = price_values.saved_at, value = excluded.value, selling = excluded.selling`,
      [bank, code, value, selling, today()]);
  }
  await db.query(`update price_items set problem = 'Not found in any outlet.' where code in ('KES', 'SIDAX', 'GOLD')`);
  await db.query(`update price_sources set last_checked_at = now(), problem = 'The page was not found.' where name = 'Practice Bank Closed'`);
}
