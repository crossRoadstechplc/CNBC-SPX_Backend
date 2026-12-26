// Exchange rates, against a stand-in for the outside service.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, mock, test } from 'node:test';

import { loadRatesUrl } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { migrate } from '../src/migrations.ts';
import { createRates } from '../src/rates.ts';
import { addSamples, sampleId } from './samples/add.ts';
import { ratesAnswer, startFakeRates } from './fake-rates.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, type TestServer } from './helpers.ts';

let fake: Awaited<ReturnType<typeof startFakeRates>>;
let server: TestServer;
let pool: Db;
let admin: Caller, visitor: Caller;
before(async () => {
  fake = await startFakeRates();
  pool = (await ownDatabase('rates')).pool;
  server = await startServer({ RATES_URL: fake.url }, {}, pool);
  admin = await member(server, 'Admin', { admin: true });
  visitor = new Caller(server);
});
beforeEach(async () => {
  fake.handler = null;
  fake.answer = ratesAnswer();
  await pool.query(`delete from bank_rate_sets; delete from figure_values`);
});
after(async () => {
  fake.close();
  await cleanUp(server);
  await pool.end();
});

const feed = () => createRates({ ratesUrl: fake.url }, pool, { timeoutMs: 500 });
const changed = (change: (a: any) => void) => {
  fake.answer = ratesAnswer();
  change(fake.answer);
};
const official = async () => (await pool.query(
  `select v.as_of, v.value from figure_values v join figures f on f.id = v.figure_id where f.feed is not null order by v.as_of`)).rows.map((r) => [r.as_of.toISOString(), r.value]);
const sets = async () => (await pool.query('select effective_at, rates from bank_rate_sets order by effective_at')).rows;
const banks = () => visitor.call('GET', '/api/bank-rates');
const dollar = async (who = visitor, path = 'figures') => (await who.call('GET', `/api/${path}`)).find((f: any) => f.automatic);

test('rates arrive, and visitors see them with their dates and changes', async () => {
  assert.equal(await banks(), null);
  assert.equal(await dollar(), undefined, 'no empty dollar for visitors');
  assert.equal((await dollar(admin, 'admin/figures')).value, null);
  const status = await admin.call('POST', '/api/admin/rates-feed/refresh');
  assert.ok(status.lastCheckedAt && status.lastSuccessAt === status.lastCheckedAt && status.problem === null);
  assert.deepEqual(await admin.call('GET', '/api/admin/rates-feed'), status);

  const { id, ...figure } = await dollar();
  assert.deepEqual(figure, {
    name: 'US dollar', group: 'currency', unit: 'ETB', decimals: 3, source: 'National Bank of Ethiopia', position: 0, onBoard: true, visible: true,
    isSample: false, automatic: true, value: 160.997, changePercent: null, asOf: '2026-12-22T21:00:00.000000Z' });
  const page = await banks();
  assert.deepEqual([page.source, page.effectiveAt, page.outdated, page.rates.length], ['Ankuaru', '2026-11-23T12:36:48.000000Z', true, 18]);
  assert.deepEqual(page.rates.slice(0, 2), [
    { bank: 'Bunna Bank', buying: 165.65, selling: 168.96, buyingChange: 0.05, sellingChange: 0.05 },
    { bank: 'Oromia Bank', buying: 165.53, selling: 168.84, buyingChange: null, sellingChange: null }]);
  assert.equal(page.rates.find((r: any) => r.bank === 'Lion International Bank').buyingChange, -0.25);

  // A newer set is compared with the one we stored, whatever the service says came before.
  changed((a) => {
    a.snapshot.effective_at = new Date(Date.now() - 60_000).toISOString();
    a.snapshot.rates = [{ bank: 'Bunna Bank', buying: 166, selling: 169 }];
    a.official = { ...a.official, rate: 161.5, effective_at: '2026-12-23T00:00:00+03:00' };
  });
  assert.equal((await admin.call('POST', '/api/admin/rates-feed/refresh')).problem, null);
  const now = await banks();
  assert.deepEqual([now.outdated, now.rates], [false, [{ bank: 'Bunna Bank', buying: 166, selling: 169, buyingChange: 0.35, sellingChange: 0.04 }]]);
  assert.deepEqual(await official(), [['2026-12-22T21:00:00.000Z', 161.5]], 'one value for each day, corrected');
  assert.equal((await visitor.call('GET', `/api/figures/${id}/history`)).length, 1);
});

test('nothing new means no database use, and /live never needs it', async () => {
  const rates = feed();
  await rates.refresh();
  const [query, connect] = [mock.method(pool, 'query'), mock.method(pool, 'connect')];
  for (let i = 0; i < 3; i++) assert.equal((await rates.refresh()).problem, null);
  await visitor.send('GET', '/live');
  // A jump that is still there is reported again without looking.
  changed((a) => { a.official.rate = 300; a.official.effective_at = '2026-12-22T22:00:00Z'; });
  assert.match((await rates.refresh()).problem!, /300/);
  fake.handler = (_req, res) => res.writeHead(500).end();
  await rates.refresh();
  assert.deepEqual([query.mock.callCount(), connect.mock.callCount()], [0, 0]);
  fake.handler = null;
  changed((a) => { a.official.rate = 162; });
  await rates.refresh();
  assert.equal(query.mock.callCount(), 1);
  query.mock.restore();
  connect.mock.restore();
  assert.deepEqual(await official(), [['2026-12-22T21:00:00.000Z', 162]]);
  // After a restart the same answer is compared with the database and adds nothing.
  await feed().refresh();
  assert.deepEqual([(await official()).length, (await sets()).length], [1, 2]);
});

test('a failing service changes nothing and is described in plain words', async () => {
  const rates = feed();
  const good = await rates.refresh();
  const kept = [await official(), await sets()];
  const far = '2999-01-01T00:00:00Z';
  const cases: [string, () => void, RegExp][] = [
    ['error', () => { fake.handler = (_q, res) => res.writeHead(503).end('secret detail'); }, /answered with an error \(503\)/],
    ['redirect', () => { fake.handler = (_q, res) => res.writeHead(302, { Location: 'http://127.0.0.1:9/' }).end(); }, /could not be reached/],
    ['silence', () => { fake.handler = () => {}; }, /could not be reached/],
    ['cut off', () => { fake.handler = (_q, res) => { res.write('{"base'); setTimeout(() => res.destroy(), 20); }; }, /could not be reached/],
    ['endless', () => { fake.answer = ' '.repeat(300_000); }, /far more/],
    ['not JSON', () => { fake.answer = '<html>'; }, /cannot be read/],
    ['null', () => { fake.answer = 'null'; }, /unexpected/],
    ['other currency', () => changed((a) => { a.base_currency = 'EUR'; }), /unexpected/],
    ['other quote', () => changed((a) => { a.quote_currency = 'KES'; }), /unexpected/],
    ...(['160.997', -1, 0, 1.6, 1e9, null] as unknown[]).map((rate): [string, () => void, RegExp] =>
      [`official ${rate}`, () => changed((a) => { a.official.rate = rate; }), /official rate is missing/]),
    ['official from the future', () => changed((a) => { a.official.effective_at = far; }), /official rate is missing/],
    ['official without a date', () => changed((a) => { a.official.effective_at = 'today'; }), /official rate is missing/],
    ['another source', () => changed((a) => { a.official.source = 'Somebody'; }), /official rate is missing/],
    ['banks from the future', () => changed((a) => { a.snapshot.effective_at = far; }), /bank rates are missing/],
    ['no banks', () => changed((a) => { a.snapshot.rates = []; }), /bank rates are missing/],
    ['too many banks', () => changed((a) => { a.snapshot.rates = Array.from({ length: 101 }, (_, i) => ({ bank: `B${i}`, buying: 100, selling: 101 })); }), /bank rates are missing/],
    ['only bad banks', () => changed((a) => { a.snapshot.rates = [{ bank: 'A', buying: 0, selling: 1 }]; }), /bank rates are missing/],
  ];
  for (const [name, prepare, message] of cases) {
    fake.handler = null;
    fake.answer = ratesAnswer();
    prepare();
    const status = await rates.refresh();
    assert.match(status.problem!, message, name);
    assert.match(status.problem!, /last good rates stay/);
    assert.doesNotMatch(status.problem!, /secret|127\.0\.0\.1/);
    assert.equal(status.lastSuccessAt, good.lastSuccessAt, name);
    assert.deepEqual([await official(), await sets()], kept, name);
  }
  fake.handler = null;
  fake.answer = ratesAnswer();
  assert.equal((await rates.refresh()).problem, null);
});

test('the two parts are independent, and one bad bank is only left out', async () => {
  changed((a) => { a.official = null; });
  assert.match((await feed().refresh()).problem!, /^The official rate is missing/);
  assert.deepEqual([(await official()).length, (await sets()).length], [0, 2]);
  await pool.query('delete from bank_rate_sets');
  changed((a) => { delete a.snapshot; });
  assert.match((await feed().refresh()).problem!, /^The bank rates are missing/);
  assert.deepEqual([(await official()).length, (await sets()).length], [1, 0]);

  changed((a) => {
    a.previous = 'nonsense';
    a.snapshot.rates = [
      { bank: ' Good ', buying: 160, selling: 160 }, { bank: 'Reversed', buying: 165, selling: 160 }, { bank: 'Text', buying: '160', selling: 161 },
      { bank: 'x'.repeat(101), buying: 160, selling: 161 }, { bank: ' ', buying: 160, selling: 161 }, { bank: 'Line\nbreak', buying: 160, selling: 161 }, null,
      { bank: 'Twice', buying: 160, selling: 161 }, { bank: 'twice', buying: 150, selling: 161 }, { bank: 'Twice', buying: 160, selling: 161 },
      { bank: 'Same', buying: 160, selling: 161 }, { bank: 'Same', buying: 160, selling: 161, extra: 1 },
    ];
  });
  assert.equal((await feed().refresh()).problem, null);
  assert.deepEqual((await sets()).map((s) => s.rates), [[{ bank: 'Good', buying: 160, selling: 160 }, { bank: 'Same', buying: 160, selling: 161 }]]);
});

test('a large jump waits for a person', async () => {
  const rates = feed();
  await rates.refresh();
  changed((a) => { a.official = { ...a.official, rate: 250, effective_at: '2026-12-22T22:00:00Z' }; });
  assert.match((await rates.refresh()).problem!, /from 160\.997 to 250 birr at once/);
  assert.deepEqual((await official()).map((r) => r[1]), [160.997]);
  assert.match((await feed().refresh()).problem!, /at once/, 'also after a restart');
  assert.equal((await feed().refresh({ acceptJump: true })).problem, null);
  assert.deepEqual((await official()).map((r) => r[1]), [250]);
  assert.equal((await rates.refresh({ lookAgain: true })).problem, null);
  // An older official rate than ours is not news.
  changed((a) => { a.official = { ...a.official, rate: 240, effective_at: '2026-12-01T21:00:00Z' }; });
  assert.equal((await rates.refresh()).problem, null);
  assert.equal((await official()).length, 1);
});

test('a database that is away is reported, and tried again at the next check', async () => {
  const rates = feed();
  const query = mock.method(pool, 'query', async () => { throw new Error('postgresql://secret'); });
  const status = await rates.refresh();
  query.mock.restore();
  assert.match(status.problem!, /^The rates could not be saved/);
  assert.doesNotMatch(status.problem!, /secret/);
  assert.equal((await rates.refresh()).problem, null);
  assert.equal((await official()).length, 1);
});

test('checks at the same time share one visit, and refreshing is limited', async () => {
  const before = fake.calls;
  const rates = feed();
  await Promise.all([rates.refresh(), rates.refresh(), rates.refresh()]);
  assert.equal(fake.calls, before + 1);
  const strict = await startServer({ RATES_URL: fake.url }, { limits: { ratesRefresh: 2 } }, pool);
  const boss = await member(strict, 'Boss', { admin: true });
  const answers = [];
  for (let i = 0; i < 4; i++) answers.push((await boss.send('POST', '/api/admin/rates-feed/refresh')).status);
  assert.deepEqual(answers, [200, 200, 429, 429]);
  await strict.close();
});

test('the feed can be switched off, and its address is checked', async () => {
  const off = createRates({ ratesUrl: null }, pool);
  assert.match((await off.refresh()).problem!, /switched off/);
  assert.match(off.getStatus().problem!, /switched off/);
  assert.equal(loadRatesUrl(undefined), 'https://apiv2.ankuaru.com/api/catalog/forex/latest');
  assert.equal(loadRatesUrl(' off '), null);
  for (const bad of ['http://a.example/x', 'file:///etc/passwd', 'nope']) assert.throws(() => loadRatesUrl(bad), /RATES_URL/);
});

test('the automatic dollar can be arranged but not filled or removed by hand', async () => {
  await feed().refresh();
  const { id, value: _v, changePercent: _c, asOf: _a, automatic: _auto, ...input } = await dollar();
  const put = (over: object) => admin.call('PUT', `/api/admin/figures/${id}`, { ...input, ...over });
  const moved = await put({ name: 'Dollar', position: 5, onBoard: false, visible: false, decimals: 2 });
  assert.deepEqual([moved.name, moved.position, moved.automatic, moved.value], ['Dollar', 5, true, 160.997]);
  assert.equal(await dollar(), undefined);
  for (const over of [{ unit: 'USD' }, { group: 'bonds' }, { source: 'Me' }, { isSample: true }]) await rejects(put(over), 'invalid', /filled automatically/);
  await rejects(admin.call('POST', `/api/admin/figures/${id}/values`, { asOf: '2026-01-01T00:00:00Z', value: 1 }), 'invalid', /by hand/);
  const [entry] = await admin.call('GET', `/api/figures/${id}/history`);
  await rejects(admin.call('DELETE', `/api/admin/figure-values/${entry.id}`), 'invalid', /by hand/);
  await rejects(admin.call('DELETE', `/api/admin/figures/${id}`), 'invalid', /hide it instead/);
  await rejects(admin.call('POST', '/api/admin/figures', { ...input, feed: 'usd_official' }), 'invalid');
  await put({});
  assert.equal((await feed().refresh()).problem, null, 'renaming does not disturb the feed');
  assert.equal((await official()).length, 1);
});

/** What the first version of add-samples wrote about its invented dollar, in one transaction as it did. The article is real, so it outlives migration 011. */
async function oldSampleDollar(on: Db) {
  const id = sampleId('figure-dollar');
  const article = sampleId('article-old');
  const client = await on.connect();
  await client.query('begin');
  await client.query(`insert into figures (id, name, market_group, unit, decimals, source, position, on_board, is_sample) values ($1, 'US dollar', 'currency', 'ETB', 2, 'Sample data', 10, true, true)`, [id]);
  await client.query('insert into figure_values (figure_id, as_of, value) values ($1, now(), 99.73)', [id]);
  await client.query(`insert into content (id, kind, topic, title, summary, body, visibility, is_sample) values ($1, 'news', 'economics', 'Old', 's', 'b', 'public', false)`, [article]);
  await client.query('insert into article_figures (article_id, figure_id, position) values ($1, $2, 1)', [article, id]);
  await client.query(`insert into topic_figures (topic, figure_id, position) values ('economics', $1, 1) on conflict do nothing`, [id]);
  await client.query('commit');
  client.release();
  return article;
}

for (const order of ['before', 'after'] as const) {
  test(`samples of the first version, added ${order} this migration: the real dollar takes over`, async () => {
    const own = await ownDatabase(`samples_${order}`, order === 'after');
    try {
      if (order === 'before') {
        await own.pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
        for (const name of ['001_auth.sql', '002_app.sql', '003_youtube.sql', '004_editorial.sql']) {
          const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
          await own.pool.query(sql);
          await own.pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
        }
      }
      const article = await oldSampleDollar(own.pool);
      if (order === 'before') assert.deepEqual(await migrate(own.url), ['005_rates.sql', '006_youtube_feed.sql', '007_members.sql', '008_views.sql', '009_newsroom.sql', '010_prices.sql', '011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
      await createRates({ ratesUrl: fake.url }, own.pool).refresh();
      const site = await startServer({ RATES_URL: fake.url }, {}, own.pool);
      const guest = new Caller(site);
      const check = async () => {
        const figures = await guest.call('GET', '/api/figures');
        assert.deepEqual(figures.filter((f: any) => f.name === 'US dollar').map((f: any) => [f.automatic, f.value]), [[true, 160.997]]);
        const { board } = await guest.call('GET', '/api/homepage');
        assert.deepEqual([board[0].name, board[0].automatic], ['US dollar', true]);
        assert.ok((await guest.call('GET', '/api/topics/economics')).figures.some((f: any) => f.automatic));
      };
      await check();
      assert.deepEqual((await guest.call('GET', `/api/articles/${article}`)).figures.map((f: any) => f.automatic), [true]);
      // The new command on top, and then all samples away.
      await addSamples(own.pool);
      await check();
      const story = await guest.call('GET', `/api/articles/${sampleId('article-news-markets-2')}`);
      assert.deepEqual(story.figures.map((f: any) => f.name), ['US dollar']);
      const boss = await member(site, 'Boss', { admin: true });
      await boss.call('DELETE', '/api/admin/samples');
      assert.deepEqual((await guest.call('GET', '/api/figures')).map((f: any) => [f.name, f.value]), [['US dollar', 160.997]]);
      assert.deepEqual((await guest.call('GET', '/api/homepage')).board.length, 1);
      await site.close();
    } finally {
      await own.pool.end();
    }
  });
}
