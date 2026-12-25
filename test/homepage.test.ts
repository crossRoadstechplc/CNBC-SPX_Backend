// The homepage and the temporary content, in a database of their own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mock, after, before, test } from 'node:test';

import { addSamples, ARTICLES, DAYS } from '../src/samples/add.ts';
import { VIDEO_TOPICS } from '../src/samples/lists.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, youtubeInput, type TestServer } from './helpers.ts';

let server: TestServer;
let url: string;
let admin: Caller, visitor: Caller;
before(async () => {
  const own = await ownDatabase('homepage');
  url = own.url;
  server = await startServer({}, {}, own.pool);
  admin = await member(server, 'Admin', { admin: true });
  visitor = new Caller(server);
});
after(async () => {
  await cleanUp(server);
  await server.db.end();
});

const missing = '99999999-9999-4999-8999-999999999999';
const NAMES = ['stage', 'board', 'top', 'topics', 'start', 'voices', 'videos'];
const defaults = {
  stage: { videoId: null, headline: '', summary: '', startSeconds: 0, endSeconds: null },
  nextVideoIds: [], five: [], topStoryId: null, blocks: NAMES.map((block) => ({ block, visible: true })),
};
const home = () => visitor.call('GET', '/api/homepage');
const preview = () => admin.call('GET', '/api/admin/homepage/preview');
const settings = () => admin.call('GET', '/api/admin/homepage');
const save = (over: object) => admin.call('PUT', '/api/admin/homepage/draft', { ...defaults, ...over });
const publish = () => admin.call('POST', '/api/admin/homepage/publish');
const post = (path: string, input: object) => admin.call('POST', `/api/admin/${path}`, input);
const article = (over: object = {}) => ({
  kind: 'news', topic: 'markets', title: 'An article', summary: 'In short.', keyPoints: [], body: 'Text.', imageUrl: null, imageAlt: '', imageCredit: '', sources: [{ name: 'Test source', url: null }],
  level: null, writerId: null, videoId: null, termIds: [], figureIds: [], isSample: false, visibility: 'public', ...over });
const ids = (items: { id: string }[]) => items.map((i) => i.id);
const clear = () => server.db.query('delete from content; delete from figures where feed is null; delete from terms; delete from writers');

test('an empty site has a homepage', async () => {
  const { draft, published, publishedAt } = await settings();
  assert.deepEqual([draft, published], [defaults, defaults]);
  assert.ok(publishedAt);
  const page = await home();
  assert.deepEqual({ ...page, topics: page.topics.length },
    { blocks: NAMES, stage: null, nextVideos: [], board: [], markets: [], five: [], topStory: null, topics: 6, start: [], voices: [], videos: [] });
  assert.deepEqual([page.topics[0].video, page.topics[0].article, page.topics[0].explainer], [null, null, null]);
});

test('empty places are filled with the newest public items, without needless repeats', async () => {
  const videos = [];
  for (let i = 0; i < 6; i++) videos.unshift(await admin.create(youtubeInput({ title: `V${i}`, caption: `c${i}`, topic: 'markets' })));
  await admin.create(youtubeInput({ visibility: 'private' }));
  const [older, newer] = [await post('articles', article({ title: 'Older' })), await post('articles', article({ title: 'Newer' }))];
  const lesson = await post('articles', article({ kind: 'explainer', level: 'first' }));
  const view = await post('articles', article({ kind: 'opinion', topic: null }));
  await post('articles', article({ visibility: 'private' }));
  const figure = await post('figures', { name: 'F', group: 'shares', unit: '', decimals: 1, source: 'S', position: 1, onBoard: true, visible: true, isSample: false });
  assert.deepEqual((await home()).board, [], 'a figure without a value is not on the board');
  await post(`figures/${figure.id}/values`, { asOf: '2026-01-01T00:00:00Z', value: 1 });

  const page = await home();
  assert.deepEqual([page.stage.video.id, page.stage.headline, page.stage.summary, page.stage.startSeconds], [videos[0].id, 'V5', 'c5', 0]);
  assert.deepEqual(ids(page.nextVideos), ids(videos.slice(1, 4)));
  assert.deepEqual(ids(page.videos), ids(videos.slice(4)));
  assert.deepEqual([page.topStory.id, ids(page.board), ids(page.voices)], [newer.id, [figure.id], [view.id]]);
  const markets = page.topics.find((t: any) => t.topic.slug === 'markets');
  assert.deepEqual([markets.article.id, markets.video.id, markets.explainer.id], [older.id, videos[4].id, lesson.id]);
  assert.deepEqual(page.start.map((l: any) => [l.level, ids(l.articles)]), [['first', [lesson.id]]]);
  assert.ok(!('learn_place' in page.topStory) && !('learn_place' in lesson));
  // With one story only, it is better shown twice than not at all.
  await admin.call('DELETE', `/api/admin/articles/${older.id}`);
  const after = await home();
  assert.equal(after.topics.find((t: any) => t.topic.slug === 'markets').article.id, after.topStory.id);
  await clear();
});

test('a draft changes nothing until it is published, and deleted or private items are left out', async () => {
  const videos = [];
  for (let i = 0; i < 5; i++) videos.push(await admin.create(youtubeInput({ title: `V${i}` })));
  const [a, b] = [await post('articles', article({ title: 'A' })), await post('articles', article({ title: 'B' }))];
  const chosen = {
    stage: { videoId: videos[0].id, headline: ' Mine ', summary: 'Words', startSeconds: 5, endSeconds: 20 },
    nextVideoIds: [videos[1].id, videos[0].id], topStoryId: a.id,
    five: [{ articleId: b.id, line: '' }, { articleId: a.id, line: 'My line' }],
    blocks: ['stage', 'videos', 'top', 'board', 'topics', 'start', 'voices'].map((block) => ({ block, visible: block !== 'topics' && block !== 'voices' })),
  };
  const before = await home();
  await save(chosen);
  assert.deepEqual(await home(), before);
  const page = await preview();
  assert.deepEqual(page.blocks, ['stage', 'videos', 'top', 'board', 'start']);
  assert.deepEqual([page.stage.video.id, page.stage.headline, page.stage.summary, page.stage.startSeconds, page.stage.endSeconds], [videos[0].id, 'Mine', 'Words', 5, 20]);
  assert.deepEqual([page.nextVideos[0].id, page.nextVideos.length, new Set([page.stage.video.id, ...ids(page.nextVideos)]).size], [videos[1].id, 3, 4]);
  assert.deepEqual([page.topStory.id, page.five], [a.id, [{ articleId: b.id, line: 'B' }, { articleId: a.id, line: 'My line' }]]);
  assert.deepEqual([page.topics, page.voices], [[], []]);
  await publish();
  assert.deepEqual(await home(), page);
  const stored = await settings();
  assert.deepEqual(stored.draft, stored.published);

  // The words and times were for the chosen video, so a stand-in does not get them.
  await admin.update(videos[0].id, { visibility: 'private' });
  await admin.call('PATCH', `/api/admin/articles/${a.id}`, { visibility: 'private' });
  for (const shown of [await home(), await preview()]) {
    assert.deepEqual([shown.stage.video.id, shown.stage.headline, shown.stage.startSeconds, shown.stage.endSeconds], [videos[4].id, 'V4', 0, null]);
    assert.deepEqual([shown.topStory.id, shown.five], [b.id, [{ articleId: b.id, line: 'B' }]]);
    assert.ok(!JSON.stringify(shown).includes(a.id) && !JSON.stringify(shown).includes(videos[0].id) && !JSON.stringify(shown).includes('Mine'));
  }
  assert.equal((await settings()).draft.stage.videoId, videos[0].id, 'the choice is kept for when it is public again');
  await admin.update(videos[0].id, { visibility: 'public' });
  assert.equal((await home()).stage.headline, 'Mine');

  // After a deletion the editor gets settings that can be saved as they are.
  await admin.call('DELETE', `/api/admin/content/${videos[0].id}`);
  await admin.call('DELETE', `/api/admin/articles/${a.id}`);
  const clean = (await settings()).draft;
  assert.deepEqual([clean.stage, clean.nextVideoIds, clean.topStoryId, clean.five.length], [defaults.stage, [videos[1].id], null, 1]);
  await admin.call('PUT', '/api/admin/homepage/draft', clean);
  await save({});
  await publish();
  await clear();
});

test('homepage settings are checked', async () => {
  const v = await admin.create(youtubeInput());
  const a = await post('articles', article());
  const stage = (over: object) => ({ stage: { ...defaults.stage, ...over } });
  const cases: [object, RegExp][] = [
    [stage({ startSeconds: 10, endSeconds: 10 }), /end .* after its start/], [stage({ startSeconds: -1 }), /below 0/], [stage({ startSeconds: 1.5 }), /whole seconds/],
    [stage({ videoId: missing }), /featured video no longer exists/], [stage({ videoId: a.id }), /featured video no longer exists/], [stage({ videoId: 'x' }), /from the list/],
    [stage({ headline: 'x'.repeat(201) }), /headline .* 200/], [{ nextVideoIds: [v.id, v.id] }, /twice/], [{ nextVideoIds: [missing] }, /next videos no longer/],
    [{ nextVideoIds: Array(4).fill(v.id) }, /at most 3/], [{ topStoryId: v.id }, /top story no longer/], [{ topStoryId: missing }, /top story no longer/],
    [{ five: Array.from({ length: 6 }, () => ({ articleId: a.id, line: '' })) }, /at most 5/], [{ five: [{ articleId: v.id, line: '' }] }, /"Today in five" no longer/],
    [{ five: [{ articleId: a.id, line: '' }, { articleId: a.id, line: 'x' }] }, /twice/], [{ blocks: defaults.blocks.slice(1) }, /once/],
    [{ blocks: [...defaults.blocks, defaults.blocks[1]] }, /once/], [{ blocks: [...defaults.blocks].reverse() }, /always comes first/], [{ extra: 1 }, /check the values/],
  ];
  for (const [over, message] of cases) await rejects(save(over), 'invalid', message);
  assert.deepEqual((await settings()).draft, defaults);
  await clear();
});

test('one visit costs few queries', async () => {
  const query = mock.method(server.db, 'query');
  await home();
  assert.ok(query.mock.callCount() <= 7, String(query.mock.callCount()));
  query.mock.restore();
});

const tables = ['content', 'writers', 'terms', 'figures', 'figure_values', 'article_terms', 'article_figures', 'topic_figures', 'homepage'];
const snapshot = async () => {
  const all: Record<string, string[]> = {};
  for (const t of tables) all[t] = (await server.db.query(`select to_jsonb(x)::text as row from ${t} x order by 1`)).rows.map((r) => r.row);
  return all;
};

test('samples: dry run, added twice without copies, then only they are deleted', async () => {
  // A real site: a video from the list, one with its own topic, an article, a word that the samples have too, a figure.
  const [known, own] = VIDEO_TOPICS;
  for (const [v, topic] of [[known!, null], [own!, 'technology']] as const) {
    await server.db.query(`insert into content (id, title, synopsis, transcript, source, youtube_id, visibility, topic) values ($1, $2, 's', 't', 'youtube', $3, 'public', $4)`, [v.id, v.title, v.youtubeId, topic]);
  }
  const real = await post('articles', article({ title: 'Real' }));
  const word = await post('terms', { term: 'inflation', meaning: 'Our own words', isSample: false });
  const before = await snapshot();

  const dry = await addSamples(server.db, { dryRun: true });
  assert.deepEqual(await snapshot(), before, 'a dry run changes nothing');
  assert.deepEqual([dry.added, dry.fillsTodayInFive, dry.topicsWithNewFigures.length], [{ writers: 4, terms: 19, figures: 9, articles: 39 }, true, 6]);
  assert.deepEqual(dry.videoTopics.map((v) => v.id), [known!.id]);

  assert.deepEqual(await addSamples(server.db), dry, 'the dry run told the truth');
  const once = await snapshot();
  const again = await addSamples(server.db, { now: Date.now() + 3 * 86_400_000 });
  assert.deepEqual([again.added, again.videoTopics, again.topicsWithNewFigures, again.fillsTodayInFive], [{ writers: 0, terms: 0, figures: 0, articles: 0 }, [], [], false]);
  assert.deepEqual(await snapshot(), once, 'a second run changes nothing');
  assert.equal(once.figure_values!.length, 9 * DAYS);
  assert.equal((await server.db.query('select topic from content where id = $1', [own!.id])).rows[0].topic, 'technology');

  const full = await home();
  assert.deepEqual([full.board.length, full.five.length, full.start.length, full.voices.length], [4, 5, 3, 6]);
  assert.ok(full.board.every((f: any) => f.isSample && f.source === 'Sample data' && f.asOf && f.changePercent !== null));
  assert.equal(new Set(full.voices.map((v: any) => v.writer.name)).size, 4);
  assert.ok(!full.five.some((f: any) => f.articleId === full.topStory.id));
  for (const topic of (await visitor.call('GET', '/api/topics')).map((t: any) => t.slug)) {
    const page = await visitor.call('GET', `/api/topics/${topic}`);
    assert.ok(page.figures.length >= 2 && page.articles.items.length >= 4 && page.explainers.length >= 1, topic);
  }
  assert.equal((await visitor.call('GET', `/api/articles/${full.start[0].articles[0].id}`)).terms.find((t: any) => t.term === 'inflation').id, word.id);

  // A real article may use samples, and an edited sample can become real.
  const [sampleTerm, sampleFigure] = [(await visitor.call('GET', '/api/terms')).find((t: any) => t.isSample), full.board[0]];
  await admin.call('PATCH', `/api/admin/articles/${real.id}`, { termIds: [sampleTerm.id, word.id], figureIds: [sampleFigure.id], writerId: full.voices[0].writer.id });
  await admin.call('PATCH', `/api/admin/articles/${full.voices[1].id}`, { isSample: false, title: 'Now real' });
  const { count } = await admin.call('GET', '/api/admin/samples');
  assert.equal(count, 4 + 19 + 9 + 38);
  assert.deepEqual(await admin.call('DELETE', '/api/admin/samples'), { deleted: count });
  assert.deepEqual(await admin.call('GET', '/api/admin/samples'), { count: 0 });
  assert.deepEqual(await admin.call('DELETE', '/api/admin/samples'), { deleted: 0 });
  const kept = await visitor.call('GET', `/api/articles/${real.id}`);
  assert.deepEqual([ids(kept.terms), kept.figures, kept.writer], [[word.id], [], null]);
  assert.deepEqual((await server.db.query('select title from content order by title')).rows.map((r) => r.title), ['Now real', 'Real', known!.title, own!.title].sort());
  const left = await home();
  assert.deepEqual([left.blocks, left.five, left.board, left.topStory.id, Boolean(left.stage)], [NAMES, [], [], real.id, true]);
  assert.deepEqual((await settings()).draft.five, []);
  assert.deepEqual((await addSamples(server.db)).added, { writers: 4, terms: 19, figures: 9, articles: 38 }, 'and they can come back');
  await admin.call('DELETE', '/api/admin/samples');
});

test('deleting samples also removes the file of an uploaded sample video', async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(100)]);
  const { data } = await admin.send('POST', '/api/admin/videos?fileName=a.mp4', new Uint8Array(mp4));
  const item = await admin.create({ ...youtubeInput(), isSample: true, source: 'upload', youtubeId: null, videoPath: data.videoPath });
  const link = await visitor.videoUrl(item.id);
  assert.equal((await visitor.send('GET', link)).status, 200);
  assert.deepEqual(await admin.call('DELETE', '/api/admin/samples'), { deleted: 1 });
  assert.equal((await visitor.send('GET', link)).status, 404);
});

test('the command adds the samples, with a dry run first', async () => {
  const run = (...args: string[]) => execFileSync(process.execPath, ['src/add-samples.ts', ...args], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: url } });
  assert.match(run('--dry-run'), /nothing was changed[^]*39 articles|nothing was changed[^]*38 articles/);
  assert.equal((await admin.call('GET', '/api/admin/samples')).count, 0);
  assert.match(run(), /^Done:/);
  assert.match(run(), /0 articles, 0 words, 0 figures, 0 writers/);
  assert.throws(() => run('--dryrun'), 'a mistyped option must not start a real run');
});

test('the sample texts are complete and clearly marked', () => {
  for (const a of ARTICLES) {
    const words = a.body.split(/\s+/).length;
    assert.ok(words >= 250 && words <= 450, `${a.key}: ${words}`);
    assert.ok(a.keyPoints.length === 3 && a.keyPoints.every((p) => p.length <= 300) && a.summary.length <= 500 && a.title.length <= 200, a.key);
    assert.match(a.body, /This is a sample (article|opinion|explainer)/);
    assert.ok(a.terms.length && a.figures.length, a.key);
    assert.doesNotMatch(a.body, /<\/?[a-z]|\]\(/i);
  }
  assert.equal(new Set(ARTICLES.map((a) => a.title)).size, ARTICLES.length);
});
