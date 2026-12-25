// The AI behind the drafts. The newsroom only knows the interface Ai, so another service needs one more function like createGemini
// and a line in createAi. Only public news text and our own public titles are ever sent, never anything about people who use the site.
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

import type { Config } from '../config.ts';

export interface AiJob<T> {
  system: string;
  prompt: string;
  /** What the answer must look like. Kept simple: lengths and other rules are checked by the newsroom itself. */
  schema: z.ZodType<T>;
  signal: AbortSignal;
}
export interface Ai { answer<T>(job: AiJob<T>): Promise<T> }

/** The service does not work now, for any story. The text is in plain words, without anything the service said. */
export class AiUnavailable extends Error {
  /** From when it accepts requests again, if a limit was reached and it said so. */
  readonly readyAt: Date | null;
  constructor(message: string, readyAt: Date | null = null) {
    super(message);
    this.readyAt = readyAt;
  }
}
/** It answered, but not with what was asked. */
export class AiBadAnswer extends Error {}

export interface GeminiOptions {
  /** For tests: a stand-in for Google. */
  url?: string;
  timeoutMs?: number;
  /** Between two requests. The free plan allows only a few a minute. */
  pauseMs?: number;
  /** Before the one new try after an error on Google's side. */
  retryMs?: number;
}

const MAX_BYTES = 2 * 1024 * 1024;

const result = z.object({
  status: z.string(),
  steps: z.array(z.object({
    type: z.string(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  })).optional(),
});

const LONGEST_WAIT_MS = 26 * 3_600_000;
const LONG_WAIT_MS = 10 * 60_000;

/** Retry-After is a number of seconds or a date. What cannot be true counts as unknown: a day's limit ends within a day. */
function readyAfter(value: string | null): Date | null {
  const text = value?.trim() ?? '';
  const wait = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : / GMT$/.test(text) ? Date.parse(text) - Date.now() : NaN;
  return wait > 0 && wait <= LONGEST_WAIT_MS ? new Date(Date.now() + wait) : null;
}

const pacificHour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
/** The next midnight in California, when Google starts to count the requests of a day again. It is 7:00 UTC in summer and 8:00 in winter. */
export function nextQuotaDay(now = new Date()): Date {
  const time = new Date(now);
  time.setUTCMinutes(0, 0, 0);
  do time.setTime(time.getTime() + 3_600_000); while (Number(pacificHour.format(time)) !== 0);
  return time;
}

/** Google Gemini, Interactions API. https://aistudio.google.com/docs/structured-output */
export function createGemini(key: string, model: string, {
  url = 'https://generativelanguage.googleapis.com/v1beta/interactions', timeoutMs = 150_000, pauseMs = 13_000, retryMs = 30_000,
}: GeminiOptions = {}): Ai {
  let nextAt = 0;

  /** The answer, or the number of an error that may be over in a moment. */
  async function once(body: string, signal: AbortSignal): Promise<unknown> {
    const now = Date.now();
    if (nextAt > now) await sleep(nextAt - now, undefined, { signal });
    nextAt = Date.now() + pauseMs;
    let status = 0;
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: { 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20', 'x-goog-api-key': key }, body,
      });
      status = response.status;
      if (!response.ok) {
        // Google's own words are read only to recognise a wrong key. They are never passed on or logged.
        const text = (await response.text()).slice(0, 10_000);
        if (status === 429) {
          const readyAt = readyAfter(response.headers.get('retry-after'));
          throw new AiUnavailable(readyAt && readyAt.getTime() - Date.now() > LONG_WAIT_MS
            ? 'Today\'s requests of the AI plan are used up (429). The stories stay for a later round.'
            : 'The AI service allows no more requests for now (429): the plan\'s limit is reached. The stories stay for a later round.', readyAt);
        }
        if (status === 401 || status === 403 || (status === 400 && /api.?key/i.test(text))) {
          throw new AiUnavailable('The AI service does not accept the key. Please check GEMINI_API_KEY on the server.');
        }
        if (status === 404) throw new AiUnavailable('The AI service does not know the model. Please check AI_MODEL on the server.');
        if (status >= 500) return status;
        throw new AiUnavailable(`The AI service refused the request (${status}).`);
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of response.body ?? []) {
        size += part.byteLength;
        if (size > MAX_BYTES) throw new AiBadAnswer('The AI service sent far more than expected.');
        parts.push(part);
      }
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof AiUnavailable || error instanceof AiBadAnswer) throw error;
      if (error instanceof SyntaxError) throw new AiBadAnswer('The AI service sent something that cannot be read.');
      return 0;
    }
  }

  return {
    async answer({ system, prompt, schema, signal }) {
      const { $schema: _, ...wanted } = z.toJSONSchema(schema) as Record<string, unknown>;
      const body = JSON.stringify({
        model, system_instruction: system, input: prompt,
        // Google keeps nothing for later retrieval. What it may do with texts on the free plan is in its terms; see the README.
        store: false,
        response_format: { type: 'text', mime_type: 'application/json', schema: wanted },
        generation_config: { thinking_level: 'medium', max_output_tokens: 32_768 },
      });
      let answer = await once(body, signal);
      if (typeof answer === 'number') {
        await sleep(retryMs, undefined, { signal });
        answer = await once(body, signal);
      }
      if (typeof answer === 'number') {
        throw new AiUnavailable(answer ? `The AI service has a problem of its own (${answer}). The stories stay for a later round.`
          : 'The AI service could not be reached. The stories stay for a later round.');
      }
      const { data } = result.safeParse(answer);
      if (data?.status !== 'completed') throw new AiBadAnswer('The AI did not finish its answer.');
      const text = (data.steps ?? []).filter((s) => s.type === 'model_output')
        .flatMap((s) => s.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new AiBadAnswer('The AI sent something that cannot be read.');
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new AiBadAnswer('The AI sent something other than what was asked.');
      return parsed.data;
    },
  };
}

/** Null without a key: outlets can still be managed, but nothing is drafted. */
export const createAi = (config: Pick<Config, 'geminiApiKey' | 'aiModel'>): Ai | null =>
  config.geminiApiKey ? createGemini(config.geminiApiKey, config.aiModel) : null;
