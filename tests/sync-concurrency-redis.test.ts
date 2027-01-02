import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ACQUIRE_SYNC_SLOT_LUA,
  acquireEnqueueLease,
  acquireSyncSlot,
  mayEnqueue,
  setSyncSlotRedisClient,
  syncSlotKey,
  concurrencyLimitFor,
  type ConversionSlot,
} from '../src/lib/queue/concurrency-limit';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { QueueUnavailableError } from '../src/lib/types';
import type Redis from 'ioredis';

describe('Redis ZSET Sync Concurrency Lease', () => {
  const userId = 'usr_sync_test_123';
  const tier = 'free'; // limit is 5

  class MockRedisZset {
    private sets = new Map<string, Map<string, number>>();

    async eval(
      script: string,
      numKeys: number,
      key: string,
      nowStr: string,
      expiresAtStr: string,
      slotId: string,
      limitStr: string,
      queuedStr: string
    ): Promise<number> {
      const now = Number(nowStr);
      const expiresAt = Number(expiresAtStr);
      const limit = Number(limitStr);
      const queued = Number(queuedStr) || 0;

      let zset = this.sets.get(key);
      if (!zset) {
        zset = new Map();
        this.sets.set(key, zset);
      }

      // Expire old
      for (const [member, score] of zset.entries()) {
        if (score < now) {
          zset.delete(member);
        }
      }

      if (zset.size + queued >= limit) {
        return 0;
      }

      zset.set(slotId, expiresAt);
      return 1;
    }

    async zrem(key: string, member: string): Promise<number> {
      const zset = this.sets.get(key);
      if (!zset) return 0;
      const deleted = zset.delete(member) ? 1 : 0;
      return deleted;
    }

    async zremrangebyscore(key: string, min: string, max: number | string): Promise<number> {
      const zset = this.sets.get(key);
      if (!zset) return 0;
      const maxScore = Number(max);
      let removed = 0;
      for (const [member, score] of zset.entries()) {
        if (score <= maxScore) {
          zset.delete(member);
          removed++;
        }
      }
      return removed;
    }

    async zcard(key: string): Promise<number> {
      return this.sets.get(key)?.size ?? 0;
    }
  }

  let mockRedis: MockRedisZset;

  beforeEach(() => {
    mockRedis = new MockRedisZset();
    setSyncSlotRedisClient(mockRedis as unknown as Redis);
  });

  afterEach(() => {
    setSyncSlotRedisClient(null);
  });

  it('grants slots up to the concurrency limit and rejects further attempts', async () => {
    const limit = concurrencyLimitFor(tier);
    const slots: ConversionSlot[] = [];

    for (let i = 0; i < limit; i++) {
      const slot = await acquireSyncSlot(userId, tier);
      expect(slot.granted).toBe(true);
      slots.push(slot);
    }

    // 6th attempt exceeds limit of 5
    const rejected = await acquireSyncSlot(userId, tier);
    expect(rejected.granted).toBe(false);
    if (!rejected.granted) {
      expect(rejected.limit).toBe(limit);
    }

    // Releasing one slot frees up capacity
    if (slots[0].granted) {
      slots[0].release();
    }

    const reAttempt = await acquireSyncSlot(userId, tier);
    expect(reAttempt.granted).toBe(true);
    if (reAttempt.granted) {
      slots.push(reAttempt);
    }

    // Clean up
    for (const s of slots) {
      if (s.granted) s.release();
    }
    expect(await mockRedis.zcard(syncSlotKey(userId))).toBe(0);
  });

  it('reflects active sync slots in mayEnqueue', async () => {
    const limit = concurrencyLimitFor(tier);
    const slots: ConversionSlot[] = [];

    for (let i = 0; i < limit; i++) {
      const slot = await acquireSyncSlot(userId, tier);
      slots.push(slot);
    }

    const enqueueCheck = await mayEnqueue(userId, tier);
    expect(enqueueCheck.allowed).toBe(false);

    if (slots[0].granted) slots[0].release();

    const allowedCheck = await mayEnqueue(userId, tier);
    expect(allowedCheck.allowed).toBe(true);

    for (const s of slots) {
      if (s.granted) s.release();
    }
  });

  it('falls back gracefully to in-memory slots when Redis client is unconfigured', async () => {
    setSyncSlotRedisClient(null);
    const anonUser = 'usr_anon_mem_fallback_' + Date.now();
    const limit = concurrencyLimitFor('free');

    const slots: ConversionSlot[] = [];
    for (let i = 0; i < limit; i++) {
      const slot = await acquireSyncSlot(anonUser, 'free');
      expect(slot.granted).toBe(true);
      slots.push(slot);
    }

    const over = await acquireSyncSlot(anonUser, 'free');
    expect(over.granted).toBe(false);

    for (const s of slots) {
      if (s.granted) s.release();
    }
  });

  it('prevents parallel async burst TOCTOU via atomic acquireEnqueueLease in Redis and in-memory modes (F-07)', async () => {
    const limit = concurrencyLimitFor(tier);
    const burstSize = limit + 15;
    const redisBurst = await Promise.all(
      Array.from({ length: burstSize }, () => acquireEnqueueLease(userId, tier))
    );
    const grantedRedis = redisBurst.filter((s) => s.granted);
    const rejectedRedis = redisBurst.filter((s) => !s.granted);
    expect(grantedRedis).toHaveLength(limit);
    expect(rejectedRedis).toHaveLength(burstSize - limit);
    for (const slot of grantedRedis) {
      if (slot.granted) slot.release();
    }
    expect(await mockRedis.zcard(syncSlotKey(userId))).toBe(0);

    // Also verify atomic burst behavior in in-memory fallback mode.
    setSyncSlotRedisClient(null);
    const memUser = `usr_burst_mem_${Date.now()}`;
    const memBurst = await Promise.all(
      Array.from({ length: burstSize }, () => acquireEnqueueLease(memUser, 'free'))
    );
    const grantedMem = memBurst.filter((s) => s.granted);
    const rejectedMem = memBurst.filter((s) => !s.granted);
    expect(grantedMem).toHaveLength(limit);
    expect(rejectedMem).toHaveLength(burstSize - limit);
    for (const slot of grantedMem) {
      if (slot.granted) slot.release();
    }
  });

  it('uses Redis server TIME in ACQUIRE_SYNC_SLOT_LUA and fails closed when configured Redis is unavailable or errors', async () => {
    expect(ACQUIRE_SYNC_SLOT_LUA).toContain("redis.call('TIME')");

    // Non-ready Redis client must fail closed with QueueUnavailableError instead of falling back to memory.
    const notReadyEval = vi.fn();
    setSyncSlotRedisClient({ status: 'connecting', eval: notReadyEval, zcard: vi.fn() } as unknown as Redis);
    const notReadyErr = await acquireSyncSlot(userId, tier).catch((e: unknown) => e);
    expect(notReadyErr).toBeInstanceOf(QueueUnavailableError);
    expect((notReadyErr as QueueUnavailableError).engineName).toBe('queue:concurrency-limit');
    expect(notReadyEval).not.toHaveBeenCalled();
    await expect(mayEnqueue(userId, tier)).rejects.toBeInstanceOf(QueueUnavailableError);

    // Eval failure on a ready Redis client must also fail closed.
    setSyncSlotRedisClient({
      status: 'ready',
      eval: vi.fn().mockRejectedValue(new Error('redis down')),
      zremrangebyscore: vi.fn().mockRejectedValue(new Error('redis down')),
      zcard: vi.fn(),
    } as unknown as Redis);
    const evalErr = await acquireSyncSlot(userId, tier).catch((e: unknown) => e);
    expect(evalErr).toBeInstanceOf(QueueUnavailableError);
    expect((evalErr as QueueUnavailableError).reason).toContain('redis down');
    await expect(mayEnqueue(userId, tier)).rejects.toBeInstanceOf(QueueUnavailableError);

    // Configured REDIS_URL with no ready client fails closed rather than falling back to local memory.
    setSyncSlotRedisClient(null);
    const getClientSpy = vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(null);
    const disabledSpy = vi.spyOn(redisKeyStore, 'isRedisExplicitlyDisabled').mockReturnValue(false);
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
    try {
      const envErr = await acquireSyncSlot(userId, tier).catch((e: unknown) => e);
      expect(envErr).toBeInstanceOf(QueueUnavailableError);
      expect((envErr as QueueUnavailableError).engineName).toBe('queue:concurrency-limit');
      await expect(mayEnqueue(userId, tier)).rejects.toBeInstanceOf(QueueUnavailableError);
    } finally {
      getClientSpy.mockRestore();
      disabledSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('rolls back acquired slot when concurrent queued jobs grow past the limit during handoff', async () => {
    const limit = concurrencyLimitFor(tier);
    let countCalls = 0;
    const countSpy = vi.spyOn(conversionQueue, 'countJobsByUser').mockImplementation(async () => {
      countCalls += 1;
      // First check sees limit - 1 queued; post-acquire recheck sees limit queued.
      return countCalls === 1 ? limit - 1 : limit;
    });
    try {
      const slot = await acquireSyncSlot(userId, tier);
      expect(slot.granted).toBe(false);
      expect(await mockRedis.zcard(syncSlotKey(userId))).toBe(0);
    } finally {
      countSpy.mockRestore();
    }
  });
});
