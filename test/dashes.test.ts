// The owner's rule: no em dash on any page. Written here as {m} (U+2014) and {n} (en dash), so that the last test can also read this file.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import { cleanTexts, withoutDashes, type DashOptions } from '../src/dashes.ts';
import { writeDraft } from '../src/newsroom/draft.ts';
import { DRAFT_SYSTEM, PICK_SYSTEM } from '../src/newsroom/prompts.ts';
import { sendPage, escapeHtml } from '../src/youtube-pages.ts';
import { readFeed } from '../src/youtube-feed.ts';
import { draftAnswerOf, goodBody } from './fake-ai.ts';
import { feedXml } from './fake-youtube-feed.ts';
import { Caller, cleanUp, member, ownDatabase, startServer, youtubeInput, type TestServer } from './helpers.ts';

const M = '\u2014';
const real = (text: string) => text.replaceAll('{m}', M).replaceAll('{n}', '\u2013');
const clean = (text: string, options?: DashOptions) => withoutDashes(real(text), options);

let server: TestServer;
let admin: Caller, visitor: Caller;
before(async () => {
  server = await startServer({}, {}, (await ownDatabase('dashes')).pool);
  admin = await member(server, 'Admin', { admin: true });
  visitor = new Caller(server);
});
after(async () => {
  await cleanUp(server);
  await server.db.end();
});

test('an em dash becomes the punctuation that fits', () => {
  for (const [text, expected] of [
    // Between words. The first two are from the live site.
    ['**Provisions** {m} money kept aside to cover potential losses {m} increased', '**Provisions**, money kept aside to cover potential losses, increased'],
    ['250 kilowatts{m}indicating the speed of charging{m}and adjusts', '250 kilowatts, indicating the speed of charging, and adjusts'],
    ['a &mdash; b &#8212; c &#x2014;d \u2015 e &#8213; f &MDASH; g', 'a, b, c, d, e, f, g'], ['a {m}{m} b {m} {m} c', 'a, b, c'],
    ['costs {m} $5 more', 'costs, $5 more'], ['It {m} (or she) {m} came', 'It, (or she), came'], ['in 2024{m}growth', 'in 2024, growth'],
    // Numbers, dates and ranges.
    ['10{m}20', '10-20'], ['10%{m}20%', '10%-20%'], ['2020 {m} 2025', '2020 - 2025'], ['**20**{m}**30**', '**20**-**30**'], ['$5{m}$10', '$5-$10'],
    ['5 January {m} 7 February', '5 January - 7 February'], ['Monday{m}Friday', 'Monday-Friday'], ['Plan A{m}C', 'Plan A-C'], ['fell {m}5% today', 'fell -5% today'],
    // Next to other punctuation.
    ['word{m}.', 'word.'], ['he, {m} then', 'he, then'], ['Really?{m}yes', 'Really? yes'], ['done.{m}The next', 'done. The next'], ['the U.S. {m} the biggest', 'the U.S. - the biggest'],
    ['(a {m} )', '(a)'], ['(see it){m}then', '(see it), then'], ['"Yes"{m}he said{m}"but"', '"Yes", he said, "but"'], ['"I{m}" he began', '"I" he began'], ['\u201C{m} Hi\u201D', '\u201CHi\u201D'],
    ['"Yes." {m} John Smith', '"Yes." - John Smith'],
    // Lines.
    ['"Yes."\n{m} John Smith', '"Yes."\nJohn Smith'], ['> "Yes."\n> {m} John', '> "Yes."\n> John'], ['## {m} Head', '## Head'], ['{m} one\n{m} two\n\nend', '- one\n- two\n\nend'], ['- one\n{m} two', '- one\n- two'],
    ['money {m}\nkept aside', 'money,\nkept aside'], ['Stop {m}\r\n\r\nNew {m}', 'Stop\r\n\r\nNew'], ['{m}', '-'], ['| {m} | 5 |', '| - | 5 |'],
    // Marks and links.
    ['**Bold {m}** money', '**Bold,** money'], ['a **{m} b** c', 'a **b** c'], ['a **{m}** b', 'a **-** b'], ['a {m} **b** {m} c', 'a, **b**, c'],
    ['said {m} [the bank{m}again](https://a.example/b_(c)) {m} now', 'said, [the bank, again](https://a.example/b_(c)), now'],
    ['see https://a.example{m}which is', 'see https://a.example, which is'], ['(https://a.example/b){m}which', '(https://a.example/b), which'],
    // Amharic, and signs that are no words.
    ['\u1265\u122D {m} \u12F6\u120B\u122D', '\u1265\u122D - \u12F6\u120B\u122D'], ['\u1265\u122D\u1362{m}\u12F6\u120B\u122D', '\u1265\u122D\u1362 \u12F6\u120B\u122D'], ['\u{1F525} {m} Big', '\u{1F525} - Big'],
    // Nothing to do.
    ['2020{n}2025, a {n} b, well-known, a -- b', '2020{n}2025, a {n} b, well-known, a -- b'], ['  two  spaces \n\n', '  two  spaces \n\n'], ['', ''],
  ] as const) {
    const done = clean(text);
    assert.equal(done, real(expected), text);
    assert.equal(withoutDashes(done), done, 'once is enough');
  }
  assert.equal(clean('word {n} word 2020{n}2025 {n}\n{n} end', { en: true }), real('word, word 2020{n}2025\nend'));
});

test('addresses stay the same address', () => {
  for (const same of ['https://a.example/b{m}c', 'http://a.example/?q={m}&mdash;', '[a](https://a.example/b{m}c)', '[a](https://a.example/b{m}(c{m}d))'].map(real)) assert.equal(withoutDashes(same), same);
  assert.equal(clean('see https://a.example/b{m}c now'), 'see https://a.example/b%E2%80%94c now');
  assert.equal(new URL(real('https://a.example/b{m}c')).href, 'https://a.example/b%E2%80%94c');
});

test('a tight field, odd input and long texts', () => {
  const parts = ['{m}', ' ', 'a', '5', '.', '"', '**', '\n', '- ', '(', ')', 'https://a.example/', '\u1265', '&mdash;', '\r\n', '> ', ']('].map(real);
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: 1 + random(9) }, () => parts[random(parts.length)]).join('');
    const [normal, tight] = [withoutDashes(text), withoutDashes(text, { tight: true })];
    for (const done of [normal, tight]) {
      assert.ok(!new RegExp(M).test(done.replace(/https?:\S*/g, '')), JSON.stringify([text, done]));
      assert.equal(done.split('\n').length, text.split('\n').length, JSON.stringify([text, done]));
      assert.equal(done.split('**').length % 2, text.split('**').length % 2, JSON.stringify([text, done]));
    }
    if (!text.includes('http')) assert.ok(tight.length <= text.length, JSON.stringify([text, tight]));
  }
  for (const long of ['x {m} y '.repeat(50_000), '{m} a\n'.repeat(50_000), '{m}'.repeat(300_000), `${' '.repeat(300_000)}{m}`, '](https://a('.repeat(30_000) + M, 'https://a/{m}'.repeat(30_000)]) {
    const start = performance.now();
    clean(long);
    assert.ok(performance.now() - start < 5000, long.slice(0, 20));
  }
});

test('a form: texts change, secrets and addresses do not', () => {
  const form = { title: 'a{m}b', password: 'a{m}b &mdash;', email: 'a{m}b@x.example', verifier: '{m}', list: [{ url: 'https://a.example/{m}', name: '{m}x' }], n: 5, none: null, off: undefined };
  const input = JSON.parse(real(JSON.stringify(form)));
  assert.deepEqual(cleanTexts(input), { ...input, title: 'a, b', list: [{ url: input.list[0].url, name: 'x' }] });
  assert.equal(cleanTexts(M), M, 'a value on its own');
  let deep: unknown = M;
  for (let i = 0; i < 50_000; i++) deep = [deep];
  cleanTexts(deep);
});

test('a password with an em dash keeps working', async () => {
  const password = real('my{m}secret &mdash; {m}');
  const email = 'dash-password@local.test';
  await new Caller(server).call('POST', '/api/session/sign-up', { email, password, displayName: real('Anna {m} Maria') });
  await new Caller(server).call('POST', '/api/session/sign-in', { email, password });
  const person = new Caller(server);
  assert.equal((await person.send('POST', '/api/session/sign-in', { email, password: withoutDashes(password) })).status, 401);
  await person.call('POST', '/api/session/sign-in', { email, password });
  assert.equal((await person.call('GET', '/api/session')).user.displayName, 'Anna, Maria');
  await person.call('POST', '/api/session/delete-account', { password });
});

const article = (over: object = {}) => ({
  kind: 'news', topic: 'markets', title: 'An article', summary: 'In short.', keyPoints: [], body: 'Some text.', imageUrl: null, imageAlt: '', imageCredit: '', sources: [{ name: 'S', url: null }],
  level: null, writerId: null, videoId: null, termIds: [], figureIds: [], isSample: false, visibility: 'public', ...over });

test('what is saved, also in a field that is full', async () => {
  const full = (length: number) => `a${M}b${'x'.repeat(length - 3)}`;
  const made = await admin.call('POST', '/api/admin/articles', article({ title: full(200), body: real('One {m} two.'), sources: [{ name: real('A {m} B'), url: real('https://a.example/{m}') }] }));
  const { rows: [row] } = await server.db.query('select title, body, sources from content where id = $1', [made.id]);
  assert.deepEqual([row.title.length, row.title.slice(0, 3), row.body, row.sources], [200, 'a-b', 'One, two.', [{ name: 'A, B', url: real('https://a.example/{m}') }]]);
  assert.equal((await admin.send('POST', '/api/admin/articles', article({ title: full(201) }))).data.message, 'The title can have at most 200 characters.');

  assert.equal((await admin.comment(made.id, full(2000))).body.length, 2000);
  assert.equal((await admin.comment(made.id, real('Good {m} very'))).body, 'Good, very');
  assert.equal((await admin.send('POST', `/api/content/${made.id}/comments`, { body: 'x'.repeat(2001) })).data.message, 'Comments must be between 1 and 2000 characters.');
  const [comment] = (await admin.comments(made.id)).items;
  assert.equal((await admin.send('POST', `/api/comments/${comment.id}/reports`, { reason: 'x'.repeat(501) })).data.message, 'Please give a reason of up to 500 characters.');
  const name = (length: number) => visitor.send('POST', '/api/session/sign-up', { email: 'x', password: 'x', displayName: full(length) });
  assert.match((await name(50)).data.message, /valid email/);
  assert.match((await name(51)).data.message, /between 1 and 50/);
});

test('what was saved before the rule leaves without them, everywhere', async () => {
  const old = real('Zebra {m} money&mdash;kept');
  const made = await admin.call('POST', '/api/admin/articles', article({ title: 'Old' }));
  const video = await admin.create(youtubeInput());
  await admin.comment(made.id, 'x');
  await server.db.query('update content set title = $1, summary = $1, body = $1, key_points = array[$1], seo_title = $1, seo_description = $1, image_url = $2 where id = $3', [old, real('https://a.example/{m}.jpg'), made.id]);
  await server.db.query('update content set title = $1, synopsis = $1, transcript = $1 where id = $2', [old, video.id]);
  await server.db.query('update comments set body = $1, author_name = $2', [old, real('A {m} B')]);
  await server.db.query(`update topics set intro = $1 where slug = 'markets'`, [old]);
  const answers: string[] = [];
  for (const path of [`articles/${made.id}`, 'articles', `content/${video.id}`, 'content', `content/${made.id}/comments`, 'homepage', 'topics/markets', 'sitemap', 'search?q=zebra&scope=all', `search?q=${encodeURIComponent(real('zebra {m} money'))}&scope=all`]) {
    const { status, headers, data } = await visitor.send('GET', `/api/${path}`);
    assert.deepEqual([status, headers.get('content-type')], [200, 'application/json; charset=utf-8'], path);
    answers.push(JSON.stringify(data));
  }
  for (const text of answers) assert.ok(!/\u2014|&mdash;/.test(text.replaceAll(real('https://a.example/{m}.jpg'), '')), text.slice(0, 300));
  const shown = JSON.parse(answers[0]!);
  assert.deepEqual([shown.title, shown.body, shown.seoTitle, shown.imageUrl], ['Zebra, money, kept', 'Zebra, money, kept', 'Zebra, money, kept', real('https://a.example/{m}.jpg')]);
  assert.ok(answers[8]!.includes('Zebra, money') && answers[9]!.includes('Zebra, money'));
  // Errors and the pages of the API itself.
  await admin.call('POST', '/api/admin/prices/items', { kind: 'share', name: 'Twin', code: '', unit: 'birr', decimals: 2, onHome: false, visible: true });
  await server.db.query(`update price_items set name = $1 where name = 'Twin'`, [old]);
  const refused = await admin.send('POST', '/api/admin/prices/items', { kind: 'share', name: 'Other', code: '', unit: 'birr', decimals: 2, onHome: false, visible: true, price: { value: 1, asOf: '2020-01-01', sourceName: '' } });
  assert.ok(!JSON.stringify(refused.data).includes(M));
  assert.equal(escapeHtml(old), 'Zebra, money, kept');
  assert.equal(typeof sendPage, 'function');
});

test('videos that the import brings', () => {
  const channel = 'UC1234567890123456789012';
  const [video] = readFeed(feedXml([{ id: 'abcdefghijk', title: real('Coffee {m} the exports'), description: real('{m} One\n{m} Two https://a.example/x'), channel }]), channel);
  assert.deepEqual([video!.title, video!.description], ['Coffee, the exports', '- One\n- Two https://a.example/x']);
});

test('drafts: told not to, cleaned anyway, and still compared with the sources', async () => {
  for (const mark of ['U+2014', 'U+2013']) assert.ok(DRAFT_SYSTEM.includes(mark));
  for (const text of [DRAFT_SYSTEM, PICK_SYSTEM]) assert.ok(!/[\u2013\u2014\u2015]/.test(text));
  const source = { name: 'The Paper', url: 'https://paper.example/a', title: 'A report', published: null,
    text: real('The minister said: "We kept money {m} a lot of money {m} for hard times." Growth was 10{m}20 percent {n} a record.') };
  const write = async (quote: string, inText: string) => {
    const answer = draftAnswerOf({
      title: real('A change {n} it is coming'), summary: real('Growth was 10{m}20 percent {m} says the paper.'), seoTitle: real('{m} Growth'), fiveLine: real('Growth {m} a lot'), placeReason: real('Big {m} news'),
      body: goodBody('The Paper', `The minister said "${real(inText)}". **Growth** ${M} a record ${real('{n}')} came.`),
      facts: [{ statement: real('Money {m} was kept'), source: 0, quote: real(quote) }] });
    return (await writeDraft({ answer: async () => answer as never }, [source], { videos: [], terms: [], figures: [] }, new AbortController().signal, async () => {}))!;
  };
  for (const words of ['We kept money {m} a lot of money {m} for hard times', 'We kept money, a lot of money, for hard times']) {
    const { article: a, notes } = await write(words, words);
    assert.deepEqual([notes.warnings.filter((w) => !w.startsWith('Only one source')), notes.facts[0]!.confirmed], [[], true], words);
    assert.ok(!/[\u2014\u2015]|\s\u2013\s/.test(JSON.stringify([a, notes])));
    assert.deepEqual([a.title, a.summary, a.seoTitle, notes.fiveLine, notes.facts[0]!.quote], ['A change, it is coming', 'Growth was 10-20 percent, says the paper.', 'Growth', 'Growth, a lot', 'We kept money, a lot of money, for hard times']);
    assert.ok(a.body.includes('**Growth**, a record, came.'));
  }
  const { notes } = await write('We lost money, a lot of money, in hard times', 'We lost money, a lot of money, in hard times');
  assert.equal(notes.facts[0]!.confirmed, false);
  assert.ok(notes.warnings.some((w) => /quotation is in no source/.test(w)));
});

test('no em dash in the texts of this server itself', () => {
  // These know the sign because they read or remove it.
  const allowed = ['src/dashes.ts', 'src/newsroom/checks.ts', 'src/newsroom/html.ts', 'src/newsroom/prompts.ts', 'src/prices/cards.ts', 'src/prices/find.ts', 'src/prices/page.ts', 'src/search.ts'];
  const root = new URL('../', import.meta.url);
  const files = ['src', 'migrations', 'test'].flatMap((folder) => readdirSync(new URL(`${folder}/`, root), { recursive: true, encoding: 'utf8' }).map((name) => `${folder}/${name.replaceAll('\\', '/')}`))
    .filter((name) => /\.(?:ts|sql|json|md)$/.test(name));
  assert.ok(files.length > 80);
  const found = files.flatMap((name) => {
    const text = readFileSync(new URL(name, root), 'utf8');
    const written = /[\u2014\u2015]/.test(text);
    const named = !allowed.includes(name) && !name.startsWith('test/') && /\\u201[45]|\\u\{201[45]\}|\\x\{201[45]\}|U&'|&mdash;|&horbar;|&#0*821[23];|&#x0*201[45];|chr\(821[23]\)|fromCharCode\((?:821[23]|0x201[45])/i.test(text);
    return written || named ? [name] : [];
  });
  assert.deepEqual(found, []);
});
