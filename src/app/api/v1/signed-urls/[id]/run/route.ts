import { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import {
  extractClientIp,
  reserveConversionUnit,
  withReservedUnit,
  type ConversionRefusal,
} from '@/lib/api-keys/guard';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import {
  DOWNLOAD_SECURITY_HEADERS,
  attachmentContentDisposition,
  inlineContentDisposition,
  isSafeInlineMimeType,
} from '@/lib/api/content-disposition';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { RATE_LIMITED_PROBLEM_TYPE, createProblemDetailsResponse } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { deadlineErrorResponse } from '@/lib/api/sync-deadline';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import { userStore } from '@/lib/auth/user-store';
import type { User } from '@/lib/auth/types';
import { assertGraphCaptureAllowed } from '@/lib/capture/capture-enabled';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { OutboundRequestBlockedError } from '@/lib/security/safe-fetch';
import { maskServerText } from '@/lib/security/server-paths';
import { UNATTRIBUTED_CLIENT_KEY } from '@/lib/security/client-ip';
import { SignedUrlStoreError, signedUrlStore } from '@/lib/signed-urls/store';
import {
  runSignedGraphSynchronously,
  runSignedUrlSingleflight,
  signedUrlCacheStorageKey,
  type SignedUrlExecutionResult,
} from '@/lib/signed-urls/execute';
import { validateSignedUrlJob, verifySignedUrlSignature } from '@/lib/signed-urls/verify';
import { storageProvider } from '@/lib/storage';
import { typedFailureOf } from '@/lib/types';

export const dynamic = 'force-dynamic';

const SIGNED_RUN_BURST = { capacity: 60, refillRate: 10 };
const MAX_IF_NONE_MATCH_BYTES = 4096;

class SignedRunRefusalError extends Error {
  constructor(readonly buildResponse: (instanceUri: string) => NextResponse) {
    super('Signed URL request refused.');
    this.name = 'SignedRunRefusalError';
  }
}

export function computeSignedCacheControl(params: {
  cacheable: boolean;
  maxCacheTtlSeconds: number;
  expSeconds?: number;
  nowMs?: number;
}): string {
  if (!params.cacheable || !Number.isFinite(params.maxCacheTtlSeconds) || params.maxCacheTtlSeconds <= 0) {
    return 'private, no-store';
  }
  let ttl = Math.floor(params.maxCacheTtlSeconds);
  if (params.expSeconds !== undefined) {
    const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const remaining = Math.max(0, Math.floor(params.expSeconds) - nowSeconds);
    ttl = Math.min(ttl, remaining);
  }
  if (ttl <= 0) {
    return 'private, no-store';
  }
  return `private, max-age=${ttl}`;
}

function stripWeakTagPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * Evaluates RFC 9110 Section 13.1.2 weak `If-None-Match` comparison against the current `ETag`.
 * Rejects oversized headers (> 4 KiB), malformed non-comma-separated lists (such as `"wrong"*`), and unclosed quotes in linear O(n) time.
 */
export function matchesIfNoneMatch(headerValue: string | null, currentEtag: string): boolean {
  if (!headerValue || !currentEtag || headerValue.length > MAX_IF_NONE_MATCH_BYTES) {
    return false;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const target = stripWeakTagPrefix(currentEtag.trim());
  if (!target.startsWith('"') || !target.endsWith('"')) return false;

  let index = 0;
  const len = trimmed.length;
  while (index < len) {
    while (index < len && (trimmed[index] === ' ' || trimmed[index] === '\t' || trimmed[index] === ',')) {
      index++;
    }
    if (index >= len) break;

    if (trimmed.startsWith('W/', index)) {
      index += 2;
    }
    if (trimmed[index] !== '"') {
      return false;
    }
    const start = index;
    index++;
    while (index < len && trimmed[index] !== '"') {
      if (trimmed[index] === '\\') {
        index += 2;
      } else {
        index++;
      }
    }
    if (index >= len || trimmed[index] !== '"') {
      return false;
    }
    index++;
    const tag = trimmed.slice(start, index);

    while (index < len && (trimmed[index] === ' ' || trimmed[index] === '\t')) {
      index++;
    }
    if (index < len) {
      if (trimmed[index] !== ',') return false;
      index++;
    }

    if (tag === target) return true;
  }
  return false;
}

function buildDownloadHeaders(params: {
  mimeType: string;
  filename: string;
  wantsInline: boolean;
  cacheStatus: 'HIT' | 'MISS';
  cacheControl: string;
  etag: string;
  contentLength: number;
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
    'Content-Length': String(params.contentLength),
    ETag: params.etag,
    'X-FileFairy-Cache': params.cacheStatus,
    'Cache-Control': params.cacheControl,
    'X-Accel-Buffering': 'no',
  };
}

function buildNotModifiedResponse(params: {
  etag: string;
  cacheStatus: 'HIT' | 'MISS';
  cacheControl: string;
}): NextResponse {
  return new NextResponse(null, {
    status: 304,
    headers: {
      ...DOWNLOAD_SECURITY_HEADERS,
      ETag: params.etag,
      'X-FileFairy-Cache': params.cacheStatus,
      'Cache-Control': params.cacheControl,
    },
  });
}

function mapRunErrorResponse(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof SignedRunRefusalError) {
    return err.buildResponse(instanceUri);
  }
  const queueProblem = queueErrorResponse(err, instanceUri);
  if (queueProblem) {
    return queueProblem;
  }
  const deadlineProblem = deadlineErrorResponse(err, instanceUri);
  if (deadlineProblem) {
    return deadlineProblem;
  }
  if (typedFailureOf(err) !== undefined) {
    return typedFailureProblem(err, instanceUri);
  }
  if (err instanceof OutboundRequestBlockedError) {
    return createProblemDetailsResponse(400, err.message, instanceUri, 'Outbound URL Blocked', undefined, undefined, undefined, {
      code: 'ssrf_blocked',
    });
  }
  if (typeof (err as { status?: unknown })?.status === 'number' && (err as { status: number }).status === 500) {
    return createProblemDetailsResponse(500, 'Internal conversion error', instanceUri, 'Internal Server Error');
  }
  const detail = maskServerText(err instanceof Error ? err.message : 'Signed URL conversion failed.');
  return createProblemDetailsResponse(422, detail, instanceUri, 'Conversion Failed');
}

async function openCachedWebStream(storageKey: string): Promise<ReadableStream<Uint8Array> | null> {
  const nodeStream =
    typeof storageProvider.openReadStream === 'function'
      ? await Promise.resolve(storageProvider.openReadStream(storageKey))
      : await Promise.resolve(storageProvider.getObjectStream?.(storageKey) ?? null);
  if (!nodeStream) return null;
  return Readable.toWeb(nodeStream as Readable) as unknown as ReadableStream<Uint8Array>;
}

async function buildExecutionResponse(params: {
  result: SignedUrlExecutionResult;
  cacheStatus: 'HIT' | 'MISS';
  cacheControl: string;
  wantsInline: boolean;
  ifNoneMatch: string | null;
  isHead: boolean;
}): Promise<NextResponse | null> {
  const { result, cacheStatus, cacheControl, wantsInline, ifNoneMatch, isHead } = params;
  if (matchesIfNoneMatch(ifNoneMatch, result.etag)) {
    return buildNotModifiedResponse({ etag: result.etag, cacheStatus, cacheControl });
  }

  const headers = buildDownloadHeaders({
    mimeType: result.mimeType,
    filename: result.filename,
    wantsInline,
    cacheStatus,
    cacheControl,
    etag: result.etag,
    contentLength: result.size,
  });

  if (isHead) {
    return new NextResponse(null, { status: 200, headers });
  }

  if (result.storageKey) {
    const webStream = await openCachedWebStream(result.storageKey);
    if (!webStream) return null;
    return new NextResponse(webStream, { status: 200, headers });
  }

  if (!result.buffer) {
    return null;
  }
  return new NextResponse(new Uint8Array(result.buffer), { status: 200, headers });
}

async function executeSignedMiss(params: {
  owner: User;
  baseId: string;
  rawCacheKey: string | undefined;
  jobCheck: Extract<Awaited<ReturnType<typeof validateSignedUrlJob>>, { ok: true }>;
  cacheStorageKey: string | undefined;
  maxCacheTtlSeconds: number;
  cacheControl: string;
  wantsInline: boolean;
  ifNoneMatch: string | null;
  isHead: boolean;
  instanceUri: string;
  signal: AbortSignal;
}): Promise<NextResponse> {
  const {
    owner,
    baseId,
    rawCacheKey,
    jobCheck,
    cacheStorageKey,
    maxCacheTtlSeconds,
    cacheControl,
    wantsInline,
    ifNoneMatch,
    isHead,
    instanceUri,
    signal,
  } = params;
  const cacheTtlMs = cacheStorageKey && maxCacheTtlSeconds > 0 ? Math.floor(maxCacheTtlSeconds) * 1000 : 0;

  const runLeader = async (leaderSignal: AbortSignal): Promise<SignedUrlExecutionResult> => {
    const slot = await acquireSyncSlot(owner.id, owner.tier);
    if (!slot.granted) {
      throw new SignedRunRefusalError((uri) => concurrencyLimitResponse(slot.limit, uri));
    }
    try {
      const unit = await reserveConversionUnit(owner, jobCheck.units);
      if (!unit.reserved) {
        const refusal: ConversionRefusal = unit.refusal;
        throw new SignedRunRefusalError((uri) => conversionRefusalResponse(refusal, uri));
      }
      return await withReservedUnit(unit.reservationId, async (reserved) => {
        const executed = await runSignedGraphSynchronously({
          ownerUserId: owner.id,
          normalizedNodes: jobCheck.normalizedNodes,
          topologicalOrder: jobCheck.topologicalOrder,
          reservationId: unit.reservationId,
          reserved,
          cacheStorageKey,
          cacheTtlMs,
          signal: leaderSignal,
        });
        await reserved.commit();
        return executed;
      });
    } finally {
      slot.release();
    }
  };

  try {
    const outcome =
      cacheStorageKey && rawCacheKey
        ? await runSignedUrlSingleflight({
            ownerUserId: owner.id,
            baseId,
            cacheKey: rawCacheKey,
            cacheStorageKey,
            signal,
            runLeader,
          })
        : { role: 'leader' as const, result: await runLeader(signal) };

    const cacheStatus: 'HIT' | 'MISS' = outcome.role === 'leader' ? 'MISS' : 'HIT';
    const response = await buildExecutionResponse({
      result: outcome.result,
      cacheStatus,
      cacheControl,
      wantsInline,
      ifNoneMatch,
      isHead,
    });
    if (!response) {
      return createProblemDetailsResponse(422, 'Signed URL output object could not be read.', instanceUri, 'Conversion Failed');
    }
    return response;
  } catch (err) {
    return mapRunErrorResponse(err, instanceUri);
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

async function readCachedSignedResult(params: {
  cacheStorageKey: string;
  cacheControl: string;
  wantsInline: boolean;
  ifNoneMatch: string | null;
  isHead: boolean;
}): Promise<NextResponse | null> {
  const { cacheStorageKey, cacheControl, wantsInline, ifNoneMatch, isHead } = params;
  const stat = await Promise.resolve(storageProvider.stat(cacheStorageKey));
  if (!stat) return null;

  return buildExecutionResponse({
    result: {
      storageKey: cacheStorageKey,
      etag: stat.etag,
      size: stat.size,
      mimeType: stat.mimeType || 'application/octet-stream',
      filename: stat.filename || 'output.bin',
    },
    cacheStatus: 'HIT',
    cacheControl,
    wantsInline,
    ifNoneMatch,
    isHead,
  });
}

function finalizeHeadResponse(response: NextResponse, isHead: boolean): NextResponse {
  if (!isHead || response.body === null) return response;
  return new NextResponse(null, { status: response.status, headers: response.headers });
}

async function handleSignedRunRequest(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
  isHead: boolean
): Promise<NextResponse> {
  const { id } = await context.params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/signed-urls/${id}/run`;
  const reply = (res: NextResponse) => finalizeHeadResponse(res, isHead);

  const burstRefusal = await checkSignedRunBurst(req, id, instanceUri);
  if (burstRefusal) return reply(burstRefusal);

  let baseWithSecret: Awaited<ReturnType<typeof signedUrlStore.getWithSecret>>;
  try {
    baseWithSecret = await signedUrlStore.getWithSecret(id);
  } catch (err) {
    if (err instanceof SignedUrlStoreError) {
      return reply(createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable'));
    }
    throw err;
  }
  if (!baseWithSecret) {
    return reply(createProblemDetailsResponse(404, `Signed URL base "${id}" not found.`, instanceUri, 'Not Found'));
  }

  const owner = await userStore.findById(baseWithSecret.base.userId);
  if (!owner) {
    return reply(createProblemDetailsResponse(404, `Signed URL base "${id}" not found.`, instanceUri, 'Not Found'));
  }
  if (typeof owner.suspendedAt === 'number') {
    return reply(
      createProblemDetailsResponse(
        403,
        'Signed URL owner account is suspended.',
        instanceUri,
        'Forbidden',
        undefined,
        undefined,
        undefined,
        { code: 'account_suspended' }
      )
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
    return reply(
      createProblemDetailsResponse(
        sigCheck.status,
        sigCheck.detail,
        instanceUri,
        sigCheck.status === 403 ? 'Forbidden' : 'Bad Request',
        undefined,
        undefined,
        undefined,
        { code: sigCheck.code }
      )
    );
  }

  const jobCheck = await validateSignedUrlJob({
    jobPayload: sigCheck.jobPayload,
    ownerTier: owner.tier,
    allowedOperations: baseWithSecret.base.allowedOperations,
  });
  if (!jobCheck.ok) {
    return reply(
      createProblemDetailsResponse(
        jobCheck.status,
        jobCheck.detail,
        instanceUri,
        undefined,
        undefined,
        undefined,
        undefined,
        { code: jobCheck.code }
      )
    );
  }

  try {
    assertGraphCaptureAllowed(jobCheck.graph);
  } catch (err) {
    return reply(mapRunErrorResponse(err, instanceUri));
  }

  const inlineParam = searchParams.get('inline');
  const wantsInline = inlineParam === '1' || inlineParam === 'true';
  const ifNoneMatch = req.headers.get('if-none-match');
  const maxCacheTtlSeconds = baseWithSecret.base.maxCacheTtlSeconds;
  const cacheControl = computeSignedCacheControl({
    cacheable: sigCheck.cacheKey !== undefined,
    maxCacheTtlSeconds,
    expSeconds: sigCheck.exp,
  });

  const cacheStorageKey =
    sigCheck.cacheKey && maxCacheTtlSeconds > 0
      ? signedUrlCacheStorageKey(owner.id, baseWithSecret.base.id, sigCheck.cacheKey)
      : undefined;

  if (cacheStorageKey) {
    const hit = await readCachedSignedResult({
      cacheStorageKey,
      cacheControl,
      wantsInline,
      ifNoneMatch,
      isHead,
    });
    if (hit) return hit;
  }

  return reply(
    await executeSignedMiss({
      owner,
      baseId: baseWithSecret.base.id,
      rawCacheKey: sigCheck.cacheKey,
      jobCheck,
      cacheStorageKey,
      maxCacheTtlSeconds,
      cacheControl,
      wantsInline,
      ifNoneMatch,
      isHead,
      instanceUri,
      signal: req.signal,
    })
  );
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  return handleSignedRunRequest(req, context, false);
}

export async function HEAD(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  return handleSignedRunRequest(req, context, true);
}
