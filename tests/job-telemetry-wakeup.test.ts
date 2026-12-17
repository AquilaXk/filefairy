import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { IQueueEngine } from '../src/lib/queue/bullmq-engine';
import {
  createJobTelemetryWakeup,
  type JobTelemetryEvent,
} from '../src/lib/queue/job-telemetry';

function fakeQueue(): EventEmitter & IQueueEngine<unknown, unknown> {
  return new EventEmitter() as EventEmitter & IQueueEngine<unknown, unknown>;
}

describe('createJobTelemetryWakeup', () => {
  it('wakes the next wait immediately when a terminal event arrived before waiting, then clears the pending wake', async () => {
    vi.useFakeTimers();
    try {
      const queue = fakeQueue();
      const jobId = 'job_terminal_before_wait';
      const wakeup = createJobTelemetryWakeup(queue, jobId);
      const terminalEvent: JobTelemetryEvent = {
        event: 'completed',
        data: { jobId, progress: 100, state: 'completed' },
      };
      queue.emit(`telemetry:${jobId}`, terminalEvent);

      const firstController = new AbortController();
      let firstResolved = false;
      const firstWait = wakeup.waitForChange(60_000, firstController.signal).then(() => {
        firstResolved = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(firstResolved).toBe(true);
      await firstWait;

      const secondController = new AbortController();
      let secondResolved = false;
      const secondWait = wakeup.waitForChange(60_000, secondController.signal).then(() => {
        secondResolved = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(secondResolved).toBe(false);
      secondController.abort();
      await secondWait;
      expect(secondResolved).toBe(true);
      wakeup.unsubscribe();
      expect(queue.listenerCount(`telemetry:${jobId}`)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves immediately for an already-aborted signal and ignores non-terminal progress events', async () => {
    const queue = fakeQueue();
    const jobId = 'job_aborted_waiter';
    const wakeup = createJobTelemetryWakeup(queue, jobId);
    const abortedController = new AbortController();
    abortedController.abort();
    await expect(wakeup.waitForChange(60_000, abortedController.signal)).resolves.toBeUndefined();

    const progress: JobTelemetryEvent = {
      event: 'progress',
      data: { jobId, progress: 50, state: 'active' },
    };
    queue.emit(`telemetry:${jobId}`, progress);
    const liveController = new AbortController();
    const waiting = wakeup.waitForChange(60_000, liveController.signal);
    let resolvedWhileWaiting = false;
    void waiting.then(() => {
      resolvedWhileWaiting = true;
    });
    await Promise.resolve();
    expect(resolvedWhileWaiting).toBe(false);
    liveController.abort(new Error('done waiting'));
    await waiting;
    expect(resolvedWhileWaiting).toBe(true);
    wakeup.unsubscribe();
  });
});
