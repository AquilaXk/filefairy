import { NextRequest, NextResponse } from 'next/server';
import { extractClientIp, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import {
  DOWNLOAD_SECURITY_HEADERS,
  attachmentContentDisposition,
  inlineContentDisposition,
  isSafeInlineMimeType,
} from '@/lib/api/content-disposition';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { RATE_LIMITED_PROBLEM_TYPE, createProblemDetailsResponse } from '@/lib/api/problem-details';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import { userStore } from '@/lib/auth/user-store';
import type { User } from '@/lib/auth/types';
import { assertGraphCaptureAllowed } from '@/lib/capture/capture-enabled';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { OutboundRequestBlockedError } from '@/lib/security/safe-fetch';
import { maskServerText } from '@/lib/security/server-paths';
import { UNATTRIBUTED_CLIENT_KEY } from '@/lib/security/client-ip';
import { SignedUrlStoreUnavailableError, signedUrlStore } from '@/lib/signed-urls/store';
import { runSignedGraphSynchronously, signedUrlCacheStorageKey } from '@/lib/signed-urls/execute';
import { validateSignedUrlJob, verifySignedUrlSignature } from '@/lib/signed-urls/verify';
import { storageProvider } from '@/lib/storage';
import { typedFailureOf } from '@/lib/types';

export const dynamic = 'force-dynamic';

const SIGNED_RUN_BURST = { capacity: 60, refillRate: 10 };

function buildDownloadHeaders(params: {
  mimeType: string;
  filename: string;
  wantsInline: boolean;
  cacheStatus: 'HIT' | 'MISS';
}): Record<string, string> {
  const safeName = sanitizeNodeOutputFilename(params.filename, 'output.bin');
  const disposition =
    params.wantsInline && isSafeInlineMimeType(params.mimeType)
      ? inlineContentDisposition(safeName)
      : attachmentContentDisposition(safeName);
  return {
    ...DOWNLOAD_SECURITY_HEADERS,
    'Content-Type': params.mimeType || 'application/octet-stream',
    'Content-Disposition': disposition,
    'X-FileFairy-Cache': params.cacheStatus,
    'Cache-Control': 'private, max-age=300',
  };
}

function mapRunErrorResponse(err: unknown, instanceUri: string): NextResponse {
  if (typedFailureOf(err) !== undefined) {
    return typedFailureProblem(err, instanceUri);
  }
  if (err instanceof OutboundRequestBlockedError) {
    return createProblemDetailsResponse(400, err.message, instanceUri, 'Outbound URL Blocked', undefined, undefined, undefined, {
      code: 'ssrf_blocked',
    });
  }
  const detail = maskServerText(err instanceof Error ? err.message : 'Signed URL conversion failed.');
  return createProblemDetailsResponse(422, detail, instanceUri, 'Conversion Failed');
}

async function executeSignedMiss(params: {
  owner: User;
  jobCheck: Extract<Awaited<ReturnType<typeof validateSignedUrlJob>>, { ok: true }>;
  cacheStorageKey: string | undefined;
  maxCacheTtlSeconds: number;
  wantsInline: boolean;
  instanceUri: string;
  signal: AbortSignal;
}): Promise<NextResponse> {
  const { owner, jobCheck, cacheStorageKey, maxCacheTtlSeconds, wantsInline, instanceUri, signal } = params;
  const slot = await acquireSyncSlot(owner.id, owner.tier);
  if (!slot.granted) {
    return concurrencyLimitResponse(slot.limit, instanceUri);
  }
  try {
    const unit = await reserveConversionUnit(owner, jobCheck.units);
    if (!unit.reserved) {
      return conversionRefusalResponse(unit.refusal, instanceUri);
    }

    const output = await withReservedUnit(unit.reservationId, async (reserved) => {
      const executed = await runSignedGraphSynchronously({
        ownerUserId: owner.id,
        normalizedNodes: jobCheck.normalizedNodes,
        topologicalOrder: jobCheck.topologicalOrder,
        reservationId: unit.reservationId,
        signal,
      });
      if (cacheStorageKey) {
        await storageProvider.saveObject(
          cacheStorageKey,
          executed.buffer,
          executed.mimeType,
          executed.filename,
          maxCacheTtlSeconds * 1000
        );
      }
      await reserved.commit();
      return executed;
    });

    return new NextResponse(new Uint8Array(output.buffer), {
      status: 200,
      headers: buildDownloadHeaders({
        mimeType: output.mimeType,
        filename: output.filename,
        wantsInline,
        cacheStatus: 'MISS',
      }),
    });
  } catch (err) {
    return mapRunErrorResponse(err, instanceUri);
  } finally {
    slot.release();
  }
}

async function checkSignedRunBurst(req: NextRequest, id: string, instanceUri: string): Promise<NextResponse | null> {
  let clientIp = UNATTRIBUTED_CLIENT_KEY;
  try {
    clientIp = extractClientIp(req);
  } catch {
    clientIp = UNATTRIBUTED_CLIENT_KEY;
  }

  try {
    const burst = await redisKeyStore.checkTokenBucketRateLimit(`signed-run:${clientIp}:${id}`, SIGNED_RUN_BURST);
    if (!burst.allowed) {
      const retryAfter = String(Math.max(1, Math.ceil((burst.retryAfterMs ?? 1000) / 1000)));
      return createProblemDetailsResponse(
        429,
        'Rate limit exceeded for signed URL requests. Retry shortly.',
        instanceUri,
        'Too Many Requests',
        RATE_LIMITED_PROBLEM_TYPE,
        { 'Retry-After': retryAfter }
      );
    }
    return null;
  } catch {
    return createProblemDetailsResponse(503, 'Rate limit backend temporarily unavailable.', instanceUri, 'Service Unavailable');
  }
}

async function readCachedSignedResult(cacheStorageKey: string, wantsInline: boolean): Promise<NextResponse | null> {
  const cached = await storageProvider.getObject(cacheStorageKey);
  if (!cached) return null;
  if (cached.expiresAt && cached.expiresAt <= Date.now()) {
    await cached.release?.().catch(() => undefined);
    await Promise.resolve(storageProvider.deleteObject(cacheStorageKey)).catch(() => undefined);
    return null;
  }
  if (!cached.buffer) {
    await cached.release?.().catch(() => undefined);
    return null;
  }
  const cachedBytes = new Uint8Array(cached.buffer);
  const cachedMime = cached.mimeType || 'application/octet-stream';
  const cachedName = cached.filename || 'output.bin';
  await cached.release?.().catch(() => undefined);
  return new NextResponse(cachedBytes, {
    status: 200,
    headers: buildDownloadHeaders({
      mimeType: cachedMime,
      filename: cachedName,
      wantsInline,
      cacheStatus: 'HIT',
    }),
  });
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/signed-urls/${id}/run`;

  const burstRefusal = await checkSignedRunBurst(req, id, instanceUri);
  if (burstRefusal) return burstRefusal;

  let baseWithSecret: Awaited<ReturnType<typeof signedUrlStore.getWithSecret>>;
  try {
    baseWithSecret = await signedUrlStore.getWithSecret(id);
  } catch (err) {
    if (err instanceof SignedUrlStoreUnavailableError) {
      return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
    }
    throw err;
  }
  if (!baseWithSecret) {
    return createProblemDetailsResponse(404, `Signed URL base "${id}" not found.`, instanceUri, 'Not Found');
  }

  const owner = await userStore.findById(baseWithSecret.base.userId);
  if (!owner) {
    return createProblemDetailsResponse(404, `Signed URL base "${id}" not found.`, instanceUri, 'Not Found');
  }
  if (typeof owner.suspendedAt === 'number') {
    return createProblemDetailsResponse(
      403,
      'Signed URL owner account is suspended.',
      instanceUri,
      'Forbidden',
      undefined,
      undefined,
      undefined,
      { code: 'account_suspended' }
    );
  }

  const searchParams = req.nextUrl ? req.nextUrl.searchParams : new URL(req.url).searchParams;
  const sigCheck = verifySignedUrlSignature({
    baseId: baseWithSecret.base.id,
    signingSecret: baseWithSecret.signingSecret,
    rawJobParam: searchParams.get('job'),
    signature: searchParams.get('s'),
    cacheKey: searchParams.get('cache_key'),
    exp: searchParams.get('exp'),
  });
  if (!sigCheck.ok) {
    return createProblemDetailsResponse(
      sigCheck.status,
      sigCheck.detail,
      instanceUri,
      sigCheck.status === 403 ? 'Forbidden' : 'Bad Request',
      undefined,
      undefined,
      undefined,
      { code: sigCheck.code }
    );
  }

  const jobCheck = await validateSignedUrlJob({
    jobPayload: sigCheck.jobPayload,
    ownerTier: owner.tier,
    allowedOperations: baseWithSecret.base.allowedOperations,
  });
  if (!jobCheck.ok) {
    return createProblemDetailsResponse(
      jobCheck.status,
      jobCheck.detail,
      instanceUri,
      undefined,
      undefined,
      undefined,
      undefined,
      { code: jobCheck.code }
    );
  }

  try {
    assertGraphCaptureAllowed(jobCheck.graph);
  } catch (err) {
    return mapRunErrorResponse(err, instanceUri);
  }

  const inlineParam = searchParams.get('inline');
  const wantsInline = inlineParam === '1' || inlineParam === 'true';

  const cacheStorageKey = sigCheck.cacheKey
    ? signedUrlCacheStorageKey(owner.id, baseWithSecret.base.id, sigCheck.cacheKey)
    : undefined;
  if (cacheStorageKey) {
    const hit = await readCachedSignedResult(cacheStorageKey, wantsInline);
    if (hit) return hit;
  }

  return executeSignedMiss({
    owner,
    jobCheck,
    cacheStorageKey,
    maxCacheTtlSeconds: baseWithSecret.base.maxCacheTtlSeconds,
    wantsInline,
    instanceUri,
    signal: req.signal,
  });
}
