import crypto from 'node:crypto';
import type { NextResponse } from 'next/server';
import type Redis from 'ioredis';
import type { UserTier } from '../auth/types';
import { createProblemDetailsResponse } from '../api/problem-details';
import { DEFAULT_FREE_CONCURRENCY, PLAN_CONCURRENCY, isUserTier } from '../plan-limits';
import { conversionQueue } from './conversion-queue';
import { evalQueueLua } from './eval-lua';
import { currentJobDeadlineSettings, readIntegerSetting } from './job-deadline';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { hasConfiguredRedis } from '../redis/client-factory';
import { QueueUnavailableError } from '../types';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';

/**
 * How many conversions a caller may have in flight (queued plus running): five for an anonymous or free caller
 * (`CONVERSION_CONCURRENCY_FREE`) and 25 for an account with package credits or a subscription (`CONVERSION_CONCURRENCY_PAID`;
 * entries 280 and 285). The count is made on the server: queued and running jobs
 * come from the job queue (its index of jobs by user, shared by every web process), synchronous conversions from the
 * slots held by the requests of this process (or Redis ZSET lease across distributed instances). A request over the limit is answered 429 and takes no quota.
 */

/** The variable that sets the limit of each tier. */
export const CONCURRENCY_LIMIT_ENV = {
  free: 'CONVERSION_CONCURRENCY_FREE',
  paid: 'CONVERSION_CONCURRENCY_PAID',
} as const satisfies Record<UserTier, string>;
export { DEFAULT_FREE_CONCURRENCY };
export const CONCURRENCY_LIMIT_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}concurrency-limit`;
/** Seconds a refused caller is told to wait before trying again. */
export const CONCURRENCY_RETRY_AFTER_SECONDS = 5;

const FREE_TIER = 'free';
const IN_FLIGHT_STATES = ['waiting', 'active', 'delayed'] as const;
const HTTP_TOO_MANY_REQUESTS = 429;
const MAX_SYNC_SLOT_LEASE_MS = 24 * 60 * 60 * 1000;
/** Short TTL for a provisional admission lease held while an async request validates and enqueues its job. */
export const DEFAULT_ENQUEUE_LEASE_MS = 15_000;

/** Leases sync concurrency slots longer than `syncMaxMs` so long synchronous conversions never lapse prematurely. */
export function getSyncSlotLeaseMs(): number {
  return Math.max(120_000, currentJobDeadlineSettings().syncMaxMs + 15_000);
}

export const SYNC_SLOT_LEASE_MS = getSyncSlotLeaseMs();

export const ACQUIRE_SYNC_SLOT_LUA = `
local key = KEYS[1]
local clientNow = tonumber(ARGV[1]) or 0
local clientExpiresAt = tonumber(ARGV[2]) or 0
local slotId = ARGV[3]
local limit = tonumber(ARGV[4])
local queued = tonumber(ARGV[5]) or 0

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local leaseMs = math.max(1000, clientExpiresAt - clientNow)
local expiresAt = now + leaseMs

redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local current = redis.call('ZCARD', key)
if (current + queued) >= limit then
  return 0
end
redis.call('ZADD', key, expiresAt, slotId)
local keyTtl = math.max(3600000, leaseMs + 60000)
if redis.call('PTTL', key) < keyTtl then
  redis.call('PEXPIRE', key, keyTtl)
end
return 1
`;

export function syncSlotKey(userId: string): string {
  const prefix = typeof redisKeyStore.getTenantPrefix === 'function' ? redisKeyStore.getTenantPrefix() : redisKeyStore.getPrefix();
  return `${prefix}sync_slots:{${userId}}`;
}

let customRedisClient: Redis | null = null;

export function setSyncSlotRedisClient(client: Redis | null): void {
  customRedisClient = client;
}

function resolveRedisClient(): Redis | null {
  return customRedisClient ?? redisKeyStore.getRedisClient();
}

function isRedisReady(redis: Redis | null): redis is Redis {
  if (!redis) return false;
  const status = (redis as { status?: string }).status;
  return status === undefined || status === 'ready';
}

function shouldFailClosedWithoutRedis(): boolean {
  return customRedisClient !== null || (hasConfiguredRedis() && !redisKeyStore.isRedisExplicitlyDisabled());
}

async function redisNowMs(redis: Redis): Promise<number> {
  if (typeof (redis as { time?: unknown }).time === 'function') {
    const raw = (await redis.time()) as [string | number, string | number];
    const secs = Number(raw[0]);
    const micros = Number(raw[1]);
    if (Number.isFinite(secs) && Number.isFinite(micros)) {
      return secs * 1000 + Math.floor(micros / 1000);
    }
  }
  return Date.now();
}

function concurrencyStoreUnavailable(reason: string): QueueUnavailableError {
  return new QueueUnavailableError('concurrency-limit', reason);
}

/** The limit for a caller of `tier`: a missing or unknown tier is an anonymous or free caller's. */
export function concurrencyLimitFor(tier: string | undefined, env: Record<string, string | undefined> = process.env): number {
  const normalized = (tier ?? FREE_TIER).toLowerCase();
  const known: UserTier = isUserTier(normalized) ? normalized : FREE_TIER;
  return readIntegerSetting(env, CONCURRENCY_LIMIT_ENV[known], PLAN_CONCURRENCY[known]);
}

const syncInFlight = new Map<string, number>();

/** Synchronous conversions in flight in this process (all callers); for tests and diagnostics. */
export function syncSlotsInUse(): number {
  let total = 0;
  for (const count of syncInFlight.values()) total += count;
  return total;
}

async function queuedJobs(userId: string, limit: number): Promise<number> {
  if (typeof conversionQueue.countJobsByUser === 'function') {
    return conversionQueue.countJobsByUser(userId, [...IN_FLIGHT_STATES], limit);
  }
  const jobs = await conversionQueue.getJobsByUser(userId, [...IN_FLIGHT_STATES], limit, 0);
  return jobs.length;
}

function takeSyncSlot(userId: string): () => void {
  syncInFlight.set(userId, (syncInFlight.get(userId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (syncInFlight.get(userId) ?? 1) - 1;
    if (left > 0) syncInFlight.set(userId, left);
    else syncInFlight.delete(userId);
  };
}

export type ConversionSlot = { granted: true; release: () => void } | { granted: false; limit: number };

/** Takes a slot for a synchronous conversion of `userId`, held until `release` is called. Not granted when the caller already has `limit` conversions in flight. */
export async function acquireSyncSlot(
  userId: string,
  tier: string | undefined,
  leaseMs: number = getSyncSlotLeaseMs()
): Promise<ConversionSlot> {
  const limit = concurrencyLimitFor(tier);
  const redis = resolveRedisClient();

  if (redis || shouldFailClosedWithoutRedis()) {
    if (!isRedisReady(redis)) {
      throw concurrencyStoreUnavailable('Redis client is not ready for concurrency slot admission.');
    }

    const queuedBefore = await queuedJobs(userId, limit);
    if (queuedBefore >= limit) {
      return { granted: false, limit };
    }

    const now = Date.now();
    const effectiveLeaseMs =
      Number.isFinite(leaseMs) && leaseMs > 0 ? Math.min(Math.ceil(leaseMs), MAX_SYNC_SLOT_LEASE_MS) : getSyncSlotLeaseMs();
    const expiresAt = now + effectiveLeaseMs;
    const slotId = `${now}_${crypto.randomUUID()}`;
    const key = syncSlotKey(userId);

    let res: number;
    try {
      res = (await evalQueueLua(
        redis,
        ACQUIRE_SYNC_SLOT_LUA,
        1,
        key,
        String(now),
        String(expiresAt),
        slotId,
        String(limit),
        String(queuedBefore)
      )) as number;
    } catch (err) {
      throw concurrencyStoreUnavailable(err instanceof Error ? err.message : String(err));
    }

    if (res === 0) {
      return { granted: false, limit };
    }

    // Close the lease-to-queued handoff race: if queued jobs grew while acquiring, verify combined count.
    try {
      const queuedAfter = await queuedJobs(userId, limit);
      if (queuedAfter > queuedBefore) {
        const activeSlots = await redis.zcard(key);
        if (activeSlots + queuedAfter > limit) {
          await redis.zrem(key, slotId).catch(() => undefined);
          return { granted: false, limit };
        }
      }
    } catch (err) {
      await redis.zrem(key, slotId).catch(() => undefined);
      throw err instanceof QueueUnavailableError
        ? err
        : concurrencyStoreUnavailable(err instanceof Error ? err.message : String(err));
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      redis.zrem(key, slotId).catch(() => {});
    };
    return { granted: true, release };
  }

  // In-memory fallback (only when Redis is not configured)
  const release = takeSyncSlot(userId);
  try {
    const mine = syncInFlight.get(userId) ?? 1;
    if (mine > limit || mine + (await queuedJobs(userId, limit)) > limit) {
      release();
      return { granted: false, limit };
    }
  } catch (error) {
    release();
    throw error;
  }
  return { granted: true, release };
}

/**
 * Atomically reserves a short-lived admission lease for an asynchronous enqueue request so concurrent
 * requests cannot race past the per-account concurrency cap (TOCTOU). Callers must invoke `release()`
 * in a `finally` block once `queue.add` / graph start has settled or failed.
 */
export async function acquireEnqueueLease(
  userId: string,
  tier: string | undefined,
  leaseMs: number = DEFAULT_ENQUEUE_LEASE_MS
): Promise<ConversionSlot> {
  return acquireSyncSlot(userId, tier, leaseMs);
}

/** Whether `userId` may put one more job on the queue; false when it already has `limit` conversions in flight. */
export async function mayEnqueue(userId: string, tier: string | undefined): Promise<{ allowed: true } | { allowed: false; limit: number }> {
  const limit = concurrencyLimitFor(tier);
  const redis = resolveRedisClient();
  let syncCount = syncInFlight.get(userId) ?? 0;

  if (redis || shouldFailClosedWithoutRedis()) {
    if (!isRedisReady(redis)) {
      throw concurrencyStoreUnavailable('Redis client is not ready for enqueue admission check.');
    }
    try {
      const now = await redisNowMs(redis);
      const key = syncSlotKey(userId);
      await redis.zremrangebyscore(key, '-inf', now);
      syncCount = await redis.zcard(key);
    } catch (err) {
      throw concurrencyStoreUnavailable(err instanceof Error ? err.message : String(err));
    }
  }

  const inFlight = syncCount + (await queuedJobs(userId, limit));
  return inFlight >= limit ? { allowed: false, limit } : { allowed: true };
}

/** The 429 problem response of a caller over its limit. */
export function concurrencyLimitResponse(limit: number, instance: string, extraHeaders: Record<string, string> = {}): NextResponse {
  return createProblemDetailsResponse(
    HTTP_TOO_MANY_REQUESTS,
    `This account already has ${limit} conversions in progress. Wait for one to finish, then try again.`,
    instance,
    'Too Many Requests',
    CONCURRENCY_LIMIT_PROBLEM_TYPE,
    { ...extraHeaders, 'Retry-After': String(CONCURRENCY_RETRY_AFTER_SECONDS) },
    undefined,
    { limit }
  );
}
