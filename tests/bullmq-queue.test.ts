import { describe, it, expect } from 'vitest';
import { Queue, Worker } from '../src/lib/queue/bullmq-engine';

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
