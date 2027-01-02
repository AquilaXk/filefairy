import crypto from 'node:crypto';
import { inspectArchive } from '../conversions';
import { dispatchConversion } from '../conversions/dispatch';
import { mapWithConcurrency } from '../conversions/ocr-page-batch';
import { readMetadata, type MetadataReport } from '../jobs/metadata/read';
import { getFormatByExtension } from '../registry';
import { JOB_DEADLINE_AT, type JobDeadlined } from '../conversions/job-time';
import { CONVERSION_REFUSAL_CODES, isCodeOf, type ConversionRefusalCode } from '../refusal-codes';
import { maskServerText } from '../security/server-paths';
import { storageProvider } from '../storage';
import { StorageNotFoundError } from '../storage/adapters/adapter-interface';
import { eraseOwnedFile, removeStagedInput } from '../storage/retention-service';
import type { WorkerConversionResult, WorkerEngineOptions } from '../../worker/worker-types';
import type {
  ArchiveInspectResponse,
  ConversionJobData,
  ConversionJobResult,
  QueuedWatchedSourcePollOutcome,
} from '../types';
import {
  ArchiveEncryptedHeaderError,
  ArchiveInputUnprocessableError,
  ConversionFailedError,
  EncryptedOfficeDocumentError,
  EngineMissingError,
  MissingVolumeError,
  PayloadLimitError,
  QueueUnavailableError,
  WORKER_OUTPUT_MISSING_DETAIL,
  WorkerOutputMissingError,
} from '../types';
import type { Job, JobState } from './bullmq-engine';
import { sanitizeNodeOutputFilename } from './graph/node-jobs';
import { conversionQueue, getQueueForResourceClass, resolveTargetQueueForConversion } from './conversion-queue';
import {
  extractFormatFromFilename,
  resolveResourceClass,
  tierToPriority,
  type ResourceConversionOptions,
} from './resource-class';
import {
  failedTelemetryFieldsFromPayload,
  subscribeToJobTelemetry,
  type JobTelemetryEvent,
} from './job-telemetry';
import { enqueueConversionJob } from './enqueue';
import { hasLiveQueueWorker, isQueueOnlyWebMode, waitForRecyclingWorker } from './worker-presence';
import { DATA_URI_MAX_BYTES } from '../api/file-size-limit';
import { stagedInputKey, userConversionPrefix } from '../storage/key-namespace';
import { toolResultStorageKeys, type StoredToolEntry, type StoredToolJobResult } from '../tools/tool-job-store';
import type { ApiTool } from '../tools/tool-names';
import { pollWatchedSource } from '../watched-sources';
import {
  runWebTool,
  WEB_TOOL_REFUSAL_CODES,
  WebToolRefusal,
  type WebToolFile,
  type WebToolOptions,
  type WebToolOutput,
} from '../tools/web-tools';

/**
 * Stateless Web control-plane wait helper (`WEB_EXECUTION_MODE=queue-only`, Reference Service `wait=true` model).
 *
 * When `WEB_EXECUTION_MODE=queue-only`, Web replicas never execute native conversion engines or heavy tool buffers
 * in-process: they stage inputs into shared storage, enqueue onto `targetQueue` via `enqueueConversionJob`,
 * subscribe to completion/failure events on `targetQueue` (backed by bounded Redis polling), and propagate request/deadline
 * aborts directly to `targetQueue.cancelJob`.
 */

/** Resolves the format family used to select a resource-class queue for a web tool run. */
export function webToolResourceFormat(tool: ApiTool, firstFilename?: string): string {
  const ext = extractFormatFromFilename(firstFilename);
  const def = ext ? getFormatByExtension(ext) : undefined;
  if (tool === 'archive-create') return 'zip';
  if (tool === 'archive-extract') return def?.category === 'archive' ? def.id : 'zip';
  if (tool === 'media-package') {
    if (def && (def.category === 'audio' || def.category === 'video')) return def.id;
    return 'mp4';
  }
  if (tool === 'watermark-video') {
    return def?.category === 'video' ? def.id : 'mp4';
  }
  if (tool === 'watermark-image') {
    return def?.category === 'image' ? def.id : 'png';
  }
  if (
    tool === 'create-thumbnail' ||
    tool === 'edit-metadata' ||
    tool === 'resize-image' ||
    tool === 'crop-image' ||
    tool === 'remove-exif' ||
    tool === 'trim-video' ||
    tool === 'trim-audio' ||
    tool === 'extract-audio'
  ) {
    if (def) return def.id;
    if (ext) return ext;
  }
  return 'pdf';
}

export const WAIT_POLL_INITIAL_MS = 50;
export const WAIT_POLL_MAX_MS = 1_500;
const WAIT_POLL_BACKOFF_FACTOR = 2;
const CANCEL_SETTLE_MAX_MS = 1_000;
const CANCEL_SETTLE_STEP_MS = 50;
const MAX_CANCEL_SETTLE_STEPS = Math.floor(CANCEL_SETTLE_MAX_MS / CANCEL_SETTLE_STEP_MS);
const HTTP_BAD_REQUEST_MIN = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE_ENTITY = 422;
const HTTP_INTERNAL_SERVER_ERROR = 500;
const HTTP_MAX_STATUS = 599;
const INTERNAL_ERROR_DETAIL = 'Internal conversion error';

type QueueEngine = ReturnType<typeof getQueueForResourceClass>;

export interface RehydrateQueuedFailureInfo {
  message?: string;
  failedCode?: string;
  failedStatus?: number;
  failedRefusalCode?: string;
}

/**
 * Rehydrates a queued worker failure on the control plane using only allowlisted refusal codes and finite HTTP error
 * statuses, preserving typed 413/422/503/WorkerOutputMissingError subclasses for route error handlers. Server faults
 * (>= 500) and untyped crashes are replaced with a generic message so internal paths never leak or collapse to HTTP 400.
 */
export function rehydrateQueuedJobFailure(info: RehydrateQueuedFailureInfo): Error {
  const refusalCode = isCodeOf(CONVERSION_REFUSAL_CODES, info.failedRefusalCode)
    ? info.failedRefusalCode
    : undefined;
  const status =
    typeof info.failedStatus === 'number' &&
    Number.isFinite(info.failedStatus) &&
    info.failedStatus >= HTTP_BAD_REQUEST_MIN &&
    info.failedStatus <= HTTP_MAX_STATUS
      ? info.failedStatus
      : undefined;
  const code = typeof info.failedCode === 'string' && info.failedCode ? info.failedCode : 'ConversionFailedError';

  if (
    info.failedCode === 'EngineMissingError' ||
    info.failedCode === 'EngineUnavailableError' ||
    refusalCode === 'engine_unavailable'
  ) {
    return new EngineMissingError(maskServerText(info.message || 'Engine unavailable.'));
  }

  if (info.failedCode === 'WorkerOutputMissingError') {
    return new WorkerOutputMissingError(WORKER_OUTPUT_MISSING_DETAIL);
  }

  if (refusalCode !== undefined && status !== undefined && status < HTTP_INTERNAL_SERVER_ERROR) {
    const maskedMessage = maskServerText(info.message || 'Queued conversion failed.');
    if (info.failedCode === 'WebToolRefusal' && isCodeOf(WEB_TOOL_REFUSAL_CODES, refusalCode)) {
      return new WebToolRefusal(status, refusalCode, maskedMessage);
    }
    if (status === HTTP_PAYLOAD_TOO_LARGE) {
      const err = new PayloadLimitError(maskedMessage);
      err.name = code;
      (err as { refusalCode: ConversionRefusalCode }).refusalCode = refusalCode;
      return err;
    }
    if (status === HTTP_UNPROCESSABLE_ENTITY) {
      let err: ConversionFailedError;
      if (info.failedCode === 'ArchiveEncryptedHeaderError') {
        err = new ArchiveEncryptedHeaderError(maskedMessage);
      } else if (info.failedCode === 'MissingVolumeError' || refusalCode === 'missing_volume') {
        err = new MissingVolumeError('', maskedMessage);
      } else if (refusalCode === 'encrypted_input') {
        err = new EncryptedOfficeDocumentError(maskedMessage);
      } else {
        err = new ArchiveInputUnprocessableError(maskedMessage);
      }
      err.name = code;
      (err as { refusalCode: ConversionRefusalCode }).refusalCode = refusalCode;
      return err;
    }
    const err = new ConversionFailedError(maskedMessage);
    err.name = code;
    (err as { status?: number }).status = status;
    (err as { refusalCode?: ConversionRefusalCode }).refusalCode = refusalCode;
    return err;
  }

  const serverStatus =
    status !== undefined && status >= HTTP_INTERNAL_SERVER_ERROR ? status : HTTP_INTERNAL_SERVER_ERROR;
  if (refusalCode !== undefined) {
    const err = new ConversionFailedError(INTERNAL_ERROR_DETAIL);
    err.name = code;
    (err as { status?: number }).status = serverStatus;
    (err as { refusalCode?: ConversionRefusalCode }).refusalCode = refusalCode;
    return err;
  }

  const err = new Error(INTERNAL_ERROR_DETAIL);
  (err as { status?: number }).status = serverStatus;
  return err;
}

async function jobStateOf(job: Job<ConversionJobData, ConversionJobResult>): Promise<JobState> {
  if (typeof job.getState !== 'function') return job.state;
  const stateOrPromise: JobState | Promise<JobState> = job.getState();
  return Promise.resolve(stateOrPromise);
}

async function tryReadTargetJob(
  targetQueue: QueueEngine,
  jobId: string
): Promise<{ ok: true; job: Job<ConversionJobData, ConversionJobResult> | undefined } | { ok: false }> {
  try {
    return { ok: true, job: await targetQueue.getJob(jobId) };
  } catch {
    return { ok: false };
  }
}

async function settleQueueOnlyCleanup(params: {
  targetQueue: QueueEngine;
  jobId: string;
  inputKeys: readonly string[];
  resultKeysToErase: readonly string[];
  aborted: boolean;
  alreadyTerminal?: boolean;
  pendingCancel?: Promise<unknown>;
}): Promise<void> {
  const { targetQueue, jobId, inputKeys, resultKeysToErase, aborted, alreadyTerminal, pendingCancel } = params;
  if (aborted) {
    await (
      pendingCancel ??
      targetQueue.cancelJob(jobId, 'Synchronous caller disconnected or timed out').catch(() => undefined)
    );
    for (let step = 0; step < MAX_CANCEL_SETTLE_STEPS; step++) {
      const probe = await tryReadTargetJob(targetQueue, jobId);
      if (probe.ok && (!probe.job || (await jobStateOf(probe.job)) !== 'active')) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, CANCEL_SETTLE_STEP_MS));
    }
  }

  const keysToErase = new Set<string>(resultKeysToErase);
  let settledNotActive: boolean;
  if (!aborted && alreadyTerminal) {
    settledNotActive = true;
  } else {
    const finalProbe = await tryReadTargetJob(targetQueue, jobId);
    // If an abort raced with worker completion, erase any outputs the completed job just wrote before removing the job.
    if (aborted && finalProbe.ok && finalProbe.job?.returnvalue) {
      const rv = finalProbe.job.returnvalue;
      if (rv.toolResult) {
        for (const key of toolResultStorageKeys(rv.toolResult as StoredToolJobResult)) keysToErase.add(key);
      } else if (rv.resultKey) {
        keysToErase.add(rv.resultKey);
      }
    }
    settledNotActive = finalProbe.ok
      ? !finalProbe.job || (await jobStateOf(finalProbe.job)) !== 'active'
      : !aborted;
  }

  const cleanupTasks: Array<Promise<unknown>> = [];
  if (settledNotActive) {
    for (const key of inputKeys) {
      cleanupTasks.push(removeStagedInput(storageProvider, key).catch(() => undefined));
    }
    cleanupTasks.push(targetQueue.remove(jobId).catch(() => undefined));
  }
  for (const key of keysToErase) {
    cleanupTasks.push(eraseOwnedFile(storageProvider, key).catch(() => undefined));
  }
  if (cleanupTasks.length > 0) {
    await Promise.all(cleanupTasks);
  }
}

async function waitForQueuedJobResult(
  jobId: string,
  signal?: AbortSignal,
  targetQueue: QueueEngine = conversionQueue,
  onCancelStarted?: (promise: Promise<unknown>) => void
): Promise<ConversionJobResult> {
  signal?.throwIfAborted();

  return new Promise<ConversionJobResult>((resolve, reject) => {
    let settled = false;
    let pollInFlight = false;
    let pollDelayMs = WAIT_POLL_INITIAL_MS;
    let pollTimer: NodeJS.Timeout | null = null;
    const unsubscribers: Array<() => void> = [];

    const cleanup = (): void => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      while (unsubscribers.length > 0) {
        unsubscribers.pop()?.();
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishResolve = (result: ConversionJobResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onTelemetryEvent = (ev: JobTelemetryEvent): void => {
      const payload = (ev.data ?? {}) as Record<string, unknown> & {
        result?: ConversionJobResult;
        error?: unknown;
      };
      // Pub/Sub telemetry is live for this job: relax fallback polling immediately to the ceiling.
      pollDelayMs = WAIT_POLL_MAX_MS;
      if (ev.event === 'completed' && payload.result) {
        finishResolve(payload.result);
      } else if (ev.event === 'completed') {
        void pollOnce();
      } else if (ev.event === 'failed') {
        const failedFields = failedTelemetryFieldsFromPayload(payload);
        finishReject(
          rehydrateQueuedJobFailure({
            message: typeof payload.error === 'string' && payload.error ? payload.error : undefined,
            ...failedFields,
          })
        );
      } else if (ev.event === 'cancelled') {
        const message = typeof payload.error === 'string' && payload.error ? payload.error : 'Job cancelled.';
        finishReject(signal?.aborted ? signal.reason : new ConversionFailedError(message));
      }
    };

    const onAbort = (): void => {
      const cancelPromise = targetQueue
        .cancelJob(jobId, 'Synchronous caller disconnected or timed out')
        .catch(() => undefined);
      onCancelStarted?.(cancelPromise);
      finishReject(signal?.reason ?? new Error('The operation was aborted.'));
    };

    unsubscribers.push(subscribeToJobTelemetry(targetQueue, jobId, onTelemetryEvent));
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const scheduleNextPoll = (): void => {
      if (settled || pollTimer) return;
      const delay = pollDelayMs;
      pollDelayMs = Math.min(WAIT_POLL_MAX_MS, pollDelayMs * WAIT_POLL_BACKOFF_FACTOR);
      pollTimer = setTimeout(() => {
        pollTimer = null;
        void pollOnce();
      }, delay);
      pollTimer.unref?.();
    };

    const pollOnce = async (): Promise<void> => {
      if (settled || pollInFlight) return;
      pollInFlight = true;
      try {
        const snapshot =
          typeof targetQueue.getJobWaitSnapshot === 'function'
            ? await targetQueue.getJobWaitSnapshot(jobId)
            : await (async () => {
                const job = await targetQueue.getJob(jobId);
                if (!job) return undefined;
                return {
                  state: await jobStateOf(job),
                  returnvalue: job.returnvalue,
                  failedReason: job.failedReason,
                  failedCode: job.failedCode,
                  failedStatus: job.failedStatus,
                  failedRefusalCode: job.failedRefusalCode,
                };
              })();
        if (!snapshot) return;
        if (snapshot.state === 'completed' && snapshot.returnvalue) {
          finishResolve(snapshot.returnvalue);
        } else if (snapshot.state === 'failed') {
          finishReject(
            rehydrateQueuedJobFailure({
              message: snapshot.failedReason || undefined,
              failedCode: snapshot.failedCode,
              failedStatus: snapshot.failedStatus,
              failedRefusalCode: snapshot.failedRefusalCode,
            })
          );
        } else if (snapshot.state === 'cancelled') {
          finishReject(signal?.aborted ? signal.reason : new ConversionFailedError(snapshot.failedReason || 'Job cancelled.'));
        }
      } catch {
        // Transient poll error; next tick or event listener will settle or deadline will abort.
      } finally {
        pollInFlight = false;
        scheduleNextPoll();
      }
    };

    void pollOnce();
  });
}

export interface SyncConversionDispatchParams {
  inputBuffer: Buffer;
  sourceFormat: string;
  targetFormat: string;
  options: WorkerEngineOptions & { deadlineAt?: number };
  originalFilename: string;
  userId: string;
  tier: string;
  /**
   * When set in `WEB_EXECUTION_MODE=queue-only`, directs the worker to store and register the output
   * directly under `conversions/<userId>/...`, eliminating the web-tier DELETE + re-PUT round trip.
   */
  retainOutput?: {
    baseName: string;
    defaultExtension: string;
    needBuffer: 'always' | 'within-data-uri';
  };
  /**
   * When true in `WEB_EXECUTION_MODE=queue-only`, leaves the completed worker output in storage and returns its
   * `transientResultKey` with an empty buffer. When `'above-data-uri'`, only defers outputs larger than
   * `DATA_URI_MAX_BYTES`. The caller must delete `transientResultKey` once consumed.
   */
  deferOutputRead?: boolean | 'above-data-uri';
  /**
   * When true in hybrid mode, keeps large file-backed outputs (`> DATA_URI_MAX_BYTES`) on disk instead of
   * materializing them into RAM. The caller owns cleanup of `result.filePath`.
   */
  keepFileBacked?: boolean;
}

export type SyncRouteConversionResult = WorkerConversionResult & {
  /** Final retained storage key already saved and registered by the worker when `retainOutput` was honored. */
  retainedStorageKey?: string;
  /** Transient worker output key left in storage when `deferOutputRead` is true; caller owns cleanup. */
  transientResultKey?: string;
};

export async function assertLiveQueueWorker(params: {
  signal?: AbortSignal;
  deadlineAt?: number;
  detail: string;
  queueName?: string;
}): Promise<void> {
  const checkLive = params.queueName
    ? () => hasLiveQueueWorker(undefined, params.queueName)
    : () => hasLiveQueueWorker();
  if (await checkLive()) return;
  if (await waitForRecyclingWorker({ signal: params.signal, deadlineAt: params.deadlineAt, checkLive })) {
    return;
  }
  throw new QueueUnavailableError('worker-pool', params.detail);
}

function buildSyncRouteResult(
  jobResult: ConversionJobResult,
  buffer: Buffer,
  size: number,
  retainedStorageKey?: string,
  transientResultKey?: string
): SyncRouteConversionResult {
  return {
    buffer,
    mimeType: jobResult.mimeType,
    filename: jobResult.filename,
    size,
    engineUsed: (jobResult.engineUsed ?? 'internal-fallback') as WorkerConversionResult['engineUsed'],
    executionTimeMs: jobResult.durationMs,
    engine: jobResult.engine as WorkerConversionResult['engine'],
    engineVersion: jobResult.engineVersion,
    fallbackReason: jobResult.fallbackReason,
    ocrEngine: jobResult.ocrEngine,
    ocrConfidence: jobResult.ocrConfidence,
    sourceFrameCount: jobResult.sourceFrameCount,
    frameUsed: jobResult.frameUsed,
    ...(retainedStorageKey ? { retainedStorageKey } : {}),
    ...(transientResultKey ? { transientResultKey } : {}),
    metadata: {
      ...(jobResult.warnings ? { warnings: jobResult.warnings } : {}),
      ...(jobResult.droppedStreams ? { droppedStreams: jobResult.droppedStreams } : {}),
    },
  };
}

export async function dispatchSyncRouteConversion(
  params: SyncConversionDispatchParams
): Promise<SyncRouteConversionResult> {
  if (!isQueueOnlyWebMode()) {
    return dispatchConversion(
      params.inputBuffer,
      params.sourceFormat,
      params.targetFormat,
      params.options,
      params.originalFilename,
      params.keepFileBacked ? { keepFileBacked: true } : undefined
    );
  }

  const { signal, deadlineAt, ...serializableOptions } = params.options;
  const effectiveDeadlineAt = deadlineAt ?? (params.options as JobDeadlined)[JOB_DEADLINE_AT];
  const resourceClass = resolveResourceClass(
    params.sourceFormat,
    params.targetFormat,
    params.inputBuffer.length,
    serializableOptions
  );
  const targetQueue = await resolveTargetQueueForConversion(resourceClass, serializableOptions);
  await assertLiveQueueWorker({
    signal,
    deadlineAt: effectiveDeadlineAt,
    queueName: targetQueue.name,
    detail: 'No live conversion worker is available to process WEB_EXECUTION_MODE=queue-only requests.',
  });

  const jobId = `sync_${crypto.randomUUID()}`;
  const safeName = sanitizeNodeOutputFilename(params.originalFilename, `input.${params.sourceFormat}`);
  const tempInputKey = stagedInputKey(params.userId, `${jobId}_${safeName}`);
  await storageProvider.saveObject(tempInputKey, params.inputBuffer, 'application/octet-stream', safeName);
  const retainedPrefix = params.retainOutput
    ? `${userConversionPrefix(params.userId)}${Date.now()}_${crypto.randomBytes(6).toString('hex')}_`
    : undefined;
  const jobData: ConversionJobData = {
    jobId,
    originalFilename: params.originalFilename,
    sourceFormat: params.sourceFormat,
    targetFormat: params.targetFormat,
    fileSize: params.inputBuffer.length,
    storageKey: tempInputKey,
    options: serializableOptions,
    userId: params.userId,
    resourceClass,
    transientSyncWait: true,
    ...(retainedPrefix && params.retainOutput
      ? {
          retainedOutputKeyPrefix: retainedPrefix,
          retainedOutputBaseName: params.retainOutput.baseName,
          retainedOutputExtension: params.retainOutput.defaultExtension,
        }
      : {}),
  };

  let resultKeyToErase: string | undefined;
  let retainCompletedResult = false;
  let jobCompleted = false;
  let enqueued = false;
  let pendingCancel: Promise<unknown> | undefined;
  try {
    await enqueueConversionJob(
      targetQueue,
      'convert',
      jobData,
      { jobId, priority: tierToPriority(params.tier) },
      { tier: params.tier, inputBytes: params.inputBuffer.length, notAfter: effectiveDeadlineAt }
    );
    enqueued = true;
    const jobResult = await waitForQueuedJobResult(jobId, signal, targetQueue, (promise) => {
      pendingCancel = promise;
    });
    jobCompleted = true;
    resultKeyToErase = jobResult.resultKey;
    const retainedDirectly = Boolean(retainedPrefix && jobResult.resultKey.startsWith(retainedPrefix));
    const deferRead =
      !retainedDirectly &&
      (params.deferOutputRead === true ||
        (params.deferOutputRead === 'above-data-uri' && jobResult.size > DATA_URI_MAX_BYTES));
    if (deferRead) {
      signal?.throwIfAborted();
      retainCompletedResult = true;
      return buildSyncRouteResult(jobResult, Buffer.alloc(0), jobResult.size, undefined, jobResult.resultKey);
    }
    const shouldReadBuffer =
      !retainedDirectly ||
      params.retainOutput?.needBuffer === 'always' ||
      jobResult.size <= DATA_URI_MAX_BYTES;
    if (!shouldReadBuffer) {
      signal?.throwIfAborted();
      retainCompletedResult = true;
      return buildSyncRouteResult(jobResult, Buffer.alloc(0), jobResult.size, jobResult.resultKey);
    }

    const stored = await storageProvider.getObject(jobResult.resultKey);
    if (!stored) {
      throw new ConversionFailedError('Worker completed conversion without a readable output object.');
    }
    try {
      // Read the lazy getter before `finally` releases any staged temp file; `release()` only unlinks disk state and never mutates the buffer.
      const outputBuffer = stored.buffer;
      signal?.throwIfAborted();
      if (retainedDirectly) retainCompletedResult = true;
      return buildSyncRouteResult(
        jobResult,
        outputBuffer,
        outputBuffer.length,
        retainedDirectly ? jobResult.resultKey : undefined
      );
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  } finally {
    await settleQueueOnlyCleanup({
      targetQueue,
      jobId,
      inputKeys: [tempInputKey],
      resultKeysToErase: !retainCompletedResult && resultKeyToErase ? [resultKeyToErase] : [],
      aborted: !retainCompletedResult && Boolean(signal?.aborted || pendingCancel) && enqueued,
      alreadyTerminal: jobCompleted,
      pendingCancel,
    });
  }
}

export type SyncWebToolResult =
  | WebToolOutput
  | { kind: 'stored-entries'; entries: StoredToolEntry[] };

export async function dispatchSyncWebTool(params: {
  tool: ApiTool;
  files: WebToolFile[];
  options: WebToolOptions;
  userId: string;
  tier: string;
  signal?: AbortSignal;
  deadlineAt?: number;
}): Promise<SyncWebToolResult> {
  if (!isQueueOnlyWebMode()) {
    return runWebTool(params.tool, params.files, params.options, params.signal);
  }

  const totalBytes = params.files.reduce((sum, f) => sum + f.buffer.length, 0);
  const sourceFormat = webToolResourceFormat(params.tool, params.files[0]?.name);
  const resClass = resolveResourceClass(
    sourceFormat,
    sourceFormat,
    totalBytes,
    params.options as ResourceConversionOptions
  );
  const targetQueue = getQueueForResourceClass(resClass);

  await assertLiveQueueWorker({
    signal: params.signal,
    deadlineAt: params.deadlineAt,
    queueName: targetQueue.name,
    detail: 'No live conversion worker is available to process WEB_EXECUTION_MODE=queue-only tool requests.',
  });

  const jobId = `synctool_${crypto.randomUUID()}`;
  const storedRefs: Array<{ key: string; name: string }> = [];
  const cleanupKeys: string[] = [];

  let resultKeysToErase: string[] = [];
  let enqueued = false;
  let pendingCancel: Promise<unknown> | undefined;
  try {
    const staged = await mapWithConcurrency(params.files, 8, async (file, i) => {
      params.signal?.throwIfAborted();
      const safeName = sanitizeNodeOutputFilename(file.name, `input_${i + 1}.bin`);
      const key = stagedInputKey(params.userId, `${jobId}_${i}_${safeName}`);
      await storageProvider.saveObject(key, file.buffer, 'application/octet-stream', safeName);
      cleanupKeys.push(key);
      return { key, name: file.name };
    });
    storedRefs.push(...staged);

    await enqueueConversionJob(
      targetQueue,
      'web-tool-sync',
      {
        jobId,
        originalFilename: params.tool,
        sourceFormat,
        targetFormat: sourceFormat,
        fileSize: totalBytes,
        options: {},
        userId: params.userId,
        resourceClass: resClass,
        transientSyncWait: true,
        toolJob: {
          tool: params.tool,
          options: (params.options ?? {}) as Record<string, unknown>,
          storedRefs,
          cleanupUploadKeys: cleanupKeys,
        },
      },
      { jobId, priority: tierToPriority(params.tier) },
      { tier: params.tier, inputBytes: totalBytes, notAfter: params.deadlineAt }
    );
    enqueued = true;

    const completed = await waitForQueuedJobResult(jobId, params.signal, targetQueue, (promise) => {
      pendingCancel = promise;
    });
    const toolResult = completed.toolResult as StoredToolJobResult | undefined;
    if (!toolResult) {
      throw new ConversionFailedError('Worker completed tool request without returning toolResult.');
    }
    if (toolResult.kind === 'file') {
      if (toolResult.file.key) resultKeysToErase.push(toolResult.file.key);
      const stored = toolResult.file.key ? await storageProvider.getObject(toolResult.file.key) : undefined;
      if (!stored) {
        throw new ConversionFailedError('Worker tool output file could not be read.');
      }
      try {
        const outputBuffer = stored.buffer;
        return {
          kind: 'file',
          filename: toolResult.file.name,
          mimeType: completed.mimeType || stored.mimeType,
          buffer: outputBuffer,
        };
      } finally {
        await stored.release?.().catch(() => undefined);
      }
    }
    if (toolResult.kind === 'json') {
      if (params.signal?.aborted) {
        throw params.signal.reason ?? new Error('The operation was aborted.');
      }
      return { kind: 'json', payload: toolResult.payload };
    }
    if (params.signal?.aborted) {
      resultKeysToErase = toolResult.entries.map((entry) => entry.key);
      throw params.signal.reason ?? new Error('The operation was aborted.');
    }
    // The worker already saved each entry under the owner's retained key space: return those references directly.
    return { kind: 'stored-entries', entries: toolResult.entries };
  } finally {
    await settleQueueOnlyCleanup({
      targetQueue,
      jobId,
      inputKeys: cleanupKeys,
      resultKeysToErase,
      aborted: Boolean(params.signal?.aborted || pendingCancel) && enqueued,
      pendingCancel,
    });
  }
}

export interface SyncArchiveInspectParams {
  archiveBuffer?: Buffer;
  storageKey?: string;
  inputBytes: number;
  filename?: string;
  password?: string;
  userId: string;
  tier: string;
  signal?: AbortSignal;
  deadlineAt?: number;
}

export async function dispatchSyncArchiveInspection(
  params: SyncArchiveInspectParams
): Promise<ArchiveInspectResponse> {
  if (!isQueueOnlyWebMode()) {
    if (params.archiveBuffer) {
      return inspectArchive(params.archiveBuffer, {
        filename: params.filename,
        password: params.password,
        signal: params.signal,
      });
    }
    if (!params.storageKey) {
      throw new ConversionFailedError('Archive buffer or storageKey is required for inspection.');
    }
    const stored = await storageProvider.getObject(params.storageKey);
    if (!stored) {
      throw new StorageNotFoundError(params.storageKey, storageProvider.providerName);
    }
    try {
      return await inspectArchive(stored.buffer, {
        filename: params.filename ?? stored.filename,
        password: params.password,
        signal: params.signal,
      });
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }

  const resourceClass = resolveResourceClass('zip', 'zip', params.inputBytes, {});
  const targetQueue = getQueueForResourceClass(resourceClass);
  await assertLiveQueueWorker({
    signal: params.signal,
    deadlineAt: params.deadlineAt,
    queueName: targetQueue.name,
    detail: 'No live conversion worker is available to process WEB_EXECUTION_MODE=queue-only archive inspections.',
  });

  params.signal?.throwIfAborted();
  const jobId = `syncinspect_${crypto.randomUUID()}`;
  const inputKeys: string[] = [];
  let effectiveStorageKey = params.storageKey;
  let enqueued = false;
  let pendingCancel: Promise<unknown> | undefined;
  try {
    if (!effectiveStorageKey) {
      if (!params.archiveBuffer) {
        throw new ConversionFailedError('Archive buffer or storageKey is required for inspection.');
      }
      const safeName = sanitizeNodeOutputFilename(params.filename ?? 'archive.zip', 'archive.zip');
      const tempInputKey = stagedInputKey(params.userId, `${jobId}_${safeName}`);
      await storageProvider.saveObject(tempInputKey, params.archiveBuffer, 'application/octet-stream', safeName);
      effectiveStorageKey = tempInputKey;
      inputKeys.push(tempInputKey);
    }

    await enqueueConversionJob(
      targetQueue,
      'archive-inspect-sync',
      {
        jobId,
        originalFilename: params.filename ?? 'archive',
        sourceFormat: 'zip',
        targetFormat: 'zip',
        fileSize: params.inputBytes,
        options: {},
        userId: params.userId,
        resourceClass,
        transientSyncWait: true,
        archiveInspect: {
          storageKey: effectiveStorageKey,
          ...(params.filename ? { filename: params.filename } : {}),
          ...(inputKeys.length > 0 ? { cleanupUploadKeys: inputKeys } : {}),
          ...(params.password ? { options: { password: params.password } } : {}),
        },
      },
      { jobId, priority: tierToPriority(params.tier) },
      { tier: params.tier, inputBytes: params.inputBytes, notAfter: params.deadlineAt }
    );
    enqueued = true;

    const completed = await waitForQueuedJobResult(jobId, params.signal, targetQueue, (promise) => {
      pendingCancel = promise;
    });
    if (!completed.archiveInspection) {
      throw new ConversionFailedError('Worker completed archive inspection without returning archiveInspection.');
    }
    return completed.archiveInspection as ArchiveInspectResponse;
  } finally {
    await settleQueueOnlyCleanup({
      targetQueue,
      jobId,
      inputKeys,
      resultKeysToErase: [],
      aborted: Boolean(params.signal?.aborted || pendingCancel) && enqueued,
      pendingCancel,
    });
  }
}

export interface SyncMetadataInspectParams {
  buffer: Buffer;
  filename: string;
  userId: string;
  tier: string;
  signal?: AbortSignal;
  deadlineAt?: number;
}

/**
 * Inspects file metadata in-process when allowed, or stages the input and dispatches a transient
 * worker job when `WEB_EXECUTION_MODE=queue-only` so media probes (`ffprobe`) run on workers.
 */
export async function dispatchSyncMetadataInspection(
  params: SyncMetadataInspectParams
): Promise<MetadataReport> {
  if (!isQueueOnlyWebMode()) {
    return readMetadata(params.buffer, params.filename, params.signal);
  }

  const sourceFormat = webToolResourceFormat('edit-metadata', params.filename);
  const resourceClass = resolveResourceClass(sourceFormat, sourceFormat, params.buffer.length, {});
  const targetQueue = getQueueForResourceClass(resourceClass);
  await assertLiveQueueWorker({
    signal: params.signal,
    deadlineAt: params.deadlineAt,
    queueName: targetQueue.name,
    detail: 'No live conversion worker is available to process WEB_EXECUTION_MODE=queue-only metadata inspections.',
  });

  params.signal?.throwIfAborted();
  const jobId = `syncmeta_${crypto.randomUUID()}`;
  const safeName = sanitizeNodeOutputFilename(params.filename, 'input.bin');
  const tempInputKey = stagedInputKey(params.userId, `${jobId}_${safeName}`);
  const inputKeys: string[] = [];
  let enqueued = false;
  let pendingCancel: Promise<unknown> | undefined;
  try {
    await storageProvider.saveObject(tempInputKey, params.buffer, 'application/octet-stream', safeName);
    inputKeys.push(tempInputKey);

    await enqueueConversionJob(
      targetQueue,
      'metadata-inspect-sync',
      {
        jobId,
        originalFilename: params.filename,
        sourceFormat,
        targetFormat: sourceFormat,
        fileSize: params.buffer.length,
        options: {},
        userId: params.userId,
        resourceClass,
        transientSyncWait: true,
        metadataInspect: {
          storageKey: tempInputKey,
          filename: params.filename,
          cleanupUploadKeys: inputKeys,
        },
      },
      { jobId, priority: tierToPriority(params.tier) },
      { tier: params.tier, inputBytes: params.buffer.length, notAfter: params.deadlineAt }
    );
    enqueued = true;

    const completed = await waitForQueuedJobResult(jobId, params.signal, targetQueue, (promise) => {
      pendingCancel = promise;
    });
    if (!completed.metadataReport || typeof completed.metadataReport !== 'object') {
      throw new ConversionFailedError('Worker completed metadata inspection without returning metadataReport.');
    }
    return completed.metadataReport as MetadataReport;
  } finally {
    await settleQueueOnlyCleanup({
      targetQueue,
      jobId,
      inputKeys,
      resultKeysToErase: [],
      aborted: Boolean(params.signal?.aborted || pendingCancel) && enqueued,
      pendingCancel,
    });
  }
}

export interface DispatchWatchedSourcePollOptions {
  signal?: AbortSignal;
  deadlineAt?: number;
}

/**
 * Runs one bounded watched-source poll locally in hybrid mode, or dispatches it to a light-line worker when
 * `WEB_EXECUTION_MODE=queue-only` so the web process never lists customer storage or builds the graph.
 */
export async function dispatchWatchedSourcePoll(
  watchedSourceId: string,
  userId: string,
  tier: string,
  options: DispatchWatchedSourcePollOptions = {}
): Promise<QueuedWatchedSourcePollOutcome> {
  if (!isQueueOnlyWebMode()) {
    return { kind: 'ok', result: await pollWatchedSource(watchedSourceId, userId) };
  }

  const resourceClass = 'light';
  const targetQueue = getQueueForResourceClass(resourceClass);
  await assertLiveQueueWorker({
    signal: options.signal,
    deadlineAt: options.deadlineAt,
    queueName: targetQueue.name,
    detail: 'No live conversion worker is available to process WEB_EXECUTION_MODE=queue-only watched-source polls.',
  });
  options.signal?.throwIfAborted();
  const jobId = `syncwatch_${crypto.randomUUID()}`;
  let enqueued = false;
  let pendingCancel: Promise<unknown> | undefined;
  try {
    await enqueueConversionJob(
      targetQueue,
      'watched-source-poll',
      {
        jobId,
        originalFilename: 'watched-source',
        sourceFormat: 'json',
        targetFormat: 'json',
        fileSize: 0,
        options: {},
        userId,
        resourceClass,
        transientSyncWait: true,
        watchedSourcePoll: { watchedSourceId },
      },
      { jobId, priority: tierToPriority(tier) },
      { tier, inputBytes: 0, notAfter: options.deadlineAt }
    );
    enqueued = true;

    const completed = await waitForQueuedJobResult(jobId, options.signal, targetQueue, (promise) => {
      pendingCancel = promise;
    });
    if (!completed.watchedSourcePoll) {
      throw new ConversionFailedError('Worker completed watched-source poll without returning an outcome.');
    }
    return completed.watchedSourcePoll;
  } finally {
    await settleQueueOnlyCleanup({
      targetQueue,
      jobId,
      inputKeys: [],
      resultKeysToErase: [],
      aborted: Boolean(options.signal?.aborted || pendingCancel) && enqueued,
      pendingCancel,
    });
  }
}
