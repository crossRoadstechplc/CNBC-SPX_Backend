// Articles, topics, writers, words, figures and search, over real HTTP and in a database of their own.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import { EDITORIAL_ADMIN_ROUTES } from './editorial-routes.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, youtubeInput, type TestServer } from './helpers.ts';

let server: TestServer;
let admin: Caller, reader: Caller, visitor: Caller;
const missing = '99999999-9999-4999-8999-999999999999';
before(async () => {
  server = await startServer({}, {}, (await ownDatabase('editorial')).pool);
  [admin, reader] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'Reader')]);
  visitor = new Caller(server);
});
after(async () => {
  await cleanUp(server);
  await server.db.end();
});

const article = (over: object = {}) => ({
  kind: 'news', topic: 'markets', title: 'An article', summary: 'In short.', keyPoints: ['One', 'Two'], body: 'Some text.', imageUrl: null,
  imageAlt: '', imageCredit: '', sources: [{ name: 'Test source', url: null }], level: null, writerId: null, videoId: null, termIds: [], figureIds: [], isSample: false, visibility: 'public', ...over });
const figure = (over: object = {}) => ({
  name: 'A figure', group: 'currency', unit: 'ETB', decimals: 2, source: 'Test', position: 1, onBoard: true, visible: true, isSample: false, ...over });
const writer = (over: object = {}) => ({ name: 'W', role: 'R', bio: 'B', photoUrl: null, isSample: false, ...over });
const post = (path: string, input: object) => admin.call('POST', `/api/admin/${path}`, input);
const edit = (id: string, input: object) => admin.call('PATCH', `/api/admin/articles/${id}`, input);
const get = (path: string, who = visitor) => who.call('GET', `/api/${path}`);
const everyone = () => [visitor, reader, admin];
const ids = (items: { id: string }[]) => items.map((i) => i.id);

test('an article goes from draft to public and back, with everything that belongs to it', async () => {
  const w = await post('writers', writer({ photoUrl: 'https://example.com/w.jpg' }));
  const terms = [await post('terms', { term: 'Zeta', meaning: 'Last', isSample: false }), await post('terms', { term: 'Alpha', meaning: 'First', isSample: false })];
  const figures = [await post('figures', figure({ position: 9 })), await post('figures', figure({ name: 'Second', position: 1 }))];
  const video = await admin.create(youtubeInput({ transcript: 'Full transcript' }));
  const draft = await post('articles', article({
    title: '  Draft ', visibility: 'private', summary: '', body: '', topic: null, keyPoints: [' a ', '', 'b'], imageUrl: '', videoId: video.id,
    writerId: w.id, termIds: ids(terms), figureIds: ids(figures) }));
  assert.deepEqual(Object.keys(draft).sort(), ['body', 'commentCount', 'createdAt', 'figures', 'id', 'imageAlt', 'imageCredit', 'imageUrl', 'isSample',
    'keyPoints', 'kind', 'level', 'likeCount', 'publishedAt', 'readingMinutes', 'seoDescription', 'seoTitle', 'shareCount', 'sources', 'summary', 'terms', 'title', 'topic', 'updatedAt',
    'video', 'visibility', 'writer', 'youtubeId']);
  assert.deepEqual([draft.title, draft.keyPoints, draft.imageUrl, draft.publishedAt, draft.writer], ['Draft', ['a', 'b'], null, null, w]);
  assert.deepEqual([ids(draft.terms), ids(draft.figures)], [ids(terms), ids(figures)], 'in the chosen order');
  for (const caller of everyone()) await rejects(get(`articles/${draft.id}`, caller), 'not_found');

  await rejects(edit(draft.id, { visibility: 'public' }), 'invalid', /^Before this can be public, please add a summary, the text and a topic\.$/);
  const live = await edit(draft.id, { visibility: 'public', summary: 'S', body: 'word '.repeat(401), topic: 'finance' });
  assert.deepEqual([live.readingMinutes, live.youtubeId, live.video.transcript], [3, 'aqz-KE-bpKQ', 'Full transcript']);
  const { body: _b, keyPoints: _k, imageCredit: _i, video: _v, terms: _t, figures: _f, sources: _s, seoTitle: _st, seoDescription: _sd, updatedAt: _u, ...summary } = live;
  assert.deepEqual((await get('articles?topic=finance')).items, [summary]);
  assert.deepEqual(await get(`articles/${live.id}`), live);
  assert.equal((await edit(live.id, { termIds: [] })).terms.length, 0);
  assert.equal((await edit(live.id, {})).figures.length, 2);
  await rejects(edit(live.id, { summary: ' ' }), 'invalid', /a summary/);

  // Deleting what an article uses leaves the article.
  await admin.call('DELETE', `/api/admin/writers/${w.id}`);
  await admin.call('DELETE', `/api/admin/content/${video.id}`);
  await admin.call('DELETE', `/api/admin/figures/${figures[0].id}`);
  const left = await get(`articles/${live.id}`);
  assert.deepEqual([left.writer, left.video, left.youtubeId, ids(left.figures)], [null, null, null, [figures[1].id]]);
  await admin.call('DELETE', `/api/admin/articles/${live.id}`);
  await rejects(admin.call('GET', `/api/admin/articles/${live.id}`), 'not_found');
  await rejects(admin.call('DELETE', `/api/admin/articles/${live.id}`), 'not_found');
  await rejects(edit(live.id, { title: 'x' }), 'not_found');
});

test('article rules, with messages that say what to do', async () => {
  const cases: [object, RegExp][] = [
    [{ title: ' ' }, /title is missing/], [{ title: 'x'.repeat(201) }, /title can have at most 200/], [{ summary: 'x'.repeat(501) }, /summary .* 500/],
    [{ keyPoints: ['1', '2', '3', '4'] }, /at most 3 points/], [{ body: 'x'.repeat(60_001) }, /at most 60,000/],
    [{ body: 'Hi <script>alert(1)</script>' }, /HTML/], [{ body: 'Hi <b>you</b>' }, /HTML/], [{ body: '[x](javascript:alert(1))' }, /https/], [{ body: '[x](http://a.example)' }, /https/],
    [{ imageUrl: 'http://a.example/x.jpg' }, /https/], [{ imageUrl: 'https://u:p@a.example/x.jpg' }, /https/], [{ imageUrl: 'javascript:1' }, /https/], [{ imageUrl: 'https://a.example/"x' }, /https/],
    [{ topic: null }, /a topic/], [{ kind: 'explainer' }, /a level/], [{ summary: '' }, /a summary/], [{ body: '' }, /the text/],
    [{ writerId: missing }, /writer no longer exists/], [{ videoId: missing }, /video no longer exists/], [{ termIds: [missing] }, /words to know no longer/],
    [{ figureIds: [missing] }, /figures no longer/], [{ writerId: 'nope' }, /from the list/], [{ termIds: ['nope'] }, /from the list/],
    [{ kind: 'video' }, /check the values/], [{ topic: 'sport' }, /check the values/], [{ likeCount: 9 }, /check the values/], [{ title: 5 }, /title is missing/], [{ title: 'a\u0000' }, /./],
  ];
  for (const [change, message] of cases) await rejects(post('articles', article(change)), 'invalid', message);
  assert.equal((await admin.call('GET', '/api/admin/articles')).items.length, 0, 'nothing was saved');
  const fine = await post('articles', article({ kind: 'opinion', topic: null, body: 'If a < b and b > c, see [this](https://a.example/x).' }));
  assert.equal(fine.topic, null);

  // Another article is not a video, and an article is not reachable as a video.
  await rejects(edit(fine.id, { videoId: fine.id }), 'invalid', /video no longer/);
  // A level is dropped with the kind that has it.
  const lesson = await post('articles', article({ kind: 'explainer', level: 'basics' }));
  assert.equal((await edit(lesson.id, { kind: 'news' })).level, null);
  await rejects(edit(lesson.id, { kind: 'explainer' }), 'invalid', /a level/);
  // The database agrees without the API in front.
  for (const change of ["body = ''", 'topic = null', "level = 'first'", "source = 'youtube', youtube_id = 'aqz-KE-bpKQ'", "kind = 'video'", "key_points = '{a,b,c,d}'", "image_url = 'http://x'"]) {
    await assert.rejects(server.db.query(`update content set ${change} where id = $1`, [lesson.id]), { code: '23514' }, change);
  }
  for (const id of [fine.id, lesson.id]) await admin.call('DELETE', `/api/admin/articles/${id}`);
});

test('videos and articles never show up as each other, but share likes, comments and moderation', async () => {
  const [video, story, hidden] = [await admin.create(youtubeInput({ topic: 'policy' })), await post('articles', article({ topic: 'policy', title: 'Reported article' })),
    await post('articles', article({ visibility: 'private' }))];
  for (const [base, mine, other] of [['content', video.id, story.id], ['articles', story.id, video.id]] as const) {
    assert.deepEqual([ids((await get(base)).items).includes(mine), ids((await get(base)).items).includes(other)], [true, false]);
    assert.deepEqual([ids((await get(`admin/${base}`, admin)).items).includes(mine), ids((await get(`admin/${base}`, admin)).items).includes(other)], [true, false]);
    for (const who of everyone()) await rejects(get(`${base}/${other}`, who), 'not_found');
    await rejects(get(`admin/${base}/${other}`, admin), 'not_found');
    await rejects(admin.call('PATCH', `/api/admin/${base}/${other}`, { title: 'x' }), 'not_found');
    await rejects(admin.call('DELETE', `/api/admin/${base}/${other}`), 'not_found');
  }
  await rejects(get(`content/${story.id}/video-url`, admin), 'not_found');
  assert.deepEqual(ids((await get('topics/policy/videos')).items), [video.id]);
  assert.equal((await admin.update(video.id, { topic: null })).topic, null);
  assert.equal((await admin.update(video.id, { topic: 'policy', isSample: false })).topic, 'policy');
  await rejects(admin.update(video.id, { topic: 'sport' }), 'invalid');

  assert.deepEqual(await reader.like(story.id), { liked: true, likeCount: 1 });
  assert.equal(await reader.hasLiked(story.id), true);
  assert.deepEqual(await visitor.share(story.id), { shareCount: 1 });
  const comment = await reader.comment(story.id, 'About the article');
  const onVideo = await reader.comment(video.id, 'About the video');
  assert.deepEqual(ids((await visitor.comments(story.id)).items), [comment.id]);
  const now = await get(`articles/${story.id}`);
  assert.deepEqual([now.likeCount, now.shareCount, now.commentCount], [1, 1, 1]);
  for (const c of [comment, onVideo]) await admin.report(c.id, 'spam');
  assert.deepEqual((await admin.reports()).items.map((r: any) => [r.contentTitle, r.contentType]), [['Test item', 'video'], ['Reported article', 'article']]);
  await admin.hide(comment.id, true);
  assert.equal((await get(`articles/${story.id}`)).commentCount, 0);

  for (const who of everyone()) {
    for (const call of [who.share, who.comments]) await rejects(call(hidden.id), 'not_found', /This item is no longer available/);
  }
  await rejects(reader.like(hidden.id), 'not_found');
  await rejects(reader.comment(hidden.id, 'x'), 'not_found');
  await admin.call('DELETE', `/api/admin/articles/${story.id}`);
  assert.equal((await server.db.query('select 1 from comments where content_id = $1', [story.id])).rowCount, 0);
});

test('nothing private leaks through any public address', async () => {
  const secret = 'Sekrit';
  const video = await admin.create(youtubeInput({ title: `${secret} video`, topic: 'technology', visibility: 'private', youtubeId: 'SEKRIT00000' }));
  const hiddenFigure = await post('figures', figure({ name: `${secret} figure`, visible: false }));
  await post(`figures/${hiddenFigure.id}/values`, { asOf: '2026-01-01T00:00:00Z', value: 77 });
  const shown = await post('articles', article({ topic: 'technology', videoId: video.id, figureIds: [hiddenFigure.id] }));
  const drafts = [];
  for (const kind of ['news', 'opinion', 'explainer']) {
    drafts.push(await post('articles', article({ kind, level: kind === 'explainer' ? 'basics' : null, topic: 'technology', title: `${secret} ${kind}`, visibility: 'private' })));
  }
  await admin.call('PATCH', '/api/admin/topics/technology', { figureIds: [hiddenFigure.id] });
  const settings = (await admin.call('GET', '/api/admin/homepage')).draft;
  await admin.call('PUT', '/api/admin/homepage/draft', {
    ...settings, topStoryId: drafts[0].id, nextVideoIds: [video.id], five: [{ articleId: drafts[1].id, line: `${secret} line` }],
    stage: { ...settings.stage, videoId: video.id, headline: `${secret} headline` } });
  await admin.call('POST', '/api/admin/homepage/publish');

  // Every public address in the source, so a new one cannot be forgotten here.
  const paths = [...readFileSync(new URL('../src/editorial.ts', import.meta.url), 'utf8').matchAll(/router\.get\('([^']+)'/g)].map((m) => m[1]!);
  const urls: Record<string, string[]> = {
    '/homepage': ['homepage'], '/topics': ['topics'], '/topics/:slug': ['topics/technology'], '/topics/:slug/videos': ['topics/technology/videos'],
    '/articles': ['articles', 'articles?kind=news', 'articles?kind=opinion', 'articles?kind=explainer', 'articles?topic=technology'], '/articles/:id': [`articles/${shown.id}`],
    '/learn': ['learn'], '/terms': ['terms'], '/figures': ['figures'], '/figures/:id/history': [], '/sitemap': ['sitemap'], '/search': ['search?q=sekrit', 'search?q=article'],
  };
  assert.deepEqual(paths.sort(), Object.keys(urls).sort());
  const private_ = [secret, 'SEKRIT', video.id, hiddenFigure.id, ...ids(drafts)];
  for (const who of everyone()) {
    for (const url of [...Object.values(urls).flat(), 'content']) {
      const text = JSON.stringify(await get(url, who));
      for (const word of private_) assert.ok(!text.includes(word), `${url} shows ${word}`);
    }
    for (const d of drafts) assert.deepEqual((await who.send('GET', `/api/articles/${d.id}`)).data, (await who.send('GET', `/api/articles/${missing}`)).data);
  }
  const preview = JSON.stringify(await get('admin/homepage/preview', admin));
  for (const word of private_) assert.ok(!preview.includes(word), `the preview shows ${word}`);
  const page = await get(`articles/${shown.id}`);
  assert.deepEqual([page.video, page.youtubeId, page.figures], [null, null, []]);
  // Hidden figures keep their history for admins only.
  for (const who of [visitor, reader]) await rejects(get(`figures/${hiddenFigure.id}/history`, who), 'not_found');
  assert.equal((await get(`figures/${hiddenFigure.id}/history`, admin)).length, 1);
  const inCms = await get(`admin/articles/${shown.id}`, admin);
  assert.deepEqual([inCms.video.id, inCms.youtubeId, ids(inCms.figures)], [video.id, null, [hiddenFigure.id]]);

  // Making an item private takes effect at once.
  assert.equal((await get('search?q=An+article')).length > 0, true);
  await edit(shown.id, { visibility: 'private' });
  assert.ok(!JSON.stringify([await get('homepage'), await get('search?q=An+article'), await get('topics/technology')]).includes(shown.id));
});

test('only admins reach the admin addresses, and every one of them is checked', async () => {
  const source = readFileSync(new URL('../src/editorial-admin.ts', import.meta.url), 'utf8');
  const own = [...source.matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)].map((m) => `${m[1]!.toUpperCase()} ${m[2]}`);
  for (const path of ['/writers', '/terms']) own.push(`POST ${path}`, `PUT ${path}/:id`, `DELETE ${path}/:id`);
  const listed = EDITORIAL_ADMIN_ROUTES.map(([method, url]) =>
    `${method} ${url.replace('/api/admin', '').replace(missing, ':id').replace('/topics/markets', '/topics/:slug')}`);
  assert.deepEqual([...new Set(listed)].sort(), own.sort());
  for (const [who, status] of [[visitor, 401], [reader, 403]] as const) {
    for (const [method, url, body] of EDITORIAL_ADMIN_ROUTES) assert.equal((await who.send(method, url, body)).status, status, `${method} ${url}`);
  }
  assert.equal((await get('topics')).find((t: any) => t.slug === 'markets').name, 'Markets');
});

test('topics can be renamed, hidden and given figures', async () => {
  assert.deepEqual((await get('topics')).map((t: any) => t.name), ['Economics', 'Policy', 'Finance', 'Markets', 'Industries', 'Technology']);
  const f = [];
  for (let i = 0; i < 4; i++) f.push(await post('figures', figure({ name: `T${i}` })));
  const patch = (input: object, slug = 'industries') => admin.call('PATCH', `/api/admin/topics/${slug}`, input);
  const topic = await patch({ name: ' Makers ', figureIds: [f[2].id, f[0].id] });
  assert.deepEqual([topic.name, topic.figureIds, topic.visible], ['Makers', [f[2].id, f[0].id], true]);
  assert.deepEqual(ids((await get('topics/industries')).figures), [f[2].id, f[0].id]);
  await rejects(patch({ figureIds: ids(f) }), 'invalid', /at most 3/);
  await rejects(patch({ figureIds: [missing] }), 'invalid', /no longer exists/);
  await rejects(patch({ name: '' }), 'invalid', /name is missing/);
  await rejects(patch({ slug: 'x' }), 'invalid');
  await rejects(patch({ name: 'x' }, 'sport'), 'not_found');
  assert.deepEqual((await patch({})).figureIds, [f[2].id, f[0].id]);
  await patch({ visible: false });
  await rejects(get('topics/industries'), 'not_found');
  assert.deepEqual([(await get('topics')).length, (await get('admin/topics', admin)).length], [5, 6]);
  assert.ok(!(await get('homepage')).topics.some((t: any) => t.topic.slug === 'industries'));
  await patch({ visible: true, figureIds: [] });
  for (const slug of ['sport', 'nope%27', '%00']) assert.equal((await visitor.send('GET', `/api/topics/${slug}`)).status, 404, slug);
});

test('a topic page leads with news, and its next pages follow without gaps', async () => {
  const made: string[] = [];
  for (let i = 0; i < 23; i++) made.unshift((await post('articles', article({ topic: 'economics', title: `N${i}` }))).id);
  const lesson = await post('articles', article({ topic: 'economics', kind: 'explainer', level: 'first' }));
  const page = await get('topics/economics');
  assert.deepEqual([page.articles.items.length, ids(page.explainers), page.videos], [20, [lesson.id], []]);
  const rest = await get(`articles?kind=news&topic=economics&cursor=${encodeURIComponent(page.articles.nextCursor)}`);
  assert.deepEqual(ids([...page.articles.items, ...rest.items]), made);
  assert.equal(rest.nextCursor, null);
  for (const query of ['kind=video', 'topic=sport', 'cursor=x', 'kind=news&kind=opinion']) {
    assert.equal((await visitor.send('GET', `/api/articles?${query}`)).status, 400, query);
  }
});

test('writers and words', async () => {
  const w = await post('writers', writer({ name: ' Name ' }));
  const put = (path: string, id: string, input: object) => admin.call('PUT', `/api/admin/${path}/${id}`, input);
  assert.deepEqual(w, { id: w.id, ...writer({ name: 'Name' }) });
  assert.equal((await put('writers', w.id, writer({ name: 'New' }))).name, 'New');
  assert.deepEqual(ids(await get('admin/writers', admin)), [w.id]);
  await rejects(post('writers', writer({ photoUrl: 'http://a.example/x' })), 'invalid', /photo must be .* https/);
  await rejects(post('writers', writer({ name: ' ' })), 'invalid', /name is missing/);
  await rejects(put('writers', missing, writer()), 'not_found');
  const t = await post('terms', { term: 'Budget', meaning: 'A plan', isSample: false });
  await rejects(post('terms', { term: 'budget ', meaning: 'Again', isSample: false }), 'invalid', /already in the list/);
  await rejects(post('terms', { term: 'New', meaning: ' ', isSample: false }), 'invalid', /meaning is missing/);
  assert.equal((await put('terms', t.id, { term: 'Budget', meaning: 'Better', isSample: false })).meaning, 'Better');
  assert.ok((await get('terms')).some((x: any) => x.id === t.id));
  await admin.call('DELETE', `/api/admin/terms/${t.id}`);
  await rejects(admin.call('DELETE', `/api/admin/terms/${t.id}`), 'not_found');
});

test('figures: newest value, change, one value per time, history', async () => {
  const f = await post('figures', figure({ name: 'Money', position: 0 }));
  assert.deepEqual([f.value, f.changePercent, f.asOf], [null, null, null]);
  const add = (asOf: string, value: unknown) => post(`figures/${f.id}/values`, { asOf, value });
  assert.deepEqual(await add('2026-03-02T12:00:00Z', 110), { ...f, value: 110, asOf: '2026-03-02T12:00:00.000000Z' });
  const older = await add('2026-03-01', 100);
  assert.deepEqual([older.value, older.changePercent], [110, 10], 'an older value is not the newest');
  assert.equal((await add('2026-03-03T03:00:00+03:00', 99)).changePercent, -10);
  assert.deepEqual([(await add('2026-03-03T00:00:00Z', 121)).changePercent, (await get(`figures/${f.id}/history`)).length], [10, 3], 'the same time replaces the value');
  assert.deepEqual((await get(`figures/${f.id}/history`)).map((v: any) => v.value), [100, 110, 121]);
  assert.equal((await add('2026-03-04T00:00:00Z', 0)).changePercent, -100);
  assert.equal((await add('2026-03-05T00:00:00Z', 5)).changePercent, null, 'no percent against zero');
  assert.equal((await add('2026-03-06T00:00:00Z', -5)).changePercent, -200);
  assert.equal((await add('2026-03-07T00:00:00Z', -4)).changePercent, 20, 'up is up below zero too');
  const history = await get(`figures/${f.id}/history`);
  await admin.call('DELETE', `/api/admin/figure-values/${history.at(-1).id}`);
  await rejects(admin.call('DELETE', `/api/admin/figure-values/${history.at(-1).id}`), 'not_found');
  assert.equal((await get('figures')).find((x: any) => x.id === f.id).value, -5);
  for (const [asOf, value, message] of [['yesterday', 1, /valid date/], ['2026-02-30T00:00:00Z', 1, /valid date/], ['2999-01-01T00:00:00Z', 1, /future/], ['2026-01-01T00:00:00Z', '5', /a number/], ['2026-01-01T00:00:00Z', 1e13, /too high/]] as const) {
    await rejects(add(asOf, value), 'invalid', message);
  }
  await rejects(post('figures', figure({ source: '' })), 'invalid', /source is missing/);
  await rejects(post('figures', figure({ decimals: 7 })), 'invalid', /between 0 and 6/);
  await rejects(post('figures', figure({ group: 'crypto' })), 'invalid', /choose a group/);
  await rejects(admin.call('PUT', `/api/admin/figures/${missing}`, figure()), 'not_found');
  await rejects(post(`figures/${missing}/values`, { asOf: '2026-01-01T00:00:00Z', value: 1 }), 'not_found');
  await server.db.query(`insert into figure_values (figure_id, as_of, value) select $1, timestamptz '2020-01-01Z' + n * interval '1 day', n from generate_series(1, 400) n`, [f.id]);
  const long = await get(`figures/${f.id}/history`);
  assert.deepEqual([long.length, long.at(-1).value], [365, -5]);
  await admin.call('PUT', `/api/admin/figures/${f.id}`, figure({ visible: false }));
  assert.ok(!ids(await get('figures')).includes(f.id));
  await admin.call('DELETE', `/api/admin/figures/${f.id}`);
  assert.equal((await server.db.query('select 1 from figure_values where figure_id = $1', [f.id])).rowCount, 0);
});

test('the learning path keeps the order that an admin gives it', async () => {
  const add = (title: string, over: object = {}) => post('articles', article({ kind: 'explainer', level: 'further', title, ...over }));
  const [a, b, c] = [await add('A'), await add('B'), await add('C', { visibility: 'private' })];
  const order = (articleIds: string[], level = 'further') => admin.call('PUT', '/api/admin/explainers/order', { level, articleIds });
  const further = async () => (await get('learn')).find((l: any) => l.level === 'further').articles.map((x: any) => x.title);
  assert.deepEqual((await get('learn')).map((l: any) => l.level), ['basics', 'first', 'further']);
  assert.deepEqual(await further(), ['A', 'B']);
  await order([c.id, b.id, a.id]);
  assert.deepEqual(await further(), ['B', 'A']);
  await add('D');
  assert.deepEqual(await further(), ['B', 'A', 'D']);
  await order([a.id]);
  assert.deepEqual(await further(), ['A', 'B', 'D'], 'the others keep their order');
  await rejects(order([a.id], 'basics'), 'invalid', /reload the page/);
  await rejects(order([missing]), 'invalid', /reload the page/);
  // Moving to another level and back puts it last.
  await edit(a.id, { level: 'basics' });
  await edit(a.id, { level: 'further' });
  const titles = await further();
  assert.ok(titles.indexOf('A') > titles.indexOf('B'), titles.join());
});

test('search finds public items in any script, and survives odd input', async () => {
  const titled = await post('articles', article({ title: 'Quinoa prices explained', body: 'Grain.' }));
  const inBody = await post('articles', article({ title: 'Something else', body: 'It mentions quinoa and 100% of its prices.' }));
  const video = await admin.create(youtubeInput({ title: 'Quinoa on video', transcript: 'Very long text' }));
  const term = await post('terms', { term: 'Quinoa', meaning: 'A grain', isSample: false });
  const amharic = await post('articles', article({ title: 'የኢትዮጵያ ቡና ገበያ', body: 'ቡና ወደ ውጭ ይላካል።' }));
  const search = async (q: string) => (await visitor.call('GET', `/api/search?q=${encodeURIComponent(q)}`)).map((r: any) => [r.type, r[r.type].id]);
  const all = await search('  quINOA ');
  assert.deepEqual(new Set(all.map((r: any) => r[1])), new Set([titled.id, inBody.id, video.id, term.id]));
  assert.deepEqual(all.at(-1), ['article', inBody.id], 'titles first');
  assert.deepEqual(await search('prices quinoa'), [['article', titled.id], ['article', inBody.id]]);
  assert.deepEqual(await search('100%'), [['article', inBody.id]]);
  assert.deepEqual(await search('ቡና'), [['article', amharic.id]]);
  assert.deepEqual(await search('ገበያ፡ቡና'), [['article', amharic.id]]);
  for (const q of ['', ' ', 'q', '%', '__', '%%', '\\\\', "'; drop table content; --", '\u0000\u0001', 'x'.repeat(5000), '((((', '\u202e\u200b']) assert.deepEqual(await search(q), [], JSON.stringify(q));
  assert.deepEqual((await visitor.send('GET', '/api/search')).data, []);
  assert.deepEqual((await visitor.send('GET', '/api/search?q=quinoa&q=x')).status, 200);
  const result = (await visitor.call('GET', '/api/search?q=quinoa')).find((r: any) => r.type === 'video').video;
  assert.deepEqual([result.transcript, result.title], ['', 'Quinoa on video']);
  assert.ok(!('score' in result));
  for (let i = 0; i < 18; i++) await post('articles', article({ title: `Many quinoa ${i}` }));
  assert.ok((await search('quinoa')).length <= 30);

  const strict = await startServer({}, { limits: { search: 3 } }, server.db);
  const statuses = await Promise.all(Array.from({ length: 6 }, () => new Caller(strict).send('GET', '/api/search?q=quinoa')));
  assert.equal(statuses.filter((s) => s.status === 429 && s.data.code === 'rate_limited').length, 3);
  await strict.close();
});
