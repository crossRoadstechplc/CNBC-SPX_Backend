import express, { type ErrorRequestHandler, type Express } from 'express';
import helmet from 'helmet';

import { adminRoutes } from './admin.ts';
import { createAuth } from './auth.ts';
import type { Config } from './config.ts';
import { contentRoutes } from './content.ts';
import type { Db } from './db.ts';
import { editorialRoutes } from './editorial.ts';
import { ApiError, toApiError } from './errors.ts';
import { originGuard, sendJson } from './http.ts';
import { createLimits, type LimitName } from './limits.ts';
import { memberRoutes } from './members.ts';
import { createNewsroom, type Newsroom } from './newsroom/newsroom.ts';
import { reviewRoutes } from './newsroom/review.ts';
import { newsroomRoutes } from './newsroom/routes.ts';
import { createPrices, type Prices } from './prices/prices.ts';
import { priceAdminRoutes, priceRoutes } from './prices/routes.ts';
import { createRates, ratesAdminRoutes, ratesRoutes, type Rates } from './rates.ts';
import { createSessions } from './session.ts';
import { siteLock } from './site-lock.ts';
import { createStorage, typeOf } from './storage.ts';
import { viewRoutes, type ViewOptions } from './views.ts';
import { createYouTubeFeed, youtubeFeedRoutes, type YouTubeFeed } from './youtube-feed.ts';
import { createYouTube, type YouTubeOptions } from './youtube.ts';

export interface AppOptions {
  /** For tests. */
  limits?: Partial<Record<LimitName, number>>;
  maxUploadBytes?: number;
  views?: ViewOptions;
  youtube?: YouTubeOptions;
  /** The ones that src/index.ts starts and stops. Otherwise nothing is fetched until an admin asks. */
  rates?: Rates;
  youtubeFeed?: YouTubeFeed;
  newsroom?: Newsroom;
  prices?: Prices;
}

const HEALTH_CACHE_MS = 15_000;

export async function createApp(config: Config, db: Db, options: AppOptions = {}): Promise<Express> {
  const auth = createAuth(config, db);
  const sessions = createSessions(config, db, auth);
  const { storage, local } = await createStorage(config);
  const limit = createLimits(config, options.limits);
  const youtube = createYouTube(config, db, sessions, limit, options.youtube);

  const rates = options.rates ?? createRates(config, db);
  const youtubeFeed = options.youtubeFeed ?? createYouTubeFeed(config, db);
  const newsroom = options.newsroom ?? createNewsroom(config, db);
  const prices = options.prices ?? createPrices(config, db, newsroom.ai);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', typeof config.trustProxy === 'number' ? config.trustProxy : false);
  app.set('query parser', 'simple');
  app.use(helmet());
  // Nothing here is a page for search results, also after the website's launch. A robots.txt would keep crawlers from ever reading this.
  app.use((_req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    next();
  });

  // Says only that the server runs. Render's checks and any keep-awake service use this one, because /health
  // queries the database and would never let Neon go to sleep.
  app.get('/live', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  });

  // Open to everyone, so the answer is shared for a moment instead of querying the database for each request.
  let health: { at: number; ok: Promise<boolean> } | null = null;
  app.get('/health', async (_req, res) => {
    if (!health || Date.now() - health.at > HEALTH_CACHE_MS) {
      health = { at: Date.now(), ok: db.query('select 1').then(() => true, () => false) };
    }
    const ok = await health.ok;
    if (!ok) health = null;
    res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'database unavailable' });
  });

  // Pages of the API itself, not calls from the web app, so they have their own check, limit and error page.
  // In front of the lock too: the owner of the channel only has a link, and that link opens nothing else.
  app.use('/api/youtube', youtube.publicRoutes());

  app.use(originGuard(config));
  app.use(limit('all'));

  if (local) {
    // Links are only given out for items the caller may see (see content.ts).
    app.get('/media/:name', (req, res, next) => {
      const file = local.resolve(req.params.name, req.query.expires, req.query.signature);
      if (!file) return next(new ApiError('not_found', 'This video is no longer available.'));
      res.set({ 'Content-Type': typeOf(req.params.name)!, 'Cross-Origin-Resource-Policy': 'cross-origin' });
      res.sendFile(file, { cacheControl: false, dotfiles: 'allow', headers: { 'Cache-Control': 'private, max-age=3600' } }, (error) => {
        // After the first byte there is nothing left to say; people skip around in videos all the time.
        if (!error || res.headersSent) return;
        const outOfRange = (error as { status?: number }).status === 416;
        next(new ApiError(outOfRange ? 'invalid' : 'not_found', 'This video is no longer available.', outOfRange ? 416 : 404));
      });
    });
  }

  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  if (config.sitePassword) app.use('/api', siteLock(config.sitePassword, limit));
  app.use('/api', sessions.routes(limit));
  app.use('/api', contentRoutes(db, sessions, storage, limit));
  app.use('/api', viewRoutes(config, db, sessions, limit, options.views));
  app.use('/api', editorialRoutes(db, sessions, limit));
  app.use('/api', ratesRoutes(db));
  app.use('/api', priceRoutes(db));
  app.use('/api/admin/youtube', youtube.adminRoutes(youtubeFeedRoutes(youtubeFeed, limit)));
  app.use('/api/admin/members', memberRoutes(db, sessions, limit));
  app.use('/api/admin', adminRoutes(db, sessions, storage,
    [ratesAdminRoutes(rates, limit), newsroomRoutes(db, newsroom, limit), reviewRoutes(db), priceAdminRoutes(db, prices, limit)], options.maxUploadBytes));

  app.use(() => {
    throw new ApiError('not_found', 'Not found.');
  });

  const onError: ErrorRequestHandler = (error, req, res, next) => {
    const safe = toApiError(error);
    // The path, not the full address: a query can hold a sign-in code.
    if (safe.status >= 500 && !(error instanceof ApiError)) console.error(`${req.method} ${req.path} failed:`, error);
    if (res.headersSent) return next(error);
    sendJson(res.status(safe.status), { code: safe.code, message: safe.message });
  };
  app.use(onError);
  return app;
}
