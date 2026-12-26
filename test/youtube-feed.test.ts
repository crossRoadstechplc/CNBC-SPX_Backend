// New videos of the YouTube channel, against a stand-in for YouTube's public feed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, mock, test } from 'node:test';

import type { Config } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { migrate } from '../src/migrations.ts';
import { createYouTubeFeed, readFeed, type YouTubeFeedOptions } from '../src/youtube-feed.ts';
import { CHANNEL, entryXml, feedXml, startFakeYouTubeFeed } from './fake-youtube-feed.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, youtubeInput, type TestServer } from './helpers.ts';

let fake: Awaited<ReturnType<typeof startFakeYouTubeFeed>>;
let pool: Db;
let server: TestServer;
let admin: Caller, person: Caller, visitor: Caller;
const feed = (youtubeNewVideos: Config['youtubeNewVideos'] = 'private', options: YouTubeFeedOptions = {}) =>
  createYouTubeFeed({ youtubeChannelId: CHANNEL, youtubeNewVideos }, pool, { url: fake.url, timeoutMs: 500, pauseMs: 1, ...options });
/** What the routes of `server` use. */
let current: ReturnType<typeof feed>;
before(async () => {
  fake = await startFakeYouTubeFeed();
  pool = (await ownDatabase('youtube_feed')).pool;
  current = feed();
  // Without Google settings: the feed must not need them.
  server = await startServer({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' }, { youtubeFeed: current }, pool);
  admin = await member(server, 'Admin', { admin: true });
  person = await member(server, 'Person');
  visitor = new Caller(server);
});
beforeEach(async () => {
  fake.handler = null;
  fake.calls = 0;
  await pool.query('delete from content; delete from youtube_seen; update youtube_feed set enabled = true');
});
after(async () => {
  fake.close();
  await cleanUp(server);
  await pool.end();
});

const id = (n: number) => `video-${String(n).padStart(5, '0')}`;
const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}T10:00:00+00:00`;
/** Videos from..to, newest first. */
const videos = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: id(to - i), published: day(to - i) }));
const items = async () => (await pool.query('select * from content order by created_at desc, id desc')).rows;
const ids = async () => (await items()).map((r) => r.youtube_id);
const refuse = (status: number) => { fake.handler = (_q, res) => res.writeHead(status).end('secret detail'); };
const until = async (done: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(await done(), 'waited in vain');
};

test('missing videos are added as private drafts, oldest first, and only once', async () => {
  fake.xml = feedXml([{ ...videos(3, 3)[0]!, title: 'Tom &amp; "Ann" <3 ', description: 'First line\n\nSecond & last' }, ...videos(1, 2)]);
  const one = feed();
  await one.refresh();
  const rows = await items();
  assert.deepEqual(rows.map((r) => r.youtube_id), [id(3), id(2), id(1)]);
  const { title, caption, synopsis, transcript, kind, source, topic, is_sample, visibility, published_at, video_path } = rows[0];
  assert.deepEqual({ title, caption, synopsis, transcript, kind, source, topic, is_sample, visibility, published_at, video_path }, {
    title: 'Tom &amp; "Ann" <3', caption: '', synopsis: 'First line\n\nSecond & last', transcript: '', kind: 'video', source: 'youtube',
    topic: null, is_sample: false, visibility: 'private', published_at: null, video_path: null });
  const status = await one.getStatus();
  assert.deepEqual(status.added, rows.map((r) => ({ id: r.id, title: r.title })), 'newest first, with our own ids');
  assert.ok(status.available && status.enabled && status.problem === null && status.lastCheckedAt && status.lastCheckedAt === status.lastSuccessAt);
  assert.deepEqual((await visitor.call('GET', '/api/content')).items, []);
  assert.equal((await admin.call('GET', '/api/admin/content')).items.length, 3);

  fake.xml = feedXml(videos(2, 4));
  await one.refresh();
  await feed().refresh(); // As after a restart.
  assert.deepEqual(await ids(), [id(4), id(3), id(2), id(1)]);
  assert.equal((await one.getStatus()).added.length, 4);
});

test('new private videos wait for review, public ones do not', async () => {
  fake.xml = feedXml(videos(1, 1));
  await feed().refresh();
  fake.xml = feedXml(videos(1, 2));
  await feed('public').refresh();
  const { rows } = await pool.query('select youtube_id, visibility, awaiting_review, awaiting_since is not null as since from content order by youtube_id');
  assert.deepEqual(rows, [
    { youtube_id: id(1), visibility: 'private', awaiting_review: true, since: true }, { youtube_id: id(2), visibility: 'public', awaiting_review: false, since: false }]);
});

test('nothing new means no database use', async () => {
  fake.xml = feedXml(videos(1, 15));
  const one = feed();
  await one.refresh();
  assert.equal((await one.getStatus()).added.length, 10, 'at most 10 in the status');
  const [query, connect] = [mock.method(pool, 'query'), mock.method(pool, 'connect')];
  for (let i = 0; i < 3; i++) await one.refresh();
  assert.deepEqual([query.mock.callCount(), connect.mock.callCount()], [0, 0]);
  query.mock.restore();
  connect.mock.restore();
  assert.equal((await items()).length, 15);
});

test('refusals are tried again; only when all tries fail is there a problem, logged once', async () => {
  fake.xml = feedXml(videos(1, 1));
  const answers = [503, 404, 503];
  fake.handler = (_q, res) => { const code = answers.shift(); if (code) res.writeHead(code).end(); else res.end(fake.xml); };
  const one = feed();
  await one.refresh();
  assert.deepEqual([fake.calls, await ids(), (await one.getStatus()).problem], [4, [id(1)], null]);
  const good = (await one.getStatus()).lastSuccessAt;

  const log = mock.method(console, 'error', () => {});
  refuse(503);
  fake.calls = 0;
  for (let i = 0; i < 21; i++) await one.refresh();
  log.mock.restore();
  const status = await one.getStatus();
  assert.equal(fake.calls, 21 * 8);
  assert.match(status.problem!, /answered with an error \(503\)\. Tried 8 times/);
  assert.doesNotMatch(status.problem!, /secret|127\.0/);
  assert.equal(status.lastSuccessAt, good);
  assert.equal(log.mock.callCount(), 1);

  const cases: [string, () => void, RegExp][] = [
    ['redirect', () => { fake.handler = (_q, res) => res.writeHead(302, { Location: 'http://127.0.0.1:9/' }).end(); }, /could not be reached/],
    ['silence', () => { fake.handler = () => {}; }, /could not be reached/],
    ['endless', () => { fake.xml = ' '.repeat(1_100_000); }, /far more/],
    ['not a feed', () => { fake.xml = '<html>sorry</html>'; }, /no videos of the channel/],
    ['only others', () => { fake.xml = feedXml([{ id: id(9), channel: `UC${'x'.repeat(22)}` }]); }, /no videos of the channel/],
  ];
  for (const [name, prepare, message] of cases) {
    fake.handler = null;
    prepare();
    const two = feed('private', { timeoutMs: 50 });
    await two.refresh();
    assert.match((await two.getStatus()).problem!, message, name);
  }
  // The whole check has an end, because an admin may be waiting for it.
  fake.handler = () => {};
  const started = Date.now();
  await feed('private', { timeoutMs: 10_000, totalMs: 300 }).refresh();
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(await ids(), [id(1)]);
});

test('odd entries are left out and the good ones stay', async () => {
  const good = entryXml({ id: id(1) });
  const xml = feedXml([
    { id: id(2), channel: 'UCaaaaaaaaaaaaaaaaaaaaaa' }, { id: 'too-short' }, { id: `${id(3)}x` }, { id: id(4), title: ' \n ' }, { id: id(5), title: 'x'.repeat(201) },
    good.replace(/<title>.*<\/title>/, '').replaceAll(id(1), id(6)), good.replace('</title>', '').replaceAll(id(1), id(7)),
    entryXml({ id: id(8) }).replace(/<yt:channelId>.*\n/, ''), ' <entry></entry>\n', ' <entry/>\n',
    { id: id(10), title: 'x'.repeat(200), description: '' },
    entryXml({ id: id(11) }).replace(/<title>[^<]*/, '<title> It&#39;s &#x1F600; &amp;lt; &apos;a&apos; &nope; &#0;&#xD800;&#9999999; ').replace(/<media:description>[^<]*/, '<media:description>a&#0;b\r\nc'),
    { id: id(10), title: 'Twice' }, good, ' <entry><yt:videoId>cut off',
  ]);
  assert.deepEqual(readFeed(xml, CHANNEL).map((v) => [v.id, v.title, v.description]).sort(), [
    [id(1), `Video ${id(1)}`, `About ${id(1)}`],
    [id(10), 'x'.repeat(200), ''],
    [id(11), "It's \u{1F600} &lt; 'a' &nope;  \uFFFD\uFFFD", 'ab\nc'],
  ].sort());
  for (const nothing of ['', '<entry>', '<entry></entry>', '\0', '<entry>'.repeat(50_000)]) assert.deepEqual(readFeed(nothing, CHANNEL), []);
  fake.xml = xml;
  const one = feed();
  await one.refresh();
  assert.deepEqual([(await items()).length, (await one.getStatus()).problem], [3, null]);
});

test('a deleted video does not come back, and one added by hand is not added again', async () => {
  fake.xml = feedXml(videos(1, 2));
  const one = feed();
  await one.refresh();
  const { id: gone } = (await items()).find((r) => r.youtube_id === id(1));
  await admin.call('DELETE', `/api/admin/content/${gone}`);
  // By hand between two checks: one stays, one is deleted again, and one gets its id by a correction.
  await admin.create(youtubeInput({ youtubeId: id(3) }));
  const brief = await admin.create(youtubeInput({ youtubeId: id(4) }));
  await admin.call('DELETE', `/api/admin/content/${brief.id}`);
  const wrong = await admin.create(youtubeInput({ youtubeId: 'aqz-KE-bpKQ' }));
  await admin.update(wrong.id, { youtubeId: id(5) });
  fake.xml = feedXml(videos(1, 6));
  await one.refresh();
  await feed().refresh();
  assert.deepEqual((await ids()).sort(), [id(2), id(3), id(5), id(6)]);
});

test('two servers at once add each video once', async () => {
  fake.xml = feedXml(videos(1, 15));
  const [one, two] = [feed(), feed()];
  await Promise.all([one.refresh(), two.refresh(), one.refresh()]);
  assert.equal(fake.calls, 2, 'calls at the same time share one check');
  assert.deepEqual((await ids()).sort(), videos(1, 15).map((v) => v.id).sort());
  assert.deepEqual([(await one.getStatus()).problem, (await two.getStatus()).problem], [null, null]);
});

test('public: visitors see new videos at once, newest first', async () => {
  fake.xml = feedXml([{ ...videos(2, 2)[0]!, description: '' }, ...videos(1, 1)]);
  const one = feed('public');
  await one.refresh();
  const { items: list } = await visitor.call('GET', '/api/content');
  assert.deepEqual(list.map((v: any) => [v.youtubeId, v.synopsis, v.transcript, v.publishedAt === v.createdAt]),
    [[id(2), `Video ${id(2)}`, 'Transcript to be added.', true], [id(1), `About ${id(1)}`, 'Transcript to be added.', true]]);
  assert.equal((await one.getStatus()).visibility, 'public');
});

test('off in the settings: YouTube is never called', async () => {
  fake.xml = feedXml(videos(1, 1));
  const off = await startServer({}, {}, pool); // As every local run without the setting.
  const boss = await member(off, 'Boss', { admin: true });
  const status = await boss.call('GET', '/api/admin/youtube/feed');
  assert.deepEqual(status, { available: false, enabled: true, lastCheckedAt: null, lastSuccessAt: null, problem: null, visibility: 'private', added: [] });
  assert.equal((await boss.send('POST', '/api/admin/youtube/feed/check')).status, 409);
  await boss.call('PUT', '/api/admin/youtube/feed', { enabled: true });
  await off.close();
  const one = feed('off');
  one.start();
  await one.refresh();
  one.stop();
  assert.deepEqual([fake.calls, await ids()], [0, []]);
});

test('admins read, check and switch; nobody else can', async () => {
  const route = '/api/admin/youtube/feed';
  fake.xml = feedXml(videos(1, 1));
  assert.equal((await admin.call('GET', route)).enabled, true, 'on by default');
  for (const [caller, status] of [[visitor, 401], [person, 403]] as const) {
    for (const [method, path, body] of [['GET', route], ['PUT', route, { enabled: false }], ['POST', `${route}/check`]] as const) {
      assert.equal((await caller.send(method, path, body)).status, status);
    }
  }
  assert.equal(fake.calls, 0);
  const checked = await admin.call('POST', `${route}/check`);
  assert.deepEqual([checked.problem, checked.added[0].title], [null, `Video ${id(1)}`]);
  for (const body of [{}, { enabled: 'false' }, { enabled: false, more: 1 }, [], undefined]) await rejects(admin.call('PUT', route, body), 'invalid');
  assert.equal((await admin.call('GET', route)).enabled, true);

  // Off: nothing reaches YouTube, and a check by hand is refused.
  assert.equal((await admin.call('PUT', route, { enabled: false })).enabled, false);
  fake.xml = feedXml(videos(1, 3));
  fake.calls = 0;
  await current.refresh();
  const refused = await admin.send('POST', `${route}/check`);
  assert.deepEqual([refused.status, refused.data.code], [409, 'invalid']);
  assert.match(refused.data.message, /switched off/);
  assert.deepEqual([fake.calls, await ids()], [0, [id(1)]]);

  // On: answered at once, and what was missed follows.
  let open = () => {};
  fake.handler = (_q, res) => { open = () => res.end(fake.xml); };
  assert.equal((await admin.call('PUT', route, { enabled: true })).enabled, true);
  await until(() => fake.calls === 1);
  assert.deepEqual(await ids(), [id(1)]);
  open();
  await until(async () => (await ids()).length === 3);

  const strict = await startServer({}, { limits: { youtubeCheck: 1 } }, pool);
  const boss = await member(strict, 'Boss', { admin: true });
  assert.deepEqual([(await boss.send('POST', `${route}/check`)).status, (await boss.send('POST', `${route}/check`)).status], [409, 429]);
  await strict.close();
});

test('switched off during a check: nothing is added afterwards, and on again starts a new one', async () => {
  for (const by of ['this server', 'another server'] as const) {
    await pool.query('delete from content; delete from youtube_seen; update youtube_feed set enabled = true');
    fake.xml = feedXml(videos(1, 3));
    const one = feed();
    let open = () => {};
    fake.calls = 0;
    fake.handler = (_q, res) => { open = () => res.end(fake.xml); };
    const running = one.refresh();
    await until(() => fake.calls === 1);
    await (by === 'this server' ? one : feed()).setEnabled(false);
    open();
    await running;
    assert.deepEqual([await ids(), (await one.getStatus()).enabled], [[], false], by);
    fake.handler = null;
    fake.calls = 0;
    await one.refresh();
    assert.equal(fake.calls, 0, 'noticed');
    await one.setEnabled(true);
    await until(async () => (await ids()).length === 3);
  }

  // Off and on again while one check waits for its next try: at least one full check follows.
  fake.xml = feedXml(videos(1, 4));
  refuse(503);
  const one = feed('private', { pauseMs: 30 });
  fake.calls = 0;
  const running = one.refresh();
  await until(() => fake.calls >= 1);
  await one.setEnabled(false);
  await running;
  assert.ok(fake.calls < 8, 'stops trying');
  fake.handler = null;
  await Promise.all([one.setEnabled(false), one.setEnabled(false)]);
  await one.setEnabled(true);
  await until(async () => (await ids()).length === 4);
});

test('the switch waits for a video that is being saved, and stops the next one', async () => {
  fake.xml = feedXml(videos(1, 2));
  const one = feed();
  const blocker = await pool.connect();
  // Holds up the first video inside its transaction, after it has read the switch.
  await blocker.query('begin');
  await blocker.query('insert into youtube_seen (youtube_id) values ($1)', [id(1)]);
  const running = one.refresh();
  await until(async () => (await pool.query("select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like 'insert into youtube_seen%' and datname = current_database()")).rowCount === 1);
  let answered = false;
  const switching = one.setEnabled(false).then(() => { answered = true; });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(answered, false);
  await blocker.query('rollback');
  blocker.release();
  await switching;
  const atAnswer = await ids();
  await running;
  assert.deepEqual([atAnswer.includes(id(1)), await ids()], [true, atAnswer], 'nothing after the answer');
});

test('the switch survives a restart and counts for every server', async () => {
  fake.xml = feedXml(videos(1, 1));
  const [one, two] = [feed(), feed()];
  await two.refresh();
  await one.setEnabled(false);
  fake.xml = feedXml(videos(1, 2));
  await two.refresh(); // Has not heard of the change, and finds something new.
  assert.deepEqual(await ids(), [id(1)]);
  const restarted = feed();
  fake.calls = 0;
  restarted.start();
  await restarted.refresh();
  await two.refresh();
  restarted.stop();
  assert.equal(fake.calls, 0);
  assert.equal((await restarted.getStatus()).enabled, false);
  await one.setEnabled(true);
  await until(async () => (await ids()).length === 2);
  assert.equal((await two.getStatus()).enabled, true);
});

test('one timer: soon again after a failure, later after success, none while off or stopped', async () => {
  fake.xml = feedXml(videos(1, 1));
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** One check is one call here: there is no time for a second try. */
  const timed = (everyMs: number, afterFailureMs: number) => feed('private', { totalMs: 900, everyMs, afterFailureMs });
  const quiet = async (why: string) => {
    fake.calls = 0;
    await wait(250);
    assert.equal(fake.calls, 0, why);
  };

  // Failures come again quickly, and the first good check ends that.
  refuse(503);
  const one = timed(60_000, 40);
  one.start();
  await until(() => fake.calls >= 3);
  fake.handler = null;
  await until(async () => (await ids()).length === 1);
  await until(async () => (await one.getStatus()).problem === null);
  await quiet('waits long after success');

  // By hand and failed: also soon again. Then off, also when another server did it, cancels the timer.
  refuse(503);
  await one.checkNow();
  fake.calls = 0;
  await until(() => fake.calls >= 1);
  await one.setEnabled(false);
  await one.refresh();
  await quiet('off');
  await one.setEnabled(true);
  await until(() => fake.calls >= 2);
  await feed('off').setEnabled(false);
  assert.equal((await one.getStatus()).enabled, false);
  await one.refresh();
  await quiet('off elsewhere');
  await feed('off').setEnabled(true);
  assert.equal((await one.getStatus()).enabled, true);
  fake.calls = 0;
  await until(() => fake.calls >= 1);
  one.stop();
  await one.refresh();
  await quiet('stopped');

  // After success the long time counts, and a check by hand starts it again instead of adding a second timer.
  fake.handler = null;
  const two = timed(300, 60_000);
  fake.calls = 0;
  two.start();
  await two.refresh();
  await wait(200);
  await two.checkNow();
  assert.equal(fake.calls, 2);
  await wait(200);
  assert.equal(fake.calls, 2, 'the first timer is gone');
  await until(() => fake.calls === 3);
  // A slow check outlasts nothing: no other one starts beside it.
  await two.refresh();
  fake.calls = 0;
  let open = () => {};
  fake.handler = (_q, res) => { open = () => res.end(fake.xml); };
  const [hand] = [two.checkNow(), two.refresh()];
  await until(() => fake.calls === 1);
  await wait(350);
  assert.equal(fake.calls, 1);
  two.stop();
  open();
  await hand;
  await quiet('stopped during a check');
});

test('a database that is away is reported, and tried again at the next check', async () => {
  fake.xml = feedXml(videos(1, 2));
  const one = feed();
  const log = mock.method(console, 'error', () => {});
  const query = mock.method(pool, 'query', async () => { throw new Error('postgresql://secret'); });
  await one.refresh();
  query.mock.restore();
  assert.doesNotMatch((await one.getStatus()).problem!, /secret/);
  // Fails while saving, after everything before it went well.
  await pool.query('alter table youtube_feed rename to away');
  await one.refresh();
  await pool.query('alter table away rename to youtube_feed');
  log.mock.restore();
  assert.equal((await one.getStatus()).problem, 'The new videos could not be saved.');
  await one.refresh();
  assert.deepEqual([(await one.getStatus()).problem, (await items()).length], [null, 2]);
});

test('006 on a database in use: existing videos count as seen, and the switch is on', async () => {
  const own = await ownDatabase('youtube_feed_upgrade', false);
  try {
    await own.pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
    for (const name of ['001_auth.sql', '002_app.sql', '003_youtube.sql', '004_editorial.sql', '005_rates.sql']) {
      const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
      await own.pool.query(sql);
      await own.pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
    }
    await own.pool.query(`
      insert into content (title, source, youtube_id) values ('A', 'youtube', '${id(1)}'), ('A again', 'youtube', '${id(1)}'), ('B', 'youtube', '${id(2)}');
      insert into content (title, source, video_path) values ('Upload', 'upload', 'a.mp4');
      insert into content (kind, title) values ('news', 'Story')`);
    assert.deepEqual(await migrate(own.url), ['006_youtube_feed.sql', '007_members.sql', '008_views.sql', '009_newsroom.sql', '010_prices.sql', '011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
    assert.deepEqual((await own.pool.query('select youtube_id from youtube_seen order by 1')).rows.map((r) => r.youtube_id), [id(1), id(2)]);
    fake.xml = feedXml(videos(1, 3));
    const one = createYouTubeFeed({ youtubeChannelId: CHANNEL, youtubeNewVideos: 'private' }, own.pool, { url: fake.url });
    await one.refresh();
    const status = await one.getStatus();
    assert.deepEqual([status.enabled, status.added.map((a) => a.title)], [true, [`Video ${id(3)}`]]);
    assert.equal((await own.pool.query('select 1 from content')).rowCount, 6);
  } finally {
    await own.pool.end();
  }
});
