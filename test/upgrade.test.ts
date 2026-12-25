// Migrations 004 and 009 on a database that is already in use.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';

import { migrate } from '../src/migrations.ts';
import { Caller, cleanUp, member, ownDatabase, startServer } from './helpers.ts';

after(() => cleanUp());

test('004 keeps every existing video, like and comment', async () => {
  const { url, pool } = await ownDatabase('upgrade', false);
  await pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
  for (const name of ['001_auth.sql', '002_app.sql', '003_youtube.sql']) {
    const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    await pool.query(sql);
    await pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
  }
  await pool.query(`
    insert into "user" (name, email, "emailVerified") select 'P' || n, 'test-' || n || '@local.test', false from generate_series(1, 3) n;
    insert into content (title, synopsis, transcript, source, youtube_id, visibility, published_at)
      select 'Video ' || n, 's', 't', 'youtube', 'aqz-KE-bpKQ', case when n % 10 = 0 then 'private' else 'public' end, now() - n * interval '1 day' from generate_series(1, 29) n;
    insert into content (title, source, video_path) values ('Draft upload', 'upload', 'a.mp4');
    insert into likes (content_id, user_id) select k.id, p.id from content k, profiles p;
    insert into comments (content_id, author_id, author_name, body) select k.id, p.id, p.display_name, 'Hi' from content k, profiles p;`);
  const read = async (table: string) => (await pool.query(`select * from ${table} order by 1, 2`)).rows;
  const before = { content: await read('content'), likes: await read('likes'), comments: await read('comments') };

  assert.deepEqual(await migrate(url), ['004_editorial.sql', '005_rates.sql', '006_youtube_feed.sql', '007_members.sql', '008_views.sql', '009_newsroom.sql', '010_prices.sql']);
  assert.deepEqual(await migrate(url), []);
  const now = await read('content');
  assert.equal(now.length, 30);
  for (const [i, old] of before.content.entries()) {
    for (const column of Object.keys(old)) assert.deepEqual(now[i][column], old[column], column);
    assert.deepEqual([now[i].kind, now[i].topic, now[i].is_sample], ['video', null, false]);
  }
  assert.deepEqual([await read('likes'), await read('comments')], [before.likes, before.comments]);

  // The version of the API that is still running for a moment adds a video the old way.
  await pool.query(`insert into content (title, source, youtube_id) values ('Old way', 'youtube', 'aqz-KE-bpKQ')`);
  await assert.rejects(pool.query(`insert into content (title, youtube_id) values ('No source', 'aqz-KE-bpKQ')`), { code: '23514' });

  const server = await startServer({}, {}, pool);
  const visitor = new Caller(server);
  const page = await visitor.call('GET', '/api/homepage');
  assert.deepEqual([page.stage.video.title, page.stage.video.likeCount, page.topics.length], ['Video 1', 3, 6]);
  assert.equal((await visitor.call('GET', '/api/content')).items.length, 20);
  assert.deepEqual((await visitor.call('GET', '/api/articles')).items, []);
  await server.close();
  await pool.end();
});

test('009 keeps everything, guesses honest dates, and puts only unfinished YouTube videos on the review list', async () => {
  const { url, pool } = await ownDatabase('upgrade_newsroom', false);
  await pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
  for (const name of ['001_auth.sql', '002_app.sql', '003_youtube.sql', '004_editorial.sql', '005_rates.sql', '006_youtube_feed.sql', '007_members.sql', '008_views.sql']) {
    const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    await pool.query(sql);
    await pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
  }
  await pool.query(`
    insert into "user" (name, email, "emailVerified") values ('P', 'test-p@local.test', false);
    insert into content (title, synopsis, transcript, source, youtube_id, visibility, created_at, published_at) values
      ('Public', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public', '2026-01-01Z', '2026-02-01Z'),
      ('From the feed', 's', '', 'youtube', 'aqz-KE-bpKQ', 'private', '2026-03-01Z', null),
      ('Only spaces', 's', E' \n', 'youtube', 'aqz-KE-bpKQ', 'private', '2026-03-02Z', null),
      ('Taken back', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'private', '2026-03-03Z', '2026-03-04Z');
    insert into content (title, source, video_path) values ('Upload', 'upload', 'a.mp4');
    insert into content (kind, topic, title, summary, body, visibility) values ('news', 'markets', 'Old news', 's', 'b', 'public');
    insert into content (kind, topic, title) values ('news', 'markets', 'Private news');
    insert into likes (content_id, user_id) select k.id, p.id from content k, profiles p;
    insert into comments (content_id, author_id, author_name, body) select k.id, p.id, p.display_name, 'Hi' from content k, profiles p;`);
  const read = async (table: string) => (await pool.query(`select * from ${table} order by 1, 2`)).rows;
  const before = { content: await read('content'), likes: await read('likes'), comments: await read('comments'), homepage: await read('homepage') };
  assert.deepEqual(await migrate(url), ['009_newsroom.sql', '010_prices.sql']);
  assert.deepEqual(await migrate(url), []);

  const now = await read('content');
  assert.equal(now.length, 7);
  for (const [i, old] of before.content.entries()) {
    for (const column of Object.keys(old)) assert.deepEqual(now[i][column], old[column], column);
    assert.deepEqual([now[i].updated_at, now[i].sources, now[i].seo_title, now[i].seo_description, now[i].reviewed_by, now[i].reviewed_at],
      [old.published_at > old.created_at ? old.published_at : old.created_at, [], '', '', null, null], old.title);
  }
  assert.deepEqual([await read('likes'), await read('comments'), await read('homepage')], [before.likes, before.comments, before.homepage]);
  const waiting = now.filter((r) => r.awaiting_review);
  assert.deepEqual(waiting.map((r) => r.title).sort(), ['From the feed', 'Only spaces']);
  assert.ok(waiting.every((r) => +r.awaiting_since === +r.created_at));
  const { rows: [room] } = await pool.query('select enabled, daily_limit, last_run_at from newsroom');
  assert.deepEqual(room, { enabled: false, daily_limit: 5, last_run_at: null });
  assert.deepEqual((await pool.query('select name, url, enabled from news_outlets order by name')).rows, [
    { name: 'Addis Fortune', url: 'https://addisfortune.news/', enabled: false },
    { name: 'Addis Standard', url: 'https://addisstandard.com/', enabled: false },
    { name: 'Birr Metrics', url: 'https://birrmetrics.com/', enabled: true },
    { name: 'Capital Ethiopia', url: 'https://capitalethiopia.com/', enabled: true },
    { name: 'Ethiopian Business Review', url: 'https://ethiopianbusinessreview.net/', enabled: true },
    { name: 'Ethiopian News Agency', url: 'https://www.ena.et/web/eng', enabled: true },
    { name: 'Fana', url: 'https://www.fanabc.com/english', enabled: true },
    { name: 'New Business Ethiopia', url: 'https://newbusinessethiopia.com/', enabled: false },
    { name: 'Shega', url: 'https://shega.co/rss', enabled: true },
    { name: 'The Reporter', url: 'https://www.thereporterethiopia.com/', enabled: false },
  ]);

  assert.deepEqual((await pool.query('select automatic, last_run_at, run_id from prices')).rows, [{ automatic: true, last_run_at: null, run_id: null }]);
  assert.deepEqual((await pool.query('select 1 from price_values')).rows, [], 'no price is invented');

  // The API that is still running for a moment knows nothing of the new columns, and also publishes what waits.
  await pool.query(`insert into content (title, source, youtube_id) values ('Old way', 'youtube', 'aqz-KE-bpKQ')`);
  await pool.query(`update content set transcript = 't', visibility = 'public', published_at = now() where title = 'From the feed'`);
  assert.deepEqual((await pool.query(`select awaiting_review, awaiting_since from content where title = 'From the feed'`)).rows, [{ awaiting_review: false, awaiting_since: null }]);

  const server = await startServer({}, {}, pool);
  const [visitor, admin] = [new Caller(server), await member(server, 'Admin', { admin: true })];
  const old = now.find((r) => r.title === 'Old news');
  assert.deepEqual((await visitor.call('GET', `/api/articles/${old.id}`)).sources, []);
  assert.equal((await admin.call('PATCH', `/api/admin/articles/${old.id}`, { title: 'Still editable', sources: [] })).visibility, 'public');
  assert.deepEqual((await admin.call('GET', '/api/admin/review')).items.map((i: any) => i.video.title), ['Only spaces']);
  await server.close();
  await pool.end();
});
