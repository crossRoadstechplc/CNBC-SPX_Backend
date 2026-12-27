// One password for the whole site, while it is not public yet. Off without SITE_PASSWORD. The website makes and checks the same passes with
// the same password, so the format here must not change on one side only. Neither the password nor a pass is ever logged.
import express, { type RequestHandler, type Router } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { ApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';

const DAY = 86_400;
const LIFETIME = 30 * DAY;
/** A little more than the lifetime, for clocks that differ. */
const FURTHEST = 31 * DAY;

/** Constant time, also for values of different lengths. */
const same = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => createHash('sha256').update(v).digest());
  return timingSafeEqual(x!, y!);
};

/** `<expires>.<signature>`, expires in seconds since 1970. */
export const makePass = (password: string, expires: number) =>
  `${expires}.${createHmac('sha256', password).update(`site-pass:${expires}`).digest('base64url')}`;

export function isPass(password: string, pass: unknown, now = Date.now() / 1000): boolean {
  const match = typeof pass === 'string' ? /^([1-9]\d{0,11})\.[\w-]{43}$/.exec(pass) : null;
  if (!match) return false;
  const expires = Number(match[1]);
  return same(pass as string, makePass(password, expires)) && expires > now && expires <= now + FURTHEST;
}

/**
 * Below /api, what a browser opens by itself on the way to Google and back, when it cannot send a header. None of these shows content, and the code
 * they end with is only good for a session together with a pass. Compared exactly, so that anything else is locked. The pages for the owner of the
 * YouTube channel are in front of the lock in app.ts.
 */
const OPEN = new Set(['/google/start', '/auth/callback/google', '/google/finish']);

/** For /api, after the origin check, so that a page of ours can read the refusal, and before everything that reads a session or content. */
export function siteLock(password: string, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  const input = z.strictObject({ password: z.string().max(1000) });
  router.post('/site-pass', limit('sitePass'), express.json({ limit: '5kb' }), json(async (req) => {
    // Phones like to add a space at the end. The setting never has one.
    if (!same(parse(input, req.body).password.trim(), password)) throw new ApiError('wrong_password', 'That password is not right.');
    const expires = Math.floor(Date.now() / 1000) + LIFETIME;
    return { token: makePass(password, expires), expiresAt: new Date(expires * 1000).toISOString() };
  }));
  const check: RequestHandler = (req, _res, next) => {
    const open = req.method === 'GET' && OPEN.has(req.path);
    if (!open && !isPass(password, req.headers['x-site-pass'])) throw new ApiError('site_locked', 'This site is private. Please enter the password.');
    next();
  };
  router.use(check);
  return router;
}
