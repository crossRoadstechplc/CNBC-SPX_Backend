/** Everything the server needs from its environment. Nothing else reads process.env. */
export interface Config {
  production: boolean;
  port: number;
  databaseUrl: string;
  authSecret: string;
  /** This API's own public address, without a trailing slash. */
  apiUrl: string;
  /** Where people return after Google sign-in. */
  appUrl: string;
  /** Web origins that may call this API from a browser. */
  webOrigins: string[];
  /**
   * cookie: web app and API share a site; the session is an httpOnly, SameSite=Lax cookie.
   * bearer: they are on different sites, where such cookies are not sent; the web app holds a token instead.
   * Callers that are not browsers (the mobile app) always use a token.
   */
  sessionTransport: 'cookie' | 'bearer';
  /** Where the client's address comes from: the socket, Cloudflare's header, or a number of trusted proxies. */
  trustProxy: 'none' | 'cloudflare' | number;
  google: { clientId: string; clientSecret: string } | null;
  /** The only YouTube channel whose captions may be read and whose new videos are added. */
  youtubeChannelId: string;
  /** How new videos of that channel are added. off: never, whatever the admins' switch says. */
  youtubeNewVideos: 'private' | 'public' | 'off';
  /** Lower case. Null: leave the superadmins in the database as they are. */
  superAdminEmails: string[] | null;
  /** Where exchange rates come from. Null: switched off. */
  ratesUrl: string | null;
  /** For drafting articles from outlets (src/newsroom/). Null: no drafting, whatever the admins' switch says. */
  geminiApiKey: string | null;
  aiModel: string;
  /** One password for the whole site while it is not public (src/site-lock.ts). Null: no lock. Never logged. */
  sitePassword: string | null;
  s3: { bucket: string; endpoint: string; region: string; accessKeyId: string; secretAccessKey: string } | null;
  uploadsDir: string;
}

type Env = Record<string, string | undefined>;

/** Empty: the service that was chosen. "off": none. Throws when it is not a usable address. */
export function loadRatesUrl(value: string | undefined): string | null {
  const text = value?.trim() || 'https://apiv2.ankuaru.com/api/catalog/forex/latest';
  if (text === 'off') return null;
  const url = URL.canParse(text) ? new URL(text) : null;
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!url || !(url.protocol === 'https:' || local)) throw new Error('RATES_URL must be an https address, or the word off.');
  return url.href;
}

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const get = (name: string) => env[name]?.trim() || undefined;
  const need = (name: string) => {
    const value = get(name);
    if (!value) problems.push(`${name} is missing.`);
    return value ?? '';
  };
  const onRender = env.RENDER === 'true';
  const production = env.NODE_ENV === 'production' || onRender;

  const origin = (name: string, value: string) => {
    try {
      const url = new URL(value);
      if (value.includes('*') || !/^https?:$/.test(url.protocol) || url.origin !== value.replace(/\/$/, '')) throw 0;
      const local = ['localhost', '127.0.0.1'].includes(url.hostname);
      // A page on the developer's own computer may use a deployed API; nothing else may use plain HTTP.
      if (production && url.protocol === 'http:' && (!local || name === 'API_URL')) throw 0;
      return url.origin;
    } catch {
      problems.push(`${name} must be a full address without a path, such as https://example.com (https in production, no wildcards).`);
      return '';
    }
  };

  const databaseUrl = need('DATABASE_URL');
  const authSecret = need('AUTH_SECRET');
  if (authSecret && authSecret.length < 32) problems.push('AUTH_SECRET must be at least 32 characters.');
  const apiUrl = origin('API_URL', get('API_URL') ?? get('RENDER_EXTERNAL_URL') ?? (production ? '' : 'http://localhost:4000'));
  const appUrl = origin('APP_URL', get('APP_URL') ?? (production ? '' : 'http://localhost:8081'));
  const webOrigins = [...new Set([
    appUrl,
    ...(get('WEB_ORIGINS') ?? '').split(',').map((o) => o.trim()).filter(Boolean).map((o) => origin('WEB_ORIGINS', o)),
  ])];

  const sessionTransport = get('SESSION_TRANSPORT') ?? 'cookie';
  if (sessionTransport !== 'cookie' && sessionTransport !== 'bearer') problems.push('SESSION_TRANSPORT must be cookie or bearer.');

  const trust = get('TRUST_PROXY') ?? (onRender ? 'cloudflare' : 'none');
  const trustProxy = trust === 'none' || trust === 'cloudflare' ? trust : Number(trust);
  if (typeof trustProxy === 'number' && !(Number.isInteger(trustProxy) && trustProxy > 0 && trustProxy < 10)) {
    problems.push('TRUST_PROXY must be none, cloudflare or a number of proxies.');
  }

  const clientId = get('GOOGLE_CLIENT_ID');
  const clientSecret = get('GOOGLE_CLIENT_SECRET');
  if (!clientId !== !clientSecret) problems.push('Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither.');

  const youtubeChannelId = get('YOUTUBE_CHANNEL_ID') ?? 'UCU0w9kN8GhATQQnSrPC46SA'; // CNBC Africa - SPX
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(youtubeChannelId)) problems.push('YOUTUBE_CHANNEL_ID must be a channel ID: UC and 22 more characters.');

  // Off unless asked for on a developer's computer and in the tests, so that those never call YouTube.
  const youtubeNewVideos = get('YOUTUBE_NEW_VIDEOS') ?? (production ? 'private' : 'off');
  if (!['private', 'public', 'off'].includes(youtubeNewVideos)) problems.push('YOUTUBE_NEW_VIDEOS must be private, public or off.');

  // A developer's server may use the live database without knowing this list, so without the setting it changes nothing.
  const superAdmins = get('SUPERADMIN_EMAILS');
  const superAdminEmails = superAdmins === undefined && !production
    ? null : [...new Set((superAdmins ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))];

  let ratesUrl: string | null = null;
  try {
    ratesUrl = loadRatesUrl(get('RATES_URL'));
  } catch (error) {
    problems.push((error as Error).message);
  }

  const aiModel = get('AI_MODEL') ?? 'gemini-helium';
  if (!/^[a-z0-9][a-z0-9.-]{2,80}$/.test(aiModel)) problems.push('AI_MODEL must be the ID of a Gemini model, such as gemini-helium.');
  const geminiApiKey = get('GEMINI_API_KEY') ?? null;
  // It is sent as a header, which allows no such characters. The message must not repeat it.
  if (geminiApiKey && !/^[\x21-\x7e]+$/.test(geminiApiKey)) problems.push('GEMINI_API_KEY contains characters that no key has.');

  const sitePassword = get('SITE_PASSWORD') ?? null;
  // The message must not repeat it.
  if (sitePassword && sitePassword.length < 10) problems.push('SITE_PASSWORD must be at least 10 characters, or empty for a site without a password.');

  const s3Names = ['S3_BUCKET', 'S3_ENDPOINT', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
  const s3Values = s3Names.map(get);
  const hasS3 = s3Values.every(Boolean);
  if (!hasS3 && s3Values.some(Boolean)) problems.push(`Set all of ${s3Names.join(', ')}, or none.`);
  const [bucket, endpoint, region, accessKeyId, secretAccessKey] = s3Values as string[];

  const port = Number(get('PORT') ?? 4000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push('PORT must be a port number.');

  if (problems.length) throw new Error(`The server is not configured correctly:\n- ${[...new Set(problems)].join('\n- ')}`);
  return {
    production, port, databaseUrl, authSecret, apiUrl, appUrl, webOrigins,
    sessionTransport: sessionTransport as Config['sessionTransport'],
    trustProxy,
    google: clientId && clientSecret ? { clientId, clientSecret } : null,
    youtubeChannelId,
    youtubeNewVideos: youtubeNewVideos as Config['youtubeNewVideos'],
    superAdminEmails,
    ratesUrl,
    geminiApiKey,
    aiModel,
    sitePassword,
    s3: hasS3 ? { bucket: bucket!, endpoint: endpoint!, region: region!, accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey! } : null,
    uploadsDir: get('UPLOADS_DIR') ?? 'uploads',
  };
}
