// A stand-in for Google's sign-in and YouTube over real HTTP. Checks what Google would check, and can be told to fail.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const CHANNEL = 'UCU0w9kN8GhATQQnSrPC46SA';
export const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

export const track = (id: string, language: string, trackKind = 'standard', over: object = {}) =>
  ({ id, snippet: { language, trackKind, status: 'serving', isDraft: false, audioTrackType: 'unknown', ...over } });
export const vtt = (...cues: string[]) =>
  `WEBVTT\nKind: captions\nLanguage: en\n\n${cues.map((c, i) => `00:00:0${i % 10}.000 --> 00:00:0${i % 10}.900 align:start position:0%\n${c}\n`).join('\n')}`;

export type Answer = [status: number, body: unknown];
/** Errors in the two shapes that Google uses. The text must never reach a person or a log. */
export const refusal = (status: number, reason: string, details: object[] = []): Answer =>
  [status, { error: { code: status, message: 'SECRET-GOOGLE-TEXT', errors: [{ reason, message: 'SECRET-GOOGLE-TEXT' }], details } }];

export async function startGoogle() {
  const codes = new Map<string, URLSearchParams>();
  const live = new Set<string>();
  const state = {
    channels: [{ id: CHANNEL, snippet: { title: 'CNBC Africa - SPX' } }] as object[],
    scope: SCOPE,
    refresh: true,
    tracks: [track('auto', 'en', 'ASR')] as object[],
    files: { auto: vtt('Hello &amp; welcome.') } as Record<string, string>,
    /** Answers to give instead, by endpoint: authorize, code, refresh, channels, list, download. */
    fail: {} as Record<string, Answer | 'hang' | undefined>,
    calls: [] as string[],
    asked: null as URLSearchParams | null,
    /** Every secret handed out, to search answers and logs for. */
    secrets: [] as string[],
    revoked: [] as string[],
    /** Like the real one: ends every token of the account. */
    revokeAll() { live.clear(); },
  };
  const issue = (kind: string) => {
    const token = `${kind}-${randomUUID()}`;
    live.add(token);
    state.secrets.push(token);
    return token;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
    const name = url.pathname === '/token' ? (form.get('grant_type') === 'refresh_token' ? 'refresh' : 'code')
      : url.pathname.startsWith('/yt/captions/') ? 'download' : url.pathname === '/yt/captions' ? 'list' : url.pathname.split('/').pop()!;
    state.calls.push(name);
    const fail = state.fail[name];
    if (fail === 'hang') return;
    if (fail) return send(...fail);

    if (name === 'authorize') {
      state.asked = url.searchParams;
      const code = `code-${randomUUID()}`;
      state.secrets.push(code);
      codes.set(code, url.searchParams);
      const back = new URLSearchParams({ state: url.searchParams.get('state')!, code, iss: 'https://accounts.google.com' });
      return res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri')}?${back}` }).end();
    }
    if (name === 'code') {
      const asked = codes.get(form.get('code')!);
      codes.delete(form.get('code')!);
      const good = asked && asked.get('redirect_uri') === form.get('redirect_uri') && asked.get('client_id') === form.get('client_id')
        && asked.get('code_challenge') === createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!good) return send(400, { error: 'invalid_grant', error_description: 'SECRET-GOOGLE-TEXT' });
      return send(200, { access_token: issue('access'), expires_in: 3600, scope: state.scope, ...(state.refresh ? { refresh_token: issue('refresh') } : {}) });
    }
    if (name === 'refresh') {
      if (!live.has(form.get('refresh_token')!)) return send(400, { error: 'invalid_grant', error_description: 'SECRET-GOOGLE-TEXT' });
      return send(200, { access_token: issue('access'), expires_in: 3600, scope: SCOPE });
    }
    if (name === 'revoke') {
      state.revoked.push(form.get('token')!);
      live.clear();
      return send(200, {});
    }
    if (!live.has(req.headers.authorization?.replace('Bearer ', '') ?? '')) return send(...refusal(401, 'authError'));
    if (name === 'channels') return send(200, { items: state.channels });
    if (name === 'list') return send(200, { items: state.tracks });
    if (name === 'download') {
      const file = state.files[decodeURIComponent(url.pathname.split('/').pop()!)];
      return file === undefined ? send(...refusal(404, 'captionNotFound')) : send(200, file);
    }
    send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(state, {
    urls: { authorize: `${at}/authorize`, token: `${at}/token`, revoke: `${at}/revoke`, youtube: `${at}/yt` },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}
