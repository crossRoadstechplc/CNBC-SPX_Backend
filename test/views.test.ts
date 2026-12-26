// Counting how often a video is played.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, mock, test } from 'node:test';

import { migrate } from '../src/migrations.ts';
import { Caller, cleanUp, db, makeContent, member, ownDatabase, rejects, startServer, stored, type TestServer } from './helpers.ts';

let server: TestServer;
let admin: Caller, one: Caller, two: Caller;
before(async () => {
  server = await startServer({ TRUST_PROXY: 'cloudflare' });
  [admin, one, two] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'One'), member(server, 'Two')]);
});
after(() => cleanUp(server));

/** The answer's status. `from` and `agent` are the network address and the browser. */
const play = async (id: string, { who = new Caller(server), from = '192.0.2.1', agent = 'Phone' } = {}) =>
  (await who.send('POST', `/api/content/${id}/views`, undefined, { 'cf-connecting-ip': from, 'User-Agent': agent })).status;
const views = async (id: string) => (await stored('content', 'id', id))[0].view_count;

test('a play counts once for each viewer and video', async () => {
  const [id, other] = [await makeContent(), await makeContent()];
  assert.deepEqual([await play(id), await play(id), await play(id.toUpperCase()), await views(id)], [204, 204, 204, 1]);
  await play(other);
  assert.deepEqual([await views(id), await views(other)], [1, 1]);
  await play(id, { from: '192.0.2.2' });
  await play(id, { agent: 'Laptop' });
  assert.equal(await views(id), 3);
  // Two accounts behind one address, each also on a second network.
  for (const who of [one, two, one, two]) await play(id, { who });
  await play(id, { who: one, from: '192.0.2.9', agent: 'Laptop' });
  assert.equal(await views(id), 5);
  // One home has many IPv6 addresses.
  await play(id, { from: '2001:db8:1:1::1' });
  await play(id, { from: '2001:db8:1:1::2' });
  await play(id, { from: '2001:db8:2:1::1' });
  assert.equal(await views(id), 7);
});

test('plays at the same moment: repeats count once, different viewers all count', async () => {
  const id = await makeContent();
  await Promise.all(Array.from({ length: 20 }, () => play(id)));
  assert.equal(await views(id), 1);
  await Promise.all(Array.from({ length: 30 }, (_, i) => play(id, { from: `198.51.100.${i}` })));
  assert.equal(await views(id), 31);
});

test('only public videos, and never plays by admins', async () => {
  const id = await makeContent();
  assert.deepEqual([await play(id, { who: admin }), await views(id)], [204, 0]);
  const hidden = await makeContent({ visibility: 'private' });
  const article = await makeContent({ kind: 'opinion', source: null, youtube_id: null, summary: 's', body: 'b' });
  for (const wrong of [hidden, article, '00000000-0000-4000-8000-00000000dead', 'nonsense']) {
    for (const who of [new Caller(server), one, admin]) await rejects(who.call('POST', `/api/content/${wrong}/views`), 'not_found', /no longer available/);
  }
  assert.deepEqual([await views(hidden), await views(article)], [0, 0]);
  // Refused plays are not remembered, and a repeat of a video that was made private is refused too.
  await admin.update(hidden, { visibility: 'public' });
  assert.deepEqual([await play(hidden, { who: one }), await views(hidden)], [204, 1]);
  await admin.update(hidden, { visibility: 'private' });
  assert.equal(await play(hidden, { who: one }), 404);
});

test('the number is shown wherever a video is, cannot be set, and nothing else changes', async () => {
  const id = await makeContent({ topic: 'markets', title: 'Zebrafish views' });
  const [before] = await stored('content', 'id', id);
  await play(id);
  const [now] = await stored('content', 'id', id);
  assert.deepEqual(now, { ...before, view_count: 1 });
  const visitor = new Caller(server);
  const find = (items: any[]) => items.find((v) => v.id === id)?.viewCount;
  assert.equal((await visitor.call('GET', `/api/content/${id}`)).viewCount, 1);
  assert.equal(find((await visitor.call('GET', '/api/content')).items), 1);
  assert.equal(find((await visitor.call('GET', '/api/topics/markets/videos')).items), 1);
  assert.equal((await visitor.call('GET', '/api/search?q=zebrafish')).find((r: any) => r.video?.id === id).video.viewCount, 1);
  assert.equal(find((await admin.call('GET', '/api/admin/content')).items), 1);
  assert.equal((await admin.call('GET', `/api/admin/content/${id}`)).viewCount, 1);
  await rejects(admin.update(id, { viewCount: 99 }), 'invalid');
  assert.equal((await admin.update(id, { caption: 'New' })).viewCount, 1);
  await assert.rejects(db.query('update content set view_count = -1 where id = $1', [id]), { code: '23514' });
});

test('repeats expire, and the memory has a limit', async () => {
  const short = await startServer({}, { views: { repeatMs: 400, maxRemembered: 2 } });
  const as = (agent: string, id: string) => play(id, { who: new Caller(short), agent });
  const id = await makeContent();
  await as('A', id);
  await as('A', id);
  assert.equal(await views(id), 1);
  await new Promise((r) => setTimeout(r, 450));
  await as('A', id);
  assert.equal(await views(id), 2);
  // A third viewer pushes out the oldest.
  const full = await makeContent();
  for (const agent of ['A', 'B', 'C', 'C', 'A']) await as(agent, full);
  assert.equal(await views(full), 4);
  await short.close();
});

test('a play that could not be saved may be reported again', async () => {
  const id = await makeContent();
  const log = mock.method(console, 'error', () => {});
  const real = db.query.bind(db);
  const query = mock.method(db, 'query', ((...args: any[]) =>
    (String(args[0]).includes('view_count = view_count') ? Promise.reject(new Error('gone')) : (real as any)(...args))) as any);
  const failed = await play(id);
  query.mock.restore();
  log.mock.restore();
  assert.ok(!JSON.stringify(log.mock.calls.map((c) => c.arguments.map(String))).includes('192.0.2.1'));
  assert.deepEqual([failed, await play(id), await views(id)], [500, 204, 1]);
});

test('reports are limited for each address', async () => {
  const strict = await startServer({ TRUST_PROXY: 'cloudflare' }, { limits: { view: 2 } });
  const id = await makeContent();
  const answers = [];
  for (const from of ['192.0.2.1', '192.0.2.1', '192.0.2.1', '192.0.2.2']) answers.push(await play(id, { who: new Caller(strict), from }));
  assert.deepEqual(answers, [204, 204, 429, 204]);
  await strict.close();
});

test('008 on a database in use: every number starts at zero', async () => {
  const old = await ownDatabase('views_upgrade', false);
  try {
    await old.pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
    for (const name of ['001_auth.sql', '002_app.sql', '003_youtube.sql', '004_editorial.sql', '005_rates.sql', '006_youtube_feed.sql', '007_members.sql']) {
      const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
      await old.pool.query(sql);
      await old.pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
    }
    await old.pool.query(`insert into content (title, synopsis, transcript, source, youtube_id, visibility, like_count) values ('A', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public', 3)`);
    const { rows: [before] } = await old.pool.query('select * from content');
    assert.deepEqual(await migrate(old.url), ['008_views.sql', '009_newsroom.sql', '010_prices.sql', '011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
    assert.deepEqual((await old.pool.query('select * from content')).rows, [{ ...(await old.pool.query('select * from content')).rows[0], ...before, view_count: 0 }]);
  } finally {
    await old.pool.end();
  }
});
