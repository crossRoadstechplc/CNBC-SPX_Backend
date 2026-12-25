// A stand-in for the AI service. It "chooses" everything and "writes" from the prompt itself, so its drafts pass the checks.
import type { Ai, AiJob } from '../src/newsroom/ai.ts';
import { PICK_SYSTEM, type DraftAnswer, type Picks } from '../src/newsroom/prompts.ts';

/** A text that has nothing in common with a source but the words it is given. */
export const goodBody = (source: string, words = '') => `Companies in Ethiopia may soon feel a change, according to ${source}. ${words}

## What it means

The report describes a plan and gives its main points. It does not say when the plan starts, and nobody has published the full details so far.

- Firms would have to prepare.
- Customers may notice little at first.

The people behind the plan expect questions, and the report says that more information will follow. Until then, much of the effect stays open.`;

/** The text may be written as a whole here; the AI sends it in parts. */
export const draftAnswerOf = ({ body = goodBody('the outlet'), ...over }: Partial<Omit<DraftAnswer, 'body'>> & { body?: string | readonly string[] } = {}): DraftAnswer => ({
  kind: 'news', topic: 'finance', level: null, title: 'A change is coming for companies', summary: 'A new plan would change how firms work.',
  keyPoints: ['Firms would have to prepare.', 'Many details are still open.'], body: typeof body === 'string' ? body.split(/\n+/) : [...body], seoTitle: 'A change for companies',
  seoDescription: 'What a new plan would mean for firms in Ethiopia.', homePlace: 'five', fiveLine: 'A new plan changes how firms work',
  placeReason: 'It touches many firms.', video: null, terms: [], figures: [], facts: [], ...over });

export function fakeAi() {
  const fake = {
    jobs: [] as { pick: boolean; system: string; prompt: string }[],
    /** Tests replace these two. By default every item becomes a story of its own. */
    pick: (async (prompt) => ({ stories: [...prompt.matchAll(/^\[(\d+)\] /gm)].map((m) => ({ items: [Number(m[1])], reason: 'It matters.' })) })) as (prompt: string, signal: AbortSignal) => Promise<Picks>,
    draft: (async (prompt) => {
      const [, name = '', text = ''] = /Source \[0\]: ([^,\n]+), [^\n]*\nBEGIN DATA \w+\n[^]*?\n\n([^]*?)\nEND DATA/.exec(prompt) ?? [];
      return draftAnswerOf({ body: goodBody(name), facts: [{ statement: 'There is a plan.', source: 0, quote: text.split(' ').slice(0, 8).join(' ') }] });
    }) as (prompt: string, signal: AbortSignal) => Promise<DraftAnswer>,
    ai: null as unknown as Ai,
  };
  fake.ai = {
    async answer<T>({ system, prompt, schema, signal }: AiJob<T>) {
      const pick = system === PICK_SYSTEM;
      fake.jobs.push({ pick, system, prompt });
      return schema.parse(await (pick ? fake.pick : fake.draft)(prompt, signal));
    },
  };
  return fake;
}
