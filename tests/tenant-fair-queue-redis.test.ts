import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { DistributedBullMQAdapter } from '../src/lib/queue/bullmq-engine';
import { evalQueueLua } from '../src/lib/queue/eval-lua';
import { POP_NEXT_WAITING_JOB_LUA_SCRIPT } from '../src/lib/queue/lua-scripts';
import {
  hasLiveQueueWorkerForQueue,
  registerLiveWorkerHeartbeat,
  resetLocalLiveWorkersForTests,
  unregisterLiveWorkerHeartbeat,
} from '../src/lib/queue/worker-presence';
import { TENANT_FAIRNESS_SCENARIOS, type FairData, type FairQueue } from './helpers/tenant-fairness-scenarios';

/**
 * The per-owner fairness of the Redis engine's pop (`POP_NEXT_WAITING_JOB_LUA_SCRIPT`), held to the same scenarios and expectations as
 * the in-memory engine (tests/tenant-fair-queue.test.ts). Like the other Redis suites it runs when REDIS_URL is set.
 */
const REDIS_URL = process.env.REDIS_URL;

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('the pop of the Redis queue', () => {
  let keyPrefix: string;
  let admin: Redis;
  const adapters: DistributedBullMQAdapter<FairData, string>[] = [];

  beforeEach(() => {
    keyPrefix = `tenant-fair-${crypto.randomBytes(6).toString('hex')}:`;
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
  });

  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
    const keys = await admin.keys(`${keyPrefix}*`);
    if (keys.length > 0) await admin.del(...keys);
    await admin.quit();
  });

  function makeQueue(name: string): FairQueue {
    const adapter = new DistributedBullMQAdapter<FairData, string>(name, {
      redisClient: new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 }),
      keyPrefix,
    });
    adapters.push(adapter);
    return adapter;
  }

  for (const [title, scenario] of Object.entries(TENANT_FAIRNESS_SCENARIOS)) {
    it(title, () => scenario(makeQueue));
  }

  it('still pops the head of the queue when called with the arguments of the script before the fairness window existed', async () => {
    const queue = makeQueue('legacy:cpu');
    const first = await queue.add('convert', { userId: 'owner-a', label: 'A1' });
    await queue.add('convert', { userId: 'owner-a', label: 'A2' });
    await queue.add('convert', { userId: 'owner-a', label: 'A3' });
    const base = `${keyPrefix}{legacy:cpu}`;
    const popArgs = [`${base}:waiting`, `${base}:active`, `${base}:job:`, `${base}:heartbeat:`, `${base}:delayed`] as const;
    const call = async (): Promise<string[]> =>
      (await evalQueueLua(admin, POP_NEXT_WAITING_JOB_LUA_SCRIPT, 5, ...popArgs, String(Date.now()), '30000', 'token', '50')) as string[];

    const popped = await call();

    expect(popped[popped.indexOf('id') + 1]).toBe(first.id);
    // Without the window and cap arguments the script takes the head every time, as before, whatever the owner has running.
    expect((await call()).length).toBeGreaterThan(0);
    expect((await call()).length).toBeGreaterThan(0);
  });

  it('drops an entry of the waiting set whose job is no longer waiting and takes the next one', async () => {
    const queue = makeQueue('stale:light');
    const stale = await queue.add('convert', { userId: 'owner-a', label: 'A1' });
    await queue.add('convert', { userId: 'owner-b', label: 'B1' });
    await admin.hset(`${keyPrefix}{stale:light}:job:${stale.id}`, 'state', 'cancelled');

    const job = await queue._popNextWaiting?.();

    expect(job?.data.label).toBe('B1');
    expect(await admin.zcard(`${keyPrefix}{stale:light}:waiting`)).toBe(0);
  });

  it('does not stop scanning early when a stale head raises the first tenant score within the same priority band', async () => {
    const queue = makeQueue('stale-same-band:light');
    const base = `${keyPrefix}{stale-same-band:light}`;
    const a1 = await queue.add('convert', { userId: 'owner-a', label: 'A1' }, { priority: 3 });
    const b1 = await queue.add('convert', { userId: 'owner-b', label: 'B1' }, { priority: 3 });
    const a2 = await queue.add('convert', { userId: 'owner-a', label: 'A2' }, { priority: 3 });
    const a2Score = await admin.zscore(`${base}:waiting`, a2.id);
    const b1Score = await admin.zscore(`${base}:waiting`, b1.id);
    expect(Number(b1Score)).toBeLessThan(Number(a2Score));

    // Mark owner-a's head stale directly so fair_tenants still lists owner-a ahead of owner-b.
    await admin.hset(`${base}:job:${a1.id}`, 'state', 'cancelled');
    expect(await admin.zrange(`${base}:fair_tenants`, '0', '-1')).toEqual(['u:owner-a', 'u:owner-b']);

    const first = await queue._popNextWaiting?.();
    expect(first?.data.label).toBe('B1');
    expect(await admin.zscore(`${base}:waiting`, a1.id)).toBeNull();
    expect(await admin.zscore(`${base}:fair_wait:u:owner-a`, a1.id)).toBeNull();
    expect(await admin.zscore(`${base}:fair_tenants`, 'u:owner-a')).toBe(a2Score);

    const second = await queue._popNextWaiting?.();
    expect(second?.data.label).toBe('A2');
    expect(await admin.zcard(`${base}:waiting`)).toBe(0);
    expect(await admin.zcard(`${base}:fair_tenants`)).toBe(0);
  });

  it('keeps the earliest live job when multiple leading tenants drop stale heads in the same band', async () => {
    const queue = makeQueue('stale-multi-band:light');
    const base = `${keyPrefix}{stale-multi-band:light}`;
    const a1 = await queue.add('convert', { userId: 'owner-a', label: 'A1' }, { priority: 3 });
    const b1 = await queue.add('convert', { userId: 'owner-b', label: 'B1' }, { priority: 3 });
    await queue.add('convert', { userId: 'owner-a', label: 'A2' }, { priority: 3 });
    await queue.add('convert', { userId: 'owner-b', label: 'B2' }, { priority: 3 });
    await queue.add('convert', { userId: 'owner-c', label: 'C1' }, { priority: 3 });

    await admin.hset(`${base}:job:${a1.id}`, 'state', 'cancelled');
    await admin.hset(`${base}:job:${b1.id}`, 'state', 'cancelled');

    const first = await queue._popNextWaiting?.();
    const second = await queue._popNextWaiting?.();
    const third = await queue._popNextWaiting?.();
    expect([first?.data.label, second?.data.label, third?.data.label]).toEqual(['A2', 'B2', 'C1']);
    expect(await admin.zcard(`${base}:waiting`)).toBe(0);
    expect(await admin.zcard(`${base}:fair_tenants`)).toBe(0);
  });

  it('continues past a window page boundary when a stale head raises a page-1 candidate score above page-2 tenants (same band)', async () => {
    const queue = makeQueue('stale-window-same:cpu');
    const base = `${keyPrefix}{stale-window-same:cpu}`;
    // owner-x fills its active cap (2) so it occupies a page-1 slot as ineligible.
    await queue.add('convert', { userId: 'owner-x', label: 'X_RUN1' }, { priority: 3 });
    await queue.add('convert', { userId: 'owner-x', label: 'X_RUN2' }, { priority: 3 });
    expect((await queue._popNextWaiting?.())?.data.label).toBe('X_RUN1');
    expect((await queue._popNextWaiting?.())?.data.label).toBe('X_RUN2');

    // Enqueue order in priority 3: A1 (will be stale), X_WAIT (capped), B1 (page 2 live), A2 (live, later than B1).
    const a1 = await queue.add('convert', { userId: 'owner-a', label: 'A1' }, { priority: 3 });
    await queue.add('convert', { userId: 'owner-x', label: 'X_WAIT' }, { priority: 3 });
    const b1 = await queue.add('convert', { userId: 'owner-b', label: 'B1' }, { priority: 3 });
    const a2 = await queue.add('convert', { userId: 'owner-a', label: 'A2' }, { priority: 3 });

    await admin.hset(`${base}:job:${a1.id}`, 'state', 'cancelled');
    expect(await admin.zrange(`${base}:fair_tenants`, '0', '-1')).toEqual(['u:owner-a', 'u:owner-x', 'u:owner-b']);

    // Call Lua with window = 2, limit = 10, tenantCap = 2 so page 1 is [owner-a, owner-x] and page 2 is [owner-b].
    const popArgs = [`${base}:waiting`, `${base}:active`, `${base}:job:`, `${base}:heartbeat:`, `${base}:delayed`] as const;
    const raw = (await evalQueueLua(
      admin,
      POP_NEXT_WAITING_JOB_LUA_SCRIPT,
      5,
      ...popArgs,
      String(Date.now()),
      '30000',
      'tok-window-same',
      '50',
      '',
      '2',
      '10',
      '2'
    )) as string[];

    expect(Array.isArray(raw)).toBe(true);
    const poppedId = raw[raw.indexOf('id') + 1];
    expect(poppedId).toBe(b1.id);
    // owner-a should be reindexed to A2's live score.
    expect(await admin.zscore(`${base}:fair_tenants`, 'u:owner-a')).toBe(await admin.zscore(`${base}:waiting`, a2.id));
  });

  it('continues past a window page boundary when a stale head drops a page-1 candidate into a lower priority band than page-2 tenants', async () => {
    const queue = makeQueue('stale-window-band:cpu');
    const base = `${keyPrefix}{stale-window-band:cpu}`;
    // owner-x is at its cap (2) on priority 1 so it occupies slot 2 of page 1.
    await queue.add('convert', { userId: 'owner-x', label: 'X_RUN1' }, { priority: 1 });
    await queue.add('convert', { userId: 'owner-x', label: 'X_RUN2' }, { priority: 1 });
    expect((await queue._popNextWaiting?.())?.data.label).toBe('X_RUN1');
    expect((await queue._popNextWaiting?.())?.data.label).toBe('X_RUN2');

    // owner-a has a stale priority-1 head A1 and a live priority-3 job A2; owner-b has a live priority-1 job B1 on page 2.
    const a1 = await queue.add('convert', { userId: 'owner-a', label: 'A1_P1' }, { priority: 1 });
    await queue.add('convert', { userId: 'owner-x', label: 'X_WAIT_P1' }, { priority: 1 });
    const b1 = await queue.add('convert', { userId: 'owner-b', label: 'B1_P1' }, { priority: 1 });
    await queue.add('convert', { userId: 'owner-a', label: 'A2_P3' }, { priority: 3 });

    await admin.hset(`${base}:job:${a1.id}`, 'state', 'cancelled');
    expect(await admin.zrange(`${base}:fair_tenants`, '0', '-1')).toEqual(['u:owner-a', 'u:owner-x', 'u:owner-b']);

    const popArgs = [`${base}:waiting`, `${base}:active`, `${base}:job:`, `${base}:heartbeat:`, `${base}:delayed`] as const;
    const raw = (await evalQueueLua(
      admin,
      POP_NEXT_WAITING_JOB_LUA_SCRIPT,
      5,
      ...popArgs,
      String(Date.now()),
      '30000',
      'tok-window-band',
      '50',
      '',
      '2',
      '10',
      '2'
    )) as string[];

    expect(Array.isArray(raw)).toBe(true);
    const poppedId = raw[raw.indexOf('id') + 1];
    expect(poppedId).toBe(b1.id);
  });

  it('loops past a stale-only unhydrated waiting batch to hydrate and pop a subsequent live job', async () => {
    const queue = makeQueue('stale-hydrate:cpu');
    const base = `${keyPrefix}{stale-hydrate:cpu}`;
    // Seed 1,030 stale waiting ids directly into the waiting ZSET (simulating pre-upgrade unhydrated state).
    const zaddArgs: (string | number)[] = [];
    for (let i = 0; i < 1030; i++) {
      zaddArgs.push(1000000000000 + i, `ghost_${i}`);
    }
    await admin.zadd(`${base}:waiting`, ...zaddArgs);
    await queue.add('convert', { userId: 'owner-live', label: 'LIVE1' });
    // Clear fair_tenants so pickFairWaitingJob runs hydrateFairWaitingFromWaitingSet from waitingKey.
    await admin.del(`${base}:fair_tenants`, `${base}:fair_wait:u:owner-live`);

    const popped = await queue._popNextWaiting?.();
    expect(popped?.data.label).toBe('LIVE1');
    expect(await admin.zcard(`${base}:waiting`)).toBe(0);
  });

  it('tracks per-queue live workers in Redis, prunes stale worker-queue entries, and keeps rolling-upgrade compatibility (NEW-01)', async () => {
    resetLocalLiveWorkersForTests();
    const getClientSpy = vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(admin as never);
    const getPrefixSpy = vi.spyOn(redisKeyStore, 'getPrefix').mockReturnValue(keyPrefix);
    try {
      const now = Date.now();
      await registerLiveWorkerHeartbeat('split-light:1', now, ['easyconvert-jobs:light']);
      await registerLiveWorkerHeartbeat('split-cpu:1', now, ['easyconvert-jobs:cpu']);
      await registerLiveWorkerHeartbeat('split-memory:1', now, ['easyconvert-jobs:memory']);
      // Seed an expired crashed worker directly in workers:queues to verify stale-field pruning.
      await admin.hset(
        `${keyPrefix}workers:queues`,
        'crashed-worker:99',
        JSON.stringify({ updatedAt: now - 120_000, queues: ['easyconvert-jobs:gpu'] })
      );
      // Clear local maps so checks exercise the real Redis zrangebyscore + hgetall path.
      resetLocalLiveWorkersForTests();

      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:light', now)).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:cpu', now)).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:memory', now)).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:gpu', now)).toBe(false);
      // Stale crashed worker entry should have been pruned from Redis workers:queues.
      expect(await admin.hget(`${keyPrefix}workers:queues`, 'crashed-worker:99')).toBeNull();

      // Rolling-upgrade compatibility: a live legacy worker only in workers:live (absent from workers:queues) serves all queues.
      await admin.zadd(`${keyPrefix}workers:live`, String(now), 'legacy-worker:42');
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:gpu', now + 50)).toBe(true);

      await unregisterLiveWorkerHeartbeat('split-light:1');
      await unregisterLiveWorkerHeartbeat('split-cpu:1');
      await unregisterLiveWorkerHeartbeat('split-memory:1');
      await admin.zrem(`${keyPrefix}workers:live`, 'legacy-worker:42');
      resetLocalLiveWorkersForTests();
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:cpu', now + 100)).toBe(false);
    } finally {
      getClientSpy.mockRestore();
      getPrefixSpy.mockRestore();
      resetLocalLiveWorkersForTests();
    }
  });
});
