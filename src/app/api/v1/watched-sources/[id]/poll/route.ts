import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { PresetStoreUnavailableError } from '@/lib/presets';
import { pollWatchedSource, WatchedSourceStoreUnavailableError } from '@/lib/watched-sources';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/watched-sources/${id}/poll`;
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write' });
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

  try {
    const result = await pollWatchedSource(id, auth.user.id);
    if (!result) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(404, `Watched source "${id}" not found.`, instanceUri, 'Not Found'),
        auth.rateLimit
      );
    }
    return withRateLimitHeaders(NextResponse.json({ success: true, ...result }), auth.rateLimit);
  } catch (err: unknown) {
    if (err instanceof WatchedSourceStoreUnavailableError || err instanceof PresetStoreUnavailableError) {
      return withRateLimitHeaders(createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable'), auth.rateLimit);
    }
    console.error('[v1/watched-sources/[id]/poll]', err);
    return withRateLimitHeaders(
      createProblemDetailsResponse(500, 'Failed to poll watched source.', instanceUri, 'Internal Server Error'),
      auth.rateLimit
    );
  }
}
