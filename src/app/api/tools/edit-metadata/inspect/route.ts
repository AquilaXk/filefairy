import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { fileSizeLimitProblem, withinSingleRequest } from '@/lib/api/file-size-limit';
import { isMultipartBody, readMultipartForm, releaseMultipartForm } from '@/lib/api/multipart-body';
import { codedRefusal, createEngineUnavailableResponse, createProblemDetailsResponse } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { deadlineErrorResponse, runUnderDeadline } from '@/lib/api/sync-deadline';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { dispatchSyncMetadataInspection } from '@/lib/queue/wait-for-job';
import { extractPrefillMetadataFields } from '@/lib/tools/web-tool-ops';
import { assertToolInput, WebToolRefusal } from '@/lib/tools/web-tools';
import { maskFailure } from '@/lib/security/server-paths';
import { EngineMissingError } from '@/lib/types';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/tools/edit-metadata/inspect');

export const dynamic = 'force-dynamic';

const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const INSPECT_DEADLINE_MS = 15_000;

/** Reads editable metadata fields from a single uploaded file so `/edit-metadata` can prefill its form without charging credits. */
export const POST = withinSingleRequest(async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/tools/edit-metadata/inspect';
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read', allowAnonymous: true });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth)
      ),
      auth.rateLimit
    );
  }
  const caller = auth.user;
  if (!isMultipartBody(req)) {
    return withRateLimitHeaders(
      codedRefusal(HTTP_UNSUPPORTED_MEDIA_TYPE, 'multipart_required', 'The request body must be multipart/form-data.'),
      auth.rateLimit
    );
  }

  const slot = await acquireSyncSlot(caller.id, caller.tier);
  if (!slot.granted) {
    return withRateLimitHeaders(concurrencyLimitResponse(slot.limit, instanceUri), auth.rateLimit);
  }
  const releaseSlot = slot.release;
  let running: Promise<unknown> = Promise.resolve();

  try {
    const body = await readMultipartForm(req);
    if (body.malformed) {
      return withRateLimitHeaders(
        codedRefusal(400, 'multipart_required', 'The request body must be multipart/form-data.'),
        auth.rateLimit
      );
    }
    const rawFile = body.form.get('file') ?? body.form.get('files');
    if (!(rawFile instanceof Blob)) {
      return withRateLimitHeaders(
        codedRefusal(400, 'file_required', 'Missing required "file" in multipart request.'),
        auth.rateLimit
      );
    }
    const oversize = fileSizeLimitProblem(caller, rawFile.size, instanceUri);
    if (oversize) return withRateLimitHeaders(oversize, auth.rateLimit);

    const filename = (rawFile as File).name || 'file';
    const buffer = Buffer.from(await rawFile.arrayBuffer());
    assertToolInput('edit-metadata', [{ name: filename, buffer }]);

    const inspectStartedAt = Date.now();
    const report = await runUnderDeadline(req, INSPECT_DEADLINE_MS, (limits) => {
      limits.signal.throwIfAborted();
      const work = dispatchSyncMetadataInspection({
        buffer,
        filename,
        userId: caller.id,
        tier: caller.tier,
        signal: limits.signal,
        deadlineAt: limits.deadlineAt,
      });
      running = work.catch(() => undefined);
      return work;
    });
    const fields = extractPrefillMetadataFields(report);
    const processingMs = Math.max(0, Math.round(Date.now() - inspectStartedAt));
    return withRateLimitHeaders(
      NextResponse.json({ success: true, fields }, { headers: { 'X-Processing-Time-Ms': String(processingMs) } }),
      auth.rateLimit
    );
  } catch (error: unknown) {
    if (error instanceof WebToolRefusal) {
      return withRateLimitHeaders(codedRefusal(error.status, error.code, error.message), auth.rateLimit);
    }
    const deadlineProblem = deadlineErrorResponse(error, instanceUri);
    if (deadlineProblem) return withRateLimitHeaders(deadlineProblem, auth.rateLimit);
    const storageProblem = storageErrorResponse(error, instanceUri);
    if (storageProblem) return withRateLimitHeaders(storageProblem, auth.rateLimit);
    const queueProblem = queueErrorResponse(error, instanceUri);
    if (queueProblem) return withRateLimitHeaders(queueProblem, auth.rateLimit);
    if (error instanceof EngineMissingError) {
      return withRateLimitHeaders(createEngineUnavailableResponse(error, instanceUri), auth.rateLimit);
    }
    log.error('[tools/edit-metadata/inspect]', { error: maskFailure(error) });
    return withRateLimitHeaders(
      createProblemDetailsResponse(500, 'Failed to read metadata from the file.', instanceUri, 'Internal Server Error'),
      auth.rateLimit
    );
  } finally {
    void running.then(releaseSlot);
    await releaseMultipartForm(req);
  }
});
