import os from 'node:os';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { readConfigVar } from '../config';
import { ENGINE_IDS, ENGINE_NAMES, isEngineId, type EngineId } from '../conversions/engine-ids';
import { isVersionedEngineQueueName } from './resource-class';
import { isClusterRedis } from '../redis/cluster-ops';
import { QueueUnavailableError } from '../types';

/**
 * Live queue-worker presence registry and Web execution mode helper.
 *
 * Workers refresh their presence in a Redis sorted set (`<prefix>workers:live`, score = epoch ms) on every
 * heartbeat tick, publish their installed native engine inventory to `<prefix>workers:engines` so stateless
 * `webslim` replicas answer `GET /api/formats` accurately, and remove themselves when draining.
 */

export type WebExecutionMode = 'hybrid' | 'queue-only';

export interface WorkerEngineVersionEntry {
  version: string;
  default: boolean;
  latest: boolean;
}

export interface WorkerEngineEntry {
  id: EngineId;
  name: string;
  installed: boolean;
  version?: string;
  versions?: WorkerEngineVersionEntry[];
}

interface StoredWorkerEngines {
  updatedAt: number;
  engines: ReadonlyArray<{ id: EngineId; installed: boolean; version?: string; versions?: WorkerEngineVersionEntry[] }>;
}

const DEFAULT_WORKER_STALE_MS = 35_000;
/** How long a planned self-recycle marker stays active in Redis across drain and container restart. */
export const DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS = 15_000;
/** Maximum time a queue-only request waits for a self-recycling worker to register its replacement heartbeat. */
export const DEFAULT_WORKER_RECYCLE_WAIT_MS = 10_000;
const MIN_RECYCLE_MARKER_TTL_MS = 1_000;
const MAX_RECYCLE_MARKER_TTL_MS = 120_000;
const DEFAULT_RECYCLE_POLL_INTERVAL_MS = 100;
const MIN_RECYCLE_POLL_INTERVAL_MS = 10;
const MAX_ENGINE_SNAPSHOT_BYTES = 16_384;
const MAX_ENGINE_WORKERS = 64;
const MAX_ENGINE_HASH_SCAN = 256;
const PRUNE_ENGINE_HASH_THRESHOLD = 32;
const MAX_ENGINE_VERSION_LENGTH = 64;
const MAX_ENGINE_VERSIONS = 16;
const VALID_VERSION_PATTERN = /^[\x21-\x7e]{1,64}$/;
const MAX_QUEUES_SNAPSHOT_BYTES = 2_048;
const MAX_QUEUES_PER_WORKER = 16;
const MAX_QUEUE_NAME_LENGTH = 64;
const LIVE_WORKER_ENGINES_CACHE_TTL_MS = 5_000;
const LIVE_QUEUE_WORKER_POSITIVE_CACHE_TTL_MS = 2_500;
const localLiveWorkers = new Set<string>();
const localLiveWorkerQueues = new Map<string, ReadonlySet<string> | '*'>();
const localLiveWorkerEngines = new Map<string, StoredWorkerEngines>();
let localWorkerRecyclingUntil = 0;

interface StoredWorkerQueues {
  updatedAt: number;
  queues: '*' | readonly string[];
}

interface LiveWorkerEnginesCacheEntry {
  redis: unknown;
  key: string;
  staleMs: number;
  cachedAt: number;
  engines: ReadonlyMap<EngineId, WorkerEngineEntry>;
}

interface LiveQueueWorkerCacheEntry {
  redis: unknown;
  key: string;
  staleMs: number;
  cachedAt: number;
}

let liveWorkerEnginesCache: LiveWorkerEnginesCacheEntry | null = null;
let liveQueueWorkerPositiveCache: LiveQueueWorkerCacheEntry | null = null;
const liveQueueWorkerByQueueCache = new Map<string, LiveQueueWorkerCacheEntry>();

function cloneWorkerEngineMap(
  source: ReadonlyMap<EngineId, WorkerEngineEntry>
): Map<EngineId, WorkerEngineEntry> {
  const copy = new Map<EngineId, WorkerEngineEntry>();
  for (const [id, entry] of source.entries()) {
    copy.set(id, { ...entry, ...(entry.versions === undefined ? {} : { versions: entry.versions.map((version) => ({ ...version })) }) });
  }
  return copy;
}

export const CURRENT_WORKER_INSTANCE_ID = `${os.hostname()}:${process.pid}`;

export function resolveWebExecutionMode(
  env: Readonly<Record<string, string | undefined>> = process.env
): WebExecutionMode {
  return env.WEB_EXECUTION_MODE?.trim() === 'queue-only' ? 'queue-only' : 'hybrid';
}

export function isQueueOnlyWebMode(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return resolveWebExecutionMode(env) === 'queue-only';
}

function workerStaleWindowMs(): number {
  const parsed = readConfigVar('WORKER_HEARTBEAT_MAX_STALE_MS');
  return parsed >= 5_000 ? parsed : DEFAULT_WORKER_STALE_MS;
}

function liveWorkersKey(): string {
  return `${redisKeyStore.getPrefix()}workers:live`;
}

function recyclingWorkerKey(): string {
  return `${redisKeyStore.getPrefix()}workers:recycling`;
}

function liveWorkerEnginesKey(): string {
  return `${redisKeyStore.getPrefix()}workers:engines`;
}

function liveWorkerQueuesKey(): string {
  return `${redisKeyStore.getPrefix()}workers:queues`;
}

function normalizeSubscribedQueueNames(queues: readonly string[] | undefined): string[] | '*' {
  if (!queues || queues.length === 0) return '*';
  const normalized: string[] = [];
  for (const raw of queues) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_QUEUE_NAME_LENGTH) continue;
    if (!normalized.includes(trimmed)) normalized.push(trimmed);
    if (normalized.length >= MAX_QUEUES_PER_WORKER) break;
  }
  return normalized.length > 0 ? normalized : '*';
}

function parseStoredWorkerQueues(raw: string | undefined, minUpdatedAt: number): StoredWorkerQueues | null {
  if (!raw || raw.length > MAX_QUEUES_SNAPSHOT_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as { updatedAt?: unknown; queues?: unknown };
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt) || record.updatedAt < minUpdatedAt) {
    return null;
  }
  if (record.queues === '*') return { updatedAt: record.updatedAt, queues: '*' };
  if (!Array.isArray(record.queues) || record.queues.length === 0 || record.queues.length > MAX_QUEUES_PER_WORKER) {
    return null;
  }
  const queues: string[] = [];
  for (const item of record.queues) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_QUEUE_NAME_LENGTH) queues.push(trimmed);
  }
  return queues.length > 0 ? { updatedAt: record.updatedAt, queues } : null;
}

function sanitizeEngineVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ENGINE_VERSION_LENGTH) return undefined;
  return VALID_VERSION_PATTERN.test(trimmed) ? trimmed : undefined;
}

function sanitizeEngineVersions(value: unknown): WorkerEngineVersionEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const versions: WorkerEngineVersionEntry[] = [];
  for (const item of value.slice(0, MAX_ENGINE_VERSIONS)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as { version?: unknown; default?: unknown; latest?: unknown };
    const version = sanitizeEngineVersion(entry.version);
    if (version === undefined || versions.some((seen) => seen.version === version)) continue;
    versions.push({ version, default: entry.default === true, latest: entry.latest === true });
  }
  return versions.length > 0 ? versions : undefined;
}

function parseStoredWorkerEngines(raw: string, minUpdatedAt: number): StoredWorkerEngines | null {
  if (raw.length === 0 || raw.length > MAX_ENGINE_SNAPSHOT_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as { updatedAt?: unknown; engines?: unknown };
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt) || record.updatedAt < minUpdatedAt) {
    return null;
  }
  if (!Array.isArray(record.engines) || record.engines.length > ENGINE_IDS.length) return null;
  const engines: Array<{ id: EngineId; installed: boolean; version?: string; versions?: WorkerEngineVersionEntry[] }> = [];
  for (const item of record.engines) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as { id?: unknown; installed?: unknown; version?: unknown; versions?: unknown };
    if (!isEngineId(entry.id) || typeof entry.installed !== 'boolean') continue;
    const version = sanitizeEngineVersion(entry.version);
    const versions = sanitizeEngineVersions(entry.versions);
    engines.push({
      id: entry.id,
      installed: entry.installed,
      ...(version === undefined ? {} : { version }),
      ...(versions === undefined ? {} : { versions }),
    });
  }
  return engines.length > 0 ? { updatedAt: record.updatedAt, engines } : null;
}

async function pruneStaleEngineFields(
  redis: { hdel?: (...args: string[]) => Promise<unknown> },
  key: string,
  staleIds: readonly string[]
): Promise<void> {
  if (staleIds.length === 0 || typeof redis.hdel !== 'function') return;
  try {
    await redis.hdel(key, ...staleIds);
  } catch {
    // Best-effort cleanup of expired worker engine entries.
  }
}

export async function publishLiveWorkerEngines(
  engines: ReadonlyArray<{ id: EngineId; installed: boolean; version?: string; versions?: readonly WorkerEngineVersionEntry[] }>,
  workerId: string = CURRENT_WORKER_INSTANCE_ID,
  now: number = Date.now()
): Promise<void> {
  const staleMs = workerStaleWindowMs();
  const minUpdatedAt = now - staleMs;
  const sanitized = engines
    .filter((entry) => isEngineId(entry.id))
    .map((entry) => {
      const version = sanitizeEngineVersion(entry.version);
      const versions = sanitizeEngineVersions(entry.versions);
      return {
        id: entry.id,
        installed: Boolean(entry.installed),
        ...(version === undefined ? {} : { version }),
        ...(versions === undefined ? {} : { versions }),
      };
    });
  const snapshot: StoredWorkerEngines = { updatedAt: now, engines: sanitized };
  for (const [id, entry] of localLiveWorkerEngines.entries()) {
    if (entry.updatedAt < minUpdatedAt) localLiveWorkerEngines.delete(id);
  }
  localLiveWorkerEngines.set(workerId, snapshot);
  liveWorkerEnginesCache = null;

  const redis = redisKeyStore.getRedisClient();
  if (!redis || typeof (redis as { hset?: unknown }).hset !== 'function') return;
  const key = liveWorkerEnginesKey();
  const payload = JSON.stringify(snapshot);
  try {
    let count = 0;
    const pipe =
      !isClusterRedis(redis) && typeof (redis as { pipeline?: unknown }).pipeline === 'function'
        ? redis.pipeline()
        : null;
    if (
      pipe &&
      typeof pipe.hset === 'function' &&
      typeof pipe.pexpire === 'function' &&
      typeof pipe.hlen === 'function' &&
      typeof pipe.exec === 'function'
    ) {
      pipe.hset(key, workerId, payload);
      pipe.pexpire(key, staleMs * 2);
      pipe.hlen(key);
      const replies = await pipe.exec();
      const hlenReply = Array.isArray(replies) ? replies[2] : undefined;
      count = hlenReply && !hlenReply[0] ? Number(hlenReply[1]) : 0;
    } else {
      await redis.hset(key, workerId, payload);
      if (typeof (redis as { pexpire?: unknown }).pexpire === 'function') {
        await redis.pexpire(key, staleMs * 2);
      }
      if (typeof (redis as { hlen?: unknown }).hlen === 'function') {
        count = Number(await (redis as { hlen: (k: string) => Promise<number> }).hlen(key));
      }
    }
    if (count > PRUNE_ENGINE_HASH_THRESHOLD && typeof (redis as { hgetall?: unknown }).hgetall === 'function') {
      const rawMap = await redis.hgetall(key);
      const staleIds = Object.keys(rawMap ?? {})
        .slice(0, MAX_ENGINE_HASH_SCAN)
        .filter((id) => parseStoredWorkerEngines(rawMap[id], minUpdatedAt) === null);
      await pruneStaleEngineFields(redis, key, staleIds);
    }
  } catch {
    // Non-fatal during transient Redis reconnect.
  }
}

function compareWorkerEngineVersions(first: string, second: string): number {
  const parts = (version: string): number[] =>
    version
      .split(/[^0-9]+/)
      .filter((part) => part !== '')
      .slice(0, 4)
      .map(Number);
  const left = parts(first);
  const right = parts(second);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return first.localeCompare(second);
}

interface EngineVersionAccumulator {
  sawVersionsArray: boolean;
  byVersion: Map<string, { version: string; isDefault: boolean }>;
}

function collectEntryVersions(
  acc: EngineVersionAccumulator,
  entry: StoredWorkerEngines['engines'][number]
): void {
  const recordVersion = (version: string, isDefault: boolean): void => {
    const existing = acc.byVersion.get(version);
    if (existing) {
      if (isDefault) existing.isDefault = true;
      return;
    }
    if (acc.byVersion.size < MAX_ENGINE_VERSIONS) {
      acc.byVersion.set(version, { version, isDefault });
    }
  };
  if (entry.versions !== undefined && entry.versions.length > 0) {
    acc.sawVersionsArray = true;
    for (const v of entry.versions) {
      recordVersion(v.version, v.default);
    }
  } else if (entry.version !== undefined) {
    recordVersion(entry.version, true);
  }
}

function mergeLiveWorkerSnapshots(
  snapshots: ReadonlyArray<readonly [workerId: string, snapshot: StoredWorkerEngines]>
): Map<EngineId, WorkerEngineEntry> {
  const merged = new Map<EngineId, WorkerEngineEntry>();
  const accumulators = new Map<EngineId, EngineVersionAccumulator>();
  for (const id of ENGINE_IDS) {
    merged.set(id, { id, name: ENGINE_NAMES[id], installed: false });
  }
  for (const [, snapshot] of snapshots) {
    for (const entry of snapshot.engines) {
      const current = merged.get(entry.id);
      if (!current || !entry.installed) continue;
      current.installed = true;
      let acc = accumulators.get(entry.id);
      if (!acc) {
        acc = { sawVersionsArray: false, byVersion: new Map() };
        accumulators.set(entry.id, acc);
      }
      collectEntryVersions(acc, entry);
    }
  }
  for (const [id, acc] of accumulators.entries()) {
    const current = merged.get(id);
    if (!current || acc.byVersion.size === 0) continue;
    const ordered = [...acc.byVersion.values()].sort((a, b) => compareWorkerEngineVersions(b.version, a.version));
    const latestVersion = ordered[0].version;
    const defaultVersion = (ordered.find((item) => item.isDefault) ?? ordered[0]).version;
    current.version = defaultVersion;
    if (acc.sawVersionsArray || ordered.length > 1) {
      current.versions = ordered.map((item) => ({
        version: item.version,
        default: item.version === defaultVersion,
        latest: item.version === latestVersion,
      }));
    }
  }
  return merged;
}

export async function getLiveWorkerEngines(now: number = Date.now()): Promise<Map<EngineId, WorkerEngineEntry> | null> {
  const staleMs = workerStaleWindowMs();
  const minUpdatedAt = now - staleMs;
  const redis = redisKeyStore.getRedisClient();
  const key = liveWorkerEnginesKey();

  if (
    liveWorkerEnginesCache !== null &&
    liveWorkerEnginesCache.redis === redis &&
    liveWorkerEnginesCache.key === key &&
    liveWorkerEnginesCache.staleMs === staleMs &&
    now >= liveWorkerEnginesCache.cachedAt &&
    now - liveWorkerEnginesCache.cachedAt < Math.min(LIVE_WORKER_ENGINES_CACHE_TTL_MS, Math.floor(staleMs / 2))
  ) {
    return cloneWorkerEngineMap(liveWorkerEnginesCache.engines);
  }

  const snapshots: Array<[workerId: string, snapshot: StoredWorkerEngines]> = [];

  if (redis && typeof (redis as { hgetall?: unknown }).hgetall === 'function') {
    try {
      const rawMap = await redis.hgetall(key);
      const staleIds: string[] = [];
      for (const workerId of Object.keys(rawMap ?? {}).sort((a, b) => a.localeCompare(b)).slice(0, MAX_ENGINE_HASH_SCAN)) {
        const parsed = parseStoredWorkerEngines(rawMap[workerId], minUpdatedAt);
        if (parsed === null) {
          staleIds.push(workerId);
        } else if (snapshots.length < MAX_ENGINE_WORKERS) {
          snapshots.push([workerId, parsed]);
        }
      }
      await pruneStaleEngineFields(redis, key, staleIds);
    } catch {
      // Fall through to local cache if Redis read fails transiently.
    }
  }

  if (snapshots.length === 0) {
    for (const [workerId, snapshot] of [...localLiveWorkerEngines.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (snapshot.updatedAt >= minUpdatedAt) snapshots.push([workerId, snapshot]);
    }
  }

  if (snapshots.length === 0) {
    liveWorkerEnginesCache = null;
    return null;
  }

  const merged = mergeLiveWorkerSnapshots(snapshots);
  liveWorkerEnginesCache = {
    redis,
    key,
    staleMs,
    cachedAt: now,
    engines: merged,
  };
  return cloneWorkerEngineMap(merged);
}

export async function registerLiveWorkerHeartbeat(
  workerId: string = CURRENT_WORKER_INSTANCE_ID,
  now: number = Date.now(),
  queues?: readonly string[]
): Promise<void> {
  const normalizedQueues = normalizeSubscribedQueueNames(queues);
  localLiveWorkers.add(workerId);
  localLiveWorkerQueues.set(workerId, normalizedQueues === '*' ? '*' : new Set(normalizedQueues));
  localWorkerRecyclingUntil = 0;
  liveQueueWorkerPositiveCache = null;
  liveQueueWorkerByQueueCache.clear();
  const redis = redisKeyStore.getRedisClient();
  if (!redis || typeof (redis as { zadd?: unknown }).zadd !== 'function') return;
  const staleMs = workerStaleWindowMs();
  const key = liveWorkersKey();
  const queuesKey = liveWorkerQueuesKey();
  const queuesPayload = JSON.stringify({ updatedAt: now, queues: normalizedQueues } satisfies StoredWorkerQueues);
  try {
    const pipe =
      !isClusterRedis(redis) && typeof (redis as { pipeline?: unknown }).pipeline === 'function'
        ? redis.pipeline()
        : null;
    if (
      pipe &&
      typeof pipe.zadd === 'function' &&
      typeof pipe.zremrangebyscore === 'function' &&
      typeof pipe.pexpire === 'function' &&
      typeof pipe.del === 'function' &&
      typeof pipe.exec === 'function'
    ) {
      pipe.zadd(key, String(now), workerId);
      pipe.zremrangebyscore(key, '-inf', String(now - staleMs));
      pipe.pexpire(key, staleMs * 2);
      if (typeof pipe.hset === 'function') {
        pipe.hset(queuesKey, workerId, queuesPayload);
        pipe.pexpire(queuesKey, staleMs * 2);
      }
      pipe.del(recyclingWorkerKey());
      await pipe.exec();
    } else {
      await redis.zadd(key, String(now), workerId);
      if (typeof (redis as { zremrangebyscore?: unknown }).zremrangebyscore === 'function') {
        await redis.zremrangebyscore(key, '-inf', String(now - staleMs));
      }
      if (typeof (redis as { pexpire?: unknown }).pexpire === 'function') {
        await redis.pexpire(key, staleMs * 2);
      }
      if (typeof (redis as { hset?: unknown }).hset === 'function') {
        await redis.hset(queuesKey, workerId, queuesPayload);
        if (typeof (redis as { pexpire?: unknown }).pexpire === 'function') {
          await redis.pexpire(queuesKey, staleMs * 2);
        }
      }
      if (typeof (redis as { del?: unknown }).del === 'function') {
        await redis.del(recyclingWorkerKey());
      }
    }
  } catch {
    // Non-fatal during transient Redis reconnect; local worker set still tracks in-process state.
  }
}

/**
 * Publishes a short-lived recycle marker so stateless Web replicas wait briefly instead of returning
 * HTTP 503 while a single worker drains and restarts after reaching WORKER_MAX_JOBS or WORKER_MAX_RSS_MB.
 */
export async function markWorkerRecycling(
  ttlMs: number = DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS,
  workerId: string = CURRENT_WORKER_INSTANCE_ID,
  now: number = Date.now()
): Promise<void> {
  const boundedTtlMs = Math.max(
    MIN_RECYCLE_MARKER_TTL_MS,
    Math.min(Number.isFinite(ttlMs) ? Math.trunc(ttlMs) : DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS, MAX_RECYCLE_MARKER_TTL_MS)
  );
  localWorkerRecyclingUntil = Math.max(localWorkerRecyclingUntil, now + boundedTtlMs);
  liveQueueWorkerPositiveCache = null;
  liveQueueWorkerByQueueCache.clear();
  const redis = redisKeyStore.getRedisClient();
  if (!redis || typeof (redis as { set?: unknown }).set !== 'function') return;
  try {
    await redis.set(recyclingWorkerKey(), workerId, 'PX', boundedTtlMs);
  } catch {
    // Non-fatal during transient Redis reconnect.
  }
}

/** Returns true while a planned worker self-recycle marker is active in Redis (or in memory when Redis is absent). */
export async function isWorkerRecycling(now: number = Date.now()): Promise<boolean> {
  const redis = redisKeyStore.getRedisClient();
  if (redis && typeof (redis as { get?: unknown }).get === 'function') {
    try {
      const marker = await redis.get(recyclingWorkerKey());
      const active = typeof marker === 'string' && marker.length > 0;
      if (!active) localWorkerRecyclingUntil = 0;
      return active;
    } catch {
      return false;
    }
  }
  return localWorkerRecyclingUntil > now;
}

export interface WaitForRecyclingWorkerOptions {
  signal?: AbortSignal;
  deadlineAt?: number;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  checkLive?: () => Promise<boolean>;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('The operation was aborted.'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('The operation was aborted.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits for a self-recycling worker to come back online when no live worker is currently registered.
 * Returns false immediately (zero delay) when no recycle marker is active so genuinely downed stacks
 * remain fail-closed with HTTP 503.
 */
export async function waitForRecyclingWorker(options: WaitForRecyclingWorkerOptions = {}): Promise<boolean> {
  const { signal, deadlineAt } = options;
  signal?.throwIfAborted();
  const checkLive = options.checkLive ?? (() => hasLiveQueueWorker());
  if (!(await isWorkerRecycling())) return await checkLive();

  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_WORKER_RECYCLE_WAIT_MS);
  const pollIntervalMs = Math.max(MIN_RECYCLE_POLL_INTERVAL_MS, options.pollIntervalMs ?? DEFAULT_RECYCLE_POLL_INTERVAL_MS);
  const waitUntil =
    deadlineAt !== undefined ? Math.min(Date.now() + maxWaitMs, deadlineAt) : Date.now() + maxWaitMs;

  while (Date.now() < waitUntil) {
    const remainingMs = waitUntil - Date.now();
    if (remainingMs <= 0) break;
    await sleepAbortable(Math.min(pollIntervalMs, remainingMs), signal);
    signal?.throwIfAborted();
    if (await checkLive()) return true;
    if (!(await isWorkerRecycling())) return await checkLive();
  }

  return await checkLive();
}

export async function unregisterLiveWorkerHeartbeat(
  workerId: string = CURRENT_WORKER_INSTANCE_ID
): Promise<void> {
  localLiveWorkers.delete(workerId);
  localLiveWorkerQueues.delete(workerId);
  localLiveWorkerEngines.delete(workerId);
  liveWorkerEnginesCache = null;
  liveQueueWorkerPositiveCache = null;
  liveQueueWorkerByQueueCache.clear();
  const redis = redisKeyStore.getRedisClient();
  if (!redis) return;
  try {
    const pipe =
      !isClusterRedis(redis) && typeof (redis as { pipeline?: unknown }).pipeline === 'function'
        ? redis.pipeline()
        : null;
    if (
      pipe &&
      typeof pipe.zrem === 'function' &&
      typeof pipe.hdel === 'function' &&
      typeof pipe.exec === 'function'
    ) {
      pipe.zrem(liveWorkersKey(), workerId);
      pipe.hdel(liveWorkerEnginesKey(), workerId);
      pipe.hdel(liveWorkerQueuesKey(), workerId);
      await pipe.exec();
    } else {
      if (typeof (redis as { zrem?: unknown }).zrem === 'function') {
        await redis.zrem(liveWorkersKey(), workerId);
      }
      if (typeof (redis as { hdel?: unknown }).hdel === 'function') {
        await redis.hdel(liveWorkerEnginesKey(), workerId);
        await redis.hdel(liveWorkerQueuesKey(), workerId);
      }
    }
  } catch {
    // Best-effort cleanup on shutdown.
  }
}

export async function hasLiveQueueWorker(now: number = Date.now(), queueName?: string): Promise<boolean> {
  if (queueName !== undefined) {
    return hasLiveQueueWorkerForQueueInternal(queueName, now);
  }
  if (localLiveWorkers.size > 0 || readConfigVar('EASYCONVERT_WORKER_ENABLED')) {
    return true;
  }
  const redis = redisKeyStore.getRedisClient();
  if (!redis || typeof (redis as { zcount?: unknown }).zcount !== 'function') {
    liveQueueWorkerPositiveCache = null;
    return false;
  }
  const staleMs = workerStaleWindowMs();
  const key = liveWorkersKey();
  const cacheTtlMs = Math.min(LIVE_QUEUE_WORKER_POSITIVE_CACHE_TTL_MS, Math.floor(staleMs / 2));
  if (
    liveQueueWorkerPositiveCache !== null &&
    liveQueueWorkerPositiveCache.redis === redis &&
    liveQueueWorkerPositiveCache.key === key &&
    liveQueueWorkerPositiveCache.staleMs === staleMs &&
    now >= liveQueueWorkerPositiveCache.cachedAt &&
    now - liveQueueWorkerPositiveCache.cachedAt < cacheTtlMs
  ) {
    return true;
  }
  const minScore = now - staleMs;
  try {
    const count = await redis.zcount(key, String(minScore), '+inf');
    const live = Number(count) > 0;
    if (live) {
      liveQueueWorkerPositiveCache = { redis, key, staleMs, cachedAt: now };
    } else {
      liveQueueWorkerPositiveCache = null;
    }
    return live;
  } catch (error: unknown) {
    liveQueueWorkerPositiveCache = null;
    throw new QueueUnavailableError(
      'worker-presence',
      error instanceof Error ? error.message : 'Redis worker presence check failed'
    );
  }
}

function hasLocalLiveWorkerForQueue(queueName: string): boolean {
  const versioned = isVersionedEngineQueueName(queueName);
  for (const workerId of localLiveWorkers) {
    const subscribed = localLiveWorkerQueues.get(workerId);
    if (versioned) {
      if (subscribed instanceof Set && subscribed.has(queueName)) return true;
    } else if (subscribed === undefined || subscribed === '*' || subscribed.has(queueName)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether at least one live worker is subscribed to `queueName`, preventing split-profile
 * deployments (e.g. `--profile split` without `--profile gpu`) from enqueuing work into a queue
 * with zero consumers. Versioned engine queues (`easyconvert-jobs:engine:<id>@<ver>`) only match
 * workers that explicitly advertise that exact queue name.
 */
export async function hasLiveQueueWorkerForQueue(queueName: string, now: number = Date.now()): Promise<boolean> {
  return hasLiveQueueWorker(now, queueName);
}

async function hasLiveQueueWorkerForQueueInternal(queueName: string, now: number): Promise<boolean> {
  const versioned = isVersionedEngineQueueName(queueName);
  if (hasLocalLiveWorkerForQueue(queueName)) {
    return true;
  }
  if (!versioned && localLiveWorkers.size === 0 && readConfigVar('EASYCONVERT_WORKER_ENABLED')) {
    return true;
  }
  const redis = redisKeyStore.getRedisClient();
  if (!redis || typeof (redis as { zcount?: unknown }).zcount !== 'function') {
    liveQueueWorkerByQueueCache.delete(queueName);
    return false;
  }
  const staleMs = workerStaleWindowMs();
  const key = liveWorkersKey();
  const queuesKey = liveWorkerQueuesKey();
  const cacheTtlMs = Math.min(LIVE_QUEUE_WORKER_POSITIVE_CACHE_TTL_MS, Math.floor(staleMs / 2));
  const cached = liveQueueWorkerByQueueCache.get(queueName);
  if (
    cached !== undefined &&
    cached.redis === redis &&
    cached.key === key &&
    cached.staleMs === staleMs &&
    now >= cached.cachedAt &&
    now - cached.cachedAt < cacheTtlMs
  ) {
    return true;
  }
  const minScore = now - staleMs;
  try {
    const hasZrangeByScore = typeof (redis as { zrangebyscore?: unknown }).zrangebyscore === 'function';
    const hasHgetall = typeof (redis as { hgetall?: unknown }).hgetall === 'function';
    if (!hasZrangeByScore || !hasHgetall) {
      return versioned ? false : await hasLiveQueueWorker(now);
    }
    const [liveIds, rawQueues] = await Promise.all([
      (redis as { zrangebyscore: (k: string, min: string, max: string) => Promise<string[]> }).zrangebyscore(
        key,
        String(minScore),
        '+inf'
      ),
      redis.hgetall(queuesKey),
    ]);
    const queueMap = rawQueues ?? {};
    const staleQueueWorkerIds = Object.keys(queueMap)
      .slice(0, MAX_ENGINE_HASH_SCAN)
      .filter((id) => parseStoredWorkerQueues(queueMap[id], minScore) === null);
    await pruneStaleEngineFields(redis, queuesKey, staleQueueWorkerIds);
    if (!Array.isArray(liveIds) || liveIds.length === 0) {
      liveQueueWorkerByQueueCache.delete(queueName);
      return false;
    }
    let live = false;
    for (const workerId of liveIds) {
      if (!(workerId in queueMap)) {
        if (versioned) continue;
        // Rolling-upgrade compatibility: a worker running an older build that only writes workers:live serves all queues.
        live = true;
        break;
      }
      const parsed = parseStoredWorkerQueues(queueMap[workerId], minScore);
      if (parsed && ((!versioned && parsed.queues === '*') || (parsed.queues !== '*' && parsed.queues.includes(queueName)))) {
        live = true;
        break;
      }
    }
    if (live) {
      liveQueueWorkerByQueueCache.set(queueName, { redis, key, staleMs, cachedAt: now });
    } else {
      liveQueueWorkerByQueueCache.delete(queueName);
    }
    return live;
  } catch (error: unknown) {
    liveQueueWorkerByQueueCache.delete(queueName);
    throw new QueueUnavailableError(
      'worker-presence',
      error instanceof Error ? error.message : 'Redis worker presence check failed'
    );
  }
}

export function resetLocalLiveWorkersForTests(): void {
  localLiveWorkers.clear();
  localLiveWorkerQueues.clear();
  localLiveWorkerEngines.clear();
  localWorkerRecyclingUntil = 0;
  liveWorkerEnginesCache = null;
  liveQueueWorkerPositiveCache = null;
  liveQueueWorkerByQueueCache.clear();
}
