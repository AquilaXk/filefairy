import type { IQueueEngine, Job } from './bullmq-engine';
import type { ConversionRefusalCode } from '../refusal-codes';

export interface JobTelemetryEvent {
  event: 'progress' | 'completed' | 'failed' | 'cancelled' | 'log';
  data: unknown;
}

/** Normalizes failure classification fields carried on queue Pub/Sub and telemetry payloads. */
export function failedTelemetryFieldsFromPayload(payload: Record<string, unknown>): {
  failedCode: string | undefined;
  failedStatus: number | undefined;
  failedRefusalCode: ConversionRefusalCode | undefined;
} {
  const rawStatus = payload.failedStatus;
  const hasNumericStatus =
    (typeof rawStatus === 'number' || (typeof rawStatus === 'string' && rawStatus.trim() !== '')) &&
    Number.isFinite(Number(rawStatus));
  return {
    failedCode: typeof payload.failedCode === 'string' ? payload.failedCode : undefined,
    failedStatus: hasNumericStatus ? Number(rawStatus) : undefined,
    failedRefusalCode:
      typeof payload.failedRefusalCode === 'string'
        ? (payload.failedRefusalCode as ConversionRefusalCode)
        : undefined,
  };
}

/** Telemetry events after which a job emits nothing more. */
export const TERMINAL_TELEMETRY_EVENTS: ReadonlySet<JobTelemetryEvent['event']> = new Set<JobTelemetryEvent['event']>([
  'completed',
  'failed',
  'cancelled',
]);

export interface JobTelemetryWakeup {
  waitForChange(ms: number, signal: AbortSignal): Promise<void>;
  unsubscribe(): void;
}

export interface GraphEventSubscriber {
  subscribeToGraphEvents?(graphId: string, cb: (event: { graphId: string; status: string }) => void): () => void;
}

/**
 * Wakes a waiter on the terminal telemetry events of `jobId` (and optionally graph terminal events).
 * Subscribe before reading the job state, so a terminal event emitted while that read is in flight
 * still wakes the next wait.
 */
export function createJobTelemetryWakeup<T = unknown, R = unknown>(
  queue: IQueueEngine<T, R>,
  jobId: string,
  graphEvents?: GraphEventSubscriber
): JobTelemetryWakeup {
  let pendingWake = false;
  let wake: (() => void) | null = null;
  const notify = (): void => {
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve();
      return;
    }
    pendingWake = true;
  };
  const unsubscribeQueue = subscribeToJobTelemetry(queue, jobId, (event) => {
    if (TERMINAL_TELEMETRY_EVENTS.has(event.event)) notify();
  });
  const unsubscribeGraph =
    typeof graphEvents?.subscribeToGraphEvents === 'function'
      ? graphEvents.subscribeToGraphEvents(jobId, () => {
          notify();
        })
      : undefined;
  let unsubscribed = false;
  const unsubscribe = (): void => {
    if (unsubscribed) return;
    unsubscribed = true;
    unsubscribeQueue();
    unsubscribeGraph?.();
  };
  const waitForChange = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    if (pendingWake) {
      pendingWake = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        if (wake === finish) wake = null;
        resolve();
      };
      timer = setTimeout(finish, ms);
      wake = finish;
      signal.addEventListener('abort', finish, { once: true });
    });
  };
  return { waitForChange, unsubscribe };
}

type TelemetryListener = (event: JobTelemetryEvent) => void;

interface QueueTelemetryRouter {
  readonly byJobId: Map<string, Set<TelemetryListener>>;
  readonly telemetryHandlers: Map<string, (e: JobTelemetryEvent) => void>;
  attached: boolean;
  readonly onProgress: (job: Job<unknown, unknown>, progress: number) => void;
  readonly onCompleted: (job: Job<unknown, unknown>, result: unknown) => void;
  readonly onFailed: (job: Job<unknown, unknown>) => void;
  readonly onCancelled: (job: Job<unknown, unknown>) => void;
}

const queueTelemetryRouters = new WeakMap<object, QueueTelemetryRouter>();

function dispatchJobEvent(router: QueueTelemetryRouter, jobId: string | undefined, event: JobTelemetryEvent): void {
  if (!jobId) return;
  const listeners = router.byJobId.get(jobId);
  if (!listeners || listeners.size === 0) return;
  // Snapshot so callbacks that unsubscribe synchronously during delivery never skip siblings.
  for (const listener of [...listeners]) {
    listener(event);
  }
}

function getOrCreateTelemetryRouter(queue: IQueueEngine<unknown, unknown>): QueueTelemetryRouter {
  let router = queueTelemetryRouters.get(queue);
  if (router) return router;

  router = {
    byJobId: new Map(),
    telemetryHandlers: new Map(),
    attached: false,
    onProgress: (job, progress) => {
      if (!job?.id) return;
      dispatchJobEvent(router!, job.id, {
        event: 'progress',
        data: { jobId: job.id, progress, state: job.state },
      });
    },
    onCompleted: (job, result) => {
      if (!job?.id) return;
      dispatchJobEvent(router!, job.id, {
        event: 'completed',
        data: { jobId: job.id, progress: 100, state: 'completed', result },
      });
    },
    onFailed: (job) => {
      if (!job?.id) return;
      dispatchJobEvent(router!, job.id, {
        event: 'failed',
        data: {
          jobId: job.id,
          state: 'failed',
          error: job.failedReason,
          failedCode: job.failedCode,
          failedStatus: job.failedStatus,
          failedRefusalCode: job.failedRefusalCode,
        },
      });
    },
    onCancelled: (job) => {
      if (!job?.id) return;
      dispatchJobEvent(router!, job.id, {
        event: 'cancelled',
        data: { jobId: job.id, state: 'cancelled', error: job.failedReason },
      });
    },
  };
  queueTelemetryRouters.set(queue, router);
  return router;
}

function attachQueueGlobalListeners(queue: IQueueEngine<unknown, unknown>, router: QueueTelemetryRouter): void {
  if (router.attached) return;
  queue.on('progress', router.onProgress);
  queue.on('completed', router.onCompleted);
  queue.on('failed', router.onFailed);
  queue.on('cancelled', router.onCancelled);
  router.attached = true;
}

function detachQueueGlobalListeners(queue: IQueueEngine<unknown, unknown>, router: QueueTelemetryRouter): void {
  if (!router.attached) return;
  queue.off('progress', router.onProgress);
  queue.off('completed', router.onCompleted);
  queue.off('failed', router.onFailed);
  queue.off('cancelled', router.onCancelled);
  router.attached = false;
}

/**
 * Subscribes to real-time job events for Server-Sent Events (SSE) telemetry.
 * Multiplexes queue-wide listeners through one O(1) `jobId` routing table per queue instance.
 * Returns an idempotent unsubscription function.
 */
export function subscribeToJobTelemetry<T = unknown, R = unknown>(
  queue: IQueueEngine<T, R>,
  jobId: string,
  onEvent: (event: JobTelemetryEvent) => void
): () => void {
  const genericQueue = queue as unknown as IQueueEngine<unknown, unknown>;
  const router = getOrCreateTelemetryRouter(genericQueue);
  attachQueueGlobalListeners(genericQueue, router);

  let listeners = router.byJobId.get(jobId);
  if (!listeners) {
    listeners = new Set();
    router.byJobId.set(jobId, listeners);
    const onTelemetry = (e: JobTelemetryEvent) => {
      dispatchJobEvent(router, jobId, e);
    };
    router.telemetryHandlers.set(jobId, onTelemetry);
    genericQueue.on?.(`telemetry:${jobId}`, onTelemetry);
  }
  listeners.add(onEvent);

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = router.byJobId.get(jobId);
    if (!current) return;
    current.delete(onEvent);
    if (current.size === 0) {
      router.byJobId.delete(jobId);
      const onTelemetry = router.telemetryHandlers.get(jobId);
      if (onTelemetry) {
        router.telemetryHandlers.delete(jobId);
        genericQueue.off?.(`telemetry:${jobId}`, onTelemetry);
      }
    }
    if (router.byJobId.size === 0) {
      detachQueueGlobalListeners(genericQueue, router);
    }
  };
}
