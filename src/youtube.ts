// Reading captions from the YouTube channel, with the approval of the channel's owner. README.md explains the setup.
// Nothing here writes to YouTube. Tokens, codes and Google's own error texts are never logged or passed on.
import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response, type Router } from 'express';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';

import { captionsToText, isAutomatic, pickTrack, type CaptionTrack } from './captions.ts';
import type { Config } from './config.ts';
import { transaction, type Db } from './db.ts';
import { ApiError, toApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';
import { hash, RANDOM, readCookie, type Sessions } from './session.ts';
import { escapeHtml, inviteBody, sendPage, startButton } from './youtube-pages.ts';

export const GOOGLE = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  youtube: 'https://youtube.googleapis.com/youtube/v3',
};
/** The narrowest scope that captions.download accepts. */
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const COOKIE = 'cnbc-spx-youtube';
const STATE_MINUTES = 15;
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;
const MAX_TRANSCRIPT = 1_000_000; // As in admin.ts.

export interface YouTubeOptions {
  /** For tests: a stand-in for Google. */
  google?: typeof GOOGLE;
  timeoutMs?: number;
}

interface Connection { channel_title: string; refresh_token: string; status: 'connected' | 'expired'; connected_at: Date }

/** Google refused. Holds only its short error codes, never its text. */
class Refused extends Error {
  readonly status: number;
  readonly reasons: string[];
  constructor(what: string, status: number, reasons: string[]) {
    super(`${what} answered ${status} (${reasons.join(', ') || 'no reason'})`);
    this.status = status;
    this.reasons = reasons;
  }
  has = (...reasons: string[]) => reasons.some((r) => this.reasons.includes(r));
}

function reasonsIn(text: string): string[] {
  try {
    const { error } = JSON.parse(text);
    const all = typeof error === 'string'
      ? [error]
      : [...(error.errors ?? []), ...(error.details ?? [])].map((e: { reason?: unknown }) => e.reason);
    return all.filter((r): r is string => typeof r === 'string' && /^\w{1,60}$/.test(r));
  } catch {
    return [];
  }
}

const noProperAnswer = () => new ApiError('unknown', 'YouTube did not answer properly. Please try again in a moment.', 502);

/** JSON.parse puts part of the text in its error, and the text may hold a token. */
function readJson<T>(text: string): T {
  try {
    return JSON.parse(text);
  } catch {
    throw noProperAnswer();
  }
}

/** Turns a refusal by YouTube into a message for an admin. */
function explain(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (!(error instanceof Refused)) throw error;
  if (error.has('accessNotConfigured', 'SERVICE_DISABLED')) {
    return new ApiError('unknown', 'The YouTube Data API v3 is not enabled in the Google Cloud project. Enable it there and try again in a few minutes.', 503);
  }
  if (error.has('quotaExceeded', 'dailyLimitExceeded')) {
    return new ApiError('rate_limited', 'Today\'s YouTube limit is used up. It resets at midnight Pacific time.');
  }
  if (error.status === 429 || error.has('rateLimitExceeded', 'userRateLimitExceeded')) {
    return new ApiError('rate_limited', 'YouTube is receiving too many requests. Please wait a minute and try again.');
  }
  if (error.has('insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
    return new ApiError('invalid', 'The approval does not include reading captions. Please send the channel\'s owner a new link.', 409);
  }
  if (error.status === 403 || error.status === 404) {
    return new ApiError('not_found', 'YouTube does not give access to this video\'s captions. Check that the video is on the connected channel.');
  }
  return new ApiError('unknown', 'YouTube could not be used right now. Please try again in a moment.', 502);
}

export function createYouTube(config: Config, db: Db, sessions: Sessions, limit: ReturnType<typeof createLimits>, options: YouTubeOptions = {}) {
  const google = options.google ?? GOOGLE;
  const redirectUri = `${config.apiUrl}/api/youtube/callback`;
  const googleOrigin = new URL(google.authorize).origin;

  // ---- The stored approval

  const key = Buffer.from(hkdfSync('sha256', config.authSecret, '', 'cnbc-spx/youtube-refresh-token/v1', 32));

  function encrypt(text: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }

  /** Fails when another server with its own AUTH_SECRET saved it. The approval itself is then still good. */
  function decrypt(sealed: string): string {
    try {
      const bytes = Buffer.from(sealed, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new ApiError('invalid', 'The YouTube approval was saved by a server with a different AUTH_SECRET, so this server cannot use it. '
        + 'Nothing was changed. Use the server where it was approved, or send the channel\'s owner a new link from this one.', 409);
    }
  }

  async function readConnection(): Promise<Connection | null> {
    const { rows: [row] } = await db.query<Connection>(
      'select channel_title, refresh_token, status, connected_at from youtube_connection where channel_id = $1', [config.youtubeChannelId]);
    return row ?? null;
  }

  // ---- Google

  async function call(what: string, url: string, init: RequestInit = {}): Promise<string> {
    let status: number;
    let text: string;
    try {
      const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
      status = res.status;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body ?? []) {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) throw new Error('too large');
        chunks.push(chunk);
      }
      text = new TextDecoder().decode(Buffer.concat(chunks));
    } catch (error) {
      console.error(`YouTube: ${what} failed (${(error as Error).name}).`);
      throw noProperAnswer();
    }
    if (status === 200) return text;
    const refused = new Refused(what, status, reasonsIn(text));
    console.error(`YouTube: ${refused.message}.`);
    throw refused;
  }

  const askToken = async (what: string, values: Record<string, string>) => {
    const { clientId, clientSecret } = config.google!;
    return readJson<{ access_token: string; expires_in: number; refresh_token?: string; scope?: string }>(await call(what, google.token, {
      method: 'POST', body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...values }),
    }));
  };

  const youtube = (what: string, path: string, accessToken: string) =>
    call(what, `${google.youtube}/${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });

  /**
   * Google ends everything the same account has given this project, including tokens made later or for other
   * clients. So never call this while an approval that must keep working may belong to that account.
   */
  const revoke = (token: string) =>
    call('revoke', google.revoke, { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => {});

  // Kept in memory for its hour. Requests at the same time share one refresh. A new approval has another key.
  let access: { key: string; until: number; token: Promise<string> } | null = null;

  function accessToken({ refresh_token: sealed }: Connection): Promise<string> {
    if (access?.key === sealed && Date.now() < access.until) return access.token;
    const refreshToken = decrypt(sealed);
    const mine = { key: sealed, until: Infinity, token: Promise.resolve('') };
    mine.token = askToken('token refresh', { grant_type: 'refresh_token', refresh_token: refreshToken }).then((answer) => {
      mine.until = Date.now() + (answer.expires_in - 60) * 1000;
      return answer.access_token;
    }).catch(async (error) => {
      if (access === mine) access = null;
      if (!(error instanceof Refused && error.has('invalid_grant'))) throw error;
      // Only this approval, not one that has replaced it meanwhile.
      await db.query("update youtube_connection set status = 'expired' where refresh_token = $1", [sealed]);
      throw expired();
    });
    access = mine;
    return mine.token;
  }
  const expired = () => new ApiError('invalid', 'Google no longer accepts the approval. Please send the channel\'s owner a new link.', 409);

  async function draftTranscript(videoId: string) {
    if (!config.google) throw off();
    const connection = await readConnection();
    if (!connection) throw new ApiError('invalid', 'The YouTube channel is not connected yet. Please send its owner a link first.', 409);
    if (connection.status === 'expired') throw expired();

    const read = async (what: string, path: string) => {
      try {
        return await youtube(what, path, await accessToken(connection));
      } catch (error) {
        if (!(error instanceof Refused && error.status === 401)) throw error;
        // The access token ended early. A new one shows whether the approval itself is gone.
        if (access?.key === connection.refresh_token) access = null;
        return youtube(what, path, await accessToken(connection));
      }
    };
    try {
      const list = readJson<{ items?: CaptionTrack[] }>(await read('captions.list', `captions?${new URLSearchParams({ part: 'snippet', videoId })}`));
      const track = pickTrack(list.items ?? []);
      const text = track
        ? captionsToText(await read('captions.download', `captions/${encodeURIComponent(track.id)}?tfmt=vtt`))
        : '';
      if (!track || !text) {
        throw new ApiError('not_found', 'YouTube has no captions for this video yet. New videos can take some hours to get them.');
      }
      if (text.length > MAX_TRANSCRIPT) throw new ApiError('invalid', 'These captions are too long for a transcript.');
      return { text, language: track.snippet.language, automatic: isAutomatic(track) };
    } catch (error) {
      throw explain(error);
    }
  }
  const off = () => new ApiError('invalid', 'Google is not set up on this server, so YouTube cannot be connected.', 409);

  // ---- For admins

  function adminRoutes(feed: Router): Router {
    const router = express.Router();
    router.use(async (req, res, next) => {
      await sessions.requireAdmin(req, res);
      next();
    }, limit('youtubeAdmin'));
    router.use('/feed', feed);

    router.get('/connection', json(async () => {
      if (!config.google) return { status: 'off', channelTitle: null, connectedAt: null };
      const row = await readConnection();
      return row
        ? { status: row.status, channelTitle: row.channel_title, connectedAt: row.connected_at.toISOString() }
        : { status: 'not_connected', channelTitle: null, connectedAt: null };
    }));

    router.delete('/connection', json(async () => {
      const { rows: [row] } = await db.query<{ refresh_token: string }>('select refresh_token from youtube_connection');
      if (!row) return;
      await revoke(decrypt(row.refresh_token));
      await db.query('delete from youtube_connection where refresh_token = $1', [row.refresh_token]);
    }));

    router.post('/invites', json(async () => {
      if (!config.google) throw off();
      const token = randomBytes(32).toString('base64url');
      const expiresAt = await transaction(db, async (client) => {
        await client.query("select pg_advisory_xact_lock(hashtext('cnbc-spx-youtube'))");
        await client.query('delete from youtube_invites where used_at is null');
        const { rows: [row] } = await client.query<{ expires_at: Date }>(
          "insert into youtube_invites (token_hash, expires_at) values ($1, now() + interval '7 days') returning expires_at", [hash(token)]);
        return row!.expires_at;
      });
      return { url: `${config.apiUrl}/api/youtube/invite/${token}`, expiresAt: expiresAt.toISOString() };
    }));

    const draft = z.strictObject({ youtubeId: z.string().regex(/^[A-Za-z0-9_-]{11}$/) });
    router.post('/transcript', express.json({ limit: '1kb' }), json(async (req) =>
      draftTranscript(parse(draft, req.body, 'That is not a valid YouTube video.').youtubeId)));
    return router;
  }

  // ---- For the channel's owner, who has no account here

  const page = (res: Response, status: number, title: string, body: string) => sendPage(res, status, title, body, googleOrigin);
  const startPath = (token: string) => `/api/youtube/invite/${token}/start`;
  const cookieOptions = { httpOnly: true, sameSite: 'lax', path: '/api/youtube', secure: config.apiUrl.startsWith('https:') } as const;

  const deadLink = (res: Response) => page(res, 410, 'This link no longer works',
    '<p>It was already used, replaced by a newer one, or is more than 7 days old. If you have already seen the confirmation, there is nothing left to do. Otherwise ask the person who sent it for a new link.</p>');

  /** Nothing was saved and the link still works. */
  const tryAgain = (res: Response, status: number, title: string, html: string, token: string | undefined) =>
    page(res, status, title, `${html}${token ? startButton(startPath(token), 'Try again') : '<p>Please open the link from your message again.</p>'}`);

  /** `token` has the right shape and belongs to a link that can still be used. */
  async function liveInvite(token: unknown): Promise<string | null> {
    if (typeof token !== 'string' || !RANDOM.test(token)) return null;
    const { rows: [row] } = await db.query<{ id: string }>(
      'select id from youtube_invites where token_hash = $1 and used_at is null and expires_at > now()', [hash(token)]);
    return row?.id ?? null;
  }

  /** The page sends no referrer, so its form arrives with "Origin: null"; Sec-Fetch-Site tells the sites apart. */
  const ownFormOnly: RequestHandler = (req, _res, next) => {
    const site = req.headers['sec-fetch-site'];
    const { origin } = req.headers;
    if ((site !== undefined && site !== 'same-origin') || (origin !== undefined && origin !== 'null' && origin !== config.apiUrl)) {
      throw new ApiError('forbidden', 'Please open the link from your message again.');
    }
    next();
  };

  async function callback(req: Request, res: Response) {
    const [verifier = '', inviteToken] = (readCookie(req.headers.cookie, COOKIE) ?? '').split('.');
    const token = RANDOM.test(inviteToken ?? '') ? inviteToken : undefined;
    const { state, code, error } = req.query;

    // Works once, and only in the browser that started it. Another browser's attempt leaves it untouched.
    const { rows: [visit] } = typeof state === 'string' && RANDOM.test(state) && RANDOM.test(verifier)
      ? await db.query<{ invite_id: string; fresh: boolean }>(
        'delete from youtube_states where state_hash = $1 and challenge = $2 returning invite_id, expires_at > now() as fresh',
        [hash(state), hash(verifier)])
      : { rows: [] };
    if (!visit?.fresh) {
      return page(res, 400, 'Please start again',
        '<p>This page has expired or was already used. If you have already seen the confirmation, there is nothing left to do. Otherwise open the link from your message again, in one browser.</p>');
    }
    res.clearCookie(COOKIE, cookieOptions);
    if (typeof code !== 'string' || !code) {
      return tryAgain(res, 400, 'Nothing was approved', error === 'access_denied'
        ? '<p>You cancelled, or Google did not allow it. Nothing was saved, and your link still works.</p>'
        : '<p>Google did not complete the request. Nothing was saved, and your link still works.</p>', token);
    }

    let received: string | undefined;
    /** Gives back an approval that is not used, unless that could end the one in use (see revoke). */
    const giveBack = async () => {
      if (!received) return;
      const { rowCount } = await db.query("select 1 from youtube_connection where status = 'connected'");
      if (!rowCount) await revoke(received);
    };

    try {
      const answer = await askToken('code exchange', { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
      received = answer.refresh_token ?? answer.access_token;
      if (!answer.scope?.split(' ').includes(SCOPE) || !answer.refresh_token) {
        await giveBack();
        return tryAgain(res, 400, 'The approval is incomplete',
          '<p>Google did not include permission to read the captions. Nothing was saved. Please try again and leave every box on Google\'s screen ticked.</p>', token);
      }

      const channels = await youtube('channels.list', 'channels?part=snippet&mine=true', answer.access_token).then(
        (text) => readJson<{ items?: { id: string; snippet: { title: string } }[] }>(text).items ?? [],
        (failure) => {
          if (failure instanceof Refused && failure.has('youtubeSignupRequired', 'authenticatedUserNotChannel', 'channelNotFound')) return [];
          throw failure;
        });
      const [channel] = channels;
      if (!channel || channels.length !== 1 || channel.id !== config.youtubeChannelId) {
        await giveBack();
        return tryAgain(res, 400, 'That is a different account', `
<p>${channel ? `You chose the channel <strong>${escapeHtml(channel.snippet.title)}</strong>.` : 'The account you chose has no YouTube channel.'} This request is only for <strong>CNBC Africa - SPX</strong>. Nothing was saved, and your link still works.</p>
<p>Please try again and choose that channel itself. Google does not accept accounts that were only invited to manage the channel; it must be the channel's own account.</p>`, token);
      }

      const sealed = encrypt(answer.refresh_token);
      const saved = await transaction(db, async (client) => {
        await client.query("select pg_advisory_xact_lock(hashtext('cnbc-spx-youtube'))");
        const { rowCount } = await client.query(
          'update youtube_invites set used_at = now() where id = $1 and used_at is null and expires_at > now()', [visit.invite_id]);
        if (!rowCount) return false;
        // A replaced approval is not revoked: at Google that would end the new one too.
        await client.query(
          `insert into youtube_connection (channel_id, channel_title, refresh_token) values ($1, $2, $3)
           on conflict (only_row) do update set channel_id = excluded.channel_id, channel_title = excluded.channel_title,
             refresh_token = excluded.refresh_token, status = 'connected', connected_at = now()`,
          [channel.id, channel.snippet.title, sealed]);
        return true;
      });
      if (!saved) {
        await giveBack();
        return deadLink(res);
      }
    } catch (failure) {
      if (!(failure instanceof Refused || failure instanceof ApiError)) throw failure;
      await giveBack();
      const notReady = failure instanceof Refused && failure.has('accessNotConfigured', 'SERVICE_DISABLED');
      return tryAgain(res, 502, 'This did not work', notReady
        ? '<p>The YouTube connection is not switched on yet on our side. Nothing was saved, and your link still works. Please tell the person who sent it that the YouTube Data API v3 must be enabled, and try again later.</p>'
        : '<p>Google could not complete the request. Nothing was saved, and your link still works. Please try again in a few minutes.</p>', token);
    }
    page(res, 200, 'Thank you, all done', `
<p>The CNBC-SPX video site can now read the captions of the <strong>CNBC Africa - SPX</strong> channel. You can close this page.</p>
<p>To end this at any time, open your Google Account settings, find third-party apps and services, and remove the access there.</p>`);
  }

  function publicRoutes(): Router {
    const router = express.Router();
    router.use(limit('youtubePage'));
    router.use((_req, res, next) => {
      if (config.google) return next();
      page(res, 503, 'Not available', '<p>This is not switched on at the moment. Please ask the person who sent you the link.</p>');
    });

    // Mail and chat apps open links by themselves to show a preview, so looking changes nothing.
    router.get('/invite/:token', async (req, res) => {
      const { token } = req.params;
      if (!(await liveInvite(token))) return deadLink(res);
      page(res, 200, 'Permission to read captions', inviteBody(startPath(token)));
    });

    router.post('/invite/:token/start', ownFormOnly, async (req, res) => {
      const token = String(req.params.token);
      const inviteId = await liveInvite(token);
      if (!inviteId) return deadLink(res);
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      await db.query('delete from youtube_states where expires_at < now()');
      // Nothing is inserted when the link was cancelled since the check above.
      await db.query(
        `insert into youtube_states (state_hash, challenge, invite_id, expires_at)
         select $1, $2, id, now() + make_interval(mins => $4) from youtube_invites where id = $3`,
        [hash(state), hash(verifier), inviteId, STATE_MINUTES]);
      res.cookie(COOKIE, `${verifier}.${token}`, { ...cookieOptions, maxAge: STATE_MINUTES * 60_000 });
      res.set('Cache-Control', 'no-store').redirect(303, `${google.authorize}?${new URLSearchParams({
        client_id: config.google!.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPE,
        access_type: 'offline',
        // The account list too, or somebody who picked the wrong account could not pick another.
        prompt: 'select_account consent',
        include_granted_scopes: 'false',
        state,
        code_challenge: hash(verifier),
        code_challenge_method: 'S256',
      })}`);
    });

    router.get('/callback', callback);

    // Not the general handler: these addresses hold the link's token, which must not reach the log.
    const onError: ErrorRequestHandler = (error, _req, res, next) => {
      if (res.headersSent) return next(error);
      const safe = toApiError(error);
      if (safe.status >= 500) console.error('YouTube approval page failed:', error instanceof Error ? error.message : 'unknown');
      page(res, safe.status, 'This did not work', `<p>${escapeHtml(safe.message)}</p>`);
    };
    router.use(onError);
    return router;
  }

  return { adminRoutes, publicRoutes };
}
