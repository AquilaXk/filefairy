import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import type { IQueueEngine } from '../src/lib/queue/bullmq-engine';
import {
  createJobTelemetryWakeup,
  type JobTelemetryEvent,
} from '../src/lib/queue/job-telemetry';
import { SharedQueueRedisHub } from '../src/lib/queue/shared-redis-hub';
import { InMemoryGraphScheduler } from '../src/lib/queue/graph/in-memory-scheduler';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';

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

  it('wakes immediately on InMemoryGraphScheduler terminal events (both pre-wait pendingWake and mid-wait)', async () => {
    vi.useFakeTimers();
    try {
      const queue = fakeQueue();
      const scheduler = new InMemoryGraphScheduler();

      // Case 1: graph finishes BEFORE waitForChange is called -> pendingWake resolves immediately
      const gid1 = 'graph_wake_pre';
      await scheduler.initGraph(gid1, sealGraph(gid1, {
        failurePolicy: 'fail_fast',
        nodes: { a: { op: 'import.upload', storageKey: 'in.bin' } },
      }));
      const wakeup1 = createJobTelemetryWakeup(queue, gid1, scheduler);
      await scheduler.onNodeCompleted(gid1, 'a', ['in.bin'], 0);

      let resolved1 = false;
      const wait1 = wakeup1.waitForChange(60_000, new AbortController().signal).then(() => {
        resolved1 = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(resolved1).toBe(true);
      await wait1;
      wakeup1.unsubscribe();

      // Case 2: graph finishes MID-WAIT -> resolves immediately without waiting for timeout
      const gid2 = 'graph_wake_mid';
      await scheduler.initGraph(gid2, sealGraph(gid2, {
        failurePolicy: 'fail_fast',
        nodes: { a: { op: 'import.upload', storageKey: 'in.bin' } },
      }));
      const wakeup2 = createJobTelemetryWakeup(queue, gid2, scheduler);
      let resolved2 = false;
      const wait2 = wakeup2.waitForChange(60_000, new AbortController().signal).then(() => {
        resolved2 = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(resolved2).toBe(false);

      await scheduler.onNodeFailed(gid2, 'a', 'failed mid-wait');
      await vi.advanceTimersByTimeAsync(0);
      expect(resolved2).toBe(true);
      await wait2;
      wakeup2.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SharedQueueRedisHub.subscribeGraphEvent', () => {
  it('reuses the single Pub/Sub socket with 0 extra duplicates, routes in O(1) by graphId, and cleanly detaches when empty', async () => {
    const subEmitter = new EventEmitter();
    const subscribedChannels = new Set<string>();
    const unsubscribedChannels: string[] = [];
    const subClient = Object.assign(subEmitter, {
      status: 'ready',
      subscribe: vi.fn(async (...channels: string[]) => {
        for (const ch of channels) subscribedChannels.add(ch);
        return subscribedChannels.size;
      }),
      unsubscribe: vi.fn(async (...channels: string[]) => {
        for (const ch of channels) {
          subscribedChannels.delete(ch);
          unsubscribedChannels.push(ch);
        }
        return subscribedChannels.size;
      }),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(),
    });

    const duplicate = vi.fn(() => subClient);
    const cmdClient = Object.assign(new EventEmitter(), {
      status: 'ready',
      setMaxListeners: vi.fn(),
      connect: vi.fn(async () => undefined),
      duplicate,
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(),
    });

    const hub = new SharedQueueRedisHub(() => cmdClient as unknown as Redis);

    // Queue adapter already holds the shared handle and subscriber socket
    const queueHandle = hub.acquire();
    queueHandle.subscribe('bull:conversion:events', () => undefined);
    expect(duplicate).toHaveBeenCalledTimes(1);

    const eventsA: Array<{ graphId: string; status: string }> = [];
    const eventsB: Array<{ graphId: string; status: string }> = [];
    const unsubA = hub.subscribeGraphEvent('bull:graph:events', 'g_A', (e) => eventsA.push(e));
    const unsubB = hub.subscribeGraphEvent('bull:graph:events', 'g_B', (e) => eventsB.push(e));

    // Zero extra duplicate() TCP connections!
    expect(duplicate).toHaveBeenCalledTimes(1);
    expect(subscribedChannels.has('bull:graph:events')).toBe(true);

    // Malformed payloads are ignored safely; O(1) routing delivers only to the matching graphId
    subEmitter.emit('message', 'bull:graph:events', 'not-json');
    subEmitter.emit('message', 'bull:graph:events', JSON.stringify({ graphId: 'g_A', status: 'completed' }));
    subEmitter.emit('message', 'bull:graph:events', JSON.stringify({ graphId: 'g_other', status: 'failed' }));

    expect(eventsA).toEqual([{ graphId: 'g_A', status: 'completed' }]);
    expect(eventsB).toEqual([]);

    // Unsubscribing one graphId keeps the channel subscribed for remaining graphId
    unsubA();
    unsubA(); // idempotent
    expect(subscribedChannels.has('bull:graph:events')).toBe(true);

    // Unsubscribing the last graphId unsubscribes the channel cleanly while keeping the queue handle alive
    unsubB();
    expect(unsubscribedChannels).toContain('bull:graph:events');
    expect(cmdClient.quit).not.toHaveBeenCalled();

    await queueHandle.release();
    expect(cmdClient.quit).toHaveBeenCalledTimes(1);
  });
});
