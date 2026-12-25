// What waits for a person: the list, publishing, rejecting, and the rules about sources and dates that go with it.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { Db } from '../src/db.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, youtubeInput, type TestServer } from './helpers.ts';

let pool: Db;
let server: TestServer;
let admin: Caller, other: Caller, visitor: Caller;
before(async () => {
  pool = (await ownDatabase('review')).pool;
  server = await startServer({}, {}, pool);
  [admin, other] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'Other', { admin: true })]);
  visitor = new Caller(server);
});
beforeEach(() => pool.query('delete from content; delete from news_items'));
after(async () => {
  await cleanUp(server);
  await pool.end();
});

const SOURCE = { name: 'Addis Fortune', url: 'https://addisfortune.news/x' };
const article = (over: object = {}) => ({
  kind: 'news', topic: 'markets', title: 'An article', summary: 'In short.', keyPoints: [], body: 'Text.', imageUrl: null, imageAlt: '', imageCredit: '', sources: [SOURCE],
  seoTitle: '', seoDescription: '', level: null, writerId: null, videoId: null, termIds: [], figureIds: [], isSample: false, visibility: 'private', ...over });
const post = (over: object = {}) => admin.call('POST', '/api/admin/articles', article(over));
const edit = (id: string, input: object) => admin.call('PATCH', `/api/admin/articles/${id}`, input);
const review = (path = '', who = admin) => who.call('GET', `/api/admin/review${path}`);
const publish = (id: string, place?: object, who = admin) => who.call('POST', `/api/admin/review/${id}/publish`, place);
const reject = (id: string, who = admin) => who.call('POST', `/api/admin/review/${id}/reject`);
const row = async (id: string) => (await pool.query('select * from content where id = $1', [id])).rows[0];
const ids = (list: { id: string }[]) => list.map((i) => i.id);
const minutes = (n: number) => new Date(Date.now() - n * 60_000);

async function draft(over: object = {}, waited = 1, notes: object | null = {}) {
  const { id } = await post(over);
  await pool.query('update content set awaiting_review = true, awaiting_since = $2 where id = $1', [id, minutes(waited)]);
  if (notes) await pool.query(`insert into draft_notes (article_id, home_place, five_line, warnings) values ($1, 'five', 'A line', '["Careful"]')`, [id]);
  return id as string;
}
async function video(over: object = {}, waited = 1) {
  const { id } = await admin.create(youtubeInput({ visibility: 'private', transcript: '', ...over }));
  await pool.query('update content set awaiting_review = true, awaiting_since = $2 where id = $1', [id, minutes(waited)]);
  return id as string;
}

test('the list: newest first, by type, in pages, with everything a reviewer needs', async () => {
  const [a, v, b] = [await draft({ title: 'A' }, 30), await video({}, 20), await draft({ title: 'B' }, 10, null)];
  await post({ title: 'Just private' });
  assert.deepEqual(ids((await review()).items), [b, v, a]);
  assert.deepEqual([ids((await review('?type=article')).items), ids((await review('?type=video')).items)], [[b, a], [v]]);
  await rejects(review('?type=comment'), 'invalid');
  const item = await review(`/${a}`);
  assert.deepEqual(item, (await review()).items[2]);
  assert.deepEqual([item.type, item.article.title, item.article.sources, item.notes, Object.keys(item).sort()],
    ['article', 'A', [SOURCE], { homePlace: 'five', fiveLine: 'A line', placeReason: '', facts: [], warnings: ['Careful'] }, ['article', 'id', 'notes', 'type', 'waitingSince']]);
  assert.deepEqual((await review(`/${b}`)).notes.homePlace, 'none');
  assert.deepEqual([(await review(`/${v}`)).type, (await review(`/${v}`)).video.youtubeId], ['video', 'aqz-KE-bpKQ']);
  await rejects(review('/99999999-9999-4999-8999-999999999999'), 'not_found');
  await rejects(review('/nope'), 'not_found');

  const open = await admin.create(youtubeInput());
  const comment = await other.comment(open.id, 'Hm');
  await admin.report(comment.id, 'spam');
  await other.report(comment.id, 'spam too');
  assert.deepEqual(await review('/count'), { articles: 2, videos: 1, reports: 1 });
  // Drafts stay out of the list of articles until somebody looked at them, but the editor opens them.
  assert.deepEqual((await admin.call('GET', '/api/admin/articles')).items.map((i: any) => i.title), ['Just private']);
  assert.equal((await admin.call('GET', `/api/admin/articles/${a}`)).title, 'A');

  for (let i = 0; i < 22; i++) await draft({ title: `N${i}` }, 100 + i);
  const first = await review();
  const second = await review(`?cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual([first.items.length, second.items.length, second.nextCursor, new Set(ids([...first.items, ...second.items])).size], [20, 5, null, 25]);
});

test('publishing: by the normal rules, with the name of the admin, and once', async () => {
  const id = await draft({ summary: '', sources: [] });
  await rejects(publish(id), 'invalid', /add a summary and a source/);
  assert.deepEqual([(await row(id)).visibility, (await row(id)).awaiting_review], ['private', true]);
  // Saving a private draft in the editor does not end the wait.
  assert.equal((await edit(id, { summary: 'S', sources: [SOURCE] })).visibility, 'private');
  assert.equal((await review(`/${id}`)).article.summary, 'S');
  const results = await Promise.allSettled([publish(id, { homePlace: 'none', fiveLine: '' }), publish(id, undefined, other)]);
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(failed.length, 1);
  assert.deepEqual([(failed[0] as any).reason.status, (failed[0] as any).reason.code], [409, 'invalid']);
  assert.match((failed[0] as any).reason.message, /no longer waits/);
  const now = await row(id);
  assert.deepEqual([now.visibility, now.awaiting_review, now.awaiting_since], ['public', false, null]);
  assert.ok(now.published_at && now.reviewed_at && [admin.id, other.id].includes(now.reviewed_by));
  await rejects(review(`/${id}`), 'not_found');
  await rejects(reject(id), 'invalid', /no longer waits/);
  assert.equal((await visitor.call('GET', `/api/articles/${id}`)).id, id);

  const v = await video();
  await rejects(publish(v), 'invalid', /a transcript/);
  await admin.update(v, { transcript: 'Words' });
  await publish(v);
  assert.deepEqual([(await row(v)).visibility, (await row(v)).reviewed_by], ['public', admin.id]);

  // The account may go; the article stays.
  const gone = await member(server, 'Gone', { admin: true });
  const last = await draft();
  await publish(last, undefined, gone);
  await pool.query('delete from "user" where id = $1', [gone.id]);
  assert.deepEqual([(await row(last)).reviewed_by, (await row(last)).visibility], [null, 'public']);
});

test('made public in the normal editor: also off the list, with the reviewer', async () => {
  const [a, v, w] = [await draft(), await video({ transcript: 'T' }), await video()];
  await edit(a, { visibility: 'public' });
  await other.update(v, { visibility: 'public' });
  await admin.update(w, { title: 'Better' });
  for (const [id, who] of [[a, admin.id], [v, other.id]] as const) {
    const { awaiting_review, reviewed_by, reviewed_at } = await row(id);
    assert.deepEqual([awaiting_review, reviewed_by, reviewed_at !== null], [false, who, true]);
  }
  assert.deepEqual(ids((await review()).items), [w]);
  // Private again later is an ordinary private article.
  await edit(a, { visibility: 'private' });
  assert.deepEqual([(await row(a)).awaiting_review, (await row(a)).reviewed_by], [false, admin.id]);
});

test('the chosen place changes only that place, live and in the draft', async () => {
  const old = [];
  for (let i = 0; i < 6; i++) old.push((await post({ title: `Old ${i}`, visibility: 'public' })).id);
  const { draft: settings } = await admin.call('GET', '/api/admin/homepage');
  const save = (over: object) => admin.call('PUT', '/api/admin/homepage/draft', { ...settings, ...over });
  const five = (list: string[]) => list.map((articleId, i) => ({ articleId, line: `L${i}` }));
  const stage = { ...settings.stage, headline: 'Live' };
  await save({ stage, topStoryId: old[0], five: five(old.slice(0, 5)) });
  await admin.call('POST', '/api/admin/homepage/publish');
  // An editor is in the middle of something else.
  await save({ stage: { ...stage, headline: 'Not yet' }, topStoryId: old[1], five: five([old[5], old[4]]) });
  await admin.call('DELETE', `/api/admin/articles/${old[4]}`);
  const before = await admin.call('GET', '/api/admin/homepage');

  const a = await draft();
  await rejects(publish(a, { homePlace: 'top' }), 'invalid');
  await rejects(publish(a, { homePlace: 'everywhere', fiveLine: '' }), 'invalid', /choose a place/);
  await rejects(publish(a, { homePlace: 'five', fiveLine: 'x'.repeat(201) }), 'invalid', /200/);
  await publish(a, { homePlace: 'top', fiveLine: 'not used' });
  let now = await admin.call('GET', '/api/admin/homepage');
  assert.deepEqual(now, { ...before, draft: { ...before.draft, topStoryId: a }, published: { ...before.published, topStoryId: a } });
  assert.equal((await visitor.call('GET', '/api/homepage')).topStory.id, a);

  const b = await draft();
  await publish(b, { homePlace: 'five', fiveLine: ' First ' });
  now = await admin.call('GET', '/api/admin/homepage');
  assert.deepEqual(now.published.five, [{ articleId: b, line: 'First' }, ...five(old.slice(0, 4))], 'the deleted one made room');
  assert.deepEqual(now.draft.five, [{ articleId: b, line: 'First' }, { articleId: old[5], line: 'L0' }]);
  const c = await draft();
  await publish(c, { homePlace: 'five', fiveLine: '' });
  now = await admin.call('GET', '/api/admin/homepage');
  assert.deepEqual(now.published.five.map((f: any) => f.articleId), [c, b, old[0], old[1], old[2]]);
  assert.deepEqual([now.published.stage.headline, now.draft.stage.headline, now.published.topStoryId], ['Live', 'Not yet', a]);
  // Not refused halfway: a draft that cannot be public leaves the homepage alone.
  const d = await draft({ body: '' });
  await rejects(publish(d, { homePlace: 'top', fiveLine: '' }), 'invalid');
  assert.deepEqual(await admin.call('GET', '/api/admin/homepage'), now);
});

test('rejecting: a draft goes and its story is remembered, a video only leaves the list', async () => {
  const [a, v] = [await draft(), await video()];
  await pool.query(`insert into news_items (url, status, article_id) values ('https://a.example/1', 'drafted', $1)`, [a]);
  await reject(a);
  await reject(v);
  assert.equal(await row(a), undefined);
  assert.deepEqual((await pool.query('select status, article_id from news_items')).rows, [{ status: 'rejected', article_id: null }]);
  const { visibility, awaiting_review, reviewed_by } = await row(v);
  assert.deepEqual([visibility, awaiting_review, reviewed_by], ['private', false, admin.id]);
  assert.deepEqual([(await review()).items, ids((await admin.call('GET', '/api/admin/content')).items)], [[], [v]]);
  await rejects(reject(a), 'invalid', /no longer waits/);
  await rejects(publish(v), 'invalid', /no longer waits/);
});

test('sources and the words for search engines', async () => {
  const cases: [object, RegExp][] = [
    [{ sources: [{ name: ' ', url: null }] }, /name of a source is missing/], [{ sources: [{ name: 'x'.repeat(101), url: null }] }, /at most 100/], [{ sources: [{ name: 'A', url: 'http://a.example' }] }, /https/],
    [{ sources: [SOURCE, { ...SOURCE, name: 'Other name' }] }, /twice/], [{ sources: [{ name: 'A', url: null }, { name: 'a ', url: null }] }, /twice/],
    [{ sources: Array.from({ length: 11 }, (_, i) => ({ name: `S${i}`, url: null })) }, /at most 10/], [{ sources: [{ name: 'A', url: null, x: 1 }] }, /check the values/],
    [{ seoTitle: 'x'.repeat(71) }, /at most 70/], [{ seoDescription: 'x'.repeat(171) }, /at most 170/]];
  for (const [over, message] of cases) await rejects(post(over), 'invalid', message);
  const made = await post({ visibility: 'public', sources: [SOURCE, { name: ' Interview ', url: '' }], seoTitle: ' T ', seoDescription: 'D' });
  const shown = await visitor.call('GET', `/api/articles/${made.id}`);
  assert.deepEqual([shown.sources, shown.seoTitle, shown.seoDescription], [[SOURCE, { name: 'Interview', url: null }], 'T', 'D']);
  assert.deepEqual((await edit(made.id, { title: 'New' })).sources.length, 2, 'left out means unchanged');
  // An older website does not send them.
  const { sources: _s, seoTitle: _t, seoDescription: _d, ...older } = article();
  assert.deepEqual([(await admin.call('POST', '/api/admin/articles', older)).sources, (await admin.call('POST', '/api/admin/articles', older)).seoTitle], [[], '']);
});

test('public news needs a source, except what was public before', async () => {
  await rejects(post({ visibility: 'public', sources: [] }), 'invalid', /please add a source/);
  for (const over of [{ kind: 'opinion' }, { kind: 'explainer', level: 'basics' }, { isSample: true }]) assert.equal((await post({ visibility: 'public', sources: [], ...over })).visibility, 'public');
  const made = await post({ visibility: 'public' });
  await rejects(edit(made.id, { sources: [] }), 'invalid', /must name at least one source/);
  const sample = await post({ visibility: 'public', sources: [], isSample: true });
  await rejects(edit(sample.id, { isSample: false }), 'invalid', /source/);

  await pool.query(`update content set sources = '[]' where id = $1`, [made.id]); // As it was before 009.
  assert.equal((await edit(made.id, { title: 'Corrected', sources: [] })).title, 'Corrected');
  await edit(made.id, { sources: [SOURCE] });
  await rejects(edit(made.id, { sources: [] }), 'invalid', /source/);
  await pool.query(`update content set sources = '[]' where id = $1`, [made.id]);
  await edit(made.id, { visibility: 'private' });
  await rejects(edit(made.id, { visibility: 'public' }), 'invalid', /a source/);
});

test('public answers say nothing about reviews or drafts', async () => {
  const id = await draft();
  await publish(id);
  const v = await video({ transcript: 'T' });
  await publish(v);
  for (const path of [`articles/${id}`, 'articles', `content/${v}`, 'content', 'homepage', 'sitemap', 'search?q=article', 'topics/markets']) {
    assert.doesNotMatch(JSON.stringify(await visitor.call('GET', `/api/${path}`)), /review|await|notes|warning|draft|Careful|A line/i, path);
  }
});

test('updatedAt follows the text and nothing else', async () => {
  const { id } = await post({ visibility: 'public' });
  await pool.query(`update content set published_at = now() - interval '9 days', updated_at = updated_at where id = $1`, [id]);
  await pool.query(`alter table content disable trigger note_content_change; update content set updated_at = now() - interval '5 days'; alter table content enable trigger note_content_change`);
  const updated = async () => (await visitor.call('GET', `/api/articles/${id}`)).updatedAt;
  const before = await updated();
  await other.like(id);
  await other.share(id);
  await other.comment(id, 'Hi');
  await edit(id, { visibility: 'private' });
  await edit(id, { visibility: 'public', topic: 'finance', title: 'An article' });
  await edit(id, {});
  assert.equal(await updated(), before);
  for (const change of [{ title: 'N' }, { body: 'B' }, { sources: [SOURCE, { name: 'Two', url: null }] }, { keyPoints: ['k'] }, { seoTitle: 's' }]) {
    const last = await updated();
    await edit(id, change);
    assert.ok(await updated() > last, JSON.stringify(change));
  }
  // Finished long before it appeared: never older than its publication.
  const late = await draft();
  await pool.query(`alter table content disable trigger note_content_change; update content set updated_at = now() - interval '5 days' where id = '${late}'; alter table content enable trigger note_content_change`);
  await publish(late);
  const shown = await visitor.call('GET', `/api/articles/${late}`);
  assert.equal(shown.updatedAt, shown.publishedAt);
});

test('the sitemap lists public pages only, without samples', async () => {
  const a = await post({ visibility: 'public', title: 'Public' });
  const v = await admin.create(youtubeInput({ title: 'Video' }));
  await post({ visibility: 'public', isSample: true });
  await admin.create(youtubeInput({ isSample: true }));
  await post();
  await draft();
  const res = await visitor.send('GET', '/api/sitemap');
  assert.deepEqual(res.data, [
    { type: 'video', id: v.id, title: 'Video', kind: null, publishedAt: v.publishedAt, updatedAt: res.data[0].updatedAt },
    { type: 'article', id: a.id, title: 'Public', kind: 'news', publishedAt: a.publishedAt, updatedAt: a.updatedAt }]);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal((await visitor.send('GET', '/api/articles')).headers.get('cache-control'), 'no-store');
});
