import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { formatSafeLogError } from '@/lib/security/redact';
import {
  PresetStoreUnavailableError,
  presetStore,
  validatePresetUpdateInput,
} from '@/lib/presets';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/presets/[id]');

export const dynamic = 'force-dynamic';

function handlePresetStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof PresetStoreUnavailableError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
  }
  log.error('[v1/presets/[id]]', { error: formatSafeLogError(err) });
  return createProblemDetailsResponse(500, 'Failed to process preset request.', instanceUri, 'Internal Server Error');
}

function notFoundPreset(id: string, instanceUri: string): NextResponse {
  return createProblemDetailsResponse(404, `Preset "${id}" not found.`, instanceUri, 'Not Found');
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/presets/${id}`;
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
    const preset = await presetStore.get(id, auth.user.id);
    if (!preset) return withRateLimitHeaders(notFoundPreset(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(NextResponse.json({ success: true, preset }), auth.rateLimit, extraHeaders);
  } catch (err: unknown) {
    return withRateLimitHeaders(handlePresetStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/presets/${id}`;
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
  try {
    const existing = await presetStore.get(id, auth.user.id);
    if (!existing) return withRateLimitHeaders(notFoundPreset(id, instanceUri), auth.rateLimit, extraHeaders);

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

    const validation = validatePresetUpdateInput(existing, parsedBody, {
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

    const updated = await presetStore.update(id, auth.user.id, validation.data);
    if (!updated) return withRateLimitHeaders(notFoundPreset(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(NextResponse.json({ success: true, preset: updated }), auth.rateLimit, extraHeaders);
  } catch (err: unknown) {
    return withRateLimitHeaders(handlePresetStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/presets/${id}`;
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
  try {
    const deleted = await presetStore.delete(id, auth.user.id);
    if (!deleted) return withRateLimitHeaders(notFoundPreset(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(new NextResponse(null, { status: 204 }), auth.rateLimit, extraHeaders);
  } catch (err: unknown) {
    return withRateLimitHeaders(handlePresetStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}
