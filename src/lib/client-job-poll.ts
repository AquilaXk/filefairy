'use client';

import { fetchJsonSafe, isAbortError, reportClientFetchError } from './client-fetch';
import { PollTimeoutError, pollUntil } from './http/fetch-json';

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

  try {
    await pollUntil<void>(
      async () => {
        try {
          const res = await fetchJsonSafe<Record<string, unknown>>(
            `/api/v1/jobs/${encodeURIComponent(jobId)}`,
            { signal }
          );
          if (signal.aborted) return { done: true, value: undefined };
          if (!res.ok || !res.data) {
            onSettled({ outcome: 'http_error', httpStatus: res.status, body: res.data });
            return { done: true, value: undefined };
          }
          const jobStatus = typeof res.data.status === 'string' ? res.data.status : 'waiting';
          if (jobStatus === 'completed') {
            onSettled({ outcome: 'completed', status: jobStatus, body: res.data });
            return { done: true, value: undefined };
          }
          if (jobStatus === 'failed' || jobStatus === 'cancelled') {
            onSettled({ outcome: 'failed', status: jobStatus, body: res.data });
            return { done: true, value: undefined };
          }
          onUpdate({ status: jobStatus, body: res.data });
          return { done: false };
        } catch (error) {
          if (!reportClientFetchError(errorLabel, error)) {
            return { done: true, value: undefined };
          }
          return { done: false };
        }
      },
      {
        signal,
        intervalMs,
        maxAttempts,
        delayBeforeFirst: true,
      }
    );
  } catch (error) {
    if (error instanceof PollTimeoutError && !signal.aborted) {
      onSettled({ outcome: 'timeout' });
      return;
    }
    if (signal.aborted || isAbortError(error)) return;
    throw error;
  }
}
