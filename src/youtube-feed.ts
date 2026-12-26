// New videos of the one YouTube channel are added by themselves, from YouTube's public feed (the newest 15, no key).
// The feed is not trusted: an entry that makes no sense is left out. Ids seen before are remembered here, so a check that
// brings nothing new does not wake the database.
import express, { type Router } from 'express';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

import type { Config } from './config.ts';
import { withoutDashes } from './dashes.ts';
import { transaction, type Db } from './db.ts';
import { ApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';

const EVERY_MS = 30 * 60_000;
const AFTER_FAILURE_MS = 5 * 60_000;
const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 50;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 10_000;
/** YouTube refuses most requests (503, sometimes 404) for no clear reason, so one refusal means nothing. */
const TRIES = 8;
/** Nearly two hours without one good check. */
const LOG_AFTER = 20;
/** The same words as in the videos that were imported at first. Public videos need a transcript. */
const NO_TRANSCRIPT = 'Transcript to be added.';

export interface FeedVideo { id: string; title: string; description: string; published: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\uFFFD' : String.fromCodePoint(code);
  });
}

/** The good entries of the channel, oldest first. Only the simple form that YouTube writes is understood. */
export function readFeed(xml: string, channelId: string): FeedVideo[] {
  const videos: FeedVideo[] = [];
  for (const part of xml.split('<entry>').slice(1, MAX_ENTRIES + 1)) {
    const end = part.indexOf('</entry>');
    if (end < 0) continue;
    const entry = part.slice(0, end);
    const tag = (name: string) => decode(new RegExp(`<${name}>([^<]*)</${name}>`).exec(entry)?.[1] ?? '');
    const id = tag('yt:videoId');
    const title = withoutDashes(tag('title').replace(/\p{Cc}+/gu, ' ').trim());
    if (tag('yt:channelId') !== channelId || !/^[A-Za-z0-9_-]{11}$/.test(id) || !title || [...title].length > MAX_TITLE) continue;
    if (videos.some((v) => v.id === id)) continue;
    const description = withoutDashes(tag('media:description').replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '')).slice(0, MAX_DESCRIPTION).trim();
    videos.push({ id, title, description, published: tag('published') });
  }
  return videos.reverse().sort((a, b) => (a.published < b.published ? -1 : a.published > b.published ? 1 : 0));
}

/** The text is safe to show. */
class Problem extends Error {}
class SwitchedOff extends Error {}

export interface YouTubeFeedOptions {
  /** For tests: a stand-in for YouTube. */
  url?: string;
  /** For one try, and for all of them together. An admin waits for the answer. */
  timeoutMs?: number;
  totalMs?: number;
  pauseMs?: number;
  /** Until the next automatic check, after a good and after a failed one. */
  everyMs?: number;
  afterFailureMs?: number;
}

export type YouTubeFeed = ReturnType<typeof createYouTubeFeed>;

export function createYouTubeFeed(
  config: Pick<Config, 'youtubeChannelId' | 'youtubeNewVideos'>, db: Db,
  { url = `https://www.youtube.com/feeds/videos.xml?channel_id=${config.youtubeChannelId}`, timeoutMs = 8000, totalMs = 20_000, pauseMs = 500,
    everyMs = EVERY_MS, afterFailureMs = AFTER_FAILURE_MS }: YouTubeFeedOptions = {},
) {
  const available = config.youtubeNewVideos !== 'off';
  const visibility = config.youtubeNewVideos === 'public' ? 'public' : 'private';
  let last = { lastCheckedAt: null as string | null, lastSuccessAt: null as string | null, problem: null as string | null };
  let failures = 0;
  const added: { id: string; title: string }[] = [];
  /** YouTube ids that are certainly in youtube_seen. */
  const known = new Set<string>();
  /** The switch in the database, as last read; null while unknown. */
  let enabled: boolean | null = null;
  let switchVersion = 0;
  let running: Promise<void> | null = null;
  let started = false;
  let timer: NodeJS.Timeout | null = null;

  function cancel() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  /** Sets the one timer for the next automatic check, unless there is nothing to wait for. Does not keep the process alive. */
  function plan() {
    cancel();
    if (!started || enabled === false) return;
    timer = setTimeout(() => void refresh(), last.problem ? afterFailureMs : everyMs);
    timer.unref();
  }

  async function readSwitch(): Promise<boolean> {
    const version = ++switchVersion;
    const { rows: [row] } = await db.query<{ enabled: boolean }>('select enabled from youtube_feed');
    // An answer that was overtaken by a change or a newer look does not count.
    if (version === switchVersion || enabled === null) enabled = row!.enabled;
    // Another server may have changed it.
    if (!enabled) cancel();
    else if (!timer && !running) plan();
    return enabled;
  }

  async function downloadOnce(ms: number): Promise<FeedVideo[]> {
    let text = '';
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(ms) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Problem(`YouTube answered with an error (${response.status}).`);
      }
      const decoder = new TextDecoder();
      let size = 0;
      for await (const part of response.body ?? []) {
        size += part.byteLength;
        // Leaving the loop also ends the download.
        if (size > MAX_BYTES) throw new Problem('YouTube sent far more than expected.');
        text += decoder.decode(part, { stream: true });
      }
    } catch (error) {
      throw error instanceof Problem ? error : new Problem('YouTube could not be reached.');
    }
    const videos = readFeed(text, config.youtubeChannelId);
    if (!videos.length) throw new Problem('YouTube sent no videos of the channel.');
    return videos;
  }

  async function download(): Promise<FeedVideo[]> {
    const until = Date.now() + totalMs;
    for (let attempt = 1; ; attempt++) {
      if (!enabled) throw new SwitchedOff();
      try {
        return await downloadOnce(Math.max(1, Math.min(timeoutMs, until - Date.now())));
      } catch (error) {
        const pause = attempt * pauseMs;
        // Not without a second left for the try itself: a hurried one would only hide what YouTube really answered.
        if (attempt === TRIES || Date.now() + pause + 1000 > until) {
          throw new Problem(`${(error as Error).message} Tried ${attempt} ${attempt === 1 ? 'time' : 'times'}; this happens now and then.`);
        }
        await sleep(pause);
      }
    }
  }

  /** Null when the video was seen before, also by another server at this same moment. */
  const save = (video: FeedVideo) => transaction(db, async (client) => {
    // The lock makes a change of the switch wait for this video, so nothing is added once the change is answered.
    const { rows: [row] } = await client.query<{ enabled: boolean }>('select enabled from youtube_feed for share');
    if (!row!.enabled) throw new SwitchedOff();
    const { rowCount } = await client.query('insert into youtube_seen (youtube_id) values ($1) on conflict do nothing', [video.id]);
    if (!rowCount) return null;
    const isPublic = visibility === 'public';
    // One transaction for each video, so each has its own time and the newest ends on top.
    const { rows: [item] } = await client.query<{ id: string }>(
      // A private one waits on the review page for a person.
      `insert into content (kind, source, youtube_id, title, synopsis, transcript, visibility, awaiting_review, awaiting_since)
       values ('video', 'youtube', $1, $2, $3, $4, $5, $5 = 'private', case when $5 = 'private' then now() end) returning id`,
      [video.id, video.title, video.description || (isPublic ? video.title : ''), isPublic ? NO_TRANSCRIPT : '', visibility]);
    return item!.id;
  });

  async function check(): Promise<void> {
    let problem: string | null = null;
    try {
      if (enabled === null) await readSwitch();
      if (!enabled) return;
      const videos = await download();
      const unknown = videos.filter((v) => !known.has(v.id)).map((v) => v.id);
      if (unknown.length) {
        const { rows } = await db.query<{ youtube_id: string }>('select youtube_id from youtube_seen where youtube_id = any($1)', [unknown]);
        for (const row of rows) known.add(row.youtube_id);
      }
      for (const video of videos) {
        if (known.has(video.id)) continue;
        const id = await save(video);
        known.add(video.id);
        if (!id) continue;
        added.unshift({ id, title: video.title });
        added.length = Math.min(added.length, 10);
      }
      failures = 0;
    } catch (error) {
      if (error instanceof SwitchedOff) {
        // Perhaps through another server.
        await readSwitch().catch(() => { enabled = null; });
        return;
      }
      if (error instanceof Problem) {
        problem = error.message;
        if (++failures === LOG_AFTER) console.error(`YouTube: ${LOG_AFTER} checks for new videos failed in a row. ${problem}`);
      } else {
        console.error('New YouTube videos could not be saved:', (error as Error).message);
        problem = 'The new videos could not be saved.';
      }
    }
    const now = new Date().toISOString();
    last = { lastCheckedAt: now, lastSuccessAt: problem ? last.lastSuccessAt : now, problem };
  }

  /** Calls at the same time share one check. Never fails: problems are in the status. Does nothing while switched off. */
  function refresh(): Promise<void> {
    if (!available) return Promise.resolve();
    if (!running) {
      // Every check, also one by hand, starts the waiting time again.
      cancel();
      running = check().finally(() => {
        running = null;
        plan();
      });
    }
    return running;
  }

  const status = () => ({ available, enabled: enabled ?? false, ...last, visibility, added: [...added] });

  return {
    refresh,
    async getStatus() {
      await readSwitch();
      return status();
    },
    async checkNow() {
      if (!available) throw new ApiError('invalid', 'Adding new YouTube videos is not available on this server.', 409);
      if (!(await readSwitch())) throw new ApiError('invalid', 'Adding new YouTube videos is switched off. Switch it on first.', 409);
      await refresh();
      return status();
    },
    async setEnabled(value: boolean) {
      await db.query('update youtube_feed set enabled = $1', [value]);
      switchVersion++;
      enabled = value;
      // A check that is still running may already have stopped because of the switch, so it is followed by a new one.
      if (!value) cancel();
      else void (running ?? Promise.resolve()).then(refresh);
      return status();
    },
    /** Checks now, then about every half hour, or after 5 minutes when a check failed. */
    start() {
      if (!available) return;
      started = true;
      void refresh();
    },
    stop() {
      started = false;
      cancel();
    },
  };
}

/** Mounted inside the admin routes for YouTube, after the check that the caller is an admin. Needs no Google settings. */
export function youtubeFeedRoutes(feed: YouTubeFeed, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  const body = z.strictObject({ enabled: z.boolean() });
  router.get('/', json(async () => feed.getStatus()));
  router.put('/', express.json({ limit: '1kb' }), json(async (req) => feed.setEnabled(parse(body, req.body).enabled)));
  router.post('/check', limit('youtubeCheck'), json(async () => feed.checkNow()));
  return router;
}
