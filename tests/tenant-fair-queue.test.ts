import { afterEach, describe, expect, it, vi } from 'vitest';
import { Queue, Worker } from '../src/lib/queue/bullmq-engine';
import { CONCURRENCY_LIMIT_ENV, DEFAULT_FREE_CONCURRENCY, mayEnqueue } from '../src/lib/queue/concurrency-limit';
import { PLAN_CONCURRENCY } from '../src/lib/plan-limits';
import { resourceQueues } from '../src/lib/queue/conversion-queue';
import {
  DEFAULT_QUEUE_TENANT_ACTIVE_LIMIT,
  QUEUE_TENANT_ACTIVE_LIMIT_ENV,
  WORKER_TENANT_SLOT_LIMIT_ENV,
  tenantActiveLimitFor,
  tenantSlotOptions,
  workerTenantSlotLimit,
} from '../src/lib/queue/tenant-fairness';
import { TENANT_FAIRNESS_SCENARIOS, type FairData, type FairQueue } from './helpers/tenant-fairness-scenarios';
import type { ConversionJobData } from '../src/lib/types';

/**
 * Per-owner fairness of the queue consumers (docs/policy-decisions.md, entry 591): the pop of a queue goes by (priority band, running
 * jobs of the owner in the queue, arrival), a heavy queue caps the running jobs of one owner, and a worker keeps a slot free for others.
 * The scenarios are shared with the Redis engine's suite (tests/tenant-fair-queue-redis.test.ts).
 */

const queues: Queue<FairData, string>[] = [];
const workers: Worker<FairData, string>[] = [];

function makeQueue(name: string): FairQueue {
  const queue = new Queue<FairData, string>(name);
  queues.push(queue);
  return queue;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(workers.splice(0).map((worker) => worker.close()));
  await Promise.all(queues.splice(0).map((queue) => queue.close()));
});

describe('the pop of the in-memory queue', () => {
  for (const [title, scenario] of Object.entries(TENANT_FAIRNESS_SCENARIOS)) {
    it(title, () => scenario(makeQueue));
  }
});

describe('the cap of a heavy queue', () => {
  it('is two running jobs of one owner for the cpu, memory and gpu queues and none for the others', () => {
    expect(DEFAULT_QUEUE_TENANT_ACTIVE_LIMIT).toBe(2);
    for (const heavy of ['easyconvert-jobs:cpu', 'easyconvert-jobs:memory', 'easyconvert-jobs:gpu']) {
      expect(tenantActiveLimitFor(heavy, {})).toBe(2);
    }
    for (const fast of ['easyconvert-jobs', 'easyconvert-jobs:light']) {
      expect(tenantActiveLimitFor(fast, {})).toBe(0);
    }
  });

  it('is set by QUEUE_TENANT_ACTIVE_LIMIT and refuses a value that is not an integer from 1 to 1024', () => {
    expect(tenantActiveLimitFor('easyconvert-jobs:cpu', { [QUEUE_TENANT_ACTIVE_LIMIT_ENV]: '3' })).toBe(3);
    expect(tenantActiveLimitFor('easyconvert-jobs:light', { [QUEUE_TENANT_ACTIVE_LIMIT_ENV]: '3' })).toBe(0);
    for (const bad of ['0', '-1', '1025', '2.5', 'two']) {
      expect(() => tenantActiveLimitFor('easyconvert-jobs:cpu', { [QUEUE_TENANT_ACTIVE_LIMIT_ENV]: bad })).toThrow(/QUEUE_TENANT_ACTIVE_LIMIT/);
    }
  });

  it('follows the setting in the pop of the queue', async () => {
    vi.stubEnv(QUEUE_TENANT_ACTIVE_LIMIT_ENV, '1');
    const queue = makeQueue('limit:cpu');
    for (const label of ['A1', 'A2', 'A3']) await queue.add('convert', { userId: 'owner-a', label });

    expect((await queue._popNextWaiting?.())?.data.label).toBe('A1');
    expect(await queue._popNextWaiting?.()).toBeUndefined();
  });
});

describe('the slots of a worker', () => {
  it('leave one slot free by default, and none is held back in a worker with one slot', () => {
    expect(workerTenantSlotLimit(4, {})).toBe(3);
    expect(workerTenantSlotLimit(2, {})).toBe(1);
    expect(workerTenantSlotLimit(1, {})).toBeUndefined();
    expect(tenantSlotOptions(4, {})).toEqual({ maxTenantConcurrency: 3 });
    expect(tenantSlotOptions(1, {})).toEqual({});
  });

  it('are limited by WORKER_TENANT_SLOT_LIMIT, which a value from the concurrency up turns off', () => {
    expect(workerTenantSlotLimit(6, { [WORKER_TENANT_SLOT_LIMIT_ENV]: '2' })).toBe(2);
    expect(workerTenantSlotLimit(6, { [WORKER_TENANT_SLOT_LIMIT_ENV]: '6' })).toBeUndefined();
    expect(() => workerTenantSlotLimit(6, { [WORKER_TENANT_SLOT_LIMIT_ENV]: '0' })).toThrow(/WORKER_TENANT_SLOT_LIMIT/);
  });

  /** A worker whose jobs run until the test releases them; `started` lists the labels in the order they started. */
  function holdingWorker(queue: FairQueue, options: { concurrency: number; maxTenantConcurrency?: number }) {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const worker = new Worker<FairData, string>(
      queue,
      (job) =>
        new Promise<string>((resolve) => {
          started.push(job.data.label);
          releases.set(job.data.label, () => resolve(job.data.label));
        }),
      options
    );
    workers.push(worker);
    return { started, release: (label: string) => releases.get(label)?.() };
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

  it('never all go to one owner: a worker with four slots runs three jobs of the owner with the backlog and starts the other owner\'s job at once', async () => {
    const queue = makeQueue('worker:light');
    const { started, release } = holdingWorker(queue, { concurrency: 4, maxTenantConcurrency: 3 });
    for (let i = 1; i <= 10; i++) await queue.add('convert', { userId: 'owner-a', label: `A${i}` });
    await settle();
    expect(started).toEqual(['A1', 'A2', 'A3']);

    await queue.add('convert', { userId: 'owner-b', label: 'B1' });
    await settle();
    expect(started).toEqual(['A1', 'A2', 'A3', 'B1']);

    release('A1');
    await settle();
    expect(started).toEqual(['A1', 'A2', 'A3', 'B1', 'A4']);
  });

  it('without the limit one owner takes every slot and the other owner waits (the behavior this replaces)', async () => {
    const queue = makeQueue('worker:light');
    const { started } = holdingWorker(queue, { concurrency: 4 });
    for (let i = 1; i <= 10; i++) await queue.add('convert', { userId: 'owner-a', label: `A${i}` });
    await queue.add('convert', { userId: 'owner-b', label: 'B1' });
    await settle();

    expect(started).toEqual(['A1', 'A2', 'A3', 'A4']);
  });

  it('start the oldest job of the owner that holds fewer of them when a slot frees up', async () => {
    const queue = makeQueue('worker:light');
    const { started, release } = holdingWorker(queue, { concurrency: 2, maxTenantConcurrency: 1 });
    for (const label of ['A1', 'A2', 'A3']) await queue.add('convert', { userId: 'owner-a', label });
    for (const label of ['B1', 'B2']) await queue.add('convert', { userId: 'owner-b', label });
    await settle();
    expect(started).toEqual(['A1', 'B1']);

    release('A1');
    await settle();
    expect(started).toEqual(['A1', 'B1', 'A2']);
    release('B1');
    await settle();
    expect(started).toEqual(['A1', 'B1', 'A2', 'B2']);
  });
});

describe('the cap of a heavy queue and the concurrency limit of an account', () => {
  const owner = `fairness-owner-${Date.now()}`;
  const cpuQueue = resourceQueues.cpu;
  const added: string[] = [];

  afterEach(async () => {
    for (const id of added.splice(0)) await cpuQueue.cancelJob(id).catch(() => false);
  });

  const data = (label: string): ConversionJobData => ({ userId: owner, sourceFormat: 'docx', targetFormat: 'pdf', fileName: label }) as unknown as ConversionJobData;

  it('hold back a job without hiding it from the count: waiting jobs over the cap still use the limit of the account', async () => {
    for (let i = 1; i <= DEFAULT_FREE_CONCURRENCY; i++) added.push((await cpuQueue.add('convert', data(`doc${i}`))).id);

    expect(await mayEnqueue(owner, 'free')).toEqual({ allowed: false, limit: DEFAULT_FREE_CONCURRENCY });
    const first = await cpuQueue._popNextWaiting?.();
    const second = await cpuQueue._popNextWaiting?.();
    const third = await cpuQueue._popNextWaiting?.();

    expect([Boolean(first), Boolean(second), third]).toEqual([true, true, undefined]);
    expect(await cpuQueue.countJobsByUser?.(owner, ['active'])).toBe(DEFAULT_QUEUE_TENANT_ACTIVE_LIMIT);
    expect(await cpuQueue.countJobsByUser?.(owner, ['waiting'])).toBe(
      DEFAULT_FREE_CONCURRENCY - DEFAULT_QUEUE_TENANT_ACTIVE_LIMIT
    );
    expect(await mayEnqueue(owner, 'free')).toEqual({ allowed: false, limit: DEFAULT_FREE_CONCURRENCY });
    expect(await mayEnqueue(owner, 'paid')).toEqual(
      PLAN_CONCURRENCY.paid > DEFAULT_FREE_CONCURRENCY
        ? { allowed: true }
        : { allowed: false, limit: PLAN_CONCURRENCY.paid }
    );
    vi.stubEnv(CONCURRENCY_LIMIT_ENV.paid, String(DEFAULT_FREE_CONCURRENCY + 5));
    expect(await mayEnqueue(owner, 'paid')).toEqual({ allowed: true });
  });
});
