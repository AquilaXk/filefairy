import type Redis from 'ioredis';
import { deleteKeysClusterSafe, isClusterRedis } from '../redis/cluster-ops';
import { pipelineReplies } from '../redis/pipeline-replies';

/**
 * Global memory budget for Base64-staged TUS upload tails in Redis when `STORAGE_DRIVER` is remote (`s3` | `oci`).
 * 64 MiB raw bytes (~85 MiB Base64) keeps concurrent partial uploads well below the 256 MiB `noeviction` Redis cap.
 */
export const MAX_TOTAL_REDIS_STAGED_BYTES = 64 * 1024 * 1024;
/** Maximum TTL for Redis-staged partial upload bytes (1 hour); local disk / remote multipart remain authoritative. */
export const MAX_REDIS_STAGED_TTL_SECONDS = 3600;
export const TUS_STAGE_BUDGET_KEY = 'tus:stage:budget';

export interface RedisTusSessionStoreOptions {
  /** Skip the legacy `SCAN tus:session:*` pass in `idsOfOwner` once pre-index sessions (>24h) have expired. */
  skipLegacyOwnerScan?: boolean;
  /** Global raw-byte cap for Base64-staged partial uploads in Redis (default 64 MiB). */
  maxTotalStagedBytes?: number;
  /** Maximum TTL in seconds for Redis-staged partial upload bytes (default 3600s). */
  maxStagedTtlSeconds?: number;
}

export const TUS_RENEW_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

export const TUS_RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const RESERVE_STAGED_BYTES_LUA = `
local budgetKey = KEYS[1]
local id = ARGV[1]
local bytes = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local expiresAtMs = tonumber(ARGV[4])
local maxTotal = tonumber(ARGV[5])
local keyTtlSec = tonumber(ARGV[6])

local entries = redis.call('HGETALL', budgetKey)
local total = 0
local expired = {}
for i = 1, #entries, 2 do
  local k = entries[i]
  local v = entries[i + 1]
  local sep = string.find(v, ':', 1, true)
  local b = sep and tonumber(string.sub(v, 1, sep - 1)) or 0
  local exp = sep and tonumber(string.sub(v, sep + 1)) or 0
  if exp <= nowMs then
    table.insert(expired, k)
  elseif k ~= id then
    total = total + b
  end
end
if #expired > 0 then
  for i = 1, #expired, 500 do
    local stop = math.min(i + 499, #expired)
    redis.call('HDEL', budgetKey, unpack(expired, i, stop))
  end
end
if total + bytes > maxTotal then
  redis.call('HDEL', budgetKey, id)
  return 0
end
redis.call('HSET', budgetKey, id, tostring(bytes) .. ':' .. tostring(expiresAtMs))
redis.call('EXPIRE', budgetKey, keyTtlSec)
return 1
`;

export function clampRedisStagedTtl(ttlSeconds: number, maxTtlSeconds: number = MAX_REDIS_STAGED_TTL_SECONDS): number {
  const clamped = Math.max(60, Math.floor(ttlSeconds));
  return Math.min(clamped, Math.max(60, Math.floor(maxTtlSeconds)));
}

/**
 * Reserves `bytes` against the global Redis TUS staging budget.
 * Returns `false` when accepting `bytes` would exceed `maxTotalBytes` (fail-soft: caller skips Redis staging so
 * a 256 MiB `noeviction` Redis cannot be driven into OOM by concurrent partial uploads).
 */
export async function reserveRedisStagedBudget(
  redis: Redis,
  id: string,
  bytes: number,
  ttlSeconds: number,
  maxTotalBytes: number = MAX_TOTAL_REDIS_STAGED_BYTES
): Promise<boolean> {
  if (!Number.isFinite(bytes) || bytes <= 0) return true;
  if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) return false;
  if (typeof (redis as { eval?: unknown }).eval !== 'function') return true;
  const nowMs = Date.now();
  const expiresAtMs = nowMs + ttlSeconds * 1000;
  const keyTtlSec = Math.max(ttlSeconds, MAX_REDIS_STAGED_TTL_SECONDS);
  const reply = await redis.eval(
    RESERVE_STAGED_BYTES_LUA,
    1,
    TUS_STAGE_BUDGET_KEY,
    id,
    String(bytes),
    String(nowMs),
    String(expiresAtMs),
    String(maxTotalBytes),
    String(keyTtlSec)
  );
  return Number(reply) === 1;
}

export async function releaseRedisStagedBudget(redis: Redis, id: string): Promise<void> {
  if (typeof (redis as { hdel?: unknown }).hdel === 'function') {
    await redis.hdel(TUS_STAGE_BUDGET_KEY, id).catch(() => undefined);
  }
}

export interface SaveTusSessionParams {
  redis: Redis;
  sessionKey: string;
  serialized: string;
  effectiveTtl: number;
  sessionId: string;
  remoteRecordKey?: string;
  remoteExpiryKey: string;
  remotePayload?: string;
  remoteCompleted: boolean;
  expiresAt: number;
  ownerIndexKey?: string;
}

type PipelineRecord = Record<string, ((...args: unknown[]) => unknown) | undefined>;

function canPipelineTusWrite(pipe: PipelineRecord, hasRemote: boolean, remoteCompleted: boolean, hasOwner: boolean): boolean {
  if (typeof pipe.set !== 'function') return false;
  if (hasRemote) {
    const remoteOk = remoteCompleted
      ? typeof pipe.del === 'function' && typeof pipe.zrem === 'function'
      : typeof pipe.zadd === 'function';
    if (!remoteOk) return false;
  }
  return !hasOwner || (typeof pipe.sadd === 'function' && typeof pipe.expire === 'function');
}

async function tryPipelineWriteTusSession(params: SaveTusSessionParams, hasRemote: boolean, hasOwner: boolean): Promise<boolean> {
  const { redis, sessionKey, serialized, effectiveTtl, sessionId, remoteRecordKey, remoteExpiryKey, remotePayload, remoteCompleted, expiresAt, ownerIndexKey } = params;
  if (isClusterRedis(redis) || typeof (redis as { pipeline?: unknown }).pipeline !== 'function') return false;

  const pipe = redis.pipeline() as unknown as PipelineRecord;
  if (!canPipelineTusWrite(pipe, hasRemote, remoteCompleted, hasOwner)) return false;

  pipe.set?.(sessionKey, serialized, 'EX', effectiveTtl);
  if (hasRemote && remoteRecordKey) {
    if (remoteCompleted) {
      pipe.del?.(remoteRecordKey);
      pipe.zrem?.(remoteExpiryKey, sessionId);
    } else if (remotePayload) {
      pipe.set?.(remoteRecordKey, remotePayload, 'EX', effectiveTtl + 7200);
      pipe.zadd?.(remoteExpiryKey, expiresAt, sessionId);
    }
  }
  if (hasOwner && ownerIndexKey) {
    pipe.sadd?.(ownerIndexKey, sessionId);
    pipe.expire?.(ownerIndexKey, Math.max(86400, effectiveTtl));
  }
  await pipelineReplies(pipe as unknown as ReturnType<Redis['pipeline']>);
  return true;
}

async function writeRemoteTusRecordSequentially(params: SaveTusSessionParams): Promise<void> {
  const { redis, remoteRecordKey, remoteExpiryKey, remotePayload, remoteCompleted, sessionId, effectiveTtl, expiresAt } = params;
  if (!remoteRecordKey) return;
  if (remoteCompleted) {
    await redis.del(remoteRecordKey).catch(() => undefined);
    if (typeof (redis as { zrem?: unknown }).zrem === 'function') {
      await redis.zrem(remoteExpiryKey, sessionId).catch(() => undefined);
    }
    return;
  }
  if (!remotePayload) return;
  await redis.set(remoteRecordKey, remotePayload, 'EX', effectiveTtl + 7200).catch(() => undefined);
  if (typeof (redis as { zadd?: unknown }).zadd === 'function') {
    await redis.zadd(remoteExpiryKey, expiresAt, sessionId).catch(() => undefined);
  }
}

/**
 * Saves a TUS session plus optional remote-multipart and owner-index metadata in a single Redis pipeline
 * when >= 2 commands are needed and the client supports pipelining those commands.
 */
export async function writeTusSessionToRedis(params: SaveTusSessionParams): Promise<void> {
  const { redis, sessionKey, serialized, effectiveTtl, sessionId, remoteRecordKey, ownerIndexKey } = params;
  const hasRemote = Boolean(remoteRecordKey);
  const hasOwner = Boolean(ownerIndexKey) && typeof (redis as { sadd?: unknown }).sadd === 'function';

  if (!hasRemote && !hasOwner) {
    await redis.set(sessionKey, serialized, 'EX', effectiveTtl);
    return;
  }
  if (await tryPipelineWriteTusSession(params, hasRemote, hasOwner)) return;

  await redis.set(sessionKey, serialized, 'EX', effectiveTtl);
  await writeRemoteTusRecordSequentially(params);
  if (hasOwner && ownerIndexKey) {
    await redis.sadd(ownerIndexKey, sessionId);
    if (typeof (redis as { expire?: unknown }).expire === 'function') {
      await redis.expire(ownerIndexKey, Math.max(86400, effectiveTtl));
    }
  }
}

export interface DeleteTusSessionParams {
  redis: Redis;
  sessionKey: string;
  sessionId: string;
  remoteRecordKey: string;
  remoteExpiryKey: string;
  stageChunksKey: string;
  stageLengthKey: string;
  ownerIndexKey?: string;
}

/**
 * Deletes a TUS session, remote record, staged byte keys, budget entry, and owner-index membership in one
 * Redis pipeline RTT when supported (falling back to sequential commands on Cluster or minimal mocks).
 */
export async function deleteTusSessionFromRedis(params: DeleteTusSessionParams): Promise<boolean> {
  const { redis, sessionKey, sessionId, remoteRecordKey, remoteExpiryKey, stageChunksKey, stageLengthKey, ownerIndexKey } = params;
  if (!isClusterRedis(redis) && typeof (redis as { pipeline?: unknown }).pipeline === 'function') {
    const pipe = redis.pipeline() as unknown as PipelineRecord;
    const canPipeline =
      typeof pipe.del === 'function' &&
      typeof pipe.zrem === 'function' &&
      (!ownerIndexKey || typeof pipe.srem === 'function');
    if (canPipeline) {
      pipe.del?.(sessionKey);
      pipe.del?.(remoteRecordKey);
      pipe.del?.(stageChunksKey, stageLengthKey);
      pipe.zrem?.(remoteExpiryKey, sessionId);
      if (typeof pipe.hdel === 'function') {
        pipe.hdel(TUS_STAGE_BUDGET_KEY, sessionId);
      }
      if (ownerIndexKey) {
        pipe.srem?.(ownerIndexKey, sessionId);
      }
      const replies = await pipelineReplies(pipe as unknown as ReturnType<Redis['pipeline']>);
      return Number(replies[0]) > 0;
    }
  }

  const res = await redis.del(sessionKey);
  await deleteKeysClusterSafe(redis, [remoteRecordKey, stageChunksKey, stageLengthKey]).catch(() => undefined);
  if (typeof (redis as { zrem?: unknown }).zrem === 'function') {
    await redis.zrem(remoteExpiryKey, sessionId).catch(() => undefined);
  }
  await releaseRedisStagedBudget(redis, sessionId);
  if (ownerIndexKey && typeof (redis as { srem?: unknown }).srem === 'function') {
    await redis.srem(ownerIndexKey, sessionId).catch(() => undefined);
  }
  return res > 0;
}

/**
 * Deletes a batch of expired TUS sessions in one Redis pipeline RTT when supported, falling back to
 * bounded-concurrency `deleteTusSessionFromRedis` on Cluster or minimal mocks.
 */
export async function batchDeleteTusSessionsFromRedis(
  redis: Redis,
  items: readonly Omit<DeleteTusSessionParams, 'redis'>[]
): Promise<void> {
  if (items.length === 0) return;
  if (!isClusterRedis(redis) && typeof (redis as { pipeline?: unknown }).pipeline === 'function') {
    const pipe = redis.pipeline() as unknown as PipelineRecord;
    const needsSrem = items.some((item) => Boolean(item.ownerIndexKey));
    const canPipeline =
      typeof pipe.del === 'function' &&
      typeof pipe.zrem === 'function' &&
      (!needsSrem || typeof pipe.srem === 'function');
    if (canPipeline) {
      const hasHdel = typeof pipe.hdel === 'function';
      for (const item of items) {
        pipe.del?.(item.sessionKey, item.remoteRecordKey, item.stageChunksKey, item.stageLengthKey);
        pipe.zrem?.(item.remoteExpiryKey, item.sessionId);
        if (hasHdel) pipe.hdel?.(TUS_STAGE_BUDGET_KEY, item.sessionId);
        if (item.ownerIndexKey) pipe.srem?.(item.ownerIndexKey, item.sessionId);
      }
      await pipelineReplies(pipe as unknown as ReturnType<Redis['pipeline']>);
      return;
    }
  }
  const concurrency = 8;
  for (let i = 0; i < items.length; i += concurrency) {
    const slice = items.slice(i, i + concurrency);
    await Promise.all(slice.map((item) => deleteTusSessionFromRedis({ redis, ...item }).catch(() => false)));
  }
}
