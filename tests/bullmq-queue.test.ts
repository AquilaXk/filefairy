import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis';
import {
  DistributedBullMQAdapter,
  Queue,
  Worker,
  type IQueueEngine,
} from '../src/lib/queue/bullmq-engine';
import {
  evaluateJobRetry,
  isJobCancellableState,
  isJobTerminalState,
  matchesUserJobFilter,
  normalizeJobProgress,
  shouldMoveFailedJobToDlq,
} from '../src/lib/queue/job-fsm';
import { ConversionFailedError } from '../src/lib/types';

describe('BullMQ Distributed Task Queue Tests', () => {
  it('enqueues jobs and processes them with worker concurrency', async () => {
    const queue = new Queue<{ num: number }, number>('test-math-queue');
    const processed: number[] = [];

    const worker = new Worker(
      queue,
      async (job) => {
        await job.log(`Starting calculation for input ${job.data.num}`);
        await job.updateProgress(50);
        processed.push(job.data.num);
        await job.updateProgress(100);
        return job.data.num * 2;
      },
      { concurrency: 3 }
    );

    const job1 = await queue.add('calc', { num: 10 });
    const job2 = await queue.add('calc', { num: 20 });

    // Wait for completion
    await new Promise((resolve) => {
      let completedCount = 0;
      worker.on('completed', () => {
        completedCount++;
        if (completedCount === 2) resolve(true);
      });
    });

    expect(job1.state).toBe('completed');
    expect(job1.returnvalue).toBe(20);
    expect(job1.progress).toBe(100);
    expect(job1.logs.length).toBeGreaterThan(0);

    expect(job2.state).toBe('completed');
    expect(job2.returnvalue).toBe(40);

    const counts = await queue.getJobCounts();
    expect(counts.completed).toBe(2);

    await worker.close();
    await queue.close();
  });

  it('retries failed jobs with backoff policy before marking as failed', async () => {
    const queue = new Queue<{ fail: boolean }, string>('test-retry-queue');
    let attempts = 0;

    const worker = new Worker(
      queue,
      async (job) => {
        attempts++;
        if (job.data.fail) {
          throw new Error('Planned worker exception');
        }
        return 'ok';
      },
      { concurrency: 1 }
    );

    const job = await queue.add(
      'faulty',
      { fail: true },
      { attempts: 2, backoff: { type: 'fixed', delay: 50 } }
    );

    await new Promise((resolve) => {
      worker.on('failed', () => resolve(true));
    });

    expect(job.state).toBe('failed');
    expect(job.attemptsMade).toBe(2);
    expect(job.failedReason).toContain('Planned worker exception');

    await worker.close();
    await queue.close();
  });

  it('strictly enforces concurrency limit under burst arrivals', async () => {
    const queue = new Queue<{ id: number }, number>('test-concurrency-queue');
    let currentActive = 0;
    let maxObservedActive = 0;
    const concurrencyLimit = 2;
    const totalJobs = 8;
    let completedCount = 0;

    const worker = new Worker(
      queue,
      async (job) => {
        currentActive++;
        if (currentActive > maxObservedActive) {
          maxObservedActive = currentActive;
        }
        // Artificial work delay to ensure concurrent execution window
        await new Promise((resolve) => setTimeout(resolve, 30));
        currentActive--;
        return job.data.id;
      },
      { concurrency: concurrencyLimit }
    );

    // Burst enqueue 8 jobs simultaneously
    await Promise.all(
      Array.from({ length: totalJobs }, (_, i) => queue.add('burst', { id: i }))
    );

    await new Promise((resolve) => {
      worker.on('completed', () => {
        completedCount++;
        if (completedCount === totalJobs) resolve(true);
      });
    });

    expect(maxObservedActive).toBeLessThanOrEqual(concurrencyLimit);
    expect(completedCount).toBe(totalJobs);

    await worker.close();
    await queue.close();
  });

  it('masks credentials and server paths in the rows a job logs', async () => {
    const queue = new Queue<{ num: number }, number>('test-log-masking-queue');
    const worker = new Worker(
      queue,
      async (job) => {
        await job.log('Engine fallback: spawn /usr/bin/magick ENOENT, password=hunter2');
        return job.data.num;
      },
      { concurrency: 1 }
    );
    const completed = new Promise((resolve) => worker.on('completed', resolve));
    const job = await queue.add('calc', { num: 1 });
    await completed;

    expect(job.logs).toHaveLength(1);
    expect(job.logs[0]).toMatch(/^\[[^\]]+\] Engine fallback: spawn \*\*\* ENOENT, password=\*\*\*$/);

    await worker.close();
    await queue.close();
  });

  it('keeps the file names of the stack a failed job stores and masks its credentials', async () => {
    const queue = new Queue<{ num: number }, number>('test-stack-masking-queue');
    const worker = new Worker(
      queue,
      async () => {
        throw new Error('spawn /usr/bin/magick ENOENT, password=hunter2');
      },
      { concurrency: 1 }
    );
    const failed = new Promise((resolve) => worker.on('failed', resolve));
    const job = await queue.add('calc', { num: 1 }, { attempts: 1 });
    await failed;

    expect(job.failedReason).toBe('spawn *** ENOENT, password=***');
    expect(job.stacktrace).toHaveLength(1);
    expect(job.stacktrace[0]).toContain('bullmq-queue.test');
    expect(job.stacktrace[0]).not.toContain('hunter2');

    await worker.close();
    await queue.close();
  });

  it('does not duplicate retried jobs in getJobs([waiting]) after head-index pops', async () => {
    const queue = new Queue<{ num: number }, number>('test-waiting-head-retry-queue');
    const first = await queue.add('job-a', { num: 1 }, { attempts: 2 });
    const second = await queue.add('job-b', { num: 2 }, { attempts: 2 });

    // Pop first job (advances waitingHead while leaving first.id in the backing array prefix).
    const popped = queue._popNextWaiting();
    expect(popped?.id).toBe(first.id);
    // Simulate a retry re-enqueuing the first job into waiting while second is still waiting.
    first.state = 'active';
    expect(queue._requeue(first, 0)).toBe(true);

    const waiting = await queue.getJobs(['waiting']);
    const waitingIds = waiting.map((j) => j.id);
    expect(waitingIds.filter((id) => id === first.id)).toHaveLength(1);
    expect(new Set(waitingIds)).toEqual(new Set([first.id, second.id]));

    await queue.close();
  });
});

interface ContractJobPayload {
  userId: string;
  tag?: string;
  graphId?: string;
  mode?: 'ok' | 'transient_fail' | 'client_reject';
}

function registerQueueFsmDualBackendContract(
  label: string,
  createQueue: () => Promise<{
    queue: IQueueEngine<ContractJobPayload, string>;
    cleanup: () => Promise<void>;
  }>
): void {
  describe(`Dual-Backend Queue FSM Contract [${label}]`, () => {
    let queue: IQueueEngine<ContractJobPayload, string>;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const ctx = await createQueue();
      queue = ctx.queue;
      cleanup = ctx.cleanup;
    });

    afterEach(async () => {
      await cleanup();
    });

    it('enforces shared job-fsm rules for cancellation, retry->DLQ vs 4xx exclusion, and user list filters', async () => {
      expect(isJobTerminalState('completed')).toBe(true);
      expect(isJobTerminalState('waiting')).toBe(false);
      expect(isJobCancellableState('waiting')).toBe(true);
      expect(isJobCancellableState('completed')).toBe(false);
      expect(normalizeJobProgress(150)).toBe(100);
      expect(normalizeJobProgress(Number.NaN)).toBeNull();
      expect(evaluateJobRetry(1, { attempts: 3, backoff: { type: 'fixed', delay: 25 } }, true)).toEqual({
        shouldRetry: true,
        delayMs: 25,
      });
      expect(evaluateJobRetry(3, { attempts: 3, backoff: { type: 'fixed', delay: 25 } }, true).shouldRetry).toBe(false);
      expect(shouldMoveFailedJobToDlq({ retryable: false, status: 422 })).toBe(false);
      expect(shouldMoveFailedJobToDlq({ retryable: true, status: 500 })).toBe(true);

      const userId = `twin_q_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const cancelJob = await queue.add('convert', { userId, tag: 'batch-a', mode: 'ok' }, { attempts: 1 });
      const graphNodeJob = await queue.add('graph-node', { userId, tag: 'batch-a', graphId: 'g1', mode: 'ok' }, { attempts: 1 });
      expect(matchesUserJobFilter(graphNodeJob, userId, null, { excludeGraphNodes: true })).toBe(false);

      // Cancel waiting job: transitions to cancelled and second cancel returns false
      expect(await queue.cancelJob(cancelJob.id, 'cancelled by contract')).toBe(true);
      expect(await queue.cancelJob(cancelJob.id, 'second cancel')).toBe(false);

      // List by user with tag & excludeGraphNodes
      const listed = await queue.getJobsByUser(userId, ['cancelled', 'waiting'], 10, 0, {
        excludeGraphNodes: true,
        tag: 'batch-a',
      });
      expect(listed.map((j) => j.id)).toEqual([cancelJob.id]);
      await queue.cancelJob(graphNodeJob.id, 'cleanup');

      // Worker execution: retryable failure -> DLQ, deterministic 4xx -> NOT in DLQ, success -> cannot cancel
      const worker = new Worker<ContractJobPayload, string>(
        queue,
        async (job) => {
          if (job.data.mode === 'transient_fail') throw new Error('Transient upstream outage');
          if (job.data.mode === 'client_reject') throw new ConversionFailedError('Bad user input');
          return 'done';
        },
        { concurrency: 1 }
      );

      const ended = new Set<string>();
      const allEnded = new Promise<void>((resolve) => {
        const mark = (j: { id: string }) => {
          ended.add(j.id);
          if (ended.size >= 3) resolve();
        };
        worker.on('completed', mark);
        worker.on('failed', mark);
      });

      const okJob = await queue.add('ok', { userId, tag: 'run', mode: 'ok' }, { attempts: 1 });
      const failJob = await queue.add(
        'fail',
        { userId, tag: 'run', mode: 'transient_fail' },
        { attempts: 2, backoff: { type: 'fixed', delay: 20 } }
      );
      const rejectJob = await queue.add(
        'reject',
        { userId, tag: 'run', mode: 'client_reject' },
        { attempts: 2, backoff: { type: 'fixed', delay: 20 } }
      );

      await allEnded;
      await worker.whenCurrentJobsFinished();

      expect((await queue.getJob(okJob.id))?.state).toBe('completed');
      expect(await queue.cancelJob(okJob.id, 'too late')).toBe(false);

      expect((await queue.getJob(failJob.id))?.state).toBe('failed');
      expect((await queue.getJob(rejectJob.id))?.state).toBe('failed');

      const dlqIds = (await queue.getDlqEntries?.())?.map((e) => e.jobId) ?? [];
      expect(dlqIds).toContain(failJob.id);
      expect(dlqIds).not.toContain(rejectJob.id);

      await worker.close();
    });
  });
}

registerQueueFsmDualBackendContract('in-memory', async () => {
  const queue = new Queue<ContractJobPayload, string>(`twin_q_mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  return {
    queue,
    cleanup: async () => {
      await queue.close();
    },
  };
});

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.runIf(Boolean(process.env.REDIS_URL))('Dual-Backend Queue FSM Contract (Real Redis)', () => {
  registerQueueFsmDualBackendContract('redis', async () => {
    const client = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
    const keyPrefix = `twin_q_fsm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}:`;
    const queue = new DistributedBullMQAdapter<ContractJobPayload, string>('contract-q', {
      redisClient: client,
      keyPrefix,
    });
    return {
      queue,
      cleanup: async () => {
        await queue.close();
        const cleanupClient = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
        const keys = await cleanupClient.keys(`${keyPrefix}*`);
        if (keys.length > 0) await cleanupClient.del(...keys);
        await cleanupClient.quit().catch(() => undefined);
      },
    };
  });
});
