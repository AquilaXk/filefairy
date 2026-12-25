import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { respondOnce } from '@/lib/api/with-idempotency';
import {
  PresetLimitError,
  PresetStoreUnavailableError,
  presetStore,
  validatePresetCreateInput,
} from '@/lib/presets';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/presets');

export const dynamic = 'force-dynamic';

const PRESET_LIMIT_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}preset-limit`;

function handlePresetStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof PresetLimitError) {
    return createProblemDetailsResponse(
      err.status,
      err.message,
      instanceUri,
      'Preset Limit Reached',
      PRESET_LIMIT_PROBLEM_TYPE,
      undefined,
      undefined,
      { code: err.code }
    );
  }
  if (err instanceof PresetStoreUnavailableError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
  }
  log.error('[v1/presets]', { error: formatSafeLogError(err) });
  return createProblemDetailsResponse(500, 'Failed to process preset request.', instanceUri, 'Internal Server Error');
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/presets';
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'presets:write',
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

  const validation = validatePresetCreateInput(parsedBody, {
    userTier: auth.user.tier,
    instanceUri,
  });
  if (!validation.ok) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        validation.status,
        validation.detail,
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        validation.invalidParams,
        validation.code ? { code: validation.code } : undefined
      ),
      auth.rateLimit,
      extraHeaders
    );
  }

  const userId = auth.user.id;
  const response = await respondOnce(
    req,
    userId,
    instanceUri,
    async () => {
      try {
        const preset = await presetStore.create(userId, validation.data);
        return NextResponse.json({ success: true, preset }, { status: 201 });
      } catch (err: unknown) {
        return handlePresetStoreError(err, instanceUri);
      }
    },
    { parsedBody, afterFailedRecord: 'keep-lock' }
  );
  return withRateLimitHeaders(response, auth.rateLimit, extraHeaders);
}

export async function GET(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/presets';
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'presets:read',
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
    const presets = await presetStore.list(auth.user.id);
    return withRateLimitHeaders(NextResponse.json({ success: true, total: presets.length, presets }), auth.rateLimit, extraHeaders);
  } catch (err: unknown) {
    return withRateLimitHeaders(handlePresetStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}
