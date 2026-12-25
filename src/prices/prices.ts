// The rounds that read the outlets of prices: once a day by themselves, and when an admin asks. Like the newsroom, all state is in the
// database, so a restart changes nothing, and several servers take turns.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PoolClient } from 'pg';

import type { Config } from '../config.ts';
import { isoTime, transaction, type Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { AiBadAnswer, AiUnavailable, type Ai } from '../newsroom/ai.ts';
import { createWeb, Problem, type WebOptions } from '../newsroom/web.ts';
import { pageText, PRICES_SYSTEM, pricesAnswer, pricesPrompt, verify } from './ask.ts';
import { findInTables, type PriceKind, type Reading, type Wanted } from './find.ts';
import { readPage, today } from './page.ts';
import { KINDS, readItems, type Price } from './shown.ts';

const SOON_MS = 30_000;
/** After this long without a sign of life, a round counts as dead. */
const LEASE = `interval '3 minutes'`;
const HEARTBEAT_MS = 45_000;
/** When all outlets failed, or the round died. */
const AGAIN = `interval '1 hour'`;
const RETRY_MS = 10 * 60_000;
/** A timer cannot wait much longer than 24 days, and a look once a day costs nothing. */
const LONGEST_MS = 24 * 3_600_000;
/** What may change at once without a person, in parts of the last price. */
const JUMP: Record<PriceKind, number> = { currency: 0.1, commodity: 0.15, share: 0.15 };
const NOT_FOUND = 'Not found in any outlet.';

const SETTINGS = `automatic, coalesce(running_until > now(), false) as running, ${isoTime('last_run_at')} as "lastRunAt",
  -- A reached limit is no problem any more once the AI accepts requests again.
  case when problem like '%(429)%' and coalesce((select ai_ready_at from newsroom) <= now(), false) then null else problem end as problem,
  (select ${isoTime('(case when ai_ready_at > now() then ai_ready_at end)')} from newsroom) as "aiReadyAt"`;
const slot = (time: string, days: number) => `(((now() at time zone 'Africa/Addis_Ababa')::date + ${days} + ${time}::time) at time zone 'Africa/Addis_Ababa')`;

/** The round has to end now: switched off, taken over by another server, or this server stops. */
class Stopped extends Error {}

interface Source { id: string; kind: PriceKind; name: string; url: string }

export interface PricesOptions {
  /** For tests: a stand-in for the internet. No setting can bring it in, and a production server refuses it. */
  web?: WebOptions;
  soonMs?: number;
  /** When the automatic rounds may start, in Addis Ababa. */
  mainTime?: string;
  shareTime?: string;
}

export interface PricesAdmin {
  automatic: boolean; running: boolean; lastRunAt: string | null; problem: string | null; aiAvailable: boolean; aiReadyAt: string | null;
  sources: { id: string; kind: PriceKind; name: string; url: string; enabled: boolean; position: number; lastCheckedAt: string | null; lastSuccessAt: string | null; problem: string | null }[];
  items: (Awaited<ReturnType<typeof readItems>>[number]['item'] & { current: Price | null; held: HeldPrice[] })[];
}
interface HeldPrice {
  id: string; sourceName: string; sourceUrl: string | null; value: number; selling: number | null; asOf: string; previous: number | null; reason: 'first' | 'jump';
}

export type Prices = ReturnType<typeof createPrices>;

/** `ai` is the newsroom's own object, so that the pause between two requests holds for both together. */
export function createPrices(config: Pick<Config, 'production'>, db: Db, ai: Ai | null, options: PricesOptions = {}) {
  if (config.production && options.web) throw new Error('Stand-ins are only for tests.');
  const { soonMs = SOON_MS, mainTime = '09:00', shareTime = '17:00' } = options;
  let started = false;
  let timer: NodeJS.Timeout | null = null;
  let current: { stop: AbortController; automatic: boolean; done: Promise<void> } | null = null;

  async function getAdmin(): Promise<PricesAdmin> {
    const [{ rows: [settings] }, { rows: sources }, items, { rows: held }] = await Promise.all([
      db.query(`select ${SETTINGS} from prices`),
      db.query(`select id, kind, name, url, enabled, position, ${isoTime('last_checked_at')} as "lastCheckedAt", ${isoTime('last_success_at')} as "lastSuccessAt", problem
        from price_sources order by array_position(array['currency', 'commodity', 'share'], kind), position, name, id`),
      readItems(db),
      db.query(`select v.item_id, v.id, s.name as "sourceName", s.url as "sourceUrl", v.value, v.selling, ${isoTime('v.as_of')} as "asOf", v.previous, v.reason
        from price_values v join price_sources s on s.id = v.source_id where v.status = 'held' order by s.position, s.name, v.id`),
    ]);
    return {
      ...settings, aiAvailable: ai !== null, aiReadyAt: ai ? settings.aiReadyAt : null, sources,
      items: KINDS.flatMap((kind) => items.filter((i) => i.item.kind === kind)).map(({ item, price }) => (
        { ...item, current: price, held: held.filter((h) => h.item_id === item.id).map(({ item_id: _, ...h }) => h) })),
    };
  }

  // ---------------------------------------------------------------- when

  function cancel() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  function wait(ms: number) {
    cancel();
    if (!started) return;
    timer = setTimeout(() => void begin(null).catch(later), Math.min(Math.max(ms, soonMs), LONGEST_MS));
    timer.unref();
  }
  /** The one timer for the next round, from what the database says. It does not keep the process alive. */
  async function plan() {
    if (!started || current) return;
    const { rows: [row] } = await db.query<{ automatic: boolean; ms: number }>(
      `select automatic, extract(epoch from least(greatest(next_main_at, ${slot('$1', 0)}), greatest(next_share_at, ${slot('$2', 0)}),
         now() + interval '1 day') - now())::float8 * 1000 as ms from prices`, [mainTime, shareTime]);
    if (started && !current && row?.automatic) wait(row.ms);
    else cancel();
  }
  /** The database was away. Tried again after a while. */
  function later(error: Error) {
    console.error('Prices could not be read:', error.message);
    wait(RETRY_MS);
  }

  /** Takes the one place for a round and starts it in the background. False when another round has it, or when it is not time yet. */
  async function begin(byHand: PriceKind[] | null): Promise<boolean> {
    if (current) return false;
    const id = randomUUID();
    const stop = new AbortController();
    let finish = () => {};
    // Before the first wait, so that two calls at the same moment start one round.
    const mine = current = { stop, automatic: byHand === null, done: new Promise<void>((resolve) => { finish = resolve; }) };
    cancel();
    let taken: { stops: number; main: boolean; share: boolean } | null = null;
    try {
      taken = await transaction(db, async (client) => {
        const { rows: [row] } = await client.query<{ stops: number; free: boolean; automatic: boolean; main: boolean; share: boolean }>(
          `select stops, automatic, coalesce(running_until <= now(), true) as free, greatest(next_main_at, ${slot('$1', 0)}) <= now() as main,
             greatest(next_share_at, ${slot('$2', 0)}) <= now() as share from prices for update`, [mainTime, shareTime]);
        if (!row?.free || (!byHand && !(row.automatic && (row.main || row.share)))) return null;
        // The next time is set first, so that a round that dies with its server is not started again at once.
        await client.query(
          `update prices set run_id = $1, running_until = now() + ${LEASE}, last_run_at = now(),
             next_main_at = case when $2 then now() + ${AGAIN} else next_main_at end, next_share_at = case when $3 then now() + ${AGAIN} else next_share_at end`,
          [id, !byHand && row.main, !byHand && row.share]);
        return row;
      });
    } finally {
      if (!taken) {
        current = null;
        finish();
      }
    }
    if (!taken) {
      await plan();
      return false;
    }
    const kinds = byHand ?? KINDS.filter((kind) => (kind === 'share' ? taken.share : taken.main));
    void round(id, taken.stops, kinds, byHand === null, stop).catch((error: Error) => console.error('A round for prices could not be finished:', error.message))
      .finally(() => {
        if (current === mine) current = null;
        finish();
        plan().catch(later);
      });
    return true;
  }

  // ---------------------------------------------------------------- one round

  async function round(id: string, stops: number, kinds: PriceKind[], automatic: boolean, stop: AbortController) {
    const { signal } = stop;
    /** Renews the place. With a transaction's client it also keeps the place until that ends. */
    const alive = async (client: Pick<Db, 'query'> = db) => {
      if (signal.aborted) throw new Stopped();
      const { rowCount } = await client.query(
        `update prices set running_until = now() + ${LEASE} where run_id = $1 and ($2 or stops = $3)`, [id, !automatic, stops]);
      if (!rowCount) throw new Stopped();
    };
    const heartbeat = setInterval(() => {
      alive().catch((error) => { if (error instanceof Stopped) stop.abort(error); });
    }, HEARTBEAT_MS);
    heartbeat.unref();

    let problem: string | null = null;
    let failed: PriceKind[] | null = null;
    let read: PriceKind[] = [];
    try {
      ({ problem, failed, read } = await work(kinds, signal, alive));
    } catch (error) {
      if (!(error instanceof Stopped) && !signal.aborted) {
        console.error('A round for prices failed:', (error as Error).message);
        problem = 'The round could not be finished. The last prices stay in place.';
      }
    } finally {
      clearInterval(heartbeat);
      // Tomorrow again, unless the round was cut short or no outlet of this time of day could be read.
      const done = (group: PriceKind[]) => automatic && failed !== null && group.some((kind) => kinds.includes(kind))
        && (group.some((kind) => read.includes(kind)) || !group.some((kind) => failed!.includes(kind)));
      await db.query(
        `update prices set run_id = null, running_until = null, problem = $2,
           next_main_at = case when $3 then ${slot('$5', 1)} else next_main_at end, next_share_at = case when $4 then ${slot('$6', 1)} else next_share_at end
         where run_id = $1`,
        [id, problem, done(['currency', 'commodity']), done(['share']), mainTime, shareTime]);
    }
  }

  /** `problem` did not end the round. `failed`: kinds that have outlets, but none that could be read. */
  async function work(kinds: PriceKind[], signal: AbortSignal, alive: (client?: Pick<Db, 'query'>) => Promise<void>) {
    const web = createWeb(options.web);
    const notes = new Set<string>();
    const failed: PriceKind[] = [];
    const read: PriceKind[] = [];
    let aiWorks = ai !== null;
    for (const kind of kinds) {
      const { rows: sources } = await db.query<Source>('select id, kind, name, url from price_sources where kind = $1 and enabled order by position, name, id', [kind]);
      /** By item: whether an outlet had it, and why not. */
      const found = new Set<string>();
      const reasons = new Map<string, string>();
      let readable = 0;
      for (const source of sources) {
        await alive();
        // Read again for each outlet, because an admin may be working on the list.
        const { rows: items } = await db.query<Wanted & { visible: boolean }>('select id, kind, name, code, unit, visible from price_items where kind = $1 order by position, id', [kind]);
        const readings = new Map<string, Reading>();
        const now = today();
        let problem: string | null = null;
        try {
          const page = readPage((await web(source.url, signal)).text);
          readable++;
          const open: Wanted[] = [];
          for (const item of items) {
            const result = findInTables(page, item, now);
            if (result && 'price' in result) readings.set(item.id, result.price);
            else if (result && 'wrong' in result) reasons.set(item.id, `${source.name}: ${result.wrong}.`);
            else if (item.visible) open.push(item);
          }
          // At most one request for each outlet, and none when the page does not even name what is missing.
          const missing = open.filter((item) => pageText(page, [item]) !== null);
          const text = missing.length && aiWorks ? pageText(page, missing) : null;
          if (text && ai) {
            await alive();
            const { rows: [ready] } = await db.query<{ ok: boolean }>('select coalesce(ai_ready_at <= now(), true) as ok from newsroom');
            if (ready && !ready.ok) {
              aiWorks = false;
              notes.add('The AI\'s limit is reached for now (429), so prices that are not in a plain table were not looked for.');
            } else {
              try {
                const answer = await ai.answer({ system: PRICES_SYSTEM, prompt: pricesPrompt(missing, text, now), schema: pricesAnswer, signal });
                const said = Map.groupBy(answer.prices, (p) => p.item);
                for (const [n, item] of missing.entries()) {
                  const [one, ...more] = said.get(n) ?? [];
                  const reading = one && !more.length ? verify(page, item, items, one, now) : null;
                  if (reading) readings.set(item.id, reading);
                }
              } catch (error) {
                if (error instanceof AiUnavailable) {
                  aiWorks = false;
                  if (error.readyAt) await db.query('update newsroom set ai_ready_at = greatest(ai_ready_at, $1)', [error.readyAt]);
                  notes.add(error.message.replace('The stories stay for a later round.', 'Prices that are not in a plain table were not looked for.'));
                } else if (error instanceof AiBadAnswer) notes.add(`${source.name}: ${error.message}`);
                else throw error;
              }
            }
          }
          if (!readings.size && items.length) problem = [...reasons.values()].find((r) => r.startsWith(`${source.name}: `))?.slice(source.name.length + 2) ?? 'None of the items were found on this page.';
          if (problem) problem = problem[0]!.toUpperCase() + problem.slice(1);
        } catch (error) {
          if (signal.aborted || !(error instanceof Problem)) throw error;
          problem = error.message;
        }
        const refused = await transaction(db, (client) => save(client, source, items, readings, problem, alive));
        for (const item of items) {
          if (refused.has(item.id)) reasons.set(item.id, `${source.name}: this price was rejected before.`);
          else if (readings.has(item.id)) found.add(item.id);
        }
      }
      if (readable) read.push(kind);
      else if (sources.length) {
        failed.push(kind);
        notes.add(`None of the outlets for ${{ currency: 'currencies', commodity: 'commodities', share: 'shares' }[kind]} could be read. The list of outlets says why.`);
      }
      if (!readable) continue;
      await alive();
      await db.query(
        `update price_items i set problem = case when i.id = any($2::uuid[]) then null else coalesce($3::jsonb ->> i.id::text, $4) end where kind = $1`,
        [kind, [...found], JSON.stringify(Object.fromEntries(reasons)), NOT_FOUND]);
    }
    return { problem: notes.size ? [...notes].join(' ') : null, failed, read };
  }

  /** Everything of one outlet at once. Returns the items whose price an admin has rejected before. */
  async function save(client: PoolClient, source: Source, items: Wanted[], readings: Map<string, Reading>, problem: string | null, alive: (client: Pick<Db, 'query'>) => Promise<void>) {
    const refused = new Set<string>();
    await alive(client);
    // Deleted, switched off or given another address while its page was read: nothing of it counts.
    const { rows: [mine] } = await client.query<{ page_since: Date }>(
      `update price_sources set last_checked_at = now(), problem = $3, last_success_at = case when $3::text is null then now() else last_success_at end
       where id = $1 and url = $2 and enabled returning page_since`, [source.id, source.url, problem]);
    if (!mine) return refused;
    const { rows } = await client.query<Wanted & { meaning_since: Date }>(
      'select id, name, code, unit, meaning_since from price_items where id = any($1::uuid[]) order by id for update', [[...readings.keys()]]);
    for (const row of rows) {
      const asked = items.find((i) => i.id === row.id)!;
      if (asked.name !== row.name || asked.code !== row.code || asked.unit !== row.unit) continue;
      const { value, selling, day } = readings.get(row.id)!;
      const at = [row.id, source.id];
      const { rows: [last, before] } = await client.query<{ day: string; value: number; selling: number | null; saved_at: Date }>(
        `select day::text as day, value, selling, saved_at from price_values where item_id = $1 and origin = $2 and status = 'live' order by day desc limit 2`, at);
      if (last && day < last.day) continue;
      const { rows: [no] } = await client.query<{ value: number; selling: number | null; saved_at: Date }>(
        `select value, selling, saved_at from price_values where item_id = $1 and origin = $2 and status = 'rejected' order by saved_at desc limit 1`, at);
      if (no && no.value === value && no.selling === selling && (!last || no.saved_at > last.saved_at)) {
        refused.add(row.id);
        continue;
      }
      const jumps = (old: { value: number; selling: number | null } | undefined) => old !== undefined && (Math.abs(value / old.value - 1) > JUMP[source.kind]
        || (selling !== null && old.selling !== null && Math.abs(selling / old.selling - 1) > JUMP[source.kind]));
      const since = Math.max(mine.page_since.getTime(), row.meaning_since.getTime());
      const reason = !last || last.saved_at.getTime() < since ? 'first' : jumps(last) || (last.day === day && jumps(before)) ? 'jump' : null;
      const asOf = `${day}T00:00:00Z`;
      if (reason) {
        // The same numbers keep their id, so that an admin who looks at them right now can still decide. Other numbers never take it over.
        const { rowCount } = await client.query(
          `update price_values set day = $5, as_of = $6, reason = $7, previous = $8 where item_id = $1 and origin = $2 and status = 'held' and value = $3 and selling is not distinct from $4`,
          [...at, value, selling, day, asOf, reason, reason === 'jump' ? last!.value : null]);
        if (rowCount) continue;
      }
      await client.query(`delete from price_values where item_id = $1 and origin = $2 and status = 'held'`, at);
      if (reason) {
        await client.query(
          `insert into price_values (item_id, source_id, value, selling, day, as_of, status, reason, previous) values ($1, $2, $3, $4, $5, $6, 'held', $7, $8)`,
          [...at, value, selling, day, asOf, reason, reason === 'jump' ? last!.value : null]);
      } else {
        await client.query(
          `insert into price_values (item_id, source_id, value, selling, day, as_of, status) values ($1, $2, $3, $4, $5, $6, 'live')
           on conflict (item_id, origin, day) where status = 'live' do update set value = excluded.value, selling = excluded.selling, as_of = excluded.as_of, saved_at = now()`,
          [...at, value, selling, day, asOf]);
      }
    }
    return refused;
  }

  // ---------------------------------------------------------------- for the routes and src/index.ts

  return {
    getAdmin,
    async set(automatic: boolean) {
      await db.query('update prices set automatic = $1, stops = stops + case when $1 then 0 else 1 end', [automatic]);
      // After the database: whatever is being saved at this moment is finished, and nothing follows. A round by hand goes on.
      if (!automatic && current?.automatic) current.stop.abort(new Stopped());
      await plan();
      return getAdmin();
    },
    /** Also works while automatic reading is off. */
    async runNow(kind?: PriceKind) {
      if (!(await begin(kind ? [kind] : [...KINDS]))) throw new ApiError('invalid', 'The prices are being read already. Please wait a moment.', 409);
      return getAdmin();
    },
    start() {
      started = true;
      plan().catch(later);
    },
    /** Ends a round that is going on. */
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
