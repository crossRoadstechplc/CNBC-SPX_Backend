// Rounds that read prices, with stand-ins for the outlets and the AI, what is shown of them, and the addresses around them.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { Db } from '../src/db.ts';
import { AiBadAnswer, AiUnavailable } from '../src/newsroom/ai.ts';
import { today } from '../src/prices/page.ts';
import { createPrices, type PricesOptions } from '../src/prices/prices.ts';
import { readMarkets } from '../src/prices/shown.ts';
import { fakeInternet } from './fake-outlets.ts';
import { card, cardPage, goods, oneTable, shares } from './fake-price-pages.ts';
import { addPrices, startFakePrices } from './fake-price-outlets.ts';
import { fakePriceAi } from './fake-prices.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, type TestServer } from './helpers.ts';

const missing = '99999999-9999-4999-8999-999999999999';
const ONE = 'https://one.example/rates';
const TWO = 'https://two.example/rates';
let net: ReturnType<typeof fakeInternet>;
let robot: ReturnType<typeof fakePriceAi>;
let pool: Db;
let server: TestServer;
let admin: Caller, person: Caller, visitor: Caller;
const ai = { answer: ((job) => robot.ai.answer(job)) as typeof robot.ai.answer };
const make = (options: PricesOptions = {}, withAi: typeof ai | null = ai) => createPrices({ production: false }, pool, withAi,
  { web: { transport: (url, signal) => net.transport(url, signal), pauseMs: 0 }, soonMs: 10, ...options });
let prices: ReturnType<typeof make>;

const day = (ago = 0) => today(Date.now() - ago * 86_400_000);
const at = (ago = 0) => `${day(ago)}T00:00:00Z`;
const SAME = { sourceName: 'One', sourceUrl: ONE };
const until = async (done: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300 && !(await done()); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(await done(), 'waited in vain');
};

before(async () => {
  pool = (await ownDatabase('prices')).pool;
  prices = make();
  server = await startServer({}, { prices }, pool);
  [admin, person] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'Person')]);
  visitor = new Caller(server);
});
beforeEach(async () => {
  await prices.settled();
  net = fakeInternet();
  robot = fakePriceAi();
  await pool.query(`delete from price_sources; delete from price_items; delete from prices; insert into prices default values; update newsroom set ai_ready_at = null`);
});
after(async () => {
  await prices.stop();
  await cleanUp(server);
  await pool.end();
});

const addSource = async (url = ONE, over: object = {}) => {
  const s = { kind: 'currency', name: url === ONE ? 'One' : 'Two', enabled: true, position: url === ONE ? 1 : 2, ...over };
  return (await pool.query(`insert into price_sources (kind, name, url, enabled, position, page_since) values ($1, $2, $3, $4, $5, now() - interval '100 days') returning id`,
    [s.kind, s.name, url, s.enabled, s.position])).rows[0].id as string;
};
const addItem = async (code = 'USD', over: object = {}) => {
  const i = { kind: 'currency', name: `The ${code}`, unit: 'birr', onHome: true, visible: true, position: 1, ...over };
  return (await pool.query(`insert into price_items (kind, name, code, unit, on_home, visible, position, meaning_since) values ($1, $2, $3, $4, $5, $6, $7, now() - interval '100 days') returning id`,
    [i.kind, i.name, code, i.unit, i.onHome, i.visible, i.position])).rows[0].id as string;
};
/** A price from some days ago that an admin has seen. */
const addLive = (item: string, source: string | null, value: number, ago = 1, selling: number | null = null) => pool.query(
  `insert into price_values (item_id, source_id, typed_name, value, selling, day, as_of, status, saved_at) values ($1, $2, $3, $4, $5, $6, $6::date::timestamp at time zone 'UTC', 'live', now() - $7 * interval '1 day')`,
  [item, source, source ? null : 'By hand', value, selling, day(ago), ago]);
const bank = (usd: [number, number], over = day(), url = ONE) => net.pages.set(url, { body: oneTable(over, [['USD', ...usd]]) });
const run = async (one = prices) => {
  assert.equal((await one.runNow()).running, true);
  await one.settled();
  return one.getAdmin();
};
/** A time of today in Addis Ababa. */
const clock = (hour: number, minute = 0) => Date.parse(`${day()}T00:00:00Z`) + (hour - 3) * 3_600_000 + minute * 60_000;
const next = async (main: number, share = clock(17)) => { await pool.query('update prices set next_main_at = $1, next_share_at = $2', [new Date(main), new Date(share)]); };
/** What the timer does when it is this time of the day, until nothing more is due. Returns the time of the next round of the morning kind. */
const timer = async (hour: number, minute = 0, options: PricesOptions = {}) => {
  const one = make({ clock: () => clock(hour, minute), ...options });
  one.start();
  await new Promise((r) => setTimeout(r, 60));
  await one.settled();
  await until(async () => (await state()).run_id === null);
  await one.stop();
  const { next_main_at: due } = await state();
  return new Date(due.getTime() + 3 * 3_600_000).toISOString().slice(0, 16).replace(day(), 'today').replace(day(-1), 'tomorrow');
};
const reads = (url: string) => net.calls.filter((c) => c === url).length;
const state = async () => (await pool.query('select * from prices')).rows[0];
const values = async () => (await pool.query('select *, day::text as day from price_values order by item_id, origin, price_values.day, status')).rows;
const brief = async () => (await values()).map((v) => [v.status, v.day, v.value, v.reason]);
const call = (method: string, path: string, body?: unknown) => admin.call(method, `/api/admin/prices${path}`, body);
const shown = async () => (await visitor.call('GET', '/api/prices'))[0]?.items[0] ?? null;

test('the first price waits, and after it was approved the next ones go live by themselves', async () => {
  const [source, item] = [await addSource(), await addItem()];
  bank([162.1, 165.3], day(1));
  let status = await run();
  assert.deepEqual([status.problem, status.running, status.sources[0]!.problem, status.items[0]!.current, status.items[0]!.problem], [null, false, null, null, null]);
  assert.ok(status.lastRunAt && status.sources[0]!.lastSuccessAt && status.sources[0]!.lastCheckedAt);
  const [held] = status.items[0]!.held;
  assert.deepEqual(held, { id: held!.id, ...SAME, value: 162.1, selling: 165.3, asOf: `${day(1)}T00:00:00.000000Z`, previous: null, reason: 'first' });
  assert.equal(await shown(), null);
  assert.equal((await run()).items[0]!.held[0]!.id, held!.id, 'the same numbers keep their id');

  await call('POST', '/approve', { ids: [held!.id] });
  bank([163.721, 166.95]);
  status = await run();
  assert.deepEqual(status.items[0]!.held, []);
  const now = await shown();
  assert.deepEqual(now, { id: item, kind: 'currency', name: 'The USD', code: 'USD', unit: 'birr', decimals: 2, others: [],
    price: { sourceId: source, ...SAME, value: 163.721, selling: 166.95, changePercent: 1, asOf: `${day()}T00:00:00.000000Z` } });
  assert.deepEqual(await visitor.call('GET', `/api/prices/${item}/history`), [{ asOf: `${day(1)}T00:00:00.000000Z`, value: 162.1 }, { asOf: `${day()}T00:00:00.000000Z`, value: 163.721 }]);
  // A later look on the same day replaces the day's price, and an older day never comes back.
  bank([163.9, 167]);
  await run();
  bank([150, 153], day(2));
  await run();
  assert.deepEqual(await brief(), [['live', day(1), 162.1, 'first'], ['live', day(), 163.9, null]]);
  assert.equal(robot.prompts.length, 0);
});

test('a jump waits for a person, and small steps on one day do not add up to one', async () => {
  const [source, item] = [await addSource(), await addItem()];
  await addLive(item, source, 100, 1, 102);
  bank([109, 111]);
  await run();
  bank([111, 113]);
  let status = await run();
  assert.deepEqual([status.items[0]!.current!.value, status.items[0]!.held[0]!.value, status.items[0]!.held[0]!.previous, status.items[0]!.held[0]!.reason], [109, 111, 109, 'jump']);
  // The next normal price also ends the waiting.
  bank([108, 110]);
  status = await run();
  assert.deepEqual([status.items[0]!.current!.value, status.items[0]!.held.length], [108, 0]);

  bank([1080, 1100]);
  const [held] = (await run()).items[0]!.held;
  bank([1081, 1101]);
  const [newer] = (await run()).items[0]!.held;
  assert.notEqual(newer!.id, held!.id);
  await rejects(call('POST', '/approve', { ids: [held!.id] }), 'not_found');
  await call('POST', '/reject', { ids: [newer!.id] });
  await rejects(call('POST', '/reject', { ids: [newer!.id] }), 'not_found');
  status = await run();
  assert.deepEqual([status.items[0]!.held, status.items[0]!.problem, status.items[0]!.current!.value], [[], 'One: this price was rejected before.', 108]);
  bank([1090, 1110]);
  const [other] = (await run()).items[0]!.held;
  // Approved on a day that has a price already.
  await Promise.allSettled([call('POST', '/approve', { ids: [other!.id] }), call('POST', '/approve', { ids: [other!.id] })]);
  assert.deepEqual(await brief(), [['live', day(1), 100, null], ['live', day(), 1090, 'jump'], ['rejected', day(), 1081, 'jump']]);
});

test('shares and commodities may move a little more', async () => {
  const [stock, list] = [await addSource(ONE, { kind: 'share' }), await addSource(TWO, { kind: 'commodity' })];
  const items = [await addItem('AAA', { kind: 'share' }), await addItem('BBB', { kind: 'share' }), await addItem('GOLD', { kind: 'commodity', name: 'Gold', unit: 'USD per ounce' })];
  for (const [i, item] of items.entries()) await addLive(item, i < 2 ? stock : list, 100);
  net.pages.set(ONE, { body: shares(day(), [['AAA', 'The AAA', '114.00', '14'], ['BBB', 'The BBB', '116.00', '16']]) });
  net.pages.set(TWO, { body: goods(day(), [['Gold', '86', 'USD/oz']]) });
  const status = await run();
  assert.deepEqual(status.items.map((i) => [i.code, i.current!.value, i.held.length]), [['GOLD', 86, 0], ['AAA', 114, 0], ['BBB', 100, 1]]);
});

test('what is not found keeps its last price and its date', async () => {
  const [source, item, euro] = [await addSource(), await addItem(), await addItem('EUR')];
  await addLive(item, source, 160, 9);
  net.pages.set(ONE, { body: oneTable(day(), [['GBP', 200, 204]]) });
  let status = await run();
  assert.deepEqual(status.items.map((i) => i.problem), ['Not found in any outlet.', 'Not found in any outlet.']);
  assert.equal(status.sources[0]!.problem, 'None of the items were found on this page.');
  assert.equal(robot.prompts.length, 0, 'a page that does not name them is not sent to the AI');
  assert.deepEqual([(await shown()).price.value, (await shown()).price.asOf.slice(0, 10)], [160, day(9)]);

  net.pages.set(ONE, { body: oneTable(day(), [['USD', 165, 160], ['EUR', 188, 192]]) });
  status = await run();
  assert.deepEqual(status.items.map((i) => i.problem).sort(), ['One: buying (165) is higher than selling (160).', null]);
  net.pages.set(ONE, { body: oneTable(day(20), [['USD', 160, 163]]) });
  status = await run();
  assert.match(status.sources[0]!.problem, /^The prices on the page are old/);
  // An outlet that fails says nothing about the items, and the others are read all the same.
  net.pages.set(ONE, { status: 500 });
  await addSource(TWO);
  bank([161, 164], day(), TWO);
  status = await run();
  assert.ok(status.sources[0]!.problem && !status.sources[1]!.problem && status.problem === null);
  assert.deepEqual(status.items.find((i) => i.id === item)!.held.map((h) => h.sourceName), ['Two']);
  assert.ok(euro);
  net.pages.set(TWO, { status: 500 });
  assert.equal((await run()).problem, 'None of the outlets for currencies could be read. The list of outlets says why.');
});

test('which outlet is shown', async () => {
  const [one, two, item] = [await addSource(), await addSource(TWO), await addItem()];
  const main = async () => {
    const { price, others } = await shown();
    return [price.value, ...others.map((o: any) => o.value)];
  };
  await addLive(item, one, 100, 3);
  await addLive(item, two, 200, 0);
  assert.deepEqual(await main(), [100, 200], 'the first in the order, up to three days old');
  await call('PUT', '/sources/order', { kind: 'currency', ids: [two, one] });
  assert.deepEqual(await main(), [200, 100]);
  await call('PUT', '/sources/order', { kind: 'currency', ids: [one, two] });
  await pool.query(`update price_values set day = day - 1 where value = 100`);
  assert.deepEqual(await main(), [200], 'four days are too old');
  await pool.query(`update price_values set day = day - 10 where value = 200`);
  assert.deepEqual(await main(), [100], 'nothing is new, so the newest');
  await pool.query('delete from price_values');
  await pool.query('update price_sources set enabled = id <> $1', [one]);
  await addLive(item, one, 100, 0);
  await addLive(item, two, 200, 1);
  assert.deepEqual(await main(), [200], 'an outlet that is off comes last');

  // Typed by an admin: wins on the same day, and until an outlet has a newer one.
  await call('POST', `/items/${item}/value`, { value: 210, selling: 214, asOf: at(1), sourceName: ' Central bank ' });
  const { price, others } = await shown();
  assert.deepEqual([price, others[0].value], [{ sourceId: null, sourceName: 'Central bank', sourceUrl: null, value: 210, selling: 214, changePercent: null, asOf: `${day(1)}T00:00:00.000000Z` }, 200]);
  assert.deepEqual((await visitor.call('GET', `/api/prices/${item}/history`)).map((v: any) => v.value), [210]);
  await call('POST', `/items/${item}/value`, { value: 211, asOf: at(1), sourceName: 'Central bank', sourceUrl: 'https://bank.example/x' });
  assert.deepEqual([(await shown()).price.value, (await shown()).price.sourceUrl, (await values()).length], [211, 'https://bank.example/x', 3]);
  await addLive(item, two, 220, 0);
  assert.deepEqual(await main(), [220]);
});

test('the AI is asked once for each outlet, only for what is missing, and its numbers are checked', async () => {
  await Promise.all([addSource(ONE, { kind: 'commodity' }), addSource(TWO, { kind: 'commodity' })]);
  for (const [position, [code, name]] of [['GOLD', 'Gold'], ['SILVER', 'Silver'], ['WHEAT', 'Wheat']].entries()) await addItem(code, { kind: 'commodity', name, position, unit: 'USD per ounce' });
  await addItem('SECRET', { kind: 'commodity', name: 'Secret', visible: false });
  net.pages.set(ONE, { body: `${goods(day(), [['Gold', '2,650', 'USD/oz']])}<div>Silver</div><div>31.20</div><div>Wheat</div><div>+4.10%</div><div>Secret</div><div>7</div>` });
  net.pages.set(TWO, { body: goods(day(), [['Gold', '2,651', 'USD/oz'], ['Silver', '31.30', 'USD/oz']]) });
  const status = await run();
  assert.equal(robot.prompts.length, 1);
  assert.match(robot.prompts[0]!, /\[0\] Silver \(SILVER\), commodity, in USD per ounce\n/);
  assert.ok(!/\[\d\] (Gold|Wheat|Secret)/.test(robot.prompts[0]!), 'only what has a possible price behind its name');
  assert.deepEqual(status.items.map((i) => [i.code, ...i.held.map((h) => h.value)]).sort(), [['GOLD', 2650, 2651], ['SECRET'], ['SILVER', 31.2, 31.3], ['WHEAT']]);

  robot.say = async () => { throw new AiBadAnswer('The AI sent something that cannot be read.'); };
  assert.equal((await run()).problem, 'One: The AI sent something that cannot be read.');
  // Two answers for one item: neither counts.
  await pool.query('delete from price_values');
  robot.say = async () => [31.2, 31.2].map((value) => ({ item: 0, value, selling: null, unit: '', quote: 'Silver 31.20' }));
  assert.deepEqual((await run()).items.find((i) => i.code === 'SILVER')!.held.map((h) => h.value), [31.3]);
  const none = make({}, null);
  const last = await run(none);
  assert.deepEqual([last.aiAvailable, last.problem], [false, null]);
});

test('a page with cards needs no AI, also for what is wrong or missing on it', async () => {
  await addSource();
  for (const [position, code] of ['USD', 'EUR', 'KES'].entries()) await addItem(code, { position });
  net.pages.set(ONE, { body: cardPage(card('USD/ETB', 'Cash', '162.1 / 165.3', day()), card('EUR/ETB', 'Cash', '192 / 188', day())) });
  const status = await run();
  assert.equal(robot.prompts.length, 0);
  assert.deepEqual(status.items.map((i) => [i.code, i.held[0]?.value ?? null, i.problem]), [
    ['USD', 162.1, null], ['EUR', null, 'One: buying (192) is higher than selling (188).'], ['KES', null, 'Not found in any outlet.']]);
  // Without cards the AI is asked as before.
  net.pages.set(ONE, { body: '<p>KES 1.2 1.3</p>' });
  await run();
  assert.equal(robot.prompts.length, 1);
});

test('a commodity under its label needs no AI', async () => {
  await addSource(ONE, { kind: 'commodity' });
  await addItem('', { kind: 'commodity', name: 'Gold 24 Karat', unit: 'birr per gram' });
  net.pages.set(ONE, { body: '<h1>Gold today</h1><div>24 Karat (ETB per gram)</div><div>18,000.50</div>' });
  assert.equal((await run()).items[0]!.held[0]!.value, 18000.5);
  assert.equal(robot.prompts.length, 0);
});

test('after the AI has refused, it is not asked before its time, not by the newsroom\'s own note either', async () => {
  await Promise.all([addSource(ONE, { kind: 'commodity' }), addSource(TWO, { kind: 'commodity' })]);
  await addItem('GOLD', { kind: 'commodity', name: 'Gold', unit: '' });
  for (const url of [ONE, TWO]) net.pages.set(url, { body: '<p>Gold</p><p>2,650</p>' });
  const ready = new Date(Date.now() + 3_600_000);
  robot.say = async () => { throw new AiUnavailable('Today\'s requests of the AI plan are used up (429). The stories stay for a later round.', ready); };
  let status = await run();
  assert.equal(robot.prompts.length, 1, 'the second outlet does not ask again');
  assert.equal(status.problem, 'Today\'s requests of the AI plan are used up (429). Prices that are not in a plain table were not looked for.');
  assert.equal(Date.parse(status.aiReadyAt!), ready.getTime());
  assert.equal((await pool.query('select ai_ready_at from newsroom')).rows[0].ai_ready_at.getTime(), ready.getTime());
  status = await run();
  assert.equal(robot.prompts.length, 1);
  assert.match(status.problem!, /limit is reached for now \(429\)/);
  robot = fakePriceAi();
  await pool.query(`update newsroom set ai_ready_at = now() - interval '1 second'`);
  status = await prices.getAdmin();
  assert.deepEqual([status.problem, status.aiReadyAt], [null, null]);
  assert.equal((await run()).items[0]!.held.length, 2);
});

test('by itself once a day, and again after an hour when nothing could be read', async () => {
  const [source, item] = [await addSource(), await addItem()];
  await addSource(TWO, { kind: 'share' });
  await addLive(item, source, 160, 1, 163);
  bank([161, 164]);
  await next(clock(9));
  assert.equal(await timer(8, 59), 'todayT09:00');
  assert.equal(reads(ONE), 0);
  assert.equal(await timer(9, 1), 'tomorrowT09:00');
  assert.equal(await timer(9, 30), 'tomorrowT09:00');
  assert.deepEqual([(await shown()).price.value, reads(ONE), reads(TWO)], [161, 1, 0], 'shares have their own time');
  await timer(17, 1);
  assert.deepEqual([reads(ONE), reads(TWO)], [1, 1]);

  await next(clock(9), clock(41));
  net.pages.set(ONE, { status: 503 });
  assert.equal(await timer(9, 10), 'todayT10:10');
  // A time from yesterday starts nothing in the night, and nothing starts while it is off.
  net.calls.length = 0;
  await next(clock(-13), clock(-7));
  await timer(3);
  await prices.set(false);
  await timer(12);
  assert.equal(net.calls.length, 0);

  await prices.set(true);
  bank([162, 165]);
  await next(clock(9), clock(41));
  assert.deepEqual(await Promise.all([timer(9, 5), timer(9, 5)]), ['tomorrowT09:00', 'tomorrowT09:00']);
  assert.equal(reads(ONE), 1);
});

const EMPTY = { body: cardPage() };
const cards = (...rates: [string, string][]) => ({ body: cardPage(...rates.map(([code, prices]) => card(`${code}/ETB`, 'Cash', prices, day()))) });

test('a bank that publishes later is tried again, alone and without the AI', async () => {
  const [one, two, item] = [await addSource(), await addSource(TWO), await addItem()];
  for (const source of [one, two]) await addLive(item, source, 160, 1, 163);
  net.pages.set(ONE, EMPTY);
  bank([161, 164], day(), TWO);
  await next(clock(9));
  assert.equal(await timer(9, 1), 'todayT11:00');
  assert.equal(robot.prompts.length, 0, 'a menu that only names currencies is not sent to the AI');
  const morning = await prices.getAdmin();
  assert.equal(morning.sources[0]!.problem, 'None of the items were found on this page.');
  // Not there yet, and a page that fails says nothing worse than the morning did.
  net.pages.set(ONE, { status: 500 });
  bank([190, 194], day(), TWO);
  assert.equal(await timer(11), 'todayT13:00');
  let status = await prices.getAdmin();
  assert.deepEqual([status.sources.map((s) => s.problem), status.items[0]!.problem, status.problem], [morning.sources.map((s) => s.problem), null, null]);
  net.pages.set(ONE, cards(['USD', '162 / 165']));
  assert.equal(await timer(13, 20), 'tomorrowT09:00', 'here at the second try');
  status = await prices.getAdmin();
  assert.deepEqual([status.items[0]!.current!.sourceName, status.items[0]!.current!.value, status.sources[0]!.problem], ['One', 162, null]);
  assert.deepEqual([reads(ONE), reads(TWO)], [3, 1]);
  assert.equal(await timer(15), 'tomorrowT09:00');
  assert.equal(reads(ONE), 3);

  // Text that only the AI could read is left for the next morning.
  net.pages.set(ONE, { body: '<p>USD 163 166</p>' });
  await pool.query('delete from price_values where day = $1', [day()]);
  await next(clock(11));
  assert.equal(await timer(11), 'todayT13:00');
  assert.equal(robot.prompts.length, 0);
});

test('what a bank never has costs a few reads a day, until 17:00', async () => {
  await addSource();
  for (const [position, code] of ['USD', 'KES'].entries()) await addItem(code, { position });
  net.pages.set(ONE, cards(['USD', '162 / 165']));
  await next(clock(9));
  const times: string[] = [];
  for (let minutes = 8 * 60; minutes < 24 * 60; minutes += 20) {
    // Each time is a server of its own, as after a restart.
    times.push(await timer(Math.floor(minutes / 60), minutes % 60));
  }
  assert.deepEqual([...new Set(times)], ['todayT09:00', 'todayT11:00', 'todayT13:00', 'todayT15:00', 'todayT17:00', 'tomorrowT09:00']);
  assert.equal(reads(ONE), 5);
  const status = await prices.getAdmin();
  assert.deepEqual(status.items.map((i) => [i.held.length, i.problem]), [[1, null], [0, 'Not found in any outlet.']]);
  // A hidden one is not worth it.
  await pool.query(`update price_items set visible = false where code = 'KES'`);
  await next(clock(9));
  assert.equal(await timer(9), 'tomorrowT09:00');
  // The server slept through the last try, or through the day.
  await pool.query(`update price_items set visible = true`);
  net.calls.length = 0;
  await next(clock(17));
  assert.equal(await timer(17, 6), 'tomorrowT09:00');
  assert.equal(reads(ONE), 0);
  await next(clock(13));
  assert.equal(await timer(16, 30), 'tomorrowT09:00');
  assert.equal(reads(ONE), 1);
  await next(clock(13 - 24));
  assert.equal(await timer(9, 10), 'todayT11:00', 'the usual round of the next morning');
});

test('a later try: switched off, by hand in between, one that died, and what waits already', async () => {
  const [source, item] = [await addSource(), await addItem()];
  await addLive(item, source, 160, 1, 163);
  net.pages.set(ONE, EMPTY);
  await next(clock(9));
  await timer(9);
  await prices.set(false);
  assert.equal(await timer(11), 'todayT11:00');
  assert.equal(reads(ONE), 1);
  await prices.set(true);
  // Its server goes away in the middle: the time of the one after it is set already.
  net.pages.set(ONE, { hang: true });
  const dying = make({ clock: () => clock(11, 1) });
  dying.start();
  await until(() => reads(ONE) === 2);
  await dying.stop();
  await dying.settled();
  assert.deepEqual([(await state()).run_id, (await state()).next_main_at.getTime()], [null, clock(13)]);

  // By hand, with a jump that waits. The later try finds nothing late any more, and reads nothing.
  bank([200, 204]);
  const [held] = (await run()).items[0]!.held;
  assert.equal((await state()).next_main_at.getTime(), clock(13));
  net.calls.length = 0;
  assert.equal(await timer(13), 'tomorrowT09:00');
  assert.equal(reads(ONE), 0);
  // Another currency is late, and the page now shows yesterday again: the price that waits stays.
  await addItem('EUR');
  bank([161, 164], day(1));
  await next(clock(13));
  await timer(13);
  assert.equal(reads(ONE), 1);
  await run();
  assert.deepEqual((await prices.getAdmin()).items.find((i) => i.id === item)!.held.map((h) => h.id), [held!.id]);
});

test('an outlet of commodities is only tried again when it gave nothing at all', async () => {
  await addSource(ONE, { kind: 'commodity' });
  await addSource(TWO, { kind: 'commodity' });
  for (const [position, code] of ['GOLD', 'SILVER'].entries()) await addItem(code, { kind: 'commodity', name: code, position });
  net.pages.set(ONE, { body: goods(day(5), [['Gold', '2,650', '']]) });
  net.pages.set(TWO, { status: 500 });
  await next(clock(9));
  assert.equal(await timer(9), 'todayT11:00');
  net.pages.set(TWO, { body: goods(day(3), [['Gold', '2,651', '']]) });
  assert.equal(await timer(11), 'tomorrowT09:00');
  assert.deepEqual([reads(ONE), reads(TWO)], [1, 2]);
});

test('two servers do not read at the same time, and a round that died frees its place', async () => {
  await addSource();
  await addItem();
  let wake = () => {};
  const asleep = new Promise<void>((resolve) => { wake = resolve; });
  const { transport } = net;
  bank([150, 153]);
  let waits = false;
  net.transport = async (url, signal) => {
    if (url.href === ONE && !waits) {
      waits = true;
      await asleep;
      return { status: 200, headers: { 'content-type': 'text/html' }, body: (async function* () { yield Buffer.from(oneTable(day(), [['USD', 150, 153]])); })() };
    }
    return transport(url, signal);
  };
  const other = make();
  assert.equal((await prices.runNow()).running, true);
  await until(() => waits);
  for (const one of [prices, other]) await assert.rejects(one.runNow(), { status: 409 });
  // As if the server of the first round had not given a sign of life for three minutes.
  await pool.query(`update prices set running_until = now() - interval '1 second'`);
  bank([162, 165]);
  assert.deepEqual((await run(other)).items[0]!.held.map((h) => h.value), [162]);
  // The old round wakes up, and saves nothing.
  wake();
  await prices.settled();
  assert.deepEqual([(await brief()).map((v) => v[2]), (await state()).run_id, (await state()).problem], [[162], null, null]);
});

/** Runs a round in which something happens while the page of the first outlet is on its way. */
const during = async (what: () => Promise<unknown>, one = prices) => {
  const { transport } = net;
  let done = false;
  net.transport = async (url, signal) => {
    if (url.href === ONE && !done) {
      done = true;
      await what();
    }
    return transport(url, signal);
  };
  const status = await run(one);
  assert.ok(done);
  net.transport = transport;
  return status;
};

test('changes during a round', async () => {
  const start = async () => {
    await pool.query('delete from price_sources; delete from price_items');
    const ids = [await addSource(), await addItem(), await addItem('EUR', { position: 2 })] as const;
    net.pages.set(ONE, { body: oneTable(day(), [['USD', 162, 165], ['EUR', 188, 192]]) });
    return ids;
  };
  const input = { kind: 'currency', name: 'One', url: ONE, enabled: true };
  let [source, usd] = await start();
  await during(() => call('DELETE', `/sources/${source}`));
  assert.deepEqual([await values(), (await state()).problem], [[], null]);

  [source, usd] = await start();
  let status = await during(() => call('DELETE', `/items/${usd}`));
  assert.deepEqual(status.items.map((i) => [i.code, i.held.length]), [['EUR', 1]]);

  [source] = await start();
  await during(() => call('PUT', `/sources/${source}`, { ...input, enabled: false }));
  assert.deepEqual(await values(), []);

  [source] = await start();
  status = await during(() => call('PUT', `/sources/${source}`, { ...input, url: TWO }));
  assert.deepEqual([await values(), status.sources[0]!.lastCheckedAt], [[], null], 'the old page says nothing about the new one');

  [source, usd] = await start();
  await during(() => call('PUT', `/items/${usd}`, { kind: 'currency', name: 'Pound', code: 'GBP', unit: 'birr', decimals: 2, onHome: true, visible: true }));
  assert.equal((await values()).length, 1, 'only the euro');

  // Switching off ends an automatic round at once, also from another server, but not one that an admin has started.
  await start();
  await during(() => call('PUT', '', { automatic: false }));
  assert.equal((await values()).length, 2);
  for (const other of [make(), null]) {
    await start();
    const { transport } = net;
    let asked = false;
    net.transport = async (url, signal) => {
      if (url.href === ONE && !asked) {
        asked = true;
        await (other ?? switching).set(false);
      }
      return transport(url, signal);
    };
    const switching = make({ clock: () => clock(10) });
    await prices.set(true);
    await next(clock(9));
    switching.start();
    await until(async () => asked && (await state()).run_id === null);
    await switching.stop();
    net.transport = transport;
    assert.deepEqual([await values(), (await state()).problem], [[], null]);
  }
});

test('another page, code or unit starts anew', async () => {
  const [source, item] = [await addSource(), await addItem()];
  await addLive(item, source, 160, 1, 163);
  bank([300, 306]);
  assert.equal((await run()).items[0]!.held[0]!.reason, 'jump');
  await call('PUT', `/sources/${source}`, { kind: 'currency', name: 'One', url: TWO, enabled: true });
  assert.deepEqual((await prices.getAdmin()).items[0]!.held, [], 'what waited was from the old page');
  bank([161, 164], day(), TWO);
  assert.equal((await run()).items[0]!.held[0]!.reason, 'first');
  await call('POST', '/approve', { ids: [(await prices.getAdmin()).items[0]!.held[0]!.id] });
  assert.deepEqual((await run()).items[0]!.held, []);
  await call('PUT', `/items/${item}`, { kind: 'currency', name: 'x', code: 'EUR', unit: 'birr', decimals: 2, onHome: true, visible: true });
  net.pages.set(TWO, { body: oneTable(day(), [['EUR', 162, 165]]) });
  assert.equal((await run()).items[0]!.held[0]!.reason, 'first');
});

test('the homepage has markets, and still the old board', async () => {
  const source = await addSource();
  assert.deepEqual((await visitor.call('GET', '/api/homepage')).markets, []);
  const codes = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  // G is not on the homepage and H is not visible at all.
  const before: Record<string, number> = { A: 90, B: 110, C: 102, G: 100, H: 1 };
  for (const [i, code] of codes.entries()) {
    const id = await addItem(code, { position: 9 - i, onHome: code !== 'G', visible: code !== 'H' });
    if (code !== 'F') await addLive(id, source, 100 + i, 0);
    if (code in before) await addLive(id, source, before[code]!, 1);
  }
  const { markets, board } = await visitor.call('GET', '/api/homepage');
  assert.ok(Array.isArray(board));
  assert.deepEqual([markets.length, markets[0].kind, markets[0].total, markets[0].items.map((i: any) => i.code)], [1, 'currency', 6, ['E', 'D', 'C', 'B', 'A']]);
  assert.deepEqual(markets[0].items[0].others, []);
  assert.deepEqual(markets[0].moves, { up: 2, down: 1, same: 1 });
  assert.deepEqual((await visitor.call('GET', '/api/prices')).map((g: any) => [g.total, g.items.map((i: any) => i.code)]), [[6, ['G', 'E', 'D', 'C', 'B', 'A']]]);
  const hidden = (await pool.query(`select id from price_items where code = 'H'`)).rows[0].id;
  for (const id of [hidden, missing]) await rejects(visitor.call('GET', `/api/prices/${id}/history`), 'not_found');
  const blocks = (await admin.call('GET', '/api/admin/homepage')).draft;
  await admin.call('PUT', '/api/admin/homepage/draft', { ...blocks, blocks: blocks.blocks.map((b: any) => ({ ...b, visible: b.block !== 'board' })) });
  assert.deepEqual((await admin.call('GET', '/api/admin/homepage/preview')).markets, []);
});

test('only for admins, and everything is checked', async () => {
  const routes: [string, string, unknown?][] = [
    ['GET', ''], ['PUT', '', { automatic: false }], ['POST', '/run'], ['POST', '/sources', {}], ['PUT', `/sources/${missing}`, {}], ['DELETE', `/sources/${missing}`],
    ['PUT', '/sources/order', {}], ['PUT', '/items/order', {}], ['POST', '/items', {}], ['PUT', `/items/${missing}`, {}], ['DELETE', `/items/${missing}`],
    ['POST', `/items/${missing}/value`, {}], ['POST', '/approve', {}], ['POST', '/reject', {}]];
  for (const [method, path, body] of routes) {
    assert.equal((await visitor.send(method, `/api/admin/prices${path}`, body)).status, 401, path);
    assert.equal((await person.send(method, `/api/admin/prices${path}`, body)).status, 403, path);
  }
  assert.equal((await state()).automatic, true);

  const source = { kind: 'share', name: 'Exchange', url: 'https://exchange.example/market', enabled: true };
  await call('POST', '/sources', source);
  await rejects(call('POST', '/sources', source), 'invalid', /already in the list/);
  await call('POST', '/sources', { ...source, kind: 'commodity' });
  await call('POST', '/sources', { ...source, name: 'Second', url: 'https://second.example/' });
  for (const over of [{ url: 'http://exchange.example/' }, { url: 'https://127.0.0.1/' }, { url: 'https://localhost/' }, { name: ' ' }, { kind: 'bond' }, { enabled: 1 }, { x: 1 }]) {
    await rejects(call('POST', '/sources', { ...source, name: 'New', ...over }), 'invalid');
  }
  const list = (await call('GET', '')).sources;
  assert.deepEqual(list.map((s: any) => [s.kind, s.name, s.position]), [['commodity', 'Exchange', 1], ['share', 'Exchange', 1], ['share', 'Second', 2]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ['enabled', 'id', 'kind', 'lastCheckedAt', 'lastSuccessAt', 'name', 'position', 'problem', 'url']);
  await rejects(call('PUT', `/sources/${list[1].id}`, { ...source, kind: 'currency' }), 'invalid', /kind of an outlet/);
  await rejects(call('PUT', `/sources/${missing}`, source), 'not_found');
  for (const ids of [[], [list[1].id], [list[1].id, list[0].id], [list[1].id, list[1].id], [list[1].id, list[2].id, missing], ['x']]) await rejects(call('PUT', '/sources/order', { kind: 'share', ids }), 'invalid');
  await call('PUT', '/sources/order', { kind: 'share', ids: [list[2].id, list[1].id] });
  assert.deepEqual((await call('GET', '')).sources.map((s: any) => s.name), ['Exchange', 'Second', 'Exchange']);

  const item = { kind: 'share', name: 'Company', code: 'tele', unit: 'birr', decimals: 2, onHome: true, visible: true };
  await call('POST', '/items', item);
  await rejects(call('POST', '/items', { ...item, name: 'Else' }), 'invalid', /^"Company" is already in the list\. You can type a price there\.$/);
  await rejects(call('POST', '/items', { ...item, code: '', name: 'company' }), 'invalid', /already in the list/);
  for (const over of [{ code: 'A B' }, { code: 'X'.repeat(13) }, { decimals: 7 }, { decimals: 1.5 }, { name: '' }, { unit: 'x'.repeat(31) }, { id: missing }]) {
    await rejects(call('POST', '/items', { ...item, name: 'New', code: 'NEW', ...over }), 'invalid');
  }
  for (const name of ['B', 'C', 'D', 'E']) await call('POST', '/items', { ...item, name, code: '' });
  await rejects(call('POST', '/items', { ...item, name: 'F', code: '' }), 'invalid', /At most 5/);
  await call('POST', '/items', { ...item, name: 'F', code: '', onHome: false });
  const { items } = await call('GET', '');
  assert.deepEqual(Object.keys(items[0]).sort(), ['code', 'current', 'decimals', 'held', 'id', 'kind', 'name', 'onHome', 'position', 'problem', 'unit', 'visible']);
  assert.deepEqual([items[0].code, items.map((i: any) => i.position)], ['TELE', [1, 2, 3, 4, 5, 6]]);
  await rejects(call('PUT', `/items/${items[5].id}`, { ...item, name: 'F', code: '' }), 'invalid', /At most 5/);
  await call('PUT', `/items/${items[0].id}`, { ...item, name: 'Company two' });
  await rejects(call('PUT', `/items/${items[0].id}`, { ...item, kind: 'currency' }), 'invalid', /kind of an item/);
  await call('PUT', '/items/order', { kind: 'share', ids: items.map((i: any) => i.id).reverse() });
  assert.equal((await call('GET', '')).items[5].name, 'Company two');

  const typed = { value: 5, asOf: at(), sourceName: 'Me' };
  const path = `/items/${items[0].id}/value`;
  for (const over of [{ value: 0 }, { value: -1 }, { value: '5' }, { value: 1e13 }, { selling: 6 }, { asOf: 'today' }, { asOf: at(-2) }, { sourceName: '' }, { sourceUrl: 'http://x.example' }, { x: 1 }]) {
    await rejects(call('POST', path, { ...typed, ...over }), 'invalid');
  }
  await call('POST', path, { ...typed, asOf: day() });
  await rejects(call('POST', `/items/${missing}/value`, typed), 'not_found');
  const dollar = await addItem();
  await rejects(call('POST', `/items/${dollar}/value`, { ...typed, selling: 4 }), 'invalid', /higher than selling/);
  for (const ids of [[], ['x']]) await rejects(call('POST', '/approve', { ids }), 'invalid');
  await rejects(call('POST', '/approve', { ids: [missing] }), 'not_found');
  await rejects(call('POST', '/run', { kind: 'bond' }), 'invalid');
  await call('DELETE', `/items/${items[0].id}`);
  await rejects(call('DELETE', `/items/${items[0].id}`), 'not_found');
  await call('DELETE', `/sources/${list[0].id}`);
  await rejects(call('DELETE', `/sources/${list[0].id}`), 'not_found');

  const answer = await admin.send('POST', '/api/admin/prices/run', { kind: 'share' });
  assert.deepEqual([answer.status, answer.data.running], [200, true]);
  await prices.settled();
  assert.throws(() => createPrices({ production: true }, pool, null, { web: {} }), /Stand-ins/);
});

test('an item and its price in one step', async () => {
  const base = { code: '', unit: 'birr', decimals: 2, onHome: true, visible: true };
  const price = { value: 160, sourceName: 'The bank', asOf: day() };
  const made: string[] = [];
  for (const [kind, over] of [['currency', { selling: 163 }], ['commodity', { sourceUrl: 'https://goods.example/' }], ['share', {}]] as const) {
    const answer = await admin.send('POST', '/api/admin/prices/items', { ...base, kind, name: 'New One', code: 'new1', price: { ...price, ...over } });
    assert.equal(answer.status, 200);
    assert.deepEqual(Object.keys(answer.data), ['id']);
    made.push(answer.data.id);
  }
  const markets = await visitor.call('GET', '/api/prices');
  assert.deepEqual(markets.map((m: any) => [m.kind, m.items[0].id, m.items[0].price.value, m.items[0].price.selling, m.items[0].price.sourceName, m.items[0].price.sourceUrl]), [
    ['currency', made[0], 160, 163, 'The bank', null], ['commodity', made[1], 160, null, 'The bank', 'https://goods.example/'], ['share', made[2], 160, null, 'The bank', null]]);

  // A wrong price leaves nothing behind, whether its form or its sense is wrong.
  const names = async () => (await call('GET', '')).items.map((i: any) => i.name);
  const share = { ...base, kind: 'share', name: 'Other', code: 'OTHER' };
  await rejects(call('POST', '/items', { ...share, price: { ...price, selling: 163 } }), 'invalid', /Only currencies have a selling price/);
  await rejects(call('POST', '/items', { ...share, kind: 'currency', price: { ...price, selling: 150 } }), 'invalid', /higher than selling/);
  for (const over of [{ value: 0 }, { value: '5' }, { asOf: at(-2) }, { sourceName: '' }, { sourceUrl: 'http://x.example' }, { x: 1 }]) {
    await rejects(call('POST', '/items', { ...share, price: { ...price, ...over } }), 'invalid');
  }
  assert.deepEqual(await names(), ['New One', 'New One', 'New One']);

  // Already there: by code, or by name when one of the two has no code.
  await rejects(call('POST', '/items', { ...share, code: 'NEW1', price }), 'invalid', /"New One" is already in the list\. You can type a price there/);
  for (const name of ['new one', 'NewOne', ' NEW  one ']) await rejects(call('POST', '/items', { ...share, name, code: '', price }), 'invalid', /already in the list/);
  await rejects(call('POST', '/items', { ...share, name: 'new one', price }), 'invalid', /already in the list/);
  assert.equal((await names()).length, 3);
  await call('POST', '/items', { ...share, name: 'NewOne', code: 'NEW2' });
  await call('POST', '/items', { ...share, name: 'Without', code: '' });

  // Look-alikes from before can still be changed. A price does not belong in that address.
  await pool.query(`insert into price_items (kind, name, code, unit) values ('share', 'With  Out', '', 'birr')`);
  const twin = (await call('GET', '')).items.find((i: any) => i.name === 'With  Out');
  await call('PUT', `/items/${twin.id}`, { ...share, name: 'With  Out', code: '', unit: 'USD' });
  await rejects(call('PUT', `/items/${twin.id}`, { ...share, name: 'With  Out', code: '', price }), 'invalid');
});

test('an item that only gets prices by hand is not reported as missing', async () => {
  const [source, item, other, bare] = [await addSource(), await addItem('XOF'), await addItem('EUR'), await addItem('KES')];
  await addLive(item, null, 5, 1);
  await addLive(other, null, 188, 1);
  await addLive(other, source, 187, 2);
  net.pages.set(ONE, { body: oneTable(day(), [['GBP', 200, 204]]) });
  const problems = async () => Object.fromEntries((await run()).items.map((i) => [i.code, i.problem]));
  assert.deepEqual(await problems(), { XOF: null, EUR: 'Not found in any outlet.', KES: 'Not found in any outlet.' });
  assert.equal(robot.prompts.length, 0, 'the page does not name it, so the AI is not asked');
  await call('POST', `/items/${bare}/value`, { value: 1.2, sourceName: 'Me', asOf: day() });
  assert.equal((await call('GET', '')).items.find((i: any) => i.id === bare).problem, null, 'at once, not only after the next round');

  // Once an outlet has it, that price waits and the one by hand stays.
  net.pages.set(ONE, { body: oneTable(day(), [['XOF', 6, 6.2]]) });
  const found = (await run()).items.find((i) => i.id === item)!;
  assert.deepEqual([found.current!.value, found.held.map((h) => h.value)], [5, [6]]);
});

test('what the migration brings', async () => {
  const own = await ownDatabase('prices_seed');
  try {
    const { rows } = await own.pool.query(`select kind, string_agg(code, ' ' order by position) as codes, string_agg(code, ' ' order by position) filter (where on_home) as home from price_items group by kind order by kind`);
    assert.deepEqual(rows, [
      { kind: 'commodity', codes: 'ARABICA GOLD SESAME BRENT WHEAT', home: 'ARABICA GOLD SESAME BRENT WHEAT' },
      { kind: 'currency', codes: 'USD EUR GBP AED CNY SAR CHF CAD JPY KES', home: 'USD EUR GBP AED CNY' },
      { kind: 'share', codes: 'TELE AWAB BOAX GDAB WGBX ABAYB SIDAX AWIN', home: 'TELE AWAB BOAX GDAB WGBX' }]);
    assert.deepEqual((await own.pool.query('select kind, name, enabled from price_sources order by kind, position')).rows.map(Object.values), [
      ['currency', 'Bank of Abyssinia', true], ['currency', 'Dashen Bank', true], ['share', 'Ethiopian Stock Market', false]]);
    const { rows: [settings] } = await own.pool.query(
      `select automatic, to_char(next_main_at at time zone 'Africa/Addis_Ababa', 'HH24:MI') as main, to_char(next_share_at at time zone 'Africa/Addis_Ababa', 'HH24:MI') as share from prices`);
    assert.deepEqual(settings, { automatic: true, main: '09:00', share: '17:00' });
  } finally {
    await own.pool.end();
  }
});

test('the practice outlets of the preview work', async () => {
  const own = await ownDatabase('prices_preview');
  try {
    await addPrices(own.pool);
    const stand = startFakePrices();
    const one = createPrices({ production: false }, own.pool, stand.ai, { ...stand.options, web: { ...stand.options.web, pauseMs: 0 } });
    const held = (s: Awaited<ReturnType<typeof one.getAdmin>>) => s.items.flatMap((i) => i.held.map((h) => [i.code, h.sourceName, h.reason]));
    const waiting = [['EUR', 'Practice Bank One', 'jump'], ['CHF', 'Practice Bank One', 'first']];
    const start = await one.getAdmin();
    assert.deepEqual(held(start), waiting);
    assert.deepEqual(start.items.filter((i) => !i.current).map((i) => i.code), ['KES', 'SIDAX']);
    const markets = await readMarkets(own.pool, true);
    assert.deepEqual(markets.map((m) => [m.kind, m.items.length, m.total]), [['currency', 5, 9], ['commodity', 5, 5], ['share', 5, 7]]);
    const status = await run(one);
    assert.equal(status.problem, null);
    assert.deepEqual(held(status), waiting);
    assert.deepEqual(status.items.filter((i) => i.problem).map((i) => i.code), ['KES', 'SIDAX'], 'gold is only typed by hand');
    assert.equal(status.items.find((i) => i.code === 'WHEAT')!.current!.asOf.slice(0, 10), day(), 'found by the AI');
    stand.jumps = true;
    assert.ok(held(await run(one)).length > 15);
  } finally {
    await own.pool.end();
  }
});
