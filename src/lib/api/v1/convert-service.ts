import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import { baseCredits } from '@/lib/billing/credits';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import { isUnknownHandOffError } from '@/lib/api-keys/hand-off';
import type { ConversionTrace } from '@/lib/api/conversion-outcome-log';
import type { User } from '@/lib/auth/types';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { resolveTargetQueueForConversion } from '@/lib/queue/conversion-queue';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { DEFAULT_JOB_RETRY_OPTIONS, handOffConversionJob, trustedInputBytes } from '@/lib/queue/enqueue';
import { resolveResourceClass, tierToPriority } from '@/lib/queue/resource-class';
import { bindJobLimits, stripEngineControls } from '@/lib/conversions/job-time';
import { conversionDeadlineMs, syncDeadlineMs } from '@/lib/queue/job-deadline';
import { runUnderDeadline } from '@/lib/api/sync-deadline';
import {
  assertLiveQueueWorker,
  dispatchSyncRouteConversion,
  type SyncRouteConversionResult,
} from '@/lib/queue/wait-for-job';
import { isQueueOnlyWebMode } from '@/lib/queue/worker-presence';
import { assertNotSpoofedFile } from '@/lib/security/file-guard';
import { wantsRawResponse } from '@/lib/api/idempotency';
import { DATA_URI_MAX_BYTES } from '@/lib/api/file-size-limit';
import { storageProvider } from '@/lib/storage';
import {
  eraseOwnedFile,
  registerStoredResult,
  saveRetainedResult,
  saveStoredObjectFromFile,
} from '@/lib/storage/retention-service';
import { resolveRetentionPolicy } from '@/lib/storage/result-retention';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { describeStorageError } from '@/lib/api/storage-error-response';
import { pipeStreamToStorageMultipart } from '@/lib/streaming/large-payload-streamer';
import { recordCompletedUpload } from '@/lib/api/completed-upload';
import { spoofRefusalProblem } from '@/lib/api/typed-failure-response';
import { ConversionFailedError, RequestAbortedError, WorkerOutputMissingError } from '@/lib/types';
import type { ValidatedConvertInput } from './convert-validation';
import { buildAsyncAcceptedResponse, type ConversionAnswer } from './convert-response';

const ZIP_MIME_TYPE = 'application/zip';

/** A validated request whose conversion unit is reserved, with what its answer needs. */
export interface ReservedConversion extends ValidatedConvertInput {
  req: NextRequest;
  user: User;
  sandbox?: boolean;
  validatedBuffer?: Buffer;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookKeyId?: string;
  rateLimitHeaders: Record<string, string>;
  instanceUri: string;
  startTime: number;
  reply: (res: NextResponse | Response) => Promise<NextResponse | Response>;
  trace: ConversionTrace;
  lockLostSignal?: AbortSignal;
}

/** Hands a large or `respond-async` conversion to the queue: its job owns the unit once queued, and commits it or gives it back. */
export async function queueReservedConversion(c: ReservedConversion, unit: ReservedUnit): Promise<NextResponse | Response> {
  if (c.lockLostSignal?.aborted) {
    throw new RequestAbortedError();
  }
  const { file, sourceDef, targetDef, options, user, rateLimitHeaders, instanceUri, reply, trace } = c;
  const safeFilename = sanitizeNodeOutputFilename(file.name, 'upload');
  // Asynchronous zero-heap streaming handoff: pipe stream directly to storage multipart upload
  let uploadedStorageKey: string;
  try {
    const streamResult = await pipeStreamToStorageMultipart(file.stream(), {
      filename: safeFilename,
      mimeType: file.type || 'application/octet-stream',
      expectedTotalSize: file.size,
      sourceExtension: sourceDef.extension,
      storage: storageProvider,
      ownerUserId: user.id,
    });
    uploadedStorageKey = streamResult.storageKey;
  } catch (err: unknown) {
    trace.cause = err;
    const storageProblem = describeStorageError(err);
    if (storageProblem) {
      return reply(
        createProblemDetailsResponse(
          storageProblem.status,
          storageProblem.detail,
          instanceUri,
          storageProblem.title,
          undefined,
          { ...rateLimitHeaders, ...storageProblem.headers }
        )
      );
    }
    return reply(
      createProblemDetailsResponse(
        400,
        (err instanceof Error && err.message) || 'File upload or validation failed.',
        instanceUri,
        'Bad Request',
        undefined,
        rateLimitHeaders
      )
    );
  }

  const unrecorded = await recordCompletedUpload(storageProvider, uploadedStorageKey, instanceUri, { jobInput: true });
  if (unrecorded) return reply(unrecorded);

  const cleanOptions = stripEngineControls(options);
  let inputBytes: number | undefined;
  let resClass: ReturnType<typeof resolveResourceClass>;
  let targetQueue: Awaited<ReturnType<typeof resolveTargetQueueForConversion>>;
  let job: Awaited<ReturnType<typeof handOffConversionJob>>;
  try {
    inputBytes = await trustedInputBytes({ storageKey: uploadedStorageKey }, storageProvider);
    const routedBytes = inputBytes ?? file.size;
    resClass = resolveResourceClass(sourceDef.id, targetDef.id, routedBytes, cleanOptions);
    targetQueue = await resolveTargetQueueForConversion(resClass, cleanOptions);

    if (isQueueOnlyWebMode()) {
      const waitSignal = c.lockLostSignal ? AbortSignal.any([c.req.signal, c.lockLostSignal]) : c.req.signal;
      await assertLiveQueueWorker({
        signal: waitSignal,
        queueName: targetQueue.name,
        detail: `No live conversion worker is available to process queue "${targetQueue.name}".`,
      });
    }
    if (c.lockLostSignal?.aborted) {
      throw new RequestAbortedError();
    }

    job = await handOffConversionJob(
      unit,
      targetQueue,
      {
        jobId: '',
        originalFilename: safeFilename,
        sourceFormat: sourceDef.id,
        targetFormat: targetDef.id,
        fileSize: file.size,
        storageKey: uploadedStorageKey,
        options: cleanOptions,
        webhookUrl: c.webhookUrl,
        webhookSecret: c.webhookSecret,
        webhookKeyId: c.webhookKeyId,
        apiKeyId: trace.apiKeyId,
        requestId: trace.requestId,
        userId: user.id,
        resourceClass: resClass,
        sandbox: c.sandbox,
      },
      {
        ...DEFAULT_JOB_RETRY_OPTIONS,
        priority: tierToPriority(user.tier),
      },
      { tier: user.tier, inputBytes }
    );
  } catch (err: unknown) {
    if (!isUnknownHandOffError(err)) {
      await eraseOwnedFile(storageProvider, uploadedStorageKey).catch(() => undefined);
    }
    throw err;
  }

  return reply(
    buildAsyncAcceptedResponse({
      jobId: job.id,
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      originalFilename: safeFilename,
      fileSize: file.size,
      createdAt: job.timestamp,
      rateLimitHeaders,
    })
  );
}

async function persistSyncConversionOutput(
  conversionResult: SyncRouteConversionResult,
  userId: string,
  outFileName: string,
  signal?: AbortSignal
): Promise<{ storageKey: string; savedLocally: boolean }> {
  if (conversionResult.retainedStorageKey) {
    return { storageKey: conversionResult.retainedStorageKey, savedLocally: false };
  }
  const storageKey = `conversions/${userId}/${Date.now()}_${crypto.randomBytes(6).toString('hex')}_${outFileName}`;
  if (
    conversionResult.filePath &&
    conversionResult.size > DATA_URI_MAX_BYTES &&
    typeof storageProvider.saveObjectFromFile === 'function'
  ) {
    try {
      await saveStoredObjectFromFile(
        storageProvider,
        {
          sourceFilePath: conversionResult.filePath,
          targetKey: storageKey,
          mimeType: conversionResult.mimeType,
          filename: outFileName,
          ttlMs: resolveRetentionPolicy().undeliveredTtlMs,
        },
        signal
      );
      await registerStoredResult(storageProvider, storageKey);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if ((code === 'ENOENT' || code === 'ENOTDIR') && !fs.existsSync(conversionResult.filePath)) {
        throw new WorkerOutputMissingError(path.basename(conversionResult.filePath));
      }
      throw err;
    } finally {
      await fs.promises.rm(conversionResult.filePath, { force: true }).catch(() => undefined);
    }
    return { storageKey, savedLocally: true };
  }
  try {
    await saveRetainedResult(storageProvider, storageKey, conversionResult.buffer, conversionResult.mimeType, outFileName);
  } finally {
    if (conversionResult.filePath) {
      await fs.promises.rm(conversionResult.filePath, { force: true }).catch(() => undefined);
    }
  }
  return { storageKey, savedLocally: true };
}

async function openLargeRawStreamIfNeeded(
  wantsRaw: boolean,
  outputSize: number,
  storageKey: string,
  conversionResult: SyncRouteConversionResult
): Promise<Readable | undefined> {
  if (!wantsRaw || outputSize <= DATA_URI_MAX_BYTES) return undefined;
  if (typeof storageProvider.openReadStream !== 'function') {
    if (conversionResult.retainedStorageKey && conversionResult.buffer.byteLength !== outputSize) {
      throw new ConversionFailedError('Converted output stream is unavailable.');
    }
    return undefined;
  }
  const opened = (await storageProvider.openReadStream(storageKey)) as Readable | null;
  if (!opened) {
    if (conversionResult.retainedStorageKey || conversionResult.filePath) {
      throw new ConversionFailedError('Worker completed conversion without a readable output stream.');
    }
    return undefined;
  }
  return opened;
}

/**
 * Runs a synchronous conversion, stores and records its result, formats the answer, and commits the reserved unit.
 */
export async function executeSyncConversion(
  c: ReservedConversion,
  unit: ReservedUnit,
  formatAnswer: (req: NextRequest, answer: ConversionAnswer) => NextResponse
): Promise<NextResponse | Response> {
  const { req, user, file, sourceDef, targetDef, options, rateLimitHeaders, instanceUri, startTime, reply, trace } = c;
  const safeFilename = sanitizeNodeOutputFilename(file.name, 'upload');
  const inputBuffer = c.validatedBuffer ?? Buffer.from(await file.arrayBuffer());

  // Fail-closed verification against spoofed file extensions using initial-byte MIME magic sniffing
  try {
    assertNotSpoofedFile(inputBuffer, sourceDef.extension, safeFilename);
  } catch (err: unknown) {
    trace.cause = err;
    return reply(
      spoofRefusalProblem(err, instanceUri, rateLimitHeaders) ??
        createProblemDetailsResponse(
          400,
          (err instanceof Error && err.message) || 'File spoofing detected.',
          instanceUri,
          undefined,
          undefined,
          rateLimitHeaders,
          undefined,
          { code: 'spoofed_file' }
        )
    );
  }

  // Convert through the shared dispatcher (native engines first, in-process where valid)
  const deadlineMs = syncDeadlineMs(
    conversionDeadlineMs({
      tier: user.tier,
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      inputBytes: inputBuffer.length,
    })
  );
  const baseName = safeFilename.replace(/\.[^/.]+$/, '');
  const defaultExtension = targetDef.extension || targetDef.id;
  const wantsRaw = wantsRawResponse(req);
  const conversionStartedAt = Date.now();
  const deadlineRequest = c.lockLostSignal
    ? { signal: AbortSignal.any([req.signal, c.lockLostSignal]) }
    : req;
  const conversionResult = await runUnderDeadline(deadlineRequest, deadlineMs, (limits) =>
    dispatchSyncRouteConversion({
      inputBuffer,
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      options: bindJobLimits(options, limits),
      originalFilename: safeFilename,
      userId: user.id,
      tier: user.tier,
      keepFileBacked: wantsRaw,
      retainOutput: {
        baseName,
        defaultExtension,
        needBuffer: 'within-data-uri',
      },
    })
  );

  if (c.lockLostSignal?.aborted) {
    if (conversionResult.retainedStorageKey) {
      await eraseOwnedFile(storageProvider, conversionResult.retainedStorageKey).catch(() => undefined);
    }
    if (conversionResult.filePath) {
      await fs.promises.rm(conversionResult.filePath, { force: true }).catch(() => undefined);
    }
    throw new RequestAbortedError();
  }

  const durationMs = Date.now() - startTime;
  const processingMs = Date.now() - conversionStartedAt;
  const outputSize = conversionResult.size;

  // Multi-page results (one image per page) come back as a ZIP whatever the requested target is.
  const outExtension = conversionResult.mimeType === ZIP_MIME_TYPE ? 'zip' : defaultExtension;
  // The name is the caller's: one path leaf, so that it cannot place the stored result outside its own key prefix.
  const outFileName = sanitizeNodeOutputFilename(`${baseName}.${outExtension}`, `output.${outExtension}`);

  // Store the result before the quota unit is committed: a storage outage fails the request and
  // rolls the reservation back, so the user is not charged for a result they cannot download.
  // In queue-only mode the worker may have already written and registered the final retained key.
  const { storageKey, savedLocally: savedRetainedLocally } = await persistSyncConversionOutput(
    conversionResult,
    user.id,
    outFileName,
    deadlineRequest.signal
  );

  let committed = false;
  let recordedFileId: string | undefined;
  let openedRawStream: Readable | undefined;
  try {
    if (c.lockLostSignal?.aborted) {
      throw new RequestAbortedError();
    }
    // Record in user's file conversion history
    const stored = { storageKey, downloadUrl: `/api/storage/file/${encodeURIComponent(storageKey)}` };

    const userFile = await redisKeyStore.recordUserFile({
      userId: user.id,
      fileName: outFileName,
      fromFormat: sourceDef.id,
      toFormat: targetDef.id,
      size: outputSize,
      ...stored,
    });
    recordedFileId = userFile.id;

    openedRawStream = await openLargeRawStreamIfNeeded(wantsRaw, outputSize, storageKey, conversionResult);
    const answer = formatAnswer(req, {
      conversionResult,
      outFileName,
      durationMs,
      fileId: userFile.id,
      expiresAt: userFile.expiresAt,
      downloadUrl: stored.downloadUrl,
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      rateLimitHeaders,
      rawStream: openedRawStream,
    });
    if (c.lockLostSignal?.aborted) {
      throw new RequestAbortedError();
    }
    // Phase 2: Commit reserved quota unit upon SUCCESSFUL conversion; `reply` answers whatever the idempotency store does.
    await unit.commit({ from: sourceDef.id, to: targetDef.id, base: baseCredits(sourceDef.id, targetDef.id), processingMs, apiKeyId: trace.apiKeyId, requestId: trace.requestId });
    committed = true;
    return reply(answer);
  } catch (err) {
    if (!committed) {
      if (openedRawStream && !openedRawStream.destroyed) {
        openedRawStream.destroy();
      }
      if (recordedFileId) {
        await redisKeyStore.deleteUserFile(user.id, recordedFileId).catch(() => undefined);
      }
      if (conversionResult.retainedStorageKey || savedRetainedLocally) {
        await eraseOwnedFile(storageProvider, storageKey).catch(() => undefined);
      }
    }
    throw err;
  }
}
