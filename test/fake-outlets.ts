// A stand-in for the internet, for the newsroom: a few websites in memory. Nothing leaves this computer.
import type { Answer, Transport } from '../src/newsroom/web.ts';

export interface FakePage { status?: number; type?: string; location?: string; body?: string | Uint8Array; hang?: boolean }
export interface FakeStory { path: string; title: string; text?: string; description?: string; date?: Date | null }

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
/** As WordPress writes it. */
export const rss = (site: string, stories: FakeStory[]) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"
	xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
	<title>Outlet</title><atom:link href="${site}/feed/" rel="self" type="application/rss+xml" /><link>${site}</link>
${stories.map((s) => `	<item>
		<title>${escape(s.title)}</title>
		<link>${site}${s.path}</link>
		${s.date === null ? '' : `<pubDate>${(s.date ?? new Date()).toUTCString()}</pubDate>`}
		<description><![CDATA[${s.description ?? ''}]]></description>
		${s.text ? `<content:encoded><![CDATA[${s.text.split('\n\n').map((p) => `<p>${escape(p)}</p>`).join('\n')}]]></content:encoded>` : ''}
	</item>`).join('\n')}
</channel></rss>`;

export function fakeInternet() {
  const pages = new Map<string, FakePage>();
  const calls: string[] = [];
  const transport: Transport = async (url, signal): Promise<Answer> => {
    calls.push(url.href);
    // A website without rules for readers, unless a test gives it some.
    const page = pages.get(url.href) ?? { status: 404, body: 'Not found' };
    if (page.hang) await new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    const body = typeof page.body === 'string' ? Buffer.from(page.body) : page.body ?? new Uint8Array();
    return {
      status: page.status ?? 200, headers: { 'content-type': page.type ?? 'text/html; charset=utf-8', ...(page.location ? { location: page.location } : {}) },
      body: (async function* () { for (let i = 0; i < body.length; i += 65_536) yield body.subarray(i, i + 65_536); })(),
    };
  };
  return { pages, calls, transport, feed: (site: string, stories: FakeStory[]) => pages.set(`${site}/feed/`, { type: 'application/rss+xml', body: rss(site, stories) }) };
}
