import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { validateApiAccess, authErrorHeaders, withReservedUnit } from '@/lib/api-keys/guard';
import { withSandboxHeader } from '@/lib/api-keys/sandbox-hashes';
import { admitPostJobRequest, parseOptionalJobTag, validateAndReserveJobUnit } from '@/lib/api/v1/jobs-sandbox';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { resolveEffectiveWebhook } from '@/lib/security/ssrf';
import { JobStatus } from '@/lib/types';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withinSingleRequest } from '@/lib/api/file-size-limit';
import { decodeJobListCursor, listVisibleWorkPage } from '@/lib/queue/user-jobs';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { releaseKey } from '@/lib/api/with-idempotency';
import { releaseMultipartForm } from '@/lib/api/multipart-body';
import {
  collectStoredInputChecks,
  creditsToReserve,
  parseJobRequestBody,
  resolveUploadAndPreset,
  validateAndAdaptJobGraph,
  verifyJobSourceAndInputs,
} from '@/lib/api/v1/jobs-validation';
import { queueReservedJob, type ReservedSubmission } from '@/lib/api/v1/jobs-service';
import { formatVisibleWorkList, mapPostJobError } from '@/lib/api/v1/jobs-response';
import { collectCustomFontStorageKeys } from '@/lib/conversions/custom-fonts';

export const dynamic = 'force-dynamic';

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function resolveRequestId(req: NextRequest): string {
  const incoming = req.headers.get('x-request-id')?.trim();
  return incoming && SAFE_REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
}

function withRequestIdHeader<T extends Response>(response: T, requestId: string): T {
  if (!response.headers.has('X-Request-Id')) {
    response.headers.set('X-Request-Id', requestId);
  }
  return response;
}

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
  const requestId = resolveRequestId(req);

  const admission = await admitPostJobRequest(req, instanceUri);
  if ('refusal' in admission) return withRequestIdHeader(admission.refusal, requestId);
  const { auth, idempotencyCtx, reply: baseReply, releaseEnqueueLease } = admission;
  const reply = async (response: Response) => withRequestIdHeader(await baseReply(response), requestId);

  const fail = async (
    status: number,
    message: string,
    title: string = 'Bad Request',
    invalidParams?: Array<{ name: string; reason: string }>,
    headers?: Record<string, string>,
    extensions?: Record<string, unknown>
  ) => reply(createProblemDetailsResponse(status, message, instanceUri, title, undefined, headers, invalidParams, extensions));

  try {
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
        sourceUrl: payload.sourceUrl,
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
    const { graph, submittedGraph, storageKey, reservedUnits } = graphResult.resolved;

    const admitted = await validateAndReserveJobUnit({
      user: auth.user,
      sandbox: Boolean(auth.sandbox),
      rateLimit: auth.rateLimit,
      instanceUri,
      fileSize,
      uploadedBuffer: payload.uploadedBuffer,
      inputBufferBase64: payload.inputBufferBase64,
      graph,
      submittedGraph,
      storedKeys: Array.from(
        new Set([
          ...collectStoredInputChecks({ storageKey, graph, sourceDef, originalFilename }).map((c) => c.key),
          ...collectCustomFontStorageKeys(payload.options, graph, payload.tasks),
        ])
      ),
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      options: payload.options,
      tasks: payload.tasks,
      credits: creditsToReserve(graph, reservedUnits, sourceDef.id, targetDef.id),
    });
    if ('refusal' in admitted) return reply(admitted.refusal);

    const submission: ReservedSubmission = {
      user: auth.user,
      sandbox: Boolean(auth.sandbox),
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
      requestId,
      apiKeyId: auth.apiKey?.id,
    };

    return reply(await withReservedUnit(admitted.reservationId, (reserved) => queueReservedJob(submission, reserved)));
  } catch (error: unknown) {
    await releaseKey(idempotencyCtx, instanceUri);
    return withRequestIdHeader(
      withSandboxHeader(await mapPostJobError(error, instanceUri, auth.rateLimit, fail), auth.sandbox),
      requestId
    );
  } finally {
    releaseEnqueueLease();
  }
})));

export async function GET(req: NextRequest) {
  return withQueueErrors(req.nextUrl?.pathname || '/api/v1/jobs', () => listJobs(req));
}

async function listJobs(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/jobs';
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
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
  const rawLimit = searchParams.get('limit');
  let limit = 50;
  if (rawLimit !== null) {
    const parsedLimit = /^\d+$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(
          400,
          'Invalid "limit" parameter: must be an integer between 1 and 100.',
          instanceUri,
          'Bad Request',
          undefined,
          undefined,
          [{ name: 'limit', reason: 'Must be an integer between 1 and 100.' }],
          { code: 'invalid_limit' }
        ),
        auth.rateLimit
      );
    }
    limit = parsedLimit;
  }

  const validStates: JobStatus[] = ['waiting', 'active', 'completed', 'failed', 'delayed', 'cancelled'];
  const validStateSet = new Set<string>(validStates);
  let requestedStates: JobStatus[] = validStates;
  if (statusParam !== null) {
    const tokens = statusParam.split(',').map((s) => s.trim());
    const invalidTokens: string[] = [];
    const mapped = new Set<JobStatus>();
    for (const token of tokens) {
      if (!token) {
        invalidTokens.push('(empty)');
      } else if (token === 'running') {
        mapped.add('active');
      } else if (validStateSet.has(token)) {
        mapped.add(token as JobStatus);
      } else {
        invalidTokens.push(token);
      }
    }
    if (invalidTokens.length > 0 || mapped.size === 0) {
      const allowed = [...validStates, 'running'].join(', ');
      return withRateLimitHeaders(
        createProblemDetailsResponse(
          400,
          `Invalid "status" parameter (${invalidTokens.join(', ')}). Allowed values: ${allowed}.`,
          instanceUri,
          'Bad Request',
          undefined,
          undefined,
          [{ name: 'status', reason: `Allowed values: ${allowed}.` }],
          { code: 'invalid_status' }
        ),
        auth.rateLimit
      );
    }
    requestedStates = [...mapped];
  }

  // Query indexed jobs and graphs strictly belonging to the authenticated user (Tenant Boundary Isolation)
  const page = await listVisibleWorkPage(
    auth.user.id,
    requestedStates,
    limit,
    { tag: parsedTag.tag, cursor: cursor ?? undefined }
  );
  return formatVisibleWorkList(page, auth.rateLimit);
}
