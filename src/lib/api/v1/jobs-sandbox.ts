import { NextRequest, NextResponse } from 'next/server';
import {
  authErrorHeaders,
  creditsUsedUp,
  reserveConversionUnit,
  validateApiAccess,
  type ApiAuthResult,
  type ConversionUnit,
} from '@/lib/api-keys/guard';
import {
  assertSandboxBufferAllowed,
  assertSandboxStoredObjectAllowed,
  MAX_SANDBOX_FILE_BYTES,
  SandboxFileRejectedError,
  withSandboxHeader,
} from '@/lib/api-keys/sandbox-hashes';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import type { QuotaUsage } from '@/lib/api-keys/types';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { checkSubmittedEngineChoices } from '@/lib/api/engine-choice-check';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import { acquireIdempotency, releaseKey, replyUnderKey, type IdempotencyContext } from '@/lib/api/with-idempotency';
import type { User } from '@/lib/auth/types';
import { assertGraphCaptureAllowed } from '@/lib/capture/capture-enabled';
import { normalizeGraphNodes, type JobGraph } from '@/lib/jobs';
import { decodeInlineImportBuffer } from '@/lib/jobs/inline-import';
import { acquireEnqueueLease, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { storageProvider as s3Storage } from '@/lib/storage';
import { typedFailureOf, type ConversionOptions, type PipelineTask } from '@/lib/types';

export interface PostJobAdmission {
  auth: ApiAuthResult & { user: User };
  idempotencyCtx: IdempotencyContext | undefined;
  reply: (res: NextResponse | Response) => Promise<NextResponse | Response>;
  releaseEnqueueLease: () => void;
}

/** Authenticates, checks idempotency/quota, and admits an in-flight job slot for `POST /api/v1/jobs`. */
export async function admitPostJobRequest(
  req: NextRequest,
  instanceUri: string
): Promise<PostJobAdmission | { refusal: NextResponse | Response }> {
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return {
      refusal: withRateLimitHeaders(
        withSandboxHeader(
          createProblemDetailsResponse(auth.status ?? 401, auth.error ?? 'Unauthorized', instanceUri, undefined, auth.problemType, authErrorHeaders(auth)),
          auth.sandbox
        ),
        auth.rateLimit
      ),
    };
  }

  const rawIdempotencyKey = req.headers.get('idempotency-key');
  let idempotencyCtx: IdempotencyContext | undefined;
  if (rawIdempotencyKey !== null) {
    const precheck = await acquireIdempotency(req, auth.user.id, rawIdempotencyKey, instanceUri);
    if (precheck.response) {
      return { refusal: withRateLimitHeaders(withSandboxHeader(precheck.response, auth.sandbox), auth.rateLimit) };
    }
    idempotencyCtx = precheck.context;
  }

  const reply = async (res: NextResponse | Response) =>
    withRateLimitHeaders(withSandboxHeader(await replyUnderKey(idempotencyCtx, res, instanceUri), auth.sandbox), auth.rateLimit);

  let releaseEnqueueLease: (() => void) | undefined;
  try {
    const quota = auth.rateLimit ?? (await redisKeyStore.getQuotaUsage(auth.user.id));
    if (!auth.sandbox && quota.remaining <= 0) {
      return { refusal: await reply(conversionRefusalResponse(creditsUsedUp(auth.user, quota, 1), instanceUri)) };
    }

    const lease = await acquireEnqueueLease(auth.user.id, auth.user.tier);
    if (!lease.granted) {
      await releaseKey(idempotencyCtx, instanceUri);
      return {
        refusal: withRateLimitHeaders(withSandboxHeader(concurrencyLimitResponse(lease.limit, instanceUri), auth.sandbox), auth.rateLimit),
      };
    }
    releaseEnqueueLease = lease.release;
  } catch (err: unknown) {
    releaseEnqueueLease?.();
    const queueRes = queueErrorResponse(err, instanceUri);
    if (queueRes) {
      await releaseKey(idempotencyCtx, instanceUri);
      return {
        refusal: withRateLimitHeaders(withSandboxHeader(queueRes, auth.sandbox), auth.rateLimit),
      };
    }
    throw err;
  }

  return { auth: auth as ApiAuthResult & { user: User }, idempotencyCtx, reply, releaseEnqueueLease };
}

export const MAX_JOB_TAG_LENGTH = 128;

export function parseOptionalJobTag(raw: unknown): { ok: true; tag: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, tag: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Parameter "tag" must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, tag: undefined };
  if (trimmed.length > MAX_JOB_TAG_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return {
      ok: false,
      error: `Parameter "tag" must be at most ${MAX_JOB_TAG_LENGTH} characters and contain no control characters.`,
    };
  }
  return { ok: true, tag: trimmed };
}

export function extractValidatedJobTag(raw: unknown, instanceUri: string): { tag: string | undefined } | { response: NextResponse } {
  const parsed = parseOptionalJobTag(raw);
  if (!parsed.ok) {
    return { response: createProblemDetailsResponse(400, parsed.error, instanceUri) };
  }
  return { tag: parsed.tag };
}

export interface SandboxJobVerificationInput {
  userId: string;
  fileSize: number;
  uploadedBuffer: Buffer | null;
  inputBufferBase64: string | undefined;
  graph: JobGraph | undefined;
  storedKeys: string[];
  instanceUri: string;
  rateLimit: QuotaUsage | undefined;
}

/** Verifies inline and stored job inputs when a sandbox API key submits a job, returning an RFC 9457 refusal on violation. */
export async function verifySandboxJobOrRefusal(
  input: SandboxJobVerificationInput
): Promise<NextResponse | undefined> {
  try {
    if (input.fileSize > MAX_SANDBOX_FILE_BYTES) {
      throw new SandboxFileRejectedError(
        `Sandbox files may not exceed ${MAX_SANDBOX_FILE_BYTES} bytes (5 MiB).`,
        413,
        'sandbox_file_too_large'
      );
    }
    if (input.uploadedBuffer) {
      await assertSandboxBufferAllowed(input.userId, input.uploadedBuffer);
    }
    if (input.inputBufferBase64) {
      const approxBytes = Math.floor((input.inputBufferBase64.length * 3) / 4);
      if (approxBytes > MAX_SANDBOX_FILE_BYTES + 4) {
        throw new SandboxFileRejectedError(
          `Sandbox files may not exceed ${MAX_SANDBOX_FILE_BYTES} bytes (5 MiB).`,
          413,
          'sandbox_file_too_large'
        );
      }
      await assertSandboxBufferAllowed(input.userId, Buffer.from(input.inputBufferBase64, 'base64'));
    }
    if (input.graph) {
      for (const [nodeId, node] of Object.entries(normalizeGraphNodes(input.graph))) {
        if (node.op === 'capture.website') {
          throw new SandboxFileRejectedError(
            'Sandbox API keys cannot execute "capture.website"; only registered file hashes are permitted.',
            403,
            'sandbox_file_not_allowed'
          );
        }
        if (node.op === 'import.base64' || node.op === 'import.raw') {
          const inlineBuf = decodeInlineImportBuffer(nodeId, node.op, node.file);
          await assertSandboxBufferAllowed(input.userId, inlineBuf);
        }
      }
    }
    for (const key of input.storedKeys) {
      await assertSandboxStoredObjectAllowed(s3Storage, key, input.userId);
    }
    return undefined;
  } catch (err) {
    if (err instanceof SandboxFileRejectedError) {
      const title = err.status === 413 ? 'Payload Too Large' : 'Forbidden';
      const resp = createProblemDetailsResponse(
        err.status,
        err.message,
        input.instanceUri,
        title,
        undefined,
        { 'X-FileFairy-Sandbox': 'true' },
        undefined,
        { code: err.code }
      );
      return withRateLimitHeaders(resp, input.rateLimit);
    }
    throw err;
  }
}

export async function validateAndReserveJobUnit(params: {
  user: User;
  sandbox: boolean;
  rateLimit: QuotaUsage | undefined;
  instanceUri: string;
  fileSize: number;
  uploadedBuffer: Buffer | null;
  inputBufferBase64: string | undefined;
  graph: JobGraph | undefined;
  submittedGraph: JobGraph | undefined;
  storedKeys: string[];
  sourceFormat: string;
  targetFormat: string;
  options: ConversionOptions;
  tasks: PipelineTask[] | undefined;
  credits: number;
}): Promise<{ reservationId?: string } | { refusal: NextResponse }> {
  if (params.sandbox) {
    const sandboxRefusal = await verifySandboxJobOrRefusal({
      userId: params.user.id,
      fileSize: params.fileSize,
      uploadedBuffer: params.uploadedBuffer,
      inputBufferBase64: params.inputBufferBase64,
      graph: params.graph,
      storedKeys: params.storedKeys,
      instanceUri: params.instanceUri,
      rateLimit: params.rateLimit,
    });
    if (sandboxRefusal) return { refusal: sandboxRefusal };
  }

  try {
    assertGraphCaptureAllowed(params.submittedGraph);
    await checkSubmittedEngineChoices({
      sourceFormat: params.sourceFormat,
      targetFormat: params.targetFormat,
      options: params.options,
      tasks: params.tasks,
      graph: params.submittedGraph,
    });
  } catch (err) {
    if (typedFailureOf(err) === undefined) throw err;
    return { refusal: typedFailureProblem(err, params.instanceUri) };
  }

  const unit: ConversionUnit = await reserveConversionUnit(params.user, params.credits, {
    sandbox: params.sandbox,
    rateLimit: params.rateLimit,
  });
  if (!unit.reserved) {
    return { refusal: conversionRefusalResponse(unit.refusal, params.instanceUri) };
  }
  return { reservationId: unit.reservationId };
}
