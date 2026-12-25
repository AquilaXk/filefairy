import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { PresetStoreUnavailableError } from '@/lib/presets';
import { formatSafeLogError } from '@/lib/security/redact';
import {
  serializeWatchedSource,
  validateWatchedSourceUpdateInput,
  watchedSourceStore,
  WatchedSourceStoreUnavailableError,
} from '@/lib/watched-sources';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/watched-sources/[id]');

export const dynamic = 'force-dynamic';

function handleWatchStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof WatchedSourceStoreUnavailableError || err instanceof PresetStoreUnavailableError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
  }
  log.error('[v1/watched-sources/[id]]', { error: formatSafeLogError(err) });
  return createProblemDetailsResponse(500, 'Failed to process watched source request.', instanceUri, 'Internal Server Error');
}

function notFoundWatch(id: string, instanceUri: string): NextResponse {
  return createProblemDetailsResponse(404, `Watched source "${id}" not found.`, instanceUri, 'Not Found');
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/watched-sources/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'watched_sources:read',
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
    const watchedSource = await watchedSourceStore.get(id, auth.user.id);
    if (!watchedSource) return withRateLimitHeaders(notFoundWatch(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(
      NextResponse.json({ success: true, watchedSource: serializeWatchedSource(watchedSource) }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err: unknown) {
    return withRateLimitHeaders(handleWatchStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/watched-sources/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'watched_sources:write',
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
    const existing = await watchedSourceStore.get(id, auth.user.id);
    if (!existing) return withRateLimitHeaders(notFoundWatch(id, instanceUri), auth.rateLimit, extraHeaders);

    const bounded = await readBoundedJsonText(req, SMALL_REQUEST_BODY_MAX_BYTES, instanceUri);
    if ('refusal' in bounded) {
      return withRateLimitHeaders(bounded.refusal, auth.rateLimit, extraHeaders);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(bounded.text);
    } catch {
      return withRateLimitHeaders(createProblemDetailsResponse(400, 'Invalid JSON request body.', instanceUri), auth.rateLimit, extraHeaders);
    }

    const validation = await validateWatchedSourceUpdateInput(existing, parsedBody, {
      userId: auth.user.id,
      userTier: auth.user.tier,
      instanceUri,
    });
    if (!validation.ok) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(
          validation.status,
          validation.detail,
          instanceUri,
          validation.title,
          undefined,
          undefined,
          undefined,
          validation.code ? { code: validation.code } : undefined
        ),
        auth.rateLimit,
        extraHeaders
      );
    }

    const resetFailures =
      typeof parsedBody === 'object' &&
      parsedBody !== null &&
      !Array.isArray(parsedBody) &&
      (parsedBody as { enabled?: unknown }).enabled === true;

    const updated = await watchedSourceStore.update(id, auth.user.id, validation.data, { resetFailures });
    if (!updated) return withRateLimitHeaders(notFoundWatch(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(
      NextResponse.json({ success: true, watchedSource: serializeWatchedSource(updated) }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err: unknown) {
    return withRateLimitHeaders(handleWatchStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/watched-sources/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'watched_sources:write',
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
    const deleted = await watchedSourceStore.delete(id, auth.user.id);
    if (!deleted) return withRateLimitHeaders(notFoundWatch(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(new NextResponse(null, { status: 204 }), auth.rateLimit, extraHeaders);
  } catch (err: unknown) {
    return withRateLimitHeaders(handleWatchStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}
