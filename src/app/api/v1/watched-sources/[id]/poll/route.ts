import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { PresetStoreUnavailableError } from '@/lib/presets';
import { dispatchWatchedSourcePoll } from '@/lib/queue/wait-for-job';
import { formatSafeLogError } from '@/lib/security/redact';
import { WatchedSourceStoreUnavailableError } from '@/lib/watched-sources';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/watched-sources/[id]/poll');

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/watched-sources/${id}/poll`;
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
    const outcome = await dispatchWatchedSourcePoll(id, auth.user.id, auth.user.tier, { signal: req.signal });
    if (outcome.kind === 'unavailable') {
      return withRateLimitHeaders(
        createProblemDetailsResponse(503, outcome.detail, instanceUri, 'Service Unavailable'),
        auth.rateLimit,
        extraHeaders
      );
    }
    if (outcome.kind === 'failed') {
      log.error('[v1/watched-sources/[id]/poll] Queued watched-source poll failed.');
      return withRateLimitHeaders(
        createProblemDetailsResponse(500, 'Failed to poll watched source.', instanceUri, 'Internal Server Error'),
        auth.rateLimit,
        extraHeaders
      );
    }
    const result = outcome.result;
    if (!result) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(404, `Watched source "${id}" not found.`, instanceUri, 'Not Found'),
        auth.rateLimit,
        extraHeaders
      );
    }
    return withRateLimitHeaders(NextResponse.json({ success: true, ...result }), auth.rateLimit, extraHeaders);
  } catch (err: unknown) {
    if (err instanceof WatchedSourceStoreUnavailableError || err instanceof PresetStoreUnavailableError) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable'),
        auth.rateLimit,
        extraHeaders
      );
    }
    const queueProblem = queueErrorResponse(err, instanceUri);
    if (queueProblem) return withRateLimitHeaders(queueProblem, auth.rateLimit, extraHeaders);
    log.error('[v1/watched-sources/[id]/poll]', { error: formatSafeLogError(err) });
    return withRateLimitHeaders(
      createProblemDetailsResponse(500, 'Failed to poll watched source.', instanceUri, 'Internal Server Error'),
      auth.rateLimit,
      extraHeaders
    );
  }
}
