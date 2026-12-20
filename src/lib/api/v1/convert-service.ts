import { NextRequest, NextResponse } from 'next/server';
import { baseCredits } from '@/lib/billing/credits';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import type { ConversionTrace } from '@/lib/api/conversion-outcome-log';
import type { User } from '@/lib/auth/types';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { getQueueForResourceClass } from '@/lib/queue/conversion-queue';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { handOffConversionJob, trustedInputBytes } from '@/lib/queue/enqueue';
import { resolveResourceClass, tierToPriority } from '@/lib/queue/resource-class';
import { bindJobLimits, stripEngineControls } from '@/lib/conversions/job-time';
import { conversionDeadlineMs, syncDeadlineMs } from '@/lib/queue/job-deadline';
import { runUnderDeadline } from '@/lib/api/sync-deadline';
import { assertLiveQueueWorker, dispatchSyncRouteConversion } from '@/lib/queue/wait-for-job';
import { isQueueOnlyWebMode } from '@/lib/queue/worker-presence';
import { assertNotSpoofedFile } from '@/lib/security/file-guard';
import { wantsRawResponse } from '@/lib/api/idempotency';
import { storageProvider } from '@/lib/storage';
import { eraseOwnedFile, saveRetainedResult } from '@/lib/storage/retention-service';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { describeStorageError } from '@/lib/api/storage-error-response';
import { pipeStreamToStorageMultipart } from '@/lib/streaming/large-payload-streamer';
import { recordCompletedUpload } from '@/lib/api/completed-upload';
import { spoofRefusalProblem } from '@/lib/api/typed-failure-response';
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
}

/** Hands a large or `respond-async` conversion to the queue: its job owns the unit once queued, and commits it or gives it back. */
export async function queueReservedConversion(c: ReservedConversion, unit: ReservedUnit): Promise<NextResponse | Response> {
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
  let targetQueue: ReturnType<typeof getQueueForResourceClass>;
  try {
    inputBytes = await trustedInputBytes({ storageKey: uploadedStorageKey }, storageProvider);
    const routedBytes = inputBytes ?? file.size;
    resClass = resolveResourceClass(sourceDef.id, targetDef.id, routedBytes, cleanOptions);
    targetQueue = getQueueForResourceClass(resClass);

    if (isQueueOnlyWebMode()) {
      await assertLiveQueueWorker({
        signal: c.req.signal,
        queueName: targetQueue.name,
        detail: `No live conversion worker is available to process queue "${targetQueue.name}".`,
      });
    }
  } catch (err: unknown) {
    await eraseOwnedFile(storageProvider, uploadedStorageKey).catch(() => undefined);
    throw err;
  }

  const job = await handOffConversionJob(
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
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      priority: tierToPriority(user.tier),
    },
    { tier: user.tier, inputBytes }
  );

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
  const conversionStartedAt = Date.now();
  const conversionResult = await runUnderDeadline(req, deadlineMs, (limits) =>
    dispatchSyncRouteConversion({
      inputBuffer,
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      options: bindJobLimits(options, limits),
      originalFilename: safeFilename,
      userId: user.id,
      tier: user.tier,
      retainOutput: {
        baseName,
        defaultExtension,
        needBuffer: wantsRawResponse(req) ? 'always' : 'within-data-uri',
      },
    })
  );

  const durationMs = Date.now() - startTime;
  const processingMs = Date.now() - conversionStartedAt;
  const outputBuffer = conversionResult.buffer;
  const outputSize = conversionResult.size;

  // Multi-page results (one image per page) come back as a ZIP whatever the requested target is.
  const outExtension = conversionResult.mimeType === ZIP_MIME_TYPE ? 'zip' : defaultExtension;
  // The name is the caller's: one path leaf, so that it cannot place the stored result outside its own key prefix.
  const outFileName = sanitizeNodeOutputFilename(`${baseName}.${outExtension}`, `output.${outExtension}`);

  // Store the result before the quota unit is committed: a storage outage fails the request and
  // rolls the reservation back, so the user is not charged for a result they cannot download.
  // In queue-only mode the worker may have already written and registered the final retained key.
  let storageKey: string;
  if (conversionResult.retainedStorageKey) {
    storageKey = conversionResult.retainedStorageKey;
  } else {
    storageKey = `conversions/${user.id}/${Date.now()}_${outFileName}`;
    await saveRetainedResult(storageProvider, storageKey, outputBuffer, conversionResult.mimeType, outFileName);
  }

  let committed = false;
  try {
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
    });
    // Phase 2: Commit reserved quota unit upon SUCCESSFUL conversion; `reply` answers whatever the idempotency store does.
    await unit.commit({ from: sourceDef.id, to: targetDef.id, base: baseCredits(sourceDef.id, targetDef.id), processingMs, apiKeyId: trace.apiKeyId, requestId: trace.requestId });
    committed = true;
    return reply(answer);
  } catch (err) {
    if (!committed && conversionResult.retainedStorageKey) {
      await eraseOwnedFile(storageProvider, conversionResult.retainedStorageKey).catch(() => undefined);
    }
    throw err;
  }
}
