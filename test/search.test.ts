// The search over everything (scope=all), in a database of its own.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { excerpt } from '../src/search.ts';
import { Caller, cleanUp, member, ownDatabase, startServer, youtubeInput, type TestServer } from './helpers.ts';

let server: TestServer;
let admin: Caller, visitor: Caller;
before(async () => {
  server = await startServer({}, {}, (await ownDatabase('search')).pool);
  [admin, visitor] = [await member(server, 'Admin', { admin: true }), new Caller(server)];
});
after(async () => {
  await cleanUp(server);
  await server.db.end();
});

const post = (path: string, input: object) => admin.call('POST', `/api/admin/${path}`, input);
const article = (over: object = {}) => post('articles', {
  kind: 'news', topic: 'markets', title: 'An article', summary: 'In short.', keyPoints: [], body: 'Some text.', imageUrl: null, imageAlt: '', imageCredit: '',
  sources: [{ name: 'Test source', url: null }], level: null, writerId: null, videoId: null, termIds: [], figureIds: [], isSample: false, visibility: 'public', ...over });
const item = (over: object = {}, price: object | null = { value: 160, sourceName: 'Me', asOf: new Date(Date.now() - 86_400_000).toISOString() }) =>
  post('prices/items', { kind: 'share', name: 'An item', code: '', unit: 'birr', decimals: 2, onHome: false, visible: true, ...over, ...(price ? { price } : {}) });
const search = async (q: string, who = visitor) => (await who.call('GET', `/api/search?scope=all&q=${encodeURIComponent(q)}`)).groups;
const idOf = (r: any) => r[r.type]?.id ?? r[r.type]?.slug ?? r.item.id;
/** { kind: ids } */
const found = async (q: string) => Object.fromEntries((await search(q)).map((g: any) => [g.kind, g.results.map(idOf)]));

test('every group, in order, with whole cards', async () => {
  const news = await article({ title: 'Quinoa news' });
  const opinion = await article({ kind: 'opinion', title: 'Quinoa opinion', sources: [] });
  const lesson = await article({ kind: 'explainer', level: 'basics', title: 'Quinoa lesson' });
  const video = await admin.create(youtubeInput({ title: 'Quinoa video', transcript: 'Long' }));
  const term = await post('terms', { term: 'Quinoa word', meaning: 'A grain', isSample: false });
  const priced = await item({ kind: 'commodity', name: 'Quinoa', code: 'QUI' });
  await admin.call('PATCH', '/api/admin/topics/industries', { name: 'Quinoa topic' });

  const groups = await search(' QUINOA  ');
  assert.deepEqual(groups.map((g: any) => [g.kind, g.total, g.results.map(idOf)]), [
    ['stories', 2, [opinion.id, news.id]], ['videos', 1, [video.id]], ['lessons', 1, [lesson.id]], ['words', 1, [term.id]], ['prices', 1, [priced.id]], ['topics', 1, ['industries']]]);
  const [story, clip, , word, price, topic] = groups.map((g: any) => g.results.at(-1));
  // The same cards as elsewhere.
  assert.deepEqual(story, { type: 'article', article: (await visitor.call('GET', '/api/articles')).items.find((a: any) => a.id === news.id), excerpt: '' });
  assert.deepEqual(clip, { type: 'video', video: { ...video, transcript: '' }, excerpt: '' });
  assert.deepEqual(word, { type: 'term', term });
  const [market] = await visitor.call('GET', '/api/prices');
  const { others: _, ...shown } = market.items[0];
  assert.deepEqual(price, { type: 'price', item: shown });
  assert.deepEqual(topic, { type: 'topic', topic: { slug: 'industries', name: 'Quinoa topic' } });
  await admin.call('PATCH', '/api/admin/topics/industries', { name: 'Industries' });

  // The website that is live asks without a scope.
  const old = await visitor.call('GET', '/api/search?q=quinoa');
  assert.deepEqual(old.map((r: any) => [Object.keys(r).join(), r.type]).sort(),
    [['type,article', 'article'], ['type,article', 'article'], ['type,article', 'article'], ['type,term', 'term'], ['type,video', 'video']]);
  assert.deepEqual(await visitor.call('GET', '/api/search?q=q'), []);
});

test('everything that is searched, with an excerpt from where it was found', async () => {
  const writer = await post('writers', { name: 'Marta Zylograph', role: '', bio: 'xbiox', photoUrl: null, isSample: false });
  const long = 'Filling words come before it. '.repeat(30);
  const one = await article({
    title: 'Plain title', summary: 'A xsummaryx here', keyPoints: ['First', 'Then xpointx'], writerId: writer.id, sources: [{ name: 'Xsourcex Daily', url: null }, { name: 'Other', url: null }],
    body: `## Heading\n\n${long}\n\n- The **xbo**dyx is [a xlinkx](https://a.example/x_(y)?hiddenaddress) for _all_.\n\n${long}` });
  const video = await admin.create(youtubeInput({ title: 'Plain clip', caption: 'A xcaptionx', synopsis: 'A xsynopsisx', transcript: `${long}Then the xtranscriptx was said. ${long}` }));
  const says = async (q: string) => (await search(q)).flatMap((g: any) => g.results.map((r: any) => [idOf(r), r.excerpt]));
  assert.deepEqual(await says('xsummaryx'), [[one.id, 'A xsummaryx here']]);
  assert.deepEqual(await says('XPOINTX'), [[one.id, 'First Then xpointx']]);
  assert.deepEqual(await says('zylograph'), [[one.id, 'Marta Zylograph']]);
  assert.deepEqual(await says('xsourcex'), [[one.id, 'Xsourcex Daily, Other']]);
  assert.deepEqual(await says('xcaptionx'), [[video.id, 'A xcaptionx']]);
  assert.deepEqual(await says('xsynopsisx'), [[video.id, 'A xsynopsisx']]);
  for (const [q, wanted, id] of [['xlinkx', 'The xbodyx is a xlinkx for _all_. Filling', one.id], ['xtranscriptx', 'Then the xtranscriptx was said. Filling', video.id]] as const) {
    const [[at, text]] = await says(q) as [[string, string]];
    assert.equal(at, id);
    assert.ok(text.includes(wanted) && text.length <= 140 && /^…\S/.test(text) && /\S…$/.test(text), text);
  }
  // The words may be in different places, and in the title everything is said already.
  assert.deepEqual(await says('plain xsummaryx'), [[one.id, 'A xsummaryx here']]);
  assert.deepEqual(await says('title plain'), [[one.id, '']]);
  assert.deepEqual(await says('xsummaryx nowhere'), []);
  // An address behind a link can be found, but it is no text to show.
  assert.deepEqual(await says('hiddenaddress'), [[one.id, '']]);
  assert.deepEqual(await says('xbiox'), []);

  const term = await post('terms', { term: 'Yield', meaning: 'What an xmeaningx earns', isSample: false });
  assert.deepEqual(await found('xmeaningx'), { words: [term.id] });
  const amharic = await article({ title: 'ገበያ', body: 'ቡና ወደ ውጭ ይላካል።' });
  assert.deepEqual(await says('ገበያ፡ቡና'), [[amharic.id, 'ቡና ወደ ውጭ ይላካል።']]);
});

test('excerpts are never longer than 140 characters', () => {
  const part = (before: string, after: string, cut = true) => excerpt({ before, after, cutBefore: cut, cutAfter: cut });
  assert.equal(excerpt(null), '');
  assert.equal(part('', 'All of it', false), 'All of it');
  assert.equal(part('One  two\n\nthree ', 'four\tfive ', false), 'One two three four five');
  for (const [b, a] of [['word '.repeat(40), 'match '.repeat(50)], ['x'.repeat(200), 'y'.repeat(300)], ['word '.repeat(40), 'match'], ['', 'match '.repeat(50)], ['ቡ'.repeat(200), 'ና '.repeat(100)], ['😀'.repeat(100), '😀'.repeat(150)]] as const) {
    const text = part(b, a);
    assert.ok([...text].length <= 140 && [...text].length > 90 && text.startsWith('…') && text.endsWith('…'), text);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(text));
  }
});

test('best first, newest first within, at most 20 and the total of all', async () => {
  const at = async (id: string, day: number) => { await server.db.query(`update content set published_at = $2 where id = $1`, [id, `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`]); return id; };
  const rest = await at((await article({ title: 'T1', body: 'has okra' })).id, 28);
  const about = await at((await article({ title: 'T2', summary: 'About okra' })).id, 27);
  const inTitle = await at((await article({ title: 'On okra' })).id, 5);
  const newer = await at((await article({ title: 'The okra' })).id, 6);
  const starts = await at((await article({ title: 'Okra first' })).id, 1);
  assert.deepEqual((await found('okra')).stories, [starts, newer, inTitle, about, rest]);

  const clips = [];
  for (const over of [{ title: 'C1', transcript: 'has okra' }, { title: 'C2', caption: 'About okra' }, { title: 'On okra' }, { title: 'Okra' }]) clips.unshift((await admin.create(youtubeInput(over))).id);
  assert.deepEqual((await found('okra')).videos, clips);
  const words = [];
  for (const [term, meaning] of [['W1', 'okra'], ['An okra', 'm'], ['Okra', 'm']]) words.unshift((await post('terms', { term, meaning, isSample: false })).id);
  assert.deepEqual((await found('okra')).words, words);

  await Promise.all(Array.from({ length: 20 }, (_, i) => article({ title: `More okra ${i}` })));
  const [group] = await search('okra');
  assert.deepEqual([group.total, group.results.length, idOf(group.results[0])], [25, 20, starts]);
});

test('prices by name, code and kind', async () => {
  const coin = await item({ kind: 'currency', name: 'Test crown', code: 'TCR' }, { value: 3, selling: 3.1, sourceName: 'Me', asOf: '2026-01-02' });
  const bean = await item({ kind: 'commodity', name: 'Bean', code: 'BEAN' });
  const firm = await item({ kind: 'share', name: 'Crownhill', code: 'CRH' });
  for (const [q, id] of [['tcr', coin.id], ['exchange rate', coin.id], ['bean', bean.id], ['commodity bean', bean.id], ['stock crh', firm.id], ['shares crownhill', firm.id], ['currency crown', coin.id]] as const) {
    assert.deepEqual((await found(q)).prices, [id], q);
  }
  assert.deepEqual((await found('crown')).prices, [firm.id, coin.id], 'the name that starts with it first');
  const [{ results: [hit] }] = await search('tcr');
  assert.deepEqual([hit.item.price.value, hit.item.price.selling, hit.item.price.sourceName, hit.item.price.asOf.slice(0, 10)], [3, 3.1, 'Me', '2026-01-02']);
});

test('nothing hidden is found, not in results, excerpts or totals', async () => {
  const secret = 'kumquat';
  const writer = await post('writers', { name: `W ${secret}`, role: '', bio: '', photoUrl: null, isSample: false });
  await article({ title: secret, body: secret, visibility: 'private' });
  await article({ kind: 'explainer', level: 'basics', title: secret, writerId: writer.id, visibility: 'private' });
  await admin.create(youtubeInput({ title: secret, transcript: secret, visibility: 'private' }));
  await admin.create(youtubeInput({ title: 'Private', transcript: `Here is ${secret}`, visibility: 'private' }));
  // A draft and a video that wait for review.
  await server.db.query(`insert into content (kind, topic, title, summary, body, visibility, awaiting_review, awaiting_since) values ('news', 'markets', '${secret}', 's', '${secret}', 'private', true, now())`);
  await server.db.query(`insert into content (title, transcript, source, youtube_id, visibility, awaiting_review, awaiting_since) values ('${secret}', '${secret}', 'youtube', 'aqz-KE-bpKQ', 'private', true, now())`);
  await admin.call('PATCH', '/api/admin/topics/industries', { name: `T ${secret}`, visible: false });
  await item({ name: `Hidden ${secret}`, visible: false });
  await item({ name: `Without ${secret}` }, null);
  const { id: waiting } = await item({ name: `Waiting ${secret}` }, null);
  await post('prices/sources', { kind: 'share', name: `Outlet ${secret}`, url: 'https://outlet.example/', enabled: false });
  await server.db.query(`insert into price_values (item_id, source_id, value, day, as_of, status, reason) select $1, id, 5, current_date, now(), 'held', 'first' from price_sources`, [waiting]);
  for (const who of [visitor, admin]) assert.deepEqual(await search(secret, who), []);

  // One public item next to them: only it counts, and it does not say what its private video is about.
  const { rows: [clip] } = await server.db.query(`select id from content where title = 'Private'`);
  const open = await article({ title: 'Open', body: `The only ${secret}`, videoId: clip.id });
  const groups = await search(secret);
  assert.deepEqual(groups.map((g: any) => [g.kind, g.total, g.results.map(idOf)]), [['stories', 1, [open.id]]]);
  assert.equal(groups[0].results[0].article.youtubeId, null);
  // Taken back: gone at once.
  await admin.call('PATCH', `/api/admin/articles/${open.id}`, { visibility: 'private' });
  assert.deepEqual(await search(secret), []);
  await admin.call('PATCH', '/api/admin/topics/industries', { name: 'Industries', visible: true });
});

test('odd input, and enough searches for somebody who types', async () => {
  for (const q of ['', ' ', 'q', '%', '__', '\\\\', "'; drop table content; --", '\u0000\u0001', 'x'.repeat(5000), '((((', '[^](*', '\u202e\u200b']) assert.deepEqual(await search(q), [], JSON.stringify(q));
  assert.deepEqual((await visitor.send('GET', '/api/search?scope=all')).data, { groups: [] });
  assert.equal((await visitor.send('GET', '/api/search?scope=all&q=okra&q=x')).status, 200);
  const { LIMITS } = await import('../src/limits.ts');
  assert.ok(LIMITS.search[0] >= 240 && LIMITS.search[0] < LIMITS.all[0]);
  const strict = await startServer({}, { limits: { search: 3 } }, server.db);
  const statuses = await Promise.all(Array.from({ length: 6 }, () => new Caller(strict).send('GET', '/api/search?scope=all&q=okra')));
  assert.equal(statuses.filter((s) => s.status === 429 && s.data.code === 'rate_limited').length, 3);
  await strict.close();
});
