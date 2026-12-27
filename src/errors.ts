import { isAPIError } from 'better-auth/api';

/** The same codes as ApiErrorCode in the app's src/lib/types.ts. */
export type ErrorCode = 'unauthorized' | 'forbidden' | 'not_found' | 'invalid' | 'rate_limited' | 'blocked' | 'unknown' | 'wrong_password' | 'site_locked';

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401, forbidden: 403, not_found: 404, invalid: 400, rate_limited: 429, blocked: 403, unknown: 500,
  // Of the lock around the whole site (site-lock.ts), which has nothing to do with accounts.
  wrong_password: 401, site_locked: 401,
};

/** An error whose message is safe to show to people. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string, status = STATUS[code]) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export const CHECK_VALUES = 'Please check the values and try again.';

/** Constraint names from the migrations, with what the person should fix. */
const CONSTRAINTS: Record<string, string> = {
  content_title_check: 'The title must be between 1 and 200 characters.',
  content_one_video: 'Choose either a YouTube link or an uploaded video.',
  content_youtube_id_check: 'That is not a valid YouTube video.',
  content_video_path_key: 'That video is already used by another item.',
  content_public_complete: 'Public content needs a title, a synopsis and a transcript.',
  news_outlets_url_key: 'That outlet is already in the list.',
  price_items_code_once: 'Another item of this kind already has that code.',
  price_items_name_once: 'That item is already in the list.',
  price_sources_once: 'That page is already in the list.',
  terms_once: 'That word is already in the list.',
};

const AUTH: Record<string, [ErrorCode, string]> = {
  INVALID_EMAIL_OR_PASSWORD: ['unauthorized', 'The email or password is incorrect.'],
  USER_ALREADY_EXISTS: ['invalid', 'An account with this email already exists.'],
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: ['invalid', 'An account with this email already exists.'],
  PASSWORD_TOO_SHORT: ['invalid', 'Your password must be at least 8 characters.'],
  PASSWORD_TOO_LONG: ['invalid', 'Your password must be at most 128 characters.'],
  INVALID_EMAIL: ['invalid', 'Please enter a valid email address.'],
};

/** Turns any failure into an ApiError. Raw server text is never passed on; unexpected errors are logged by the caller. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (isAPIError(error)) {
    const known = AUTH[String(error.body?.code)];
    if (known) return new ApiError(...known);
    return error.statusCode < 500
      ? new ApiError('invalid', 'Please check your email and password.')
      : new ApiError('unknown', 'Something went wrong. Please try again.');
  }
  const { code = '', detail = '', constraint = '', message = '', status, type } = (error ?? {}) as {
    code?: string; detail?: string; constraint?: string; message?: string; status?: number; type?: string;
  };
  // Raised on purpose by our database functions; the message is written for people.
  if (typeof code === 'string' && code.startsWith('PT') && detail in STATUS) return new ApiError(detail as ErrorCode, message);
  if (['23514', '23505', '23502', '22P02', '22021', '22008', '22007'].includes(code)) {
    return new ApiError('invalid', CONSTRAINTS[constraint] ?? CHECK_VALUES);
  }
  if (type === 'entity.too.large') return new ApiError('invalid', 'That is too long.', 413);
  // Errors from Express itself, such as malformed JSON or a badly encoded address.
  if (typeof status === 'number' && status >= 400 && status < 500) return new ApiError('invalid', CHECK_VALUES, status);
  return new ApiError('unknown', 'Something went wrong. Please try again.');
}
