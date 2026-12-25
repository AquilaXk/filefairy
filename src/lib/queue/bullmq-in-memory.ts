import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { redactForOutput, redactText } from '../security/redact';
import { maskFailure, maskServerText } from '../security/server-paths';
import { refusalCodeOf, type ConversionRefusalCode } from '../refusal-codes';
import { classifyJobFailure } from './job-failure';
import { type DeadLetterMigration } from './dead-letters';
import { ownerOf, type JobWaitSnapshot } from './stored-job';
import {
  buildAddedJobCreatedRecord,
  buildJobWebhookRecord,
  drainMemoryWebhookOutbox,
  markJobWebhookOutboxRecorded,
  recordMemoryWebhookOutbox,
  type WebhookJobSourceData,
} from '../api-keys/webhook-outbox';
import { tenantActiveLimitFor } from './tenant-fairness';
import { dropEndedData, finishedData, keepJobsOf, type KeepJobs } from './ended-jobs';
import {
  ATTEMPT_TOKEN_BYTES,
  CANCELLABLE_JOB_STATES,
  COMPLETION_COMMIT_MAX_ATTEMPTS,
  COMPLETION_COMMIT_RETRY_BASE_DELAY_MS,
  generateJobId,
  JobCancelledError,
  JobOwnershipLostError,
  JobTimeoutError,
  MAX_JOB_LOGS,
  STALL_TIMEOUT_MS,
  STALLED_JOB_FAILURE_REASON,
  STALLED_SWEEP_INTERVAL_MS,
  TERMINAL_JOB_STATES,
  type JobCounts,
  type JobOptions,
  type JobState,
} from './bullmq-constants';
export class Job<T = unknown, R = unknown> {
  id: string;
  name: string;
  data: T;
  opts: JobOptions;
  progress: number = 0;
  returnvalue?: R;
  failedReason?: string;
  /** Error class name of a typed failure (for example `InputPixelLimitError`). */
  failedCode?: string;
  /** HTTP status the same failure answers on the synchronous API (for example 413). */
  failedStatus?: number;
  /** The `refusalCode` of the failure's error class (for example `input_over_limit`), which the interface words. */
  failedRefusalCode?: ConversionRefusalCode;
  stacktrace: string[] = [];
  timestamp: number;
  processedOn?: number;
  finishedOn?: number;
  attemptsMade: number = 0;
  state: JobState = 'waiting';
  logs: string[] = [];

  /**
   * @internal Redis mode: token of the attempt that popped this job. Completion, failure, requeue,
   * heartbeat, and progress writes are accepted only while the job hash still holds this token.
   */
  _attemptToken?: string;

  /** @internal Lifecycle webhook events whose outbox record the queue already stored. */
  _webhookOutboxEvents?: Set<string>;

  private emitter: EventEmitter;
  private onUpdateHook?: (job: Job<T, R>) => Promise<void> | void;
  private onLogHook?: (job: Job<T, R>, entry: string) => Promise<void> | void;

  /**
   * Abort controller of the current processing attempt. The worker replaces it when each attempt
   * starts (`_beginAttempt`), so a timeout that aborted one attempt does not leak into its retry.
   */
  private attemptController = new AbortController();

  /**
   * Aborts when the job is cancelled or the current attempt exceeds `opts.timeout`. Each attempt has
   * its own signal; processors should read it once when the attempt starts and keep that reference.
   */
  get signal(): AbortSignal {
    return this.attemptController.signal;
  }

  constructor(
    id: string,
    name: string,
    data: T,
    opts: JobOptions = {},
    emitter: EventEmitter,
    hooks?:
      | ((job: Job<T, R>) => Promise<void> | void)
      | {
          onUpdate?: (job: Job<T, R>) => Promise<void> | void;
          onLog?: (job: Job<T, R>, entry: string) => Promise<void> | void;
        }
  ) {
    this.id = id;
    this.name = name;
    this.data = data;
    this.opts = {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      ...opts,
    };
    this.timestamp = Date.now();
    this.emitter = emitter;
    if (typeof hooks === 'function') {
      this.onUpdateHook = hooks;
    } else if (hooks) {
      this.onUpdateHook = hooks.onUpdate;
      this.onLogHook = hooks.onLog;
    }
    if (this.opts.delay && this.opts.delay > 0) {
      this.state = 'delayed';
    }
  }

  async updateProgress(progress: number): Promise<void> {
    if (this.signal?.aborted || TERMINAL_JOB_STATES.has(this.state) || !Number.isFinite(progress)) return;
    const next = Math.max(0, Math.min(100, Math.round(progress)));
    if (next === this.progress) return;
    this.progress = next;
    this.emitter.emit('progress', this, this.progress);
    if (this.onUpdateHook && !this.signal?.aborted && !TERMINAL_JOB_STATES.has(this.state)) {
      try { await this.onUpdateHook(this); } catch {}
    }
  }

  async log(row: string): Promise<void> {
    const entry = `[${new Date().toISOString()}] ${maskServerText(row)}`;
    this.logs.push(entry);
    if (this.logs.length > MAX_JOB_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_JOB_LOGS);
    }
    if (this.onLogHook) {
      try {
        await this.onLogHook(this, entry);
      } catch {}
    } else if (this.onUpdateHook) {
      try {
        await this.onUpdateHook(this);
      } catch {}
    }
  }

  getState(): JobState {
    return this.state;
  }

  /** True once the job was cancelled, either in this process or through the attempt's signal. */
  isCancelled(): boolean {
    return this.state === 'cancelled' || this.signal.reason instanceof JobCancelledError;
  }

  /** True once another attempt took this job over, so this attempt must not record anything. */
  hasLostOwnership(): boolean {
    return this.signal.reason instanceof JobOwnershipLostError;
  }

  /** @internal Starts a processing attempt with a fresh abort signal. Called by the worker. */
  _beginAttempt(): void {
    this.attemptController = new AbortController();
  }

  /** @internal Aborts the current attempt. The first reason wins. */
  _abortAttempt(reason: JobCancelledError | JobTimeoutError | JobOwnershipLostError): void {
    if (!this.attemptController.signal.aborted) {
      this.attemptController.abort(reason);
    }
  }
}

export interface DlqEntry<T = unknown> {
  jobId: string;
  name: string;
  data: T;
  failedReason: string;
  attemptsMade: number;
  timestamp: number;
  stacktrace: string[];
}

let lastPriorityTime = 0;

/** A waiting score is `priorityRank * PRIORITY_SCORE_BAND + time in the band`: each priority rank owns one band (`<= MAX_PRIORITY_RANK` fits `Number.MAX_SAFE_INTEGER`). */
export const PRIORITY_SCORE_BAND = 1e12;
export const MAX_PRIORITY_RANK = 8191;
/** Most priority ranks `oldestWaitingSince` reads; the tiers use a handful. */
export const MAX_WAITING_BANDS = 16;

export function getMonotonicPriorityTimestamp(): number {
  const now = Date.now();
  lastPriorityTime = now > lastPriorityTime ? now : lastPriorityTime + 1;
  return lastPriorityTime;
}

/** Calculates priority score `priorityRank * 1e12 + (timestamp % 1e12)` (priority 1 > 2 > default 1000, strict FIFO per rank). */
export function calculateJobPriorityScore(priority?: number, timestamp?: number): number {
  const ts = typeof timestamp === 'number' ? timestamp : getMonotonicPriorityTimestamp();
  return priorityRankOf(priority) * PRIORITY_SCORE_BAND + (ts % PRIORITY_SCORE_BAND);
}

/** The band of a job in the waiting order: its priority, clamped to `1..MAX_PRIORITY_RANK` (1000 when it has none). */
export function priorityRankOf(priority?: number): number {
  const valid = typeof priority === 'number' && Number.isFinite(priority) && priority > 0;
  return valid ? Math.max(1, Math.min(MAX_PRIORITY_RANK, Math.floor(priority))) : 1000;
}

/** What a pop leaves out. */
export interface PopOptions {
  /** Owners whose jobs this pop leaves waiting: the caller already gives them every slot it allows one owner. */
  blockedTenants?: ReadonlySet<string>;
}

/** Sentinel tenant key for jobs without an owner; never capped or blocked. */
const ANON_TENANT_KEY = 'a';

/** Per-tenant waiting subqueue bucket (`head` advances without copying until compacted). */
interface TenantWaitingBucket {
  ids: string[];
  head: number;
}

/** Keyset pagination boundary in `(createdAt DESC, id DESC)` order. */
export interface JobListKeysetCursor {
  createdAt: number;
  id: string;
}

/**
 * What a list of the jobs of a user leaves out:
 * - `excludeGraphNodes` drops the node jobs of graphs before `offset` and `limit` apply.
 * - `summaryOnly` reads scalar summary fields via `HMGET` instead of `HGETALL`, skipping inline payloads, logs, and stacktraces.
 * - `before` restricts results to jobs strictly after `(createdAt DESC, id DESC)` in descending order.
 * - `tag` restricts results to jobs whose `data.tag` equals `tag`.
 */
export interface UserJobsOptions {
  excludeGraphNodes?: boolean;
  summaryOnly?: boolean;
  before?: JobListKeysetCursor;
  tag?: string;
}

export function isGraphNode(job: { data?: unknown }): boolean {
  return Boolean((job.data as { graphId?: unknown } | undefined)?.graphId);
}

export interface IQueueEngine<T = unknown, R = unknown> extends EventEmitter {
  readonly name: string;
  readonly isDistributed: boolean;
  /** @internal True when a distributed engine can accept commands without offline-queue errors. */
  _isReadyForCommands?(): boolean;
  add(name: string, data: T, opts?: JobOptions): Promise<Job<T, R>>;
  getJob(id: string): Promise<Job<T, R> | undefined>;
  getJobWaitSnapshot?(id: string): Promise<JobWaitSnapshot<R> | undefined>;
  getJobs(types: JobState[]): Promise<Job<T, R>[]>;
  getJobsByUser(userId: string, states?: JobState[], limit?: number, offset?: number, options?: UserJobsOptions): Promise<Job<T, R>[]>;
  countJobsByUser?(userId: string, states?: JobState[], cap?: number, options?: UserJobsOptions): Promise<number>;
  getJobCounts(): Promise<JobCounts>;
  /**
   * When the job that has waited longest in this queue (delayed jobs do not count) began to wait, in milliseconds since the
   * epoch, or undefined when none waits. A job that was retried waits from its retry. It feeds the age of the queue metric.
   */
  oldestWaitingSince?(): Promise<number | undefined>;
  clean(grace: number, limit: number, type: 'completed' | 'failed' | 'cancelled'): Promise<string[]>;
  /** Removes job `id` and its entry in its user's index, as BullMQ's Queue.remove. False when the job is active or unknown. */
  remove(id: string): Promise<boolean>;
  /** Removes the `processed` jobs of `userId` that are not active, their dead letters and, once none is left, their index; answers the ids of the jobs left (active, or not processed). */
  forgetUser?(userId: string, processed: ReadonlySet<string>): Promise<string[]>;
  close(): Promise<void>;
  _popNextWaiting?(opts?: PopOptions): Promise<Job<T, R> | undefined> | Job<T, R> | undefined;
  _popOwnWaiting?(opts?: PopOptions): Promise<Job<T, R> | undefined> | Job<T, R> | undefined;
  /** Moves an active job back to waiting/delayed. Returns false when the job is no longer active. */
  _requeue?(job: Job<T, R>, delayMs?: number): Promise<boolean> | boolean;
  /** Records completion. Returns false when the job is no longer active (for example, it was cancelled). */
  _onJobCompleted?(job: Job<T, R>, result: R): Promise<boolean> | boolean;
  /** Records final failure. Returns false when the job is no longer active (for example, it was cancelled). */
  _onJobFailed?(job: Job<T, R>, err: unknown): Promise<boolean> | boolean;
  /** Stores one webhook event durably in the queue's outbox and drains it, without failing on a delivery outage. */
  /** Supervises an attempt the worker just started (heartbeat, remote cancel). Returns a stop function. */
  _monitorActiveJob?(job: Job<T, R>): () => void;
  /**
   * @internal Distributed engines: records `candidateAt` as the job's absolute deadline unless one is already
   * recorded, and returns the recorded one. The deadline outlives the attempt (a retry or a stall requeue loads the
   * job from the store, where `opts` is the original), so every attempt of a job shares one deadline. Resolves
   * undefined, writing nothing, when this queue holds no record of the job (it lives in another queue, or was removed):
   * a claim never creates a job record.
   */
  _claimDeadline?(job: Job<T, R>, candidateAt: number): Promise<number | undefined>;
  /** Recovers active jobs whose worker stopped heartbeating. Returns the jobs it moved to failed. */
  _recoverStalledJobs?(): Promise<Job<T, R>[]>;
  getDlqEntries?(): Promise<DlqEntry<T>[]>;
  moveToDlq?(job: Job<T, R>, reason: string): Promise<void>;
  purgeDlq?(): Promise<number>;
  /** Distributed engines: Redis set key in this queue's hash slot indexing pending job webhook outbox keys. */
  getWebhookOutboxPendingKey?(): string;
  /** Distributed engines: moves the dead letters of the list of the earlier layout to the new one (`apply`), or only counts them. */
  migrateDeadLetters?(apply: boolean): Promise<DeadLetterMigration>;
  /**
   * Cancels a waiting, delayed, or active job, emitting `cancelled` once. Returns false for
   * completed, failed, already cancelled, or unknown jobs.
   */
  cancelJob(id: string, reason?: string): Promise<boolean>;
  ping?(): Promise<{ ok: boolean; latencyMs: number }>;
}

export interface IQueueWorker<T = unknown, R = unknown> extends EventEmitter {
  readonly name: string;
  pause(): void;
  close(): Promise<void>;
}

/**
 * Dead-letter record of a failed job. Everything in it is masked: the reason and stack traces may
 * quote a request, and the job data may hold credentials. A part of the data beyond the redaction
 * limits is replaced by the mask rather than stored as it is.
 */
export function buildDlqEntry<T, R>(job: Job<T, R>, reason: string): DlqEntry<T> {
  return {
    jobId: job.id,
    name: job.name,
    data: redactForOutput(finishedData(job.data, job.opts?.removeDataOnFinish)),
    failedReason: redactText(reason),
    attemptsMade: job.attemptsMade,
    timestamp: Date.now(),
    stacktrace: job.stacktrace.map(redactText),
  };
}

export class Queue<T = unknown, R = unknown> extends EventEmitter implements IQueueEngine<T, R> {
  readonly name: string;
  readonly isDistributed: boolean = false;
  private jobs = new Map<string, Job<T, R>>();
  /** Per-tenant waiting subqueues (`u:<userId>` or `a` for ownerless jobs), each sorted by priority score. */
  private waitingByTenant = new Map<string, TenantWaitingBucket>();
  /** Monotonic round-robin turn assigned to each owned tenant when one of its jobs is popped. */
  private tenantLastTurn = new Map<string, number>();
  private fairTurnSeq = 0;
  /** Ids of the jobs this queue handed out and has not seen end; a job that left `active` is dropped when it is next counted. */
  private activeIds = new Set<string>();
  private delayedIds: string[] = [];
  private delayTimers = new Map<string, NodeJS.Timeout>();
  private userJobs = new Map<string, Set<string>>();
  private dlq: DlqEntry<T>[] = [];

  constructor(name: string) {
    super();
    this.name = name;
  }

  private tenantKeyOf(job: Job<T, R> | undefined): string {
    const owner = ownerOf(job?.data);
    return owner ? `u:${owner}` : ANON_TENANT_KEY;
  }

  private insertWaitingId(id: string): void {
    const job = this.jobs.get(id);
    const tKey = this.tenantKeyOf(job);
    const score = job ? calculateJobPriorityScore(job.opts.priority, job.timestamp) : Infinity;
    let bucket = this.waitingByTenant.get(tKey);
    if (!bucket) {
      bucket = { ids: [id], head: 0 };
      this.waitingByTenant.set(tKey, bucket);
      return;
    }
    const lastId = bucket.ids.length > bucket.head ? bucket.ids[bucket.ids.length - 1] : undefined;
    const lastJob = lastId !== undefined ? this.jobs.get(lastId) : undefined;
    const lastScore = lastJob ? calculateJobPriorityScore(lastJob.opts.priority, lastJob.timestamp) : -Infinity;
    if (score >= lastScore) {
      bucket.ids.push(id);
      return;
    }
    let insertIdx = bucket.ids.length;
    for (let i = bucket.head; i < bucket.ids.length; i++) {
      const otherJob = this.jobs.get(bucket.ids[i]);
      const otherScore = otherJob ? calculateJobPriorityScore(otherJob.opts.priority, otherJob.timestamp) : Infinity;
      if (score < otherScore) {
        insertIdx = i;
        break;
      }
    }
    bucket.ids.splice(insertIdx, 0, id);
  }

  private removeFromBucket(tKey: string, bucket: TenantWaitingBucket, id: string): boolean {
    let found = false;
    const next: string[] = [];
    for (let i = bucket.head; i < bucket.ids.length; i++) {
      const wid = bucket.ids[i];
      if (wid === id) {
        found = true;
      } else {
        next.push(wid);
      }
    }
    if (!found) return false;
    if (next.length === 0) {
      this.waitingByTenant.delete(tKey);
      if (this.waitingByTenant.size === 0) {
        this.tenantLastTurn.clear();
        this.fairTurnSeq = 0;
      }
    } else {
      bucket.ids = next;
      bucket.head = 0;
    }
    return true;
  }

  private removeWaitingId(id: string): void {
    const job = this.jobs.get(id);
    if (job) {
      const tKey = this.tenantKeyOf(job);
      const bucket = this.waitingByTenant.get(tKey);
      if (bucket && this.removeFromBucket(tKey, bucket, id)) return;
    }
    for (const [tKey, bucket] of this.waitingByTenant) {
      if (this.removeFromBucket(tKey, bucket, id)) return;
    }
  }

  async add(name: string, data: T, options: JobOptions = {}): Promise<Job<T, R>> {
    const { recordCreatedWebhook, ...opts } = options;
    const id = opts.jobId || generateJobId();
    const existing = this.jobs.get(id);
    if (existing) {
      return existing;
    }
    const timestamp = getMonotonicPriorityTimestamp();
    const job = new Job<T, R>(id, name, data, opts, this);
    job.timestamp = timestamp;
    this.jobs.set(id, job);

    const userId = !(data as { transientSyncWait?: unknown })?.transientSyncWait ? ownerOf(data) : undefined;
    if (userId && typeof userId === 'string') {
      let userSet = this.userJobs.get(userId);
      if (!userSet) {
        userSet = new Set();
        this.userJobs.set(userId, userSet);
      }
      userSet.add(id);
    }

    if (opts.delay && opts.delay > 0) {
      this.delayedIds.push(id);
      const timer = setTimeout(() => {
        this.delayTimers.delete(id);
        const idx = this.delayedIds.indexOf(id);
        if (idx !== -1) {
          this.delayedIds.splice(idx, 1);
          job.state = 'waiting';
          this.insertWaitingId(id);
          this.emit('waiting', job);
        }
      }, opts.delay);
      this.delayTimers.set(id, timer);
    } else {
      this.insertWaitingId(id);
      this.emit('waiting', job);
    }

    if (recordCreatedWebhook) {
      const record = buildAddedJobCreatedRecord({
        jobId: id,
        data: (data ?? {}) as WebhookJobSourceData & { transientSyncWait?: boolean },
        status: job.state,
        createdAt: timestamp,
      });
      if (record) {
        recordMemoryWebhookOutbox(record);
        await drainMemoryWebhookOutbox();
      }
    }

    return job;
  }

  async getJob(id: string): Promise<Job<T, R> | undefined> {
    return this.jobs.get(id);
  }

  async getJobWaitSnapshot(id: string): Promise<JobWaitSnapshot<R> | undefined> {
    // Read the backing map directly instead of calling `this.getJob(id)` so cross-queue
    // wrappers on `conversionQueue.getJob` are never re-entered during wait-loop polling.
    const job = this.jobs.get(id);
    if (!job) return undefined;
    const state =
      typeof job.getState === 'function' ? await Promise.resolve(job.getState()) : job.state;
    return {
      state,
      returnvalue: job.returnvalue,
      failedReason: job.failedReason,
      failedCode: job.failedCode,
      failedStatus: job.failedStatus,
      failedRefusalCode: job.failedRefusalCode,
    };
  }

  async getJobs(types: JobState[], start = 0, end = -1): Promise<Job<T, R>[]> {
    const result: Job<T, R>[] = [];
    const typeSet = new Set(types);
    if (typeSet.has('waiting')) {
      const waiting: Job<T, R>[] = [];
      for (const bucket of this.waitingByTenant.values()) {
        for (let i = bucket.head; i < bucket.ids.length; i++) {
          const job = this.jobs.get(bucket.ids[i]);
          if (job && job.state === 'waiting') {
            waiting.push(job);
          }
        }
      }
      waiting.sort(
        (a, b) =>
          calculateJobPriorityScore(a.opts.priority, a.timestamp) -
          calculateJobPriorityScore(b.opts.priority, b.timestamp)
      );
      result.push(...waiting);
    }
    if (typeSet.size > (typeSet.has('waiting') ? 1 : 0)) {
      for (const job of this.jobs.values()) {
        if (job.state !== 'waiting' && typeSet.has(job.state)) {
          result.push(job);
        }
      }
    }
    if (end >= 0) return result.slice(start, end + 1);
    if (start > 0) return result.slice(start);
    return result;
  }

  private removeUserJob(id: string, userId?: string): void {
    if (!userId) return;
    const userSet = this.userJobs.get(userId);
    if (userSet) {
      userSet.delete(id);
      if (userSet.size === 0) {
        this.userJobs.delete(userId);
      }
    }
  }

  async getJobsByUser(
    userId: string,
    states?: JobState[],
    limit: number = 50,
    offset: number = 0,
    options: UserJobsOptions = {}
  ): Promise<Job<T, R>[]> {
    const userSet = this.userJobs.get(userId);
    if (!userSet || userSet.size === 0) {
      return [];
    }
    const validStates = states && states.length > 0 ? new Set(states) : null;
    const matching: Job<T, R>[] = [];
    for (const id of [...userSet]) {
      const job = this.jobs.get(id);
      if (!job) {
        userSet.delete(id);
        continue;
      }
      const jobData = job.data as { transientSyncWait?: unknown; tag?: unknown } | undefined;
      const matchesState = !validStates || validStates.has(job.state);
      const matchesGraph = !(options.excludeGraphNodes && isGraphNode(job));
      const matchesTransient = !jobData?.transientSyncWait;
      const matchesTag = options.tag === undefined || jobData?.tag === options.tag;
      const matchesCursor =
        !options.before ||
        job.timestamp < options.before.createdAt ||
        (job.timestamp === options.before.createdAt && job.id < options.before.id);
      if (matchesState && matchesGraph && matchesTransient && matchesTag && matchesCursor) {
        matching.push(job);
      }
    }
    if (userSet.size === 0) {
      this.userJobs.delete(userId);
    }
    matching.sort((a, b) => {
      const dt = b.timestamp - a.timestamp;
      if (dt !== 0) return dt;
      if (b.id > a.id) return 1;
      if (b.id < a.id) return -1;
      return 0;
    });
    return matching.slice(offset, offset + limit);
  }

  async countJobsByUser(
    userId: string,
    states?: JobState[],
    cap: number = 100,
    options: UserJobsOptions = {}
  ): Promise<number> {
    if (cap <= 0) return 0;
    const userSet = this.userJobs.get(userId);
    if (!userSet || userSet.size === 0) return 0;
    const validStates = states && states.length > 0 ? new Set(states) : null;
    let count = 0;
    for (const id of userSet) {
      const job = this.jobs.get(id);
      if (!job) continue;
      if ((!validStates || validStates.has(job.state)) && !(options.excludeGraphNodes && isGraphNode(job)) && !(job.data as { transientSyncWait?: unknown } | undefined)?.transientSyncWait) {
        count += 1;
        if (count >= cap) return count;
      }
    }
    return count;
  }

  async getJobCounts(): Promise<JobCounts> {
    const counts: JobCounts = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0, cancelled: 0 };
    for (const job of this.jobs.values()) {
      counts[job.state]++;
    }
    return counts;
  }

  async oldestWaitingSince(): Promise<number | undefined> {
    let oldest: number | undefined;
    for (const bucket of this.waitingByTenant.values()) {
      for (let i = bucket.head; i < bucket.ids.length; i++) {
        const job = this.jobs.get(bucket.ids[i]);
        if (job?.state === 'waiting' && (oldest === undefined || job.timestamp < oldest)) oldest = job.timestamp;
      }
    }
    return oldest;
  }

  /** Discards non-waiting heads from a tenant bucket and returns its live head job (if any). */
  private peekLiveTenantHead(tKey: string, bucket: TenantWaitingBucket): Job<T, R> | undefined {
    while (bucket.head < bucket.ids.length) {
      const job = this.jobs.get(bucket.ids[bucket.head]);
      if (job?.state === 'waiting') return job;
      bucket.head++;
    }
    this.waitingByTenant.delete(tKey);
    return undefined;
  }

  /** Pops the head entry of a tenant bucket in O(1) amortized time. */
  private shiftTenantHead(tKey: string, bucket: TenantWaitingBucket): void {
    bucket.head++;
    if (bucket.head >= bucket.ids.length) {
      this.waitingByTenant.delete(tKey);
    } else if (bucket.head >= 64 && bucket.head * 2 >= bucket.ids.length) {
      bucket.ids = bucket.ids.slice(bucket.head);
      bucket.head = 0;
    }
  }

  /**
   * Takes the next job to run, matching the Redis engine (`POP_NEXT_WAITING_JOB_LUA_SCRIPT`):
   * inspects per-tenant waiting subqueues so capped or blocked tenants are skipped in O(1)
   * regardless of backlog size, and orders eligible tenants by
   * `(priority band, running jobs in this queue, round-robin turn, arrival score)` so even a
   * single-slot worker (`concurrency: 1`) alternates fairly across tenants.
   */
  _popNextWaiting(opts: PopOptions = {}): Job<T, R> | undefined {
    const cap = tenantActiveLimitFor(this.name);
    const blocked = opts.blockedTenants;
    let running: Map<string, number> | undefined;
    let bestJob: Job<T, R> | undefined;
    let bestTenantKey: string | undefined;
    let bestBucket: TenantWaitingBucket | undefined;
    let bestBand = 0;
    let bestActive = 0;
    let bestTurn = 0;
    let bestScore = 0;

    for (const [tKey, bucket] of [...this.waitingByTenant.entries()]) {
      const headJob = this.peekLiveTenantHead(tKey, bucket);
      if (!headJob) continue;
      let active = 0;
      if (tKey !== ANON_TENANT_KEY) {
        const owner = tKey.slice(2);
        if (blocked?.has(owner)) continue;
        running ??= this.activeJobsByOwner();
        active = running.get(owner) ?? 0;
        if (cap > 0 && active >= cap) continue;
      }
      const turn = this.tenantLastTurn.get(tKey) ?? 0;
      const band = priorityRankOf(headJob.opts.priority);
      const score = calculateJobPriorityScore(headJob.opts.priority, headJob.timestamp);
      const better =
        bestJob === undefined ||
        band < bestBand ||
        (band === bestBand &&
          (active < bestActive ||
            (active === bestActive && (turn < bestTurn || (turn === bestTurn && score < bestScore)))));
      if (better) {
        bestJob = headJob;
        bestTenantKey = tKey;
        bestBucket = bucket;
        bestBand = band;
        bestActive = active;
        bestTurn = turn;
        bestScore = score;
      }
    }

    if (!bestJob || !bestTenantKey || !bestBucket) {
      if (this.waitingByTenant.size === 0) {
        this.tenantLastTurn.clear();
        this.fairTurnSeq = 0;
      }
      return undefined;
    }

    this.shiftTenantHead(bestTenantKey, bestBucket);
    this.tenantLastTurn.set(bestTenantKey, ++this.fairTurnSeq);
    if (this.waitingByTenant.size === 0) {
      this.tenantLastTurn.clear();
      this.fairTurnSeq = 0;
    }
    bestJob.state = 'active';
    this.activeIds.add(bestJob.id);
    return bestJob;
  }

  /** Running jobs per owner in this queue: the twin of the `by_state:<owner>:active` indexes of the Redis engine. */
  private activeJobsByOwner(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const id of this.activeIds) {
      const job = this.jobs.get(id);
      if (job?.state !== 'active') {
        this.activeIds.delete(id);
        continue;
      }
      const owner = ownerOf(job.data);
      if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }
    return counts;
  }

  _requeue(job: Job<T, R>, delayMs: number = 0): boolean {
    // Only an active attempt of a job this queue holds may be retried (a cancel wins; a delegated pop retries in its queue).
    if (job.state !== 'active' || this.jobs.get(job.id) !== job) {
      return false;
    }
    if (delayMs > 0) {
      job.state = 'delayed';
      this.delayedIds.push(job.id);
      const timer = setTimeout(() => {
        this.delayTimers.delete(job.id);
        const idx = this.delayedIds.indexOf(job.id);
        if (idx !== -1) {
          this.delayedIds.splice(idx, 1);
          job.state = 'waiting';
          this.insertWaitingId(job.id);
          this.emit('waiting', job);
        }
      }, delayMs);
      this.delayTimers.set(job.id, timer);
    } else {
      job.state = 'waiting';
      this.insertWaitingId(job.id);
      this.emit('waiting', job);
    }
    return true;
  }

  _onJobCompleted(job: Job<T, R>, result: R): boolean {
    const finished = this.finishJob(job, 'completed', job.opts?.removeOnComplete);
    if (finished) {
      this.recordLifecycleWebhook(job, 'job.completed', (result ?? {}) as Record<string, unknown>);
    }
    return finished;
  }

  _onJobFailed(job: Job<T, R>, _err: unknown): boolean {
    const finished = this.finishJob(job, 'failed', job.opts?.removeOnFail);
    if (finished) {
      const data = job.data as { originalFilename?: string } | undefined;
      this.recordLifecycleWebhook(job, 'job.failed', {
        jobId: job.id,
        error: job.failedReason,
        originalFilename: data?.originalFilename,
      });
    }
    return finished;
  }

  private recordLifecycleWebhook(job: Job<T, R>, event: 'job.completed' | 'job.failed', payload: Record<string, unknown>): void {
    const record = buildJobWebhookRecord({
      event,
      jobId: String(job.id),
      data: (job.data ?? {}) as WebhookJobSourceData,
      payload,
      createdAt: job.finishedOn ?? Date.now(),
    });
    if (!record) return;
    recordMemoryWebhookOutbox(record);
    markJobWebhookOutboxRecorded(job, event);
    void drainMemoryWebhookOutbox();
  }

  private finishJob(job: Job<T, R>, state: 'completed' | 'failed', keepOpt: boolean | number | KeepJobs | undefined): boolean {
    if (!this.jobs.has(job.id)) return false;
    job.state = state;
    job.finishedOn = job.finishedOn || Date.now();
    this.keepEndedJobs(job, state, keepJobsOf(keepOpt));
    return true;
  }

  private keepEndedJobs(job: Job<T, R>, state: 'completed' | 'failed', keep: KeepJobs): void {
    if (keep.count === 0) {
      this.removeJob(job);
      return;
    }
    if (keep.age !== undefined) void this.clean(keep.age * 1000, Number.POSITIVE_INFINITY, state);
    if (keep.count !== undefined && keep.count > 0) {
      const older = Array.from(this.jobs.values())
        .filter((j) => j.state === state)
        .sort((a, b) => (b.finishedOn || 0) - (a.finishedOn || 0));
      older.slice(keep.count).forEach((j) => this.removeJob(j));
    }
  }

  private removeJob(job: Job<T, R>): void {
    this.jobs.delete(job.id);
    this.removeUserJob(job.id, ownerOf(job.data));
  }

  private removeEndedBefore(state: 'completed' | 'failed' | 'cancelled', threshold: number, limit: number): string[] {
    const removed: string[] = [];
    for (const job of this.jobs.values()) {
      if (removed.length >= limit) break;
      if (job.state === state && job.finishedOn && job.finishedOn <= threshold) {
        this.removeJob(job);
        removed.push(job.id);
      }
    }
    return removed;
  }

  async clean(grace: number, limit: number, type: 'completed' | 'failed' | 'cancelled'): Promise<string[]> {
    const threshold = Date.now() - grace;
    if (type === 'failed') this.dlq = this.dlq.filter((entry) => entry.timestamp > threshold);
    return this.removeEndedBefore(type, threshold, limit);
  }

  async remove(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (job?.state === 'active') return false;
    this.dlq = this.dlq.filter((entry) => entry.jobId !== id);
    if (!job) return false;
    this.removeWaitingId(id);
    this.delayedIds = this.delayedIds.filter((did) => did !== id);
    const timer = this.delayTimers.get(id);
    if (timer) clearTimeout(timer);
    this.delayTimers.delete(id);
    this.removeJob(job);
    return true;
  }

  async forgetUser(userId: string, processed: ReadonlySet<string>): Promise<string[]> {
    const ids = [...(this.userJobs.get(userId) ?? [])];
    const left = ids.filter((id) => !processed.has(id) || this.jobs.get(id)?.state === 'active');
    const leftSet = new Set(left);
    for (const id of ids) if (!leftSet.has(id) && ownerOf(this.jobs.get(id)?.data) === userId) await this.remove(id);
    this.dlq = this.dlq.filter((entry) => ownerOf(entry.data) !== userId || !(processed.has(entry.jobId) || !this.jobs.has(entry.jobId)));
    if (left.length === 0) this.userJobs.delete(userId);
    return left;
  }

  async cancelJob(id: string, reason: string = 'Cancelled by user'): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || !CANCELLABLE_JOB_STATES.has(job.state)) return false;

    // Every state change happens before the first await, so no worker step can interleave with it.
    const wasActive = job.state === 'active';
    this.removeWaitingId(id);
    this.delayedIds = this.delayedIds.filter((did) => did !== id);
    const timer = this.delayTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.delayTimers.delete(id);
    }

    job.state = 'cancelled';
    job.failedReason = reason;
    job.finishedOn = Date.now();
    if (wasActive) {
      job._abortAttempt(new JobCancelledError(reason));
    }
    await job.log(`Job cancelled: ${reason}`);
    this.emit('cancelled', job);
    return true;
  }

  async getDlqEntries(): Promise<DlqEntry<T>[]> {
    return [...this.dlq];
  }

  async moveToDlq(job: Job<T, R>, reason: string): Promise<void> {
    const entry = buildDlqEntry(job, reason);
    this.dlq.push(entry);
    this.emit('dlq', entry);
  }

  async purgeDlq(): Promise<number> {
    const count = this.dlq.length;
    this.dlq = [];
    return count;
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    return { ok: true, latencyMs: 0 };
  }

  async close(): Promise<void> {
    for (const timer of this.delayTimers.values()) {
      clearTimeout(timer);
    }
    this.delayTimers.clear();
    this.removeAllListeners();
  }
}

export interface WorkerOptions<T = unknown, R = unknown> {
  concurrency?: number;
  /** Timeout for a job that carries none (queued before deadlines existed), resolved when the attempt starts. */
  defaultTimeoutMs?: (job: Job<T, R>) => Promise<number | undefined> | number | undefined;
  /** Milliseconds an aborted processor may stay unsettled before the worker emits `stuck` (default 30 000). */
  stuckProcessorMs?: number;
  /** Queue names sharing a capped sub-pool (`maxHeavyConcurrency`) so fast queues keep at least one open slot. */
  heavyQueueNames?: ReadonlySet<string>;
  maxHeavyConcurrency?: number;
  /**
   * Most slots of this worker that jobs of one owner may hold at once. A pop leaves the jobs of an owner at the limit waiting, so
   * a worker with more slots than the limit always has a slot for another owner. Unset: no limit.
   */
  maxTenantConcurrency?: number;
}

const WORKER_IDLE_POLL_MIN_MS = 500;
const WORKER_IDLE_POLL_MAX_MS = 1_500;

export const DEFAULT_STUCK_PROCESSOR_MS = 30_000;
export type Processor<T, R> = (job: Job<T, R>) => Promise<R>;

export function calculateBackoffWithJitter(attempt: number, baseDelayMs: number = 1000, maxDelayMs: number = 30000): number {
  const capped = Math.min(baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)), maxDelayMs);
  const minFloor = Math.max(10, Math.floor(baseDelayMs * 0.25));
  return capped <= minFloor ? capped : Math.min(capped, crypto.randomInt(minFloor, capped + 1));
}

/** An attempt whose job was cancelled or taken over by another attempt must not record anything. */
function isAttemptDiscarded<T, R>(job: Job<T, R>): boolean {
  return job.isCancelled() || job.hasLostOwnership();
}

export class Worker<T = unknown, R = unknown> extends EventEmitter implements IQueueWorker<T, R> {
  readonly name: string;
  private queues: IQueueEngine<T, R>[];
  private processor: Processor<T, R>;
  private concurrency: number;
  private activeCount: number = 0;
  private heavyActiveCount: number = 0;
  private readonly heavyQueueNames?: ReadonlySet<string>;
  private readonly maxHeavyConcurrency: number;
  private readonly maxTenantConcurrency?: number;
  /** Slots of this worker held per owner. */
  private readonly tenantActive = new Map<string, number>();
  private isRunning: boolean = true;
  private readonly hasDistributedQueue: boolean;
  private idlePollDelayMs: number = 500;
  private pollingTimer?: NodeJS.Timeout;
  private stalledSweepTimer?: NodeJS.Timeout;
  private waitingListeners: Map<IQueueEngine<T, R>, () => void> = new Map();
  private readyListeners: Map<IQueueEngine<T, R>, () => void> = new Map();
  private readonly defaultTimeoutMs?: WorkerOptions<T, R>['defaultTimeoutMs'];
  private readonly stuckProcessorMs: number;
  /** Processors that were aborted at their deadline and have not settled yet; each keeps its concurrency slot. */
  private readonly unsettledProcessors = new WeakMap<Job<T, R>, Promise<void>>();
  /** All currently executing jobs from pop through completion/failure emission. */
  private readonly inFlightExecutions = new Set<Promise<void>>();
  /** Post-processor settlement tasks (_onJobCompleted / _onJobFailed / DLQ / event emission). */
  private readonly inFlightSettlements = new Set<Promise<void>>();
  /** Async lifecycle listeners (quota commit/rollback, graph reporting, history, cleanup) spawned by events. */
  private readonly pendingListenerTasks = new Set<Promise<void>>();
  private closingPromise: Promise<void> | null = null;

  get queue(): IQueueEngine<T, R> {
    return this.queues[0];
  }

  constructor(
    queue: IQueueEngine<T, R> | IQueueEngine<T, R>[],
    processor: Processor<T, R>,
    opts: WorkerOptions<T, R> = {}
  ) {
    super();
    const queueList = Array.isArray(queue) ? queue : [queue];
    if (queueList.length === 0) {
      throw new Error('Worker requires at least one queue to subscribe to');
    }
    this.queues = queueList;
    this.name = queueList[0].name;
    this.processor = processor;
    this.concurrency = opts.concurrency || 5;
    this.heavyQueueNames = opts.heavyQueueNames;
    this.maxHeavyConcurrency = opts.maxHeavyConcurrency ?? this.concurrency;
    this.maxTenantConcurrency = opts.maxTenantConcurrency;
    this.defaultTimeoutMs = opts.defaultTimeoutMs;
    this.stuckProcessorMs = opts.stuckProcessorMs ?? DEFAULT_STUCK_PROCESSOR_MS;

    this.hasDistributedQueue = this.queues.some((q) => q.isDistributed);

    // Listen for new jobs arriving in any of the subscribed queues
    for (const q of this.queues) {
      const listener = () => {
        this.idlePollDelayMs = WORKER_IDLE_POLL_MIN_MS;
        if (this.pollingTimer) {
          clearTimeout(this.pollingTimer);
          this.pollingTimer = undefined;
        }
        void this.checkAndProcess();
      };
      q.on('waiting', listener);
      this.waitingListeners.set(q, listener);
      if (q.isDistributed) {
        q.on('ready', listener);
        this.readyListeners.set(q, listener);
      }
    }

    // Recover jobs whose worker process died mid-attempt (distributed engines only)
    if (this.queues.some((q) => q.isDistributed && Boolean(q._recoverStalledJobs))) {
      this.stalledSweepTimer = setInterval(() => {
        void this.recoverStalledJobs();
      }, STALLED_SWEEP_INTERVAL_MS);
      if (typeof this.stalledSweepTimer.unref === 'function') {
        this.stalledSweepTimer.unref();
      }
    }

    // Start initial polling loop only when at least one queue is ready for commands; distributed queues
    // whose Redis client is still handshaking wake via the `ready` listener and idle poll without
    // spamming enableOfflineQueue errors on worker boot or recycle.
    if (this.queues.some((q) => q._isReadyForCommands?.() !== false)) {
      void this.checkAndProcess();
    } else {
      this.scheduleIdlePoll();
    }
  }

  private scheduleIdlePoll(): void {
    if (!this.isRunning || !this.hasDistributedQueue) return;
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = undefined;
    }
    this.pollingTimer = setTimeout(() => {
      this.pollingTimer = undefined;
      void this.checkAndProcess();
    }, this.idlePollDelayMs);
    if (typeof this.pollingTimer.unref === 'function') {
      this.pollingTimer.unref();
    }
  }

  private isProcessing: boolean = false;
  private hasPendingCheck: boolean = false;
  private nextQueueCursor: number = 0;

  /** The owners that hold `maxTenantConcurrency` slots of this worker: the next pop leaves their jobs waiting. */
  private tenantsAtLimit(): ReadonlySet<string> | undefined {
    const limit = this.maxTenantConcurrency;
    if (limit === undefined) return undefined;
    let blocked: Set<string> | undefined;
    for (const [tenant, held] of this.tenantActive) {
      if (held >= limit) (blocked ??= new Set()).add(tenant);
    }
    return blocked;
  }

  /** Counts a slot of this worker for the owner of `job`; the returned function gives it back. */
  private holdTenantSlot(job: Job<T, R>): () => void {
    const tenant = ownerOf(job.data);
    if (!tenant) return () => undefined;
    this.tenantActive.set(tenant, (this.tenantActive.get(tenant) ?? 0) + 1);
    return () => {
      const left = (this.tenantActive.get(tenant) ?? 1) - 1;
      if (left > 0) this.tenantActive.set(tenant, left);
      else this.tenantActive.delete(tenant);
    };
  }

  private async popNextEligibleJob(): Promise<{ job: Job<T, R>; queue: IQueueEngine<T, R>; isHeavy: boolean } | undefined> {
    const len = this.queues.length;
    const useOwnPop = len > 1;
    const start = useOwnPop ? this.nextQueueCursor % len : 0;
    const blockedTenants = this.tenantsAtLimit();
    const popOptions: PopOptions | undefined = blockedTenants ? { blockedTenants } : undefined;
    for (let offset = 0; offset < len; offset++) {
      const idx = (start + offset) % len;
      const q = this.queues[idx];
      if (q._isReadyForCommands?.() === false) continue;
      const isHeavy = this.heavyQueueNames?.has(q.name) ?? false;
      if (isHeavy && this.heavyActiveCount >= this.maxHeavyConcurrency) continue;
      const pop = useOwnPop && q._popOwnWaiting ? q._popOwnWaiting.bind(q) : q._popNextWaiting?.bind(q);
      if (!pop) continue;
      try {
        const job = await pop(popOptions);
        if (job) {
          if (useOwnPop) this.nextQueueCursor = (idx + 1) % len;
          return { job, queue: q, isHeavy };
        }
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private async checkAndProcess(): Promise<void> {
    if (!this.isRunning) return;
    if (this.isProcessing) {
      this.hasPendingCheck = true;
      return;
    }
    this.isProcessing = true;
    let poppedAny = false;

    try {
      do {
        this.hasPendingCheck = false;
        while (this.isRunning && this.activeCount < this.concurrency) {
          const picked = await this.popNextEligibleJob();
          if (!picked) break;
          poppedAny = true;

          this.activeCount++;
          if (picked.isHeavy) this.heavyActiveCount++;
          const { job: running, queue: sourceQueue, isHeavy } = picked;
          const releaseTenantSlot = this.holdTenantSlot(running);
          const execution = this.executeJob(running, sourceQueue)
            .catch((err) => {
              console.error(`[Worker:${this.name}] Unhandled executeJob error:`, err);
            })
            .finally(() => {
              this.inFlightExecutions.delete(execution);
            });
          this.inFlightExecutions.add(execution);
          void execution.finally(async () => {
            // A processor that ignored its abort is still running: its slot is free only when it settles.
            await this.unsettledProcessors.get(running);
            this.activeCount--;
            if (isHeavy) this.heavyActiveCount--;
            releaseTenantSlot();
            this.idlePollDelayMs = WORKER_IDLE_POLL_MIN_MS;
            void this.checkAndProcess();
          });
        }
      } while (this.hasPendingCheck && this.isRunning && this.activeCount < this.concurrency);
    } finally {
      this.isProcessing = false;
      if (this.hasDistributedQueue && this.isRunning) {
        if (poppedAny) {
          this.idlePollDelayMs = WORKER_IDLE_POLL_MIN_MS;
        }
        if (this.activeCount < this.concurrency) {
          this.scheduleIdlePoll();
          if (!poppedAny) {
            this.idlePollDelayMs = Math.min(WORKER_IDLE_POLL_MAX_MS, this.idlePollDelayMs * 2);
          }
        }
      }
    }

    if (this.activeCount === 0) {
      try {
        this.emit('drained');
      } catch (err) {
        console.error(`[Worker:${this.name}] Unhandled drained listener error:`, err);
      }
    }
  }

  /** Invokes event listeners (preserving `once` semantics) and tracks any returned promises for graceful shutdown. */
  private emitTracked(event: string, ...args: unknown[]): boolean {
    const listeners = this.rawListeners(event);
    if (listeners.length === 0) return false;
    for (const listener of listeners) {
      try {
        const result = (listener as (...a: unknown[]) => unknown).apply(this, args);
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
          const tracked = Promise.resolve(result)
            .then(
              () => undefined,
              (err) => {
                console.error(`[Worker:${this.name}] Unhandled async ${event} listener error:`, err);
              }
            )
            .finally(() => {
              this.pendingListenerTasks.delete(tracked);
            });
          this.pendingListenerTasks.add(tracked);
        }
      } catch (err) {
        console.error(`[Worker:${this.name}] Unhandled ${event} listener error:`, err);
      }
    }
    return true;
  }

  private trackSettlement(task: Promise<void>): Promise<void> {
    const tracked = task.finally(() => {
      this.inFlightSettlements.delete(tracked);
    });
    this.inFlightSettlements.add(tracked);
    return tracked;
  }

  /** Resolves once all currently executing jobs and their settlement commits have finished. */
  async whenCurrentJobsFinished(): Promise<void> {
    while (this.inFlightExecutions.size > 0 || this.inFlightSettlements.size > 0) {
      if (this.inFlightExecutions.size > 0) {
        await Promise.allSettled([...this.inFlightExecutions]);
      }
      if (this.inFlightSettlements.size > 0) {
        await Promise.allSettled([...this.inFlightSettlements]);
      }
    }
  }

  /** Resolves once all async lifecycle listeners spawned by job events have settled. */
  async flushPendingListeners(): Promise<void> {
    while (this.pendingListenerTasks.size > 0) {
      await Promise.allSettled([...this.pendingListenerTasks]);
    }
  }

  private async executeJob(job: Job<T, R>, queue: IQueueEngine<T, R>): Promise<void> {
    // A cancel can land between the pop and this call; a cancelled job never starts an attempt.
    if (job.state === 'cancelled') {
      return;
    }
    job._beginAttempt();
    job.state = 'active';
    job.processedOn = Date.now();
    job.attemptsMade++;
    this.emitTracked('active', job);

    const stopMonitoring = queue._monitorActiveJob ? queue._monitorActiveJob(job) : undefined;
    try {
      let result: R;
      try {
        result = await this.runAttempt(job, queue);
      } catch (err: unknown) {
        // A cancelled or superseded attempt never retries, never reaches the DLQ, and never emits `failed`.
        if (isAttemptDiscarded(job)) {
          return;
        }
        await this.trackSettlement(this.handleJobFailure(job, queue, err));
        return;
      }
      await this.trackSettlement(this.completeJob(job, queue, result));
    } finally {
      stopMonitoring?.();
    }
  }

  /**
   * Runs the processor for one attempt. With a timeout, the attempt's signal is aborted with a JobTimeoutError once
   * it elapses and the attempt fails even if the processor ignores the signal. The timeout is held to the job's
   * absolute deadline, so a retry gets only the time that is left and a job whose deadline passed fails at once.
   */
  private async runAttempt(job: Job<T, R>, queue: IQueueEngine<T, R>): Promise<R> {
    if (job.opts.timeout === undefined && this.defaultTimeoutMs) {
      const resolved = await this.defaultTimeoutMs(job);
      if (resolved !== undefined) job.opts.timeout = resolved;
    }
    const budgetMs = job.opts.timeout;
    if (!budgetMs || budgetMs <= 0) {
      return this.processor(job);
    }

    const startedAt = Date.now();
    const claimedAt = (await queue._claimDeadline?.(job, startedAt + budgetMs)) ?? startedAt + budgetMs;
    job.opts.deadlineAt = Math.min(job.opts.deadlineAt ?? Number.POSITIVE_INFINITY, claimedAt);
    const timeoutMs = Math.min(budgetMs, job.opts.deadlineAt - startedAt);
    if (timeoutMs <= 0) {
      const expired = new JobTimeoutError(budgetMs);
      job._abortAttempt(expired);
      throw expired;
    }

    const processing = Promise.resolve(this.processor(job));
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new JobTimeoutError(timeoutMs);
        job._abortAttempt(timeoutError);
        this.keepSlotUntilSettled(job, processing);
        reject(timeoutError);
      }, timeoutMs);
    });
    try {
      return await Promise.race([processing, timedOut]);
    } catch (err) {
      // A processor that wraps the abort into another error must not turn the deadline into a different failure.
      if (job.signal.reason instanceof JobTimeoutError) throw job.signal.reason;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * An aborted processor may keep running (it ignored the signal, or is in a loop that does not look at it). Its
   * slot stays taken until it settles, so work that cannot be stopped does not pile up beyond the concurrency, and
   * `stuck` is emitted if it is still unsettled after `stuckProcessorMs`.
   */
  private keepSlotUntilSettled(job: Job<T, R>, processing: Promise<R>): void {
    const settled = processing.then(
      () => undefined,
      () => undefined
    );
    this.unsettledProcessors.set(job, settled);
    const stuckTimer = setTimeout(() => this.emit('stuck', job), this.stuckProcessorMs);
    if (typeof stuckTimer.unref === 'function') stuckTimer.unref();
    void settled.then(() => clearTimeout(stuckTimer));
  }

  private async completeJob(job: Job<T, R>, queue: IQueueEngine<T, R>, result: R): Promise<void> {
    // A cancel (or a takeover) that landed while the processor ran wins: nothing is recorded or emitted.
    if (isAttemptDiscarded(job)) {
      return;
    }
    if (queue._onJobCompleted) {
      const committed = await queue._onJobCompleted(job, result);
      if (!committed) {
        return;
      }
    }
    // In-process engines share this job object, so a cancel can also land during the await above.
    if (isAttemptDiscarded(job)) {
      return;
    }
    job.returnvalue = result;
    job.state = 'completed';
    job.finishedOn = Date.now();
    job.progress = 100;
    this.emitTracked('completed', job, result);
  }

  private async recoverStalledJobs(): Promise<void> {
    if (!this.isRunning) {
      return;
    }
    const distributedQueues = this.queues.filter((q) => q.isDistributed && q._recoverStalledJobs);
    await Promise.all(
      distributedQueues.map(async (q) => {
        try {
          const failedJobs = await q._recoverStalledJobs!();
          for (const job of failedJobs) {
            this.emitTracked('failed', job, new Error(STALLED_JOB_FAILURE_REASON));
          }
        } catch (err) {
          console.error(`[Worker:${this.name}] Stalled job sweep failed for queue ${q.name}:`, err);
        }
      })
    );
  }

  private async handleJobFailure(job: Job<T, R>, queue: IQueueEngine<T, R>, err: unknown): Promise<void> {
    // Mask the error itself so the failed event, its webhook and dead letter, console output and rethrows show the stored text.
    const errorMessage = maskFailure(err);
    job.failedReason = errorMessage;
    const failure = classifyJobFailure(err);
    job.failedCode = failure.code;
    job.failedStatus = failure.status;
    job.failedRefusalCode = refusalCodeOf(err);
    if (err instanceof Error && err.stack) {
      job.stacktrace.push(redactText(err.stack));
    }

    const maxAttempts = job.opts.attempts || 1;
    if (failure.retryable && job.attemptsMade < maxAttempts) {
      const backoffCfg = job.opts.backoff || { type: 'exponential', delay: 1000 };
      const delay =
        backoffCfg.type === 'exponential'
          ? calculateBackoffWithJitter(job.attemptsMade, backoffCfg.delay)
          : backoffCfg.delay;

      await job.log(`Job attempt ${job.attemptsMade} failed. Retrying in ${delay}ms...`);
      // The engine refuses the requeue when the job stopped being active (for example, it was cancelled).
      if (queue._requeue) {
        await queue._requeue(job, delay);
      }
      return;
    }

    if (queue._onJobFailed) {
      const committed = await queue._onJobFailed(job, err);
      if (!committed) {
        return;
      }
    }
    if (isAttemptDiscarded(job)) {
      return;
    }
    job.state = 'failed';
    job.finishedOn = Date.now();
    const isDeterministicClientRejection =
      !failure.retryable && failure.status !== undefined && failure.status >= 400 && failure.status < 500;
    if (queue.moveToDlq && !isDeterministicClientRejection) {
      await queue.moveToDlq(job, errorMessage);
    }
    this.emitTracked('failed', job, err);
  }

  pause(): void {
    this.isRunning = false;
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = undefined;
    }
    if (this.stalledSweepTimer) {
      clearInterval(this.stalledSweepTimer);
      this.stalledSweepTimer = undefined;
    }
    for (const [q, listener] of this.waitingListeners.entries()) {
      q.removeListener('waiting', listener);
    }
    this.waitingListeners.clear();
    for (const [q, listener] of this.readyListeners.entries()) {
      q.removeListener('ready', listener);
    }
    this.readyListeners.clear();
  }

  /**
   * Stops taking new jobs and waits for in-flight completion/failure commits and async lifecycle
   * listeners (quota commit/rollback, graph reporting, cleanup) to settle before removing listeners.
   * With `{ awaitActive: true }`, also waits for running processors to finish (bounded by `timeoutMs`).
   * With `force: true` (or `close(true)`), removes listeners immediately after pausing.
   */
  async close(options?: boolean | { force?: boolean; awaitActive?: boolean; timeoutMs?: number }): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    const force = typeof options === 'boolean' ? options : (options?.force ?? false);
    const awaitActive = typeof options === 'object' ? (options?.awaitActive ?? false) : false;
    const timeoutMs = typeof options === 'object' ? options?.timeoutMs : undefined;

    this.closingPromise = (async () => {
      this.pause();
      if (!force) {
        const waitForDrain = async (): Promise<void> => {
          while (
            (awaitActive && this.inFlightExecutions.size > 0) ||
            this.inFlightSettlements.size > 0 ||
            this.pendingListenerTasks.size > 0
          ) {
            if (awaitActive && this.inFlightExecutions.size > 0) {
              await Promise.allSettled([...this.inFlightExecutions]);
            }
            if (this.inFlightSettlements.size > 0) {
              await Promise.allSettled([...this.inFlightSettlements]);
            }
            if (this.pendingListenerTasks.size > 0) {
              await Promise.allSettled([...this.pendingListenerTasks]);
            }
          }
        };
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            waitForDrain(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timeoutMs);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
        } else {
          await waitForDrain();
        }
      }
      this.removeAllListeners();
    })().finally(() => {
      this.closingPromise = null;
    });
    return this.closingPromise;
  }
}

