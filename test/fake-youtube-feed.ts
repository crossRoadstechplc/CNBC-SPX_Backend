// A stand-in for YouTube's public feed of a channel, on this computer, written the way YouTube wrote it on 2026-12-24.
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';

export const CHANNEL = 'UCU0w9kN8GhATQQnSrPC46SA';
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export interface Entry { id: string; title?: string; description?: string; published?: string; channel?: string }
export const entryXml = ({ id, title = `Video ${id}`, description = `About ${id}`, published = '2026-12-01T00:00:00+00:00', channel = CHANNEL }: Entry) => ` <entry>
  <id>yt:video:${id}</id>
  <yt:videoId>${id}</yt:videoId>
  <yt:channelId>${channel}</yt:channelId>
  <title>${escape(title)}</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=${id}"/>
  <author>
   <name>CNBC Africa - SPX</name>
  </author>
  <published>${published}</published>
  <media:group>
   <media:title>${escape(title)}</media:title>
   ${description ? `<media:description>${escape(description)}</media:description>` : '<media:description/>'}
  </media:group>
 </entry>
`;
/** Entries are given newest first, as YouTube does. Text is put in as it is. */
export const feedXml = (entries: (Entry | string)[]) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <yt:channelId>${CHANNEL.slice(2)}</yt:channelId>
 <title>CNBC Africa - SPX</title>
${entries.map((e) => (typeof e === 'string' ? e : entryXml(e))).join('')}</feed>`;

export async function startFakeYouTubeFeed(port = 0) {
  const fake = { xml: feedXml([]), handler: null as RequestListener | null, calls: 0, url: '', close: () => {} };
  const server = createServer((req, res) => {
    fake.calls++;
    if (fake.handler) return fake.handler(req, res);
    res.setHeader('Content-Type', 'text/xml; charset=UTF-8').end(fake.xml);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feeds/videos.xml`;
  fake.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return fake;
}
