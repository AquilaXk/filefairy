'use client';

import { fetchJsonSafe, reportClientFetchError } from './client-fetch';

export interface PollJobStatusOptions {
  jobId: string;
  intervalMs?: number;
  maxAttempts?: number;
  signal: AbortSignal;
  onUpdate: (payload: { status: string; body: Record<string, unknown> }) => void;
  onSettled: (payload: {
    outcome: 'completed' | 'failed' | 'timeout' | 'http_error';
    status?: string;
    httpStatus?: number;
    body?: Record<string, unknown> | null;
  }) => void;
  errorLabel?: string;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Polls `GET /api/v1/jobs/{jobId}` sequentially (preventing overlapping in-flight fetches) until
 * the job reaches `completed`, `failed`, or `cancelled`, hits an HTTP error, reaches `maxAttempts`,
 * or `signal` is aborted.
 */
export async function pollJobUntilSettled(options: PollJobStatusOptions): Promise<void> {
  const {
    jobId,
    intervalMs = 1000,
    maxAttempts = 60,
    signal,
    onUpdate,
    onSettled,
    errorLabel = 'Polling job status failed',
  } = options;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const continued = await sleepAbortable(intervalMs, signal);
    if (!continued || signal.aborted) return;

    try {
      const res = await fetchJsonSafe<Record<string, unknown>>(
        `/api/v1/jobs/${encodeURIComponent(jobId)}`,
        { signal }
      );
      if (signal.aborted) return;
      if (!res.ok || !res.data) {
        onSettled({ outcome: 'http_error', httpStatus: res.status, body: res.data });
        return;
      }
      const jobStatus = typeof res.data.status === 'string' ? res.data.status : 'waiting';
      if (jobStatus === 'completed') {
        onSettled({ outcome: 'completed', status: jobStatus, body: res.data });
        return;
      }
      if (jobStatus === 'failed' || jobStatus === 'cancelled') {
        onSettled({ outcome: 'failed', status: jobStatus, body: res.data });
        return;
      }
      onUpdate({ status: jobStatus, body: res.data });
    } catch (error) {
      if (!reportClientFetchError(errorLabel, error)) return;
    }
  }

  if (!signal.aborted) {
    onSettled({ outcome: 'timeout' });
  }
}
