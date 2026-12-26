// Migrations 004, 009 and 011 to 013 on a database that is already in use.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';

import { migrate } from '../src/migrations.ts';
import { addSamples, sampleId } from './samples/add.ts';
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

  assert.deepEqual(await migrate(url), ['004_editorial.sql', '005_rates.sql', '006_youtube_feed.sql', '007_members.sql', '008_views.sql', '009_newsroom.sql', '010_prices.sql', '011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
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
  assert.deepEqual(await migrate(url), ['009_newsroom.sql', '010_prices.sql', '011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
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

test('011 deletes the samples and nothing else', async () => {
  const { url, pool } = await ownDatabase('upgrade_samples', false);
  await pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
  for (const name of ['001_auth', '002_app', '003_youtube', '004_editorial', '005_rates', '006_youtube_feed', '007_members', '008_views', '009_newsroom', '010_prices'].map((n) => `${n}.sql`)) {
    const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    await pool.query(sql);
    await pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
  }
  const VIDEO = 'aaaaaaaa-0000-4000-8000-00000000000', NEWS = 'bbbbbbbb-0000-4000-8000-00000000000', FIGURE = 'cccccccc-0000-4000-8000-000000000001';
  await pool.query(`
    insert into "user" (name, email, "emailVerified") select 'P' || n, 'test-' || n || '@local.test', false from generate_series(1, 2) n;
    insert into content (id, title, synopsis, transcript, source, youtube_id, visibility, is_sample) values
      ('${VIDEO}1', 'Real video', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public', false),
      ('${VIDEO}2', 'Sample video', 's', 't', 'youtube', 'aqz-KE-bpKR', 'public', true);
    insert into writers (name) values ('Real writer');
    insert into terms (term, meaning) values ('Real word', 'm');
    insert into figures (id, name, market_group, source, position) values ('${FIGURE}', 'Real figure', 'shares', 'Me', 99);
    insert into figure_values (figure_id, as_of, value) values ('${FIGURE}', now(), 1);`);
  await addSamples(pool);
  const [five, writer, term, figure] = [sampleId('article-news-markets-2'), sampleId('writer-one'), sampleId('term-share'), sampleId('figure-index')];
  // A real article that uses samples, one that says "sample" without being marked, a real topic figure behind sample ones, and people who liked samples.
  await pool.query(`
    insert into content (id, kind, topic, title, summary, body, visibility, writer_id, video_id, updated_at) values
      ('${NEWS}1', 'news', 'markets', 'Real news', 's', 'b', 'public', '${writer}', '${VIDEO}2', '2026-01-01Z'),
      ('${NEWS}2', 'news', 'markets', 'This is a sample article', 's', 'b', 'private', (select id from writers where name = 'Real writer'), '${VIDEO}1', '2026-01-01Z');
    insert into article_terms select '${NEWS}1', id, 1 + (id <> '${term}')::int from terms where id = '${term}' or term = 'Real word';
    insert into article_figures values ('${NEWS}1', '${figure}', 1), ('${NEWS}1', '${FIGURE}', 2);
    delete from topic_figures where topic = 'policy' and position = 3;
    insert into topic_figures values ('policy', '${FIGURE}', 3);
    insert into likes (content_id, user_id) select k.id, p.id from content k, profiles p where k.visibility = 'public';
    insert into comments (content_id, author_id, author_name, body) select k.id, p.id, p.display_name, 'Hi' from content k, profiles p where k.visibility = 'public';
    update topics set intro = 'Our own words.' where slug = 'finance';
    update topics set intro = intro || ' ' where slug = 'policy';`);
  const settings = (stage: string, top: string) => ({
    stage: { videoId: stage, headline: 'Chosen', summary: 'S', startSeconds: 5, endSeconds: 9 }, nextVideoIds: [`${VIDEO}2`, `${VIDEO}1`],
    five: [{ articleId: five, line: 'gone' }, { articleId: `${NEWS}1`, line: 'stays' }, { articleId: sampleId('article-news-markets-1'), line: 'gone too' }],
    topStoryId: top, blocks: [{ block: 'stage', visible: true }, { block: 'board', visible: false }] });
  await pool.query('update homepage set draft = $1, published = $2', [settings(`${VIDEO}2`, five), settings(`${VIDEO}1`, `${NEWS}1`)]);

  const tables = ['content', 'writers', 'terms', 'figures', 'figure_values', 'likes', 'comments', 'article_terms', 'article_figures', 'topic_figures', 'youtube_seen', 'price_items', 'news_outlets'];
  const counts = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await pool.query(`select count(*)::int as n from ${t}`)).rows[0].n])));
  const real = async () => (await pool.query(`select id, title, visibility, like_count, comment_count, updated_at, published_at from content where not is_sample order by id`)).rows;
  const [before, kept] = [await counts(), await real()];
  assert.deepEqual([before.content, before.writers, before.terms, before.figures, kept.length], [2 + 39 + 2, 5, 21, 9 + 1 + 1, 3]);

  assert.deepEqual(await migrate(url), ['011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
  assert.deepEqual(await migrate(url), []);
  assert.deepEqual(await counts(), { content: 3, writers: 1, terms: 1, figures: 2, figure_values: 1, likes: 4, comments: 4, article_terms: 1, article_figures: 1,
    // The real dollar, which the samples had put on some topics, is no sample.
    topic_figures: (await pool.query(`select count(*)::int as n from topic_figures x join figures f on f.id = x.figure_id`)).rows[0].n,
    youtube_seen: before.youtube_seen, price_items: before.price_items, news_outlets: before.news_outlets });
  assert.deepEqual(await real(), kept, 'nothing real has changed, not even its last change');
  assert.deepEqual((await pool.query(`select title, writer_id is null as w, video_id is null as v from content where kind = 'news' order by id`)).rows,
    [{ title: 'Real news', w: true, v: true }, { title: 'This is a sample article', w: false, v: false }]);
  assert.deepEqual((await pool.query(`select figure_id, position from topic_figures where topic = 'policy' and figure_id = '${FIGURE}'`)).rows, [{ figure_id: FIGURE, position: 3 }]);
  const { rows: [home] } = await pool.query('select draft, published from homepage');
  const clean = { nextVideoIds: [`${VIDEO}1`], five: [{ articleId: `${NEWS}1`, line: 'stays' }] };
  assert.deepEqual(home.published, { ...settings(`${VIDEO}1`, `${NEWS}1`), ...clean });
  assert.deepEqual(home.draft, { ...settings('', ''), ...clean, topStoryId: null, stage: { videoId: null, headline: '', summary: '', startSeconds: 0, endSeconds: null } });
  assert.deepEqual((await pool.query('select slug, intro from topics order by position')).rows.map((t) => [t.slug, t.intro]), [['economics', ''],
    ['policy', 'The rules and decisions that shape how business is done. '], ['finance', 'Our own words.'], ['markets', ''], ['industries', ''], ['technology', '']]);

  const server = await startServer({}, {}, pool);
  const [visitor, admin] = [new Caller(server), await member(server, 'Admin', { admin: true })];
  assert.equal((await visitor.call('GET', '/api/homepage')).stage.video.title, 'Real video');
  assert.equal((await visitor.call('GET', '/api/topics/markets')).topic.intro, '');
  assert.ok((await visitor.call('GET', '/api/topics/policy')).figures.some((f: any) => f.id === FIGURE));
  assert.equal((await visitor.call('GET', '/api/sitemap')).length, 2);
  assert.deepEqual((await visitor.call('GET', `/api/articles/${NEWS}1`)).writer, null);
  await admin.call('PATCH', '/api/admin/topics/finance', { intro: '' });
  assert.equal((await visitor.call('GET', '/api/topics/finance')).topic.intro, '');
  // The website that is live still asks for these.
  assert.deepEqual([await admin.call('GET', '/api/admin/samples'), await admin.call('DELETE', '/api/admin/samples')], [{ count: 0 }, { deleted: 0 }]);
  await server.close();
  await pool.end();
});

test('011 on a new database', async () => {
  const { url, pool } = await ownDatabase('upgrade_none');
  assert.deepEqual(await migrate(url), []);
  const { rows: [home] } = await pool.query('select draft, published from homepage');
  assert.deepEqual([home.draft.five, home.draft.topStoryId, home.draft.stage.videoId, home.draft.blocks.length], [[], null, null, 7]);
  assert.deepEqual(home.draft, home.published);
  assert.deepEqual((await pool.query(`select 1 from topics where intro <> ''`)).rows, []);
  await pool.end();
});

test('012 puts the banks that are read on the homepage', async () => {
  const { url, pool } = await ownDatabase('upgrade_banks', false);
  await pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
  for (const name of ['001_auth', '002_app', '003_youtube', '004_editorial', '005_rates', '006_youtube_feed', '007_members', '008_views', '009_newsroom', '010_prices', '011_no_samples'].map((n) => `${n}.sql`)) {
    const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    await pool.query(sql);
    await pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
  }
  await pool.query(`update price_sources set enabled = kind = 'share' or name = 'Dashen Bank'`);
  // What was read, and what was typed: a known name in other capitals, one without a bank in two spellings, and the other kinds.
  await pool.query(`
    insert into price_values (item_id, source_id, value, selling, day, as_of, status, reason, saved_at)
      select i.id, s.id, x.value, x.value + 1, x.day::date, x.day::timestamptz, x.status, case when x.status = 'held' then 'first' end, '2026-02-01Z'
      from (values ('USD', 10, '2026-01-01', 'live'), ('USD', 11, '2026-01-02', 'live'), ('EUR', 12, '2026-01-02', 'live'), ('GBP', 13, '2026-01-02', 'held'), ('AED', 14, '2026-01-05', 'held')) as x (code, value, day, status)
        join price_items i on i.code = x.code, price_sources s where s.name = 'Dashen Bank';
    insert into price_values (item_id, typed_name, typed_url, value, selling, day, as_of, status, saved_at)
      select i.id, x.name, x.url, x.value, x.selling, x.day::date, x.day::timestamptz, 'live', x.day::timestamptz
      from (values ('USD', ' DASHEN bank', null, 20, 21, '2026-01-02'), ('USD', 'National Bank', 'https://nbe.example/', 22, null, '2026-01-03'), ('EUR', 'national bank ', null, 23, 24, '2026-01-02'),
        ('GBP', 'Dashen Bank', null, 25, 26, '2026-01-02'), ('AED', 'Dashen Bank', null, 27, 28, '2026-01-02'), ('KES', 'Other source', null, 1, 2, '2026-01-04'),
        ('GOLD', 'Dashen Bank', 'https://gold.example/', 30, null, '2026-01-02'), ('TELE', 'The exchange', null, 31, null, '2026-01-02')) as x (code, name, url, value, selling, day)
        join price_items i on i.code = x.code`);
  const others = async () => (await pool.query(`select v.id, v.source_id, v.typed_name, v.typed_url, v.value, v.selling, v.day::text, v.as_of, v.status, v.saved_at from price_values v join price_items i on i.id = v.item_id where i.kind <> 'currency' order by v.value`)).rows;
  const [unchanged, ids] = [await others(), (await pool.query('select id from price_values where typed_name is not null order by id')).rows];
  assert.deepEqual(await migrate(url), ['012_banks_on_home.sql', '013_bank_currencies.sql']);
  assert.deepEqual((await pool.query('select name, on_home, short_name from price_sources order by kind, position')).rows.map(Object.values),
    [['Bank of Abyssinia', false, ''], ['Dashen Bank', true, ''], ['National Bank', true, ''], ['Other source', true, ''], ['Ethiopian Stock Market', false, '']]);
  assert.deepEqual((await pool.query(`select i.code, s.name, v.value, v.day::text as day, v.status, v.by_hand, v.read_at is not null as over, v.typed_url
      from price_values v join price_items i on i.id = v.item_id join price_sources s on s.id = v.source_id order by i.position, v.value`)).rows.map(Object.values), [
    ['USD', 'Dashen Bank', 10, '2026-01-01', 'live', false, false, null], ['USD', 'Dashen Bank', 20, '2026-01-02', 'live', true, true, null], ['USD', 'National Bank', 22, '2026-01-03', 'live', true, false, 'https://nbe.example/'],
    ['EUR', 'Dashen Bank', 12, '2026-01-02', 'live', false, false, null], ['EUR', 'National Bank', 23, '2026-01-02', 'live', true, false, null],
    ['GBP', 'Dashen Bank', 25, '2026-01-02', 'live', true, false, null],
    ['AED', 'Dashen Bank', 14, '2026-01-05', 'held', false, false, null], ['AED', 'Dashen Bank', 27, '2026-01-02', 'live', true, false, null],
    ['KES', 'Other source', 1, '2026-01-04', 'live', true, false, null]]);
  assert.deepEqual((await pool.query('select id from price_values where by_hand order by id')).rows, ids, 'every typed price is still there');
  assert.deepEqual(await others(), unchanged);
  assert.deepEqual((await pool.query('select name, url, enabled, position from price_sources where url is null order by position')).rows.map(Object.values), [['National Bank', null, true, 3], ['Other source', null, true, 4]]);
  await assert.rejects(pool.query(`update price_sources set on_home = true where kind = 'share'`), { code: '23514' });
  await pool.end();
});

test('013 gives every bank the currencies that are on the homepage', async () => {
  const { url, pool } = await ownDatabase('upgrade_currencies', false);
  await pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
  for (const name of ['001_auth', '002_app', '003_youtube', '004_editorial', '005_rates', '006_youtube_feed', '007_members', '008_views', '009_newsroom', '010_prices', '011_no_samples', '012_banks_on_home'].map((n) => `${n}.sql`)) {
    const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    await pool.query(sql);
    await pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
  }
  // Six are ticked, which two admins at the same moment could do: visitors saw the first five of those that are visible and have a price.
  await pool.query(`update price_items set on_home = code in ('EUR', 'GBP', 'AED', 'SAR', 'CHF', 'KES') where kind = 'currency'; update price_items set visible = false where code = 'EUR';
    update price_sources set on_home = name = 'Dashen Bank' where kind = 'currency';
    insert into price_sources (kind, name, on_home, position) values ('currency', 'By hand', true, 3);
    insert into price_values (item_id, source_id, value, day, as_of, status) select i.id, s.id, 5, current_date, now(), 'live' from price_items i, price_sources s where i.kind = 'currency' and s.name = 'Dashen Bank' and i.code <> 'GBP'`);
  const items = async () => (await pool.query('select * from price_items order by id')).rows;
  const before = await items();
  assert.deepEqual(await migrate(url), ['013_bank_currencies.sql']);
  assert.deepEqual(await items(), before, 'a server from before can go on until the new one has started');
  assert.deepEqual((await pool.query(`select s.name, string_agg(i.code, ' ' order by i.position) as codes from price_sources s left join price_home h on h.source_id = s.id left join price_items i on i.id = h.item_id
    group by s.id order by s.kind, s.position`)).rows.map(Object.values),
    [['Bank of Abyssinia', 'GBP AED SAR CHF KES'], ['Dashen Bank', 'GBP AED SAR CHF KES'], ['By hand', 'GBP AED SAR CHF KES'], ['Ethiopian Stock Market', null]]);
  await pool.end();
});
