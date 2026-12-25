import { Queue, Worker, Job, createQueueEngine, DEFAULT_QUEUE_KEY_PREFIX, IQueueEngine, WorkerOptions, type JobState, type UserJobsOptions } from './bullmq-engine';
import { readConfigVar } from '../config';
import type { ConversionJobData, ConversionJobResult, ResourceClass } from '../types';
import { storageProvider } from '../storage';
import { releaseResultHold } from '../storage/retention-service';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { leaseToHandedOffWork } from '../api-keys/hand-off';
import { chargeOptionsOf } from '../api-keys/conversion-charge';
import { baseCredits } from '../billing/credits';
import { webhookDispatcher } from '../api-keys/webhook-dispatcher';
import {
  buildJobWebhookRecord,
  drainMemoryWebhookOutbox,
  hasJobWebhookOutboxRecorded,
  markJobWebhookOutboxRecorded,
  recordMemoryWebhookOutbox,
  startWebhookOutboxRelay,
  stopWebhookOutboxRelay,
  WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX,
  type WebhookJobSourceData,
} from '../api-keys/webhook-outbox';
import { processNodeJob } from './node-processor';
import { recordJobResultInHistory } from './job-history';
import { isFinalFailure } from './job-failure';
import { publicErrorFailureMessage } from '../api/typed-failure-response';
import { refusalCodeList } from '../refusal-codes';
import { dispatchEngine } from './dispatch-engine';
import {
  parseVersionedEngineQueueToken,
  resolveResourceClass,
  resolveVersionedEngineQueueName,
} from './resource-class';
import { endedJobRetentionMs, legacyJobTimeoutMs } from './enqueue';
import { graphScheduler } from './graph/scheduler';
import { recordJobCompleted, recordJobFailed } from '../metrics/recorders';
import { withRedisLeaderLock } from '../redis/leader-lock';
import {
  hasLiveQueueWorkerForQueue,
  registerLiveWorkerHeartbeat,
  unregisterLiveWorkerHeartbeat,
} from './worker-presence';
import { tenantSlotOptions } from './tenant-fairness';

// 1. Initialize Conversion Queue (Pluggable In-Memory or Distributed Redis/BullMQ Engine)
export const conversionQueue: IQueueEngine<ConversionJobData, ConversionJobResult> =
  createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs');

export const resourceQueues: Record<ResourceClass, IQueueEngine<ConversionJobData, ConversionJobResult>> = {
  light: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:light'),
  cpu: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:cpu'),
  memory: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:memory'),
  gpu: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:gpu'),
};

export const allConversionQueues: readonly IQueueEngine<ConversionJobData, ConversionJobResult>[] = [
  conversionQueue,
  resourceQueues.light,
  resourceQueues.cpu,
  resourceQueues.memory,
  resourceQueues.gpu,
];

const MAX_VERSIONED_ENGINE_QUEUES = 32;
const versionedEngineQueues = new Map<string, IQueueEngine<ConversionJobData, ConversionJobResult>>();

function forwardQueueEvents(q: IQueueEngine<ConversionJobData, ConversionJobResult>): void {
  q.on('waiting', (job) => {
    conversionQueue.emit('waiting', job);
  });
  q.on('progress', (job, progress) => {
    conversionQueue.emit('progress', job, progress);
  });
  q.on('completed', (job, result) => {
    conversionQueue.emit('completed', job, result);
  });
  q.on('failed', (job, err) => {
    conversionQueue.emit('failed', job, err);
  });
  q.on('cancelled', (job) => {
    conversionQueue.emit('cancelled', job);
  });
}

function secondaryConversionQueues(): IQueueEngine<ConversionJobData, ConversionJobResult>[] {
  return [...Object.values(resourceQueues), ...versionedEngineQueues.values()];
}

/**
 * Returns or creates the queue engine for an explicit versioned engine lane (`easyconvert-jobs:engine:<id>@<ver>`).
 * Returns null if `tokenOrQueueName` is not a valid versioned engine queue identifier or the cache cap is reached.
 */
export function getVersionedEngineQueue(
  tokenOrQueueName: string
): IQueueEngine<ConversionJobData, ConversionJobResult> | null {
  const parsed = parseVersionedEngineQueueToken(tokenOrQueueName);
  if (!parsed) return null;
  const existing = versionedEngineQueues.get(parsed.queueName);
  if (existing) return existing;
  if (versionedEngineQueues.size >= MAX_VERSIONED_ENGINE_QUEUES) return null;
  const created = createQueueEngine<ConversionJobData, ConversionJobResult>(parsed.queueName);
  forwardQueueEvents(created);
  versionedEngineQueues.set(parsed.queueName, created);
  return created;
}

/**
 * Routes a pinned `engine` + `engineVersion` job to its dedicated versioned engine queue when at least
 * one live worker explicitly advertises that queue, falling back to the standard resource-class queue otherwise.
 */
export async function resolveTargetQueueForConversion(
  resourceClass: ResourceClass,
  options?: { engine?: string; engineVersion?: string }
): Promise<IQueueEngine<ConversionJobData, ConversionJobResult>> {
  const versionedQueueName = resolveVersionedEngineQueueName(options?.engine, options?.engineVersion);
  if (versionedQueueName !== null && (await hasLiveQueueWorkerForQueue(versionedQueueName))) {
    const versionedQueue = getVersionedEngineQueue(versionedQueueName);
    if (versionedQueue) return versionedQueue;
  }
  return getQueueForResourceClass(resourceClass);
}

/**
 * Standard Conversion Job Processor for in-process fallback / development workers.
 * Delegates to canonical shared node processor with the shared conversion dispatcher.
 */
export async function processConversionJob(
  job: Job<ConversionJobData, ConversionJobResult>
): Promise<ConversionJobResult> {
  return processNodeJob(job, dispatchEngine, storageProvider);
}

/**
 * Tells the graph scheduler that the job of a graph node ended without a result: its last attempt failed, the stalled
 * sweep failed it, or it was cancelled. Every end of a node job raises one of those events, so each reaches the scheduler
 * however the node ended, also when the node never ran its own failure path (a stalled or killed worker, a cancel by an
 * operator). A node that already ended is ignored by the scheduler, so a second report changes nothing.
 */
async function reportGraphNodeEnded(job: Job<ConversionJobData, ConversionJobResult>, reason: string, failure?: unknown): Promise<void> {
  const graphId = job.data?.graphId;
  const nodeId = job.data?.graphNodeId;
  if (!graphId || !nodeId) return;
  try {
    await graphScheduler.onNodeFailed(graphId, nodeId, reason, ...refusalCodeList(failure));
  } catch (graphErr) {
    console.error(`[ConversionQueue] Failed to fail graph node ${nodeId} of ${graphId}:`, graphErr);
  }
}

const QUOTA_SETTLE_RETRY_DELAYS_MS = [100, 300] as const;

async function retryQuotaSettlement<T>(op: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= QUOTA_SETTLE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
      if (attempt < QUOTA_SETTLE_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, QUOTA_SETTLE_RETRY_DELAYS_MS[attempt]));
      }
    }
  }
  throw lastErr;
}

const pendingLifecycleTasks = new Set<Promise<void>>();

function trackLifecycleTask(task: Promise<void>): Promise<void> {
  const settled = task
    .catch(() => undefined)
    .finally(() => {
      pendingLifecycleTasks.delete(settled);
    });
  pendingLifecycleTasks.add(settled);
  return settled;
}

/**
 * Waits for every in-flight `attachJobLifecycleListeners` and `attachInputCleanupOnCompletion`
 * async handler (quota commit/rollback, graph failure reporting, history, input release, outbox drain)
 * to settle before worker exit or recycle.
 */
export async function flushPendingLifecycleListeners(): Promise<void> {
  while (pendingLifecycleTasks.size > 0) {
    const batch = Array.from(pendingLifecycleTasks);
    await Promise.allSettled(batch);
  }
}

/**
 * Attaches unified job lifecycle event listeners for 2-phase quota accounting and webhook dispatching.
 * Shared across both in-process and dedicated OCI backend daemon workers.
 */
export function attachJobLifecycleListeners(
  worker: Worker<ConversionJobData, ConversionJobResult>
): void {
  if (worker instanceof Worker) {
    webhookDispatcher.getWorker();
  }
  // The worker emits `completed` and `failed` once per job, at its end, so each counts one job (src/lib/metrics, docs/slo.md).
  worker.on('completed', (job: Job<ConversionJobData, ConversionJobResult>) => recordJobCompleted(job));
  worker.on('failed', (job: Job<ConversionJobData, ConversionJobResult>, err: unknown) => recordJobFailed(job, err));
  // The result joins its owner's history on a listener of its own, so a webhook that is slow to answer does not delay it.
  worker.on('completed', (job: Job<ConversionJobData, ConversionJobResult>, result: ConversionJobResult) =>
    trackLifecycleTask(recordJobResultInHistory(job, result))
  );

  // A worker that takes a job renews its reservation to the lease of handed-off work, so a job whose request could not tell
  // that it was stored is still charged however long it runs, when a worker takes it within the provisional lease.
  worker.on('active', (job: Job<ConversionJobData, ConversionJobResult>) =>
    trackLifecycleTask(
      (async () => {
        if (job.data?.reservationId) await leaseToHandedOffWork(job.data.reservationId);
      })()
    )
  );

  worker.on(
    'completed',
    (job: Job<ConversionJobData, ConversionJobResult>, result: ConversionJobResult) =>
      trackLifecycleTask(
        (async () => {
          // 2-Phase Quota: Commit quota upon successful conversion
          if (job.data?.reservationId) {
            try {
              // The reservation holds the credits of the pair's class; the minutes the conversion ran beyond the first are charged on top.
              const isToolJob = Boolean(job.data.toolJob);
              const isCaptureJob = Boolean(job.data.captureJob);
              let chargeFrom = job.data.sourceFormat;
              if (isToolJob) chargeFrom = job.data.toolJob!.tool;
              else if (isCaptureJob) chargeFrom = 'capture.website';
              const chargeOpts = chargeOptionsOf({
                from: chargeFrom,
                to: isToolJob ? undefined : job.data.targetFormat,
                base: isToolJob || isCaptureJob ? 1 : baseCredits(job.data.sourceFormat, job.data.targetFormat),
                processingMs: result.durationMs,
                apiKeyId: job.data.apiKeyId,
                requestId: job.data.requestId,
              });
              await retryQuotaSettlement(() => redisKeyStore.commitQuota(job.data.reservationId!, chargeOpts));
            } catch (err) {
              console.error(
                `[ConversionQueue] Failed to commit quota for reservation ${job.data.reservationId}:`,
                err
              );
            }
          }

          // The queue recorded the completed webhook beside the result; fake workers and stalled-job
          // paths that bypassed the queue record it here and drain the outbox.
          const completedPayload = (result ?? {}) as unknown as Record<string, unknown>;
          if (!hasJobWebhookOutboxRecorded(job, 'job.completed')) {
            const record = buildJobWebhookRecord({
              event: 'job.completed',
              jobId: String(job.id),
              data: (job.data ?? {}) as WebhookJobSourceData,
              payload: completedPayload,
              createdAt: job.finishedOn ?? Date.now(),
            });
            if (record) {
              recordMemoryWebhookOutbox(record);
              markJobWebhookOutboxRecorded(job, 'job.completed');
            }
          }
          const completedOwner = job.data?.userId;
          if (completedOwner && !job.data?.transientSyncWait) {
            const { fanOutWebhookEventToSubscriptions } = await import('../webhooks/dispatch');
            await fanOutWebhookEventToSubscriptions({
              ownerUserId: completedOwner,
              event: 'job.completed',
              data: completedPayload,
              sourceId: String(job.id),
            });
          }
          await drainMemoryWebhookOutbox();
        })()
      )
  );

  worker.on(
    'failed',
    (job: Job<ConversionJobData, ConversionJobResult>, err: unknown) =>
      trackLifecycleTask(
        (async () => {
          // Only a successful conversion is charged: every unrecoverable failure, a job past its deadline included, rolls
          // the reservation back (QA decision 2026-10-10).
          if (job.data?.reservationId) {
            try {
              await retryQuotaSettlement(() => redisKeyStore.rollbackQuota(job.data.reservationId!));
            } catch (rollbackErr) {
              console.error(
                `[ConversionQueue] Failed to rollback quota for reservation ${job.data.reservationId}:`,
                rollbackErr
              );
            }
          }

          // The worker emits `failed` once, for the last attempt of a job, so a graph node is failed in its graph here.
          await reportGraphNodeEnded(job, err instanceof Error ? err.message : String(err), err);

          // Sync tool-job-store and upload cleanup on final failure paths that bypass processQueuedToolJob
          // (such as pre-expired deadlines or stalled jobs exhausting attempts). failToolJob is an atomic CAS
          // from queued/running and is a safe no-op if processQueuedToolJob already moved the job to a terminal state.
          if (job.data?.toolJob) {
            const cleanupKeys = job.data.toolJob.cleanupUploadKeys ?? job.data.toolJob.storedRefs.map((ref) => ref.key);
            if (cleanupKeys.length > 0) {
              const { cleanupQueuedToolUploads } = await import('../tools/queued-tool-runner');
              await cleanupQueuedToolUploads(storageProvider, cleanupKeys).catch(() => undefined);
            }
            if (!job.data.transientSyncWait) {
              const { failToolJob } = await import('../tools/tool-job-store');
              await failToolJob(job.id, publicErrorFailureMessage(err)).catch(() => undefined);
            }
          }

          const failedData = (job.data ?? {}) as WebhookJobSourceData;
          const failedPayload = {
            jobId: job.id,
            error: job.failedReason,
            originalFilename: failedData.originalFilename,
          };
          if (!hasJobWebhookOutboxRecorded(job, 'job.failed')) {
            const record = buildJobWebhookRecord({
              event: 'job.failed',
              jobId: String(job.id),
              data: failedData,
              payload: failedPayload,
              createdAt: job.finishedOn ?? Date.now(),
            });
            if (record) {
              recordMemoryWebhookOutbox(record);
              markJobWebhookOutboxRecorded(job, 'job.failed');
            }
          }
          if (failedData.userId && !job.data?.transientSyncWait) {
            const { fanOutWebhookEventToSubscriptions } = await import('../webhooks/dispatch');
            await fanOutWebhookEventToSubscriptions({
              ownerUserId: failedData.userId,
              event: 'job.failed',
              data: failedPayload,
              sourceId: String(job.id),
            });
          }
          await drainMemoryWebhookOutbox();
        })()
      )
  );
}

/**
 * Ends the hold of a job on its input once the worker has recorded its completion or its last failure; an upload no
 * other job holds is deleted after a short grace period (see `releaseResultHold`). Attach it to every worker that
 * runs processConversionJob.
 */
export function attachInputCleanupOnCompletion(
  worker: Worker<ConversionJobData, ConversionJobResult>
): void {
  worker.on('completed', (job: Job<ConversionJobData, ConversionJobResult>) => {
    if (job.data?.storageKey) {
      return trackLifecycleTask(Promise.resolve(releaseResultHold(job.data.storageKey, job.id)).then(() => undefined));
    }
    return undefined;
  });
  worker.on('failed', (job: Job<ConversionJobData, ConversionJobResult>, err: unknown) => {
    if (job.data?.storageKey && isFinalFailure(job, err)) {
      return trackLifecycleTask(Promise.resolve(releaseResultHold(job.data.storageKey, job.id)).then(() => undefined));
    }
    return undefined;
  });
}

const pendingCancellationTasks = new Set<Promise<void>>();

/**
 * Waits for every in-flight `attachJobCancellationListeners` handler (input release,
 * graph notification, upload cleanup, quota rollback) triggered by `cancelled` events
 * to settle before short-lived processes such as operator CLI commands exit.
 */
export async function flushPendingCancellationListeners(): Promise<void> {
  while (pendingCancellationTasks.size > 0) {
    const batch = Array.from(pendingCancellationTasks);
    await Promise.allSettled(batch);
  }
}

/**
 * Owns the quota refund and the release of the input for cancelled jobs. The engine emits `cancelled` once per cancelled
 * job, in the process whose cancelJob won the transition, so every cancel path refunds exactly once. Attach it to one
 * queue only: the resource queues pass their `cancelled` events on to the default queue, which holds it.
 */
export function attachJobCancellationListeners(
  queue: IQueueEngine<ConversionJobData, ConversionJobResult>
): void {
  queue.on('cancelled', (job: Job<ConversionJobData, ConversionJobResult>) => {
    const task = (async () => {
      // A cancelled job never runs again, so it no longer needs its input, and a graph node it ran ended without a result.
      if (job.data?.storageKey) {
        await releaseResultHold(job.data.storageKey, job.id);
      }
      await reportGraphNodeEnded(job, job.failedReason || 'The job was cancelled.');
      const cleanupKeys = [
        ...(job.data?.toolJob
          ? (job.data.toolJob.cleanupUploadKeys ?? job.data.toolJob.storedRefs.map((ref) => ref.key))
          : []),
        ...(job.data?.archiveInspect?.cleanupUploadKeys ?? []),
        ...(job.data?.metadataInspect?.cleanupUploadKeys ?? []),
      ];
      if (cleanupKeys.length > 0) {
        const { cleanupQueuedToolUploads } = await import('../tools/queued-tool-runner');
        await cleanupQueuedToolUploads(storageProvider, cleanupKeys).catch(() => undefined);
      }
      if (!job.data?.reservationId) {
        return;
      }
      try {
        await redisKeyStore.rollbackQuota(job.data.reservationId);
      } catch (err) {
        console.error(
          `[ConversionQueue] Failed to rollback quota for cancelled job ${job.id} (reservation ${job.data.reservationId}):`,
          err
        );
      }
    })().finally(() => {
      pendingCancellationTasks.delete(task);
    });
    pendingCancellationTasks.add(task);
  });
}

attachJobCancellationListeners(conversionQueue);

/**
 * Returns queue engine designated for the given resource class.
 */
export function getQueueForResourceClass(
  resourceClass: ResourceClass
): IQueueEngine<ConversionJobData, ConversionJobResult> {
  return resourceQueues[resourceClass] || conversionQueue;
}

/**
 * Resolves the appropriate resource queue for a conversion job based on formats, size, and options.
 */
export function getQueueForJob(
  jobData: Partial<ConversionJobData>
): IQueueEngine<ConversionJobData, ConversionJobResult> {
  if (jobData.resourceClass && resourceQueues[jobData.resourceClass]) {
    return resourceQueues[jobData.resourceClass];
  }
  const resClass = resolveResourceClass(
    jobData.sourceFormat || '',
    jobData.targetFormat || '',
    jobData.fileSize,
    jobData.options
  );
  return resourceQueues[resClass] || conversionQueue;
}

/**
 * Retrieves a job by ID across all resource queues and default queue.
 */
export async function getJobAcrossQueues(
  jobId: string
): Promise<Job<ConversionJobData, ConversionJobResult> | undefined> {
  return conversionQueue.getJob(jobId);
}

/**
 * Cancels a job by ID across all resource queues and default queue.
 */
export async function cancelJobAcrossQueues(
  jobId: string,
  reason: string = 'Cancelled by user'
): Promise<boolean> {
  return conversionQueue.cancelJob(jobId, reason);
}

// Transparent cross-queue lookup delegation on default conversionQueue
const origConversionQueueGetJob = conversionQueue.getJob.bind(conversionQueue);
conversionQueue.getJob = async (id: string) => {
  const results = await Promise.all([
    origConversionQueueGetJob(id),
    ...secondaryConversionQueues().map((q) => q.getJob(id)),
  ]);
  return results.find(Boolean);
};

const origConversionQueueGetJobWaitSnapshot = conversionQueue.getJobWaitSnapshot?.bind(conversionQueue);
if (origConversionQueueGetJobWaitSnapshot) {
  conversionQueue.getJobWaitSnapshot = async (id: string) => {
    const results = await Promise.all([
      origConversionQueueGetJobWaitSnapshot(id),
      ...secondaryConversionQueues().map((q) => q.getJobWaitSnapshot?.(id)),
    ]);
    return results.find(Boolean);
  };
}

const origConversionQueueCancelJob = conversionQueue.cancelJob.bind(conversionQueue);
conversionQueue.cancelJob = async (id: string, reason?: string) => {
  const cancelled = await Promise.all([
    origConversionQueueCancelJob(id, reason),
    ...secondaryConversionQueues().map((q) => q.cancelJob(id, reason)),
  ]);
  return cancelled.includes(true);
};

const origConversionQueueGetJobCounts = conversionQueue.getJobCounts.bind(conversionQueue);
/** The counts of the default queue alone; `conversionQueue.getJobCounts` below adds those of the resource queues. */
export const defaultQueueOwnJobCounts = origConversionQueueGetJobCounts;
conversionQueue.getJobCounts = async () => {
  const [counts, ...queueCounts] = await Promise.all([
    origConversionQueueGetJobCounts(),
    ...secondaryConversionQueues().map((q) => q.getJobCounts()),
  ]);
  for (const qCounts of queueCounts) {
    for (const [state, count] of Object.entries(qCounts) as [JobState, number][]) {
      counts[state] = (counts[state] || 0) + count;
    }
  }
  return counts;
};

const origConversionQueueGetJobs = conversionQueue.getJobs.bind(conversionQueue);
conversionQueue.getJobs = async (types) => {
  const [direct, ...otherLists] = await Promise.all([
    origConversionQueueGetJobs(types),
    ...secondaryConversionQueues().map((q) => q.getJobs(types)),
  ]);
  return direct.concat(...otherLists);
};

const origConversionQueuePopNextWaiting = conversionQueue._popNextWaiting?.bind(conversionQueue);
conversionQueue._popOwnWaiting = origConversionQueuePopNextWaiting;
conversionQueue._popNextWaiting = async (opts) => {
  const direct = await origConversionQueuePopNextWaiting?.(opts);
  if (direct) return direct;
  for (const q of secondaryConversionQueues()) {
    if (q._popNextWaiting) {
      const popped = await q._popNextWaiting(opts);
      if (popped) return popped;
    }
  }
  return undefined;
};

const origConversionQueueOnJobCompleted = conversionQueue._onJobCompleted?.bind(conversionQueue);
if (origConversionQueueOnJobCompleted) {
  conversionQueue._onJobCompleted = async (job, result) => {
    const direct = await origConversionQueueOnJobCompleted(job, result);
    if (direct) return true;
    for (const q of secondaryConversionQueues()) {
      if (q._onJobCompleted) {
        const res = await q._onJobCompleted(job, result);
        if (res) return true;
      }
    }
    return false;
  };
}

const origConversionQueueOnJobFailed = conversionQueue._onJobFailed?.bind(conversionQueue);
if (origConversionQueueOnJobFailed) {
  conversionQueue._onJobFailed = async (job, err) => {
    const direct = await origConversionQueueOnJobFailed(job, err);
    if (direct) return true;
    for (const q of secondaryConversionQueues()) {
      if (q._onJobFailed) {
        const res = await q._onJobFailed(job, err);
        if (res) return true;
      }
    }
    return false;
  };
}

// The default queue is popped from on behalf of the resource queues (above), so a job it hands out lives in one of
// them: the deadline is claimed where the job is, and never written to a queue that does not hold it.
const origConversionQueueClaimDeadline = conversionQueue._claimDeadline?.bind(conversionQueue);
if (origConversionQueueClaimDeadline) {
  conversionQueue._claimDeadline = async (job, candidateAt) => {
    const direct = await origConversionQueueClaimDeadline(job, candidateAt);
    if (direct !== undefined) return direct;
    for (const q of secondaryConversionQueues()) {
      if (q._claimDeadline) {
        const recorded = await q._claimDeadline(job, candidateAt);
        if (recorded !== undefined) return recorded;
      }
    }
    return undefined;
  };
}

const origConversionQueueRequeue = conversionQueue._requeue?.bind(conversionQueue);
if (origConversionQueueRequeue) {
  conversionQueue._requeue = async (job, delayMs) => {
    const direct = await origConversionQueueRequeue(job, delayMs);
    if (direct) return true;
    for (const q of secondaryConversionQueues()) {
      if (q._requeue) {
        const res = await q._requeue(job, delayMs);
        if (res) return true;
      }
    }
    return false;
  };
}

const origConversionQueueClean = conversionQueue.clean.bind(conversionQueue);
conversionQueue.clean = async (grace: number, limit: number, type: 'completed' | 'failed' | 'cancelled') => {
  const removed: string[] = [];
  for (const q of [{ clean: origConversionQueueClean }, ...secondaryConversionQueues()]) {
    if (removed.length >= limit) break;
    removed.push(...(await q.clean(grace, limit - removed.length, type)));
  }
  return removed;
};

const origConversionQueueForgetUser = conversionQueue.forgetUser?.bind(conversionQueue);
if (origConversionQueueForgetUser) {
  conversionQueue.forgetUser = async (userId: string, processed: ReadonlySet<string>) => {
    const left = await Promise.all([
      origConversionQueueForgetUser(userId, processed),
      ...secondaryConversionQueues().map((q) => q.forgetUser?.(userId, processed) ?? []),
    ]);
    return left.flat();
  };
}

const origConversionQueueRemove = conversionQueue.remove.bind(conversionQueue);
conversionQueue.remove = async (id: string) => {
  const removed = await Promise.all([
    origConversionQueueRemove(id),
    ...secondaryConversionQueues().map((q) => q.remove(id)),
  ]);
  return removed.includes(true);
};

const origConversionQueueGetJobsByUser = conversionQueue.getJobsByUser.bind(conversionQueue);
conversionQueue.getJobsByUser = async (userId: string, states?: JobState[], limit: number = 50, offset: number = 0, options?: UserJobsOptions) => {
  const [direct, ...otherLists] = await Promise.all([
    origConversionQueueGetJobsByUser(userId, states, limit + offset, 0, options),
    ...secondaryConversionQueues().map((q) => q.getJobsByUser(userId, states, limit + offset, 0, options)),
  ]);
  const flattened = direct.concat(...otherLists);
  flattened.sort((a, b) => {
    const dt = (b.timestamp || 0) - (a.timestamp || 0);
    if (dt !== 0) return dt;
    if (b.id > a.id) return 1;
    if (b.id < a.id) return -1;
    return 0;
  });
  const seen = new Set<string>();
  const unique: Job<ConversionJobData, ConversionJobResult>[] = [];
  for (const job of flattened) {
    if (!seen.has(job.id)) {
      seen.add(job.id);
      unique.push(job);
    }
  }
  return unique.slice(offset, offset + limit);
};

const origConversionQueueCountJobsByUser = conversionQueue.countJobsByUser?.bind(conversionQueue);
conversionQueue.countJobsByUser = async (
  userId: string,
  states?: JobState[],
  cap: number = 100,
  options?: UserJobsOptions
) => {
  if (cap <= 0) return 0;
  const counts = await Promise.all([
    origConversionQueueCountJobsByUser
      ? origConversionQueueCountJobsByUser(userId, states, cap, options)
      : origConversionQueueGetJobsByUser(userId, states, cap, 0, options).then((jobs) => jobs.length),
    ...secondaryConversionQueues().map((q) =>
      q.countJobsByUser
        ? q.countJobsByUser(userId, states, cap, options)
        : q.getJobsByUser(userId, states, cap, 0, options).then((jobs) => jobs.length)
    ),
  ]);
  return Math.min(cap, counts.reduce((sum, count) => sum + count, 0));
};

// Forward lifecycle events from resource queues to default conversionQueue
for (const q of Object.values(resourceQueues)) {
  forwardQueueEvents(q);
}

const ENDED_RECORD_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const ENDED_RECORD_SWEEP_LIMIT = 1000;
const ENDED_JOB_STATES = ['completed', 'failed', 'cancelled'] as const;

/**
 * Removes the conversion jobs that ended more than `endedJobRetentionMs` ago, with their dead letters, and the webhook dead
 * letters past their retention. A job's own `removeOnComplete` / `removeOnFail` age removes ended jobs only when a later job
 * of its queue ends, so this sweep covers a queue that went quiet, cancelled jobs, and jobs queued before the option existed.
 */
export async function sweepEndedRecords(): Promise<void> {
  const grace = endedJobRetentionMs();
  for (const state of ENDED_JOB_STATES) {
    await conversionQueue.clean(grace, ENDED_RECORD_SWEEP_LIMIT, state);
  }
  await webhookDispatcher.purgeExpiredDlqEntries();
}

const ENDED_RECORD_SWEEP_LOCK_TTL_MS = 4 * 60 * 1000;
const ENDED_RECORD_SWEEP_HOLD_MS = 4 * 60 * 1000;
let endedRecordSweepTimer: NodeJS.Timeout | null = null;

/** Runs `sweepEndedRecords` now and every ENDED_RECORD_SWEEP_INTERVAL_MS under a distributed leader lock; a failed run is logged and the next one tries again. */
export function startEndedRecordSweep(): void {
  if (endedRecordSweepTimer) return;
  const run = () => {
    withRedisLeaderLock(
      'ended-records',
      ENDED_RECORD_SWEEP_LOCK_TTL_MS,
      ENDED_RECORD_SWEEP_HOLD_MS,
      () => sweepEndedRecords()
    ).catch((err: unknown) => console.error('[ConversionQueue] The sweep of ended jobs failed:', err));
  };
  run();
  endedRecordSweepTimer = setInterval(run, ENDED_RECORD_SWEEP_INTERVAL_MS);
  endedRecordSweepTimer.unref();
  startWebhookOutboxRelay(() => redisKeyStore.getRedisClient(), undefined, {
    extraPendingIndexKeys: () =>
      allConversionQueues.map(
        (queue) =>
          queue.getWebhookOutboxPendingKey?.() ??
          `${DEFAULT_QUEUE_KEY_PREFIX}{${queue.name}}:${WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX}`
      ),
  });
}

export function stopEndedRecordSweep(): void {
  if (endedRecordSweepTimer) clearInterval(endedRecordSweepTimer);
  endedRecordSweepTimer = null;
  stopWebhookOutboxRelay();
}

// 2. Worker Lifecycle Management (Producer/Consumer Decoupled)
let workerInstance: Worker<ConversionJobData, ConversionJobResult> | null = null;

const FAST_QUEUE_NAMES: ReadonlySet<string> = new Set([conversionQueue.name, resourceQueues.light.name]);
const HEAVY_QUEUE_NAMES: ReadonlySet<string> = new Set([
  resourceQueues.cpu.name,
  resourceQueues.memory.name,
  resourceQueues.gpu.name,
]);

/**
 * Reserves one concurrency slot for `default` and `light` jobs when a unified worker serves both fast and heavy
 * queues with `concurrency >= 2`, preventing head-of-line blocking behind long CPU/memory jobs.
 */
export function fastLaneReservationOptions(
  queues: readonly IQueueEngine<ConversionJobData, ConversionJobResult>[],
  concurrency: number
): Pick<WorkerOptions, 'heavyQueueNames' | 'maxHeavyConcurrency'> {
  const hasFast = queues.some((q) => FAST_QUEUE_NAMES.has(q.name));
  const hasHeavy = queues.some((q) => HEAVY_QUEUE_NAMES.has(q.name));
  if (!hasFast || !hasHeavy || concurrency < 2) return {};
  return {
    heavyQueueNames: HEAVY_QUEUE_NAMES,
    maxHeavyConcurrency: Math.max(1, concurrency - 1),
  };
}

export interface StartConversionWorkerOptions extends WorkerOptions<ConversionJobData, ConversionJobResult> {
  queues?: IQueueEngine<ConversionJobData, ConversionJobResult>[];
}

const INPROC_WORKER_ID = `inproc:${process.pid}`;
let inprocHeartbeatTimer: NodeJS.Timeout | null = null;

export function startConversionWorker(
  opts: StartConversionWorkerOptions = {}
): Worker<ConversionJobData, ConversionJobResult> {
  if (workerInstance) {
    return workerInstance;
  }
  const queuesToSubscribe =
    opts.queues || (allConversionQueues as IQueueEngine<ConversionJobData, ConversionJobResult>[]);
  const concurrency = opts.concurrency || 5;
  const worker = new Worker<ConversionJobData, ConversionJobResult>(
    queuesToSubscribe,
    processConversionJob,
    {
      concurrency,
      defaultTimeoutMs: legacyJobTimeoutMs,
      ...fastLaneReservationOptions(queuesToSubscribe, concurrency),
      ...tenantSlotOptions(concurrency),
      ...opts,
    }
  );
  attachJobLifecycleListeners(worker);
  attachInputCleanupOnCompletion(worker);
  startEndedRecordSweep();
  const subscribedQueueNames = queuesToSubscribe.map((q) => q.name);
  void registerLiveWorkerHeartbeat(INPROC_WORKER_ID, undefined, subscribedQueueNames);
  inprocHeartbeatTimer = setInterval(() => {
    void registerLiveWorkerHeartbeat(INPROC_WORKER_ID, undefined, subscribedQueueNames);
  }, 5_000);
  inprocHeartbeatTimer.unref?.();
  workerInstance = worker;
  return worker;
}

export async function stopConversionWorker(timeoutMs: number = 30_000): Promise<void> {
  stopEndedRecordSweep();
  if (inprocHeartbeatTimer) {
    clearInterval(inprocHeartbeatTimer);
    inprocHeartbeatTimer = null;
  }
  await unregisterLiveWorkerHeartbeat(INPROC_WORKER_ID);
  if (workerInstance) {
    await workerInstance.close({ awaitActive: true, timeoutMs });
    workerInstance = null;
  }
  await flushPendingLifecycleListeners();
  await flushPendingCancellationListeners();
  await webhookDispatcher.close();
}

export function getConversionWorker(): Worker<ConversionJobData, ConversionJobResult> {
  if (!workerInstance) {
    workerInstance = startConversionWorker();
  }
  return workerInstance;
}

// Auto-start worker ONLY when explicitly enabled via environment variable
if (readConfigVar('EASYCONVERT_WORKER_ENABLED')) {
  startConversionWorker();
}

/**
 * Lazy proxy export for backward compatibility with direct conversionWorker imports.
 * Does NOT spawn the background worker loop unless explicitly accessed or enabled.
 */
export const conversionWorker = new Proxy({} as Worker<ConversionJobData, ConversionJobResult>, {
  get(_target, prop) {
    const inst = getConversionWorker();
    const val: unknown = Reflect.get(inst, prop, inst);
    return typeof val === 'function' ? val.bind(inst) : val;
  },
});

