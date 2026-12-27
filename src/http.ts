import type { RequestHandler, Response } from 'express';
import type { z } from 'zod';

import { COOKIE_PREFIX } from './auth.ts';
import type { Config } from './config.ts';
import { cleanTexts, hasDash } from './dashes.ts';
import { ApiError, CHECK_VALUES } from './errors.ts';

/** A message written into the schema wins; anything else that is wrong gets the general one. Every form goes through here, so its texts lose their em dashes here. */
export function parse<T extends z.ZodType>(schema: T, value: unknown, message = CHECK_VALUES): z.output<T> {
  const check = (v: unknown) => schema.safeParse(v, { error: () => message });
  const result = check(cleanTexts(value));
  if (result.success) return result.data;
  // A text that just fits may be a character longer now. That is not the writer's fault.
  const short = check(cleanTexts(value, { tight: true }));
  if (short.success) return short.data;
  const messages = result.error.issues.map((issue) => issue.message);
  throw new ApiError('invalid', messages.find((m) => m !== message) ?? message);
}

/** The one way in which an answer leaves. No em dash gets out, also not from texts that were saved before that rule. */
export function sendJson(res: Response, value: unknown) {
  const text = JSON.stringify(value);
  res.type('json').send(hasDash(text) ? JSON.stringify(cleanTexts(JSON.parse(text))) : text);
}

/** Sends the result as JSON, or an empty answer. Express 5 passes rejected promises to the error handler. */
export const json = (run: (...args: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    const result = await run(req, res, next);
    if (result === undefined) res.status(204).end();
    else sendJson(res, result);
  };

/** Hosts such as Cloudflare set cookies of their own, which mobile apps send back. Those mean nothing here. */
const hasOurCookie = (header = '') => header.includes(`${COOKIE_PREFIX}.`);
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/**
 * CORS and CSRF. Browsers name the calling site in the Origin header of every cross-site or state-changing
 * request, and pages cannot change it. Requests from sites that are not on the list are refused before any
 * work is done; session.ts additionally ignores cookies unless the origin is known.
 */
export function originGuard(config: Config): RequestHandler {
  return (req, res, next) => {
    res.vary('Origin');
    const origin = req.headers.origin;
    if (origin !== undefined && config.webOrigins.includes(origin)) {
      res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' });
      if (req.method === 'OPTIONS') {
        res.set({
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Site-Pass',
          'Access-Control-Max-Age': '600',
        });
        res.status(204).end();
        return;
      }
      return next();
    }
    const foreign = origin !== undefined || (req.headers['sec-fetch-site'] === 'cross-site');
    if (!SAFE_METHODS.includes(req.method) && (foreign || hasOurCookie(req.headers.cookie))) {
      throw new ApiError('forbidden', 'This website may not use this service.');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}
