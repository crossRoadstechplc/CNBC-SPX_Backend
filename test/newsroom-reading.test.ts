// Reading other websites: the guard, their rules, feeds and pages. No database and no internet.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { copiedPassages, inventedQuotes, isInSource, onlySourceLinks, unknownNumbers, type Source } from '../src/newsroom/checks.ts';
import { feedLinks, headlineLinks, readFeed, readStory, storyAddress, textOf } from '../src/newsroom/html.ts';
import { createNewsroom } from '../src/newsroom/newsroom.ts';
import { lookAt } from '../src/newsroom/outlets.ts';
import { mayRead, parseRobots } from '../src/newsroom/robots.ts';
import { checkAddress, createTransport, createWeb, isPublicAddress, Problem, type WebOptions } from '../src/newsroom/web.ts';
import { fakeInternet } from './fake-outlets.ts';

const signal = () => AbortSignal.timeout(20_000);
const problem = (run: Promise<unknown>, message: RegExp, refused?: boolean) => assert.rejects(run, (e: any) => {
  assert.ok(e instanceof Problem, String(e?.stack));
  assert.match(e.message, message);
  if (refused !== undefined) assert.equal(e.refused, refused);
  return true;
});
const quick = (net: ReturnType<typeof fakeInternet>, options: WebOptions = {}) => createWeb({ transport: net.transport, pauseMs: 0, ...options });

test('only addresses of the public internet count as public', () => {
  for (const a of ['93.184.216.34', '1.1.1.1', '172.32.0.1', '2606:4700::1111', '2a00:1450:4001::1']) assert.equal(isPublicAddress(a), true, a);
  for (const a of ['127.0.0.1', '127.9.9.9', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '198.18.0.1', '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1', '::ffff:93.184.216.34', '64:ff9b::7f00:1', '2002:7f00:1::', '2001::1',
    '2001:db8::1', 'localhost', '']) assert.equal(isPublicAddress(a), false, a);
});

test('addresses that are not an ordinary https website are refused', () => {
  for (const a of ['http://a.example/', 'ftp://a.example/', 'file:///etc/passwd', 'https://a.example:8443/', 'https://u:p@a.example/', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/',
    'https://[::1]/', 'https://localhost/', 'https://localhost./', 'https://db.internal/', 'https://metadata.google.internal/', 'https://x.local/', 'https://intranet/', 'nope', '', 'javascript:alert(1)']) {
    assert.throws(() => checkAddress(a), Problem, a);
  }
  assert.equal(checkAddress('https://a.example:443/x#y').href, 'https://a.example/x');
});

test('a name that leads to a private address is never connected to, also when it changes between two looks', async () => {
  let connections = 0;
  const inside = createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((resolve) => inside.listen(443, '127.0.0.1', resolve).on('error', () => inside.listen(0, '127.0.0.1', resolve)));
  assert.ok((inside.address() as AddressInfo).port);
  const looks: string[] = [];
  const answers = [['127.0.0.1'], ['93.184.216.34', '10.0.0.1'], ['::1'], []];
  const transport = createTransport((host, _options, done) => {
    looks.push(host);
    done(null, answers.shift()!.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  });
  for (let i = 0; i < 4; i++) await problem(createWeb({ transport, pauseMs: 0 })('https://rebind.example/', signal()), /not belong to a website on the public internet/);
  assert.deepEqual([connections, looks.length, looks[0]], [0, 4, 'rebind.example'], 'each connection has one look of its own, and it is the one that is checked');
  inside.close();
});

test('redirects are followed a few times, and each target is checked again', async () => {
  const net = fakeInternet();
  net.pages.set('https://a.example/', { status: 301, location: 'https://www.a.example/x' });
  net.pages.set('https://www.a.example/x', { status: 302, location: '/y' });
  net.pages.set('https://www.a.example/y', { body: 'here' });
  assert.deepEqual([(await quick(net)('https://a.example/', signal())).url.href, (await quick(net)('https://a.example/', signal())).text], ['https://www.a.example/y', 'here']);
  for (const [location, message] of [['http://a.example/', /https/], ['https://127.0.0.1/', /public internet/], ['https://169.254.169.254/latest/meta-data', /public internet/], ['https://a.example:22/', /port/], ['https://loop.example/', /circles/]] as const) {
    net.pages.set('https://loop.example/', { status: 302, location });
    await problem(quick(net)('https://loop.example/', signal()), message);
  }
  // The rules of the website at the end count too.
  net.pages.set('https://b.example/robots.txt', { body: 'User-agent: *\nDisallow: /' });
  net.pages.set('https://loop.example/', { status: 302, location: 'https://b.example/z' });
  await problem(quick(net)('https://loop.example/', signal()), /robots\.txt/, true);
  assert.ok(!net.calls.includes('https://b.example/z'));
});

test('limits on size and time, and what a refusal is called', async () => {
  const net = fakeInternet();
  net.pages.set('https://a.example/big', { body: new Uint8Array(4 * 1024 * 1024) });
  net.pages.set('https://a.example/slow', { hang: true });
  await problem(quick(net)('https://a.example/big', signal()), /far more/);
  await problem(quick(net, { timeoutMs: 50 })('https://a.example/slow', signal()), /in time/);
  for (const [status, message, refused] of [[401, /refuses .* \(401\)/, true], [402, /402/, true], [403, /refuses/, true], [429, /left alone/, true], [404, /not found/, false], [503, /error \(503\)/, false]] as const) {
    net.pages.set('https://a.example/s', { status, body: 'secret detail' });
    await problem(quick(net)('https://a.example/s', signal()), message, refused);
  }
  net.pages.set('https://c.example/robots.txt', { status: 503 });
  await problem(quick(net)('https://c.example/', signal()), /robots\.txt\) could not be read/);
  // One look at the rules for each website, and a pause between requests.
  net.calls.length = 0;
  net.pages.set('https://a.example/', { body: 'x' });
  const web = quick(net, { pauseMs: 60 });
  const started = Date.now();
  await Promise.all([web('https://a.example/', signal()), web('https://a.example/', signal())]);
  assert.deepEqual([net.calls.filter((c) => c.endsWith('robots.txt')).length, net.calls.length, Date.now() - started >= 110], [1, 3, true]);
});

test('robots.txt', () => {
  const may = (text: string, path: string) => mayRead(parseRobots(text), path) === null;
  const wordpress = 'User-agent: *\r\nDisallow: /wp-admin/\r\nAllow: /wp-admin/admin-ajax.php\r\n\r\nSitemap: https://a.example/s.xml';
  assert.deepEqual([may(wordpress, '/feed/'), may(wordpress, '/wp-admin/x'), may(wordpress, '/wp-admin/admin-ajax.php'), may('', '/')], [true, false, true, true]);
  assert.equal(may('User-agent: *\nDisallow:', '/x'), true);
  assert.equal(may('User-agent: GPTBot\nDisallow: /', '/x'), true, 'a rule for others');
  assert.equal(may('User-agent: GPTBot\nUser-agent: NewsReader/1.0\nDisallow: /', '/x'), false);
  assert.equal(may('User-agent: *\nDisallow: /\n\nUser-agent: newsreader\nAllow: /', '/x'), true, 'our own group wins');
  assert.equal(may('user-AGENT : *\n disallow : /a*/b$ # why', '/a/1/b'), false);
  assert.deepEqual([may('User-agent: *\nDisallow: /a*/b$', '/a/1/b/c'), may('User-agent: *\nDisallow: /*.zip$', '/x.zip'), may('User-agent: *\nDisallow: /*.zip$', '/x.zip?y')], [true, false, true]);
  // As Cloudflare writes it, with the words also in a comment.
  assert.equal(may('# ai-input=no means\nUser-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\nAllow: /', '/'), true);
  assert.equal(may('User-agent: *\nContent-Signal: search=yes, ai-input=no\nAllow: /', '/'), false);
  assert.equal(may('Content-Signal: ai-input=no\nUser-agent: *\nAllow: /', '/'), false);
  assert.equal(parseRobots('User-agent: *\nCrawl-delay: 5').delayMs, 5000);
  const started = Date.now();
  may(`User-agent: *\nDisallow: /${'*a'.repeat(240)}$`, `/${'a'.repeat(5000)}b`);
  assert.ok(Date.now() - started < 500);
});

test('feeds: RSS, Atom, odd entries and hostile input', () => {
  const base = new URL('https://a.example/feed/');
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Site</title><link>https://a.example</link><items></items>
    <item><title>Banks &#038; <![CDATA[<b>bonds</b> &#8217;26]]></title><link>http://a.example/one/?utm_source=rss&#038;utm_medium=rss&amp;id=7#top</link><pubDate>Tue, 22 Dec 2026 12:23:39 +0000</pubDate>
      <media:description>no</media:description><description><![CDATA[<img src="x>y">Short &hellip;]]></description>
      <content:encoded><![CDATA[<figure>Picture</figure><p>First <em>one</em>&nbsp;here.</p><script>bad()</script><p>Second</p><p>The post Banks appeared first on Site.</p>]]></content:encoded></item>
    <item><title>No link</title></item><item><title></title><link>https://a.example/two</link></item><item><title>Bad</title><link>javascript:alert(1)</link></item>
    <item><title>Undated</title><link>/three</link><pubDate>soon</pubDate></item><item><title>Twice</title><link>/three</link></item><item><title>cut off`;
  assert.deepEqual(readFeed(xml, base), [
    { url: 'https://a.example/one/?id=7', title: 'Banks & bonds \u201926', text: 'First one here.\n\nSecond', published: Date.UTC(2026, 11, 22, 12, 23, 39) },
    { url: 'https://a.example/three', title: 'Undated', text: '', published: null }]);
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">A &amp;amp; B</title><link rel="self" href="https://a.example/no"/><link href="https://a.example/yes"/>
    <updated>2026-12-22T00:00:00Z</updated><published>2026-12-21T00:00:00Z</published><summary>Sum</summary></entry></feed>`;
  assert.deepEqual(readFeed(atom, base), [{ url: 'https://a.example/yes', title: 'A & B', text: 'Sum', published: Date.UTC(2026, 11, 21) }]);
  assert.equal(readFeed('<!doctype html><html><body>Hello</body></html>', base), null);
  assert.deepEqual([storyAddress('https://a.example/x"onclick', base), storyAddress('https://u:p@a.example/', base), storyAddress(`/${'x'.repeat(1100)}`, base)], ['https://a.example/x%22onclick', null, null]);

  const started = Date.now();
  for (const bad of ['<item>'.repeat(400_000), `<rss>${'<item><link '.repeat(200_000)}`, `<rss>${'<item><title><![CDATA['.repeat(100_000)}`]) readFeed(bad, base);
  for (const bad of ['<p '.repeat(500_000), '<script>'.repeat(300_000), '<nav>'.repeat(400_000), '<a href="'.repeat(200_000), '<!--'.repeat(500_000), '<'.repeat(1_000_000), `<p>${'x'.repeat(50)}`.repeat(50_000), '\u0130<p>x</p>', '']) {
    textOf(bad);
    readStory(bad);
    headlineLinks(bad, base);
    feedLinks(bad, base);
  }
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
});

const long = (word: string, times = 30) => `${word} `.repeat(times).trim();
test('the story on a page: structured data, <article>, <main>, or the closest paragraphs', () => {
  const p = (word: string, n = 8) => Array.from({ length: n }, (_, i) => `<p class="x">${long(word)} ${i}.</p>`).join('\n');
  const chrome = (inner: string) => `<html><head><meta property="article:published_time" content="2026-12-20T03:00:00Z"></head><body><nav><p>${long('menu', 200)}</p></nav>${inner}<footer><p>${long('foot', 200)}</p></footer></body></html>`;
  assert.match(readStory(chrome(`<article><p>${long('teaser', 10)}</p></article><article>${p('story')}<aside><p>${long('advert')}</p></aside></article>`)).text, /^story [^]*7\.$/);
  assert.match(readStory(chrome(`<main>${p('story')}</main><article><p>${long('teaser')}</p></article>`)).text, /^story/);
  // As Addis Fortune: small articles in the margin only, and the story in plain divs.
  const plain = readStory(chrome(`<div>${p('story')}</div>${'<div class="empty"></div>'.repeat(100)}<article><p>${long('teaser')}</p></article><p>${long('other')}</p>`));
  assert.ok(plain.text.startsWith('story') && !/teaser|other|menu|foot/.test(plain.text));
  assert.equal(plain.published, Date.UTC(2026, 11, 20, 3));
  const ld = (o: object) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
  const structured = readStory(chrome(ld({ '@graph': [{ '@type': 'WebPage' }, { '@type': ['NewsArticle'], articleBody: long('body', 200), datePublished: '2026-12-22' }] }) + `<main>${p('story')}</main>`));
  assert.match(structured.text, /^body/);
  assert.equal(readStory(chrome(ld({ '@type': 'NewsArticle', isAccessibleForFree: 'False' }))).forSubscribers, true);
  assert.equal(readStory(chrome('<script type="application/ld+json">{broken</script><p>Too short to be a story at all.</p>')).text, '');
});

test('finding out how an outlet can be read', async () => {
  const net = fakeInternet();
  const item = (path: string) => ({ path, title: 'A headline of a story', text: 'Text' });
  const look = (address: string) => lookAt(quick(net), address, signal());
  // The feed that the page names, not the one for comments; the section's before the website's.
  net.pages.set('https://a.example/business', { body: `<link rel="alternate" type="application/rss+xml" title="Comments Feed" href="/comments/feed/">
    <link rel='alternate' type='application/rss+xml' href='/all.xml'><link rel="alternate" type="application/rss+xml" href="/business/rss"><link rel="alternate" type="text/html" href="/am">` });
  net.feed('https://a.example', [item('/w')]);
  net.pages.set('https://a.example/business/rss', { ...net.pages.get('https://a.example/feed/') });
  assert.deepEqual([(await look('https://a.example/business')).feedUrl, (await look('https://a.example/feed/')).readBy], ['https://a.example/business/rss', 'feed']);
  net.pages.set('https://a.example/business', { body: '<p>Nothing named</p>' });
  assert.equal((await look('https://a.example/business')).feedUrl, 'https://a.example/feed/');
  // Fana: another domain after a redirect. Stories elsewhere are not the outlet's.
  net.pages.set('https://old.example/english', { status: 301, location: 'https://new.example/english/' });
  net.pages.set('https://new.example/english/', { body: 'x' });
  net.feed('https://new.example/english', [item('/n')]);
  net.pages.get('https://new.example/english/feed/')!.body = String(net.pages.get('https://new.example/english/feed/')!.body).replace('</channel>', '<item><title>Elsewhere</title><link>https://evil.example/x</link></item></channel>');
  assert.deepEqual((await look('https://old.example/english')).entries.map((e) => e.url), ['https://new.example/english/n']);
  // No feed: links with real headlines on the same website.
  const links = ['/news/one', '/news/two', 'https://www.b.example/news/three'].map((h, i) => `<h2><a href="${h}"><span>Ethiopia opens market</span> number ${i} today</a></h2>`).join('');
  net.pages.set('https://b.example/', { body: `<nav><a href="/category/x">All of our many business stories</a></nav>${links}<a href="https://other.example/x">A headline on some other website</a><a href="/about-us">About us</a><a href="/doc.pdf">The annual report of our company</a>` });
  const page = await look('https://b.example/');
  assert.deepEqual([page.readBy, page.entries.map((e) => e.url), page.entries[0]!.title], ['page', ['https://b.example/news/one', 'https://b.example/news/two', 'https://www.b.example/news/three'], 'Ethiopia opens market number 0 today']);
  net.pages.set('https://c.example/', { body: '<p>Hello</p>' });
  await problem(look('https://c.example/'), /No news feed and no list of stories/);
  await problem(look('https://d.example/'), /not found/);
  net.pages.set('https://e.example/', { status: 403 });
  net.calls.length = 0;
  await problem(look('https://e.example/'), /refuses/);
  assert.equal(net.calls.length, 2, 'a website that says no is asked nothing more');
});

test('the checks that compare a draft with its sources', () => {
  const s: Source = { name: 'S', url: 'https://a.example/s', title: 'Banks need 15 billion', published: Date.UTC(2026, 11, 22),
    text: 'The bank\u2019s capital rose to 1,250.50 million birr, \u201Ca very good year for all of us,\u201D said Sara Bekele. Five banks agreed on the plan that would take effect in the first month of the coming year.' };
  assert.deepEqual(['The bank\'s capital  rose to', '"a very good year for all of us"', 'five banks AGREED on the plan...'].map((q) => isInSource(q, s)), [true, true, true]);
  assert.deepEqual(['banks agreed', '', 'Six banks agreed on the plan'].map((q) => isInSource(q, s)), [false, false, false]);
  assert.deepEqual(unknownNumbers('15 billion, 1250.5, 5 banks, 22 December 2026, 21 December', [s]), []);
  assert.deepEqual(unknownNumbers('17 banks and 1,251 birr, 3.5%', [s]), ['17', '1,251', '3.5']);
  assert.deepEqual(copiedPassages('He says five banks agreed on the plan that would take effect in the first month, he adds.', [s]), ['five banks agreed on the plan that would take effect in the first month']);
  assert.deepEqual(copiedPassages('Five banks agreed on a plan. It would take effect in the first month of next year.', [s]), []);
  assert.deepEqual(inventedQuotes('She said "a very good year for all" and "we will double our profit".\nThe "new plan" came.', [s]), ['we will double our profit']);
  const urls = ['https://a.example/s'];
  assert.equal(onlySourceLinks('See [the report](https://a.example/s/), [win](https://evil.example/a(b)c), [x](javascript:alert(1)), [y]( http://q.example ) https://evil.example/z www.evil.example/q', urls).trim(),
    'See [the report](https://a.example/s), win, x, y');
});

test('stand-ins are impossible in production', () => {
  const live = { production: true, geminiApiKey: null, aiModel: 'm' };
  assert.throws(() => createNewsroom(live, null as any, { web: { transport: fakeInternet().transport } }), /only for tests/);
  assert.throws(() => createNewsroom(live, null as any, { ai: { answer: async () => ({}) as any } }), /only for tests/);
});
