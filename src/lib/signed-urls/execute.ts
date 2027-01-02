import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ReservedUnit } from '../api-keys/hand-off';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { hasConfiguredRedis } from '../redis/client-factory';
import { OPTIMIZERS } from '../conversions/optimizers';
import type { TaskNode } from '../jobs/graph';
import type { Job } from '../queue/bullmq-engine';
import { conversionQueue, getJobAcrossQueues, getQueueForResourceClass } from '../queue/conversion-queue';
import { finalOutputs } from '../queue/graph/graph-history';
import { processGraphNodeJob } from '../queue/graph/node-executor';
import { graphNodeJobId, sealGraph } from '../queue/graph/node-jobs';
import { graphScheduler } from '../queue/graph/scheduler';
import type { GraphExecutionState } from '../queue/graph/scheduler-types';
import { getNodeInputs } from '../queue/graph/validate-graph';
import {
  failedTelemetryFieldsFromPayload,
  subscribeToJobTelemetry,
  type JobTelemetryEvent,
} from '../queue/job-telemetry';
import { resolveGraphNodeResourceClass } from '../queue/resource-class';
import {
  assertLiveQueueWorker,
  rehydrateQueuedJobFailure,
  type RehydrateQueuedFailureInfo,
} from '../queue/wait-for-job';
import { isQueueOnlyWebMode } from '../queue/worker-presence';
import { storageProvider } from '../storage';
import {
  eraseOwnedFile,
  registerSignedUrlCacheObject,
  saveStoredObjectFromFile,
} from '../storage/retention-service';
import {
  ConversionFailedError,
  JobTimeoutError,
  QueueUnavailableError,
  RequestAbortedError,
  type ConversionJobData,
  type ConversionJobResult,
} from '../types';

export const SIGNED_URL_EXEC_TIMEOUT_MS = 60_000;
const GRAPH_POLL_INTERVAL_MS = 120;
const FAILURE_METADATA_WAIT_MS = 500;
const FAILURE_METADATA_STEP_MS = 25;
const CANCEL_SETTLE_STEP_MS = 50;
const CANCEL_SETTLE_MAX_STEPS = 20;
const MAX_SINGLEFLIGHT_INFLIGHT = 4096;
const REDIS_SINGLEFLIGHT_LEASE_MS = 30_000;
const REDIS_SINGLEFLIGHT_RENEW_MS = 10_000;
const REDIS_SINGLEFLIGHT_POLL_MS = 100;

const RELEASE_REDIS_LOCK_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`;

const RENEW_REDIS_LOCK_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;

export interface SignedUrlExecutionResult {
  /** Present only when the response was not stored under `storageKey` (uncached runs); cached runs stream from storage. */
  buffer?: Buffer;
  storageKey?: string;
  etag: string;
  size: number;
  mimeType: string;
  filename: string;
}

export function signedUrlOwnerCachePrefix(ownerUserId: string): string {
  return `signed-url-cache/${encodeURIComponent(ownerUserId)}/`;
}

export function signedUrlBaseCachePrefix(ownerUserId: string, baseId: string): string {
  return `${signedUrlOwnerCachePrefix(ownerUserId)}${baseId}/`;
}

export function signedUrlCacheStorageKey(ownerUserId: string, baseId: string, cacheKey: string): string {
  const hash = crypto.createHash('sha256').update(cacheKey, 'utf8').digest('hex');
  return `${signedUrlBaseCachePrefix(ownerUserId, baseId)}${hash}`;
}

export function strongEtagFromBuffer(buffer: Buffer): string {
  return `"${crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32)}"`;
}

interface CombinedSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof JobTimeoutError || reason instanceof RequestAbortedError) {
    return reason;
  }
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new JobTimeoutError(SIGNED_URL_EXEC_TIMEOUT_MS);
  }
  return new RequestAbortedError({ cause: reason });
}

function createCombinedExecutionSignal(callerSignal?: AbortSignal): CombinedSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new JobTimeoutError(SIGNED_URL_EXEC_TIMEOUT_MS));
  }, SIGNED_URL_EXEC_TIMEOUT_MS);
  timer.unref?.();

  let onCallerAbort: (() => void) | undefined;
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      controller.abort(toAbortError(callerSignal.reason));
    } else {
      onCallerAbort = () => {
        clearTimeout(timer);
        controller.abort(toAbortError(callerSignal.reason));
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

async function openStorageReadStream(key: string): Promise<NodeJS.ReadableStream | null> {
  if (typeof storageProvider.getObjectStream === 'function') {
    const stream = await Promise.resolve(storageProvider.getObjectStream(key));
    if (stream) return stream;
  }
  if (typeof storageProvider.openReadStream === 'function') {
    return Promise.resolve(storageProvider.openReadStream(key));
  }
  return null;
}

async function persistSignedCacheOutput(
  sourceKey: string,
  cacheStorageKey: string,
  cacheTtlMs: number,
  signal: AbortSignal
): Promise<SignedUrlExecutionResult> {
  signal.throwIfAborted();
  const stat = await Promise.resolve(storageProvider.stat(sourceKey));
  const mimeType = stat?.mimeType || 'application/octet-stream';
  const filename = stat?.filename || 'output.bin';

  let saved;
  if (stat?.filePath && fs.existsSync(stat.filePath) && typeof storageProvider.saveObjectFromFile === 'function') {
    saved = await saveStoredObjectFromFile(
      storageProvider,
      { sourceFilePath: stat.filePath, targetKey: cacheStorageKey, mimeType, filename, ttlMs: cacheTtlMs },
      signal
    );
  } else {
    const stream = await openStorageReadStream(sourceKey);
    if (stream && typeof storageProvider.saveObjectFromStream === 'function') {
      try {
        saved = await storageProvider.saveObjectFromStream(
          cacheStorageKey,
          stream,
          { filename, mimeType, size: stat?.size },
          cacheTtlMs
        );
      } catch (err) {
        (stream as { destroy?: () => void }).destroy?.();
        throw err;
      }
    } else {
      const stored = await Promise.resolve(storageProvider.getObject(sourceKey));
      if (!stored || !stored.buffer) {
        await stored?.release?.().catch(() => undefined);
        throw new Error('Signed URL output object is missing after execution.');
      }
      try {
        const outputBuffer = stored.buffer;
        saved = await Promise.resolve(
          storageProvider.saveObject(
            cacheStorageKey,
            outputBuffer,
            stored.mimeType || mimeType,
            stored.filename || filename,
            cacheTtlMs
          )
        );
      } finally {
        await stored.release?.().catch(() => undefined);
      }
    }
  }

  await registerSignedUrlCacheObject(cacheStorageKey, cacheTtlMs);
  return {
    storageKey: cacheStorageKey,
    etag: saved.etag,
    size: saved.size,
    mimeType: saved.mimeType || mimeType,
    filename: saved.filename || filename,
  };
}

async function readUncachedSignedOutput(sourceKey: string): Promise<SignedUrlExecutionResult> {
  const stored = await Promise.resolve(storageProvider.getObject(sourceKey));
  if (!stored || !stored.buffer) {
    await stored?.release?.().catch(() => undefined);
    throw new Error('Signed URL output object is missing after execution.');
  }
  try {
    const buffer = stored.buffer;
    return {
      buffer,
      etag: stored.etag || strongEtagFromBuffer(buffer),
      size: buffer.byteLength,
      mimeType: stored.mimeType || 'application/octet-stream',
      filename: stored.filename || 'output.bin',
    };
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}

interface NodeTarget {
  nodeId: string;
  jobId: string;
  queue: ReturnType<typeof getQueueForResourceClass>;
}

function hasFailureMetadata(
  job: { failedCode?: string; failedStatus?: number; failedRefusalCode?: string } | undefined
): boolean {
  if (!job) return false;
  return job.failedCode !== undefined || job.failedStatus !== undefined || job.failedRefusalCode !== undefined;
}

async function readQueueJobState(
  job: { state?: string; getState?: () => string | Promise<string> } | undefined
): Promise<string | undefined> {
  if (!job) return undefined;
  if (typeof job.getState === 'function') return Promise.resolve(job.getState());
  return job.state;
}

async function lookupNodeJob(target: NodeTarget) {
  const primary = await target.queue.getJob(target.jobId).catch(() => undefined);
  return primary ?? (await getJobAcrossQueues(target.jobId).catch(() => undefined));
}

async function resolveFailedGraphError(
  state: GraphExecutionState,
  nodeTargets: readonly NodeTarget[],
  telemetryErrors: ReadonlyMap<string, RehydrateQueuedFailureInfo>,
  signal?: AbortSignal
): Promise<Error> {
  const targetByNode = new Map(nodeTargets.map((t) => [t.nodeId, t]));
  const failedNode = Object.values(state.nodes).find((node) => node.status === 'failed');
  if (!failedNode) {
    return new ConversionFailedError(state.failedReason || 'Signed URL conversion failed.');
  }

  const target = targetByNode.get(failedNode.id);
  if (!target) {
    return rehydrateQueuedJobFailure({
      message: failedNode.error || state.failedReason || 'Signed URL conversion failed.',
      failedCode: failedNode.errorCode ? 'ConversionFailedError' : undefined,
      failedStatus: failedNode.errorCode ? 422 : undefined,
      failedRefusalCode: failedNode.errorCode,
    });
  }

  const deadline = Date.now() + FAILURE_METADATA_WAIT_MS;
  let job = await target.queue.getJob(target.jobId).catch(() => undefined);
  while (!signal?.aborted) {
    const telemetry = telemetryErrors.get(target.jobId);
    if (telemetry) {
      return rehydrateQueuedJobFailure(telemetry);
    }
    const jobState = await readQueueJobState(job);
    if (hasFailureMetadata(job) || jobState === 'failed' || Date.now() >= deadline) {
      break;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, FAILURE_METADATA_STEP_MS);
      t.unref?.();
    });
    job = await lookupNodeJob(target);
  }

  const telemetryAfterWait = telemetryErrors.get(target.jobId);
  if (telemetryAfterWait) {
    return rehydrateQueuedJobFailure(telemetryAfterWait);
  }
  if (job && hasFailureMetadata(job)) {
    return rehydrateQueuedJobFailure({
      message: job.failedReason || failedNode.error || state.failedReason,
      failedCode: job.failedCode,
      failedStatus: job.failedStatus,
      failedRefusalCode: job.failedRefusalCode,
    });
  }
  if (failedNode.errorCode) {
    return rehydrateQueuedJobFailure({
      message: job?.failedReason || failedNode.error || state.failedReason || 'Signed URL conversion failed.',
      failedCode: 'ConversionFailedError',
      failedStatus: 422,
      failedRefusalCode: failedNode.errorCode,
    });
  }
  return rehydrateQueuedJobFailure({
    message: job?.failedReason || failedNode.error || state.failedReason,
    failedCode: job?.failedCode,
    failedStatus: job?.failedStatus,
    failedRefusalCode: job?.failedRefusalCode,
  });
}

async function cleanupSignedQueueGraph(params: {
  graphId: string;
  nodeTargets: readonly NodeTarget[];
  state?: GraphExecutionState;
  aborted: boolean;
  startPromise?: Promise<unknown>;
  pendingCancel?: Promise<boolean>;
}): Promise<void> {
  const { graphId, nodeTargets, state, aborted, startPromise, pendingCancel } = params;
  await startPromise?.catch(() => undefined);
  if (aborted) {
    const cancelledEarlier = pendingCancel ? await pendingCancel.catch(() => false) : false;
    if (!cancelledEarlier) {
      await graphScheduler.cancelGraph(graphId, 'Signed URL caller aborted or timed out').catch(() => undefined);
    }
    for (let step = 0; step < CANCEL_SETTLE_MAX_STEPS; step++) {
      const states = await Promise.all(
        nodeTargets.map(async (target) => {
          const job = await lookupNodeJob(target);
          return readQueueJobState(job);
        })
      );
      if (states.every((s) => s !== 'active')) break;
      await new Promise<void>((resolve) => setTimeout(resolve, CANCEL_SETTLE_STEP_MS));
    }
  }

  let anyActive = false;
  await Promise.all(
    nodeTargets.map(async (target) => {
      const job = await lookupNodeJob(target);
      const jobState = job && typeof job.getState === 'function' ? await Promise.resolve(job.getState()) : job?.state;
      if (jobState === 'active') {
        anyActive = true;
        return;
      }
      await conversionQueue.remove(target.jobId).catch(() => undefined);
    })
  );

  const outputKeys = new Set<string>();
  if (state) {
    for (const node of Object.values(state.nodes)) {
      for (const output of node.outputs) outputKeys.add(output);
    }
  }
  await Promise.all([...outputKeys].map((key) => eraseOwnedFile(storageProvider, key).catch(() => undefined)));
  await Promise.resolve(storageProvider.deleteByPrefix?.(`results/${graphId}/`)).catch(() => undefined);
  await Promise.resolve(storageProvider.deleteByPrefix?.(`intermediate/${graphId}/`)).catch(() => undefined);

  if (!anyActive) {
    await graphScheduler.deleteGraph(graphId).catch(() => undefined);
  }
}

async function waitForSignedQueueGraphCompletion(params: {
  graphId: string;
  nodeTargets: readonly NodeTarget[];
  signal: AbortSignal;
  startGraph: () => Promise<unknown>;
}): Promise<{ state: GraphExecutionState; aborted: boolean; pendingCancel?: Promise<boolean> }> {
  const { graphId, nodeTargets, signal, startGraph } = params;
  signal.throwIfAborted();

  let pendingCancel: Promise<boolean> | undefined;
  let aborted = false;

  const state = await new Promise<GraphExecutionState>((resolve, reject) => {
    let settled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let checking = false;
    let checkQueued = false;
    const telemetryErrors = new Map<string, RehydrateQueuedFailureInfo>();
    const unsubscribers: Array<() => void> = [];

    const cleanup = (): void => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      while (unsubscribers.length > 0) {
        unsubscribers.pop()?.();
      }
      signal.removeEventListener('abort', onAbort);
    };

    const finishResolve = (terminalState: GraphExecutionState): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(terminalState);
    };

    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const checkGraphState = async (): Promise<void> => {
      if (settled) return;
      if (checking) {
        checkQueued = true;
        return;
      }
      checking = true;
      try {
        do {
          checkQueued = false;
          if (settled) return;
          const current = await graphScheduler.getGraphState(graphId).catch(() => undefined);
          if (!current) continue;
          if (current.status === 'completed') {
            finishResolve(current);
            return;
          }
          if (current.status === 'failed') {
            finishReject(await resolveFailedGraphError(current, nodeTargets, telemetryErrors, signal));
            return;
          }
          if (current.status === 'cancelled') {
            finishReject(
              signal.aborted
                ? toAbortError(signal.reason)
                : new ConversionFailedError(current.failedReason || 'Signed URL conversion was cancelled.')
            );
            return;
          }
        } while (checkQueued && !settled);
      } finally {
        checking = false;
      }
    };

    const onNodeEvent = (jobId: string, ev: JobTelemetryEvent): void => {
      const payload = (ev.data ?? {}) as Record<string, unknown> & { error?: unknown };
      if (ev.event === 'failed') {
        const fields = failedTelemetryFieldsFromPayload(payload);
        telemetryErrors.set(jobId, {
          message: typeof payload.error === 'string' && payload.error ? payload.error : undefined,
          ...fields,
        });
      }
      if (ev.event === 'completed' || ev.event === 'failed' || ev.event === 'cancelled') {
        void checkGraphState();
      }
    };

    const onAbort = (): void => {
      aborted = true;
      pendingCancel = graphScheduler
        .cancelGraph(graphId, 'Signed URL caller aborted or timed out')
        .catch(() => false);
      finishReject(toAbortError(signal.reason));
    };

    for (const target of nodeTargets) {
      unsubscribers.push(subscribeToJobTelemetry(target.queue, target.jobId, (ev) => onNodeEvent(target.jobId, ev)));
    }
    signal.addEventListener('abort', onAbort, { once: true });

    pollTimer = setInterval(() => {
      void checkGraphState();
    }, GRAPH_POLL_INTERVAL_MS);
    pollTimer.unref?.();

    startGraph()
      .then(() => {
        void checkGraphState();
      })
      .catch((err) => {
        finishReject(err);
      });
  });

  return { state, aborted, pendingCancel };
}

async function runSignedGraphViaQueue(params: {
  ownerUserId: string;
  normalizedNodes: Record<string, TaskNode>;
  topologicalOrder: readonly string[];
  reservationId?: string;
  reserved?: ReservedUnit;
  cacheStorageKey?: string;
  cacheTtlMs?: number;
  signal: AbortSignal;
}): Promise<SignedUrlExecutionResult> {
  const { signal } = params;
  const graphId = `su_exec_${crypto.randomBytes(12).toString('hex')}`;
  const sealed = sealGraph(graphId, { nodes: params.normalizedNodes } as Parameters<typeof sealGraph>[1]);
  const nodeTargets: NodeTarget[] = params.topologicalOrder.map((nodeId) => ({
    nodeId,
    jobId: graphNodeJobId(graphId, nodeId),
    queue: getQueueForResourceClass(resolveGraphNodeResourceClass(sealed.nodes, nodeId)),
  }));
  const deadlineAt = Date.now() + SIGNED_URL_EXEC_TIMEOUT_MS;
  const requiredQueueNames = [...new Set(nodeTargets.map((target) => target.queue.name))];
  for (const queueName of requiredQueueNames) {
    await assertLiveQueueWorker({
      signal,
      deadlineAt,
      queueName,
      detail: 'No live conversion workers are available to process signed URL requests.',
    });
  }

  let terminalState: GraphExecutionState | undefined;
  let aborted = false;
  let pendingCancel: Promise<boolean> | undefined;
  let startPromise: Promise<void> | undefined;
  let initAttempted = false;

  try {
    const startGraph = (): Promise<void> => {
      startPromise = (async () => {
        if (signal.aborted) {
          throw toAbortError(signal.reason);
        }
        const invokeInit = async (resId: string | undefined) => {
          if (signal.aborted) {
            throw toAbortError(signal.reason);
          }
          initAttempted = true;
          return graphScheduler.initGraph(graphId, sealed, {
            ownerUserId: params.ownerUserId,
            reservationId: resId,
            transientSyncWait: true,
          });
        };
        if (params.reserved) {
          await params.reserved.handOff({
            start: invokeInit,
            recover: async () => (!initAttempted ? { status: 'not-started' } : graphScheduler.recoverStart(graphId)),
          });
          return;
        }
        await invokeInit(params.reservationId);
      })();
      return startPromise;
    };

    const completed = await waitForSignedQueueGraphCompletion({
      graphId,
      nodeTargets,
      signal,
      startGraph,
    });
    terminalState = completed.state;
    aborted = completed.aborted;
    pendingCancel = completed.pendingCancel;

    const [firstOutput] = finalOutputs(terminalState);
    if (!firstOutput?.storageKey) {
      throw new Error('Signed URL graph did not produce an exportable result.');
    }

    if (params.cacheStorageKey && params.cacheTtlMs && params.cacheTtlMs > 0) {
      return await persistSignedCacheOutput(firstOutput.storageKey, params.cacheStorageKey, params.cacheTtlMs, signal);
    }
    return await readUncachedSignedOutput(firstOutput.storageKey);
  } catch (err) {
    if (signal.aborted && !aborted) {
      aborted = true;
    }
    throw err;
  } finally {
    await startPromise?.catch(() => undefined);
    const fallbackState = terminalState ?? (await graphScheduler.getGraphState(graphId).catch(() => undefined));
    await cleanupSignedQueueGraph({
      graphId,
      nodeTargets,
      state: fallbackState,
      aborted,
      startPromise,
      pendingCancel,
    });
  }
}

async function runSignedGraphInProcess(params: {
  ownerUserId: string;
  normalizedNodes: Record<string, TaskNode>;
  topologicalOrder: readonly string[];
  reservationId?: string;
  cacheStorageKey?: string;
  cacheTtlMs?: number;
  signal: AbortSignal;
}): Promise<SignedUrlExecutionResult> {
  const graphId = `su_exec_${crypto.randomBytes(12).toString('hex')}`;
  const sealed = sealGraph(graphId, { nodes: params.normalizedNodes } as Parameters<typeof sealGraph>[1]);
  const outputsByNode = new Map<string, string[]>();
  const createdKeys = new Set<string>();
  const { signal } = params;

  let finalResultKey = '';
  try {
    for (const nodeId of params.topologicalOrder) {
      signal.throwIfAborted();
      const node = sealed.nodes[nodeId];
      const upstreamIds = getNodeInputs(node);
      const inputArtifacts = upstreamIds.flatMap((depId) => outputsByNode.get(depId) ?? []);
      const collectedOutputs: string[] = [];

      const job = {
        id: `${graphId}:${nodeId}`,
        data: {
          jobId: `${graphId}:${nodeId}`,
          sourceFormat: 'bin',
          targetFormat: 'bin',
          fileSize: 0,
          options: {},
          userId: params.ownerUserId,
          graphId,
          graphNodeId: nodeId,
          graphNode: node,
          inputArtifacts,
        },
        opts: { attempts: 1, timeout: SIGNED_URL_EXEC_TIMEOUT_MS },
        attemptsMade: 1,
        signal,
        log: async () => {},
        updateProgress: async () => {},
        // Boundary cast: inline synchronous execution passes a minimal Job facade consumed by processGraphNodeJob.
      } as unknown as Job<ConversionJobData, ConversionJobResult>;

      const result = await processGraphNodeJob(job, undefined, storageProvider, OPTIMIZERS, {
        skipScheduler: true,
        collector: collectedOutputs,
        reservationId: params.reservationId,
      });

      let nodeOutputs = collectedOutputs;
      if (nodeOutputs.length === 0 && result.resultKey) {
        nodeOutputs = [result.resultKey];
      }
      for (const k of nodeOutputs) createdKeys.add(k);
      outputsByNode.set(nodeId, nodeOutputs);
      if (node.op === 'export.internal' && result.resultKey) {
        finalResultKey = result.resultKey;
      }
    }

    if (!finalResultKey) {
      throw new Error('Signed URL graph did not produce an exportable result.');
    }

    if (params.cacheStorageKey && params.cacheTtlMs && params.cacheTtlMs > 0) {
      return await persistSignedCacheOutput(finalResultKey, params.cacheStorageKey, params.cacheTtlMs, signal);
    }
    return await readUncachedSignedOutput(finalResultKey);
  } finally {
    for (const key of createdKeys) {
      try {
        await storageProvider.deleteObject(key);
      } catch {
        // best-effort cleanup of transient execution objects
      }
    }
  }
}

export async function runSignedGraphSynchronously(params: {
  ownerUserId: string;
  normalizedNodes: Record<string, TaskNode>;
  topologicalOrder: readonly string[];
  reservationId?: string;
  reserved?: ReservedUnit;
  cacheStorageKey?: string;
  cacheTtlMs?: number;
  signal?: AbortSignal;
}): Promise<SignedUrlExecutionResult> {
  const combined = createCombinedExecutionSignal(params.signal);
  try {
    if (isQueueOnlyWebMode()) {
      return await runSignedGraphViaQueue({
        ownerUserId: params.ownerUserId,
        normalizedNodes: params.normalizedNodes,
        topologicalOrder: params.topologicalOrder,
        reservationId: params.reservationId,
        reserved: params.reserved,
        cacheStorageKey: params.cacheStorageKey,
        cacheTtlMs: params.cacheTtlMs,
        signal: combined.signal,
      });
    }
    return await runSignedGraphInProcess({
      ownerUserId: params.ownerUserId,
      normalizedNodes: params.normalizedNodes,
      topologicalOrder: params.topologicalOrder,
      reservationId: params.reservationId,
      cacheStorageKey: params.cacheStorageKey,
      cacheTtlMs: params.cacheTtlMs,
      signal: combined.signal,
    });
  } finally {
    combined.cleanup();
  }
}

interface SingleflightOutcome {
  cacheHit: boolean;
  result: SignedUrlExecutionResult;
}

interface SingleflightEntry {
  promise: Promise<SingleflightOutcome>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

const inFlightCacheRuns = new Map<string, SingleflightEntry>();

function isReadySingleflightRedis(
  client: ReturnType<typeof redisKeyStore.getRedisClient>
): client is NonNullable<ReturnType<typeof redisKeyStore.getRedisClient>> {
  if (!client) return false;
  const status = (client as { status?: string }).status;
  return (
    (status === undefined || status === 'ready') &&
    typeof (client as { set?: unknown }).set === 'function' &&
    typeof (client as { eval?: unknown }).eval === 'function'
  );
}

async function runWithRedisSingleflight(params: {
  sfKeyHash: string;
  cacheStorageKey: string;
  signal: AbortSignal;
  runLeader: (leaderSignal: AbortSignal) => Promise<SignedUrlExecutionResult>;
}): Promise<SingleflightOutcome> {
  const { sfKeyHash, cacheStorageKey, signal, runLeader } = params;
  const redis = redisKeyStore.getRedisClient();
  if (!isReadySingleflightRedis(redis)) {
    if (redis !== null || (hasConfiguredRedis() && !redisKeyStore.isRedisExplicitlyDisabled())) {
      throw new QueueUnavailableError(
        'singleflight',
        'Redis is temporarily unavailable for distributed signed URL coordination.'
      );
    }
    return { cacheHit: false, result: await runLeader(signal) };
  }

  const prefix = redisKeyStore.getPrefix?.() ?? 'easyconvert:';
  const lockKey = `${prefix}su:sf:${sfKeyHash}`;
  const token = crypto.randomUUID();
  const deadline = Date.now() + SIGNED_URL_EXEC_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (signal.aborted) {
      throw toAbortError(signal.reason);
    }

    const cachedBeforeLock = await Promise.resolve(storageProvider.stat(cacheStorageKey)).catch(() => null);
    if (cachedBeforeLock) {
      return {
        cacheHit: true,
        result: {
          storageKey: cacheStorageKey,
          etag: cachedBeforeLock.etag,
          size: cachedBeforeLock.size,
          mimeType: cachedBeforeLock.mimeType || 'application/octet-stream',
          filename: cachedBeforeLock.filename || 'output.bin',
        },
      };
    }

    let acquired: unknown;
    try {
      acquired = await redis.set(lockKey, token, 'PX', REDIS_SINGLEFLIGHT_LEASE_MS, 'NX');
    } catch (err) {
      throw new QueueUnavailableError(
        'singleflight',
        err instanceof Error ? err.message : 'Failed to acquire signed URL singleflight lock.'
      );
    }
    if (acquired === 'OK') {
      return await runSingleflightAsRedisLeader({
        redis,
        lockKey,
        token,
        cacheStorageKey,
        signal,
        runLeader,
      });
    }

    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, REDIS_SINGLEFLIGHT_POLL_MS);
      t.unref?.();
    });
  }

  throw new JobTimeoutError(SIGNED_URL_EXEC_TIMEOUT_MS);
}

async function runSingleflightAsRedisLeader(params: {
  redis: NonNullable<ReturnType<typeof redisKeyStore.getRedisClient>>;
  lockKey: string;
  token: string;
  cacheStorageKey: string;
  signal: AbortSignal;
  runLeader: (leaderSignal: AbortSignal) => Promise<SignedUrlExecutionResult>;
}): Promise<SingleflightOutcome> {
  const { redis, lockKey, token, cacheStorageKey, signal, runLeader } = params;
  const leaderController = new AbortController();
  const onParentAbort = () => leaderController.abort(signal.reason);
  if (signal.aborted) {
    leaderController.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let lockLostError: QueueUnavailableError | null = null;
  let consecutiveRenewErrors = 0;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  const abortLockLost = (detail: string) => {
    if (lockLostError) return;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    lockLostError = new QueueUnavailableError('singleflight', detail);
    leaderController.abort(lockLostError);
  };

  renewTimer = setInterval(() => {
    if (lockLostError) return;
    void redis
      .eval(RENEW_REDIS_LOCK_LUA, 1, lockKey, token, String(REDIS_SINGLEFLIGHT_LEASE_MS))
      .then((renewed) => {
        if (Number(renewed) === 1) {
          consecutiveRenewErrors = 0;
          return;
        }
        abortLockLost('Lost distributed signed URL singleflight lock before completion.');
      })
      .catch(() => {
        consecutiveRenewErrors += 1;
        if (consecutiveRenewErrors >= 2) {
          abortLockLost('Failed to renew distributed signed URL singleflight lock.');
        }
      });
  }, REDIS_SINGLEFLIGHT_RENEW_MS);
  renewTimer.unref?.();

  try {
    const cachedAfterLock = await Promise.resolve(storageProvider.stat(cacheStorageKey)).catch(() => null);
    if (cachedAfterLock) {
      return {
        cacheHit: true,
        result: {
          storageKey: cacheStorageKey,
          etag: cachedAfterLock.etag,
          size: cachedAfterLock.size,
          mimeType: cachedAfterLock.mimeType || 'application/octet-stream',
          filename: cachedAfterLock.filename || 'output.bin',
        },
      };
    }
    const result = await runLeader(leaderController.signal);
    if (lockLostError) {
      throw lockLostError;
    }
    return { cacheHit: false, result };
  } catch (err) {
    if (lockLostError) {
      throw lockLostError;
    }
    throw err;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
    signal.removeEventListener('abort', onParentAbort);
    await redis.eval(RELEASE_REDIS_LOCK_LUA, 1, lockKey, token).catch(() => undefined);
  }
}

function releaseSingleflightWaiter(sfKeyHash: string, entry: SingleflightEntry, reason: unknown): void {
  entry.waiters = Math.max(0, entry.waiters - 1);
  if (entry.waiters === 0 && !entry.settled) {
    if (inFlightCacheRuns.get(sfKeyHash) === entry) {
      inFlightCacheRuns.delete(sfKeyHash);
    }
    entry.controller.abort(toAbortError(reason));
  }
}

async function awaitSingleflightWithCallerAbort(
  sfKeyHash: string,
  entry: SingleflightEntry,
  callerSignal?: AbortSignal
): Promise<SingleflightOutcome> {
  if (!callerSignal) {
    return entry.promise;
  }
  if (callerSignal.aborted) {
    releaseSingleflightWaiter(sfKeyHash, entry, callerSignal.reason);
    throw toAbortError(callerSignal.reason);
  }

  return new Promise<SingleflightOutcome>((resolve, reject) => {
    let done = false;
    const onCallerAbort = (): void => {
      if (done) return;
      done = true;
      releaseSingleflightWaiter(sfKeyHash, entry, callerSignal.reason);
      reject(toAbortError(callerSignal.reason));
    };
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });

    entry.promise.then(
      (value) => {
        if (done) return;
        done = true;
        callerSignal.removeEventListener('abort', onCallerAbort);
        resolve(value);
      },
      (err) => {
        if (done) return;
        done = true;
        callerSignal.removeEventListener('abort', onCallerAbort);
        reject(err);
      }
    );
  });
}

/**
 * Coalesces concurrent cache-miss executions for the same `(ownerUserId, baseId, cacheKey)`.
 * Uses a bounded in-process map plus a Redis distributed lock when Redis is connected.
 */
export async function runSignedUrlSingleflight(params: {
  ownerUserId: string;
  baseId: string;
  cacheKey: string;
  cacheStorageKey: string;
  signal?: AbortSignal;
  runLeader: (leaderSignal: AbortSignal) => Promise<SignedUrlExecutionResult>;
}): Promise<{ role: 'leader' | 'follower'; result: SignedUrlExecutionResult }> {
  if (params.signal?.aborted) {
    throw toAbortError(params.signal.reason);
  }

  const sfKeyHash = crypto
    .createHash('sha256')
    .update(`${params.ownerUserId}\0${params.baseId}\0${params.cacheKey}`, 'utf8')
    .digest('hex');

  const existing = inFlightCacheRuns.get(sfKeyHash);
  if (existing && !existing.settled && !existing.controller.signal.aborted) {
    existing.waiters += 1;
    const outcome = await awaitSingleflightWithCallerAbort(sfKeyHash, existing, params.signal);
    return { role: 'follower', result: outcome.result };
  }

  if (inFlightCacheRuns.size >= MAX_SINGLEFLIGHT_INFLIGHT) {
    throw new QueueUnavailableError('singleflight', 'Too many concurrent signed URL computations are active.');
  }

  const controller = new AbortController();
  let entryRef: SingleflightEntry | undefined;
  const promise: Promise<SingleflightOutcome> = (async () => {
    try {
      return await runWithRedisSingleflight({
        sfKeyHash,
        cacheStorageKey: params.cacheStorageKey,
        signal: controller.signal,
        runLeader: params.runLeader,
      });
    } finally {
      if (entryRef) {
        entryRef.settled = true;
        if (inFlightCacheRuns.get(sfKeyHash) === entryRef) {
          inFlightCacheRuns.delete(sfKeyHash);
        }
      }
    }
  })();

  const entry: SingleflightEntry = {
    waiters: 1,
    settled: false,
    controller,
    promise,
  };
  entryRef = entry;

  // Prevent unhandled rejection warnings when all waiters abort before leader settles.
  entry.promise.catch(() => undefined);
  inFlightCacheRuns.set(sfKeyHash, entry);

  const outcome = await awaitSingleflightWithCallerAbort(sfKeyHash, entry, params.signal);
  return { role: outcome.cacheHit ? 'follower' : 'leader', result: outcome.result };
}

export function resetSignedUrlSingleflightForTests(): void {
  inFlightCacheRuns.clear();
}
