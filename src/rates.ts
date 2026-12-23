// Exchange rates from an outside service. Whatever it sends is checked first; when anything is wrong, the last good
// values stay. What was stored last is remembered here, so a check that brings nothing new does not wake the database.
import express, { type Router } from 'express';
import { z } from 'zod';

import type { Config } from './config.ts';
import { isoTime, transaction, type Db } from './db.ts';
import { json } from './http.ts';
import type { createLimits } from './limits.ts';

const EVERY_MS = 30 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_BYTES = 256 * 1024;
const MAX_JUMP = 0.2;
const OUTDATED_MS = 3 * DAY;
const OFFICIAL_SOURCE = 'National Bank of Ethiopia';

/** Birr for one US dollar. Wide enough for years to come, and narrow enough to catch a misplaced point. */
const birr = z.number().min(20).max(2000);
const time = z.iso.datetime({ offset: true }).transform((v) => new Date(v))
  .refine((d) => d.getTime() > Date.UTC(2000, 0, 1) && d.getTime() < Date.now() + HOUR);
const answer = z.object({
  base_currency: z.literal('USD'), quote_currency: z.literal('ETB'),
  snapshot: z.unknown().optional(), previous: z.unknown().optional(), official: z.unknown().optional(),
});
const officialRate = z.object({ source: z.literal(OFFICIAL_SOURCE), rate: birr, effective_at: time });
const label = z.string().trim().min(1).max(100).regex(/^\P{C}+$/u);
const bankRow = z.object({ bank: label, buying: birr, selling: birr }).refine((r) => r.selling >= r.buying);
const previousSet = z.object({ effective_at: time, rates: z.array(z.unknown()).min(1).max(100) });
const bankSet = previousSet.extend({ source: label });

interface Row { bank: string; buying: number; selling: number }
interface Status { lastCheckedAt: string | null; lastSuccessAt: string | null; problem: string | null }
interface Official { day: number; rate: number }

/** Leaves out rows that make no sense, and banks that are listed twice with different numbers. */
function goodRows(rows: unknown[]): Row[] {
  const byBank = new Map<string, Row | null>();
  for (const row of rows) {
    const { data } = bankRow.safeParse(row);
    if (!data) continue;
    const key = data.bank.toLowerCase();
    const same = byBank.get(key);
    const clash = same === null || (same && (same.buying !== data.buying || same.selling !== data.selling));
    byBank.set(key, clash ? null : { bank: data.bank, buying: data.buying, selling: data.selling });
  }
  return [...byBank.values()].filter((r) => r !== null).sort((a, b) => (a.bank < b.bank ? -1 : 1));
}

/** Midnight in Addis Ababa (always UTC+3), so that a day has one value. */
const dayOf = (date: Date) => Math.floor((date.getTime() + 3 * HOUR) / DAY) * DAY - 3 * HOUR;

class Problem extends Error {}

async function download(url: string, timeoutMs: number): Promise<unknown> {
  let text = '';
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Problem(`The exchange rate service answered with an error (${response.status}).`);
    }
    const decoder = new TextDecoder();
    let size = 0;
    for await (const part of response.body ?? []) {
      size += part.byteLength;
      // Leaving the loop also ends the download.
      if (size > MAX_BYTES) throw new Problem('The exchange rate service sent far more than expected.');
      text += decoder.decode(part, { stream: true });
    }
  } catch (error) {
    throw error instanceof Problem ? error : new Problem('The exchange rate service could not be reached.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Problem('The exchange rate service sent something that cannot be read.');
  }
}

export type Rates = ReturnType<typeof createRates>;

export function createRates(config: Pick<Config, 'ratesUrl'>, db: Db, { timeoutMs = 15_000 } = {}) {
  let status: Status = { lastCheckedAt: null, lastSuccessAt: null, problem: null };
  /** What the database holds; null while that is unknown. */
  let stored: { official: Official | null; banks: string | null } | null = null;
  let running: Promise<Status> | null = null;
  let timer: NodeJS.Timeout | undefined;

  async function readStored() {
    const { rows: [row] } = await db.query(
      `select v.as_of, v.value from figure_values v join figures f on f.id = v.figure_id where f.feed = 'usd_official' order by v.as_of desc limit 1`);
    return { official: row ? { day: (row.as_of as Date).getTime(), rate: row.value as number } : null, banks: null };
  }

  async function saveOfficial(next: Official, acceptJump: boolean) {
    const last = stored!.official;
    if (last && (next.day < last.day || (next.day === last.day && next.rate === last.rate))) return;
    if (last && !acceptJump && Math.abs(next.rate / last.rate - 1) > MAX_JUMP) {
      throw new Problem(`The official rate changed from ${last.rate} to ${next.rate} birr at once, so it was not published automatically. Please compare it with the National Bank of Ethiopia.`);
    }
    await db.query(
      `insert into figure_values (figure_id, as_of, value) select id, $1, $2 from figures where feed = 'usd_official'
       on conflict (figure_id, as_of) do update set value = excluded.value`, [new Date(next.day), next.rate]);
    stored!.official = next;
  }

  async function saveBanks(sets: { at: Date; source: string; rows: Row[] }[]) {
    const all = JSON.stringify(sets);
    if (all === stored!.banks) return;
    await transaction(db, async (client) => {
      for (const [i, { at, source, rows }] of sets.entries()) {
        // The set before the newest only fills a gap: what we stored ourselves stays.
        await client.query(
          `insert into bank_rate_sets (effective_at, source, rates) values ($1, $2, $3) on conflict (effective_at) do ${i === 0
            ? 'update set source = excluded.source, rates = excluded.rates where (bank_rate_sets.source, bank_rate_sets.rates) is distinct from (excluded.source, excluded.rates)'
            : 'nothing'}`, [at, source, JSON.stringify(rows)]);
      }
    });
    stored!.banks = all;
  }

  async function check(acceptJump: boolean): Promise<Status> {
    const problems: string[] = [];
    /** Runs one part. A problem in it leaves the others alone. */
    const part = async (run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        if (error instanceof Problem) {
          problems.push(error.message);
          return;
        }
        // Unknown what was saved, so the next check looks again.
        stored = null;
        console.error('Exchange rates could not be saved:', (error as Error).message);
        problems.push('The rates could not be saved.');
      }
    };
    await part(async () => {
      const { data } = answer.safeParse(await download(config.ratesUrl!, timeoutMs));
      if (!data) throw new Problem('The exchange rate service sent something unexpected.');
      const official = officialRate.safeParse(data.official).data;
      const banks = bankSet.safeParse(data.snapshot).data;
      const rows = banks ? goodRows(banks.rates) : [];
      stored ??= await readStored();
      await part(async () => {
        if (!official) throw new Problem('The official rate is missing or makes no sense.');
        await saveOfficial({ day: dayOf(official.effective_at), rate: official.rate }, acceptJump);
      });
      await part(async () => {
        if (!banks || !rows.length) throw new Problem('The bank rates are missing or make no sense.');
        const before = previousSet.safeParse(data.previous).data;
        const older = before && before.effective_at < banks.effective_at ? goodRows(before.rates) : [];
        stored ??= await readStored();
        await saveBanks([{ at: banks.effective_at, source: banks.source, rows },
          ...(older.length ? [{ at: before!.effective_at, source: banks.source, rows: older }] : [])]);
      });
    });
    const now = new Date().toISOString();
    const problem = problems.length ? `${[...new Set(problems)].join(' ')} The last good rates stay in place.` : null;
    if (problem && problem !== status.problem) console.error('Exchange rates:', problem);
    status = { lastCheckedAt: now, lastSuccessAt: problem ? status.lastSuccessAt : now, problem };
    return status;
  }

  /** Calls at the same time share one check. Never fails: problems are in the status. */
  function refresh({ acceptJump = false, lookAgain = false } = {}): Promise<Status> {
    if (!config.ratesUrl) return Promise.resolve(getStatus());
    return running ??= (async () => {
      // Somebody may have changed the database outside this server.
      if (lookAgain) stored = null;
      try {
        return await check(acceptJump);
      } finally {
        running = null;
      }
    })();
  }

  function getStatus(): Status {
    return config.ratesUrl ? status : { ...status, problem: 'Exchange rates are switched off on this server.' };
  }

  return {
    refresh,
    getStatus,
    /** Checks now and about every half hour, without keeping the process alive. */
    start() {
      if (!config.ratesUrl) return;
      void refresh();
      timer = setInterval(() => void refresh(), EVERY_MS);
      timer.unref();
    },
    stop: () => clearInterval(timer),
  };
}

async function readBankRates(db: Db) {
  const { rows: [newest, before] } = await db.query<{ source: string; effectiveAt: string; at: Date; rates: Row[] }>(
    `select source, ${isoTime('effective_at')} as "effectiveAt", effective_at as at, rates from bank_rate_sets order by effective_at desc limit 2`);
  if (!newest) return null;
  const change = (now: number, then: number | undefined) => (then === undefined ? null : Number((now - then).toFixed(4)));
  return {
    source: newest.source, effectiveAt: newest.effectiveAt, outdated: Date.now() - newest.at.getTime() > OUTDATED_MS,
    rates: newest.rates.map((r) => {
      const old = before?.rates.find((b) => b.bank.toLowerCase() === r.bank.toLowerCase());
      return { ...r, buyingChange: change(r.buying, old?.buying), sellingChange: change(r.selling, old?.selling) };
    }).sort((a, b) => b.buying - a.buying || (a.bank < b.bank ? -1 : 1)),
  };
}

export function ratesRoutes(db: Db): Router {
  const router = express.Router();
  router.get('/bank-rates', json(async () => readBankRates(db)));
  return router;
}

/** Mounted inside the admin routes, after the check that the caller is an admin. */
export function ratesAdminRoutes(rates: Rates, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  router.get('/rates-feed', json(async () => rates.getStatus()));
  router.post('/rates-feed/refresh', limit('ratesRefresh'), json(async () => rates.refresh({ lookAgain: true })));
  return router;
}
