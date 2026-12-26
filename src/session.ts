import { fromNodeHeaders } from 'better-auth/node';
import express, { type Request, type Response, type Router } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import type { Auth } from './auth.ts';
import type { Config } from './config.ts';
import { transaction, type Db } from './db.ts';
import { ApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';
import { lockMembers } from './members.ts';

export interface CurrentUser {
  id: string;
  /** Always false: there are no guest accounts. Kept until the app's types drop it. */
  isGuest: false;
  isAdmin: boolean;
  /** May also manage people. Always an admin too. */
  isSuperAdmin: boolean;
  displayName: string;
  email: string;
}

export type Sessions = ReturnType<typeof createSessions>;

export const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const CODE_LIFETIME_SECONDS = 60;
const RECENT_LOGIN_MINUTES = 10;
/** The mobile app's own address. Fixed: nobody who calls the API can choose where a code goes. */
const APP_LOGIN = 'cnbcspx://login';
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
      `select u.id, u.email, p.display_name, p.is_admin, p.is_superadmin
       from "user" u join profiles p on p.id = u.id where u.id = $1`, [response.user.id]);
    const user: CurrentUser | null = row
      ? { id: row.id, isGuest: false, isAdmin: row.is_admin, isSuperAdmin: row.is_superadmin, displayName: row.display_name, email: row.email }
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

  async function requireSuperAdmin(req: Request, res: Response): Promise<CurrentUser> {
    const user = await requireAdmin(req, res);
    if (!user.isSuperAdmin) throw new ApiError('forbidden', 'Only superadmins can do this.');
    return user;
  }

  const dropCookie = async (res: Response) => res.clearCookie(await cookieName,
    { httpOnly: true, sameSite: 'lax', path: '/', secure: config.apiUrl.startsWith('https:') });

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

  /** A code for the caller that knows the secret behind `challenge`: it works once, for a minute. */
  async function makeCode(challenge: string, token: string): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    await db.query('delete from login_codes where expires_at < now()');
    await db.query(
      `insert into login_codes (code_hash, challenge, session_token, expires_at)
       values ($1, $2, $3, now() + make_interval(secs => $4))`, [hash(code), challenge, token, CODE_LIFETIME_SECONDS]);
    return code;
  }

  const appUrl = (answer: Record<string, string>) => `${APP_LOGIN}?${new URLSearchParams(answer)}`;
  // Never opened: googleCallback recognises it and goes to the app instead.
  const appMarker = `${config.apiUrl}/api/google/app?`;

  /**
   * Better Auth's answer to Google's return. A sign-in for the mobile app gets a code instead of the session cookie,
   * so the phone's browser never holds a session, and one it already has for the website stays as it is.
   * The marker comes from what the server stored at the start, not from this request.
   */
  async function googleCallback(req: Request, res: Response) {
    const answer = await auth.handler(new globalThis.Request(`${config.apiUrl}${req.originalUrl}`, { headers: fromNodeHeaders(req.headers) }));
    const location = answer.headers.get('location');
    const cookies = answer.headers.getSetCookie();
    if (!location?.startsWith(appMarker)) {
      answer.headers.forEach((value, name) => { if (name !== 'set-cookie') res.set(name, value); });
      for (const cookie of cookies) res.append('Set-Cookie', cookie);
      res.status(answer.status).end(Buffer.from(await answer.arrayBuffer()));
      return;
    }
    const name = await cookieName;
    for (const cookie of cookies) if (!cookie.startsWith(`${name}=`)) res.append('Set-Cookie', cookie);
    const { searchParams } = new URL(location);
    const error = searchParams.get('error');
    if (error !== null) return res.redirect(appUrl({ error: /^\w{1,60}$/.test(error) ? error : 'failed' }));
    const token = readCookie(cookies.map((c) => c.split(';')[0]).join('; '), name);
    if (!token) return res.redirect(appUrl({ error: 'session_missing' }));
    res.redirect(appUrl({ code: await makeCode(searchParams.get('challenge')!, token) }));
  }

  async function account(req: Request, res: Response) {
    const user = await requireUser(req, res);
    const { rows: [row] } = await db.query<{ password: string | null }>(
      `select password from account where "userId" = $1 and "providerId" = 'credential'`, [user.id]);
    const session = await auth.api.getSession({ headers: credentials(req) });
    const age = session ? Date.now() - new Date(session.session.createdAt).getTime() : Infinity;
    return { user, password: row?.password ?? null, recentLogin: age < RECENT_LOGIN_MINUTES * 60_000 };
  }

  /**
   * Everything that belongs to the account goes with it: the tables cascade, and triggers keep the counters right.
   * `check` can refuse inside the transaction. It may run more than once.
   */
  async function deleteAccount(id: string, check?: (client: PoolClient) => Promise<void>) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transaction(db, async (client) => {
          // One at a time, so that two last admins cannot leave together.
          await lockMembers(client);
          await check?.(client);
          const { rows: [row] } = await client.query(
            `select is_admin and not exists (select 1 from profiles where is_admin and id <> $1) as last_admin
             from profiles where id = $1`, [id]);
          if (row?.last_admin) {
            throw new ApiError('invalid', 'You are the only admin, so your account cannot be deleted. Make somebody else an admin first.', 409);
          }
          // Before the rest, in the order that hiding a comment also uses.
          await client.query('delete from comments where author_id = $1', [id]);
          await client.query('delete from "user" where id = $1', [id]);
        });
      } catch (error) {
        // A deadlock with a moderator or a like: the database undid it, so it can simply run again.
        if ((error as { code?: string }).code !== '40P01' || attempt === 3) throw error;
      }
    }
  }

  const loginUrl = (next: string, extra: Record<string, string> = {}) =>
    `${config.appUrl}/login?${new URLSearchParams({ next, ...extra })}`;

  function routes(limit: ReturnType<typeof createLimits>): Router {
    const router = express.Router();
    const signInLimit = limit('signIn');

    // Better Auth reads the request itself, so this stays ahead of any body parser. No other path of it is exposed.
    router.get('/auth/callback/google', signInLimit, googleCallback);

    const body = express.json({ limit: '20kb' });

    router.get('/config', json(async () => ({ google: config.google !== null })));

    router.get('/session', json(async (req, res) => ({ user: await currentUser(req, res) })));

    const NAME_LENGTH = 'Your display name must be between 1 and 50 characters.';
    const signUp = z.strictObject({ email: z.string().max(254), password: z.string().max(1000), displayName: z.string().max(200).refine((s) => s.trim().length <= 50, { error: NAME_LENGTH }) });
    router.post('/session/sign-up', signInLimit, body, json(async (req, res) => {
      const input = parse(signUp, req.body, 'Please check your name, email and password.');
      const email = parse(z.email(), input.email.trim(), 'Please enter a valid email address.');
      const name = input.displayName.trim();
      if (name.length < 1 || name.length > 50) {
        throw new ApiError('invalid', NAME_LENGTH);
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

    router.get('/session/account', json(async (req, res) => {
      const { password, recentLogin } = await account(req, res);
      return { hasPassword: password !== null, recentLogin };
    }));

    const confirm = z.strictObject({ password: z.string().max(1000).optional() });
    router.post('/session/delete-account', signInLimit, body, json(async (req, res) => {
      const input = parse(confirm, req.body ?? {});
      const { user, password, recentLogin } = await account(req, res);
      if (input.password !== undefined) {
        const right = password !== null && await (await auth.$context).password.verify({ hash: password, password: input.password });
        if (!right) throw new ApiError('invalid', 'The password is incorrect.');
      } else if (!recentLogin) {
        throw new ApiError('forbidden', password === null
          ? 'To delete your account, please log out, log in again and then delete it within 10 minutes.'
          : 'Please enter your password to delete your account.');
      }
      await deleteAccount(user.id);
      if (credentials(req).has('cookie')) await dropCookie(res);
    }));

    // ---- Google. The browser visits these pages itself, so the short-lived cookie that ties the answer from
    // Google to this browser is an ordinary first-party cookie, even when the web app is on another site.

    router.get('/google/start', signInLimit, async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const { next, challenge, app } = req.query;
      if (!isInAppPath(next)) throw new ApiError('invalid', 'That page cannot be opened after signing in.');
      if (app !== undefined && app !== '1') throw new ApiError('invalid', 'Please start again from the log in page.');
      const forApp = app === '1';
      if (!config.google) {
        const error = 'google_unavailable';
        return res.redirect(forApp ? appUrl({ error }) : loginUrl(next, { error }));
      }
      let callbackURL = loginUrl(next);
      let errorCallbackURL = callbackURL;
      if (forApp || config.sessionTransport === 'bearer') {
        if (typeof challenge !== 'string' || !RANDOM.test(challenge)) throw new ApiError('invalid', 'Please start again from the log in page.');
        callbackURL = `${config.apiUrl}/api/google/finish?${new URLSearchParams({ next, challenge })}`;
        if (forApp) callbackURL = errorCallbackURL = `${appMarker}${new URLSearchParams({ challenge })}`;
      }
      const { response, headers } = await auth.api.signInSocial({
        body: { provider: 'google', callbackURL, errorCallbackURL, disableRedirect: true },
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
        await dropCookie(res);
        const session = token
          ? await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${token}` }) })
          : null;
        if (!token || !session) return res.redirect(loginUrl(next, { error: 'session_missing' }));
        res.redirect(loginUrl(next, { code: await makeCode(challenge, token) }));
      });
    }

    const exchange = z.strictObject({ code: z.string().regex(RANDOM), verifier: z.string().regex(RANDOM) });
    router.post('/session/exchange', signInLimit, body, json(async (req) => {
      const failed = 'This sign-in has expired. Please try again.';
      // Where web pages use the cookie, no page is given a token.
      if (!usesToken(req)) throw new ApiError('invalid', failed);
      const { code, verifier } = parse(exchange, req.body, failed);
      const { rows: [row] } = await db.query(
        'delete from login_codes where code_hash = $1 returning challenge, session_token, expires_at > now() as fresh', [hash(code)]);
      const matches = row && timingSafeEqual(Buffer.from(hash(verifier)), Buffer.from(row.challenge));
      if (!matches || !row.fresh) throw new ApiError('invalid', failed);
      return { ok: true, token: row.session_token };
    }));

    return router;
  }

  return { currentUser, requireUser, requireAdmin, requireSuperAdmin, deleteAccount, routes };
}

export function readCookie(header: string | undefined, name: string): string | null {
  const pair = header?.split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) || null : null;
}
