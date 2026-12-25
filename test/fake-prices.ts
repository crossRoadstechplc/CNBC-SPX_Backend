// For tests and the preview: outlets of prices in memory, and an AI that says what it is told.
import type { Ai, AiJob } from '../src/newsroom/ai.ts';
import type { PricesAnswer } from '../src/prices/ask.ts';
import { PRICES_SYSTEM } from '../src/prices/ask.ts';

export function fakePriceAi() {
  const fake = {
    prompts: [] as string[],
    /** By default it copies the first number behind each name. */
    say: (async (prompt) => {
      const [list = '', page = ''] = [...prompt.matchAll(/BEGIN DATA (\w+)\n([^]*?)\nEND DATA \1/g)].map((m) => m[2]!);
      return [...list.matchAll(/^\[(\d+)\] ([^\n(]+?) \(([^)]+)\)/gm)].flatMap(([, n, name, code]) => {
        const [quote, number] = new RegExp(`(?:${name}|\\b${code}\\b)[^\\d]*([\\d.,]*\\d)`).exec(page) ?? [];
        return quote ? [{ item: Number(n), value: Number(number!.replaceAll(',', '')), selling: null, unit: '', quote }] : [];
      });
    }) as (prompt: string, signal: AbortSignal) => Promise<PricesAnswer['prices']>,
    ai: null as unknown as Ai,
  };
  fake.ai = {
    async answer<T>({ system, prompt, schema, signal }: AiJob<T>) {
      if (system !== PRICES_SYSTEM) throw new Error('Not a question about prices.');
      fake.prompts.push(prompt);
      return schema.parse({ prices: await fake.say(prompt, signal) });
    },
  };
  return fake;
}
