// The only way the newsroom reads other websites. Admins type the addresses and outlets answer with more of them, so none is
// trusted: https only, public internet addresses only, checked at the moment of connecting, with limits on size, time and redirects.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

import { mayRead, parseRobots, type Robots } from './robots.ts';

/** An automatic reader, and nothing about whose. */
export const USER_AGENT = 'NewsReader/1.0';
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 20_000;
const MAX_PAUSE_MS = 60_000;

/** The text is in plain words and safe to show. */
export class Problem extends Error {
  /** The website itself says no, so nothing else is tried there. */
  readonly refused: boolean;
  constructor(message: string, refused = false) {
    super(message);
    this.refused = refused;
  }
}

const NOT_PUBLIC = 'This address does not belong to a website on the public internet.';
const blocked4 = new BlockList();
for (const range of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4']) {
  const [net, bits] = range.split('/');
  blocked4.addSubnet(net!, Number(bits), 'ipv4');
}
// Everything public is in 2000::/3. That leaves out loopback, private, link-local and embedded IPv4 addresses.
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked6.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !blocked4.check(address, 'ipv4');
  return kind === 6 && !address.includes('%') && global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
}

/** Throws unless it is an ordinary https address of a named website. */
export function checkAddress(value: string | URL, base?: URL): URL {
  if (!URL.canParse(String(value), base?.href)) throw new Problem('That is not a complete address.');
  const url = new URL(value, base);
  if (url.protocol !== 'https:') throw new Problem('Only addresses that start with https:// can be read.');
  if (url.username || url.password || url.port) throw new Problem('The address may not contain a login or a port number.');
  const host = url.hostname.replace(/\.$/, '');
  if (host.startsWith('[') || isIP(host) || !host.includes('.') || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)) throw new Problem(NOT_PUBLIC);
  url.hash = '';
  return url;
}

export interface Answer { status: number; headers: Record<string, string | string[] | undefined>; body: AsyncIterable<Uint8Array> }
/** One request, without following redirects. */
export type Transport = (url: URL, signal: AbortSignal) => Promise<Answer>;
type Lookup = (host: string, options: { all: true }, done: (error: Error | null, addresses: LookupAddress[]) => void) => void;

/** The real one. The name is looked up once and the connection goes to exactly the addresses that were checked. */
export function createTransport(lookup: Lookup = dnsLookup): Transport {
  const guarded: RequestOptions['lookup'] = (host, options, done) => lookup(host, { all: true }, (error, addresses) => {
    const fail = (e: Error) => (done as (e: Error) => void)(e);
    if (error) return fail(error);
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) return fail(new Problem(NOT_PUBLIC));
    if (options.all) (done as unknown as (e: null, list: LookupAddress[]) => void)(null, addresses);
    else done(null, addresses[0]!.address, addresses[0]!.family);
  });
  return (url, signal) => new Promise((resolve, reject) => {
    const req = request({
      // A new connection every time, so that no earlier one goes around the check.
      host: url.hostname, port: 443, path: `${url.pathname}${url.search}`, agent: false, lookup: guarded, signal, maxHeaderSize: 32 * 1024,
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html, application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5', 'Accept-Encoding': 'gzip, br' },
    });
    req.on('socket', (socket) => socket.once('secureConnect', () => {
      const address = socket.remoteAddress;
      if (!address || !isPublicAddress(address)) req.destroy(new Problem(NOT_PUBLIC));
    }));
    req.on('error', reject);
    req.on('response', (res) => {
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      const unpack = { gzip: createGunzip, 'x-gzip': createGunzip, br: createBrotliDecompress, deflate: createInflate }[encoding];
      let body: Readable = res;
      if (unpack) {
        body = res.pipe(unpack());
        // pipe() passes on neither failures nor an early end.
        res.on('error', (error) => body.destroy(error));
        body.on('close', () => res.destroy());
      }
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
    });
    req.end();
  });
}

export interface Page { url: URL; type: string; text: string }

export interface WebOptions {
  /** For tests: a stand-in for the internet. No setting can bring one in, and a production server refuses it. */
  transport?: Transport;
  pauseMs?: number;
  timeoutMs?: number;
}

const header = (answer: Answer, name: string) => {
  const value = answer.headers[name];
  return (Array.isArray(value) ? value.join(', ') : value ?? '').trim();
};

function decode(bytes: Buffer, type: string): string {
  const label = /charset\s*=\s*"?([\w.:-]+)/i.exec(type)?.[1]
    ?? /^\s*<\?xml[^>]{0,100}encoding=["']([\w.:-]+)/i.exec(bytes.subarray(0, 200).toString('latin1'))?.[1]
    ?? /<meta[^>]{0,200}charset=["']?([\w.:-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export type Web = ReturnType<typeof createWeb>;

/** One visit to the internet. It remembers the rules of each website, so make a new one for every round. */
export function createWeb({ transport = createTransport(), pauseMs = 1500, timeoutMs = TIMEOUT_MS }: WebOptions = {}) {
  const rules = new Map<string, Promise<Robots>>();
  /** When each website may be asked again. */
  const nextAt = new Map<string, number>();

  async function wait(host: string, pause: number, signal: AbortSignal) {
    const now = Date.now();
    const at = Math.max(now, nextAt.get(host) ?? 0);
    nextAt.set(host, at + pause);
    if (at > now) await sleep(at - now, undefined, { signal });
  }

  async function once(url: URL, signal: AbortSignal): Promise<{ answer: Answer; text: string }> {
    const until = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    try {
      const answer = await transport(url, until);
      const parts: Uint8Array[] = [];
      let size = 0;
      if (answer.status >= 200 && answer.status < 300) {
        for await (const part of answer.body) {
          until.throwIfAborted();
          size += part.byteLength;
          // Counted after unpacking. Leaving the loop also ends the download.
          if (size > MAX_BYTES) throw new Problem('The website sent far more than expected.');
          parts.push(part);
        }
      } else {
        (answer.body as Partial<Readable>).destroy?.();
      }
      return { answer, text: decode(Buffer.concat(parts), header(answer, 'content-type')) };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof Problem) throw error;
      throw new Problem(until.aborted ? 'The website did not answer in time.' : 'The website could not be reached.');
    }
  }

  async function follow(start: URL, signal: AbortSignal, before: (url: URL) => Promise<void>) {
    let url = checkAddress(start);
    for (let hop = 0; ; hop++) {
      await before(url);
      const { answer, text } = await once(url, signal);
      const location = header(answer, 'location');
      if (answer.status < 300 || answer.status > 399 || !location) return { url, answer, text };
      if (hop === MAX_REDIRECTS) throw new Problem('The website sends readers in circles.');
      url = checkAddress(location, url);
    }
  }

  function robots(url: URL, signal: AbortSignal): Promise<Robots> {
    let found = rules.get(url.host);
    if (!found) {
      found = (async () => {
        const { answer, text } = await follow(new URL('/robots.txt', url), signal, (at) => wait(at.host, pauseMs, signal));
        // Without the file everything is allowed. When it cannot be read, nobody knows, so nothing is.
        if (answer.status >= 500 || answer.status === 429) throw new Problem('The website\'s rules for automatic readers (robots.txt) could not be read.');
        return parseRobots(answer.status < 300 ? text : '');
      })();
      rules.set(url.host, found);
      found.catch(() => rules.delete(url.host));
    }
    return found;
  }

  /** Reads one page, if the website allows it. */
  return async function read(address: string | URL, signal: AbortSignal): Promise<Page> {
    const { url, answer, text } = await follow(checkAddress(address), signal, async (at) => {
      const rule = await robots(at, signal);
      const refusal = mayRead(rule, `${at.pathname}${at.search}`);
      if (refusal) throw new Problem(refusal, true);
      await wait(at.host, Math.min(Math.max(pauseMs, rule.delayMs), MAX_PAUSE_MS), signal);
    });
    const { status } = answer;
    if ([401, 402, 403, 451].includes(status)) throw new Problem(`The website refuses automatic readers or asks for a login (${status}), so it is not read.`, true);
    if (status === 429) throw new Problem('The website asks to be left alone for a while (429).', true);
    if (status === 404 || status === 410) throw new Problem(`The page was not found (${status}).`);
    if (status < 200 || status > 299) throw new Problem(`The website answered with an error (${status}).`);
    return { url, type: header(answer, 'content-type').toLowerCase(), text };
  };
}
