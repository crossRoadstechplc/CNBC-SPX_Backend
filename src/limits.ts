import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { isIP } from 'node:net';

import type { Config } from './config.ts';
import { ApiError } from './errors.ts';

const MINUTE = 60_000;
/** [requests, window]. Generous, because many people can share one address on mobile and office networks. */
export const LIMITS = {
  all: [600, MINUTE],
  signIn: [30, 5 * MINUTE],
  sitePass: [10, 5 * MINUTE],
  like: [240, MINUTE],
  comment: [20, MINUTE],
  share: [30, MINUTE],
  shareLoggedOut: [10, MINUTE],
  view: [120, MINUTE],
  report: [30, MINUTE],
  // The website searches while somebody types.
  search: [300, MINUTE],
  members: [120, MINUTE],
  memberChange: [60, MINUTE],
  ratesRefresh: [5, 5 * MINUTE],
  youtubeCheck: [5, 5 * MINUTE],
  newsroomRun: [5, 5 * MINUTE],
  outletSave: [20, 5 * MINUTE],
  pricesRun: [5, 5 * MINUTE],
  youtubePage: [60, 5 * MINUTE],
  youtubeAdmin: [60, MINUTE],
} satisfies Record<string, [number, number]>;
export type LimitName = keyof typeof LIMITS;

/** The caller's network address. One home can have a whole block of IPv6 addresses, so those are the same here. */
export function addressKey(config: Pick<Config, 'trustProxy'>, req: Request): string {
  if (config.trustProxy === 'cloudflare') {
    // Cloudflare replaces whatever the client put in this header.
    const header = req.headers['cf-connecting-ip'];
    if (typeof header === 'string' && isIP(header)) return ipKeyGenerator(header);
  }
  return ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown');
}

/**
 * The database limits each account. These count per network address, for callers without an account or with many. Kept in memory: exact for one server; with several, each counts separately.
 */
export function createLimits(config: Config, overrides: Partial<Record<LimitName, number>> = {}) {
  return (name: LimitName) => rateLimit({
    windowMs: LIMITS[name][1],
    limit: overrides[name] ?? LIMITS[name][0],
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => addressKey(config, req),
    handler: (_req, _res, next) => next(
      new ApiError('rate_limited', 'Too many attempts. Please wait a moment and try again.')),
  });
}
