import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Redis from 'ioredis';
import { mapWithConcurrency } from '../conversions/ocr-page-batch';
import { compareAndSetWithRetry } from '../redis/compare-and-set';
import { pipelineReplies } from '../redis/pipeline-replies';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import { GONE_RECORD_MS, isSweepDue, sweepAt, type RetentionRecord } from './result-retention';
import { resolveLocalStorageDir } from './storage-config';
import { LEFTOVER_AGE_MS } from './temp-file';

/**
 * Where the retention records of results live, shared by every web instance and worker of a deployment:
 * Redis when REDIS_URL or REDIS_HOST is set (the queue needs it too, so any scaled-out deployment has it), the
 * storage directory otherwise (one host, API and workers sharing EASYCONVERT_STORAGE_DIR). Both survive a
 * restart, so a result whose time has passed is deleted by the next sweep.
 *
 * A change reads the record, applies a pure function and writes the result atomically: two instances that serve
 * the same file at once both keep their ranges.
 */
export interface RetentionLedger {
  get(key: string): Promise<RetentionRecord | undefined>;
  /** The records of `keys` in the order of `keys` (undefined for a key with none), in a few round trips; a ledger without it is read key by key. */
  getMany?(keys: readonly string[]): Promise<(RetentionRecord | undefined)[]>;
  /** Stores what `change` returns for the record of `key` (undefined stores nothing). Atomic per key. */
  update(
    key: string,
    change: (current: RetentionRecord | undefined) => RetentionRecord | undefined
  ): Promise<RetentionRecord | undefined>;
  /** Removes the record of `key` and its place in the sweep. */
  forget(key: string): Promise<void>;
  /**
   * One pass of the sweep: the keys whose object must be deleted by `now`, oldest first, at most `limit`. The same
   * pass forgets records of results deleted longer ago than GONE_RECORD_MS and leftovers of interrupted writes.
   */
  collectDue(now: number, limit: number): Promise<string[]>;
  /**
   * Every record of a result not deleted yet, for early deletion when the disk runs full. All of them: the order of
   * that deletion is not the order of either store, so a limit taken first would pick the wrong results.
   */
  liveRecords(): Promise<RetentionRecord[]>;
  /** Every key the ledger holds a record of, live or gone. */
  allKeys?(): Promise<string[]>;
  /**
   * False while a network-backed ledger (Redis) is still handshaking or reconnecting, so periodic
   * background sweeps defer until ready instead of logging startup `enableOfflineQueue` failures.
   */
  isReadyForSweep?(): boolean;
  /** Runs `listener` once the underlying connection reaches `ready`; returns a cleanup callback. */
  onReady?(listener: () => void): (() => void) | undefined;
}

const RECORD_SUFFIX = '.json';
const TEMP_SUFFIX = '.tmp';
const LOCK_SUFFIX = '.lock';
const TEMP_RANDOM_BYTES = 6;
const LEDGER_DIRECTORY = '.retention';
/** Record files read at once by a scan of the file ledger. */
const SCAN_CONCURRENCY = 32;
/** A lock held longer than this belongs to a process that stopped; an update takes milliseconds. */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 10;
const LOCK_WAIT_MS = 10_000;

const randomSuffix = (): string => crypto.randomBytes(TEMP_RANDOM_BYTES).toString('hex');

function isRetentionRecord(value: unknown): value is RetentionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<RetentionRecord>;
  return typeof record.key === 'string' && typeof record.deleteAt === 'number' && Array.isArray(record.received);
}

function parseRecord(raw: string): RetentionRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRetentionRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function isGoneLongAgo(record: RetentionRecord, now: number): boolean {
  return record.goneAt !== undefined && record.goneAt + GONE_RECORD_MS <= now;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs the work for one key after the work queued before it for the same key, in this process. */
class KeyedSerializer {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(work, work);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

/**
 * One small file per result under `<storage dir>/.retention`, replaced atomically. An update holds a lock file
 * next to the record, so the web server and the workers sharing the directory never interleave on one record.
 */
interface CachedFileRecord {
  ino: number;
  mtimeMs: number;
  size: number;
  record: RetentionRecord | undefined;
}

export class FileRetentionLedger implements RetentionLedger {
  private readonly directory: string;
  private readonly serializer = new KeyedSerializer();
  private readonly recordCache = new Map<string, CachedFileRecord>();

  constructor(storageDir: string = resolveLocalStorageDir()) {
    this.directory = path.join(storageDir, LEDGER_DIRECTORY);
  }

  private pathFor(key: string): string {
    return path.join(this.directory, `${crypto.createHash('sha256').update(key).digest('hex')}${RECORD_SUFFIX}`);
  }

  private async readFile(file: string): Promise<RetentionRecord | undefined> {
    try {
      return parseRecord(await fs.promises.readFile(file, 'utf-8'));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  private async readCachedFile(name: string): Promise<RetentionRecord | undefined> {
    const file = path.join(this.directory, name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        this.recordCache.delete(name);
        return undefined;
      }
      throw error;
    }
    const cached = this.recordCache.get(name);
    if (cached && cached.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.record;
    }
    const record = await this.readFile(file);
    if (record !== undefined) {
      this.recordCache.set(name, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, record });
    } else {
      this.recordCache.delete(name);
    }
    return record;
  }

  async get(key: string): Promise<RetentionRecord | undefined> {
    return this.readCachedFile(path.basename(this.pathFor(key)));
  }

  async getMany(keys: readonly string[]): Promise<(RetentionRecord | undefined)[]> {
    return mapWithConcurrency(keys, SCAN_CONCURRENCY, (key) => this.get(key));
  }

  /** Takes the lock file `lock`, which holds a token of this holder, and returns the token. */
  private async acquireLock(lock: string): Promise<string> {
    const token = randomSuffix();
    const giveUpAt = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await fs.promises.writeFile(lock, token, { flag: 'wx' });
        return token;
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      const stat = await fs.promises.stat(lock).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await this.breakStaleLock(lock);
        continue;
      }
      if (Date.now() > giveUpAt) throw new Error(`Timed out after ${LOCK_WAIT_MS} ms waiting for a retention record lock`);
      await delay(LOCK_RETRY_MS);
    }
  }

  /**
   * Moves a lock left by a holder that stopped out of the way. The rename is atomic, so of several writers that found
   * it stale one moves it; when what it moved turns out to be a lock taken just now, it is put back unless another
   * writer took the lock meanwhile.
   */
  private async breakStaleLock(lock: string): Promise<void> {
    const moved = `${lock}.${randomSuffix()}${TEMP_SUFFIX}`;
    try {
      await fs.promises.rename(lock, moved);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    const stat = await fs.promises.stat(moved);
    if (Date.now() - stat.mtimeMs <= LOCK_STALE_MS) await fs.promises.link(moved, lock).catch(() => undefined);
    await fs.promises.rm(moved, { force: true });
  }

  /** Removes `lock` only while it still holds `token`: a lock broken as stale may belong to another writer by now. */
  private async releaseLock(lock: string, token: string): Promise<void> {
    const holder = await fs.promises.readFile(lock, 'utf-8').catch(() => undefined);
    if (holder === token) await fs.promises.rm(lock, { force: true });
  }

  private async withLock<T>(key: string, work: (file: string) => Promise<T>): Promise<T> {
    return this.serializer.run(key, async () => {
      const file = this.pathFor(key);
      await fs.promises.mkdir(this.directory, { recursive: true });
      const lock = `${file}${LOCK_SUFFIX}`;
      const token = await this.acquireLock(lock);
      try {
        return await work(file);
      } finally {
        await this.releaseLock(lock, token);
      }
    });
  }

  async update(
    key: string,
    change: (current: RetentionRecord | undefined) => RetentionRecord | undefined
  ): Promise<RetentionRecord | undefined> {
    return this.withLock(key, async (file) => {
      const next = change(await this.readFile(file));
      if (!next) return undefined;
      const temp = `${file}.${randomSuffix()}${TEMP_SUFFIX}`;
      await fs.promises.writeFile(temp, JSON.stringify(next), 'utf-8');
      await fs.promises.rename(temp, file);
      const stat = await fs.promises.stat(file).catch(() => undefined);
      if (stat) {
        this.recordCache.set(path.basename(file), { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, record: next });
      } else {
        this.recordCache.delete(path.basename(file));
      }
      return next;
    });
  }

  async forget(key: string): Promise<void> {
    await this.withLock(key, async (file) => {
      this.recordCache.delete(path.basename(file));
      await fs.promises.rm(file, { force: true });
    });
  }

  private async listNames(): Promise<string[]> {
    try {
      return await fs.promises.readdir(this.directory);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        this.recordCache.clear();
        return [];
      }
      throw error;
    }
  }

  private async scan(): Promise<{ records: RetentionRecord[]; leftovers: string[] }> {
    const names = await this.listNames();
    const recordNames = names.filter((name) => name.endsWith(RECORD_SUFFIX));
    if (this.recordCache.size > recordNames.length) {
      const active = new Set(recordNames);
      for (const cachedName of this.recordCache.keys()) {
        if (!active.has(cachedName)) this.recordCache.delete(cachedName);
      }
    }
    const records = await mapWithConcurrency(
      recordNames,
      SCAN_CONCURRENCY,
      (name) => this.readCachedFile(name)
    );
    return {
      records: records.filter((record): record is RetentionRecord => record !== undefined),
      leftovers: names.filter((name) => name.endsWith(TEMP_SUFFIX) || name.endsWith(LOCK_SUFFIX)),
    };
  }

  private async removeOldLeftovers(names: readonly string[], now: number): Promise<void> {
    await mapWithConcurrency(names, SCAN_CONCURRENCY, async (name) => {
      const file = path.join(this.directory, name);
      const stat = await fs.promises.stat(file).catch(() => undefined);
      if (stat && now - stat.mtimeMs > LEFTOVER_AGE_MS) await fs.promises.rm(file, { force: true });
    });
  }

  async collectDue(now: number, limit: number): Promise<string[]> {
    const { records, leftovers } = await this.scan();
    await mapWithConcurrency(
      records.filter((record) => isGoneLongAgo(record, now)),
      SCAN_CONCURRENCY,
      async (record) => {
        const file = this.pathFor(record.key);
        this.recordCache.delete(path.basename(file));
        await fs.promises.rm(file, { force: true });
      }
    );
    await this.removeOldLeftovers(leftovers, now);
    return records
      .filter((record) => isSweepDue(record, now))
      .sort((a, b) => sweepAt(a) - sweepAt(b))
      .slice(0, limit)
      .map((record) => record.key);
  }

  async liveRecords(): Promise<RetentionRecord[]> {
    const { records } = await this.scan();
    return records.filter((record) => record.goneAt === undefined);
  }

  async allKeys(): Promise<string[]> {
    const { records } = await this.scan();
    return records.map((record) => record.key);
  }
}

/** Namespace of the retention keys in a Redis that the queue and the key store share (co-located under `{retention}` for Cluster Lua/MGET). */
export const RETENTION_REDIS_PREFIX = 'easyconvert:{retention}:';
const REDIS_RECORD_PREFIX = `${RETENTION_REDIS_PREFIX}record:`;
const REDIS_DUE_SET = `${RETENTION_REDIS_PREFIX}due`;
const REDIS_KEYS_INDEX = `${RETENTION_REDIS_PREFIX}keys`;
/** Attempts of a compare-and-set before an update gives up; each failed one means another instance just wrote. */
const MAX_UPDATE_ATTEMPTS = 16;
const MGET_BATCH = 100;
/** Longest one Redis command may take; a command that hangs fails instead of stopping the sweep. */
const REDIS_COMMAND_TIMEOUT_MS = 5_000;

/**
 * Writes a record only when it still holds what the caller read (`ARGV[1]`, empty for none), and keeps the due set
 * in step: `ARGV[4]` is the due score, empty to leave the set.
 */
/** Drops a record and its index entries together. */
const FORGET_LUA = `
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
return 1
`;

const COMPARE_AND_SET_LUA = `
local current = redis.call('GET', KEYS[1])
if current == false then current = '' end
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
if ARGV[4] == '' then
  redis.call('ZREM', KEYS[2], ARGV[5])
else
  redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
end
redis.call('ZADD', KEYS[3], ARGV[6], ARGV[5])
return 1
`;

/** A record per key with a Redis expiry, and a sorted set of the keys still to delete, scored by when the sweep takes them. */
export class RedisRetentionLedger implements RetentionLedger {
  constructor(private readonly redis: Redis) {}

  private recordKey(key: string): string {
    return `${REDIS_RECORD_PREFIX}${key}`;
  }

  async get(key: string): Promise<RetentionRecord | undefined> {
    const raw = await this.redis.get(this.recordKey(key));
    return raw === null ? undefined : parseRecord(raw);
  }

  private async mgetBatched(keys: readonly string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    if (keys.length > MGET_BATCH && typeof (this.redis as { pipeline?: unknown }).pipeline === 'function') {
      const pipe = this.redis.pipeline();
      for (let start = 0; start < keys.length; start += MGET_BATCH) {
        pipe.mget(keys.slice(start, start + MGET_BATCH).map((key) => this.recordKey(key)));
      }
      const batches = (await pipelineReplies(pipe)) as (string | null)[][];
      const out: (string | null)[] = [];
      for (const batch of batches) {
        if (Array.isArray(batch)) {
          for (const raw of batch) out.push(raw);
        }
      }
      return out;
    }
    const out: (string | null)[] = [];
    for (let start = 0; start < keys.length; start += MGET_BATCH) {
      const raws = await this.redis.mget(keys.slice(start, start + MGET_BATCH).map((key) => this.recordKey(key)));
      for (const raw of raws) out.push(raw);
    }
    return out;
  }

  async getMany(keys: readonly string[]): Promise<(RetentionRecord | undefined)[]> {
    const raws = await this.mgetBatched(keys);
    return raws.map((raw) => (raw === null ? undefined : parseRecord(raw)));
  }

  async update(
    key: string,
    change: (current: RetentionRecord | undefined) => RetentionRecord | undefined
  ): Promise<RetentionRecord | undefined> {
    return compareAndSetWithRetry<RetentionRecord | undefined>(
      async () => {
        const raw = await this.redis.get(this.recordKey(key));
        const next = change(raw === null ? undefined : parseRecord(raw));
        if (!next) return { written: undefined };
        const keepUntil = (next.goneAt ?? sweepAt(next)) + GONE_RECORD_MS;
        const written = await this.redis.eval(
          COMPARE_AND_SET_LUA,
          3,
          this.recordKey(key),
          REDIS_DUE_SET,
          REDIS_KEYS_INDEX,
          raw ?? '',
          JSON.stringify(next),
          String(Math.max(1, keepUntil - Date.now())),
          next.goneAt === undefined ? String(sweepAt(next)) : '',
          key,
          String(keepUntil)
        );
        return written === 1 ? { written: next } : 'conflict';
      },
      { maxAttempts: MAX_UPDATE_ATTEMPTS, subject: 'The retention record' }
    );
  }

  async forget(key: string): Promise<void> {
    await this.redis.eval(FORGET_LUA, 3, this.recordKey(key), REDIS_DUE_SET, REDIS_KEYS_INDEX, key);
  }

  /** Redis expires the records of deleted results itself; prune expired index entries on sweep ticks so `{retention}:keys` stays bounded. */
  async collectDue(now: number, limit: number): Promise<string[]> {
    if (typeof (this.redis as { zremrangebyscore?: unknown }).zremrangebyscore === 'function') {
      await this.redis.zremrangebyscore(REDIS_KEYS_INDEX, '-inf', Date.now() - 1).catch(() => 0);
    }
    return this.redis.zrangebyscore(REDIS_DUE_SET, '-inf', now, 'LIMIT', 0, limit);
  }

  /** The due set holds exactly the keys of results not deleted yet. */
  async liveRecords(): Promise<RetentionRecord[]> {
    const keys = await this.redis.zrange(REDIS_DUE_SET, '0', '-1');
    const raws = await this.mgetBatched(keys);
    const records: RetentionRecord[] = [];
    for (const raw of raws) {
      const record = raw === null ? undefined : parseRecord(raw);
      if (record && record.goneAt === undefined) records.push(record);
    }
    return records;
  }

  async allKeys(): Promise<string[]> {
    const now = Date.now();
    await this.redis.zremrangebyscore(REDIS_KEYS_INDEX, '-inf', now).catch(() => 0);
    const [dueKeys, indexedKeys] = await Promise.all([
      this.redis.zrange(REDIS_DUE_SET, '0', '-1'),
      this.redis.zrange(REDIS_KEYS_INDEX, '0', '-1'),
    ]);
    const keys = new Set<string>(dueKeys);
    for (const key of indexedKeys) keys.add(key);
    return [...keys];
  }

  isReadyForSweep(): boolean {
    const status = (this.redis as { status?: string }).status;
    return status === undefined || status === 'ready';
  }

  onReady(listener: () => void): (() => void) | undefined {
    const client = this.redis as {
      status?: string;
      connect?: () => Promise<unknown>;
      once?: (event: string, cb: () => void) => unknown;
      off?: (event: string, cb: () => void) => unknown;
    };
    if (client.status === 'end' || typeof client.once !== 'function') return undefined;
    client.once('ready', listener);
    if (client.status === 'wait' && typeof client.connect === 'function') {
      client.connect().catch(() => undefined);
    }
    return () => {
      client.off?.('ready', listener);
    };
  }

  async close(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}

let activeLedger: RetentionLedger | undefined;

function createRedis(): Redis {
  const options = { maxRetriesPerRequest: 2, enableOfflineQueue: false, commandTimeout: REDIS_COMMAND_TIMEOUT_MS };
  return readyGatedRedis(createConfiguredRedisClientForRole('state', options));
}

export function getRetentionLedger(): RetentionLedger {
  activeLedger ??= hasConfiguredRedisForRole('state') ? new RedisRetentionLedger(createRedis()) : new FileRetentionLedger();
  return activeLedger;
}

/** Replaces the ledger; `undefined` makes the next use select one from the environment. For tests. */
export function setRetentionLedger(ledger: RetentionLedger | undefined): void {
  activeLedger = ledger;
}

export async function closeRetentionLedger(): Promise<void> {
  const current = activeLedger;
  activeLedger = undefined;
  if (current instanceof RedisRetentionLedger) {
    await current.close().catch(() => undefined);
  }
}
