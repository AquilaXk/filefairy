import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { conversionDeadlineMs, currentJobDeadlineSettings, syncDeadlineMs } from '@/lib/queue/job-deadline';
import { acquireIdempotency, releaseKey, replyUnderKey } from '@/lib/api/with-idempotency';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { deadlineErrorResponse, runUnderDeadline } from '@/lib/api/sync-deadline';
import { payloadLimitStatus } from '@/lib/api/payload-limit';
import { fileSizeLimitProblem, withinSingleRequest } from '@/lib/api/file-size-limit';
import { validateApiAccess, authErrorHeaders, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { DOWNLOAD_SECURITY_HEADERS, attachmentContentDisposition } from '@/lib/api/content-disposition';
import { loggingOutcomes, type ConversionTrace } from '@/lib/api/conversion-outcome-log';
import { formText, isMultipartBody, readMultipartForm, releaseMultipartForm } from '@/lib/api/multipart-body';
import { refusalCodeOf } from '@/lib/refusal-codes';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import { codedRefusal, createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import type { User } from '@/lib/auth/types';
import { storageProvider as s3Storage } from '@/lib/storage';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { eraseOwnedFile } from '@/lib/storage/retention-service';
import { dispatchSyncWebTool, webToolResourceFormat, type SyncWebToolResult } from '@/lib/queue/wait-for-job';
import { storeExtractedEntries } from '@/lib/tools/queued-tool-runner';
import { isWatermarkTool } from '@/lib/tools/tool-names';
import {
  assertToolInput,
  assertToolUploadMetadata,
  parseToolOptions,
  readWatermarkImageAttachment,
  WebToolRefusal,
  type ApiTool,
  type WebToolFile,
} from '@/lib/tools/web-tools';

const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const MULTIPART_REQUIRED = 'The request body must be multipart/form-data.';

function assertNever(value: never): never {
  throw new Error(`Unhandled tool output kind: ${JSON.stringify(value)}`);
}

async function answerOf(output: SyncWebToolResult, caller: User): Promise<{ response: NextResponse; retainedKeys: string[] }> {
  switch (output.kind) {
    case 'stored-entries':
      return {
        response: NextResponse.json({ success: true, entries: output.entries }),
        retainedKeys: output.entries.map((entry) => entry.key),
      };
    case 'entries': {
      const entries = await storeExtractedEntries(s3Storage, output.entries, caller.id);
      return {
        response: NextResponse.json({ success: true, entries }),
        retainedKeys: entries.map((entry) => entry.key),
      };
    }
    case 'json':
      return {
        response: NextResponse.json(output.payload),
        retainedKeys: [],
      };
    case 'file':
      return {
        response: new NextResponse(new Uint8Array(output.buffer), {
          status: 200,
          headers: {
            'Content-Type': output.mimeType,
            ...DOWNLOAD_SECURITY_HEADERS,
            'Content-Disposition': attachmentContentDisposition(output.filename),
            'Content-Length': output.buffer.length.toString(),
          },
        }),
        retainedKeys: [],
      };
    default:
      return assertNever(output);
  }
}

function isInsufficientStorageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== error && isInsufficientStorageError(cause);
}

/** The answer for an error a tool run threw: its own refusal, else what the convert routes answer for the same error. */
function toolErrorResponse(error: unknown, instanceUri: string): NextResponse {
  if (error instanceof WebToolRefusal) return codedRefusal(error.status, error.code, error.message);
  const queueProblem = queueErrorResponse(error, instanceUri);
  if (queueProblem) return queueProblem;
  const deadlineProblem = deadlineErrorResponse(error, instanceUri);
  if (deadlineProblem) return deadlineProblem;
  const storageProblem = storageErrorResponse(error, instanceUri);
  if (storageProblem) return storageProblem;
  if (isInsufficientStorageError(error)) {
    return createProblemDetailsResponse(507, 'Insufficient storage space to persist output files.', instanceUri, 'Insufficient Storage');
  }
  const limitStatus = payloadLimitStatus(error);
  if (limitStatus !== null) {
    return createProblemDetailsResponse(limitStatus, error instanceof Error ? error.message : String(error), instanceUri, undefined, undefined, undefined, undefined, { code: refusalCodeOf(error) });
  }
  return typedFailureProblem(error, instanceUri);
}

/** Runs the tool of a request whose unit is reserved; the unit is charged once, and only when the run succeeded. */
async function runTool(req: NextRequest, caller: User, tool: ApiTool, unit: ReservedUnit, instanceUri: string, trace: ConversionTrace): Promise<NextResponse> {
  let releaseSlot: (() => void) | undefined;
  // The run that is still going when the answer is sent (a deadline, a disconnect): the slot stays held until it settles.
  let running: Promise<unknown> = Promise.resolve();
  try {
    if (!isMultipartBody(req)) return codedRefusal(HTTP_UNSUPPORTED_MEDIA_TYPE, 'multipart_required', MULTIPART_REQUIRED);
    const slot = await acquireSyncSlot(caller.id, caller.tier);
    if (!slot.granted) return concurrencyLimitResponse(slot.limit, instanceUri);
    releaseSlot = slot.release;

    const body = await readMultipartForm(req);
    if (body.malformed) {
      trace.cause = body.malformed;
      return codedRefusal(400, 'multipart_required', MULTIPART_REQUIRED);
    }
    const uploads = body.form.getAll('files').filter((entry): entry is File => entry instanceof Blob);
    trace.bytes = uploads.reduce((total, file) => total + file.size, 0);
    for (const upload of uploads) {
      const oversize = fileSizeLimitProblem(caller, upload.size, instanceUri);
      if (oversize) return oversize;
    }
    assertToolUploadMetadata(tool, uploads);
    const attachments = isWatermarkTool(tool) ? await readWatermarkImageAttachment(body.form) : undefined;
    const options = parseToolOptions(tool, formText(body.form, 'options'), attachments);
    trace.keepPrivate(uploads.map((upload) => upload.name), {});
    const files: WebToolFile[] = await Promise.all(
      uploads.map(async (upload) => ({ name: upload.name, buffer: Buffer.from(await upload.arrayBuffer()) }))
    );
    assertToolInput(tool, files);

    const source = webToolResourceFormat(tool, files[0]?.name);
    const toolStartedAt = Date.now();
    const deadlineMs = syncDeadlineMs(conversionDeadlineMs({ tier: caller.tier, sourceFormat: source, targetFormat: source, inputBytes: trace.bytes }));
    const output = await runUnderDeadline(req, deadlineMs, (limits) => {
      limits.signal.throwIfAborted();
      const work = dispatchSyncWebTool({
        tool,
        files,
        options,
        userId: caller.id,
        tier: caller.tier,
        signal: limits.signal,
        deadlineAt: limits.deadlineAt,
      });
      running = work.catch(() => undefined);
      return work;
    });
    // The answer is built before the unit is committed, so an answer that cannot be built is not charged.
    const { response, retainedKeys } = await answerOf(output, caller);
    const processingMs = Math.max(0, Math.round(Date.now() - toolStartedAt));
    response.headers.set('X-Processing-Time-Ms', String(processingMs));
    try {
      await unit.commit({ from: tool, base: 1, processingMs, apiKeyId: trace.apiKeyId, requestId: trace.requestId });
    } catch (commitError: unknown) {
      if (retainedKeys.length > 0) {
        await Promise.allSettled(retainedKeys.map((key) => eraseOwnedFile(s3Storage, key)));
      }
      throw commitError;
    }
    return response;
  } catch (error: unknown) {
    trace.cause = error;
    return toolErrorResponse(error, instanceUri);
  } finally {
    // A caller cannot stack work behind its slots: they come back when the work has ended, not when the answer has gone.
    void running.then(releaseSlot);
    await releaseMultipartForm(req);
  }
}

/** The POST handler of the route of `tool` (`/api/tools/<tool>`), for the route file of that tool. */
export function toolPost(tool: ApiTool) {
  return withinSingleRequest(admittingNewFiles(async function POST(req: NextRequest) {
    const instanceUri = req.nextUrl?.pathname || `/api/tools/${tool}`;
    return loggingOutcomes('tools', async (request, trace) => {
      // The caller is authenticated before the body is read: an anonymous one meets the rate limit, as on /api/convert.
      const auth = await validateApiAccess(request, { requiredUnits: 0, requiredScope: 'convert:write', allowAnonymous: true });
      if (!auth.authorized || !auth.user) {
        return withRateLimitHeaders(
          createProblemDetailsResponse(auth.status ?? 401, auth.error ?? 'Unauthorized', instanceUri, undefined, auth.problemType, authErrorHeaders(auth)),
          auth.rateLimit
        );
      }
      const caller = auth.user;
      trace.apiKeyId = auth.apiKey?.id;

      const rawIdempotencyKey = request.headers.get('idempotency-key');
      let idempotencyContext: Awaited<ReturnType<typeof acquireIdempotency>>['context'];
      try {
        if (rawIdempotencyKey !== null) {
          const idempotency = await acquireIdempotency(request, caller.id, rawIdempotencyKey, instanceUri, {
            lockTtlMs: Math.max(150_000, currentJobDeadlineSettings().syncMaxMs + 30_000),
          });
          if (!idempotency.context) {
            return withRateLimitHeaders(idempotency.response as NextResponse, auth.rateLimit);
          }
          idempotencyContext = idempotency.context;
        }
        // One run is one conversion, whatever the number of files it takes.
        const unit = await reserveConversionUnit(caller, 1, { rateLimit: auth.rateLimit });
        if (!unit.reserved) {
          await releaseKey(idempotencyContext, instanceUri);
          const quota = unit.refusal.reason === 'used-up' ? unit.refusal.usage : auth.rateLimit;
          return withRateLimitHeaders(conversionRefusalResponse(unit.refusal, instanceUri), quota);
        }
        const response = await withReservedUnit(unit.reservationId, (reserved) =>
          runTool(request, caller, tool, reserved, instanceUri, trace)
        );
        const reply = (await replyUnderKey(idempotencyContext, response, instanceUri)) as NextResponse;
        return withRateLimitHeaders(reply, auth.rateLimit);
      } catch (err: unknown) {
        await releaseKey(idempotencyContext, instanceUri);
        throw err;
      } finally {
        await releaseMultipartForm(request);
      }
    })(req);
  }));
}
