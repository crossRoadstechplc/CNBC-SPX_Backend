import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { Config } from './config.ts';
import { ApiError } from './errors.ts';

export const MAX_BYTES = 500 * 1024 * 1024;
export const URL_LIFETIME_SECONDS = 60 * 60;
export const VIDEO_TYPES: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
/** The only names we ever store, so a name can never point outside the storage folder. */
export const VIDEO_PATH = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(mp4|webm|mov)$/;
const WRONG_TYPE = 'Please choose an MP4, WebM or MOV video.';

/** The only part of the server that knows where videos are kept. */
export interface VideoStorage {
  /** Stores the whole stream under this name, or leaves nothing behind. */
  save(name: string, body: Readable): Promise<void>;
  exists(name: string): Promise<boolean>;
  remove(name: string): Promise<void>;
  /** A link that plays the file for URL_LIFETIME_SECONDS. */
  signedUrl(name: string): Promise<string>;
}

export const typeOf = (name: string) => VIDEO_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];

export function newVideoName(fileName: string): string {
  if (!typeOf(fileName)) throw new ApiError('invalid', WRONG_TYPE);
  return `${randomUUID()}.${fileName.split('.').pop()!.toLowerCase()}`;
}

/** The first bytes must match the kind of video the name claims. */
export function hasVideoSignature(extension: string, head: Buffer): boolean {
  if (extension === 'webm') return head.readUInt32BE(0) === 0x1a45dfa3 && head.includes('webm');
  const box = head.toString('latin1', 4, 8);
  const quickTime = head.toString('latin1', 8, 12) === 'qt  ';
  if (extension === 'mp4') return box === 'ftyp' && !quickTime;
  // Older MOV files start with their contents instead of a type.
  return box === 'ftyp' || ['moov', 'mdat', 'wide', 'free', 'skip'].includes(box);
}

const HEAD_BYTES = 64;

/** Passes the video through while checking its signature and size, so it is never held in memory. */
export function videoCheck(extension: string, maxBytes = MAX_BYTES): Transform {
  let total = 0;
  let head: Buffer | null = Buffer.alloc(0);
  const checkHead = (stream: Transform) => {
    if (head!.length < 12 || !hasVideoSignature(extension, head!)) return new ApiError('invalid', WRONG_TYPE);
    stream.push(head);
    head = null;
    return null;
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > maxBytes) return done(new ApiError('invalid', 'The video must be 500 MB or smaller.', 413));
      if (!head) return done(null, chunk);
      head = Buffer.concat([head, chunk]);
      done(head.length < HEAD_BYTES ? null : checkHead(this));
    },
    flush(done) {
      done(head ? checkHead(this) : null);
    },
  });
}

export interface LocalStorage extends VideoStorage {
  /** The full path of the file if this link is genuine and has not expired. */
  resolve(name: string, expires: unknown, signature: unknown): string | null;
}

/** Files on this computer's disk. For development only. */
export async function createLocalStorage(config: Config): Promise<LocalStorage> {
  const root = path.resolve(config.uploadsDir);
  const partial = path.join(root, '.partial');
  await mkdir(partial, { recursive: true });
  // Whatever is left here belongs to uploads cut off when the server last stopped.
  for (const name of await readdir(partial)) await rm(path.join(partial, name), { force: true });

  const key = Buffer.from(hkdfSync('sha256', config.authSecret, '', 'video links', 32));
  const sign = (name: string, expires: number) => createHmac('sha256', key).update(`${name}\n${expires}`).digest();
  const file = (name: string) => {
    if (!VIDEO_PATH.test(name)) throw new ApiError('not_found', 'This video is no longer available.');
    return path.join(root, name);
  };

  return {
    async save(name, body) {
      const target = file(name);
      const temporary = path.join(partial, name);
      try {
        await pipeline(body, createWriteStream(temporary, { flags: 'wx' }));
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    },
    exists: (name) => VIDEO_PATH.test(name) ? access(file(name)).then(() => true, () => false) : Promise.resolve(false),
    remove: (name) => rm(file(name), { force: true }),
    async signedUrl(name) {
      file(name);
      const expires = Math.floor(Date.now() / 1000) + URL_LIFETIME_SECONDS;
      return `${config.apiUrl}/media/${name}?${new URLSearchParams({ expires: String(expires), signature: sign(name, expires).toString('base64url') })}`;
    },
    resolve(name, expires, signature) {
      if (!VIDEO_PATH.test(name) || typeof expires !== 'string' || !/^\d{1,12}$/.test(expires) || typeof signature !== 'string') return null;
      const given = Buffer.from(signature, 'base64url');
      const expected = sign(name, Number(expires));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      return Number(expires) * 1000 > Date.now() ? path.join(root, name) : null;
    },
  };
}

/** Neon Object Storage, Cloudflare R2, or anything else that speaks S3. */
export function createS3Storage({ bucket, endpoint, region, accessKeyId, secretAccessKey }: NonNullable<Config['s3']>): VideoStorage {
  const client = new S3Client({
    endpoint, region, credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, // Neon requires it and R2 accepts it.
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return {
    async save(name, body) {
      const upload = new Upload({
        client, queueSize: 2, partSize: 8 * 1024 * 1024,
        params: { Bucket: bucket, Key: name, Body: body, ContentType: typeOf(name) },
      });
      // On failure the parts sent so far are deleted (leavePartsOnError is off by default).
      await upload.done();
    },
    exists: (name) => client.send(new HeadObjectCommand({ Bucket: bucket, Key: name })).then(() => true, (error) => {
      if (error?.$metadata?.httpStatusCode === 404) return false;
      throw error;
    }),
    remove: async (name) => { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: name })); },
    signedUrl: (name) => getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: name }), { expiresIn: URL_LIFETIME_SECONDS }),
  };
}

const unavailable = async (): Promise<never> => {
  throw new ApiError('invalid', 'Video uploads are not set up on this server yet. Use a YouTube link instead.', 503);
};
/** In production without S3: a hosted disk is wiped on every restart, so uploads are refused instead of lost. */
export const noStorage: VideoStorage = {
  save: unavailable,
  exists: unavailable,
  remove: async () => {},
  signedUrl: async () => { throw new ApiError('not_found', 'This video is no longer available.'); },
};

export async function createStorage(config: Config): Promise<{ storage: VideoStorage; local: LocalStorage | null }> {
  if (config.s3) return { storage: createS3Storage(config.s3), local: null };
  if (config.production) return { storage: noStorage, local: null };
  const local = await createLocalStorage(config);
  return { storage: local, local };
}
