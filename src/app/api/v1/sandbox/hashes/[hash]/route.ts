import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import {
  normalizeSandboxHash,
  sandboxHashStore,
  withSandboxHeader,
} from '@/lib/api-keys/sandbox-hashes';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ hash: string }>;
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/sandbox/hashes';
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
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

  const { hash } = await context.params;
  let decodedHash: string;
  try {
    decodedHash = decodeURIComponent(hash);
  } catch {
    return withRateLimitHeaders(
      withSandboxHeader(
        createProblemDetailsResponse(400, 'hash parameter contains malformed URL encoding.', instanceUri, 'Bad Request'),
        auth.sandbox
      ),
      auth.rateLimit
    );
  }
  const normalized = normalizeSandboxHash(decodedHash);
  if (!normalized) {
    return withRateLimitHeaders(
      withSandboxHeader(
        createProblemDetailsResponse(
          400,
          'hash must be a valid 32-character MD5 or 64-character SHA-256 hex digest.',
          instanceUri,
          'Bad Request'
        ),
        auth.sandbox
      ),
      auth.rateLimit
    );
  }

  try {
    const deleted = await sandboxHashStore.deleteHash(auth.user.id, normalized.hash);
    if (!deleted) {
      return withRateLimitHeaders(
        withSandboxHeader(
          createProblemDetailsResponse(404, 'Sandbox hash entry not found.', instanceUri, 'Not Found'),
          auth.sandbox
        ),
        auth.rateLimit
      );
    }
    return withRateLimitHeaders(
      withSandboxHeader(NextResponse.json({ success: true, hash: normalized.hash }), auth.sandbox),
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
