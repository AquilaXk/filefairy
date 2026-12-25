import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import Redis from 'ioredis';
import { hasConfiguredRedisForRole, resolveRedisPort } from '../redis/client-factory';
import { acquireSharedQueueRedis, type SharedQueueRedisHandle } from './shared-redis-hub';
import { redactForOutput, redactText } from '../security/redact';
import { maskFailure, maskServerText } from '../security/server-paths';
import { refusalCodeOf, type ConversionRefusalCode } from '../refusal-codes';
import { classifyJobFailure } from './job-failure';
import { countUserJobs, readUserJobs } from './user-job-list';
import {
  collectQueueJobIds,
  readOldestWaitingSince,
  readQueueJobCounts,
  removeFromUserIndices,
  type QueueStateKeys,
} from './queue-queries';
import {
  applyStoredJobFields,
  flatHashToRecord,
  mergeStoredJobLogs,
  ownerOf,
  readJobHashes,
  readStoredJobsWithLogs,
  readStoredJobWaitSnapshot,
  readStoredJobWithLogs,
  serializeJobToHash,
  type JobWaitSnapshot,
} from './stored-job';
import {
  ADD_JOB_LUA_SCRIPT,
  APPEND_JOB_LOG_LUA_SCRIPT,
  POP_NEXT_WAITING_JOB_LUA_SCRIPT,
  CANCEL_JOB_LUA_SCRIPT,
  REQUEUE_JOB_LUA_SCRIPT,
  CLAIM_DEADLINE_LUA_SCRIPT,
  COMPLETE_JOB_LUA_SCRIPT,
  FAIL_JOB_LUA_SCRIPT,
  REFRESH_HEARTBEAT_LUA_SCRIPT,
  UPDATE_ATTEMPT_PROGRESS_LUA_SCRIPT,
  RECOVER_STALLED_JOBS_LUA_SCRIPT,
} from './lua-scripts';
import { addDeadLetter, migrateDeadLetters, purgeDeadLetters, readDeadLetters, type DeadLetterMigration } from './dead-letters';
import {
  dropEndedData, finishedData,
  forgetUserJobs,
  keepNewestEnded,
  keepJobsOf,
  removeEndedBefore,
  AgedEndedRemoval,
  removeStoredJob,
  type KeepJobs, type QueueKeySpace,
} from './ended-jobs';
import { failedTelemetryFieldsFromPayload } from './job-telemetry';
import { evalQueueLua } from './eval-lua';
import {
  buildAddedJobCreatedRecord,
  buildJobWebhookRecord,
  drainRedisWebhookOutbox,
  jobWebhookOutboxKey,
  markJobWebhookOutboxRecorded,
  WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX,
  writeRedisWebhookOutboxRecord,
  type WebhookJobSourceData,
  type WebhookOutboxRecord,
} from '../api-keys/webhook-outbox';
import { TENANT_FAIR_SCAN_LIMIT, TENANT_FAIR_SCAN_WINDOW, tenantActiveLimitFor } from './tenant-fairness';
import { QueueUnavailableError } from '../types';
import {
  ATTEMPT_TOKEN_BYTES,
  CANCELLABLE_JOB_STATES,
  COMPLETION_COMMIT_MAX_ATTEMPTS,
  COMPLETION_COMMIT_RETRY_BASE_DELAY_MS,
  generateJobId,
  HEARTBEAT_INTERVAL_MS,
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

export {
  CANCELLABLE_JOB_STATES,
  COMPLETION_COMMIT_MAX_ATTEMPTS,
  COMPLETION_COMMIT_RETRY_BASE_DELAY_MS,
  generateJobId,
  HEARTBEAT_INTERVAL_MS,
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
  type KeepJobs,
} from './bullmq-constants';

import {
  buildDlqEntry,
  calculateJobPriorityScore,
  getMonotonicPriorityTimestamp,
  isGraphNode,
  Job,
  MAX_WAITING_BANDS,
  PRIORITY_SCORE_BAND,
  Queue,
  type DlqEntry,
  type IQueueEngine,
  type JobListKeysetCursor,
  type PopOptions,
  type UserJobsOptions,
} from './bullmq-in-memory';
export {
  calculateBackoffWithJitter,
  calculateJobPriorityScore,
  DEFAULT_STUCK_PROCESSOR_MS,
  getMonotonicPriorityTimestamp,
  Job,
  MAX_PRIORITY_RANK,
  Queue,
  Worker,
  type DlqEntry,
  type IQueueEngine,
  type IQueueWorker,
  type JobListKeysetCursor,
  type PopOptions,
  type Processor,
  type UserJobsOptions,
  type WorkerOptions,
} from './bullmq-in-memory';
/** What `DistributedBullMQAdapter.add` works out before it stores a job: ids, clocks, the queue score and the outbox request. */
interface AddPlan {
  id: string;
  userId: string;
  userJobsKey: string;
  now: number;
  isDelayed: boolean;
  delayUntil: number;
  priorityScore: number;
  recordCreatedWebhook: boolean;
}

export interface RedisConnectionOptions {
  host?: string;
  port?: number;
  url?: string;
  password?: string;
  tls?: boolean;
  redisClient?: Redis;
  keyPrefix?: string;
}

/** Key prefix of every queue engine key; graph state keys share it. */
export const DEFAULT_QUEUE_KEY_PREFIX = 'easyconvert:queue:';

/** Reply of CLAIM_DEADLINE_LUA_SCRIPT for a job hash that does not exist. */
export const CLAIM_DEADLINE_NO_JOB = -1;

const REDIS_WRONGTYPE_PREFIX = 'WRONGTYPE';

/** ioredis states of a client that has not finished connecting yet (`wait`: lazy, not started). */
const REDIS_HANDSHAKE_STATUSES: ReadonlySet<string> = new Set(['wait', 'connecting', 'connect']);
/** Longest a request waits for a starting Redis connection before the queue answers unavailable. */
export const REDIS_READY_WAIT_MS = 1_000;

/** Resolves true once the client is ready, false on close/end or after `timeoutMs`. */
function waitForRedisReady(client: Redis, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      client.off('ready', onReady);
      client.off('end', onDown);
      client.off('close', onDown);
      resolve(ready);
    };
    const onReady = () => finish(true);
    const onDown = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    client.once('ready', onReady);
    client.once('end', onDown);
    client.once('close', onDown);
  });
}

/**
 * The waiting key is a sorted set, or a list on data written by an older version; a command for the
 * other type answers WRONGTYPE and the caller tries the other command. Any other failure is Redis
 * not answering and must reach the caller.
 */
function rethrowUnlessWrongType(err: unknown): void {
  if (!(err instanceof Error && err.message.startsWith(REDIS_WRONGTYPE_PREFIX))) {
    throw err;
  }
}

/**
 * Distributed Queue Adapter for Redis/BullMQ clustering.
 * Provides authentic Redis cluster storage (Hashes, Lists, Sets, Sorted Sets, Pub/Sub)
 * and a zero-config in-memory stand-in for local development, used only while no Redis is
 * configured. Once Redis is configured, a disconnected client fails closed with
 * `QueueUnavailableError` instead of falling back to process memory.
 */
export class DistributedBullMQAdapter<T = unknown, R = unknown> extends EventEmitter implements IQueueEngine<T, R> {
  readonly name: string;
  readonly isDistributed: boolean = true;
  private memoryFallback: Queue<T, R>;
  private redisClient: Redis | null = null;
  private subClient: Redis | null = null;
  private sharedRedisHandle: SharedQueueRedisHandle | null = null;
  private sharedMessageHandler: ((msg: string) => void) | null = null;
  private detachConnectionListeners: (() => void) | null = null;
  private redisConnected: boolean = false;
  private keyPrefix: string = DEFAULT_QUEUE_KEY_PREFIX;
  private eventsChannel: string;
  private localRecentEvents = new Set<string>();
  /** Redis mode: attempts this process is running, so a remote cancel can abort their signal. */
  private localActiveJobs = new Map<string, Job<T, R>>();
  private readonly attemptInstancePrefix = crypto.randomBytes(ATTEMPT_TOKEN_BYTES - 4).toString('hex');
  private attemptCounter = 0;
  private static readonly LOG_COOLDOWN_MS = 10_000;
  private readonly logRateLimits = new Map<string, { lastLoggedAt: number; suppressed: number }>();

  private logQueueFailure(
    level: 'warn' | 'error',
    category: string,
    message: string,
    err: unknown
  ): void {
    const now = Date.now();
    const state = this.logRateLimits.get(category);
    if (state && now - state.lastLoggedAt < DistributedBullMQAdapter.LOG_COOLDOWN_MS) {
      state.suppressed += 1;
      return;
    }
    const suppressed = state?.suppressed ?? 0;
    this.logRateLimits.set(category, { lastLoggedAt: now, suppressed: 0 });
    const detail = redactText(maskServerText(err instanceof Error ? err.message : String(err)));
    const suffix =
      suppressed > 0
        ? ` (suppressed ${suppressed} similar in last ${DistributedBullMQAdapter.LOG_COOLDOWN_MS}ms)`
        : '';
    const line = `[DistributedBullMQAdapter:${this.name}] ${message}: ${detail}${suffix}`;
    if (level === 'error') {
      console.error(line);
    } else {
      console.warn(line);
    }
  }

  private nextAttemptToken(): string {
    this.attemptCounter = (this.attemptCounter + 1) >>> 0;
    return `${this.attemptInstancePrefix}${this.attemptCounter.toString(16).padStart(8, '0')}`;
  }

  constructor(name: string, connectionOpts?: RedisConnectionOptions) {
    super();
    this.name = name;
    this.memoryFallback = new Queue<T, R>(name);
    this.keyPrefix = connectionOpts?.keyPrefix || DEFAULT_QUEUE_KEY_PREFIX;
    this.eventsChannel = `${this.keyPrefix}${this.name}:events`;

    // Forward memory fallback events
    this.memoryFallback.on('waiting', (job) => this.emit('waiting', job));
    this.memoryFallback.on('completed', (job, result) => this.emit('completed', job, result));
    this.memoryFallback.on('failed', (job, err) => this.emit('failed', job, err));
    this.memoryFallback.on('cancelled', (job) => this.emit('cancelled', job));
    this.memoryFallback.on('progress', (job, progress) => this.emit('progress', job, progress));
    this.memoryFallback.on('dlq', (entry) => this.emit('dlq', entry));

    if (connectionOpts?.redisClient) {
      this.redisClient = connectionOpts.redisClient;
      this.setupConnectionTracking(this.redisClient);
      if (this.redisConnected) {
        this.initPubSub();
      }
    } else {
      const port = connectionOpts?.port || resolveRedisPort();
      const baseOpts = { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 };
      const initClient = (factory: () => Redis) => {
        try {
          this.redisClient = factory();
          this.setupConnectionTracking(this.redisClient);
          if (typeof (this.redisClient as { connect?: unknown }).connect === 'function') {
            this.redisClient.connect().catch(() => { this.redisConnected = false; });
          }
        } catch {
          this.redisConnected = false;
        }
      };
      if (connectionOpts?.url) initClient(() => new Redis(connectionOpts.url!, baseOpts));
      else if (connectionOpts?.host) initClient(() => new Redis({ host: connectionOpts.host, port, ...baseOpts }));
      else if (hasConfiguredRedisForRole('queue')) {
        try {
          const handle = acquireSharedQueueRedis();
          this.sharedRedisHandle = handle;
          this.redisClient = handle.client;
          this.setupConnectionTracking(this.redisClient);
          this.initPubSub();
        } catch {
          this.redisConnected = false;
        }
      }
    }
  }

  getJobEventsChannel(id: string): string {
    return `${this.keyPrefix}${this.name}:job:${id}:events`;
  }

  getUserJobsKey(userId: string): string {
    return `${this.keyPrefix}{${this.name}}:user_jobs:${userId}`;
  }

  getWebhookOutboxPendingKey(): string {
    return `${this.keyPrefix}{${this.name}}:${WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX}`;
  }

  private setupConnectionTracking(client: Redis): void {
    this.detachConnectionListeners?.();
    this.detachConnectionListeners = null;

    const status = client.status;
    if (typeof status === 'string') {
      this.redisConnected = status === 'ready' || status === 'connecting' || status === 'connect';
    } else {
      this.redisConnected = true;
    }

    if (typeof client.on === 'function') {
      const onReady = () => {
        this.redisConnected = true;
        this.initPubSub();
        this.emit('ready');
      };
      const onConnect = () => {
        const s = client.status;
        if (s === 'ready' || s === 'connect' || s === 'connecting') {
          this.redisConnected = true;
        }
      };
      const onClosed = () => { this.redisConnected = false; };
      const onError = () => {
        const s = client.status;
        if (s === 'close' || s === 'end') this.redisConnected = false;
      };
      client.on('ready', onReady);
      client.on('connect', onConnect);
      client.on('close', onClosed);
      client.on('end', onClosed);
      client.on('error', onError);
      this.detachConnectionListeners = () => {
        client.off?.('ready', onReady);
        client.off?.('connect', onConnect);
        client.off?.('close', onClosed);
        client.off?.('end', onClosed);
        client.off?.('error', onError);
      };
    }
  }

  private handlePubSubMessage(msg: string): void {
    try {
      const payload = JSON.parse(msg);
      if (this.localRecentEvents.has(`${payload.event}:${payload.jobId}`)) return;
      if (payload.event === 'waiting') {
        this.emit('waiting');
        return;
      }
      if (payload.event === 'cancelled' && typeof payload.jobId === 'string') {
        this.abortLocalActiveJob(payload.jobId, String(payload.reason ?? ''));
        this.emit(`telemetry:${payload.jobId}`, { event: 'cancelled', data: { jobId: payload.jobId, state: 'cancelled', error: payload.reason } });
        return;
      }
      if (!payload.jobId) return;
      const localJob = this.localActiveJobs.get(payload.jobId);
      if (payload.event === 'progress') {
        if (localJob && (localJob.signal?.aborted || TERMINAL_JOB_STATES.has(localJob.state))) return;
        const prog = Number(payload.progress || 0);
        if (localJob) localJob.progress = prog;
        this.emit('progress', localJob ?? { id: payload.jobId, progress: prog, state: 'active' }, prog);
      } else if (payload.event === 'completed') {
        if (localJob) Object.assign(localJob, { state: 'completed', progress: 100, returnvalue: payload.result });
        this.emit('completed', localJob ?? { id: payload.jobId, state: 'completed', progress: 100, returnvalue: payload.result }, payload.result);
      } else if (payload.event === 'failed') {
        const failedPatch = { state: 'failed' as const, failedReason: payload.error, ...failedTelemetryFieldsFromPayload(payload) };
        if (localJob) Object.assign(localJob, failedPatch);
        this.emit('failed', localJob ?? { id: payload.jobId, ...failedPatch }, payload.error);
      }
    } catch {}
  }

  private initPubSub(): void {
    if (!this.redisClient) return;
    if (this.sharedRedisHandle) {
      if (!this.sharedMessageHandler) {
        this.sharedMessageHandler = (msg: string) => this.handlePubSubMessage(msg);
        this.sharedRedisHandle.subscribe(this.eventsChannel, this.sharedMessageHandler);
      }
      return;
    }
    try {
      if (typeof this.redisClient.duplicate === 'function') {
        if (!this.subClient) {
          this.subClient = this.redisClient.duplicate();
          this.subClient.on?.('error', () => undefined);
          const subscribeEvents = () => { this.subClient?.subscribe(this.eventsChannel).catch(() => {}); };
          this.subClient.on?.('ready', subscribeEvents);
          const subStatus = (this.subClient as { status?: string }).status;
          if (subStatus === 'wait' && typeof (this.subClient as { connect?: unknown }).connect === 'function') {
            this.subClient.connect().catch(() => {});
          } else if (subStatus === 'ready' || subStatus === undefined) {
            subscribeEvents();
          }
          this.subClient.on('message', (_chan, msg) => this.handlePubSubMessage(msg));
        }
      }
    } catch {
      // Gracefully skip pub/sub if duplicate is not supported (e.g. mock)
    }
  }

  private markLocalEvent(event: string, jobId?: string): void {
    if (!jobId) return;
    const key = `${event}:${jobId}`;
    this.localRecentEvents.add(key);
    setTimeout(() => {
      this.localRecentEvents.delete(key);
    }, 5000);
  }

  private async publishEvent(payload: Record<string, unknown>): Promise<void> {
    if (this.redisClient && this.redisConnected) {
      const eventName = typeof payload.event === 'string' ? payload.event : undefined;
      const jobId = typeof payload.jobId === 'string' ? payload.jobId : undefined;
      try {
        if (eventName && jobId) {
          this.markLocalEvent(eventName, jobId);
        }
        if (typeof this.redisClient.pipeline === 'function' && jobId) {
          const serialized = JSON.stringify(payload);
          const pipe = this.redisClient.pipeline();
          pipe.publish(this.eventsChannel, serialized);
          pipe.publish(this.getJobEventsChannel(jobId), serialized);
          await pipe.exec();
        } else if (typeof this.redisClient.publish === 'function') {
          const serialized = JSON.stringify(payload);
          await this.redisClient.publish(this.eventsChannel, serialized);
          if (jobId) {
            await this.redisClient.publish(this.getJobEventsChannel(jobId), serialized);
          }
        }
      } catch (err) {
        this.logQueueFailure(
          'warn',
          'publishEvent',
          `Failed to publish queue event (${eventName ?? 'unknown'})${jobId ? ` for job ${jobId}` : ''}`,
          err
        );
      }
    }
  }

  get isConnected(): boolean {
    return Boolean(this.redisClient && this.redisConnected);
  }

  /** @internal True when commands can be issued immediately without hitting enableOfflineQueue errors. */
  _isReadyForCommands(): boolean {
    if (!this.redisClient) return true;
    const status = (this.redisClient as { status?: unknown }).status;
    if (typeof status === 'string') {
      return status === 'ready';
    }
    return this.redisConnected;
  }

  getRedisClient(): Redis | null {
    return this.redisClient;
  }

  setRedisClient(client: Redis | null): void {
    this.detachConnectionListeners?.();
    this.detachConnectionListeners = null;
    if (this.sharedRedisHandle) {
      if (this.sharedMessageHandler) {
        this.sharedRedisHandle.unsubscribe(this.eventsChannel, this.sharedMessageHandler);
        this.sharedMessageHandler = null;
      }
      const oldHandle = this.sharedRedisHandle;
      this.sharedRedisHandle = null;
      void oldHandle.release().catch(() => undefined);
    }
    this.redisClient = client;
    if (client) {
      this.setupConnectionTracking(client);
      if (this.redisConnected) {
        this.initPubSub();
      }
    } else {
      this.redisConnected = false;
    }
  }

  /**
   * Fails closed once Redis is configured: a client that is not connected is a queue that cannot
   * answer. Only the no-Redis configuration (local development) may use the in-memory engine.
   */
  private async assertRedisConnected(): Promise<void> {
    const client = this.redisClient;
    const status = (client as { status?: unknown } | null)?.status;
    if (client && typeof status === 'string' && REDIS_HANDSHAKE_STATUSES.has(status)) {
      // A client still completing its handshake (the offline queue is off) would reject the
      // command; wait for it, bounded, so a request right after start-up is not refused.
      if (!(await waitForRedisReady(client, REDIS_READY_WAIT_MS))) {
        throw new QueueUnavailableError(this.name);
      }
      return;
    }
    if (!this.redisConnected) {
      throw new QueueUnavailableError(this.name);
    }
  }

  /** Any failure of a Redis operation means the queue cannot answer; the cause stays server-side. */
  private toQueueUnavailable(err: unknown): QueueUnavailableError {
    if (err instanceof QueueUnavailableError) {
      return err;
    }
    return new QueueUnavailableError(this.name, err instanceof Error ? err.message : String(err));
  }

  private async redisOp<V>(operation: () => Promise<V>): Promise<V> {
    try {
      return await operation();
    } catch (err) {
      throw this.toQueueUnavailable(err);
    }
  }

  private getJobKey(id: string): string {
    return `${this.keyPrefix}{${this.name}}:job:${id}`;
  }

  private get waitingKey(): string {
    return `${this.keyPrefix}{${this.name}}:waiting`;
  }

  private get activeKey(): string {
    return `${this.keyPrefix}{${this.name}}:active`;
  }

  private get completedKey(): string {
    return `${this.keyPrefix}{${this.name}}:completed`;
  }

  private get failedKey(): string {
    return `${this.keyPrefix}{${this.name}}:failed`;
  }

  private get delayedKey(): string {
    return `${this.keyPrefix}{${this.name}}:delayed`;
  }

  private get dlqKey(): string {
    return `${this.keyPrefix}{${this.name}}:dlq`;
  }

  private get cancelledKey(): string {
    return `${this.keyPrefix}{${this.name}}:cancelled`;
  }

  private get jobKeyPrefix(): string {
    return `${this.keyPrefix}{${this.name}}:job:`;
  }

  private get heartbeatKeyPrefix(): string {
    return `${this.keyPrefix}{${this.name}}:heartbeat:`;
  }

  private getHeartbeatKey(id: string): string {
    return `${this.heartbeatKeyPrefix}${id}`;
  }

  private get keySpace(): QueueKeySpace {
    return {
      jobKey: (id) => this.getJobKey(id),
      userJobsKey: (userId) => (userId ? this.getUserJobsKey(userId) : `${this.keyPrefix}{${this.name}}:user_jobs:none`),
      dlqKey: this.dlqKey,
      stateKeys: [this.waitingKey, this.delayedKey, this.activeKey, this.completedKey, this.failedKey, this.cancelledKey],
    };
  }

  /** Aborts the attempt this process is running for `jobId`, if any, as cancelled. */
  private abortLocalActiveJob(jobId: string, reason: string): void {
    const job = this.localActiveJobs.get(jobId);
    if (!job) return;
    job.state = 'cancelled';
    job.failedReason = reason;
    job._abortAttempt(new JobCancelledError(reason));
  }

  private readonly persistProgressHook = async (j: Job<T, R>): Promise<void> => {
    if (!this.redisClient || !this.redisConnected || j.signal?.aborted || TERMINAL_JOB_STATES.has(j.state)) return;
    if ((j.data as { transientSyncWait?: boolean } | undefined)?.transientSyncWait) return;
    if (j._attemptToken && j.progress >= 100) return;
    try {
      const jobKey = this.getJobKey(j.id);
      if (typeof this.redisClient.eval === 'function' && j._attemptToken) {
        const updated = await evalQueueLua(this.redisClient, UPDATE_ATTEMPT_PROGRESS_LUA_SCRIPT, 1, jobKey, j._attemptToken, String(j.progress));
        if (Number(updated) === 0 || j.signal?.aborted || TERMINAL_JOB_STATES.has(j.state)) return;
      } else if (typeof this.redisClient.eval === 'function') await this.redisClient.hset(jobKey, 'progress', String(j.progress));
      else await this.redisClient.hset(jobKey, 'progress', String(j.progress), 'logs', JSON.stringify(j.logs));
      await this.publishEvent({ event: 'progress', jobId: j.id, progress: j.progress });
    } catch (err) {
      this.logQueueFailure('warn', 'persistProgress', `Failed to persist progress for job ${j.id}`, err);
    }
  };

  private readonly persistLogHook = async (j: Job<T, R>, entry: string): Promise<void> => {
    if (!this.redisClient || !this.redisConnected) return;
    try {
      const jobKey = this.getJobKey(j.id);
      if (typeof this.redisClient.eval === 'function') {
        await evalQueueLua(this.redisClient, APPEND_JOB_LOG_LUA_SCRIPT, 2, jobKey, `${jobKey}:logs`, j._attemptToken ?? '', entry, String(MAX_JOB_LOGS));
      } else {
        await this.redisClient.hset(jobKey, 'progress', String(j.progress), 'logs', JSON.stringify(j.logs));
      }
    } catch (err) {
      this.logQueueFailure('warn', 'persistLog', `Failed to append log entry for job ${j.id}`, err);
    }
  };

  private get persistenceHooks() {
    return { onUpdate: this.persistProgressHook, onLog: this.persistLogHook };
  }

  private jobToHash(job: Job<T, R>): Record<string, string> {
    return serializeJobToHash(job);
  }

  private hashToJob(raw: Record<string, string>): Job<T, R> {
    let parsedData: T = {} as T;
    try {
      parsedData = JSON.parse(raw.data || '{}');
    } catch (err) {
      this.logQueueFailure('warn', 'hashToJob:data', `Failed to parse stored data for job ${raw.id || 'unknown'}`, err);
    }

    let parsedOpts: JobOptions = {};
    try {
      parsedOpts = JSON.parse(raw.opts || '{}');
    } catch (err) {
      this.logQueueFailure('warn', 'hashToJob:opts', `Failed to parse stored options for job ${raw.id || 'unknown'}`, err);
    }
    // The deadline claimed by the job's first attempt: a later attempt does not get a fresh one.
    const claimedDeadline = Number(raw.deadlineAt);
    if (Number.isFinite(claimedDeadline) && claimedDeadline > 0) {
      parsedOpts.deadlineAt = Math.min(parsedOpts.deadlineAt ?? Number.POSITIVE_INFINITY, claimedDeadline);
    }

    const job = new Job<T, R>(raw.id, raw.name || '', parsedData, parsedOpts, this, this.persistenceHooks);
    applyStoredJobFields(job, raw);
    return job;
  }

  async add(name: string, data: T, options: JobOptions = {}): Promise<Job<T, R>> {
    // The flag asks for the job.created record; it is not part of the stored job.
    const { recordCreatedWebhook, ...opts } = options;
    if (!this.redisClient) {
      return this.memoryFallback.add(name, data, options);
    }
    await this.assertRedisConnected();
    const id = opts.jobId || generateJobId();
    const rawUserId = ownerOf(data); const userId = !(data as { transientSyncWait?: unknown })?.transientSyncWait && rawUserId ? String(rawUserId) : '';
    const now = getMonotonicPriorityTimestamp();
    const isDelayed = Boolean(opts.delay && opts.delay > 0);
    const plan: AddPlan = {
      id,
      userId,
      userJobsKey: userId ? this.getUserJobsKey(userId) : '',
      now,
      isDelayed,
      // The delay counts from the wall clock. `now` is the priority clock, which runs ahead of it after a burst of adds and
      // would push the due time out by the same amount.
      delayUntil: isDelayed ? Date.now() + opts.delay! : 0,
      priorityScore: calculateJobPriorityScore(opts.priority, now),
      recordCreatedWebhook: Boolean(recordCreatedWebhook),
    };
    return typeof this.redisClient.eval === 'function'
      ? this.addWithScript(this.redisClient, name, data, opts, plan)
      : this.addWithPlainCommands(this.redisClient, name, data, opts, plan);
  }

  /** Stores a job and its job.created outbox record in one `ADD_JOB_LUA_SCRIPT` call. */
  private async addWithScript(redis: Redis, name: string, data: T, opts: JobOptions, plan: AddPlan): Promise<Job<T, R>> {
    const { id } = plan;
    const jobInstance = new Job<T, R>(id, name, data, opts, this, this.persistenceHooks);
    const hash = this.jobToHash(jobInstance);
    const flatHash: string[] = [];
    for (const [k, v] of Object.entries(hash)) {
      flatHash.push(k, v);
    }
    const createdRecord = plan.recordCreatedWebhook ? this.createdWebhookRecord(jobInstance, plan.isDelayed) : null;

    const res = (await this.redisOp(() =>
      evalQueueLua(
        redis,
        ADD_JOB_LUA_SCRIPT,
        4,
        this.getJobKey(id),
        this.waitingKey,
        this.delayedKey,
        plan.userJobsKey || `${this.keyPrefix}{${this.name}}:user_jobs:none`,
        id,
        plan.isDelayed ? '1' : '0',
        String(plan.delayUntil),
        String(plan.priorityScore),
        String(plan.now),
        plan.userId,
        this.eventsChannel,
        this.getJobEventsChannel(id),
        createdRecord ? JSON.stringify(createdRecord) : '',
        ...flatHash
      )
    )) as [number, string[]?];

    if (Array.isArray(res) && res[0] === 0 && res[1]) {
      return this.hashToJob(flatHashToRecord(res[1]));
    }

    const job = this.hashToJob(hash);
    if (!plan.isDelayed) {
      this.emit('waiting', job);
    }
    if (createdRecord) {
      await drainRedisWebhookOutbox(redis, jobWebhookOutboxKey(this.getJobKey(id)));
    }
    return job;
  }

  /** Fallback for a mock Redis without `eval`: the same writes as separate commands (not atomic). */
  private async addWithPlainCommands(redis: Redis, name: string, data: T, opts: JobOptions, plan: AddPlan): Promise<Job<T, R>> {
    const { id } = plan;
    if (opts.jobId) {
      try {
        const existingRaw = await redis.hgetall(this.getJobKey(id));
        if (existingRaw && Object.keys(existingRaw).length > 0) {
          return this.hashToJob(existingRaw);
        }
      } catch (err) {
        this.logQueueFailure('warn', 'addWithPlainCommands:hgetall', `Failed to check existing job ${id}`, err);
      }
    }

    const job = new Job<T, R>(id, name, data, opts, this, this.persistenceHooks);
    const hash = this.jobToHash(job);
    await this.redisOp(() => redis.hset(this.getJobKey(id), hash));
    const createdRecord = plan.recordCreatedWebhook ? this.createdWebhookRecord(job, plan.isDelayed) : null;
    const outboxKey = jobWebhookOutboxKey(this.getJobKey(id));
    if (createdRecord) {
      await this.redisOp(() => writeRedisWebhookOutboxRecord(redis, outboxKey, createdRecord));
    }

    if (plan.isDelayed) {
      if (typeof redis.zadd === 'function') {
        await this.redisOp(() => redis.zadd(this.delayedKey, plan.delayUntil, id));
      }
    } else {
      if (typeof redis.zadd === 'function') {
        await this.redisOp(() => redis.zadd(this.waitingKey, plan.priorityScore, id));
      } else if (typeof redis.rpush === 'function') {
        await this.redisOp(() => redis.rpush(this.waitingKey, id));
      }
      await this.publishEvent({ event: 'waiting', jobId: id });
    }

    if (plan.userId && typeof redis.zadd === 'function') {
      await this.redisOp(() => redis.zadd(plan.userJobsKey, plan.now, id));
    }

    this.emit('waiting', job);
    if (createdRecord) {
      await drainRedisWebhookOutbox(redis, outboxKey);
    }
    return job;
  }

  /** The job.created outbox record of a job being added, built from its stored data (its secret is sealed for the job id). */
  private createdWebhookRecord(job: Job<T, R>, isDelayed: boolean): WebhookOutboxRecord | null {
    return buildAddedJobCreatedRecord({
      jobId: job.id,
      data: (job.data ?? {}) as WebhookJobSourceData & { transientSyncWait?: boolean },
      status: isDelayed ? 'delayed' : 'waiting',
      createdAt: job.timestamp,
    });
  }

  async getJob(id: string): Promise<Job<T, R> | undefined> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      const redis = this.redisClient;
      return this.redisOp(() => readStoredJobWithLogs(redis, this.getJobKey(id), MAX_JOB_LOGS, (raw) => this.hashToJob(raw)));
    }
    return this.memoryFallback.getJob(id);
  }

  /**
   * Lightweight status-only read for synchronous waiters: uses one `HMGET` of 6 scalar fields in Redis
   * (avoiding full `HGETALL` payloads and `LRANGE` log fetches) and delegates directly to
   * `memoryFallback.getJobWaitSnapshot` in-memory without re-entering monkey-patched `this.getJob`.
   */
  async getJobWaitSnapshot(id: string): Promise<JobWaitSnapshot<R> | undefined> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      const redis = this.redisClient;
      if (typeof (redis as { hmget?: unknown }).hmget === 'function') {
        return this.redisOp(() => readStoredJobWaitSnapshot<R>(redis, this.getJobKey(id)));
      }
      const job = await this.redisOp(() => readStoredJobWithLogs(redis, this.getJobKey(id), MAX_JOB_LOGS, (raw) => this.hashToJob(raw)));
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
    return this.memoryFallback.getJobWaitSnapshot(id);
  }

  private get stateKeysForQueries(): QueueStateKeys {
    return { waitingKey: this.waitingKey, delayedKey: this.delayedKey, activeKey: this.activeKey, completedKey: this.completedKey, failedKey: this.failedKey, cancelledKey: this.cancelledKey };
  }

  async getJobs(types: JobState[], start = 0, end = -1): Promise<Job<T, R>[]> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      try {
        const redis = this.redisClient;
        const requested = [...new Set(types)];
        const redisSliced =
          requested.length === 1 &&
          (requested[0] === 'waiting' || requested[0] === 'delayed') &&
          start >= 0 &&
          (end === -1 || end >= 0);
        const uniqueIds = await collectQueueJobIds(
          redis,
          this.stateKeysForQueries,
          requested,
          rethrowUnlessWrongType,
          redisSliced ? { start, end } : undefined
        );
        let slicedIds = uniqueIds;
        if (!redisSliced) {
          if (end >= 0) slicedIds = uniqueIds.slice(start, end + 1);
          else if (start > 0) slicedIds = uniqueIds.slice(start);
        }
        if (slicedIds.length === 0) return [];
        const jobKeys = slicedIds.map((id) => this.getJobKey(id));
        return await readStoredJobsWithLogs(redis, jobKeys, MAX_JOB_LOGS, (raw) => this.hashToJob(raw));
      } catch (err) {
        throw this.toQueueUnavailable(err);
      }
    }
    return this.memoryFallback.getJobs(types, start, end);
  }

  async getJobCounts(): Promise<JobCounts> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      try {
        return await readQueueJobCounts(this.redisClient, this.stateKeysForQueries, rethrowUnlessWrongType);
      } catch (err) {
        throw this.toQueueUnavailable(err);
      }
    }
    return this.memoryFallback.getJobCounts();
  }

  async oldestWaitingSince(): Promise<number | undefined> {
    const redis = this.redisClient;
    if (!redis) return this.memoryFallback.oldestWaitingSince();
    await this.assertRedisConnected();
    try {
      return await readOldestWaitingSince(
        redis,
        this.waitingKey,
        PRIORITY_SCORE_BAND,
        MAX_WAITING_BANDS,
        rethrowUnlessWrongType
      );
    } catch (err) {
      throw this.toQueueUnavailable(err);
    }
  }

  async getJobsByUser(
    userId: string,
    states?: JobState[],
    limit: number = 50,
    offset: number = 0,
    options: UserJobsOptions = {}
  ): Promise<Job<T, R>[]> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      try {
        return await readUserJobs(this.redisClient, {
          indexKey: this.getUserJobsKey(userId),
          jobKeyPrefix: this.getJobKey(''),
          states,
          limit,
          offset,
          toJob: (flat) => this.hashToJob(flatHashToRecord(flat)),
          // The index names the user's jobs; a job that says it is another user's (a damaged index) is never listed.
          excludeGraphNodes: options.excludeGraphNodes,
          summaryOnly: options.summaryOnly,
          before: options.before,
          tag: options.tag,
          exclude: (job) => {
            const data = job.data as { userId?: unknown; transientSyncWait?: unknown; tag?: unknown } | undefined;
            if (ownerOf(data) !== userId) return true;
            if (options.excludeGraphNodes === true && isGraphNode(job)) return true;
            if (data?.transientSyncWait) return true;
            if (options.tag !== undefined && data?.tag !== options.tag) return true;
            if (options.before) {
              if (job.timestamp > options.before.createdAt) return true;
              if (job.timestamp === options.before.createdAt && job.id >= options.before.id) return true;
            }
            return false;
          },
        });
      } catch (err) {
        throw this.toQueueUnavailable(err);
      }
    }
    return this.memoryFallback.getJobsByUser(userId, states, limit, offset, options);
  }

  async countJobsByUser(userId: string, states?: JobState[], cap: number = 100, options: UserJobsOptions = {}): Promise<number> {
    if (cap <= 0) return 0;
    if (!this.redisClient) return this.memoryFallback.countJobsByUser(userId, states, cap, options);
    await this.assertRedisConnected();
    try {
      return await countUserJobs(this.redisClient, { indexKey: this.getUserJobsKey(userId), jobKeyPrefix: this.getJobKey(''), states, cap, excludeGraphNodes: options.excludeGraphNodes });
    } catch (err) {
      throw this.toQueueUnavailable(err);
    }
  }

  /**
   * Removes up to `limit` jobs in state `type` that ended at least `grace` milliseconds ago, with their entry in the index
   * of their user, as BullMQ's Queue.clean; for `failed`, also the dead letters recorded before that time.
   */
  async clean(grace: number, limit: number, type: 'completed' | 'failed' | 'cancelled'): Promise<string[]> {
    const client = this.redisClient;
    if (!client) return this.memoryFallback.clean(grace, limit, type);
    await this.assertRedisConnected();
    const setKeysByType = { completed: this.completedKey, failed: this.failedKey, cancelled: this.cancelledKey };
    try {
      return await removeEndedBefore(client, this.keySpace, setKeysByType[type], Date.now() - grace, limit, type === 'failed');
    } catch (err) {
      throw this.toQueueUnavailable(err);
    }
  }

  async remove(id: string): Promise<boolean> {
    const client = this.redisClient;
    if (!client) return this.memoryFallback.remove(id);
    await this.assertRedisConnected();
    try {
      return await removeStoredJob(client, this.keySpace, id, true);
    } catch (err) {
      throw this.toQueueUnavailable(err);
    }
  }

  async forgetUser(userId: string, processed: ReadonlySet<string>): Promise<string[]> {
    if (!this.redisClient) return this.memoryFallback.forgetUser(userId, processed);
    await this.assertRedisConnected();
    return forgetUserJobs(this.redisClient, this.keySpace, userId, processed).catch((err: unknown) => {
      throw this.toQueueUnavailable(err);
    });
  }

  async cancelJob(id: string, reason: string = 'Cancelled by user'): Promise<boolean> {
    const client = this.redisClient;
    if (!client) {
      return this.memoryFallback.cancelJob(id, reason);
    }
    await this.assertRedisConnected();

    // Fail closed: a Redis error propagates instead of reporting a cancel that did not happen.
    const finishedOn = Date.now();
    const logEntry = `[${new Date(finishedOn).toISOString()}] Job cancelled: ${reason}`;
    const outcome = await this.redisOp(() =>
      evalQueueLua(
        client, CANCEL_JOB_LUA_SCRIPT, 6,
        this.getJobKey(id), this.waitingKey, this.delayedKey, this.activeKey, this.cancelledKey, this.getHeartbeatKey(id),
        id, reason, String(finishedOn), logEntry
      )
    );
    if (!Array.isArray(outcome)) {
      return false;
    }

    const [previousState, rawHash, listLogs] = outcome as [string, string[], string[]?];
    if (previousState === 'active') {
      this.abortLocalActiveJob(id, reason);
    }
    await this.publishEvent({ event: 'cancelled', jobId: id, reason });
    const cancelled = this.hashToJob(flatHashToRecord(rawHash));
    mergeStoredJobLogs(cancelled, listLogs, MAX_JOB_LOGS);
    await dropEndedData(client, this.keySpace, id, cancelled.opts?.removeDataOnFinish).catch((err: unknown) => {
      console.warn(`[DistributedBullMQAdapter:${this.name}] Could not drop the ended data of job ${id}:`, err);
    });
    this.emit('cancelled', cancelled);
    return true;
  }

  async getDlqEntries(): Promise<DlqEntry<T>[]> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      try {
        return await readDeadLetters<T>(this.redisClient, this.dlqKey);
      } catch (err) {
        throw this.toQueueUnavailable(err);
      }
    }
    return this.memoryFallback.getDlqEntries ? this.memoryFallback.getDlqEntries() : [];
  }

  async moveToDlq(job: Job<T, R>, reason: string): Promise<void> {
    if (this.redisClient && this.redisConnected) {
      try {
        const entry = buildDlqEntry(job, reason);
        await addDeadLetter(this.redisClient, this.dlqKey, entry);
        this.emit('dlq', entry);
      } catch (err) {
        this.logQueueFailure('error', 'moveToDlq', `Failed to move job ${job.id} to dead-letter queue`, err);
      }
      return;
    }
    if (this.memoryFallback.moveToDlq) {
      await this.memoryFallback.moveToDlq(job, reason);
    }
  }

  async purgeDlq(): Promise<number> {
    if (this.redisClient) {
      await this.assertRedisConnected();
      try {
        return await purgeDeadLetters(this.redisClient, this.dlqKey);
      } catch (err) {
        throw this.toQueueUnavailable(err);
      }
    }
    return this.memoryFallback.purgeDlq ? this.memoryFallback.purgeDlq() : 0;
  }

  async migrateDeadLetters(apply: boolean): Promise<DeadLetterMigration> {
    const client = this.redisClient;
    if (!client) return { letters: 0, indexed: 0, unindexed: 0, unreadable: 0, moved: 0, applied: false };
    await this.assertRedisConnected();
    try {
      return await migrateDeadLetters(client, this.dlqKey, apply);
    } catch (err) {
      throw this.toQueueUnavailable(err);
    }
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    if (this.redisClient && !this.redisConnected) {
      return { ok: false, latencyMs: Date.now() - start };
    }
    if (this.redisClient) {
      try {
        await this.redisClient.ping();
        return { ok: true, latencyMs: Date.now() - start };
      } catch {
        return { ok: false, latencyMs: Date.now() - start };
      }
    }
    return { ok: true, latencyMs: Date.now() - start };
  }

  async close(): Promise<void> {
    this.detachConnectionListeners?.();
    this.detachConnectionListeners = null;
    if (this.sharedRedisHandle) {
      if (this.sharedMessageHandler) {
        this.sharedRedisHandle.unsubscribe(this.eventsChannel, this.sharedMessageHandler);
        this.sharedMessageHandler = null;
      }
      const handle = this.sharedRedisHandle;
      this.sharedRedisHandle = null;
      this.redisClient = null;
      await handle.release();
    } else {
      if (this.subClient) {
        try {
          await this.subClient.quit();
        } catch {}
        this.subClient = null;
      }
      if (this.redisClient) {
        try {
          await this.redisClient.quit();
        } catch {}
        this.redisClient = null;
      }
    }
    this.redisConnected = false;
    this.localActiveJobs.clear();
    await this.memoryFallback.close();
    this.removeAllListeners();
  }

  async _popNextWaiting(opts: PopOptions = {}): Promise<Job<T, R> | undefined> {
    if (this.redisClient && this.redisConnected) {
      try {
        // Atomically promote due delayed jobs, pick the next waiting job (the fairest owner's within its priority band), mark it
        // active under a fresh attempt token, and start its heartbeat in one round trip.
        const now = Date.now();
        const attemptToken = this.nextAttemptToken();
        const popped = await evalQueueLua(
          this.redisClient, POP_NEXT_WAITING_JOB_LUA_SCRIPT, 5,
          this.waitingKey, this.activeKey, this.jobKeyPrefix, this.heartbeatKeyPrefix, this.delayedKey,
          String(now), String(STALL_TIMEOUT_MS), attemptToken, '50', '',
          String(TENANT_FAIR_SCAN_WINDOW), String(TENANT_FAIR_SCAN_LIMIT), String(tenantActiveLimitFor(this.name)), ...(opts.blockedTenants ?? [])
        );
        if (!Array.isArray(popped) || popped.length === 0) {
          return undefined;
        }
        const job = this.hashToJob(flatHashToRecord(popped as string[]));
        job._attemptToken = attemptToken;
        if (job.attemptsMade > 0 && typeof (this.redisClient as { lrange?: unknown }).lrange === 'function') {
          const priorLogs = await this.redisClient.lrange(`${this.getJobKey(job.id)}:logs`, 0, -1);
          mergeStoredJobLogs(job, priorLogs, MAX_JOB_LOGS);
        }
        return job;
      } catch (err) {
        console.error(`[DistributedBullMQAdapter:${this.name}] Failed to pop the next waiting job:`, err);
        return undefined;
      }
    }
    return this.memoryFallback._popNextWaiting(opts);
  }

  private readonly agedOut = new AgedEndedRemoval();

  private async keepEndedJobs(job: Job<T, R>, state: 'completed' | 'failed', keep: KeepJobs): Promise<void> {
    const client = this.redisClient;
    if (!client) return;
    try {
      const userId = ownerOf(job.data);
      if (keep.count === 0) {
        await removeStoredJob(client, this.keySpace, job.id);
        if (userId) await removeFromUserIndices(client, this.getUserJobsKey(userId), job.id);
        return;
      }
      await dropEndedData(client, this.keySpace, job.id, job.opts?.removeDataOnFinish);
      if (keep.age !== undefined) await this.agedOut.run(client, this.keySpace, state === 'completed' ? this.completedKey : this.failedKey, state, keep.age * 1000, job.finishedOn);
      if (keep.count !== undefined && keep.count > 0) {
        await keepNewestEnded(client, this.keySpace, state === 'completed' ? this.completedKey : this.failedKey, keep.count);
      }
    } catch (err) {
      console.warn(`[DistributedBullMQAdapter:${this.name}] Could not apply the retention of ended job ${job.id}:`, err);
    }
  }

  async _claimDeadline(job: Job<T, R>, candidateAt: number): Promise<number | undefined> {
    if (!this.redisClient || !this.redisConnected) {
      return candidateAt;
    }
    try {
      const recorded = Number(await evalQueueLua(this.redisClient, CLAIM_DEADLINE_LUA_SCRIPT, 1, this.getJobKey(job.id), String(candidateAt)));
      if (recorded === CLAIM_DEADLINE_NO_JOB) return undefined;
      return Number.isFinite(recorded) && recorded > 0 ? recorded : candidateAt;
    } catch (err) {
      // The store is unreachable: this attempt runs under its own timer, and the completion write will fail or
      // succeed on its own terms.
      console.warn(`[Queue:${this.name}] Could not record the deadline of job ${job.id}:`, err);
      return candidateAt;
    }
  }

  async _requeue(job: Job<T, R>, delayMs: number = 0): Promise<boolean> {
    if (!this.redisClient || !this.redisConnected) {
      return this.memoryFallback._requeue(job, delayMs);
    }
    try {
      const now = Date.now();
      const priorityScore = calculateJobPriorityScore(job.opts?.priority, now);
      const moved = await evalQueueLua(
        this.redisClient, REQUEUE_JOB_LUA_SCRIPT, 5,
        this.getJobKey(job.id), this.activeKey, this.waitingKey, this.delayedKey, this.getHeartbeatKey(job.id),
        job.id, String(job.attemptsMade), job.failedReason || '', String(Math.max(0, delayMs)), String(now), job._attemptToken ?? '', String(priorityScore)
      );
      if (Number(moved) !== 1) {
        return false;
      }
      if (delayMs <= 0) {
        await this.publishEvent({ event: 'waiting', jobId: job.id });
        this.emit('waiting', job);
      }
      return true;
    } catch (err) {
      // The job stays active without a heartbeat, so the stalled sweep will recover it.
      console.error(`[DistributedBullMQAdapter:${this.name}] Failed to requeue job ${job.id}:`, err);
      return false;
    }
  }

  private completionWebhookRecord(job: Job<T, R>, result: R): WebhookOutboxRecord | undefined {
    return buildJobWebhookRecord({
      event: 'job.completed',
      jobId: String(job.id),
      data: (job.data ?? {}) as WebhookJobSourceData,
      payload: (result ?? {}) as Record<string, unknown>,
      createdAt: job.finishedOn ?? Date.now(),
    }) ?? undefined;
  }

  private failureWebhookRecord(job: Job<T, R>): WebhookOutboxRecord | undefined {
    const data = job.data as WebhookJobSourceData | undefined;
    return buildJobWebhookRecord({
      event: 'job.failed',
      jobId: String(job.id),
      data: (data ?? {}) as WebhookJobSourceData,
      payload: {
        jobId: job.id,
        error: job.failedReason,
        originalFilename: data?.originalFilename,
      },
      createdAt: job.finishedOn ?? Date.now(),
    }) ?? undefined;
  }

  async _onJobCompleted(job: Job<T, R>, result: R): Promise<boolean> {
    const client = this.redisClient;
    if (!client || !this.redisConnected) {
      return this.memoryFallback._onJobCompleted(job, result);
    }
    const webhookRecord = this.completionWebhookRecord(job, result);
    const finishedOn = String(job.finishedOn || Date.now());
    const returnValue = result === undefined ? '' : JSON.stringify(result);
    const keep = keepJobsOf(job.opts?.removeOnComplete);
    let lastError: unknown;
    for (let commitAttempt = 1; commitAttempt <= COMPLETION_COMMIT_MAX_ATTEMPTS; commitAttempt++) {
      if (commitAttempt > 1) {
        const delayMs = COMPLETION_COMMIT_RETRY_BASE_DELAY_MS * 2 ** (commitAttempt - 2);
        console.warn(
          `[DistributedBullMQAdapter:${this.name}] Retrying completion of job ${job.id} in ${delayMs}ms (${commitAttempt}/${COMPLETION_COMMIT_MAX_ATTEMPTS}):`,
          lastError
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      try {
        const jobKey = this.getJobKey(job.id);
        const committed = await evalQueueLua(
          client, COMPLETE_JOB_LUA_SCRIPT, 5,
          jobKey, this.activeKey, this.completedKey, this.getHeartbeatKey(job.id), `${jobKey}:complete_receipt`,
          job.id, finishedOn, returnValue, String(job.attemptsMade), keep.count === 0 ? '1' : '0', job._attemptToken ?? '',
          webhookRecord ? JSON.stringify(webhookRecord) : ''
        );
        if (Number(committed) !== 1) {
          console.warn(
            `[DistributedBullMQAdapter:${this.name}] Discarded completion of job ${job.id}: this attempt no longer owns it.`
          );
          return false;
        }
        if (webhookRecord) {
          markJobWebhookOutboxRecorded(job, 'job.completed');
          await drainRedisWebhookOutbox(client, jobWebhookOutboxKey(jobKey));
        }
        await this.publishEvent({ event: 'completed', jobId: job.id, result });
        await this.keepEndedJobs(job, 'completed', keep);
        return true;
      } catch (err) {
        lastError = err;
      }
    }
    // The job stays active without a heartbeat, so the stalled sweep will run it again.
    console.error(
      `[DistributedBullMQAdapter:${this.name}] Failed to record completion of job ${job.id} after ${COMPLETION_COMMIT_MAX_ATTEMPTS} attempts:`,
      lastError
    );
    return false;
  }

  async _onJobFailed(job: Job<T, R>, err: unknown): Promise<boolean> {
    const client = this.redisClient;
    if (!client || !this.redisConnected) {
      return this.memoryFallback._onJobFailed(job, err);
    }
    const webhookRecord = this.failureWebhookRecord(job);
    const keep = keepJobsOf(job.opts?.removeOnFail);
    const finishedOn = String(job.finishedOn || Date.now());
    const stacktrace = JSON.stringify(job.stacktrace || []);
    const jobKey = this.getJobKey(job.id);
    let lastError: unknown;
    for (let commitAttempt = 1; commitAttempt <= COMPLETION_COMMIT_MAX_ATTEMPTS; commitAttempt++) {
      if (commitAttempt > 1) {
        const delayMs = COMPLETION_COMMIT_RETRY_BASE_DELAY_MS * 2 ** (commitAttempt - 2);
        console.warn(
          `[DistributedBullMQAdapter:${this.name}] Retrying failure recording of job ${job.id} in ${delayMs}ms (${commitAttempt}/${COMPLETION_COMMIT_MAX_ATTEMPTS}):`,
          lastError
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      try {
        const committed = await evalQueueLua(
          client, FAIL_JOB_LUA_SCRIPT, 5,
          jobKey, this.activeKey, this.failedKey, this.getHeartbeatKey(job.id), `${jobKey}:fail_receipt`,
          job.id, finishedOn, job.failedReason ?? '', stacktrace,
          String(job.attemptsMade), keep.count === 0 ? '1' : '0', job._attemptToken ?? '',
          job.failedCode ?? '', String(job.failedStatus ?? ''), job.failedRefusalCode ?? '',
          webhookRecord ? JSON.stringify(webhookRecord) : ''
        );
        if (Number(committed) !== 1) {
          console.warn(
            `[DistributedBullMQAdapter:${this.name}] Discarded failure of job ${job.id}: it is no longer active.`
          );
          return false;
        }
        if (webhookRecord) {
          markJobWebhookOutboxRecorded(job, 'job.failed');
          await drainRedisWebhookOutbox(client, jobWebhookOutboxKey(jobKey));
        }
        await this.publishEvent({ event: 'failed', jobId: job.id, error: job.failedReason, failedCode: job.failedCode, failedStatus: job.failedStatus, failedRefusalCode: job.failedRefusalCode });
        await this.keepEndedJobs(job, 'failed', keep);
        return true;
      } catch (redisErr) {
        lastError = redisErr;
      }
    }
    // The job stays active without a heartbeat, so the stalled sweep will recover it.
    console.error(
      `[DistributedBullMQAdapter:${this.name}] Failed to record failure of job ${job.id} after ${COMPLETION_COMMIT_MAX_ATTEMPTS} attempts:`,
      lastError
    );
    return false;
  }

  /**
   * Redis mode: while the worker runs `job`, refreshes its heartbeat key every HEARTBEAT_INTERVAL_MS
   * and watches for a cancel from another process. Returns a function that stops the supervision.
   */
  _monitorActiveJob(job: Job<T, R>): () => void {
    if (!this.redisClient || !this.redisConnected) {
      // In-process fallback: cancelJob aborts the shared job object directly.
      return () => undefined;
    }
    this.localActiveJobs.set(job.id, job);
    const timer = setInterval(() => {
      void this.refreshHeartbeat(job);
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    return () => {
      clearInterval(timer);
      if (this.localActiveJobs.get(job.id) === job) {
        this.localActiveJobs.delete(job.id);
      }
    };
  }

  /**
   * Refreshes the heartbeat of the attempt `job` belongs to. Aborts the attempt when the job was
   * cancelled elsewhere, or when another attempt took it over (the refresh is then refused).
   */
  private async refreshHeartbeat(job: Job<T, R>): Promise<void> {
    const client = this.redisClient;
    if (!client || !this.redisConnected) {
      return;
    }
    try {
      const reply = (await evalQueueLua(
        client, REFRESH_HEARTBEAT_LUA_SCRIPT, 2,
        this.getJobKey(job.id), this.getHeartbeatKey(job.id),
        String(Date.now()), String(STALL_TIMEOUT_MS), job._attemptToken ?? ''
      )) as [string, string];
      const [outcome, detail] = reply;
      if (outcome === 'cancelled') {
        this.abortLocalActiveJob(job.id, detail);
      } else if (outcome === 'lost') {
        console.warn(
          `[DistributedBullMQAdapter:${this.name}] Attempt of job ${job.id} lost ownership (job is now ${detail || 'missing'}); aborting it.`
        );
        job._abortAttempt(new JobOwnershipLostError(job.id));
      }
    } catch (err) {
      console.warn(`[DistributedBullMQAdapter:${this.name}] Heartbeat refresh failed for job ${job.id}:`, err);
    }
  }

  /**
   * Redis mode: moves active jobs whose heartbeat expired back to waiting, or to failed plus the DLQ
   * once their attempts are exhausted. Returns the jobs it failed so the worker can report them.
   */
  async _recoverStalledJobs(): Promise<Job<T, R>[]> {
    const client = this.redisClient;
    if (!client || !this.redisConnected) {
      return [];
    }
    const [requeuedIds, failedIds] = (await evalQueueLua(
      client, RECOVER_STALLED_JOBS_LUA_SCRIPT, 5,
      this.activeKey, this.waitingKey, this.failedKey, this.jobKeyPrefix, this.heartbeatKeyPrefix,
      String(Date.now()), STALLED_JOB_FAILURE_REASON
    )) as [string[], string[]];

    if (requeuedIds.length > 0) {
      console.warn(
        `[DistributedBullMQAdapter:${this.name}] Requeued stalled jobs: ${requeuedIds.join(', ')}`
      );
      await this.publishEvent({ event: 'waiting' });
      this.emit('waiting');
    }

    const failedJobs: Job<T, R>[] = [];
    const outboxKeys: string[] = [];
    if (failedIds.length > 0) {
      const resolvedJobs = this.redisClient
        ? (await readJobHashes(this.redisClient, failedIds.map((id) => this.getJobKey(id)))).map((hash) =>
            hash.id ? this.hashToJob(hash) : undefined
          )
        : await Promise.all(failedIds.map((jobId) => this.getJob(jobId)));
      for (let i = 0; i < failedIds.length; i++) {
        const jobId = failedIds[i];
        const job = resolvedJobs[i];
        if (!job) {
          console.error(`[DistributedBullMQAdapter:${this.name}] Stalled job ${jobId} vanished before DLQ transfer.`);
          continue;
        }
        // The sweep script stored the job.failed webhook record in the same call that failed the job.
        const webhookData = job.data as WebhookJobSourceData | undefined;
        if (typeof webhookData?.webhookUrl === 'string' && webhookData.webhookUrl !== '') {
          markJobWebhookOutboxRecorded(job, 'job.failed');
          outboxKeys.push(jobWebhookOutboxKey(this.getJobKey(jobId)));
        }
        await this.moveToDlq(job, STALLED_JOB_FAILURE_REASON);
        await this.keepEndedJobs(job, 'failed', keepJobsOf(job.opts?.removeOnFail));
        failedJobs.push(job);
        await this.publishEvent({ event: 'failed', jobId: job.id, error: STALLED_JOB_FAILURE_REASON });
      }
      for (const outboxKey of outboxKeys) {
        await drainRedisWebhookOutbox(client, outboxKey);
      }
    }
    if (failedJobs.length > 0) {
      console.warn(
        `[DistributedBullMQAdapter:${this.name}] Failed stalled jobs with exhausted attempts: ${failedIds.join(', ')}`
      );
    }
    return failedJobs;
  }
}

/**
 * Factory for creating Queue engine instances based on environment configuration.
 */
export function createQueueEngine<T = unknown, R = unknown>(
  name: string,
  options?: { distributed?: boolean; redis?: RedisConnectionOptions }
): IQueueEngine<T, R> {
  const shouldUseDistributed =
    options?.distributed ??
    Boolean(hasConfiguredRedisForRole('queue') || options?.redis?.url || options?.redis?.host || options?.redis?.redisClient);

  if (shouldUseDistributed) {
    return new DistributedBullMQAdapter<T, R>(name, options?.redis);
  }

  return new Queue<T, R>(name);
}

export { subscribeToJobTelemetry, TERMINAL_TELEMETRY_EVENTS, type JobTelemetryEvent } from './job-telemetry';
