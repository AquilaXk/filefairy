import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { SecretEncryptionKeyMissingError } from '@/lib/api-keys/secret-encryption';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { respondOnce } from '@/lib/api/with-idempotency';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import { readExplicitConfigVar } from '@/lib/config';
import { getAppOrigin } from '@/lib/auth/oauth';
import {
  MAX_SIGNED_URL_BASES_PER_ACCOUNT,
  SignedUrlBaseLimitError,
  SignedUrlStoreError,
  signedUrlStore,
} from '@/lib/signed-urls/store';
import { validateCreateSignedUrlBaseInput } from '@/lib/signed-urls/verify';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/signed-urls');

export const dynamic = 'force-dynamic';

const SIGNED_URL_LIMIT_TYPE = `${PROBLEM_TYPE_BASE}signed-url-limit`;

function resolveSignedUrlOrigin(req: NextRequest): string {
  const configured =
    readExplicitConfigVar('APP_ORIGIN') ??
    readExplicitConfigVar('NEXT_PUBLIC_APP_URL') ??
    readExplicitConfigVar('APP_URL');
  if (configured) {
    return configured.replace(/\/$/, '');
  }
  if (req.nextUrl?.origin && req.nextUrl.origin !== 'null') {
    return req.nextUrl.origin;
  }
  return getAppOrigin();
}

function handleSignedUrlStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof SignedUrlBaseLimitError) {
    return createProblemDetailsResponse(
      err.status,
      err.message,
      instanceUri,
      'Signed URL Base Limit Reached',
      SIGNED_URL_LIMIT_TYPE,
      undefined,
      undefined,
      { code: err.code }
    );
  }
  if (err instanceof SignedUrlStoreError || err instanceof SecretEncryptionKeyMissingError) {
    return createProblemDetailsResponse(503, 'Signed URL service is temporarily unavailable.', instanceUri, 'Service Unavailable');
  }
  log.error('[v1/signed-urls]', { error: formatSafeLogError(err) });
  return createProblemDetailsResponse(500, 'Failed to process signed URL request.', instanceUri, 'Internal Server Error');
}

export async function GET(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/signed-urls';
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
    const signedUrls = await signedUrlStore.list(auth.user.id);
    return withRateLimitHeaders(
      NextResponse.json({ success: true, signedUrls, maxBases: MAX_SIGNED_URL_BASES_PER_ACCOUNT }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err) {
    return withRateLimitHeaders(handleSignedUrlStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/signed-urls';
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

  const validation = validateCreateSignedUrlBaseInput(parsedBody);
  if (!validation.ok) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        validation.status,
        validation.detail,
        instanceUri,
        undefined,
        undefined,
        undefined,
        undefined,
        { code: validation.code }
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
        const { base, signingSecret } = await signedUrlStore.create(userId, validation.data);
        const origin = resolveSignedUrlOrigin(req);
        const baseUrl = `${origin}/api/v1/signed-urls/${base.id}/run`;
        return NextResponse.json(
          {
            success: true,
            signedUrl: base,
            signingSecret,
            baseUrl,
            warning: 'Please copy your signingSecret now. It will not be shown again.',
          },
          { status: 201 }
        );
      } catch (err) {
        return handleSignedUrlStoreError(err, instanceUri);
      }
    },
    { parsedBody, afterFailedRecord: 'keep-lock' }
  );
  return withRateLimitHeaders(response, auth.rateLimit, extraHeaders);
}
