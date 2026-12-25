// The admin addresses for outlets and drafting. Mounted inside the admin routes, after the check that the caller is an admin.
import express, { type Router } from 'express';
import { z } from 'zod';

import { needed, text } from '../article-input.ts';
import { isId } from '../content.ts';
import type { Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { json, parse } from '../http.ts';
import type { createLimits } from '../limits.ts';
import { oneLine } from './html.ts';
import { OUTLET, type Newsroom } from './newsroom.ts';

const outletInput = z.strictObject({ name: needed(100, 'The name'), url: text(1000, 'The address'), enabled: z.boolean() });
const LIMIT = 'The daily limit must be a whole number from 1 to 20.';
const TOPIC = 'Each added topic needs 2 to 60 characters.';
const topic = z.string({ error: TOPIC }).transform((t) => oneLine(t.replace(/\p{Cf}|\p{Zl}|\p{Zp}/gu, ' '), 1000)).refine((t) => t.length >= 2 && t.length <= 60, { error: TOPIC });
const settings = z.strictObject({
  enabled: z.boolean(), dailyLimit: z.int({ error: LIMIT }).min(1, { error: LIMIT }).max(20, { error: LIMIT }),
  extraTopics: z.array(topic).max(10, { error: 'There can be at most 10 added topics.' })
    .refine((all) => new Set(all.map((t) => t.toLowerCase())).size === all.length, { error: 'The same topic is in the list twice.' }),
}).partial();
const HOURS = 'The time frame must be 24, 36 or 72 hours.';
const runInput = z.strictObject({ hours: z.literal([24, 36, 72], { error: HOURS }).default(24) });

export function newsroomRoutes(db: Db, newsroom: Newsroom, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  const body = express.json({ limit: '10kb' });
  const idOf = (value: unknown) => {
    if (!isId(value)) throw new ApiError('not_found', 'This outlet no longer exists.');
    return value;
  };

  router.get('/outlets', json(async () => (await db.query(`select ${OUTLET} from news_outlets order by lower(name), id`)).rows));
  router.post('/outlets', limit('outletSave'), body, json(async (req) => newsroom.saveOutlet(null, parse(outletInput, req.body))));
  router.put('/outlets/:id', limit('outletSave'), body, json(async (req) => newsroom.saveOutlet(idOf(req.params.id), parse(outletInput, req.body))));
  // Its stories stay remembered, and so do the drafts and articles made from them.
  router.delete('/outlets/:id', json(async (req) => {
    const { rowCount } = await db.query('delete from news_outlets where id = $1', [idOf(req.params.id)]);
    if (!rowCount) throw new ApiError('not_found', 'This outlet no longer exists.');
  }));

  router.get('/newsroom', json(async () => newsroom.getStatus()));
  router.put('/newsroom', body, json(async (req) => newsroom.set(parse(settings, req.body))));
  router.post('/newsroom/run', limit('newsroomRun'), body, json(async (req) => newsroom.runNow(parse(runInput, req.body ?? {}).hours)));
  return router;
}
