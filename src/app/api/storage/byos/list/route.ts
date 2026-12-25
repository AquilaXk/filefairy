import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { readBoundedJson } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { runUnderDeadline } from '@/lib/api/sync-deadline';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { credentialsVault } from '@/lib/storage';
import {
  byosErrorResponse,
  isSafeRemotePathSegment,
  MAX_BYOS_CREDENTIAL_ID_CHARS,
  MAX_BYOS_LIST_FILES,
  MAX_BYOS_PREFIX_CHARS,
} from '@/lib/storage/byos-browser-import';
import { listWatchedSourceFiles } from '@/lib/watched-sources/list-source-files';

export const dynamic = 'force-dynamic';

const MAX_LIST_BODY_BYTES = 4 * 1024;
const LIST_DEADLINE_MS = 15_000;

/** Lists up to 100 files under a user-owned saved BYOS storage credential for the web file picker. */
export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/storage/byos/list';
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'credentials:read',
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
  const parsed = await readBoundedJson(req, MAX_LIST_BODY_BYTES, instanceUri);
  if ('refusal' in parsed) return withRateLimitHeaders(parsed.refusal, auth.rateLimit, extraHeaders);
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'Expected a JSON object body.', instanceUri, 'Bad Request'),
      auth.rateLimit,
      extraHeaders
    );
  }

  const body = parsed.value as Record<string, unknown>;
  const credentialId = typeof body.credentialId === 'string' ? body.credentialId.trim() : '';
  if (!credentialId || credentialId.length > MAX_BYOS_CREDENTIAL_ID_CHARS) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'A valid "credentialId" is required.', instanceUri, 'Bad Request'),
      auth.rateLimit,
      extraHeaders
    );
  }
  const prefix = typeof body.prefix === 'string' ? body.prefix.trim() : '';
  if (prefix && !isSafeRemotePathSegment(prefix, MAX_BYOS_PREFIX_CHARS)) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'Invalid "prefix" path.', instanceUri, 'Bad Request'),
      auth.rateLimit,
      extraHeaders
    );
  }
  const rawMax = body.maxFiles;
  const maxFiles =
    typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1
      ? Math.min(rawMax, MAX_BYOS_LIST_FILES)
      : MAX_BYOS_LIST_FILES;

  let releaseSlot: (() => void) | undefined;
  try {
    const slot = await acquireSyncSlot(auth.user.id, auth.user.tier);
    if (!slot.granted) return withRateLimitHeaders(concurrencyLimitResponse(slot.limit, instanceUri), auth.rateLimit, extraHeaders);
    releaseSlot = slot.release;

    const owned = await credentialsVault.get(credentialId, auth.user.id);
    if (!owned) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(404, 'Saved storage credential was not found.', instanceUri, 'Not Found'),
        auth.rateLimit,
        extraHeaders
      );
    }
    if (owned.type === 'http') {
      return withRateLimitHeaders(
        createProblemDetailsResponse(400, 'HTTP credentials do not support listing files.', instanceUri, 'Bad Request'),
        auth.rateLimit,
        extraHeaders
      );
    }

    const listed = await runUnderDeadline(req, LIST_DEADLINE_MS, () =>
      listWatchedSourceFiles({ credentialId, prefix }, auth.user!.id, maxFiles, owned)
    );
    return withRateLimitHeaders(
      NextResponse.json({
        success: true,
        provider: listed.provider,
        entries: listed.entries,
      }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (error: unknown) {
    return withRateLimitHeaders(byosErrorResponse(error, instanceUri), auth.rateLimit, extraHeaders);
  } finally {
    releaseSlot?.();
  }
}
