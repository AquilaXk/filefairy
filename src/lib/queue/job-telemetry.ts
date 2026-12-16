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

/**
 * Wakes a waiter on the terminal telemetry events of `jobId`. Subscribe before reading the job state, so a terminal
 * event emitted while that read is in flight still wakes the next wait.
 */
export function createJobTelemetryWakeup<T = unknown, R = unknown>(
  queue: IQueueEngine<T, R>,
  jobId: string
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
  const unsubscribe = subscribeToJobTelemetry(queue, jobId, (event) => {
    if (TERMINAL_TELEMETRY_EVENTS.has(event.event)) notify();
  });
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

/**
 * Subscribes to real-time job events for Server-Sent Events (SSE) telemetry.
 * Returns an unsubscription function.
 */
export function subscribeToJobTelemetry<T = unknown, R = unknown>(
  queue: IQueueEngine<T, R>,
  jobId: string,
  onEvent: (event: JobTelemetryEvent) => void
): () => void {
  const onProgress = (job: Job<T, R>, progress: number) => {
    if (job.id === jobId) {
      onEvent({ event: 'progress', data: { jobId, progress, state: job.state } });
    }
  };
  const onCompleted = (job: Job<T, R>, result: unknown) => {
    if (job.id === jobId) {
      onEvent({ event: 'completed', data: { jobId, progress: 100, state: 'completed', result } });
    }
  };
  const onFailed = (job: Job<T, R>) => {
    if (job.id === jobId) {
      onEvent({
        event: 'failed',
        data: {
          jobId,
          state: 'failed',
          error: job.failedReason,
          failedCode: job.failedCode,
          failedStatus: job.failedStatus,
          failedRefusalCode: job.failedRefusalCode,
        },
      });
    }
  };
  const onCancelled = (job: Job<T, R>) => {
    if (job.id === jobId) {
      onEvent({ event: 'cancelled', data: { jobId, state: 'cancelled', error: job.failedReason } });
    }
  };

  const onTelemetry = (e: JobTelemetryEvent) => {
    onEvent(e);
  };

  queue.on('progress', onProgress);
  queue.on('completed', onCompleted);
  queue.on('failed', onFailed);
  queue.on('cancelled', onCancelled);
  queue.on?.(`telemetry:${jobId}`, onTelemetry);

  return () => {
    queue.off('progress', onProgress);
    queue.off('completed', onCompleted);
    queue.off('failed', onFailed);
    queue.off('cancelled', onCancelled);
    queue.off?.(`telemetry:${jobId}`, onTelemetry);
  };
}
