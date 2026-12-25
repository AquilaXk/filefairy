import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { PassThrough } from 'node:stream';
import { readConfigVar } from '../config';
import { localFsStorage } from './local-fs-storage';
import { objectStorage, storageProvider } from './selected-storage';
import { commitCopiedObjectFile, globalSharedObjects } from './shared-store';
import { assertNotSpoofedFilePath } from '../security/file-guard';
import { LARGEST_PLAN_FILE_BYTES } from '../plan-limits';
import { resolveDeclaredFormat } from './declared-format';
import { StorageServiceError } from './adapters/adapter-interface';
import { toNodeReadable } from './adapters/s3';
import { multipartUploadKey } from './key-namespace';
import { registerCompletedUpload } from './retention-service';
import { MAX_CONTENT_TYPE_LENGTH, isValidContentType } from './object-attributes';
import { readFileSlice, writeTextFileAtomic } from './tus-fd-io';
import {
  completeRemoteMultipartUpload,
  flushIntermediateRemoteMultipartUpload,
  rollbackIncompleteRemoteChunk,
  type RemoteMultipartContext,
} from './tus-remote-multipart';
import {
  InMemoryTusSessionStore,
  MAX_REDIS_STAGED_TTL_SECONDS,
  MAX_REDIS_STAGED_UPLOAD_BYTES,
  MAX_TOTAL_REDIS_STAGED_BYTES,
  RedisTusSessionStore,
  TUS_REMOTE_PART_BYTES,
  getTusSessionStore,
  setTusSessionStore,
  type RedisTusSessionStoreOptions,
  type TusRemotePartRecord,
  type TusSession,
  type TusSessionStore,
} from './tus-session-store';
import { createLogger } from '../logger';

const log = createLogger('storage/tus-engine');

export {
  InMemoryTusSessionStore,
  MAX_REDIS_STAGED_TTL_SECONDS,
  MAX_REDIS_STAGED_UPLOAD_BYTES,
  MAX_TOTAL_REDIS_STAGED_BYTES,
  RedisTusSessionStore,
  TUS_REMOTE_PART_BYTES,
  getTusSessionStore,
  setTusSessionStore,
  type RedisTusSessionStoreOptions,
  type TusRemotePartRecord,
  type TusSession,
  type TusSessionStore,
};

export class TusOffsetMismatchError extends Error {
  constructor(public readonly expectedOffset: number) { super(`Upload-Offset mismatch. Expected offset is ${expectedOffset}`); this.name = 'TusOffsetMismatchError'; }
}
export class TusChecksumMismatchError extends Error {
  constructor() { super('The checksum for the uploaded chunk did not match the provided Upload-Checksum'); this.name = 'TusChecksumMismatchError'; }
}
export class TusInvalidChecksumHeaderError extends Error {
  constructor(message: string = 'Invalid Upload-Checksum header format') { super(message); this.name = 'TusInvalidChecksumHeaderError'; }
}
export class TusUnsupportedChecksumAlgorithmError extends Error {
  constructor(algo: string) { super(`Unsupported checksum algorithm "${algo}". Only "sha256" is supported.`); this.name = 'TusUnsupportedChecksumAlgorithmError'; }
}
export class TusUploadExceededLengthError extends Error {
  constructor(exceededBytes: number, uploadLength: number) { super(`Uploaded bytes (${exceededBytes}) exceed declared Upload-Length (${uploadLength})`); this.name = 'TusUploadExceededLengthError'; }
}
/**
 * The completed upload was stored but its record could not be written, so it was removed again. A store the upload needs is
 * unavailable for now: the routes answer it as a storage error (503 with `Retry-After`), and the last chunk may be sent again.
 */
export class TusUploadNotRecordedError extends StorageServiceError {
  constructor(cause: unknown) { super('The upload could not be recorded.', 'retention', { retryable: true }, cause); this.name = 'TusUploadNotRecordedError'; }
}
/** The metadata sent when creating an upload cannot be accepted (for example a content type that is not a header value). */
export class TusInvalidMetadataError extends Error {
  constructor(message: string) { super(message); this.name = 'TusInvalidMetadataError'; }
}

/** Exactly the ids createSession generates: `tus_<epoch ms>_<16 hex digits>`. */
const TUS_ID_PATTERN = /^tus_\d{1,15}_[0-9a-f]{16}$/;
/** A file of the staging directory: the id of its session, then `info` (the record) or `bin` (the staged bytes). */
const TUS_FILE_PATTERN = /^(tus_\d{1,15}_[0-9a-f]{16})\.(info|bin)$/;
/** Temporary staging files created by atomic tail, hydration, or info writes for a session id. */
const TUS_TEMP_FILE_PATTERN = /^(tus_\d{1,15}_[0-9a-f]{16})\.(info|bin)\.[0-9a-f]+\.(tail|hydrate|tmp)$/;
/** How long after a session's time is over a staged file with no record is left, for a request that is still writing it. */
const ORPHAN_GRACE_MS = 3_600_000;
/** The sweep of the staging directory runs at most this often, when an upload is created. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

/** The time (epoch ms) a session id was made at. */
function tusIdTime(id: string): number {
  return Number(id.split('_')[1]);
}

function isTusId(id: string): boolean {
  return TUS_ID_PATTERN.test(id);
}

export class TusNotFoundError extends Error {
  constructor(id: string) {
    super(`TUS upload session "${id}" not found or expired`);
    this.name = 'TusNotFoundError';
  }
}

export interface CreateTusSessionParams {
  uploadLength: number;
  metadataHeader?: string;
  ownerUserId?: string;
  ttlSeconds?: number;
}

export interface AppendChunkResult {
  newOffset: number;
  isComplete: boolean;
  session: TusSession;
}

const TUS_MAGIC_PROBE_BYTES = 64 * 1024;

/**
 * Parses TUS 1.0 Upload-Metadata header.
 * Format: "key1 base64value1,key2 base64value2"
 */
export function parseTusMetadata(header?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header || typeof header !== 'string') return result;

  const pairs = header.split(',');
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const firstSpace = trimmed.indexOf(' ');
    if (firstSpace === -1) {
      result[trimmed] = '';
    } else {
      const key = trimmed.slice(0, firstSpace).trim();
      const encodedVal = trimmed.slice(firstSpace + 1).trim();
      try {
        result[key] = Buffer.from(encodedVal, 'base64').toString('utf-8');
      } catch {
        result[key] = '';
      }
    }
  }
  return result;
}

/**
 * Serializes parsed key-value metadata into TUS 1.0 header format.
 */
export function serializeTusMetadata(meta: Record<string, string>): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(meta)) {
    const encoded = Buffer.from(value, 'utf-8').toString('base64');
    pairs.push(`${key} ${encoded}`);
  }
  return pairs.join(',');
}

/**
 * In-process promise queue mutex ensuring deterministic serialization of concurrent TUS operations per session ID.
 */
export class SessionLockManager {
  private readonly locks = new Map<string, Promise<void>>();

  get activeLockCount(): number {
    return this.locks.size;
  }

  async runExclusive<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) || Promise.resolve();
    let releaseLock!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const chained = prev.then(
      () => current,
      () => current
    );
    this.locks.set(sessionId, chained);

    try {
      await prev;
      return await fn();
    } finally {
      releaseLock();
      if (this.locks.get(sessionId) === chained) {
        this.locks.delete(sessionId);
      }
    }
  }
}

function parseChecksumHeader(header?: string | null): { algo: string; expectedDigest: string } | null {
  if (header === undefined || header === null) return null;
  if (typeof header !== 'string') {
    throw new TusInvalidChecksumHeaderError('Upload-Checksum header must be a string');
  }
  const trimmed = header.trim();
  if (trimmed === '') {
    throw new TusInvalidChecksumHeaderError('Upload-Checksum header is empty');
  }
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx === -1) {
    throw new TusInvalidChecksumHeaderError(
      'Upload-Checksum header must consist of algorithm and base64 digest separated by space'
    );
  }
  const algo = trimmed.slice(0, spaceIdx).trim().toLowerCase();
  const expectedDigest = trimmed.slice(spaceIdx + 1).trim();
  if (!expectedDigest) {
    throw new TusInvalidChecksumHeaderError('Missing checksum digest in Upload-Checksum header');
  }
  if (algo !== 'sha256') {
    throw new TusUnsupportedChecksumAlgorithmError(algo);
  }
  return { algo, expectedDigest };
}

/**
 * Truncates appended file chunk back to clientOffset via ftruncateSync.
 */
function rollbackChunk(binPath: string, clientOffset: number): void {
  try {
    if (fs.existsSync(binPath)) {
      const fd = fs.openSync(binPath, 'r+');
      try {
        fs.ftruncateSync(fd, clientOffset);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    try {
      fs.truncateSync(binPath, clientOffset);
    } catch {
      // Disk state handled fail-closed
    }
  }
}

/** Remaining lifetime of a finished upload's object, but never less than an hour. */
function objectTtlSeconds(session: TusSession): number {
  return Math.max(3600, Math.floor((session.expiresAt - Date.now()) / 1000));
}

/** The staged file of a finished upload is not as long as the upload declared, so what it holds is not the upload. */
export class TusStagedSizeMismatchError extends Error {
  constructor(readonly stagedBytes: number, uploadLength: number) {
    super(`The staged upload holds ${stagedBytes} bytes, but the upload declared ${uploadLength} bytes. Continue from the offset of the upload.`);
    this.name = 'TusStagedSizeMismatchError';
  }
}

/** Refuses a staged file whose size is not the declared length of the upload; nothing is stored from it. */
async function assertStagedSize(binPath: string, uploadLength: number): Promise<void> {
  const staged = await fs.promises.stat(binPath).then((stat) => stat.size, () => 0);
  if (staged !== uploadLength) throw new TusStagedSizeMismatchError(staged, uploadLength);
}

/** Records the completed upload under `key` (`registerCompletedUpload`); a record that cannot be written removes the object again. */
async function recordTusUpload(key: string): Promise<void> {
  try {
    await registerCompletedUpload(storageProvider, key);
  } catch (error) {
    log.error('[tus] Could not record a completed upload, which was removed:', { error: error });
    throw new TusUploadNotRecordedError(error);
  }
}

async function finalizeTusSession(session: TusSession, binPath: string): Promise<void> {
  if (storageProvider.kind === 'remote') {
    // The staged file is the only copy until the object store has it and the upload is recorded (`appendChunk` removes it
    // then); a failed store or record fails the upload, and a resend of the last chunk appends to the whole file.
    await objectStorage.putStream(session.key, fs.createReadStream(binPath), {
      contentType: session.mimeType,
      filename: session.filename,
      ttlSeconds: objectTtlSeconds(session),
      size: session.uploadLength,
    });
    return;
  }

  const paths = localFsStorage.getPathsForKey(session.key);
  try {
    const uploadedAt = Date.now();
    const etagHash = crypto
      .createHash('sha256')
      .update(`${session.id}:${session.key}:${session.uploadLength}:${uploadedAt}:${crypto.randomBytes(16).toString('hex')}`)
      .digest('hex');
    const record = {
      key: session.key,
      filename: session.filename,
      mimeType: session.mimeType,
      size: session.uploadLength,
      etag: `"${etagHash.slice(0, 32)}"`,
      uploadedAt,
      expiresAt: session.expiresAt,
    };
    if (path.resolve(paths.binPath) === path.resolve(globalSharedObjects.objectPath(session.key))) {
      await globalSharedObjects.storeCopiedFile(session.key, binPath, record);
    } else {
      await commitCopiedObjectFile(paths, binPath, record);
    }
  } catch {
    // Fallback if needed
    const readStream = fs.createReadStream(binPath);
    await localFsStorage.putStream(session.key, readStream, {
      contentType: session.mimeType,
      filename: session.filename,
      ttlSeconds: objectTtlSeconds(session),
    });
  }
}

export class TusEngine {
  private readonly tusDir: string;
  private readonly defaultTtlSeconds: number;
  private readonly usesSharedLocalDir: boolean;
  private readonly lockManager = new SessionLockManager();
  readonly maxUploadSize: number = LARGEST_PLAN_FILE_BYTES;

  constructor(options?: { tusDir?: string; defaultTtlSeconds?: number; stageLocalInRedis?: boolean }) {
    this.tusDir =
      options?.tusDir ||
      path.resolve(
        readConfigVar('EASYCONVERT_STORAGE_DIR') || path.resolve(process.cwd(), '.easyconvert/storage'),
        'tus'
      );
    this.defaultTtlSeconds = options?.defaultTtlSeconds || 86400; // 24 hours
    this.usesSharedLocalDir = !options?.tusDir && options?.stageLocalInRedis !== true;
    this.ensureDirectory();
  }

  private shouldStageLocalBytesInRedis(): boolean {
    return !(storageProvider.kind === 'local' && this.usesSharedLocalDir);
  }

  get sessionStore(): TusSessionStore {
    return getTusSessionStore();
  }

  private lastSweepAt = 0;
  private inFlightSweep: Promise<number> | null = null;
  private readonly localTailMarkers = new Map<string, string>();

  /** Starts `sweepExpired` unless one ran in the last ten minutes; its failure never fails the upload being created. */
  private sweepExpiredOften(): void {
    const now = Date.now();
    if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = now;
    this.sweepExpired(now).catch((error) => log.warn('[tus] Could not sweep the staging directory:', { error: error }));
  }

  private ensureDirectory(): void {
    try {
      if (!fs.existsSync(this.tusDir)) {
        fs.mkdirSync(this.tusDir, { recursive: true });
      }
    } catch {
      // In restricted environments, gracefully proceed
    }
  }

  /** The files of a session this engine generated; any other id could name a path outside the TUS directory. */
  private getPaths(id: string): { infoPath: string; binPath: string } {
    if (!isTusId(id)) throw new TusNotFoundError(id);
    return {
      infoPath: path.join(this.tusDir, `${id}.info`),
      binPath: path.join(this.tusDir, `${id}.bin`),
    };
  }

  /**
   * Removes the files of the sessions that expired, and the staged files that no record belongs to (a removal that stopped
   * between the two) once their id says they are older than a session lives. The sweep of the storage directory does not
   * look here. Returns how many uploads it removed.
   */
  async sweepExpired(now: number = Date.now()): Promise<number> {
    while (this.inFlightSweep) {
      await this.inFlightSweep.catch(() => 0);
    }
    let currentSweep: Promise<number>;
    currentSweep = this.performSweepExpired(now).finally(() => {
      if (this.inFlightSweep === currentSweep) {
        this.inFlightSweep = null;
      }
    });
    this.inFlightSweep = currentSweep;
    return currentSweep;
  }

  private async performSweepExpired(now: number): Promise<number> {
    let removed = 0;
    if (this.sessionStore.sweepExpiredRemote) {
      removed += await this.sessionStore.sweepExpiredRemote(now).catch(() => 0);
    }
    let names: string[];
    try {
      names = fs.readdirSync(this.tusDir);
    } catch {
      return removed;
    }
    const files = new Set(names);
    for (const name of names) {
      const tempMatch = TUS_TEMP_FILE_PATTERN.exec(name);
      if (tempMatch && isTusId(tempMatch[1])) {
        const tempPath = path.join(this.tusDir, name);
        const staleById = now - tusIdTime(tempMatch[1]) > this.defaultTtlSeconds * 1000 + ORPHAN_GRACE_MS;
        const stat = staleById ? null : await fs.promises.stat(tempPath).catch(() => null);
        if (staleById || (stat !== null && stat.mtimeMs < now - ORPHAN_GRACE_MS)) {
          await fs.promises.unlink(tempPath).catch(() => undefined);
        }
        continue;
      }
      const match = TUS_FILE_PATTERN.exec(name);
      if (!match || !isTusId(match[1])) continue;
      const [, id, extension] = match;
      if (extension === 'info') {
        const expiresAt = await fs.promises.readFile(path.join(this.tusDir, name), 'utf-8').then((raw) => (JSON.parse(raw) as TusSession).expiresAt, () => undefined);
        if (typeof expiresAt === 'number' && now > expiresAt && (await this.terminateSession(id))) removed++;
      } else if (!files.has(`${id}.info`) && now - tusIdTime(id) > this.defaultTtlSeconds * 1000 + ORPHAN_GRACE_MS) {
        if (await this.terminateSession(id)) removed++;
      }
    }
    return removed;
  }

  async createSession(params: CreateTusSessionParams): Promise<TusSession> {
    this.ensureDirectory();
    this.sweepExpiredOften();
    if (params.uploadLength > this.maxUploadSize) {
      throw new Error(`Upload length ${params.uploadLength} exceeds maximum allowed size ${this.maxUploadSize}`);
    }

    const id = `tus_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
    const rawMetadata = params.metadataHeader || '';
    const parsed = parseTusMetadata(rawMetadata);

    const filename = parsed.filename || parsed.name || `upload-${id}.bin`;
    const mimeType = parsed.filetype || parsed.contentType || 'application/octet-stream';
    if (!isValidContentType(mimeType)) {
      throw new TusInvalidMetadataError(
        `The upload's content type must be a printable ASCII content type of at most ${MAX_CONTENT_TYPE_LENGTH} characters.`
      );
    }
    const now = Date.now();
    const expiresAt = now + (params.ttlSeconds || this.defaultTtlSeconds) * 1000;

    const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
    const sanitizedFilename = base.length > 0 ? base : `upload-${id}.bin`;
    let key = multipartUploadKey(params.ownerUserId, `${id}_${sanitizedFilename}`);
    let remoteUploadId: string | undefined;
    let remoteParts: TusRemotePartRecord[] | undefined;
    let remoteFlushedBytes: number | undefined;

    if (storageProvider.kind === 'remote' && params.uploadLength > TUS_REMOTE_PART_BYTES) {
      const initiated = await storageProvider.initiateMultipartUpload(
        filename,
        mimeType,
        params.uploadLength,
        params.ownerUserId,
        TUS_REMOTE_PART_BYTES
      );
      key = initiated.key;
      remoteUploadId = initiated.uploadId;
      remoteParts = [];
      remoteFlushedBytes = 0;
    }

    const session: TusSession = {
      id,
      uploadLength: params.uploadLength,
      uploadOffset: 0,
      metadata: rawMetadata,
      parsedMetadata: parsed,
      key,
      filename,
      mimeType,
      ownerUserId: params.ownerUserId,
      createdAt: now,
      expiresAt,
      completed: false,
      ...(remoteUploadId !== undefined
        ? { remoteUploadId, remoteParts, remoteFlushedBytes }
        : {}),
    };

    const { infoPath, binPath } = this.getPaths(id);
    try {
      await writeTextFileAtomic(infoPath, JSON.stringify(session, null, 2));
      await fs.promises.writeFile(binPath, Buffer.alloc(0));

      // Save state in session store (Redis / In-memory)
      await this.sessionStore.saveSession(session, params.ttlSeconds || this.defaultTtlSeconds);
    } catch (err) {
      if (remoteUploadId) {
        await Promise.resolve(storageProvider.abortMultipartUpload(remoteUploadId)).catch(() => undefined);
      }
      await this.sessionStore.deleteSession(id).catch(() => false);
      await fs.promises.rm(infoPath, { force: true }).catch(() => undefined);
      await fs.promises.rm(binPath, { force: true }).catch(() => undefined);
      throw err;
    }

    return session;
  }

  async getSession(id: string): Promise<TusSession | null> {
    if (!isTusId(id)) return null;
    const { infoPath, binPath } = this.getPaths(id);
    let session = await this.sessionStore.getSession(id);
    const loadedFromSharedStore = Boolean(session && this.sessionStore.hydrateStagedFile);

    if (!session && fs.existsSync(infoPath)) {
      try {
        const raw = await fs.promises.readFile(infoPath, 'utf-8');
        session = JSON.parse(raw);
        if (session) await this.sessionStore.saveSession(session);
      } catch {
        return null;
      }
    }

    if (!session) return null;

    if (Date.now() > session.expiresAt) {
      await this.terminateSession(id);
      return null;
    }

    // Only advance uploadOffset from local disk when no distributed store is authoritative (prevents stale local tail inflation).
    if (!loadedFromSharedStore && fs.existsSync(binPath)) {
      const stat = await fs.promises.stat(binPath);
      const flushed = session.remoteUploadId ? (session.remoteFlushedBytes ?? 0) : 0;
      session.uploadOffset = flushed + stat.size;
    }

    return session;
  }

  private async runSessionExclusive<T>(id: string, fn: (lockSignal: AbortSignal) => Promise<T>): Promise<T> {
    return this.lockManager.runExclusive(id, async () => {
      const store = this.sessionStore;
      if (store.withSessionLock) {
        return store.withSessionLock(id, fn);
      }
      return fn(new AbortController().signal);
    });
  }

  private setLocalTailMarker(id: string, flushedBytes: number, tailBytes: number): void {
    this.localTailMarkers.set(id, `${flushedBytes}:${tailBytes}`);
  }

  private async persistSession(session: TusSession, infoPath: string): Promise<void> {
    await this.sessionStore.saveSession(session);
    await writeTextFileAtomic(infoPath, JSON.stringify(session, null, 2));
  }

  private async failShortStagedTail(session: TusSession, infoPath: string, actualTotal: number): Promise<never> {
    this.localTailMarkers.delete(session.id);
    session.uploadOffset = actualTotal;
    await this.persistSession(session, infoPath);
    throw new TusStagedSizeMismatchError(actualTotal, session.uploadLength);
  }

  private async statSharedTailBytes(id: string, binPath: string, expectedLocalTailOffset: number): Promise<number> {
    try {
      return (await fs.promises.stat(binPath)).size;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return -1;
      throw new StorageServiceError(
        `Cannot resume TUS upload "${id}" at offset ${expectedLocalTailOffset}: failed to inspect staged file on shared local storage.`,
        'tus',
        { retryable: true },
        err
      );
    }
  }

  private async ensureSharedLocalTailReady(
    params: { id: string; session: TusSession; infoPath: string; binPath: string; expectedLocalTailOffset: number; initialFlushed: number }
  ): Promise<void> {
    const { id, session, infoPath, binPath, expectedLocalTailOffset, initialFlushed } = params;
    if (expectedLocalTailOffset === 0) {
      await fs.promises.writeFile(binPath, Buffer.alloc(0));
      this.setLocalTailMarker(id, initialFlushed, 0);
      return;
    }
    const localBytes = await this.statSharedTailBytes(id, binPath, expectedLocalTailOffset);
    if (localBytes > expectedLocalTailOffset) {
      rollbackChunk(binPath, expectedLocalTailOffset);
      const trimmedBytes = await this.statSharedTailBytes(id, binPath, expectedLocalTailOffset);
      if (trimmedBytes !== expectedLocalTailOffset) {
        throw new StorageServiceError(
          `Cannot resume TUS upload "${id}" at offset ${expectedLocalTailOffset}: failed to trim staged tail (${trimmedBytes} bytes) on shared local storage.`,
          'tus',
          { retryable: true }
        );
      }
    } else if (localBytes < expectedLocalTailOffset) {
      const actualLocal = Math.max(0, localBytes);
      if (localBytes < 0) await fs.promises.writeFile(binPath, Buffer.alloc(0));
      await this.failShortStagedTail(session, infoPath, initialFlushed + actualLocal);
    }
    this.setLocalTailMarker(id, initialFlushed, expectedLocalTailOffset);
  }

  private async ensureStagedTailReady(
    params: { id: string; session: TusSession; infoPath: string; binPath: string; expectedLocalTailOffset: number; initialFlushed: number; isRemoteMultipart: boolean }
  ): Promise<void> {
    const { id, session, infoPath, binPath, expectedLocalTailOffset, initialFlushed, isRemoteMultipart } = params;
    if (!isRemoteMultipart && !this.shouldStageLocalBytesInRedis()) {
      await this.ensureSharedLocalTailReady({ id, session, infoPath, binPath, expectedLocalTailOffset, initialFlushed });
      return;
    }
    if (expectedLocalTailOffset > 0 && this.sessionStore.hydrateStagedFile) {
      const expectedMarker = `${initialFlushed}:${expectedLocalTailOffset}`;
      const localBytes = await fs.promises.stat(binPath).then((st) => st.size, () => -1);
      const localMarker = this.localTailMarkers.get(id) ?? '';
      if (localBytes !== expectedLocalTailOffset || localMarker !== expectedMarker) {
        const hydrated = await this.sessionStore.hydrateStagedFile(id, binPath, expectedLocalTailOffset);
        if (hydrated !== expectedLocalTailOffset) {
          await this.failShortStagedTail(session, infoPath, initialFlushed + Math.max(0, hydrated));
        }
        this.setLocalTailMarker(id, initialFlushed, expectedLocalTailOffset);
      }
      return;
    }
    if (expectedLocalTailOffset === 0) {
      await fs.promises.writeFile(binPath, Buffer.alloc(0));
      this.setLocalTailMarker(id, initialFlushed, 0);
    }
  }

  private async streamChunkToStaging(params: {
    session: TusSession;
    binPath: string;
    clientOffset: number;
    expectedLocalTailOffset: number;
    initialFlushed: number;
    isRemoteMultipart: boolean;
    stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>;
    checksumHeader?: string | null;
    lockSignal?: AbortSignal;
  }): Promise<number> {
    const { session, binPath, clientOffset, expectedLocalTailOffset, initialFlushed, isRemoteMultipart, stream, checksumHeader, lockSignal } = params;
    const existingProbe = session.headerProbeBase64 ? Buffer.from(session.headerProbeBase64, 'base64') : Buffer.alloc(0);
    const probeChunks: Buffer[] = existingProbe.length > 0 ? [existingProbe] : [];
    let probeLength = existingProbe.length;
    if (isRemoteMultipart && initialFlushed === 0 && probeLength < expectedLocalTailOffset && probeLength < TUS_MAGIC_PROBE_BYTES) {
      const needed = Math.min(TUS_MAGIC_PROBE_BYTES - probeLength, expectedLocalTailOffset - probeLength);
      const prefixSlice = await readFileSlice(binPath, probeLength, needed);
      if (prefixSlice.length > 0) {
        probeChunks.push(prefixSlice);
        probeLength += prefixSlice.length;
      }
    }

    const parsedChecksum = parseChecksumHeader(checksumHeader);
    const checksumHasher = parsedChecksum ? crypto.createHash(parsedChecksum.algo) : null;
    const passThrough = new PassThrough();
    let chunkBytes = 0;
    let limitExceeded = false;

    passThrough.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const offsetBeforeChunk = clientOffset + chunkBytes;
      chunkBytes += buf.length;
      if (clientOffset + chunkBytes > session.uploadLength) {
        limitExceeded = true;
        passThrough.destroy(new TusUploadExceededLengthError(clientOffset + chunkBytes, session.uploadLength));
        return;
      }
      if (isRemoteMultipart && offsetBeforeChunk < TUS_MAGIC_PROBE_BYTES && probeLength < TUS_MAGIC_PROBE_BYTES) {
        const needed = Math.min(TUS_MAGIC_PROBE_BYTES - probeLength, buf.length);
        if (needed > 0) {
          probeChunks.push(Buffer.from(buf.subarray(0, needed)));
          probeLength += needed;
        }
      }
      checksumHasher?.update(buf);
    });

    try {
      await pipeline(
        toNodeReadable(stream),
        passThrough,
        fs.createWriteStream(binPath, { flags: 'a' }),
        lockSignal ? { signal: lockSignal } : undefined
      );
    } catch (err) {
      rollbackChunk(binPath, expectedLocalTailOffset);
      if (limitExceeded) throw new TusUploadExceededLengthError(clientOffset + chunkBytes, session.uploadLength);
      if (lockSignal?.aborted) throw lockSignal.reason;
      throw err;
    }

    if (checksumHasher && parsedChecksum && checksumHasher.digest('base64') !== parsedChecksum.expectedDigest) {
      rollbackChunk(binPath, expectedLocalTailOffset);
      throw new TusChecksumMismatchError();
    }
    if (isRemoteMultipart && probeChunks.length > 0) {
      session.headerProbeBase64 = Buffer.concat(probeChunks, probeLength).toString('base64');
    }
    return chunkBytes;
  }

  private async rewindSessionToClientOffset(
    session: TusSession,
    infoPath: string,
    binPath: string,
    rollbackBytes: number,
    clientOffset: number
  ): Promise<void> {
    session.completed = false;
    rollbackChunk(binPath, rollbackBytes);
    session.uploadOffset = clientOffset;
    await this.persistSession(session, infoPath);
  }

  private remoteMultipartContext(): RemoteMultipartContext {
    return {
      sessionStore: this.sessionStore,
      partBytes: TUS_REMOTE_PART_BYTES,
      maxRedisStagedBytes: MAX_REDIS_STAGED_UPLOAD_BYTES,
      magicProbeBytes: TUS_MAGIC_PROBE_BYTES,
      setLocalTailMarker: (id, flushedBytes, tailBytes) => this.setLocalTailMarker(id, flushedBytes, tailBytes),
      deleteLocalTailMarker: (id) => {
        this.localTailMarkers.delete(id);
      },
      rollbackChunk,
      assertStagedSize,
      recordUpload: recordTusUpload,
      persistSession: (session, infoPath) => this.persistSession(session, infoPath),
      createSizeMismatchError: (actual, expected) => new TusStagedSizeMismatchError(actual, expected),
      isSizeMismatchError: (err): err is { stagedBytes: number } => err instanceof TusStagedSizeMismatchError,
    };
  }

  private async completeLocalStagedTus(
    id: string,
    session: TusSession,
    infoPath: string,
    binPath: string,
    clientOffset: number
  ): Promise<void> {
    session.completed = true;
    try {
      await assertStagedSize(binPath, session.uploadLength);
    } catch (err) {
      const revertedOffset = Math.max(0, err instanceof TusStagedSizeMismatchError ? Math.min(err.stagedBytes, clientOffset) : clientOffset);
      session.completed = false;
      session.uploadOffset = revertedOffset;
      rollbackChunk(binPath, revertedOffset);
      this.setLocalTailMarker(id, 0, revertedOffset);
      await this.persistSession(session, infoPath);
      throw err;
    }

    try {
      const declaredFormat = resolveDeclaredFormat(session.filename, session.mimeType);
      assertNotSpoofedFilePath(binPath, declaredFormat, session.filename);
      await finalizeTusSession(session, binPath);
      await recordTusUpload(session.key);
      await this.persistSession(session, infoPath);
      await fs.promises.rm(binPath, { force: true });
      this.localTailMarkers.delete(id);
      await this.sessionStore.deleteStagedBytes?.(id);
    } catch (err) {
      await this.rewindSessionToClientOffset(session, infoPath, binPath, clientOffset, clientOffset);
      throw err;
    }
  }

  private async persistIncompleteChunk(
    params: {
      id: string;
      session: TusSession;
      infoPath: string;
      binPath: string;
      clientOffset: number;
      expectedLocalTailOffset: number;
      newOffset: number;
      isRemoteMultipart: boolean;
      savedHeaderProbe?: string;
    }
  ): Promise<void> {
    const { id, session, infoPath, binPath, clientOffset, expectedLocalTailOffset, newOffset, isRemoteMultipart, savedHeaderProbe } = params;
    const stageLocalInRedis = !isRemoteMultipart && this.shouldStageLocalBytesInRedis();
    if (stageLocalInRedis && newOffset > 0 && newOffset <= MAX_REDIS_STAGED_UPLOAD_BYTES && this.sessionStore.syncStagedBytes) {
      const remainingTtl = Math.max(60, Math.floor((session.expiresAt - Date.now()) / 1000));
      try {
        await this.sessionStore.syncStagedBytes(id, binPath, clientOffset, newOffset, remainingTtl);
      } catch (err) {
        session.uploadOffset = clientOffset;
        rollbackChunk(binPath, expectedLocalTailOffset);
        throw err;
      }
    }
    let sessionSaved = false;
    try {
      await this.sessionStore.saveSession(session);
      sessionSaved = true;
      await writeTextFileAtomic(infoPath, JSON.stringify(session, null, 2));
    } catch (err) {
      if (isRemoteMultipart) {
        await rollbackIncompleteRemoteChunk(this.remoteMultipartContext(), {
          id,
          session,
          binPath,
          clientOffset,
          sessionSaved,
          savedHeaderProbe,
        });
      } else {
        session.uploadOffset = clientOffset;
        if (sessionSaved) await this.sessionStore.saveSession(session).catch(() => undefined);
        rollbackChunk(binPath, expectedLocalTailOffset);
      }
      throw err;
    }
    if (!isRemoteMultipart) {
      this.setLocalTailMarker(id, 0, newOffset);
      if (stageLocalInRedis && newOffset > MAX_REDIS_STAGED_UPLOAD_BYTES) {
        await this.sessionStore.deleteStagedBytes?.(id);
      }
    }
  }

  async appendChunk(
    id: string,
    clientOffset: number,
    stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
    checksumHeader?: string | null
  ): Promise<AppendChunkResult> {
    return this.runSessionExclusive(id, async (lockSignal) => {
      lockSignal.throwIfAborted();
      this.ensureDirectory();
      const session = await this.getSession(id);
      if (!session) throw new TusNotFoundError(id);
      if (session.completed) throw new Error(`Upload session "${id}" is already completed`);
      if (session.uploadOffset !== clientOffset) throw new TusOffsetMismatchError(session.uploadOffset);

      const { infoPath, binPath } = this.getPaths(id);
      const isRemoteMultipart = Boolean(session.remoteUploadId);
      const initialFlushed = isRemoteMultipart ? (session.remoteFlushedBytes ?? 0) : 0;
      const expectedLocalTailOffset = clientOffset - initialFlushed;
      const savedHeaderProbe = session.headerProbeBase64;

      await this.ensureStagedTailReady({ id, session, infoPath, binPath, expectedLocalTailOffset, initialFlushed, isRemoteMultipart });
      lockSignal.throwIfAborted();
      const chunkBytes = await this.streamChunkToStaging({ session, binPath, clientOffset, expectedLocalTailOffset, initialFlushed, isRemoteMultipart, stream, checksumHeader, lockSignal });
      lockSignal.throwIfAborted();

      const newOffset = clientOffset + chunkBytes;
      const newTailBytes = expectedLocalTailOffset + chunkBytes;
      const isComplete = newOffset === session.uploadLength;

      if (isRemoteMultipart && session.remoteUploadId) {
        const remoteCtx = this.remoteMultipartContext();
        if (isComplete) {
          await completeRemoteMultipartUpload(remoteCtx, { id, session, infoPath, binPath, clientOffset, expectedLocalTailOffset, initialFlushed, newTailBytes, savedHeaderProbe });
        } else {
          await flushIntermediateRemoteMultipartUpload(remoteCtx, { id, session, infoPath, binPath, clientOffset, expectedLocalTailOffset, initialFlushed, newTailBytes, savedHeaderProbe });
          session.uploadOffset = newOffset;
        }
      } else if (isComplete) {
        session.uploadOffset = newOffset;
        await this.completeLocalStagedTus(id, session, infoPath, binPath, clientOffset);
      } else {
        session.uploadOffset = newOffset;
      }
      lockSignal.throwIfAborted();
      const alreadyPersistedExactFlush = isRemoteMultipart && session.remoteFlushedBytes === newOffset;
      if (!isComplete && !alreadyPersistedExactFlush) {
        await this.persistIncompleteChunk({ id, session, infoPath, binPath, clientOffset, expectedLocalTailOffset, newOffset, isRemoteMultipart, savedHeaderProbe });
      }
      return { newOffset, isComplete, session };
    });
  }

  async terminateSession(id: string): Promise<boolean> {
    if (!isTusId(id)) return false;
    return this.runSessionExclusive(id, async () => {
      const { infoPath, binPath } = this.getPaths(id);
      let existing = await (this.sessionStore.peekSession?.(id) ?? this.sessionStore.getSession(id)).catch(() => null);
      if (!existing && fs.existsSync(infoPath)) {
        existing = await fs.promises
          .readFile(infoPath, 'utf-8')
          .then((raw) => JSON.parse(raw) as TusSession, () => null);
      }
      if (existing?.remoteUploadId && !existing.completed) {
        await Promise.resolve(storageProvider.abortMultipartUpload(existing.remoteUploadId)).catch(() => undefined);
      }
      const storeDeleted = await this.sessionStore.deleteSession(id);
      await this.sessionStore.deleteStagedBytes?.(id);
      this.localTailMarkers.delete(id);
      let fileDeleted = false;
      for (const filePath of [infoPath, binPath]) {
        try {
          if (fs.existsSync(filePath)) {
            await fs.promises.unlink(filePath);
            fileDeleted = true;
          }
        } catch {
          // In-flight deletion race
        }
      }
      try {
        for (const entry of await fs.promises.readdir(this.tusDir)) {
          const tempMatch = TUS_TEMP_FILE_PATTERN.exec(entry);
          if (!tempMatch || tempMatch[1] !== id) continue;
          try {
            await fs.promises.unlink(path.join(this.tusDir, entry));
            fileDeleted = true;
          } catch {
            // In-flight deletion race
          }
        }
      } catch {
        // Best-effort temp file cleanup
      }
      return storeDeleted || fileDeleted;
    });
  }

  /**
   * The ids of the uploads `ownerUserId` has open: the sessions of the session store, and the staged records of this host's
   * directory (a record the store lost is still a staged file of the owner).
   */
  async sessionsOfOwner(ownerUserId: string): Promise<string[]> {
    const ids = new Set(await this.sessionStore.idsOfOwner?.(ownerUserId));
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(this.tusDir);
    } catch {
      // No staging directory, no staged uploads.
    }
    const candidates: Array<{ name: string; id: string }> = [];
    for (const name of names) {
      const match = TUS_FILE_PATTERN.exec(name);
      if (match && match[2] === 'info' && isTusId(match[1])) {
        candidates.push({ name, id: match[1] });
      }
    }
    const concurrency = 16;
    for (let i = 0; i < candidates.length; i += concurrency) {
      const slice = candidates.slice(i, i + concurrency);
      const owners = await Promise.all(
        slice.map(({ name }) =>
          fs.promises
            .readFile(path.join(this.tusDir, name), 'utf-8')
            .then((raw) => (JSON.parse(raw) as TusSession).ownerUserId)
            .catch(() => undefined)
        )
      );
      owners.forEach((owner, idx) => {
        if (owner === ownerUserId) ids.add(slice[idx].id);
      });
    }
    return [...ids].sort((a, b) => a.localeCompare(b));
  }

  /** Ends every upload `ownerUserId` has open, with its staged file. Answers the ids it ended. */
  async terminateSessionsOfOwner(ownerUserId: string): Promise<string[]> {
    const ids = await this.sessionsOfOwner(ownerUserId);
    for (const id of ids) await this.terminateSession(id);
    return ids;
  }

  get activeLockCount(): number {
    return this.lockManager.activeLockCount;
  }
}

export const tusEngine = new TusEngine();
