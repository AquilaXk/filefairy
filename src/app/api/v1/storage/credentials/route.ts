import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders, authResponseHeaders } from '@/lib/api-keys/guard';
import {
  credentialsVault,
  CredentialsVaultLimitError,
  CredentialsVaultPersistenceError,
  CustomerStorageCredentials,
  isStorageProviderType,
  StorageProviderType,
  StorageAdapterError,
  validateStorageCredentials,
} from '@/lib/storage';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { MAX_STORAGE_CREDENTIAL_JSON_BYTES, MAX_STORAGE_CREDENTIAL_NAME_LENGTH } from '@/lib/api/field-limits';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { respondOnce } from '@/lib/api/with-idempotency';
import { refuseUnavailableStorageProvider } from '@/lib/api/byos-provider-guard';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/storage/credentials');

export const dynamic = 'force-dynamic';

const BYOS_INVALID_ENDPOINT_TYPE = `${PROBLEM_TYPE_BASE}byos-invalid-endpoint`;
const BYOS_CREDENTIAL_LIMIT_TYPE = `${PROBLEM_TYPE_BASE}byos-credential-limit`;
const HTTP_CONFLICT = 409;

/**
 * The 500 for an error this route did not classify, in the problem+json shape of the other `/api/v1` routes. The text of the error can name a
 * host or a path, so the answer is a fixed sentence and the error goes to the server log (as `serverFault` does for the routes of the web application).
 */
function unclassifiedFailure(error: unknown, sentence: string, instanceUri: string): NextResponse {
  log.error('[v1/storage/credentials]', { error: formatSafeLogError(error) });
  return createProblemDetailsResponse(500, sentence, instanceUri, 'Internal Server Error');
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/storage/credentials';

  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'credentials:write',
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

  return withRateLimitHeaders(
    await postCredentialsAuthorized(req, instanceUri, auth.user.id),
    auth.rateLimit,
    authResponseHeaders(auth)
  );
}

async function postCredentialsAuthorized(req: NextRequest, instanceUri: string, userId: string): Promise<Response> {
  const bounded = await readBoundedJsonText(req, SMALL_REQUEST_BODY_MAX_BYTES, instanceUri);
  if ('refusal' in bounded) {
    return bounded.refusal;
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(bounded.text);
  } catch {
    return createProblemDetailsResponse(400, 'Invalid JSON request body.', instanceUri, 'Bad Request', undefined, undefined, undefined, {
      code: 'invalid_json',
    });
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return createProblemDetailsResponse(
      400,
      'Expected a JSON object request body.',
      instanceUri,
      'Bad Request',
      undefined,
      undefined,
      undefined,
      { code: 'invalid_json' }
    );
  }
  const body = rawBody as {
    providerType: StorageProviderType;
    credentials: CustomerStorageCredentials;
    name?: string;
    ttlSeconds?: number;
  };

  const invalidField = (field: string, detail: string, code: string) =>
    createProblemDetailsResponse(400, detail, instanceUri, 'Bad Request', undefined, undefined, [{ name: field, reason: detail }], { code });

  const { providerType, credentials, name, ttlSeconds } = body;
  if (!providerType || !credentials) {
    return invalidField(
      !providerType ? 'providerType' : 'credentials',
      'Missing "providerType" or "credentials" in payload.',
      'missing_required_fields'
    );
  }

  if (typeof providerType !== 'string' || typeof credentials !== 'object' || Array.isArray(credentials)) {
    return invalidField(
      typeof providerType !== 'string' ? 'providerType' : 'credentials',
      'Invalid "providerType" or "credentials" in payload.',
      'invalid_field_type'
    );
  }

  if (
    ttlSeconds !== undefined &&
    (typeof ttlSeconds !== 'number' || !Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 90 * 86400)
  ) {
    return invalidField(
      'ttlSeconds',
      'Invalid "ttlSeconds": must be an integer between 60 and 7776000 (90 days).',
      'invalid_ttl'
    );
  }

  if (name !== undefined && (typeof name !== 'string' || name.length > MAX_STORAGE_CREDENTIAL_NAME_LENGTH)) {
    return invalidField(
      'name',
      `Invalid "name": must be a string of at most ${MAX_STORAGE_CREDENTIAL_NAME_LENGTH} characters.`,
      'invalid_name'
    );
  }

  if (Buffer.byteLength(JSON.stringify(credentials)) > MAX_STORAGE_CREDENTIAL_JSON_BYTES) {
    return invalidField(
      'credentials',
      `Invalid "credentials": at most ${MAX_STORAGE_CREDENTIAL_JSON_BYTES} bytes as JSON.`,
      'credentials_too_large'
    );
  }

  const unavailable = refuseUnavailableStorageProvider(providerType, instanceUri);
  if (unavailable) {
    return unavailable;
  }

  if (!isStorageProviderType(providerType)) {
    return invalidField('providerType', 'Unsupported storage providerType.', 'unsupported_provider');
  }

  const rawCredType = (credentials as { type?: unknown }).type;
  if (rawCredType !== providerType) {
    const actualType = typeof rawCredType === 'string' ? rawCredType.slice(0, 64) : typeof rawCredType;
    return invalidField(
      'credentials.type',
      `Mismatch between providerType "${providerType}" and credentials.type "${actualType}".`,
      'provider_type_mismatch'
    );
  }

  try {
    await validateStorageCredentials(credentials);
  } catch (err: unknown) {
    if (err instanceof StorageAdapterError) {
      return createProblemDetailsResponse(
        400,
        err.message,
        instanceUri,
        'Invalid Storage Endpoint',
        BYOS_INVALID_ENDPOINT_TYPE
      );
    }
    return unclassifiedFailure(err, 'Failed to register credentials.', instanceUri);
  }

  return respondOnce(
    req,
    userId,
    instanceUri,
    async () => {
      try {
        const credentialRef = await credentialsVault.store(userId, credentials, {
          name,
          ttlSeconds,
        });

        return NextResponse.json(
          {
            success: true,
            credentialRef,
            providerType,
            name,
            expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined,
          },
          { status: 201 }
        );
      } catch (err: unknown) {
        if (err instanceof CredentialsVaultLimitError) {
          return createProblemDetailsResponse(
            HTTP_CONFLICT,
            err.message,
            instanceUri,
            'Storage Credential Limit Reached',
            BYOS_CREDENTIAL_LIMIT_TYPE,
            undefined,
            undefined,
            { code: 'storage_credential_limit_reached' }
          );
        }
        if (err instanceof CredentialsVaultPersistenceError) {
          return createProblemDetailsResponse(503, err.message, instanceUri);
        }
        return unclassifiedFailure(err, 'Failed to register credentials.', instanceUri);
      }
    },
    { parsedBody: rawBody, afterFailedRecord: 'keep-lock' }
  );
}

export async function GET(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/storage/credentials';

  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'credentials:read',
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
    const list = await credentialsVault.list(auth.user.id);
    return withRateLimitHeaders(
      NextResponse.json({
        success: true,
        credentials: list,
      }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err: unknown) {
    if (err instanceof CredentialsVaultPersistenceError) {
      return withRateLimitHeaders(createProblemDetailsResponse(503, err.message, instanceUri), auth.rateLimit, extraHeaders);
    }
    return withRateLimitHeaders(unclassifiedFailure(err, 'Failed to retrieve credentials.', instanceUri), auth.rateLimit, extraHeaders);
  }
}
