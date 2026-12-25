// For the preview: invented outlets, an invented AI, and things that already wait for review.
import { setTimeout as sleep } from 'node:timers/promises';

import type { Db } from '../src/db.ts';
import { AiUnavailable } from '../src/newsroom/ai.ts';
import { readOwn, saveDraft, type Draft } from '../src/newsroom/draft.ts';
import type { NewsroomOptions } from '../src/newsroom/newsroom.ts';
import { draftAnswerOf, fakeAi, goodBody } from './fake-ai.ts';
import { fakeInternet, type FakeStory } from './fake-outlets.ts';

const DAILY = 'https://daily.example';
const WEEKLY = 'https://weekly.example';
const SUBJECTS = ['coffee exporters', 'cement makers', 'private banks', 'flower farms', 'freight companies', 'textile factories', 'mobile money firms', 'insurers', 'hotels', 'importers of spare parts'];

function invent(n: number): FakeStory {
  const who = SUBJECTS[n % SUBJECTS.length]!;
  return { path: `/story-${n}`, title: `New rules planned for ${who} (invented story ${n})`, text: `This story is invented for the preview. The ministry said on Monday that ${who} would have to register again under a planned rule, an official told reporters.

${`Owners of ${who} said that they had expected the step, and asked for more time to prepare their papers. `.repeat(6)}

The rule would first be open for comments. No date for its start was given.` };
}

export function startFakeNewsroom() {
  const net = fakeInternet();
  const robot = fakeAi();
  const stand = { fails: false, options: {} as NewsroomOptions };
  const stories = [invent(1), invent(2)];
  // Older ones, which only the longer time frames find, and one that only an added topic finds.
  const older = [
    { ...invent(30), title: 'Seen 30 hours ago: new rules for flower farms (invented)', date: ago(30) }, { ...invent(60), title: 'Seen 60 hours ago: new rules for hotels (invented)', date: ago(60) },
    { ...invent(5), path: '/football', title: 'Football club plans a new stadium (invented)', date: ago(5) }];
  const page = ({ title, text }: FakeStory) => ({ body: `<title>${title}</title><article><h1>${title}</h1>${text!.split('\n\n').map((p) => `<p>${p}</p>`).join('')}</article>` });
  let headlines = 3;
  const weekly = () => {
    for (let n = 100; n < 100 + headlines; n++) net.pages.set(`${WEEKLY}/story-${n}`, page(invent(n)));
    net.pages.set(`${WEEKLY}/`, { body: Array.from({ length: headlines }, (_, i) => `<h2><a href="/story-${100 + i}">${invent(100 + i).title}</a></h2>`).join('') });
  };
  net.pages.set('https://closed.example/', { status: 403 });
  net.pages.set('https://robots.example/robots.txt', { body: 'User-agent: *\nContent-Signal: ai-input=no\nAllow: /' });
  net.pages.set('https://empty.example/', { body: '<p>Nothing here.</p>' });
  net.feed('https://new.example', [invent(201)]);
  net.pages.set('https://new.example/story-201', page(invent(201)));

  const { transport } = net;
  // Every look finds something new.
  net.transport = async (url, signal) => {
    if (url.href === `${DAILY}/feed/`) {
      net.feed(DAILY, [...stories.slice(-15), ...older]);
      for (const story of [...stories, ...older]) net.pages.set(`${DAILY}${story.path}`, page(story));
      stories.push(invent(stories.length + 1));
    }
    if (url.href === `${WEEKLY}/`) {
      weekly();
      headlines++;
    }
    return transport(url, signal);
  };
  const { pick } = robot;
  robot.pick = async (prompt, signal) => {
    const wanted = /Topics that the editor has added[^\n]*\nBEGIN DATA (\w+)\n([^]*?)\nEND DATA \1/.exec(prompt)?.[2] ?? '';
    const { stories: all } = await pick(prompt, signal);
    return { stories: all.filter(({ items: [n] }) => /football|sport/i.test(wanted) || !new RegExp(`^\\[${n}\\] [^\\n]*\\nTitle: Football`, 'm').test(prompt)) };
  };
  robot.draft = async (prompt) => {
    const [, name = 'the outlet', title = '', text = ''] = /Source \[0\]: ([^,\n]+), [^\n]*\nBEGIN DATA \w+\n(?:Title: )?([^\n]*)\n\n([^]*?)\nEND DATA/.exec(prompt) ?? [];
    return draftAnswerOf({ title: `Draft: ${title}`.slice(0, 150), body: goodBody(name), facts: [{ statement: 'A new rule is planned.', source: 0, quote: text.split(' ').slice(0, 9).join(' ') }] });
  };
  const answer = robot.ai.answer;
  stand.options = {
    web: { transport: (url, signal) => net.transport(url, signal), pauseMs: 300 },
    ai: {
      async answer(job) {
        await sleep(2000, undefined, { signal: job.signal });
        if (stand.fails) throw new AiUnavailable('Today\'s requests of the AI plan are used up (429). The stories stay for a later round.', new Date(Date.now() + 2.5 * 3_600_000));
        return answer(job);
      },
    },
  };
  return stand;
}

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);

export async function addWaiting(db: Db) {
  await db.query('delete from news_outlets');
  await db.query(`insert into news_outlets (name, url) values ('Example Daily', '${DAILY}/'), ('Example Weekly', '${WEEKLY}/'), ('Example Closed', 'https://closed.example/')`);
  const own = await readOwn(db);
  // The preview's words and figures are samples, which real drafts never use.
  const { rows: terms } = await db.query<{ id: string }>('select id from terms order by term limit 2');
  const { rows: figures } = await db.query<{ id: string }>('select id from figures where visible order by position limit 1');
  const daily = { name: 'Example Daily', url: `${DAILY}/capital-rule` };
  const weekly = { name: 'Example Weekly', url: `${WEEKLY}/capital-rule` };
  const article = (over: Partial<Draft['article']>): Draft['article'] => ({
    kind: 'news', topic: 'finance', level: null, title: '', summary: '', keyPoints: [], body: '', imageUrl: null, imageAlt: '', imageCredit: '', sources: [daily],
    seoTitle: '', seoDescription: '', writerId: null, videoId: null, termIds: [], figureIds: [], isSample: false, visibility: 'private', ...over });
  const fact = (statement: string, quote: string, source = daily, confirmed = true) => ({ statement, quote, sourceName: source.name, sourceUrl: source.url, confirmed });
  const drafts: [number, Draft][] = [
    [1, {
      article: article({
        title: 'Banks would get four years to raise more capital', summary: 'A planned rule asks every bank to hold more money of its own. Smaller banks may have to join forces.',
        keyPoints: ['Every bank would need more capital.', 'The change would be spread over four years.', 'Mergers would be allowed.'],
        body: `Banks in Ethiopia would have to hold more money of their own under a planned rule, according to [Example Daily](${daily.url}). They would get four years to raise it.

## Why it matters

Capital is the money that owners put into a bank. It covers losses before customers are touched, so more of it makes a bank safer.

- Large banks already hold most of what would be needed.
- Smaller ones could sell shares or merge.

## What happens next

The plan is open for comments, [Example Weekly](${weekly.url}) reports. No final date is known. This text is invented for the preview.`,
        sources: [daily, weekly], seoTitle: 'Ethiopian banks: four years to raise capital', seoDescription: 'A planned rule asks banks in Ethiopia to hold more capital. What it means for large and small banks.',
        videoId: own.videos[0]?.id ?? null, termIds: terms.map((t) => t.id), figureIds: figures.map((f) => f.id) }),
      notes: {
        homePlace: 'top', fiveLine: 'Banks would get four years to raise more capital', placeReason: 'It touches every bank and its customers, so it fits Finance and the top of the homepage.',
        facts: [fact('Banks would have four years.', 'lenders would be given four years to comply'), fact('The plan is open for comments.', 'the draft is open for comments', weekly)], warnings: [] },
    }],
    [5, {
      article: article({
        topic: 'markets', title: 'Coffee sales abroad are rising, exporters say', summary: 'Exporters report higher sales, helped by better prices.', keyPoints: ['Sales are up.', 'Prices helped.'],
        body: `Coffee exporters sold more abroad this season, according to [Example Daily](${DAILY}/coffee). They name better prices as the main reason.

One exporter expects sales of 640 million dollars by the end of the season. The outlet gives no figure for the season before, so the size of the rise is not known.

This text is invented for the preview.`, sources: [{ name: 'Example Daily', url: `${DAILY}/coffee` }], seoTitle: 'Coffee exports are rising', seoDescription: 'Exporters report higher coffee sales abroad.' }),
      notes: {
        homePlace: 'five', fiveLine: 'Coffee exporters report higher sales', placeReason: 'Coffee is the largest export, so it fits Markets and Today in five.',
        facts: [fact('Prices are the main reason.', 'better prices were the main reason', { name: 'Example Daily', url: `${DAILY}/coffee` }),
          fact('Sales may reach 640 million dollars.', 'we expect 640 million dollars this season', { name: 'Example Daily', url: `${DAILY}/coffee` }, false)],
        warnings: ['These numbers are in no source: 640.', 'One fact has a quote that was not found in its source.', 'Only one source reports this.'] },
    }],
    [20, {
      article: article({
        kind: 'explainer', level: 'basics', topic: 'finance', title: 'What is a treasury bill?', summary: 'A short loan to the government, and why banks and others buy it.', keyPoints: ['It is a loan of less than a year.', 'Buyers pay less than they get back.'],
        body: `A treasury bill is a loan to the government that ends within a year. The buyer pays a little less than the amount on the bill and gets the full amount at the end.

## Why it is in the news

Demand at the last auctions was strong, according to [Example Weekly](${WEEKLY}/bills). When many people want to buy, the government has to pay less for the loan.

This text is invented for the preview.`, sources: [{ name: 'Example Weekly', url: `${WEEKLY}/bills` }], termIds: terms.slice(0, 1).map((t) => t.id) }),
      notes: {
        homePlace: 'none', fiveLine: '', placeReason: 'It explains a basic word, so it fits Learn better than the homepage.',
        facts: [fact('Demand was strong.', 'bids were well above the amount on offer', { name: 'Example Weekly', url: `${WEEKLY}/bills` })], warnings: ['Only one source reports this.'] },
    }],
  ];
  for (const [hours, draft] of drafts) {
    const id = await saveDraft(db, draft, [], async () => {});
    await db.query('update content set awaiting_since = $2, created_at = $2 where id = $1', [id, ago(hours)]);
  }
  await db.query(
    `insert into content (title, synopsis, source, youtube_id, awaiting_review, awaiting_since, created_at)
     values ('Video from the channel that waits for review', 'Its transcript is still missing.', 'youtube', '51Un0C2o1B0', true, $1, $1)`, [ago(3)]);
}
