import type { RequestHandler } from 'express';
import type { z } from 'zod';

import { COOKIE_PREFIX } from './auth.ts';
import type { Config } from './config.ts';
import { ApiError, CHECK_VALUES } from './errors.ts';

/** A message written into the schema wins; anything else that is wrong gets the general one. */
export function parse<T extends z.ZodType>(schema: T, value: unknown, message = CHECK_VALUES): z.output<T> {
  const result = schema.safeParse(value, { error: () => message });
  if (result.success) return result.data;
  const messages = result.error.issues.map((issue) => issue.message);
  throw new ApiError('invalid', messages.find((m) => m !== message) ?? message);
}

/** Sends the result as JSON, or an empty answer. Express 5 passes rejected promises to the error handler. */
export const json = (run: (...args: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    const result = await run(req, res, next);
    if (result === undefined) res.status(204).end();
    else res.json(result);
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
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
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
