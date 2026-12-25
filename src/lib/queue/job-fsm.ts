import crypto from 'node:crypto';
import {
  CANCELLABLE_JOB_STATES,
  TERMINAL_JOB_STATES,
  type JobOptions,
  type JobState,
} from './bullmq-constants';
import { ownerOf } from './stored-job';

/** Keyset pagination boundary in `(createdAt DESC, id DESC)` order. */
export interface JobListKeysetCursor {
  createdAt: number;
  id: string;
}

/**
 * Shared filter options for per-user job listings across in-memory and Redis queue engines.
 */
export interface UserJobsFilterOptions {
  excludeGraphNodes?: boolean;
  summaryOnly?: boolean;
  before?: JobListKeysetCursor;
  tag?: string;
}

export interface RetryDecision {
  shouldRetry: boolean;
  delayMs: number;
}

/** Whether `state` is a terminal job state (`completed`, `failed`, `cancelled`). */
export function isJobTerminalState(state: JobState): boolean {
  return TERMINAL_JOB_STATES.has(state);
}

/** Whether a job in `state` may transition to `cancelled`. */
export function isJobCancellableState(state: JobState): boolean {
  return CANCELLABLE_JOB_STATES.has(state);
}

/** Whether a job in `state` may be requeued after an active attempt failure. */
export function canRequeueJobState(state: JobState): boolean {
  return state === 'active';
}

/** Resolves the initial state of a newly added job from its requested delay. */
export function resolveInitialJobState(delayMs?: number): 'delayed' | 'waiting' {
  return typeof delayMs === 'number' && delayMs > 0 ? 'delayed' : 'waiting';
}

/** Normalizes a finite progress update to an integer in `[0, 100]`, or null when invalid. */
export function normalizeJobProgress(progress: number): number | null {
  if (!Number.isFinite(progress)) return null;
  return Math.max(0, Math.min(100, Math.round(progress)));
}

/** Computes exponential retry backoff with full jitter clamped to `[minFloor, maxDelayMs]`. */
export function calculateBackoffWithJitter(
  attempt: number,
  baseDelayMs: number = 1000,
  maxDelayMs: number = 30000
): number {
  const capped = Math.min(baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)), maxDelayMs);
  const minFloor = Math.max(10, Math.floor(baseDelayMs * 0.25));
  return capped <= minFloor ? capped : Math.min(capped, crypto.randomInt(minFloor, capped + 1));
}

/** Pure retry/backoff decision for a failed job attempt. */
export function evaluateJobRetry(
  attemptsMade: number,
  opts: Pick<JobOptions, 'attempts' | 'backoff'>,
  retryable: boolean
): RetryDecision {
  const maxAttempts = opts.attempts || 1;
  if (!retryable || attemptsMade >= maxAttempts) {
    return { shouldRetry: false, delayMs: 0 };
  }
  const backoffCfg = opts.backoff || { type: 'exponential', delay: 1000 };
  const delayMs =
    backoffCfg.type === 'exponential'
      ? calculateBackoffWithJitter(attemptsMade, backoffCfg.delay)
      : backoffCfg.delay;
  return { shouldRetry: true, delayMs };
}

/**
 * Whether a terminally failed job belongs in the Dead Letter Queue.
 * Deterministic 4xx client rejections are excluded; exhausted retryable or 5xx/unclassified failures enter the DLQ.
 */
export function shouldMoveFailedJobToDlq(failure: { retryable: boolean; status?: number }): boolean {
  const isDeterministicClientRejection =
    !failure.retryable && failure.status !== undefined && failure.status >= 400 && failure.status < 500;
  return !isDeterministicClientRejection;
}

/** Whether a job payload belongs to a DAG graph node. */
export function isGraphNodeJob(job: { data?: unknown }): boolean {
  return Boolean((job.data as { graphId?: unknown } | undefined)?.graphId);
}

/**
 * Shared filter predicate for `getJobsByUser` / `countJobsByUser` across in-memory and Redis engines.
 */
export function matchesUserJobFilter(
  job: { id: string; state: JobState; timestamp: number; data?: unknown },
  userId: string,
  validStates: ReadonlySet<JobState> | null,
  options: UserJobsFilterOptions = {}
): boolean {
  const data = job.data as { userId?: unknown; transientSyncWait?: unknown; tag?: unknown } | undefined;
  if (ownerOf(data) !== userId) return false;
  if (validStates && !validStates.has(job.state)) return false;
  if (options.excludeGraphNodes === true && isGraphNodeJob(job)) return false;
  if (data?.transientSyncWait) return false;
  if (options.tag !== undefined && data?.tag !== options.tag) return false;
  if (options.before) {
    if (job.timestamp > options.before.createdAt) return false;
    if (job.timestamp === options.before.createdAt && job.id >= options.before.id) return false;
  }
  return true;
}

/** Descending `(timestamp DESC, id DESC)` comparator for user job listings. */
export function compareJobsDesc(
  a: { timestamp: number; id: string },
  b: { timestamp: number; id: string }
): number {
  const dt = (b.timestamp || 0) - (a.timestamp || 0);
  if (dt !== 0) return dt;
  if (b.id > a.id) return 1;
  if (b.id < a.id) return -1;
  return 0;
}
