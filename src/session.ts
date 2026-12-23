import { toNodeHandler } from 'better-auth/node';
import express, { type Request, type Response, type Router } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import type { Auth } from './auth.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';

export interface CurrentUser {
  id: string;
  /** Always false: there are no guest accounts. Kept until the app's types drop it. */
  isGuest: false;
  isAdmin: boolean;
  displayName: string;
  email: string;
}

export type Sessions = ReturnType<typeof createSessions>;

export const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const CODE_LIFETIME_SECONDS = 60;
export const RANDOM = /^[A-Za-z0-9_-]{43}$/;

/** Only a path inside the app, so a link cannot send people to another site after signing in. */
export function isInAppPath(path: unknown): path is string {
  // Browsers treat a backslash as a slash and drop control characters, so "/\host" would leave the app.
  return typeof path === 'string' && path.length <= 2000
    && /^\/(?!\/)[^\\\u0000-\u001f\u007f]*$/.test(path) && !path.split(/[?#]/)[0]!.includes('//');
}

export function createSessions(config: Config, db: Db, auth: Auth) {
  const cookieName = auth.$context.then((c) => c.authCookies.sessionToken.name);

  /** True when the caller holds its own token. Without an Origin header the caller is not a web page. */
  const usesToken = (req: Request) => config.sessionTransport === 'bearer' || req.headers.origin === undefined;

  /**
   * The only credentials that count. A bearer token is never sent by a browser on its own accord. A cookie is, so
   * it counts only for a page of ours: a listed Origin (originGuard refused the others) or the API's own origin.
   */
  function credentials(req: Request): Headers {
    const headers = new Headers();
    if (req.headers.authorization) {
      headers.set('authorization', req.headers.authorization);
    } else if (config.sessionTransport === 'cookie' && req.headers.cookie) {
      const known = req.headers.origin !== undefined
        ? config.webOrigins.includes(req.headers.origin)
        : req.headers['sec-fetch-site'] === 'same-origin';
      if (known) headers.set('cookie', req.headers.cookie);
    }
    return headers;
  }

  async function currentUser(req: Request, res: Response): Promise<CurrentUser | null> {
    if (res.locals.user !== undefined) return res.locals.user;
    const headers = credentials(req);
    if (![...headers].length) return (res.locals.user = null);
    const { response, headers: out } = await auth.api.getSession({ headers, returnHeaders: true });
    // Extends the cookie when Better Auth extended the session, and clears one that is no longer valid.
    if (headers.has('cookie')) for (const cookie of out.getSetCookie()) res.append('Set-Cookie', cookie);
    if (!response) return (res.locals.user = null);
    const { rows: [row] } = await db.query(
      `select u.id, u.email, p.display_name, p.is_admin
       from "user" u join profiles p on p.id = u.id where u.id = $1`, [response.user.id]);
    const user: CurrentUser | null = row
      ? { id: row.id, isGuest: false, isAdmin: row.is_admin, displayName: row.display_name, email: row.email }
      : null;
    return (res.locals.user = user);
  }

  async function requireUser(req: Request, res: Response): Promise<CurrentUser> {
    const user = await currentUser(req, res);
    if (!user) throw new ApiError('unauthorized', 'Please sign in and try again.');
    return user;
  }

  async function requireAdmin(req: Request, res: Response): Promise<CurrentUser> {
    const user = await currentUser(req, res);
    if (!user) throw new ApiError('unauthorized', 'Please sign in first.');
    if (!user.isAdmin) throw new ApiError('forbidden', 'Only admins can do this.');
    return user;
  }

  /** Gives the new session to the caller: as a cookie scripts cannot read, or as a token to those who need one. */
  async function handOver(req: Request, res: Response, headers: Headers) {
    if (!usesToken(req)) {
      for (const cookie of headers.getSetCookie()) res.append('Set-Cookie', cookie);
      return { ok: true };
    }
    const token = readCookie(headers.getSetCookie().map((c) => c.split(';')[0]).join('; '), await cookieName);
    if (!token) throw new ApiError('unknown', 'Something went wrong. Please try again.');
    return { ok: true, token };
  }

  const loginUrl = (next: string, extra: Record<string, string> = {}) =>
    `${config.appUrl}/login?${new URLSearchParams({ next, ...extra })}`;

  function routes(limit: ReturnType<typeof createLimits>): Router {
    const router = express.Router();
    const signInLimit = limit('signIn');

    // Better Auth reads the request itself, so this stays ahead of any body parser. No other path of it is exposed.
    router.get('/auth/callback/google', signInLimit, toNodeHandler(auth));

    const body = express.json({ limit: '20kb' });

    router.get('/config', json(async () => ({ google: config.google !== null })));

    router.get('/session', json(async (req, res) => ({ user: await currentUser(req, res) })));

    const signUp = z.strictObject({ email: z.string().max(254), password: z.string().max(1000), displayName: z.string().max(200) });
    router.post('/session/sign-up', signInLimit, body, json(async (req, res) => {
      const input = parse(signUp, req.body, 'Please check your name, email and password.');
      const email = parse(z.email(), input.email.trim(), 'Please enter a valid email address.');
      const name = input.displayName.trim();
      if (name.length < 1 || name.length > 50) {
        throw new ApiError('invalid', 'Your display name must be between 1 and 50 characters.');
      }
      const { headers } = await auth.api.signUpEmail({
        body: { email, password: input.password, name }, headers: new Headers(), returnHeaders: true,
      });
      return handOver(req, res, headers);
    }));

    const signIn = z.strictObject({ email: z.string().max(254), password: z.string().max(1000) });
    router.post('/session/sign-in', signInLimit, body, json(async (req, res) => {
      const input = parse(signIn, req.body, 'Please check your email and password.');
      const { headers } = await auth.api.signInEmail({
        body: { email: input.email.trim(), password: input.password }, headers: new Headers(), returnHeaders: true,
      });
      return handOver(req, res, headers);
    }));

    router.post('/session/sign-out', json(async (req, res) => {
      const headers = credentials(req);
      if (![...headers].length) return { ok: true };
      const { headers: out } = await auth.api.signOut({ headers, returnHeaders: true });
      if (headers.has('cookie')) for (const cookie of out.getSetCookie()) res.append('Set-Cookie', cookie);
      return { ok: true };
    }));

    // ---- Google. The browser visits these pages itself, so the short-lived cookie that ties the answer from
    // Google to this browser is an ordinary first-party cookie, even when the web app is on another site.

    router.get('/google/start', signInLimit, async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const { next, challenge } = req.query;
      if (!isInAppPath(next)) throw new ApiError('invalid', 'That page cannot be opened after signing in.');
      if (!config.google) return res.redirect(loginUrl(next, { error: 'google_unavailable' }));
      let callbackURL = loginUrl(next);
      if (config.sessionTransport === 'bearer') {
        if (typeof challenge !== 'string' || !RANDOM.test(challenge)) throw new ApiError('invalid', 'Please start again from the log in page.');
        callbackURL = `${config.apiUrl}/api/google/finish?${new URLSearchParams({ next, challenge })}`;
      }
      const { response, headers } = await auth.api.signInSocial({
        body: { provider: 'google', callbackURL, errorCallbackURL: loginUrl(next), disableRedirect: true },
        headers: new Headers(), returnHeaders: true,
      });
      for (const cookie of headers.getSetCookie()) res.append('Set-Cookie', cookie);
      res.redirect(response.url!);
    });

    // Only when the web app is on another site and cannot use the cookie. It gets a code that works once, for a
    // minute, and only together with the secret kept by the page that started the sign-in.
    if (config.sessionTransport === 'bearer') {
      router.get('/google/finish', signInLimit, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { next, challenge } = req.query;
        if (!isInAppPath(next) || typeof challenge !== 'string' || !RANDOM.test(challenge)) {
          throw new ApiError('invalid', 'Please start again from the log in page.');
        }
        const name = await cookieName;
        const token = readCookie(req.headers.cookie, name);
        res.clearCookie(name, { httpOnly: true, sameSite: 'lax', path: '/', secure: config.apiUrl.startsWith('https:') });
        const session = token
          ? await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${token}` }) })
          : null;
        if (!token || !session) return res.redirect(loginUrl(next, { error: 'session_missing' }));
        const code = randomBytes(32).toString('base64url');
        await db.query('delete from login_codes where expires_at < now()');
        await db.query(
          `insert into login_codes (code_hash, challenge, session_token, expires_at)
           values ($1, $2, $3, now() + make_interval(secs => $4))`, [hash(code), challenge, token, CODE_LIFETIME_SECONDS]);
        res.redirect(loginUrl(next, { code }));
      });

      const exchange = z.strictObject({ code: z.string().regex(RANDOM), verifier: z.string().regex(RANDOM) });
      router.post('/session/exchange', signInLimit, body, json(async (req) => {
        const failed = 'This sign-in has expired. Please try again.';
        const { code, verifier } = parse(exchange, req.body, failed);
        const { rows: [row] } = await db.query(
          'delete from login_codes where code_hash = $1 returning challenge, session_token, expires_at > now() as fresh', [hash(code)]);
        const matches = row && timingSafeEqual(Buffer.from(hash(verifier)), Buffer.from(row.challenge));
        if (!matches || !row.fresh) throw new ApiError('invalid', failed);
        return { ok: true, token: row.session_token };
      }));
    }

    return router;
  }

  return { currentUser, requireUser, requireAdmin, routes };
}

export function readCookie(header: string | undefined, name: string): string | null {
  const pair = header?.split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) || null : null;
}
