import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { signedUrlBaseCachePrefix } from '@/lib/signed-urls/execute';
import { SignedUrlStoreError, signedUrlStore } from '@/lib/signed-urls/store';
import { storageProvider } from '@/lib/storage';
import { purgeStoragePrefixWithLedger } from '@/lib/storage/retention-service';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/signed-urls/[id]');

export const dynamic = 'force-dynamic';

function notFoundResponse(id: string, instanceUri: string): NextResponse {
  return createProblemDetailsResponse(404, `Signed URL base "${id}" not found.`, instanceUri, 'Not Found');
}

function handleStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof SignedUrlStoreError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
  }
  log.error('[v1/signed-urls/[id]]', { error: formatSafeLogError(err) });
  return createProblemDetailsResponse(500, 'Failed to process signed URL request.', instanceUri, 'Internal Server Error');
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/signed-urls/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'signed_urls:read',
    legacyScopeFallback: 'convert:read',
  });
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

  const extraHeaders = authResponseHeaders(auth);
  try {
    const base = await signedUrlStore.get(id, auth.user.id);
    if (!base) return withRateLimitHeaders(notFoundResponse(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(NextResponse.json({ success: true, signedUrl: base }), auth.rateLimit, extraHeaders);
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/signed-urls/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'signed_urls:write',
    legacyScopeFallback: 'convert:write',
  });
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

  const extraHeaders = authResponseHeaders(auth);
  try {
    const deleted = await signedUrlStore.delete(id, auth.user.id);
    if (!deleted) return withRateLimitHeaders(notFoundResponse(id, instanceUri), auth.rateLimit, extraHeaders);
    await purgeStoragePrefixWithLedger(storageProvider, signedUrlBaseCachePrefix(auth.user.id, id));
    return withRateLimitHeaders(NextResponse.json({ success: true, deleted: true }), auth.rateLimit, extraHeaders);
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}
