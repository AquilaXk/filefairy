import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DistributedBullMQAdapter } from '../src/lib/queue/bullmq-engine';
import { evalQueueLua } from '../src/lib/queue/eval-lua';
import { POP_NEXT_WAITING_JOB_LUA_SCRIPT } from '../src/lib/queue/lua-scripts';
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
});
