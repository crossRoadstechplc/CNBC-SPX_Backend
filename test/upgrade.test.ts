// Migration 004 on a database that is already in use.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';

import { migrate } from '../src/migrations.ts';
import { Caller, cleanUp, ownDatabase, startServer } from './helpers.ts';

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

  assert.deepEqual(await migrate(url), ['004_editorial.sql', '005_rates.sql', '006_youtube_feed.sql', '007_members.sql', '008_views.sql']);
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
