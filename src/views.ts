// Counts plays of public videos on our own site and apps. What tells a repeat from a new play stays in memory, as a hash
// that means nothing outside this process: neither addresses nor who watched what are stored or logged.
import express, { type Request, type Router } from 'express';
import { createHmac, randomBytes } from 'node:crypto';

import type { Config } from './config.ts';
import { isId } from './content.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { json } from './http.ts';
import { addressKey, type createLimits } from './limits.ts';
import type { CurrentUser, Sessions } from './session.ts';

export interface ViewOptions {
  /** For tests. */
  repeatMs?: number;
  maxRemembered?: number;
}

export function viewRoutes(
  config: Config, db: Db, sessions: Sessions, limit: ReturnType<typeof createLimits>,
  { repeatMs = 30 * 60_000, maxRemembered = 50_000 }: ViewOptions = {},
): Router {
  const secret = randomBytes(32);
  /** When each play stops hiding its repeats. All wait equally long, so the oldest are always in front. */
  const recent = new Map<string, number>();

  /** Many people share one address on mobile networks, so an account or else the kind of browser tells them apart. */
  function keyOf(req: Request, user: CurrentUser | null, video: string) {
    const who = user ? ['account', user.id] : ['address', addressKey(config, req), (req.headers['user-agent'] ?? '').slice(0, 300)];
    return createHmac('sha256', secret).update(JSON.stringify([video.toLowerCase(), ...who])).digest('base64url').slice(0, 24);
  }

  /** False for a repeat. Remembers a new play at once, so that simultaneous requests count once. */
  function isNew(key: string) {
    const now = performance.now();
    for (const [old, until] of recent) {
      if (until > now) break;
      recent.delete(old);
    }
    if (recent.has(key)) return false;
    if (recent.size >= maxRemembered) recent.delete(recent.keys().next().value!);
    recent.set(key, now + repeatMs);
    return true;
  }

  const router = express.Router();
  router.post('/content/:id/views', limit('view'), json(async (req, res) => {
    const gone = () => new ApiError('not_found', 'This video is no longer available.');
    const { id } = req.params;
    if (!isId(id)) throw gone();
    const user = await sessions.currentUser(req, res);
    const key = keyOf(req, user, id);
    const counts = !user?.isAdmin && isNew(key);
    let found = false;
    try {
      const { rowCount } = await db.query(
        `${counts ? 'update content set view_count = view_count + 1' : 'select 1 from content'} where id = $1 and kind = 'video' and visibility = 'public'`, [id]);
      found = rowCount === 1;
    } finally {
      if (counts && !found) recent.delete(key);
    }
    if (!found) throw gone();
  }));
  return router;
}
