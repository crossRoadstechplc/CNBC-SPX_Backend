import { betterAuth } from 'better-auth';
import { bearer } from 'better-auth/plugins';

import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { applySuperAdmins } from './members.ts';

export type Auth = ReturnType<typeof createAuth>;

export const COOKIE_PREFIX = 'cnbc-spx';
const DAY = 60 * 60 * 24;

/** We only need to know who signed in, so Google's own access keys are never stored. */
const withoutTokens = async <T extends object>(account: T) => ({
  data: {
    ...account, accessToken: null, refreshToken: null, idToken: null,
    accessTokenExpiresAt: null, refreshTokenExpiresAt: null, scope: null,
  },
});

/**
 * Only Better Auth's Google callback is reachable over HTTP. Everything else goes through session.ts, which
 * decides what each request may set. In particular nothing outside can write a name, email or flag later on.
 */
export function createAuth(config: Config, db: Db) {
  const superAdmins = config.superAdminEmails ?? [];
  /** Somebody on the list whose account is newer than the start of the server gets the role with this login. */
  const onLogin = async (session: { userId: string }) => {
    if (!superAdmins.length) return;
    await applySuperAdmins(db, superAdmins, session.userId)
      .catch((error: Error) => console.error('A login could not be compared with the superadmins:', error.message));
  };
  return betterAuth({
    appName: 'CNBC-SPX',
    baseURL: config.apiUrl,
    basePath: '/api/auth',
    secret: config.authSecret,
    database: db,
    trustedOrigins: config.webOrigins,
    telemetry: { enabled: false },
    logger: { level: 'error' },
    emailAndPassword: { enabled: true, minPasswordLength: 8, maxPasswordLength: 128 },
    socialProviders: config.google
      ? {
          google: {
            ...config.google,
            prompt: 'select_account',
            includeGrantedScopes: false,
            // Never the email: names are public.
            mapProfileToUser: (profile) => ({ name: profile.name ?? '', image: undefined }),
          },
        }
      : {},
    account: {
      // An existing account is joined with a Google login only when both sides have proved they own the address.
      // Password accounts here never have (no email is sent), so Google sign-in to one is refused.
      accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: true },
      updateAccountOnSignIn: false,
    },
    databaseHooks: {
      account: { create: { before: withoutTokens }, update: { before: withoutTokens } },
      session: { create: { after: onLogin } },
    },
    session: { expiresIn: 30 * DAY, updateAge: DAY, cookieCache: { enabled: false } },
    // Our own limits (limits.ts) know the real client address and cover every route.
    rateLimit: { enabled: false },
    onAPIError: { errorURL: `${config.appUrl}/login` },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      useSecureCookies: config.apiUrl.startsWith('https:'),
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', path: '/' },
      ipAddress: { disableIpTracking: true },
      database: { generateId: 'uuid' },
    },
    plugins: [bearer({ requireSignature: true })],
  });
}
