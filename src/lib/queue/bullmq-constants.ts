import crypto from 'node:crypto';
import type { KeepJobs } from './ended-jobs';
import { JobTimeoutError } from '../types';

export type { KeepJobs } from './ended-jobs';

export interface JobOptions {
  jobId?: string;
  priority?: number;
  delay?: number;
  attempts?: number;
  backoff?: {
    type: 'fixed' | 'exponential';
    delay: number;
  };
  removeOnComplete?: boolean | number | KeepJobs;
  removeOnFail?: boolean | number | KeepJobs;
  /**
   * Keys of `data` that the stored job and its dead letter drop once the job is completed, failed or cancelled: an inline
   * input or a secret that only a running attempt needs. The attempt and the listeners of its end keep them in memory.
   * Redis mode only: the in-process queue shares one job object with its worker and listeners.
   */
  removeDataOnFinish?: readonly string[];
  /** Wall-clock limit of one attempt in milliseconds. */
  timeout?: number;
  /**
   * Absolute time the job must be finished by. The worker sets it when the first attempt starts (start plus
   * `timeout`, the time spent waiting in the queue does not count) unless the producer set an earlier one, and a
   * retry or a requeue after a stall runs with `min(timeout, deadlineAt - now)`: it fails at once when that is not
   * positive. A job therefore never runs longer than its deadline across attempts.
   */
  deadlineAt?: number;
  /**
   * Record the `job.created` webhook of the job in the same atomic step that stores it, so a process that dies after the
   * job is stored still leaves the event to the outbox relay. Not stored with the job. Redis mode writes the record in
   * `ADD_JOB_LUA_SCRIPT`; the in-process queue writes it to the memory outbox. The job data supplies the target and the sealed secret.
   */
  recordCreatedWebhook?: boolean;
}

export type JobState = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'cancelled';

export type JobCounts = Record<JobState, number>;

/** States from which a job can still be cancelled. */
export const CANCELLABLE_JOB_STATES: ReadonlySet<JobState> = new Set<JobState>(['waiting', 'delayed', 'active']);

/** States a job never leaves. */
export const TERMINAL_JOB_STATES: ReadonlySet<JobState> = new Set<JobState>(['completed', 'failed', 'cancelled']);

/** Redis mode: how often a worker refreshes the heartbeat of each job it is running. */
export const HEARTBEAT_INTERVAL_MS = 5000;

/** Redis mode: heartbeat key TTL. An active job whose heartbeat expired is treated as stalled. */
export const STALL_TIMEOUT_MS = 30000;

/** Redis mode: how often a worker sweeps the active set for stalled jobs. */
export const STALLED_SWEEP_INTERVAL_MS = 15000;

export const STALLED_JOB_FAILURE_REASON = 'Job stalled: worker heartbeat lost';

/** Redis mode: tries to record a completion before leaving the job to the stalled sweep. */
export const COMPLETION_COMMIT_MAX_ATTEMPTS = 3;

/** Redis mode: wait before the first completion retry; it doubles for every further retry. */
export const COMPLETION_COMMIT_RETRY_BASE_DELAY_MS = 100;

/** Abort reason for an attempt whose job was cancelled. Cancelled jobs never retry. */
export class JobCancelledError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'AbortError';
  }
}

/** Abort reason for an attempt that exceeded `JobOptions.timeout`. A typed 504 failure that is not retried. */
export { JobTimeoutError };

/** Abort reason for an attempt that lost its job to another attempt (Redis mode, after stall recovery). */
export class JobOwnershipLostError extends Error {
  constructor(jobId: string) {
    super(`Attempt no longer owns job ${jobId}: another attempt took it over after a stall`);
    this.name = 'OwnershipLostError';
  }
}

/** Random bytes in a job id (128 bits); ids of anonymous jobs act as capability URLs. */
const JOB_ID_RANDOM_BYTES = 16;

/** New queue job ID; graph job IDs use the same format. */
export function generateJobId(): string {
  return `job_${Date.now()}_${crypto.randomBytes(JOB_ID_RANDOM_BYTES).toString('hex')}`;
}

/** Random bytes in a Redis attempt token, which fences writes from stale attempts. */
export const ATTEMPT_TOKEN_BYTES = 16;

/** Maximum log lines retained per job in memory and in Redis (<jobKey>:logs LIST). */
export const MAX_JOB_LOGS = 1000;
