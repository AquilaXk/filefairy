import { NextRequest, NextResponse } from 'next/server';
import { extractApiKeySecret } from '@/lib/api-keys/extract-secret';
import { getDeploymentRegion, regionResponseHeaders } from '@/lib/api/region';
import { getHealthStatus } from '@/lib/health/required-probes';

export const dynamic = 'force-dynamic';

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
/** The verdict changes with the dependencies, so no intermediary may reuse it. */
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Readiness probe. Everyone gets `{ status }` with 200 (healthy) or 503 (unhealthy). A request that
 * carries an API key with the wildcard scope also gets the per-component view.
 *
 * The anonymous path reads only the required probes; the key store, auth graph and advisory binary
 * probes are loaded when a key is sent, so a public probe stays light on the route and on the origin.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const instanceUri = req.nextUrl?.pathname || '/api/health';
  if (extractApiKeySecret(req) !== null) {
    const { detailedHealthResponse } = await import('@/lib/health/detail');
    return detailedHealthResponse(req, instanceUri);
  }

  const status = await getHealthStatus();
  const code = status === 'healthy' ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE;
  const region = getDeploymentRegion();
  return NextResponse.json(
    { status, ...(region ? { region } : {}) },
    { status: code, headers: { ...NO_STORE, ...regionResponseHeaders() } }
  );
}
