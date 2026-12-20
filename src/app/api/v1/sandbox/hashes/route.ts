import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import {
  MAX_SANDBOX_FILE_BYTES,
  MAX_SANDBOX_HASHES_PER_ACCOUNT,
  SandboxHashLimitError,
  SandboxHashValidationError,
  sandboxHashStore,
  withSandboxHeader,
} from '@/lib/api-keys/sandbox-hashes';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { readBoundedJson } from '@/lib/api/json-body-bounds';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { respondOnce } from '@/lib/api/with-idempotency';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';

export const dynamic = 'force-dynamic';

const MAX_SANDBOX_HASH_BODY_BYTES = 8 * 1024;

function authRefusal(
  auth: Awaited<ReturnType<typeof validateApiAccess>>,
  instanceUri: string
): NextResponse {
  return withRateLimitHeaders(
    withSandboxHeader(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth)
      ),
      auth.sandbox
    ),
    auth.rateLimit
  );
}

export async function GET(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/sandbox/hashes';
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return authRefusal(auth, instanceUri);
  }

  try {
    const hashes = await sandboxHashStore.listHashes(auth.user.id);
    return withRateLimitHeaders(
      withSandboxHeader(
        NextResponse.json({
          success: true,
          hashes,
          maxEntries: MAX_SANDBOX_HASHES_PER_ACCOUNT,
          maxFileBytes: MAX_SANDBOX_FILE_BYTES,
        }),
        auth.sandbox
      ),
      auth.rateLimit
    );
  } catch (err) {
    if (err instanceof AuthStoreUnavailableError) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable'),
        auth.rateLimit
      );
    }
    throw err;
  }
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/sandbox/hashes';
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return authRefusal(auth, instanceUri);
  }

  const read = await readBoundedJson(req, MAX_SANDBOX_HASH_BODY_BYTES, instanceUri);
  if ('refusal' in read) {
    return withRateLimitHeaders(withSandboxHeader(read.refusal, auth.sandbox), auth.rateLimit);
  }

  if (!read.value || typeof read.value !== 'object' || Array.isArray(read.value)) {
    return withRateLimitHeaders(
      withSandboxHeader(
        createProblemDetailsResponse(400, 'Request body must be a JSON object with a "hash" field.', instanceUri, 'Bad Request'),
        auth.sandbox
      ),
      auth.rateLimit
    );
  }

  const body = read.value as Record<string, unknown>;
  const userId = auth.user.id;
  const response = await respondOnce(
    req,
    userId,
    instanceUri,
    async () => {
      try {
        const entry = await sandboxHashStore.registerHash(userId, body.hash, body.label);
        return NextResponse.json({ success: true, entry }, { status: 201 });
      } catch (err) {
        if (err instanceof SandboxHashValidationError) {
          return createProblemDetailsResponse(400, err.message, instanceUri, 'Bad Request', undefined, undefined, [
            { name: 'hash', reason: err.message },
          ]);
        }
        if (err instanceof SandboxHashLimitError) {
          return createProblemDetailsResponse(409, err.message, instanceUri, 'Conflict');
        }
        if (err instanceof AuthStoreUnavailableError) {
          return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
        }
        throw err;
      }
    },
    { parsedBody: read.value, afterFailedRecord: 'release' }
  );
  return withRateLimitHeaders(withSandboxHeader(response, auth.sandbox), auth.rateLimit);
}
