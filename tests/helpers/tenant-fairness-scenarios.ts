import { expect } from 'vitest';
import type { IQueueEngine, Job } from '../../src/lib/queue/bullmq-engine';
import { TENANT_FAIR_SCAN_WINDOW } from '../../src/lib/queue/tenant-fairness';

/**
 * The per-owner fairness scenarios of a queue pop. The in-memory engine (tests/tenant-fair-queue.test.ts) and the Redis engine
 * (tests/tenant-fair-queue-redis.test.ts) run the same list with the same expectations, so the two engines are held to one meaning.
 */
export interface FairData {
  userId?: string;
  label: string;
}

export type FairQueue = IQueueEngine<FairData, string>;
export type MakeQueue = (queueName: string) => FairQueue;

const NONE = 'none';
const HIGH_PRIORITY = 1;
const LOW_PRIORITY = 3;
const COMPLETED = 'done';

async function enqueue(queue: FairQueue, userId: string | undefined, labels: string[], priority?: number): Promise<void> {
  for (const label of labels) {
    await queue.add('convert', { userId, label }, priority === undefined ? {} : { priority });
  }
}

type Popped = { label: string; job?: Job<FairData, string> };

async function popOnce(queue: FairQueue, blockedTenants?: ReadonlySet<string>): Promise<Popped> {
  const job = await queue._popNextWaiting?.(blockedTenants ? { blockedTenants } : undefined);
  return job ? { label: job.data.label, job } : { label: NONE };
}

/** The labels of the next `count` pops, in order; the jobs stay running. */
async function popLabels(queue: FairQueue, count: number): Promise<string[]> {
  const labels: string[] = [];
  for (let i = 0; i < count; i++) labels.push((await popOnce(queue)).label);
  return labels;
}

async function popJobs(queue: FairQueue, count: number): Promise<Map<string, Job<FairData, string>>> {
  const running = new Map<string, Job<FairData, string>>();
  for (let i = 0; i < count; i++) {
    const popped = await popOnce(queue);
    if (popped.job) running.set(popped.label, popped.job);
  }
  return running;
}

async function finish(queue: FairQueue, job: Job<FairData, string>): Promise<void> {
  expect(await queue._onJobCompleted?.(job, COMPLETED)).toBe(true);
}

export type Scenario = (make: MakeQueue) => Promise<void>;

export const TENANT_FAIRNESS_SCENARIOS: Record<string, Scenario> = {
  'serves the one job of another owner before the rest of a backlog': async (make) => {
    const queue = make('fair:light');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3', 'A4', 'A5']);
    await enqueue(queue, 'owner-b', ['B1']);

    expect(await popLabels(queue, 6)).toEqual(['A1', 'B1', 'A2', 'A3', 'A4', 'A5']);
  },

  'shares the slots of two backlogs one for one and keeps the order within an owner': async (make) => {
    const queue = make('fair:light');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3']);
    await enqueue(queue, 'owner-b', ['B1', 'B2', 'B3']);

    expect(await popLabels(queue, 6)).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'B3']);
  },

  'counts only running jobs: an owner whose jobs ended goes back to the front of its share': async (make) => {
    const queue = make('fair:light');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3']);
    await enqueue(queue, 'owner-b', ['B1', 'B2']);
    const running = await popJobs(queue, 2);
    expect([...running.keys()]).toEqual(['A1', 'B1']);

    await finish(queue, running.get('A1')!);
    await finish(queue, running.get('B1')!);

    expect(await popLabels(queue, 3)).toEqual(['A2', 'B2', 'A3']);
  },

  'puts no cap on the default and light queues': async (make) => {
    const queue = make('fair:light');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3', 'A4', 'A5']);

    expect(await popLabels(queue, 5)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5']);
  },

  'caps the running jobs of one owner in a heavy queue at two and leaves the rest waiting': async (make) => {
    const queue = make('fair:cpu');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3', 'A4', 'A5']);

    const running = await popJobs(queue, 3);

    expect([...running.keys()]).toEqual(['A1', 'A2']);
    expect((await queue.getJobCounts()).waiting).toBe(3);
    await finish(queue, running.get('A1')!);
    expect(await popLabels(queue, 2)).toEqual(['A3', NONE]);
  },

  'lets another owner into a heavy queue whose slots one owner has filled up to its cap': async (make) => {
    const queue = make('fair:memory');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3', 'A4']);
    expect(await popLabels(queue, 3)).toEqual(['A1', 'A2', NONE]);

    await enqueue(queue, 'owner-b', ['B1', 'B2', 'B3']);

    expect(await popLabels(queue, 3)).toEqual(['B1', 'B2', NONE]);
  },

  'keeps the priority band: a paid owner is served before a free owner, and a free owner takes the slot a capped paid owner leaves': async (make) => {
    const light = make('fair:light');
    await enqueue(light, 'paid', ['P1', 'P2', 'P3'], HIGH_PRIORITY);
    await enqueue(light, 'free', ['F1'], LOW_PRIORITY);
    expect(await popLabels(light, 4)).toEqual(['P1', 'P2', 'P3', 'F1']);

    const heavy = make('fair:gpu');
    await enqueue(heavy, 'paid', ['P1', 'P2', 'P3'], HIGH_PRIORITY);
    await enqueue(heavy, 'free', ['F1', 'F2'], LOW_PRIORITY);
    expect(await popLabels(heavy, 5)).toEqual(['P1', 'P2', 'F1', 'F2', NONE]);
  },

  'orders owners of one band by their running jobs and owners of different bands by band': async (make) => {
    const queue = make('fair:light');
    await enqueue(queue, 'free-a', ['FA1', 'FA2'], LOW_PRIORITY);
    await enqueue(queue, 'free-b', ['FB1'], LOW_PRIORITY);
    await enqueue(queue, 'paid', ['P1', 'P2'], HIGH_PRIORITY);

    expect(await popLabels(queue, 5)).toEqual(['P1', 'P2', 'FA1', 'FB1', 'FA2']);
  },

  'leaves the jobs of a blocked owner waiting and takes another owner\'s': async (make) => {
    const queue = make('fair:light');
    await enqueue(queue, 'owner-a', ['A1', 'A2']);
    await enqueue(queue, 'owner-b', ['B1']);
    const blocked = new Set(['owner-a']);

    expect((await popOnce(queue, blocked)).label).toBe('B1');
    expect((await popOnce(queue, blocked)).label).toBe(NONE);
    expect((await popOnce(queue)).label).toBe('A1');
  },

  'never holds back a job that has no owner': async (make) => {
    const queue = make('fair:cpu');
    await enqueue(queue, undefined, ['N1', 'N2', 'N3', 'N4']);

    expect(await popLabels(queue, 4)).toEqual(['N1', 'N2', 'N3', 'N4']);
  },

  'finds a job past the first window when the owners of the window are at their cap': async (make) => {
    const queue = make('fair:cpu');
    await enqueue(queue, 'owner-a', ['A1', 'A2']);
    expect(await popLabels(queue, 2)).toEqual(['A1', 'A2']);
    const backlog = Array.from({ length: TENANT_FAIR_SCAN_WINDOW + 12 }, (_unused, i) => `A${i + 3}`);
    await enqueue(queue, 'owner-a', backlog);
    await enqueue(queue, 'owner-b', ['B1']);

    expect((await popOnce(queue)).label).toBe('B1');
    expect((await popOnce(queue)).label).toBe(NONE);
  },

  'does not starve another tenant behind >1024 waiting jobs of a capped tenant (F-11)': async (make) => {
    const queue = make('fair-deep:cpu');
    await enqueue(queue, 'owner-a', ['A1', 'A2']);
    expect(await popLabels(queue, 2)).toEqual(['A1', 'A2']);
    const deepBacklog = Array.from({ length: 1200 }, (_unused, i) => `A${i + 3}`);
    await enqueue(queue, 'owner-a', deepBacklog);
    await enqueue(queue, 'owner-b', ['B1']);

    expect((await popOnce(queue)).label).toBe('B1');
    expect((await popOnce(queue)).label).toBe(NONE);
  },

  'alternates tenants round-robin on a single-slot worker where active returns to 0 between pops (NEW-04)': async (make) => {
    const queue = make('fair-single:memory');
    await enqueue(queue, 'owner-a', ['A1', 'A2', 'A3', 'A4']);
    await enqueue(queue, 'owner-b', ['B1', 'B2']);

    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      const popped = await popOnce(queue);
      order.push(popped.label);
      if (popped.job) await finish(queue, popped.job);
    }
    expect(order).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'A4']);
  },

  'alternates ownerless jobs with owned tenants on a single-slot worker instead of starving owned tenants': async (make) => {
    const queue = make('fair-anon:memory');
    await enqueue(queue, undefined, ['N1', 'N2', 'N3']);
    await enqueue(queue, 'owner-b', ['B1', 'B2']);

    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const popped = await popOnce(queue);
      order.push(popped.label);
      if (popped.job) await finish(queue, popped.job);
    }
    expect(order).toEqual(['N1', 'B1', 'N2', 'B2', 'N3']);
  },
};
