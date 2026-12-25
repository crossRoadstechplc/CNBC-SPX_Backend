// The homepage: what an admin chose, completed with the newest public items. Nothing is cached, so an item that was
// just made private is gone from the very next answer. One visit costs seven queries.
import { z } from 'zod';

import { CONTENT_CARD, isId } from './content.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { LEARN_ORDER, LEVELS, readFigures, readTopics, SUMMARY, type Kind, type Level } from './editorial.ts';
import { readMarkets } from './prices/shown.ts';

export const BLOCKS = ['stage', 'board', 'top', 'topics', 'start', 'voices', 'videos'] as const;
type Block = (typeof BLOCKS)[number];

const SHELF = 12;
const VOICES = 6;
const NEXT = 3;
const PER_LEVEL = 3;

const id = (what: string) => z.string().refine(isId, { error: `Please choose ${what} from the list.` });
const seconds = z.int({ error: 'The start and end of the video must be whole seconds.' })
  .min(0, { error: 'The start and end of the video cannot be below 0.' }).max(86_400, { error: 'The start or end of the video is too late.' });
const short = (max: number, what: string) => z.string().trim().max(max, { error: `${what} can have at most ${max} characters.` });
const once = (values: string[]) => new Set(values.map((v) => v.toLowerCase())).size === values.length;

export const homepageSettings = z.strictObject({
  stage: z.strictObject({
    videoId: id('the featured video').nullable(),
    headline: short(200, 'The headline'),
    summary: short(500, 'The text under the headline'),
    startSeconds: seconds,
    endSeconds: seconds.nullable(),
  }).refine((s) => s.endSeconds === null || s.endSeconds > s.startSeconds, { error: 'The end of the video part must be after its start.' }),
  nextVideoIds: z.array(id('a video')).max(NEXT, { error: 'Choose at most 3 next videos.' })
    .refine(once, { error: 'The same video is chosen twice under next videos.' }),
  five: z.array(z.strictObject({ articleId: id('an article'), line: short(200, 'A line in "Today in five"') }))
    .max(5, { error: '"Today in five" can have at most 5 lines.' })
    .refine((lines) => once(lines.map((l) => l.articleId)), { error: 'The same article is chosen twice in "Today in five".' }),
  topStoryId: id('the top story').nullable(),
  blocks: z.array(z.strictObject({ block: z.enum(BLOCKS), visible: z.boolean() }))
    .refine((b) => b.length === BLOCKS.length && new Set(b.map((x) => x.block)).size === BLOCKS.length,
      { error: 'Every part of the homepage must be in the list once.' })
    .refine((b) => b[0]?.block === 'stage', { error: 'The featured video always comes first on the homepage.' }),
});
export type HomepageSettings = z.output<typeof homepageSettings>;

const videoIds = (s: HomepageSettings) => [s.stage.videoId, ...s.nextVideoIds].filter((v) => v !== null);
const articleIds = (s: HomepageSettings) => [s.topStoryId, ...s.five.map((f) => f.articleId)].filter((v) => v !== null);

/** Which of the ids still exist, as videos or as articles. */
async function existing(db: Pick<Db, 'query'>, settings: HomepageSettings[]) {
  const ids = settings.flatMap((s) => [...videoIds(s), ...articleIds(s)]);
  const { rows } = await db.query('select id, kind from content where id = any($1::uuid[])', [ids]);
  const kinds = new Map(rows.map((r) => [r.id as string, r.kind as string]));
  return {
    video: (v: string) => kinds.get(v.toLowerCase()) === 'video',
    article: (a: string) => (kinds.get(a.toLowerCase()) ?? 'video') !== 'video',
  };
}

/** Private items are fine: they simply do not show until they are public. */
export async function checkHomepage(db: Db, settings: HomepageSettings) {
  const there = await existing(db, [settings]);
  const missing = (what: string) => new ApiError('invalid', `${what} no longer exists. Please choose another one.`);
  if (settings.stage.videoId && !there.video(settings.stage.videoId)) throw missing('The featured video');
  if (!settings.nextVideoIds.every(there.video)) throw missing('One of the next videos');
  if (settings.topStoryId && !there.article(settings.topStoryId)) throw missing('The top story');
  if (!settings.five.every((f) => there.article(f.articleId))) throw missing('An article in "Today in five"');
}

const emptyStage = { videoId: null, headline: '', summary: '', startSeconds: 0, endSeconds: null };

/** Both versions for the editor, without items that were deleted since, so that saving again just works. */
export async function readHomepageSettings(db: Db) {
  const { rows: [row] } = await db.query('select draft, published, published_at from homepage');
  const there = await existing(db, [row.draft, row.published]);
  const clean = (s: HomepageSettings): HomepageSettings => ({
    ...s,
    // The headline and times belong to the video, so they go with it.
    stage: s.stage.videoId && !there.video(s.stage.videoId) ? emptyStage : s.stage,
    nextVideoIds: s.nextVideoIds.filter(there.video),
    five: s.five.filter((f) => there.article(f.articleId)),
    topStoryId: s.topStoryId && there.article(s.topStoryId) ? s.topStoryId : null,
  });
  return {
    draft: clean(row.draft), published: clean(row.published),
    publishedAt: row.published_at ? (row.published_at as Date).toISOString() : null,
  };
}

interface Video { id: string; title: string; caption: string; topic: string | null }
interface Article { id: string; kind: Kind; topic: string | null; title: string; level: Level | null }

/** The first item that is not used elsewhere on the page, or else simply the first. */
const prefer = <T extends { id: string }>(items: T[], used: Set<string>): T | null =>
  items.find((i) => !used.has(i.id)) ?? items[0] ?? null;

/** The same for visitors and in the preview: only public items. */
export async function getHomepage(db: Db, version: 'draft' | 'published') {
  const { rows: [row] } = await db.query(`select ${version} as settings from homepage`);
  const settings: HomepageSettings = row.settings;
  const blocks = settings.blocks.filter((b) => b.visible).map((b) => b.block);
  const shown = (block: Block) => blocks.includes(block);

  // Enough of the newest items for every place, and the chosen ones, in one query for each kind of item.
  const newest = 'order by published_at desc, id desc';
  const [videos, articles, topics, board, markets] = await Promise.all([
    db.query<Video>(
      `select ${CONTENT_CARD} from (
         select *, row_number() over (${newest}) as place, row_number() over (partition by topic ${newest}) as topic_place
         from content where kind = 'video' and visibility = 'public') content
       where place <= ${SHELF + NEXT + 1} or (topic is not null and topic_place <= ${NEXT + 2}) or id = any($1::uuid[])
       order by content.published_at desc, content.id desc`, [videoIds(settings)]).then((r) => r.rows),
    db.query<Article & { learn_place: number | null }>(
      `select ${SUMMARY}, case when a.kind = 'explainer' then a.learn_place::int end as learn_place from (
         select a.*, row_number() over (partition by kind ${newest}) as place,
           row_number() over (partition by topic, kind ${newest}) as topic_place,
           row_number() over (partition by kind, level order by ${LEARN_ORDER}) as learn_place
         from content a where kind <> 'video' and visibility = 'public') a
       where a.place <= ${VOICES + 1} or (a.topic is not null and a.topic_place <= 2)
         or (a.kind = 'explainer' and a.learn_place <= ${PER_LEVEL}) or a.id = any($1::uuid[])
       order by a.published_at desc, a.id desc`, [articleIds(settings)]).then((r) => r.rows),
    shown('topics') ? readTopics(db, false) : [],
    shown('board') ? readFigures(db, 'f.visible and f.on_board and newest.value is not null') : [],
    shown('board') ? readMarkets(db, true) : [],
  ]);
  const learnPlace = new Map(articles.map((a) => [a.id, a.learn_place]));
  for (const article of articles) delete (article as Partial<typeof article>).learn_place;
  const byId = <T extends { id: string }>(items: T[], wanted: string | null) => items.find((i) => i.id === wanted?.toLowerCase());

  const usedVideos = new Set<string>();
  const take = <T extends { id: string }>(items: T[], used: Set<string>) => {
    for (const item of items) used.add(item.id);
    return items;
  };

  let stage = null;
  let nextVideos: Video[] = [];
  if (shown('stage') && videos.length) {
    const chosen = byId(videos, settings.stage.videoId);
    const chosenNext = settings.nextVideoIds.map((v) => byId(videos, v)).filter((v) => v !== undefined);
    // A video that another place asked for is only used here when there is nothing else.
    const video = chosen ?? prefer(videos, new Set(chosenNext.map((v) => v.id)))!;
    // The admin's words and times are for the video they chose, not for one that stands in for it.
    const text = chosen || !settings.stage.videoId ? settings.stage : emptyStage;
    stage = {
      video, headline: text.headline || video.title, summary: text.summary || video.caption,
      startSeconds: text.startSeconds, endSeconds: text.endSeconds,
    };
    take([video], usedVideos);
    nextVideos = take(chosenNext.filter((v) => v.id !== video.id), usedVideos);
    nextVideos = [...nextVideos, ...take(videos.filter((v) => !usedVideos.has(v.id)).slice(0, NEXT - nextVideos.length), usedVideos)];
  }

  const usedArticles = new Set<string>();
  const five = shown('top')
    ? settings.five.flatMap(({ articleId, line }) => {
      const article = byId(articles, articleId);
      return article ? [{ articleId: article.id, line: line || article.title }] : [];
    })
    : [];
  const news = articles.filter((a) => a.kind === 'news');
  const topStory = shown('top') ? byId(articles, settings.topStoryId) ?? news[0] ?? articles[0] ?? null : null;
  if (topStory) usedArticles.add(topStory.id);

  const inTopics = topics.map((topic) => {
    const mine = articles.filter((a) => a.topic === topic.slug);
    const stories = mine.filter((a) => a.kind === 'news');
    return {
      topic,
      video: prefer(videos.filter((v) => v.topic === topic.slug), usedVideos),
      article: prefer(stories.length ? stories : mine.filter((a) => a.kind === 'opinion'), usedArticles),
      explainer: prefer(mine.filter((a) => a.kind === 'explainer'), usedArticles),
    };
  });

  const start = !shown('start') ? [] : LEVELS.map((level) => ({
    level,
    articles: articles.filter((a) => a.level === level && learnPlace.get(a.id)! <= PER_LEVEL)
      .sort((a, b) => learnPlace.get(a.id)! - learnPlace.get(b.id)!),
  })).filter((l) => l.articles.length);

  const opinions = articles.filter((a) => a.kind === 'opinion');
  const otherOpinions = opinions.filter((a) => !usedArticles.has(a.id));
  const otherVideos = videos.filter((v) => !usedVideos.has(v.id));
  return {
    blocks, stage, nextVideos, board, markets, five, topStory, topics: inTopics, start,
    voices: shown('voices') ? (otherOpinions.length ? otherOpinions : opinions).slice(0, VOICES) : [],
    videos: shown('videos') ? (otherVideos.length ? otherVideos : videos).slice(0, SHELF) : [],
  };
}
