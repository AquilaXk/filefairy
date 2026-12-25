import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { readConfigVar } from '../config';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { isClusterRedis, scanClusterSafe } from '../redis/cluster-ops';
import { pipelineReplies } from '../redis/pipeline-replies';
import { readyGatedRedis } from '../redis/when-ready';
import { storageProvider } from './selected-storage';
import { StorageServiceError } from './adapters/adapter-interface';
import { clearKeysMatching } from '../redis/clear-keys';
import { writeAllToHandle } from './tus-fd-io';
import {
  MAX_REDIS_STAGED_TTL_SECONDS,
  MAX_TOTAL_REDIS_STAGED_BYTES,
  TUS_RELEASE_LOCK_LUA,
  TUS_RENEW_LOCK_LUA,
  batchDeleteTusSessionsFromRedis,
  clampRedisStagedTtl,
  deleteTusSessionFromRedis,
  releaseRedisStagedBudget,
  reserveRedisStagedBudget,
  writeTusSessionToRedis,
  type RedisTusSessionStoreOptions,
} from './tus-redis-staging';

export { MAX_REDIS_STAGED_TTL_SECONDS, MAX_TOTAL_REDIS_STAGED_BYTES, type RedisTusSessionStoreOptions };

export interface TusRemotePartRecord {
  partNumber: number;
  etag: string;
  size: number;
}

export interface TusSession {
  id: string;
  uploadLength: number;
  uploadOffset: number;
  metadata: string;
  parsedMetadata: Record<string, string>;
  key: string;
  filename: string;
  mimeType: string;
  ownerUserId?: string;
  createdAt: number;
  expiresAt: number;
  completed: boolean;
  /** S3/OCI-native multipart upload session token for streaming `> 8 MiB` remote uploads. */
  remoteUploadId?: string;
  remoteParts?: TusRemotePartRecord[];
  remoteFlushedBytes?: number;
  /** First `<= 64 KiB` of the upload captured from byte 0 so magic-byte spoof verification succeeds after flushing early parts. */
  headerProbeBase64?: string;
}

/**
 * TUS Session state store interface for Redis and In-Memory storage.
 */
export interface TusSessionStore {
  saveSession(session: TusSession, ttlSeconds?: number): Promise<void>;
  getSession(id: string): Promise<TusSession | null>;
  /** Reads the raw session record without deleting expired records first, so `terminateSession` can abort remote S3 uploads. */
  peekSession?(id: string): Promise<TusSession | null>;
  deleteSession(id: string): Promise<boolean>;
  /** Serializes concurrent operations on `id` across distributed API replicas when backed by Redis. */
  withSessionLock?<T>(id: string, fn: (lockSignal: AbortSignal) => Promise<T>): Promise<T>;
  /** Persists staged chunk bytes (`[0, newOffset)`) for cross-replica TUS resumption before finalization. */
  syncStagedBytes?(id: string, binPath: string, previousOffset: number, newOffset: number, ttlSeconds: number): Promise<void>;
  /** Replaces staged tail bytes (`< TUS_REMOTE_PART_BYTES`) after flushing completed S3 multipart parts. */
  replaceStagedTailBytes?(id: string, tail: Buffer, ttlSeconds: number): Promise<void>;
  /** Hydrates local `binPath` up to `expectedOffset` when a subsequent `PATCH` lands on another replica. */
  hydrateStagedFile?(id: string, binPath: string, expectedOffset: number): Promise<number>;
  /** Deletes intermediate cross-replica staged bytes once finalized or terminated. */
  deleteStagedBytes?(id: string): Promise<void>;
  /** Aborts and removes expired incomplete remote multipart upload records tracked in shared storage. */
  sweepExpiredRemote?(now: number): Promise<number>;
  /** The ids of the sessions `ownerUserId` has open, for the erasure of an account. */
  idsOfOwner?(ownerUserId: string): Promise<string[]>;
  reset?(): Promise<void>;
}

export class InMemoryTusSessionStore implements TusSessionStore {
  private readonly sessions = new Map<string, TusSession>();

  async saveSession(session: TusSession): Promise<void> {
    this.sessions.set(session.id, { ...session });
  }

  async getSession(id: string): Promise<TusSession | null> {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (Date.now() > s.expiresAt) {
      this.sessions.delete(id);
      return null;
    }
    return { ...s };
  }

  async peekSession(id: string): Promise<TusSession | null> {
    const s = this.sessions.get(id);
    return s ? { ...s } : null;
  }

  async deleteSession(id: string): Promise<boolean> {
    return this.sessions.delete(id);
  }

  async idsOfOwner(ownerUserId: string): Promise<string[]> {
    return [...this.sessions.values()].filter((session) => session.ownerUserId === ownerUserId).map((session) => session.id);
  }

  async reset(): Promise<void> {
    this.sessions.clear();
  }
}

const TUS_LOCK_TTL_MS = 30_000;
const TUS_LOCK_RENEW_MS = 10_000;
const TUS_LOCK_WAIT_MS = 15_000;
const TUS_STAGE_SLICE_BYTES = 1024 * 1024;
/** S3/OCI multipart flush quantum (`8 MiB >= 5 MiB` S3 minimum; `10 GiB / 8 MiB = 1,280 <= 10,000` parts). */
export const TUS_REMOTE_PART_BYTES = 8 * 1024 * 1024;
/** Cross-replica Redis byte staging cap aligned with `TUS_REMOTE_PART_BYTES`. */
export const MAX_REDIS_STAGED_UPLOAD_BYTES = TUS_REMOTE_PART_BYTES;

export class RedisTusSessionStore implements TusSessionStore {
  private readonly redis: Redis;
  private readonly prefix: string = 'tus:session:';
  private readonly skipLegacyOwnerScan: boolean;
  private readonly maxTotalStagedBytes: number;
  private readonly maxStagedTtlSeconds: number;

  constructor(redisClient?: Redis, options?: RedisTusSessionStoreOptions) {
    if (redisClient) {
      this.redis = redisClient;
    } else {
      this.redis = readyGatedRedis(createConfiguredRedisClientForRole('queue', { maxRetriesPerRequest: 2, enableOfflineQueue: false }));
    }
    this.skipLegacyOwnerScan =
      options?.skipLegacyOwnerScan ?? readConfigVar('TUS_SKIP_LEGACY_OWNER_SCAN');
    this.maxTotalStagedBytes = options?.maxTotalStagedBytes ?? MAX_TOTAL_REDIS_STAGED_BYTES;
    this.maxStagedTtlSeconds = options?.maxStagedTtlSeconds ?? MAX_REDIS_STAGED_TTL_SECONDS;
  }

  private ownerIndexKey(ownerUserId: string): string { return `tus:owner:${ownerUserId}`; }
  private lockKey(id: string): string { return `tus:lock:${id}`; }
  private stageChunksKey(id: string): string { return `tus:stage:{${id}}:chunks`; }
  private stageLengthKey(id: string): string { return `tus:stage:{${id}}:len`; }
  private remoteRecordKey(id: string): string { return `tus:remote:${id}`; }

  private readonly remoteExpiryKey = 'tus:remote_expiry';

  async withSessionLock<T>(id: string, fn: (lockSignal: AbortSignal) => Promise<T>): Promise<T> {
    if (
      typeof (this.redis as { set?: unknown }).set !== 'function' ||
      typeof (this.redis as { eval?: unknown }).eval !== 'function'
    ) {
      return fn(new AbortController().signal);
    }
    const key = this.lockKey(id);
    const token = crypto.randomBytes(16).toString('hex');
    const deadline = Date.now() + TUS_LOCK_WAIT_MS;
    let attempt = 0;
    for (;;) {
      const acquired = await this.redis.set(key, token, 'PX', TUS_LOCK_TTL_MS, 'NX');
      if (acquired === 'OK') break;
      if (Date.now() >= deadline) {
        throw new StorageServiceError(
          `Timed out acquiring distributed TUS session lock for "${id}"`,
          'tus',
          { retryable: true }
        );
      }
      const waitMs = Math.min(100, 15 * 2 ** Math.min(attempt, 3)) + (attempt % 7);
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const lockAbort = new AbortController();
    const abortLockLost = (cause?: unknown) => {
      if (lockAbort.signal.aborted) return;
      lockAbort.abort(
        new StorageServiceError(
          `Lost distributed TUS session lock for "${id}" during upload`,
          'tus',
          { retryable: true },
          cause
        )
      );
      clearInterval(renewTimer);
    };

    const renewTimer = setInterval(() => {
      void this.redis
        .eval(TUS_RENEW_LOCK_LUA, 1, key, token, String(TUS_LOCK_TTL_MS))
        .then(
          (renewed) => {
            if (Number(renewed) !== 1) abortLockLost();
          },
          (err: unknown) => abortLockLost(err)
        );
    }, TUS_LOCK_RENEW_MS);
    if (typeof renewTimer.unref === 'function') renewTimer.unref();

    try {
      return await fn(lockAbort.signal);
    } finally {
      clearInterval(renewTimer);
      await this.redis.eval(TUS_RELEASE_LOCK_LUA, 1, key, token).catch(() => undefined);
    }
  }

  async syncStagedBytes(
    id: string,
    binPath: string,
    previousOffset: number,
    newOffset: number,
    ttlSeconds: number
  ): Promise<void> {
    if (newOffset <= 0 || typeof (this.redis as { rpush?: unknown }).rpush !== 'function') return;
    if (newOffset > MAX_REDIS_STAGED_UPLOAD_BYTES) {
      await this.deleteStagedBytes(id);
      return;
    }
    const chunksKey = this.stageChunksKey(id);
    const lenKey = this.stageLengthKey(id);
    const effectiveTtl = clampRedisStagedTtl(ttlSeconds, this.maxStagedTtlSeconds);
    const withinBudget = await reserveRedisStagedBudget(
      this.redis,
      id,
      newOffset,
      effectiveTtl,
      this.maxTotalStagedBytes
    );
    if (!withinBudget) {
      await this.deleteStagedBytes(id);
      return;
    }
    try {
      const currentLen = Number((await this.redis.get(lenKey)) || '0');
      const needsReset = previousOffset === 0 || currentLen !== previousOffset;
      const encodedSlices: string[] = [];
      let cursor = needsReset ? 0 : previousOffset;
      const handle = await fs.promises.open(binPath, 'r');
      try {
        while (cursor < newOffset) {
          const sliceLen = Math.min(TUS_STAGE_SLICE_BYTES, newOffset - cursor);
          const buf = Buffer.allocUnsafe(sliceLen);
          const { bytesRead } = await handle.read(buf, 0, sliceLen, cursor);
          if (bytesRead <= 0) break;
          const payload = bytesRead === sliceLen ? buf : buf.subarray(0, bytesRead);
          encodedSlices.push(payload.toString('base64'));
          cursor += bytesRead;
        }
      } finally {
        await handle.close();
      }
      if (!isClusterRedis(this.redis) && typeof (this.redis as { pipeline?: unknown }).pipeline === 'function') {
        const pipeline = this.redis.pipeline();
        if (needsReset) pipeline.del(chunksKey, lenKey);
        if (encodedSlices.length > 0) pipeline.rpush(chunksKey, ...encodedSlices);
        pipeline.set(lenKey, String(cursor), 'EX', effectiveTtl);
        if (cursor > 0) pipeline.expire(chunksKey, effectiveTtl);
        await pipelineReplies(pipeline);
        return;
      }
      if (needsReset) await this.redis.del(chunksKey, lenKey);
      for (const slice of encodedSlices) await this.redis.rpush(chunksKey, slice);
      await this.redis.set(lenKey, String(cursor), 'EX', effectiveTtl);
      if (cursor > 0 && typeof (this.redis as { expire?: unknown }).expire === 'function') {
        await this.redis.expire(chunksKey, effectiveTtl);
      }
    } catch (err) {
      await this.deleteStagedBytes(id);
      throw err;
    }
  }

  async replaceStagedTailBytes(id: string, tail: Buffer, ttlSeconds: number): Promise<void> {
    if (typeof (this.redis as { del?: unknown }).del !== 'function') return;
    const chunksKey = this.stageChunksKey(id);
    const lenKey = this.stageLengthKey(id);
    if (tail.length === 0 || tail.length > MAX_REDIS_STAGED_UPLOAD_BYTES || typeof (this.redis as { rpush?: unknown }).rpush !== 'function') {
      await this.deleteStagedBytes(id);
      return;
    }
    const effectiveTtl = clampRedisStagedTtl(ttlSeconds, this.maxStagedTtlSeconds);
    const withinBudget = await reserveRedisStagedBudget(
      this.redis,
      id,
      tail.length,
      effectiveTtl,
      this.maxTotalStagedBytes
    );
    if (!withinBudget) {
      await this.deleteStagedBytes(id);
      return;
    }
    try {
      const encodedSlices: string[] = [];
      for (let cursor = 0; cursor < tail.length; cursor += TUS_STAGE_SLICE_BYTES) {
        encodedSlices.push(tail.subarray(cursor, Math.min(tail.length, cursor + TUS_STAGE_SLICE_BYTES)).toString('base64'));
      }
      if (!isClusterRedis(this.redis) && typeof (this.redis as { pipeline?: unknown }).pipeline === 'function') {
        const pipeline = this.redis.pipeline();
        pipeline.del(chunksKey, lenKey);
        pipeline.rpush(chunksKey, ...encodedSlices);
        pipeline.set(lenKey, String(tail.length), 'EX', effectiveTtl);
        pipeline.expire(chunksKey, effectiveTtl);
        await pipelineReplies(pipeline);
        return;
      }
      await this.redis.del(chunksKey, lenKey);
      for (const slice of encodedSlices) await this.redis.rpush(chunksKey, slice);
      await this.redis.set(lenKey, String(tail.length), 'EX', effectiveTtl);
      if (typeof (this.redis as { expire?: unknown }).expire === 'function') {
        await this.redis.expire(chunksKey, effectiveTtl);
      }
    } catch (err) {
      await this.deleteStagedBytes(id);
      throw err;
    }
  }

  async hydrateStagedFile(id: string, binPath: string, expectedOffset: number): Promise<number> {
    if (expectedOffset <= 0) {
      await fs.promises.mkdir(path.dirname(binPath), { recursive: true });
      await fs.promises.writeFile(binPath, Buffer.alloc(0));
      return 0;
    }
    if (expectedOffset > MAX_REDIS_STAGED_UPLOAD_BYTES) {
      const localSize = await fs.promises.stat(binPath).then((st) => st.size, () => -1);
      if (localSize === expectedOffset) return localSize;
      throw new StorageServiceError(
        `Cannot resume TUS upload "${id}" at offset ${expectedOffset}: staged bytes exceed ${MAX_REDIS_STAGED_UPLOAD_BYTES} bytes and are missing on local disk; shared storage is required for multi-replica uploads.`,
        'tus',
        { retryable: true }
      );
    }
    if (typeof (this.redis as { lrange?: unknown }).lrange !== 'function') {
      return fs.promises.stat(binPath).then((st) => st.size, () => 0);
    }
    const stagedLen = Number((await this.redis.get(this.stageLengthKey(id))) || '0');
    if (stagedLen < expectedOffset) {
      const localSize = await fs.promises.stat(binPath).then((st) => st.size, () => -1);
      if (localSize === expectedOffset) return localSize;
      return localSize > 0 ? localSize : 0;
    }
    await fs.promises.mkdir(path.dirname(binPath), { recursive: true });
    const tempPath = `${binPath}.${crypto.randomBytes(6).toString('hex')}.hydrate`;
    let handle: fs.promises.FileHandle | null = await fs.promises.open(tempPath, 'w');
    let renamed = false;
    let written = 0;
    try {
      const chunksKey = this.stageChunksKey(id);
      const batchSize = 8;
      for (let idx = 0; written < expectedOffset; idx += batchSize) {
        const items = await this.redis.lrange(chunksKey, idx, idx + batchSize - 1);
        if (items.length === 0) break;
        for (const encoded of items) {
          if (written >= expectedOffset) break;
          const decoded = Buffer.from(encoded, 'base64');
          const needed = Math.min(decoded.length, expectedOffset - written);
          await writeAllToHandle(handle, decoded.subarray(0, needed), written);
          written += needed;
        }
      }
      const toClose = handle;
      handle = null;
      await toClose.close();
      if (written !== expectedOffset) {
        return fs.promises.stat(binPath).then((st) => st.size, () => 0);
      }
      await fs.promises.rename(tempPath, binPath);
      renamed = true;
      return written;
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      if (!renamed) await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  async deleteStagedBytes(id: string): Promise<void> {
    if (typeof (this.redis as { del?: unknown }).del === 'function') {
      await this.redis.del(this.stageChunksKey(id), this.stageLengthKey(id)).catch(() => undefined);
    }
    await releaseRedisStagedBudget(this.redis, id);
  }

  private async readManyValues(keys: readonly string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    if (!isClusterRedis(this.redis) && typeof (this.redis as { pipeline?: unknown }).pipeline === 'function') {
      const pipeline = this.redis.pipeline();
      for (const k of keys) pipeline.get(k);
      return (await pipelineReplies(pipeline)) as (string | null)[];
    }
    return Promise.all(keys.map((k) => this.redis.get(k)));
  }

  async saveSession(session: TusSession, ttlSeconds: number = 86400): Promise<void> {
    const ttl = Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000));
    const effectiveTtl = ttl || ttlSeconds;
    await writeTusSessionToRedis({
      redis: this.redis,
      sessionKey: `${this.prefix}${session.id}`,
      serialized: JSON.stringify(session),
      effectiveTtl,
      sessionId: session.id,
      remoteRecordKey: session.remoteUploadId ? this.remoteRecordKey(session.id) : undefined,
      remoteExpiryKey: this.remoteExpiryKey,
      remotePayload: session.remoteUploadId
        ? JSON.stringify({ remoteUploadId: session.remoteUploadId, key: session.key, expiresAt: session.expiresAt })
        : undefined,
      remoteCompleted: Boolean(session.completed),
      expiresAt: session.expiresAt,
      ownerIndexKey: session.ownerUserId ? this.ownerIndexKey(session.ownerUserId) : undefined,
    });
  }

  async peekSession(id: string): Promise<TusSession | null> {
    const raw = await this.redis.get(`${this.prefix}${id}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as TusSession;
    } catch {
      return null;
    }
  }

  async getSession(id: string): Promise<TusSession | null> {
    const s = await this.peekSession(id);
    if (!s) return null;
    if (Date.now() > s.expiresAt) {
      if (s.remoteUploadId && !s.completed) {
        await Promise.resolve(storageProvider.abortMultipartUpload(s.remoteUploadId)).catch(() => undefined);
      }
      await this.deleteSession(id);
      return null;
    }
    return s;
  }

  async deleteSession(id: string): Promise<boolean> {
    const key = `${this.prefix}${id}`;
    let ownerUserId: string | undefined;
    try {
      const raw = await this.redis.get(key);
      if (raw) {
        ownerUserId = (JSON.parse(raw) as Partial<TusSession>).ownerUserId;
      }
    } catch {
      // ignore malformed record
    }
    return deleteTusSessionFromRedis({
      redis: this.redis,
      sessionKey: key,
      sessionId: id,
      remoteRecordKey: this.remoteRecordKey(id),
      remoteExpiryKey: this.remoteExpiryKey,
      stageChunksKey: this.stageChunksKey(id),
      stageLengthKey: this.stageLengthKey(id),
      ownerIndexKey: ownerUserId ? this.ownerIndexKey(ownerUserId) : undefined,
    });
  }

  /**
   * Lists open sessions of `ownerUserId` from the `tus:owner:<userId>` set with pipelined GETs.
   * When `skipLegacyOwnerScan` is explicitly `false`, also runs a fallback SCAN over `tus:session:*`.
   */
  async idsOfOwner(ownerUserId: string): Promise<string[]> {
    const indexedIds: string[] = [];
    if (typeof (this.redis as { smembers?: unknown }).smembers === 'function') {
      const ownerKey = this.ownerIndexKey(ownerUserId);
      const indexed = await this.redis.smembers(ownerKey);
      if (indexed.length > 0) {
        const raws = await this.readManyValues(indexed.map((id) => `${this.prefix}${id}`));
        const ids: string[] = [];
        const stale: string[] = [];
        raws.forEach((raw, idx) => {
          if (!raw) {
            stale.push(indexed[idx]);
            return;
          }
          try {
            const session = JSON.parse(raw) as TusSession;
            if (session.ownerUserId === ownerUserId) ids.push(session.id);
            else stale.push(indexed[idx]);
          } catch {
            stale.push(indexed[idx]);
          }
        });
        if (stale.length > 0 && typeof (this.redis as { srem?: unknown }).srem === 'function') {
          await this.redis.srem(ownerKey, ...stale).catch(() => undefined);
        }
        indexedIds.push(...ids);
      }
    }

    if (this.skipLegacyOwnerScan) {
      return indexedIds;
    }

    const indexedKeySet = new Set(indexedIds.map((id) => `${this.prefix}${id}`));
    const ids: string[] = [];
    for await (const keys of scanClusterSafe(this.redis, `${this.prefix}*`, 500)) {
      const unindexedKeys = keys.filter((key) => !indexedKeySet.has(key));
      for (const raw of await this.readManyValues(unindexedKeys)) {
        if (!raw) continue;
        try {
          const session = JSON.parse(raw) as TusSession;
          if (session.ownerUserId === ownerUserId) ids.push(session.id);
        } catch {
          // A record that is not a session names no owner.
        }
      }
    }
    return [...new Set([...indexedIds, ...ids])];
  }

  async sweepExpiredRemote(now: number): Promise<number> {
    if (typeof (this.redis as { zrangebyscore?: unknown }).zrangebyscore !== 'function') {
      return 0;
    }
    const expiredIds = (await this.redis.zrangebyscore(this.remoteExpiryKey, '-inf', now, 'LIMIT', 0, 200)).slice(0, 200);
    if (expiredIds.length === 0) return 0;

    // Batch-read both remote metadata records and session JSONs in a single pipelined pass (eliminates 2x N sequential GETs).
    // Fail-safe: if the batch read fails, do NOT delete records without knowing their remoteUploadIds (prevents S3/OCI leaks).
    const keysToRead = [
      ...expiredIds.map((id) => this.remoteRecordKey(id)),
      ...expiredIds.map((id) => `${this.prefix}${id}`),
    ];
    let raws: (string | null)[];
    try {
      raws = await this.readManyValues(keysToRead);
    } catch {
      return 0;
    }
    const count = expiredIds.length;
    const remoteUploadsToAbort: string[] = [];
    const deleteBatch: Array<{
      sessionKey: string;
      sessionId: string;
      remoteRecordKey: string;
      remoteExpiryKey: string;
      stageChunksKey: string;
      stageLengthKey: string;
      ownerIndexKey?: string;
    }> = [];
    for (let idx = 0; idx < count; idx += 1) {
      const id = expiredIds[idx];
      let renewed = false;
      let remoteUploadId: string | undefined;
      const remoteRaw = raws[idx];
      if (remoteRaw) {
        try {
          const parsed = JSON.parse(remoteRaw) as { remoteUploadId?: string; expiresAt?: number };
          if (parsed.expiresAt !== undefined && parsed.expiresAt > now) {
            renewed = true;
          } else if (parsed.remoteUploadId) {
            remoteUploadId = parsed.remoteUploadId;
          }
        } catch {
          // Ignore malformed remote expiry record
        }
      }
      let ownerUserId: string | undefined;
      const sessionRaw = raws[count + idx];
      if (sessionRaw) {
        try {
          const parsedSession = JSON.parse(sessionRaw) as Partial<TusSession>;
          if (parsedSession.expiresAt !== undefined && parsedSession.expiresAt > now) {
            renewed = true;
          }
          ownerUserId = parsedSession.ownerUserId;
        } catch {
          // Ignore malformed session record
        }
      }
      if (renewed) continue;
      if (remoteUploadId) remoteUploadsToAbort.push(remoteUploadId);
      deleteBatch.push({
        sessionKey: `${this.prefix}${id}`,
        sessionId: id,
        remoteRecordKey: this.remoteRecordKey(id),
        remoteExpiryKey: this.remoteExpiryKey,
        stageChunksKey: this.stageChunksKey(id),
        stageLengthKey: this.stageLengthKey(id),
        ownerIndexKey: ownerUserId ? this.ownerIndexKey(ownerUserId) : undefined,
      });
    }

    if (deleteBatch.length === 0) return 0;

    const abortConcurrency = 8;
    for (let i = 0; i < remoteUploadsToAbort.length; i += abortConcurrency) {
      await Promise.all(
        remoteUploadsToAbort
          .slice(i, i + abortConcurrency)
          .map((uploadId) => Promise.resolve(storageProvider.abortMultipartUpload(uploadId)).catch(() => undefined))
      );
    }
    await batchDeleteTusSessionsFromRedis(this.redis, deleteBatch).catch(() => undefined);
    return deleteBatch.length;
  }

  async reset(): Promise<void> {
    await clearKeysMatching(this.redis, [`${this.prefix}*`, 'tus:owner:*', 'tus:lock:*', 'tus:stage:*', 'tus:remote:*', this.remoteExpiryKey]);
  }
}

let activeTusSessionStore: TusSessionStore | null = null;

export function getTusSessionStore(): TusSessionStore {
  if (!activeTusSessionStore) {
    activeTusSessionStore = hasConfiguredRedisForRole('queue') ? new RedisTusSessionStore() : new InMemoryTusSessionStore();
  }
  return activeTusSessionStore;
}

export function setTusSessionStore(store: TusSessionStore | null): void {
  activeTusSessionStore = store;
}
