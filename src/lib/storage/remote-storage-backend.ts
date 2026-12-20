import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { MultipartUploadComplete, MultipartUploadInit, UploadedPart } from '../types';
import {
  StorageAdapterError,
  StorageInputError,
  StorageInvalidKeyError,
  StorageServiceError,
} from './adapters/adapter-interface';
import {
  NO_SUCH_UPLOAD_CODE,
  S3_MAX_PART_BYTES,
  S3_MAX_PARTS,
  S3_MIN_PART_BYTES,
  UNCONFIRMED_COMPLETION_CODE,
  expectedMultipartEtag,
  toNodeReadable,
} from './adapters/s3';
import {
  ObjectStat,
  PayloadTooLargeForMemoryError,
  StorageSigningSecretMissingError,
  getMaxInMemoryBytes,
} from './errors';
import { PART_URL_TTL_SECONDS } from './presign-limits';
import { stripEtagQuotes } from './etag';
import { assertRegularFile } from './temp-file';
import { multipartUploadKey, userConversionPrefix } from './key-namespace';
import { MAX_UPLOAD_ID_LENGTH } from './upload-id';
import { META_UPLOADED_AT, buildPutOptions, isObjectExpired, isValidContentType, limitFilename, toStoredObjectMetadata } from './object-attributes';
import type {
  IStorageBackend,
  PresignedUrlResult,
  StoredObject,
  UploadSessionInfo,
} from './types';
import type { GetObjectResult, ListedPart, ListedUpload, ObjectHead, S3ObjectClient } from './s3-object-client';

/**
 * Job storage on an S3-compatible object store (OCI Object Storage in production): the
 * IStorageBackend that STORAGE_DRIVER=oci|s3 puts behind the API routes, the queue and the worker.
 *
 * - Objects, multipart parts and presigned URLs live on the object store; this class holds no
 *   object or session state. An upload session is an HMAC-signed, self-describing token handed out
 *   as the `uploadId`, so any API instance can serve any request of an upload. Parts are tracked by
 *   the object store (ListParts).
 * - Small objects are read into memory; larger ones are staged to a scratch file so native engines
 *   can read them by path. Staged files are short-lived worker scratch, not storage.
 * - Per-object attributes use the mapping in object-attributes.ts, shared with S3CompatibleStorage.
 */

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const MS_PER_SECOND = 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Default part size for a new multipart upload (the S3 minimum for every part but the last). */
export const REMOTE_DEFAULT_PART_BYTES = S3_MIN_PART_BYTES;
/** Open multipart sessions and the objects they produce live for a day, like the local S3 backend. */
export const REMOTE_UPLOAD_SESSION_TTL_MS = 24 * HOUR_MS;
/** Time to live of an object stored without an explicit one. */
export const REMOTE_DEFAULT_OBJECT_TTL_MS = HOUR_MS;
/** A part received from a request body is buffered whole (S3 needs its length); this bounds that buffer. */
export const REMOTE_STREAMED_PART_MAX_BYTES = 64 * MIB;
/** Objects up to this size are read into memory; larger ones are staged to a scratch file. */
export const REMOTE_INLINE_OBJECT_MAX_BYTES = 16 * MIB;
/** Largest object that will be staged to scratch disk. */
export const REMOTE_STAGED_OBJECT_MAX_BYTES = 10 * GIB;
/** Staged scratch files older than this are removed the next time one is staged. */
export const REMOTE_STAGED_FILE_MAX_AGE_MS = 6 * HOUR_MS;
/** deleteByPrefix refuses to walk past this many objects. */
export const REMOTE_DELETE_BY_PREFIX_MAX_OBJECTS = 10_000;
/** The listing of one owner's open uploads refuses to walk past this many. */
export const REMOTE_OWNER_OPEN_UPLOADS_MAX = 10_000;
const DELETE_CONCURRENCY = 8;
/** The times the open uploads of an owner are listed and aborted before one that stays open fails the erasure. */
const REMOTE_ABORT_ROUNDS = 3;
const UPLOAD_TOKEN_VERSION = 'v1';
const MAX_FILENAME_KEY_LENGTH = 200;
const STAGED_FILE_SUFFIX = '.staged';
const STAGED_DIR_MODE = 0o700;
const STAGED_FILE_MODE = 0o600;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_BAD_REQUEST = 400;
const DEFAULT_PRESIGN_SECONDS = 3600;

interface UploadToken {
  /** Object store upload id. */
  u: string;
  /** Object key. */
  k: string;
  f: string;
  m: string;
  t: number;
  p: number;
  n: number;
  o?: string;
  /** Creation time, epoch ms. */
  c: number;
}

export interface RemoteStorageBackendOptions {
  /** Secret that signs upload session tokens; the same on every API instance and worker. */
  signingSecret: string;
  providerName?: string;
  /** Directory for staged scratch files; defaults to a private directory under the OS temp dir. */
  scratchDir?: string;
}

function statusError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export class RemoteStorageBackend implements IStorageBackend {
  readonly providerName: string;
  readonly kind = 'remote' as const;
  private readonly client: S3ObjectClient;
  private readonly signingSecret: string;
  private readonly scratchDir: string;

  constructor(client: S3ObjectClient, options: RemoteStorageBackendOptions) {
    if (!options.signingSecret) {
      throw new StorageSigningSecretMissingError(
        'Remote storage needs STORAGE_SIGNING_SECRET to sign upload session tokens.'
      );
    }
    this.client = client;
    this.signingSecret = options.signingSecret;
    this.providerName = options.providerName ?? client.providerName;
    this.scratchDir = options.scratchDir ?? path.join(os.tmpdir(), 'easyconvert-staged');
  }

  // ---------------------------------------------------------------------------------------------
  // Upload session tokens
  // ---------------------------------------------------------------------------------------------

  private sign(body: string): string {
    return crypto.createHmac('sha256', this.signingSecret).update(`${UPLOAD_TOKEN_VERSION}.${body}`).digest('base64url');
  }

  private encodeToken(token: UploadToken): string {
    const body = Buffer.from(JSON.stringify(token), 'utf-8').toString('base64url');
    return `${UPLOAD_TOKEN_VERSION}.${body}.${this.sign(body)}`;
  }

  /** The session behind an upload id, or undefined when the token is malformed, forged, or expired. */
  private decodeToken(uploadId: string): UploadToken | undefined {
    if (typeof uploadId !== 'string' || uploadId.length > MAX_UPLOAD_ID_LENGTH) return undefined;
    const pieces = uploadId.split('.');
    if (pieces.length !== 3 || pieces[0] !== UPLOAD_TOKEN_VERSION) return undefined;
    const expected = Buffer.from(this.sign(pieces[1]), 'utf-8');
    const provided = Buffer.from(pieces[2], 'utf-8');
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(pieces[1], 'base64url').toString('utf-8'));
    } catch {
      return undefined;
    }
    const token = parsed as Partial<UploadToken> | null;
    if (
      !token ||
      typeof token.u !== 'string' ||
      typeof token.k !== 'string' ||
      typeof token.f !== 'string' ||
      typeof token.m !== 'string' ||
      !isSafeCount(token.t) ||
      !isSafeCount(token.p) ||
      !isSafeCount(token.n) ||
      !isSafeCount(token.c) ||
      (token.o !== undefined && typeof token.o !== 'string')
    ) {
      return undefined;
    }
    if (Date.now() > token.c + REMOTE_UPLOAD_SESSION_TTL_MS) return undefined;
    return token as UploadToken;
  }

  private requireSession(uploadId: string): UploadToken {
    const token = this.decodeToken(uploadId);
    if (!token) {
      throw new StorageInputError(`Invalid or expired multipart upload session: ${uploadId}`, this.providerName);
    }
    return token;
  }

  getUploadSession(uploadId: string): UploadSessionInfo | undefined {
    const token = this.decodeToken(uploadId);
    if (!token) return undefined;
    return {
      uploadId,
      key: token.k,
      filename: token.f,
      mimeType: token.m,
      totalSize: token.t,
      partSize: token.p,
      totalParts: token.n,
      createdAt: token.c,
      ownerUserId: token.o,
    };
  }

  getUploadOwner(uploadId: string): string | undefined {
    return this.decodeToken(uploadId)?.o;
  }

  /** The parts the object store holds for an open session (ListParts), or undefined for an unknown session. */
  async getUploadedParts(uploadId: string): Promise<Array<{ partNumber: number; etag: string; size: number }> | undefined> {
    const session = this.decodeToken(uploadId);
    if (!session) return undefined;
    return this.client.listParts(session.k, session.u);
  }

  // ---------------------------------------------------------------------------------------------
  // Multipart uploads
  // ---------------------------------------------------------------------------------------------

  async initiateMultipartUpload(
    filename: string,
    mimeType: string,
    totalSize: number,
    ownerUserId?: string,
    partSize?: number
  ): Promise<MultipartUploadInit> {
    if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
      throw new StorageInputError(`Invalid upload size: ${totalSize}`, this.providerName);
    }
    if (typeof filename !== 'string' || filename.length === 0) {
      throw new StorageInputError('An upload needs a filename', this.providerName);
    }
    if (!isValidContentType(mimeType)) {
      throw new StorageInputError('An upload needs a printable ASCII content type of at most 255 characters', this.providerName);
    }
    const resolvedPartSize = partSize && partSize > 0 ? Math.floor(partSize) : REMOTE_DEFAULT_PART_BYTES;
    const totalParts = Math.max(1, Math.ceil(totalSize / resolvedPartSize));
    if (totalParts > S3_MAX_PARTS) {
      throw new StorageInputError(
        `An upload of ${totalSize} bytes in ${resolvedPartSize}-byte parts needs ${totalParts} parts; the limit is ${S3_MAX_PARTS}.`,
        this.providerName
      );
    }
    if (resolvedPartSize > S3_MAX_PART_BYTES || (totalParts > 1 && resolvedPartSize < S3_MIN_PART_BYTES)) {
      throw new StorageInputError(
        `Part size ${resolvedPartSize} must be between ${S3_MIN_PART_BYTES} and ${S3_MAX_PART_BYTES} bytes for a multi-part upload.`,
        this.providerName
      );
    }

    const now = Date.now();
    const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, MAX_FILENAME_KEY_LENGTH);
    const unique = `${now}_${crypto.randomBytes(8).toString('hex')}`;
    const key = multipartUploadKey(ownerUserId, `${unique}_${safeName}`);

    const rawUploadId = await this.client.createMultipartUpload(
      key,
      buildPutOptions(
        this.providerName,
        key,
        // The object's expiry is fixed when the upload opens: the longest open session plus a day of use.
        { contentType: mimeType, filename, ttlSeconds: (2 * REMOTE_UPLOAD_SESSION_TTL_MS) / MS_PER_SECOND },
        now
      )
    );
    const uploadId = this.encodeToken({
      u: rawUploadId,
      k: key,
      f: limitFilename(filename, this.providerName),
      m: mimeType,
      t: totalSize,
      p: resolvedPartSize,
      n: totalParts,
      o: ownerUserId,
      c: now,
    });
    return { uploadId, key, partSize: resolvedPartSize, totalParts, expiresAt: now + REMOTE_UPLOAD_SESSION_TTL_MS };
  }

  async uploadPart(uploadId: string, partNumber: number, buffer: Buffer): Promise<UploadedPart> {
    const session = this.requireSession(uploadId);
    const { etag } = await this.client.uploadPart(session.k, session.u, partNumber, buffer);
    return { partNumber, etag, size: buffer.length };
  }

  /** Buffers one request-body part (S3 needs its length up front), bounded by the part and session limits. */
  async uploadPartStream(
    uploadId: string,
    partNumber: number,
    stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
    maxPartBytes?: number,
    maxTotalBytes?: number,
    currentSessionBytes: number = 0
  ): Promise<UploadedPart> {
    this.requireSession(uploadId);
    const limit = Math.min(maxPartBytes ?? REMOTE_STREAMED_PART_MAX_BYTES, S3_MAX_PART_BYTES);
    const source = toNodeReadable(stream);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of source) {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += piece.length;
      if (total > limit) {
        source.destroy();
        throw statusError(`Part size exceeds maximum allowed part size of ${limit} bytes.`, HTTP_PAYLOAD_TOO_LARGE);
      }
      if (maxTotalBytes !== undefined && currentSessionBytes + total > maxTotalBytes) {
        source.destroy();
        throw statusError(`Total upload size exceeds maximum allowed size of ${maxTotalBytes} bytes.`, HTTP_PAYLOAD_TOO_LARGE);
      }
      chunks.push(piece);
    }
    if (total === 0) {
      throw statusError('Chunk payload is empty (0 bytes).', HTTP_BAD_REQUEST);
    }
    return this.uploadPart(uploadId, partNumber, Buffer.concat(chunks, total));
  }

  private validatedExpectedPartsForRecovery(
    expectedParts?: { partNumber: number; etag?: string }[]
  ): Array<{ partNumber: number; etag: string }> | null {
    if (!Array.isArray(expectedParts) || expectedParts.length === 0) return null;
    const seen = new Set<number>();
    const normalized: Array<{ partNumber: number; etag: string }> = [];
    for (const part of expectedParts) {
      if (
        !Number.isInteger(part?.partNumber) ||
        part.partNumber < 1 ||
        part.partNumber > S3_MAX_PARTS ||
        seen.has(part.partNumber) ||
        typeof part.etag !== 'string' ||
        part.etag.length === 0
      ) {
        return null;
      }
      seen.add(part.partNumber);
      normalized.push({ partNumber: part.partNumber, etag: part.etag });
    }
    normalized.sort((a, b) => a.partNumber - b.partNumber);
    return normalized;
  }

  async completeMultipartUpload(
    uploadId: string,
    expectedParts?: { partNumber: number; etag?: string }[]
  ): Promise<MultipartUploadComplete> {
    const session = this.requireSession(uploadId);
    let listed: ListedPart[];
    try {
      listed = await this.client.listParts(session.k, session.u);
    } catch (err) {
      const recoveryParts =
        err instanceof StorageServiceError && err.code === NO_SUCH_UPLOAD_CODE
          ? this.validatedExpectedPartsForRecovery(expectedParts)
          : null;
      if (recoveryParts) {
        const recoveredEtag = await this.recoverLostCompletion(session.k, recoveryParts, session.t, err);
        return {
          location: `/api/storage/file/${encodeURIComponent(session.k)}`,
          key: session.k,
          size: session.t,
          etag: `"${recoveredEtag}"`,
        };
      }
      throw err;
    }
    if (listed.length === 0) {
      throw new StorageInputError(`Cannot complete empty multipart upload session: ${uploadId}`, this.providerName);
    }
    const byNumber = new Map(listed.map((part) => [part.partNumber, part]));

    let selected = [...listed].sort((a, b) => a.partNumber - b.partNumber);
    if (expectedParts !== undefined) {
      if (!Array.isArray(expectedParts) || expectedParts.length === 0) {
        throw new StorageInputError(`Cannot complete multipart upload with zero parts: ${uploadId}`, this.providerName);
      }
      const seen = new Set<number>();
      selected = [];
      for (const expected of expectedParts) {
        const number = expected?.partNumber;
        if (!Number.isInteger(number) || number < 1 || number > S3_MAX_PARTS) {
          throw new StorageInputError(`Invalid part number ${number} in expected parts list.`, this.providerName);
        }
        if (seen.has(number)) {
          throw new StorageInputError(`Part number ${number} is listed twice.`, this.providerName);
        }
        seen.add(number);
        const part = byNumber.get(number);
        if (!part) {
          throw new StorageInputError(`Missing part number ${number} in multipart upload session: ${uploadId}`, this.providerName);
        }
        if (expected.etag && stripEtagQuotes(expected.etag) !== stripEtagQuotes(part.etag)) {
          throw new StorageInputError(`ETag mismatch for part number ${number}: expected ${expected.etag}, got ${part.etag}`, this.providerName);
        }
        selected.push(part);
      }
      selected.sort((a, b) => a.partNumber - b.partNumber);
    }

    const size = selected.reduce((sum, part) => sum + part.size, 0);
    let etag: string;
    try {
      ({ etag } = await this.client.completeMultipartUpload(
        session.k,
        session.u,
        selected.map((part) => ({ partNumber: part.partNumber, etag: part.etag }))
      ));
    } catch (err) {
      etag = await this.recoverLostCompletion(session.k, selected, size, err);
    }
    return {
      location: `/api/storage/file/${encodeURIComponent(session.k)}`,
      key: session.k,
      size,
      etag: `"${etag}"`,
    };
  }

  /**
   * A completion the store carried out but whose answer was lost (a 5xx after the work was done)
   * reads as NoSuchUpload on the retry. If the object at the key is exactly the one these parts
   * assemble to (size and the ETag S3 derives from the part ETags), the upload did finish and its
   * ETag is returned; anything else, including another writer's object, rethrows the original error.
   */
  private async recoverLostCompletion(
    key: string,
    parts: ReadonlyArray<{ etag: string }>,
    size: number,
    error: unknown
  ): Promise<string> {
    const ambiguous =
      error instanceof StorageServiceError &&
      (error.code === NO_SUCH_UPLOAD_CODE || error.code === UNCONFIRMED_COMPLETION_CODE);
    const expected = ambiguous ? expectedMultipartEtag(parts.map((part) => part.etag)) : undefined;
    if (expected !== undefined) {
      const head = await this.client.headObject(key).catch(() => null);
      if (head?.size === size && stripEtagQuotes(head.etag).toLowerCase() === expected) {
        return expected;
      }
    }
    throw error;
  }

  async abortMultipartUpload(uploadId: string): Promise<boolean> {
    const session = this.decodeToken(uploadId);
    if (!session) return false;
    await this.client.abortMultipartUpload(session.k, session.u);
    return true;
  }

  /** The uploads that are open on the object store under the keys `ownerUserId` owns (the key of an upload names its owner). */
  private async openUploadsOfOwner(ownerUserId: string): Promise<ListedUpload[]> {
    const uploads: ListedUpload[] = [];
    const prefix = userConversionPrefix(ownerUserId);
    for await (const upload of this.client.listMultipartUploads(prefix, REMOTE_OWNER_OPEN_UPLOADS_MAX)) {
      // A store that ignored the prefix would list other accounts' uploads: only the owner's keys are taken.
      if (upload.key.startsWith(prefix)) uploads.push(upload);
    }
    return uploads;
  }

  /** The object store's ids of the uploads `ownerUserId` has open; rejects when the store cannot list them. */
  async uploadSessionsOfOwner(ownerUserId: string): Promise<string[]> {
    return (await this.openUploadsOfOwner(ownerUserId)).map((upload) => upload.uploadId).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Aborts every upload `ownerUserId` has open on the object store, with the parts it holds. An abort does not stop a part
   * that is being uploaded at that moment (the S3 reference: it may be necessary to abort more than once), so the uploads are
   * listed again after each round and aborted again until none is open, at most REMOTE_ABORT_ROUNDS times, and an upload that
   * is still open after the last round rejects. Answers the ids it aborted.
   */
  async abortUploadSessionsOfOwner(ownerUserId: string): Promise<string[]> {
    const aborted = new Set<string>();
    for (let round = 0; round < REMOTE_ABORT_ROUNDS; round++) {
      const uploads = await this.openUploadsOfOwner(ownerUserId);
      if (uploads.length === 0) return [...aborted].sort((a, b) => a.localeCompare(b));
      for (let at = 0; at < uploads.length; at += DELETE_CONCURRENCY) {
        await Promise.all(uploads.slice(at, at + DELETE_CONCURRENCY).map((upload) => this.client.abortMultipartUpload(upload.key, upload.uploadId)));
      }
      for (const upload of uploads) aborted.add(upload.uploadId);
    }
    if ((await this.openUploadsOfOwner(ownerUserId)).length > 0) {
      throw new StorageAdapterError(`An upload of the owner is still open after ${REMOTE_ABORT_ROUNDS} aborts`, this.providerName);
    }
    return [...aborted].sort((a, b) => a.localeCompare(b));
  }

  // ---------------------------------------------------------------------------------------------
  // Objects
  // ---------------------------------------------------------------------------------------------

  private toStoredObject(
    head: ObjectHead,
    content: { buffer?: Buffer; filePath?: string; staged?: boolean }
  ): StoredObject {
    const attrs = toStoredObjectMetadata(head, Date.now());
    const limit = getMaxInMemoryBytes();
    const { filePath } = content;
    let cached: Buffer | undefined = content.buffer;
    const stagedPath = content.staged ? filePath : undefined;
    const stored: StoredObject = {
      key: attrs.key,
      filename: attrs.filename,
      mimeType: attrs.mimeType,
      size: attrs.size,
      etag: attrs.etag,
      uploadedAt: attrs.uploadedAt,
      expiresAt: attrs.expiresAt,
      metadata: attrs.metadata,
      filePath,
      release: stagedPath
        ? async () => {
            await fs.promises.rm(stagedPath, { force: true });
          }
        : undefined,
      get buffer(): Buffer {
        if (cached) return cached;
        if (attrs.size > limit) {
          throw new PayloadTooLargeForMemoryError(undefined, { size: attrs.size, limit });
        }
        if (filePath) {
          cached = fs.readFileSync(filePath);
          return cached;
        }
        throw new StorageAdapterError(
          'The stored object content is not held in memory; read it with getObject.',
          'remote-storage'
        );
      },
    };
    return stored;
  }

  async saveObject(
    key: string,
    buffer: Buffer,
    mimeType: string,
    filename: string,
    ttlMs: number = REMOTE_DEFAULT_OBJECT_TTL_MS
  ): Promise<StoredObject> {
    const now = Date.now();
    const options = buildPutOptions(
      this.providerName,
      key,
      { contentType: mimeType, filename, ttlSeconds: Math.ceil(ttlMs / MS_PER_SECOND) },
      now
    );
    const result = await this.client.putBuffer(key, buffer, options);
    return this.toStoredObject(
      { key, size: result.size, etag: result.etag, contentType: mimeType, lastModified: new Date(now), metadata: options.metadata ?? {} },
      { buffer }
    );
  }

  /** Uploads the regular file at `filePath`; an aborted signal stops the upload stream before completion. */
  async saveObjectFromFile(
    key: string,
    filePath: string,
    mimeType: string,
    filename: string,
    ttlMs: number = REMOTE_DEFAULT_OBJECT_TTL_MS,
    signal?: AbortSignal
  ): Promise<StoredObject> {
    await assertRegularFile(filePath);
    signal?.throwIfAborted();
    const { size } = await fs.promises.stat(filePath);
    const fileStream = fs.createReadStream(filePath);
    const onAbort = () => {
      if (!fileStream.destroyed) fileStream.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.saveObjectFromStream(key, fileStream, { filename, mimeType, size }, ttlMs, signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async saveObjectFromStream(
    key: string,
    stream: NodeJS.ReadableStream,
    meta: { filename: string; mimeType: string; size?: number },
    ttlMs: number = REMOTE_DEFAULT_OBJECT_TTL_MS,
    signal?: AbortSignal
  ): Promise<StoredObject> {
    signal?.throwIfAborted();
    const now = Date.now();
    const options = buildPutOptions(
      this.providerName,
      key,
      { contentType: meta.mimeType, filename: meta.filename, ttlSeconds: Math.ceil(ttlMs / MS_PER_SECOND) },
      now
    );
    const result = await this.client.putStream(key, stream, { ...options, size: meta.size, signal });
    return this.toStoredObject(
      { key, size: result.size, etag: result.etag, contentType: meta.mimeType, lastModified: new Date(now), metadata: options.metadata ?? {} },
      {}
    );
  }

  /** Removes `key` only while its stored ETag and upload timestamp still match `written`. */
  async deleteObjectIfUnchanged(
    key: string,
    written: Pick<StoredObject, 'etag' | 'uploadedAt'>
  ): Promise<boolean> {
    const head = await this.client.headObject(key).catch(() => null);
    if (!head) return false;
    if (stripEtagQuotes(head.etag) !== stripEtagQuotes(written.etag)) return false;
    const storedUploadedAt = head.metadata[META_UPLOADED_AT];
    if (storedUploadedAt !== undefined && Number(storedUploadedAt) !== written.uploadedAt) {
      return false;
    }
    return this.client.deleteObject(key);
  }

  /** Metadata of a live (not expired) object, or undefined. */
  private async liveHead(key: string): Promise<ObjectHead | undefined> {
    let head: ObjectHead | null;
    try {
      head = await this.client.headObject(key);
    } catch (err) {
      // A key the store cannot address (for example one with ".." segments) names no object.
      if (err instanceof StorageInvalidKeyError) return undefined;
      throw err;
    }
    if (!head) return undefined;
    if (isObjectExpired(head, Date.now())) {
      await this.client.deleteObject(key).catch(() => undefined);
      return undefined;
    }
    return head;
  }

  /** Live object stream and head from a single GET, or undefined when missing, unaddressable, or expired. */
  private async liveGet(
    key: string,
    range?: { start: number; end: number }
  ): Promise<GetObjectResult | undefined> {
    let got: GetObjectResult | null;
    try {
      got = await this.client.getObject(key, range);
    } catch (err) {
      // A key the store cannot address (for example one with ".." segments) names no object.
      if (err instanceof StorageInvalidKeyError) return undefined;
      throw err;
    }
    if (!got) return undefined;
    if (isObjectExpired(got, Date.now())) {
      got.stream.destroy();
      await this.client.deleteObject(key).catch(() => undefined);
      return undefined;
    }
    return got;
  }

  async getObject(key: string): Promise<StoredObject | undefined> {
    const got = await this.liveGet(key);
    if (!got) return undefined;

    if (got.size <= REMOTE_INLINE_OBJECT_MAX_BYTES) {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of got.stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      } catch (err) {
        got.stream.destroy();
        throw err;
      }
      return this.toStoredObject(got, { buffer: Buffer.concat(chunks) });
    }
    return this.toStoredObject(got, { filePath: await this.stageToScratch(key, got), staged: true });
  }

  /** Downloads a pre-fetched object stream to a private scratch file so engines can read it by path. */
  private async stageToScratch(key: string, got: GetObjectResult): Promise<string> {
    if (got.size > REMOTE_STAGED_OBJECT_MAX_BYTES) {
      got.stream.destroy();
      throw new StorageAdapterError(
        `Object of ${got.size} bytes exceeds the ${REMOTE_STAGED_OBJECT_MAX_BYTES} byte staging limit`,
        this.providerName
      );
    }
    let target: string | undefined;
    try {
      await fs.promises.mkdir(this.scratchDir, { recursive: true, mode: STAGED_DIR_MODE });
      await this.sweepStaleScratch();
      target = path.join(this.scratchDir, `${crypto.randomUUID()}${STAGED_FILE_SUFFIX}`);
      await pipeline(got.stream, fs.createWriteStream(target, { mode: STAGED_FILE_MODE }));
      const written = (await fs.promises.stat(target)).size;
      if (written !== got.size) {
        throw new StorageAdapterError(
          `Staged ${written} bytes of "${key}" but the object has ${got.size} bytes`,
          this.providerName
        );
      }
      return target;
    } catch (err) {
      got.stream.destroy();
      if (target) await fs.promises.rm(target, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** Removes staged files that outlived any plausible job. */
  private async sweepStaleScratch(): Promise<void> {
    const cutoff = Date.now() - REMOTE_STAGED_FILE_MAX_AGE_MS;
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.scratchDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith(STAGED_FILE_SUFFIX)) continue;
      const file = path.join(this.scratchDir, entry);
      try {
        const stat = await fs.promises.stat(file);
        if (stat.mtimeMs < cutoff) await fs.promises.rm(file, { force: true });
      } catch {
        // Already gone or unreadable: nothing to sweep.
      }
    }
  }

  async stat(key: string): Promise<ObjectStat | null> {
    const head = await this.liveHead(key);
    if (!head) return null;
    const attrs = toStoredObjectMetadata(head, Date.now());
    return { size: attrs.size, etag: attrs.etag, mimeType: attrs.mimeType, filename: attrs.filename };
  }

  async openReadStream(key: string, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream | null> {
    const got = await this.liveGet(key, range);
    return got ? got.stream : null;
  }

  getObjectStream(key: string, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream | null> {
    return this.openReadStream(key, range);
  }

  async deleteObject(key: string): Promise<boolean> {
    return this.client.deleteObject(key);
  }

  /** Deletes every object under a non-empty prefix, at most REMOTE_DELETE_BY_PREFIX_MAX_OBJECTS of them. */
  async deleteByPrefix(prefix: string): Promise<number> {
    if (!prefix) {
      throw new StorageAdapterError('deleteByPrefix needs a non-empty prefix', this.providerName);
    }
    let deleted = 0;
    let batch: string[] = [];
    const flush = async (): Promise<void> => {
      const results = await Promise.all(batch.map((key) => this.client.deleteObject(key)));
      deleted += results.filter(Boolean).length;
      batch = [];
    };
    for await (const object of this.client.listAll(prefix, REMOTE_DELETE_BY_PREFIX_MAX_OBJECTS)) {
      batch.push(object.key);
      if (batch.length >= DELETE_CONCURRENCY) await flush();
    }
    await flush();
    return deleted;
  }

  /** Sessions and objects live on the object store; counting them would need a full listing. */
  getActiveSessionsCount(): null {
    return null;
  }

  getObjectsCount(): null {
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // Presigned URLs
  // ---------------------------------------------------------------------------------------------

  generatePresignedUploadPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSeconds: number = PART_URL_TTL_SECONDS
  ): PresignedUrlResult {
    const session = this.requireSession(uploadId);
    if (session.k !== key) {
      throw new StorageInputError('Key does not belong to this multipart upload session.', this.providerName);
    }
    // The part URLs a session can hand out are bounded by the size it declared at initiation.
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.n) {
      throw new StorageInputError(
        `Part number ${partNumber} is outside the ${session.n} part(s) declared for this upload.`,
        this.providerName
      );
    }
    const presigned = this.client.presignUploadPartUrl(session.k, session.u, partNumber, expiresInSeconds);
    return { url: presigned.url, expiresAt: presigned.expiresAt, signature: presigned.signature };
  }

  generatePresignedUploadUrl(
    key: string,
    partNumber: number,
    uploadId: string,
    expiresInSeconds: number = DEFAULT_PRESIGN_SECONDS
  ): PresignedUrlResult {
    return this.generatePresignedUploadPartUrl(key, uploadId, partNumber, expiresInSeconds);
  }

  generatePresignedDownloadUrl(
    key: string,
    expiresInSeconds: number = DEFAULT_PRESIGN_SECONDS
  ): PresignedUrlResult {
    const presigned = this.client.presignGetUrl(key, expiresInSeconds);
    return { url: presigned.url, expiresAt: presigned.expiresAt, signature: presigned.signature };
  }
}
