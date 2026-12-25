import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { getDeploymentRegion, regionResponseHeaders } from '@/lib/api/region';
import { readConfigVar } from '@/lib/config';
import { hasExternalProxyForwardingHeaders } from '@/lib/security/loopback-only-guard';
import { getHealthReport } from './probes';

const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_SERVICE_UNAVAILABLE = 503;
/** An API key holding this scope is an administrator (the convention of the key and DLQ routes). */
const ADMIN_WILDCARD_SCOPE = '*';
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * The detailed health view for a request that carries an API key. Kept out of the anonymous route
 * module so a readiness poll without a key does not load the key store, auth and webhook graph.
 */
export async function detailedHealthResponse(req: NextRequest, instanceUri: string): Promise<NextResponse> {
  if (readConfigVar('NODE_ENV') === 'production' && hasExternalProxyForwardingHeaders(req.headers)) {
    return createProblemDetailsResponse(
      HTTP_FORBIDDEN,
      'Forbidden: the detailed health view is restricted to loopback callers in production.',
      instanceUri,
      undefined,
      undefined,
      NO_STORE
    );
  }

  let auth: Awaited<ReturnType<typeof validateApiAccess>>;
  try {
    auth = await validateApiAccess(req, { requiredUnits: 0 });
  } catch {
    // The key store is itself a dependency: without it nobody can be shown the detail.
    return createProblemDetailsResponse(
      HTTP_SERVICE_UNAVAILABLE,
      'The API key store is unavailable, so the detailed health view cannot be authorised.',
      instanceUri,
      undefined,
      undefined,
      NO_STORE
    );
  }
  if (!auth.authorized || !auth.user) {
    return createProblemDetailsResponse(
      auth.status ?? 401,
      auth.error ?? 'Unauthorized',
      instanceUri,
      undefined,
      auth.problemType,
      { ...NO_STORE, ...authErrorHeaders(auth) }
    );
  }
  if (!auth.apiKey?.scopes?.includes(ADMIN_WILDCARD_SCOPE)) {
    return createProblemDetailsResponse(
      HTTP_FORBIDDEN,
      'Forbidden: the detailed health view needs an API key with the admin wildcard (*) scope.',
      instanceUri,
      undefined,
      undefined,
      NO_STORE
    );
  }

  const report = await getHealthReport();
  const status = report.status === 'healthy' ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE;
  const region = getDeploymentRegion();
  return NextResponse.json(
    { ...report, ...(region ? { region } : {}) },
    { status, headers: { ...NO_STORE, ...regionResponseHeaders() } }
  );
}
