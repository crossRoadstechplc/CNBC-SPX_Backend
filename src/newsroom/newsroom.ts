// The newsroom: every few hours it reads the outlets, lets an AI choose stories and writes drafts of them, which wait for a person.
// All state is in the database, so a restart changes nothing, and several servers take turns.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Config } from '../config.ts';
import { isoTime, transaction, type Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { AiBadAnswer, AiUnavailable, createAi, nextQuotaDay, type Ai } from './ai.ts';
import type { Source } from './checks.ts';
import { dateOf, readOwn, saveDraft, writeDraft } from './draft.ts';
import { completeItem, forgetOldTexts, freshItems, readOutlet, type Hours, type Item, type Outlet } from './outlets.ts';
import { PICK_SYSTEM, pickPrompt, picks } from './prompts.ts';
import { checkAddress, createWeb, Problem, type WebOptions } from './web.ts';

const EVERY_MS = 4 * 3_600_000;
const SOON_MS = 20_000;
/** After this long without a sign of life, a round counts as dead. */
const LEASE = `interval '3 minutes'`;
const HEARTBEAT_MS = 45_000;
const SAVE_TIMEOUT_MS = 30_000;
/** Below this, an article could only be made up. All sources of a story together. */
const MIN_TEXT = 600;
const MAX_SOURCES = 4;

const TODAY = `(now() at time zone 'Africa/Addis_Ababa')::date`;
const DRAFTED = `case when drafted_on = ${TODAY} then drafted else 0 end`;
const STATUS = `enabled, daily_limit as "dailyLimit", ${DRAFTED} as "draftedToday", coalesce(running_until > now(), false) as running,
  ${isoTime('last_run_at')} as "lastRunAt", ${isoTime('last_success_at')} as "lastSuccessAt",
  -- A reached limit is no problem any more once the AI accepts requests again.
  case when ai_ready_at <= now() and problem like '%(429)%' then null else problem end as problem,
  extra_topics as "extraTopics", ${isoTime('(case when ai_ready_at > now() then ai_ready_at end)')} as "aiReadyAt"`;
export const OUTLET = `id, name, url, enabled, read_by as "readBy", ${isoTime('last_checked_at')} as "lastCheckedAt",
  ${isoTime('last_success_at')} as "lastSuccessAt", problem`;

/** The round has to end now: switched off, taken over by another server, or this server stops. */
class Stopped extends Error {}
class LimitReached extends Error {}

/** What a round looks for. An automatic one keeps to business and Ethiopia, the past 24 hours, and stories that nobody has judged. */
interface Scope { hours: Hours; topics: string[]; again: boolean }

export interface NewsroomOptions {
  /** For tests: stand-ins for the internet and the AI. No setting can bring them in, and a production server refuses them. */
  web?: WebOptions;
  ai?: Ai | null;
  everyMs?: number;
  soonMs?: number;
}

export interface NewsroomStatus {
  available: boolean; enabled: boolean; dailyLimit: number; draftedToday: number; running: boolean;
  lastRunAt: string | null; lastSuccessAt: string | null; problem: string | null;
  /** When the AI accepts requests again, known from its last refusal. Null: no limit was reached, or nobody knows. */
  aiReadyAt: string | null;
  /** The next start of a day's requests, and so the best time for a round. Null without an AI. */
  bestFetchAt: string | null;
  /** Subjects besides business and Ethiopia, only for rounds by hand. */
  extraTopics: string[];
}

export type Newsroom = ReturnType<typeof createNewsroom>;

export function createNewsroom(config: Pick<Config, 'production' | 'geminiApiKey' | 'aiModel'>, db: Db, options: NewsroomOptions = {}) {
  if (config.production && (options.web || options.ai)) throw new Error('Stand-ins are only for tests.');
  const { everyMs = EVERY_MS, soonMs = SOON_MS } = options;
  const ai = options.ai === undefined ? createAi(config) : options.ai;
  let started = false;
  let timer: NodeJS.Timeout | null = null;
  /** The last round that the timer counts from. */
  let plannedAfter: string | null | undefined;
  let current: { stop: AbortController; done: Promise<void> } | null = null;

  async function getStatus(): Promise<NewsroomStatus> {
    const { rows: [row] } = await db.query(`select ${STATUS} from newsroom`);
    const status = { available: ai !== null, ...row, bestFetchAt: ai ? nextQuotaDay().toISOString() : null };
    plan(status);
    return status;
  }

  // ---------------------------------------------------------------- when

  function cancel() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  /** The one timer for the next round, from what the database says. It does not keep the process alive. */
  function plan({ enabled, lastRunAt }: Pick<NewsroomStatus, 'enabled' | 'lastRunAt'>) {
    const on = started && ai && enabled && !current;
    // Somebody who watches the status must not put off a round that is due.
    if (on && timer && plannedAfter === lastRunAt) return;
    cancel();
    if (!on) return;
    plannedAfter = lastRunAt;
    const due = lastRunAt === null ? 0 : Date.parse(lastRunAt) + everyMs - Date.now();
    timer = setTimeout(() => void begin(null).catch(later), Math.max(due, soonMs));
    timer.unref();
  }
  /** The database was away. Tried again after a while. */
  function later(error: Error) {
    console.error('The newsroom could not work:', error.message);
    cancel();
    if (!started) return;
    plannedAfter = undefined;
    timer = setTimeout(() => void begin(null).catch(later), everyMs / 8);
    timer.unref();
  }

  /**
   * Takes the one place for a round and starts it in the background. False when another round has it, or when it is not time yet.
   * The place is a row with an end time and not a session's advisory lock: Neon's pooled address gives a session's next statement to
   * another connection, and a lock held in an open transaction for minutes would be cut off.
   */
  async function begin(byHand: Hours | null): Promise<boolean> {
    if (current || !ai) return false;
    const id = randomUUID();
    const stop = new AbortController();
    let finish = () => {};
    // Before the first wait, so that two calls at the same moment start one round.
    const mine = current = { stop, done: new Promise<void>((resolve) => { finish = resolve; }) };
    cancel();
    let taken: { stops: number; topics: string[] } | undefined;
    try {
      ({ rows: [taken] } = await db.query<{ stops: number; topics: string[] }>(
        `update newsroom set run_id = $1, running_until = now() + ${LEASE}, last_run_at = now()
         where (running_until is null or running_until <= now())
           and ($2 or (enabled and (last_run_at is null or last_run_at <= now() - $3 * interval '1 millisecond'))) returning stops, extra_topics as topics`,
        [id, byHand !== null, everyMs]));
    } finally {
      if (!taken) {
        current = null;
        finish();
      }
    }
    if (!taken) {
      await getStatus(); // Plans the next look.
      return false;
    }
    // Fixed now: changes of the topics count from the next round.
    const scope: Scope = byHand === null ? { hours: 24, topics: [], again: false } : { hours: byHand, topics: taken.topics, again: true };
    void round(id, taken.stops, scope, ai, stop).catch((error: Error) => console.error('A newsroom round could not be finished:', error.message))
      .finally(() => {
        if (current === mine) current = null;
        finish();
        getStatus().catch(later);
      });
    return true;
  }

  // ---------------------------------------------------------------- one round

  async function round(id: string, stops: number, scope: Scope, writer: Ai, stop: AbortController) {
    const { signal } = stop;
    /** Renews the place, and returns how many drafts today's limit still allows. */
    const alive = async (): Promise<number> => {
      if (signal.aborted) throw new Stopped();
      const { rows: [row] } = await db.query<{ left: number }>(
        `update newsroom set running_until = now() + ${LEASE} where run_id = $1 and stops = $2 returning daily_limit - (${DRAFTED}) as left`, [id, stops]);
      if (!row) throw new Stopped();
      return row.left;
    };
    // Another server may switch drafting off while this one waits for the AI.
    const heartbeat = setInterval(() => {
      alive().catch((error) => { if (error instanceof Stopped) stop.abort(error); });
    }, HEARTBEAT_MS);
    heartbeat.unref();

    let problem: string | null = null;
    let complete = false;
    // What the AI's last answer in this round said about its limit. It is noted here, because a draft may go on without its second try.
    let asked = false;
    let readyAt: Date | null = null;
    const noted: Ai = {
      async answer(job) {
        try {
          const answer = await writer.answer(job);
          [asked, readyAt] = [true, null];
          return answer;
        } catch (error) {
          if (error instanceof AiUnavailable) [asked, readyAt] = [true, error.readyAt];
          else if (error instanceof AiBadAnswer) [asked, readyAt] = [true, null];
          throw error;
        }
      },
    };
    try {
      problem = await work(noted, scope, signal, alive, async (client) => {
        const { rows: [row] } = await client.query(
          `update newsroom set drafted = ${DRAFTED} + 1, drafted_on = ${TODAY} where run_id = $1 and stops = $2 and ${DRAFTED} < daily_limit returning 1`, [id, stops]);
        if (row) return;
        const { rows: [same] } = await client.query('select 1 from newsroom where run_id = $1 and stops = $2', [id, stops]);
        throw same ? new LimitReached() : new Stopped();
      });
      complete = true;
    } catch (error) {
      if (error instanceof LimitReached) complete = true;
      else if (error instanceof AiUnavailable || error instanceof AiBadAnswer) {
        problem = error.message;
        console.error('Newsroom:', problem);
      } else if (!(error instanceof Stopped) && !signal.aborted) {
        console.error('A newsroom round failed:', (error as Error).message);
        problem = 'The round could not be finished. The remaining stories stay for a later one.';
      }
    } finally {
      clearInterval(heartbeat);
      await db.query(
        `update newsroom set run_id = null, running_until = null, problem = $2, last_success_at = case when $3 then now() else last_success_at end,
           ai_ready_at = case when $4 then $5 else ai_ready_at end where run_id = $1`,
        [id, problem, complete && problem === null, asked, readyAt]);
    }
  }

  /** Returns a problem that did not end the round, or null. */
  async function work(
    writer: Ai, { hours, topics, again }: Scope, signal: AbortSignal, alive: () => Promise<number>, mayStill: Parameters<typeof saveDraft>[3],
  ): Promise<string | null> {
    await forgetOldTexts(db);
    const web = createWeb(options.web);
    const { rows: outlets } = await db.query<Outlet>('select id, name, url, read_by, feed_url from news_outlets where enabled order by created_at, name');
    let readable = 0;
    for (const outlet of outlets) {
      await alive();
      if ((await readOutlet(db, web, outlet, signal)) === null) readable++;
    }
    const problem = outlets.length && !readable ? 'None of the outlets could be read. The list of outlets says why.' : null;

    const items = await freshItems(db, hours, again);
    if (!items.length || (await alive()) <= 0) return problem;
    const { rows: known } = await db.query<{ title: string }>(
      `select title from content where kind <> 'video' and not is_sample and coalesce(published_at, created_at) > now() - interval '14 days'
       union select title from news_items where status in ('drafted', 'rejected') and seen_at > now() - interval '14 days' limit 300`);
    const answer = await writer.answer({
      system: PICK_SYSTEM, schema: picks, signal,
      prompt: pickPrompt(items.map((i) => ({
        outlet: i.outlet, title: i.title, text: i.text.slice(0, 400), date: dateOf((i.published_at ?? i.seen_at).getTime()) })), known.map((k) => k.title), topics),
    });
    const used = new Set<number>();
    const stories = answer.stories.map(({ items: numbers }) => [...new Set(numbers)].filter((n) => {
      const isNew = n < items.length && !used.has(n);
      if (isNew) used.add(n);
      return isNew;
    }).map((n) => items[n]!)).filter((story) => story.length);
    await skip(items.filter((_, n) => !used.has(n)));

    const own = await readOwn(db);
    let bad: AiBadAnswer | null = null;
    // What today's limit leaves over stays new, for the next round.
    for (const story of stories) {
      if ((await alive()) <= 0) break;
      const whole: Item[] = [];
      // Outside the time frame after all: left as it is, for a round with a longer one.
      const older = new Set<Item>();
      for (const item of story.slice(0, MAX_SOURCES)) {
        const complete = await completeItem(db, web, item, hours, signal);
        if (complete) whole.push(complete);
        else older.add(item);
      }
      const sources = whole.map((i): Source => ({ name: i.outlet, url: i.url, title: i.title, text: i.text, published: i.published_at?.getTime() ?? null }))
        .filter((s) => s.text.length >= 100);
      if (sources.reduce((sum, s) => sum + s.text.length, 0) < MIN_TEXT) {
        await skip(story.filter((i) => !older.has(i)));
        continue;
      }
      try {
        await alive();
        const draft = await writeDraft(writer, sources, own, signal, alive);
        if (draft) await saveDraft(db, draft, story.map((i) => i.id), mayStill);
        else await skip(story.filter((i) => !older.has(i)));
      } catch (error) {
        if (!(error instanceof AiBadAnswer)) throw error;
        // One odd answer happens. Two in a row are no longer about the story, so the others are not used up.
        if (bad) throw error;
        bad = error;
        continue;
      }
      bad = null;
    }
    return problem ?? bad?.message ?? null;
  }

  const skip = async (items: Item[]) => {
    if (items.length) await db.query(`update news_items set status = 'skipped' where id = any($1::uuid[]) and status = 'new'`, [items.map((i) => i.id)]);
  };

  // ---------------------------------------------------------------- for the routes and src/index.ts

  return {
    /** Shared with the prices, so that both keep to the same pause between requests. */
    ai,
    getStatus,
    async set({ enabled, dailyLimit, extraTopics }: { enabled?: boolean; dailyLimit?: number; extraTopics?: string[] }) {
      await db.query(
        `update newsroom set enabled = coalesce($1, enabled), daily_limit = coalesce($2, daily_limit),
           extra_topics = coalesce($3::text[], extra_topics), stops = stops + case when $1 = false then 1 else 0 end`,
        [enabled ?? null, dailyLimit ?? null, extraTopics ?? null]);
      // After the database: whatever is being saved at this moment is finished, and nothing follows.
      if (enabled === false) current?.stop.abort(new Stopped());
      return getStatus();
    },
    /** Also works while the switch is off: then it is this one round only. When a round is going on already, that one goes on as it is. */
    async runNow(hours: Hours = 24) {
      if (!ai) throw new ApiError('invalid', 'Drafting needs an AI key, which this server does not have.', 409);
      await begin(hours);
      return getStatus();
    },
    /** Adds an outlet, or changes one. Reads it once, so that the answer says whether it works. */
    async saveOutlet(id: string | null, input: { name: string; url: string; enabled: boolean }) {
      let url: string;
      try {
        url = checkAddress(input.url).href;
      } catch (error) {
        if (error instanceof Problem) throw new ApiError('invalid', error.message);
        throw error;
      }
      const outlet = await transaction(db, async (client) => {
        if (id === null) {
          return (await client.query<Outlet>(
            'insert into news_outlets (name, url, enabled) values ($1, $2, $3) returning id, name, url, read_by, feed_url', [input.name, url, input.enabled])).rows[0]!;
        }
        // Another address is another reading: nothing of the old one counts.
        await client.query(
          `update news_outlets set read_by = null, feed_url = null, last_checked_at = null, last_success_at = null, problem = null where id = $1 and url <> $2`, [id, url]);
        return (await client.query<Outlet>(
          'update news_outlets set name = $2, url = $3, enabled = $4 where id = $1 returning id, name, url, read_by, feed_url', [id, input.name, url, input.enabled])).rows[0];
      });
      if (!outlet) throw new ApiError('not_found', 'This outlet no longer exists.');
      if (input.enabled) {
        const signal = AbortSignal.timeout(SAVE_TIMEOUT_MS);
        try {
          await readOutlet(db, createWeb(options.web), outlet, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
          await db.query('update news_outlets set last_checked_at = now(), problem = $2 where id = $1', [outlet.id, 'The website took too long to answer. It is tried again in the next round.']);
        }
      }
      const { rows: [row] } = await db.query(`select ${OUTLET} from news_outlets where id = $1`, [outlet.id]);
      if (!row) throw new ApiError('not_found', 'This outlet no longer exists.');
      return row;
    },
    start() {
      started = true;
      forgetOldTexts(db).then(getStatus).catch(later);
    },
    /** Ends a round that is going on. What it had not used stays for the next one. */
    async stop() {
      started = false;
      cancel();
      current?.stop.abort(new Stopped());
      await Promise.race([current?.done, sleep(5000, undefined, { ref: false })]);
    },
    /** For tests: waits for the round that this server has started. */
    settled: async () => current?.done,
  };
}
