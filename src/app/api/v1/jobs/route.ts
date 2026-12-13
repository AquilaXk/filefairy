import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { validateApiAccess, authErrorHeaders, creditsUsedUp, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { concurrencyLimitResponse, mayEnqueue } from '@/lib/queue/concurrency-limit';
import { resolveEffectiveWebhook } from '@/lib/security/ssrf';
import { JobStatus } from '@/lib/types';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withinSingleRequest } from '@/lib/api/file-size-limit';
import { decodeJobListCursor, listVisibleWorkPage } from '@/lib/queue/user-jobs';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { acquireIdempotency, type IdempotencyContext, releaseKey, replyUnderKey } from '@/lib/api/with-idempotency';
import { releaseMultipartForm } from '@/lib/api/multipart-body';
import {
  creditsToReserve,
  parseJobRequestBody,
  parseOptionalJobTag,
  resolveUploadAndPreset,
  validateAndAdaptJobGraph,
  verifyJobSourceAndInputs,
} from '@/lib/api/v1/jobs-validation';
import { queueReservedJob, type ReservedSubmission } from '@/lib/api/v1/jobs-service';
import { formatVisibleWorkList, mapPostJobError } from '@/lib/api/v1/jobs-response';

export const dynamic = 'force-dynamic';

function withMultipartRelease(handler: (req: NextRequest) => Promise<Response>) {
  return async (req: NextRequest): Promise<Response> => {
    try {
      return await handler(req);
    } finally {
      await releaseMultipartForm(req);
    }
  };
}

export const POST = withinSingleRequest(admittingNewFiles(withMultipartRelease(async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/jobs';

  // 1. Guard check: Authenticate API key or user session with 'convert:write' scope
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write' });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(auth.status ?? 401, auth.error ?? 'Unauthorized', instanceUri, undefined, auth.problemType, authErrorHeaders(auth)),
      auth.rateLimit
    );
  }

  // 1b. Idempotency Check
  const rawIdempotencyKey = req.headers.get('idempotency-key');
  let idempotencyCtx: IdempotencyContext | undefined;
  if (rawIdempotencyKey !== null) {
    const precheck = await acquireIdempotency(req, auth.user.id, rawIdempotencyKey, instanceUri);
    if (precheck.response) return withRateLimitHeaders(precheck.response, auth.rateLimit);
    idempotencyCtx = precheck.context;
  }

  // Only a success is kept under the key, and the answer stands whatever the idempotency store does: a store failure after
  // a conversion was charged must not turn its success into an error the client would retry, and pay for again.
  const reply = async (res: NextResponse | Response) =>
    withRateLimitHeaders(await replyUnderKey(idempotencyCtx, res, instanceUri), auth.rateLimit);

  const quota = await redisKeyStore.getQuotaUsage(auth.user.id);
  if (quota.remaining <= 0) return reply(conversionRefusalResponse(creditsUsedUp(auth.user, quota, 1), instanceUri));

  const fail = async (
    status: number,
    message: string,
    title: string = 'Bad Request',
    invalidParams?: Array<{ name: string; reason: string }>,
    headers?: Record<string, string>,
    extensions?: Record<string, unknown>
  ) => reply(createProblemDetailsResponse(status, message, instanceUri, title, undefined, headers, invalidParams, extensions));

  try {
    // At most five conversions in flight (queued plus running) for an anonymous or free caller. A refusal is not
    // stored as the answer of the idempotency key: the same request may succeed once a job has finished.
    const room = await mayEnqueue(auth.user.id, auth.user.tier);
    if (!room.allowed) {
      await releaseKey(idempotencyCtx, instanceUri);
      return withRateLimitHeaders(concurrencyLimitResponse(room.limit, instanceUri), auth.rateLimit);
    }

    const bodyResult = await parseJobRequestBody(req, instanceUri);
    if ('response' in bodyResult) return reply(bodyResult.response);
    const payload = bodyResult.parsed;

    const resolvedWebhook = resolveEffectiveWebhook(
      payload.webhookUrl,
      payload.webhookSecret,
      auth.apiKey?.webhookUrl,
      auth.apiKey?.webhookSecret,
      auth.apiKey?.id
    );
    if (resolvedWebhook.error) return await fail(400, resolvedWebhook.error);

    const prepared = await resolveUploadAndPreset(
      {
        presetId: payload.presetId,
        userId: auth.user.id,
        targetFormat: payload.targetFormat,
        sourceFormatParam: payload.sourceFormatParam,
        options: payload.options,
        tasks: payload.tasks,
        namedTasks: payload.namedTasks,
        graph: payload.graph,
        storageKey: payload.storageKey,
        uploadId: payload.uploadId,
        originalFilename: payload.originalFilename,
        fileSize: payload.fileSize,
        hasInlinePayload: Boolean(payload.uploadedBuffer || payload.inputBufferBase64),
        exportSpec: payload.exportSpec,
      },
      instanceUri
    );
    if ('response' in prepared) return reply(prepared.response);
    Object.assign(payload, prepared);

    const graphResult = await validateAndAdaptJobGraph(payload, auth.user, instanceUri);
    if ('response' in graphResult) return reply(graphResult.response);

    const verifiedResult = await verifyJobSourceAndInputs(payload, graphResult.resolved, auth.user, instanceUri);
    if ('response' in verifiedResult) return reply(verifiedResult.response);

    const { sourceDef, targetDef, originalFilename, fileSize, statKey } = verifiedResult.verified;
    const { graph, storageKey, reservedUnits } = graphResult.resolved;

    const unit = await reserveConversionUnit(auth.user, creditsToReserve(graph, reservedUnits, sourceDef.id, targetDef.id));
    if (!unit.reserved) return reply(conversionRefusalResponse(unit.refusal, instanceUri));

    const submission: ReservedSubmission = {
      user: auth.user,
      sourceDef,
      targetDef,
      originalFilename,
      fileSize,
      options: payload.options,
      graph,
      tasks: payload.tasks,
      namedTasks: payload.namedTasks !== undefined,
      input: {
        storageKey,
        uploadedBuffer: payload.uploadedBuffer,
        fileMeta: payload.fileMeta,
        inputBufferBase64: payload.inputBufferBase64,
      },
      statStorageKey: statKey,
      webhookUrl: resolvedWebhook.webhookUrl,
      webhookSecret: resolvedWebhook.webhookSecret,
      webhookKeyId: resolvedWebhook.webhookKeyId,
      tag: payload.tag,
    };
    return reply(await withReservedUnit(unit.reservationId, (reserved) => queueReservedJob(submission, reserved)));
  } catch (error: unknown) {
    await releaseKey(idempotencyCtx, instanceUri);
    return mapPostJobError(error, instanceUri, auth.rateLimit, fail);
  }
})));

export async function GET(req: NextRequest) {
  return withQueueErrors(req.nextUrl?.pathname || '/api/v1/jobs', () => listJobs(req));
}

async function listJobs(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/jobs';
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read' });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(auth.status ?? 401, auth.error ?? 'Unauthorized', instanceUri, undefined, auth.problemType, authErrorHeaders(auth)),
      auth.rateLimit
    );
  }

  const { searchParams } = new URL(req.url);
  const statusParam = searchParams.get('status');
  const rawTag = searchParams.get('tag');
  const parsedTag = parseOptionalJobTag(rawTag);
  if (!parsedTag.ok) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, parsedTag.error, instanceUri, 'Bad Request'),
      auth.rateLimit
    );
  }
  const rawCursor = searchParams.get('cursor');
  const cursor = rawCursor ? decodeJobListCursor(rawCursor) : undefined;
  if (rawCursor && !cursor) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'Invalid pagination "cursor" parameter.', instanceUri, 'Bad Request'),
      auth.rateLimit
    );
  }
  const parsedLimit = parseInt(searchParams.get('limit') || '50', 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 50;

  const validStates: JobStatus[] = ['waiting', 'active', 'completed', 'failed', 'delayed', 'cancelled'];
  const requestedStates = statusParam
    ? (statusParam.split(',').map((s) => s.trim()) as JobStatus[]).filter((s) => validStates.includes(s))
    : validStates;

  // Query indexed jobs and graphs strictly belonging to the authenticated user (Tenant Boundary Isolation)
  const page = await listVisibleWorkPage(
    auth.user.id,
    requestedStates.length > 0 ? requestedStates : validStates,
    limit,
    { tag: parsedTag.tag, cursor: cursor ?? undefined }
  );
  return formatVisibleWorkList(page, auth.rateLimit);
}
