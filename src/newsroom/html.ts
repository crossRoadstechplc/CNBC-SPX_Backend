// Reads feeds and web pages without a browser. Outlets write these texts, so nothing here may become slow or fail on odd input:
// every function goes through the text once, from left to right.

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C',
  rdquo: '\u201D', hellip: '\u2026', bull: '\u2022', middot: '\u00B7', pound: '\u00A3', euro: '\u20AC', cent: '\u00A2', copy: '\u00A9', reg: '\u00AE',
  trade: '\u2122', deg: '\u00B0', times: '\u00D7', frac12: '\u00BD', eacute: '\u00E9', laquo: '\u00AB', raquo: '\u00BB', shy: '', zwnj: '', zwj: '',
};
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,8}));/gi, (whole, dec, hex, name) => {
    if (name) return NAMED[name] ?? NAMED[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\uFFFD' : String.fromCodePoint(code);
  });
}

/** One line of plain text, without control characters. */
export const oneLine = (text: string, max = 10_000) => text.replace(/[\p{Cc}\p{Zs}\u200B\uFEFF]+/gu, ' ').trim().slice(0, max).trim();

interface Tag { name: string; close: boolean; attributes: string; start: number; end: number }
type Token = { text: string } | Tag;

/** The contents of these are not text for people. */
const RAW = new Set(['script', 'style', 'textarea', 'title', 'template', 'noscript', 'svg', 'iframe', 'xmp']);

export function* tokens(html: string): Generator<Token> {
  // Not toLowerCase() on everything: for a few letters that changes the length, and with it every position.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) break;
    if (open > at) yield { text: html.slice(at, open) };
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    const name = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(open, open + 30));
    if (!name) {
      // Also <!doctype ...> and <?xml ...?>.
      const end = /^<[!?]/.test(html.slice(open, open + 2)) ? html.indexOf('>', open) : open;
      if (end < 0) return;
      if (end === open) yield { text: '<' };
      at = end + 1;
      continue;
    }
    // The end of the tag, past quoted values that contain >.
    let end = open + name[0].length;
    let quote = '';
    for (; end < html.length; end++) {
      const c = html[end]!;
      if (quote) { if (c === quote) quote = ''; } else if (c === '>') break;
      else if ((c === '"' || c === "'") && html[end - 1] === '=') quote = c;
    }
    if (end >= html.length) return;
    const tag: Tag = { name: name[2]!, close: name[1] === '/', attributes: html.slice(open + name[0].length, Math.min(end, open + 4000)), start: open, end: end + 1 };
    at = end + 1;
    if (!tag.close && RAW.has(tag.name) && !tag.attributes.endsWith('/')) {
      const stop = lower.indexOf(`</${tag.name}`, at);
      if (stop < 0) return;
      yield tag;
      if (tag.name === 'script') yield { text: html.slice(at, stop) };
      const past = html.indexOf('>', stop);
      if (past < 0) return;
      yield { ...tag, close: true, start: stop, end: past + 1 };
      at = past + 1;
      continue;
    }
    yield tag;
  }
  if (at < html.length) yield { text: html.slice(at) };
}

function attribute(tag: Tag, name: string): string {
  const match = new RegExp(`(?:^|[\\s"'/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag.attributes);
  return decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

const BLOCKS = new Set(['p', 'div', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'section', 'article', 'main', 'table', 'tr', 'td', 'br', 'hr', 'pre']);
/** Parts of a page that are not the story. */
const ASIDE = new Set(['nav', 'aside', 'footer', 'form', 'figure', 'button', 'select']);

/** The readable text of a piece of HTML, with an empty line between paragraphs. */
export function textOf(html: string): string {
  const out: string[] = [];
  let line = '';
  const flush = () => {
    const clean = oneLine(decodeEntities(line), 20_000);
    // The line that WordPress puts under every story in a feed.
    if (clean && !/^The post .* (first )?appeared (first )?on /i.test(clean)) out.push(clean);
    line = '';
  };
  const skipping: string[] = [];
  for (const token of tokens(html)) {
    if ('text' in token) {
      if (!skipping.length) line += token.text;
    } else if (ASIDE.has(token.name) || token.name === 'script') {
      if (!token.close) skipping.push(token.name);
      else if (skipping.at(-1) === token.name) skipping.pop();
      flush();
    } else if (BLOCKS.has(token.name)) flush();
  }
  flush();
  return out.join('\n\n');
}

// ---------------------------------------------------------------- feeds

export interface Entry {
  url: string;
  title: string;
  /** The longest text in the feed. Can be a few words only. */
  text: string;
  /** Milliseconds; null when the feed does not say. */
  published: number | null;
}

/** The first element with one of these names, as text. CDATA and entities are undone once. */
function element(xml: string, ...names: string[]): string {
  for (const name of names) {
    let at = 0;
    let open = -1;
    while ((open = xml.indexOf(`<${name}`, at)) >= 0) {
      at = open + name.length + 1;
      if (/[\s>/]/.test(xml[at] ?? '')) break;
    }
    if (open < 0) continue;
    const start = xml.indexOf('>', open);
    if (start < 0 || xml[start - 1] === '/') continue;
    const end = xml.indexOf(`</${name}>`, start);
    if (end < 0) continue;
    const inner = xml.slice(start + 1, end);
    let out = '';
    for (let i = 0; i < inner.length;) {
      const cdata = inner.indexOf('<![CDATA[', i);
      if (cdata < 0) { out += decodeEntities(inner.slice(i)); break; }
      out += decodeEntities(inner.slice(i, cdata));
      const stop = inner.indexOf(']]>', cdata);
      out += inner.slice(cdata + 9, stop < 0 ? undefined : stop);
      if (stop < 0) break;
      i = stop + 3;
    }
    if (out.trim()) return out;
  }
  return '';
}

const time = (value: string) => {
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) && ms > Date.UTC(1990, 0, 1) ? ms : null;
};

/** RSS and Atom. Null when it is neither. Entries that make no sense are left out. */
export function readFeed(xml: string, base: URL): Entry[] | null {
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 5000))) return null;
  const kind = xml.includes('<item') ? 'item' : 'entry';
  const entries: Entry[] = [];
  let at = 0;
  while (entries.length < 50) {
    const open = xml.indexOf(`<${kind}`, at);
    if (open < 0) break;
    at = open + kind.length + 1;
    if (!/[\s>]/.test(xml[at] ?? '')) continue; // <items>
    const end = xml.indexOf(`</${kind}>`, at);
    if (end < 0) break;
    const part = xml.slice(at, end);
    at = end;
    let link = element(part, 'link').trim();
    if (!link) {
      for (const token of tokens(part)) {
        if ('text' in token || token.name !== 'link' || !['', 'alternate'].includes(attribute(token, 'rel'))) continue;
        link = attribute(token, 'href');
        if (link) break;
      }
    }
    const url = storyAddress(link, base);
    const title = oneLine(textOf(element(part, 'title')).replace(/\n+/g, ' '), 300);
    if (!url || !title || entries.some((e) => e.url === url)) continue;
    const texts = [element(part, 'content:encoded'), element(part, 'content'), element(part, 'description', 'summary')].map(textOf);
    entries.push({ url, title, text: texts.reduce((a, b) => (b.length > a.length ? b : a)), published: time(element(part, 'pubDate', 'published', 'dc:date', 'updated')) });
  }
  return entries;
}

/** The address of a story without what only counts visitors, so that one story has one address. Null when it cannot be used. */
export function storyAddress(value: string, base: URL): string | null {
  if (!value || !URL.canParse(value, base.href)) return null;
  const url = new URL(value, base);
  if (url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid|mc_cid|mc_eid)$/i.test(name)) url.searchParams.delete(name);
  return url.href.length <= 1000 && !/["'<>\\]/.test(url.href) ? url.href : null;
}

const bare = (host: string) => host.replace(/^www\./, '');
/** The same website, with or without www or another name in front. */
export const sameSite = (a: URL, b: URL) => {
  const [x, y] = [bare(a.hostname), bare(b.hostname)];
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
};

// ---------------------------------------------------------------- pages

/** The feeds that a page names, in its order, without those for comments. */
export function feedLinks(html: string, base: URL): string[] {
  const found: string[] = [];
  for (const token of tokens(html)) {
    if ('text' in token || token.name !== 'link' || !/\balternate\b/i.test(attribute(token, 'rel'))) continue;
    if (!/^application\/(rss|atom)\+xml/i.test(attribute(token, 'type'))) continue;
    const url = storyAddress(attribute(token, 'href'), base);
    if (url && !/comments/i.test(`${url} ${attribute(token, 'title')}`) && !found.includes(url)) found.push(url);
    if (found.length === 10) break;
  }
  return found;
}

/** Links to stories: on the same website, with words that look like a headline. */
export function headlineLinks(html: string, page: URL): Entry[] {
  const best = new Map<string, string>();
  let href = '';
  let words = '';
  const done = () => {
    const url = href && storyAddress(href, page);
    const title = oneLine(decodeEntities(words), 300);
    href = words = '';
    if (!url || title.length < 25 || title.split(' ').length < 4) return;
    const target = new URL(url);
    if (!sameSite(target, page) || target.pathname.length < 2 || target.pathname === page.pathname) return;
    if (/\/(category|tag|tags|author|page|topics?|section|about|contact|login|subscribe|privacy)(\/|$)/i.test(target.pathname)) return;
    if (/\.(pdf|jpe?g|png|gif|webp|mp4|mp3|zip)$/i.test(target.pathname)) return;
    if (title.length > (best.get(url)?.length ?? 0)) best.set(url, title);
  };
  for (const token of tokens(html)) {
    if ('text' in token) { if (href) words += token.text; } else if (token.name === 'a') {
      done();
      if (!token.close) href = attribute(token, 'href');
    } else if (href) words += ' ';
  }
  done();
  return [...best].slice(0, 40).map(([url, title]) => ({ url, title, text: '', published: null }));
}

export interface Story { text: string; published: number | null; forSubscribers: boolean }
const ENOUGH = 600;

/** The text of a story page: from its structured data, or else its longest stretch of paragraphs. */
export function readStory(html: string): Story {
  const story: Story = { text: '', published: null, forSubscribers: false };
  interface Paragraph { text: string; article: number; main: boolean; start: number; end: number }
  const paragraphs: Paragraph[] = [];
  let [article, articles, inArticle, inMain] = [-1, 0, 0, 0];
  let json = false;
  let current: Paragraph | null = null;
  const skipping: string[] = [];
  const flush = (end: number) => {
    if (!current) return;
    const text = oneLine(decodeEntities(current.text), 20_000);
    if (text.length >= 40) paragraphs.push({ ...current, text, end });
    current = null;
  };
  for (const token of tokens(html)) {
    if ('text' in token) {
      if (json) readStructured(token.text, story);
      else if (current && !skipping.length) current.text += token.text;
      continue;
    }
    const { name, close } = token;
    json = name === 'script' && !close && /ld\+json/i.test(attribute(token, 'type'));
    if (name === 'meta' && attribute(token, 'property').toLowerCase() === 'article:published_time') story.published ??= time(attribute(token, 'content'));
    if (ASIDE.has(name)) {
      if (!close) skipping.push(name);
      else if (skipping.at(-1) === name) skipping.pop();
    } else if (name === 'article') {
      flush(token.start);
      if (!close && inArticle++ === 0) article = articles++;
      if (close && inArticle > 0 && --inArticle === 0) article = -1;
    } else if (name === 'main') {
      flush(token.start);
      inMain = Math.max(0, inMain + (close ? -1 : 1));
    } else if (name === 'br') {
      if (current) current.text += ' ';
    } else if (BLOCKS.has(name)) {
      flush(token.start);
      if (name === 'p' && !close && !skipping.length) current = { text: '', article, main: inMain > 0, start: token.start, end: token.end };
    }
  }
  if (story.text.length >= ENOUGH) return story;

  const length = (list: Paragraph[]) => list.reduce((sum, p) => sum + p.text.length, 0);
  const groups = new Map<number, Paragraph[]>();
  // Many pages have neither <article> nor <main> around the story. Its paragraphs still follow each other closely.
  const runs: Paragraph[][] = [];
  for (const p of paragraphs) {
    if (p.article >= 0) {
      if (!groups.has(p.article)) groups.set(p.article, []);
      groups.get(p.article)!.push(p);
    }
    const last = runs.at(-1);
    if (last && p.start - last.at(-1)!.end <= 1500) last.push(p);
    else runs.push([p]);
  }
  const longest = (lists: Paragraph[][]) => lists.reduce((a, b) => (length(b) > length(a) ? b : a), [] as Paragraph[]);
  const found = [longest([...groups.values()]), paragraphs.filter((p) => p.main), longest(runs)].find((list) => length(list) >= ENOUGH) ?? [];
  const text = found.map((p) => p.text).join('\n\n');
  if (text.length > story.text.length) story.text = text;
  return story;
}

/** JSON-LD: schema.org's NewsArticle and its relatives. */
function readStructured(source: string, story: Story) {
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch {
    return;
  }
  const queue: unknown[] = [data];
  for (let seen = 0; queue.length && seen < 500; seen++) {
    const item = queue.shift();
    if (Array.isArray(item)) queue.push(...item.slice(0, 100));
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const values = item as Record<string, unknown>;
    if (/Article|BlogPosting|Report/.test(String(values['@type']))) {
      if (typeof values.articleBody === 'string') {
        const text = textOf(values.articleBody.replace(/\r?\n/g, '<br>'));
        if (text.length > story.text.length) story.text = text;
      }
      if (/^false$/i.test(String(values.isAccessibleForFree))) story.forSubscribers = true;
      if (typeof values.datePublished === 'string') story.published ??= time(values.datePublished);
    }
    queue.push(values['@graph'], values.mainEntity);
  }
}
