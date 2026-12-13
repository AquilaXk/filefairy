import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { createV1PreflightResponse } from '@/lib/api/v1-cors';
import {
  TUS_RESUMABLE_VERSION,
  checkTusVersion,
  isNewTusUpload,
  resolveSessionId,
  type UploadRouteContext,
} from '@/lib/api/v1/uploads-validation';
import { tusProblemResponse } from '@/lib/api/v1/uploads-response';
import {
  deleteUploadAuthorized,
  headUploadAuthorized,
  patchUploadAuthorized,
  postUploadAuthorized,
} from '@/lib/api/v1/uploads-service';
import { POST as directPostHandler } from '../direct/route';
import { PUT as directPartPutHandler } from '../direct/part/route';
import { POST as directCompletePostHandler } from '../direct/complete/route';
import { DELETE as directDeleteHandler } from '../direct/[id]/route';

export const dynamic = 'force-dynamic';

export function OPTIONS() {
  return createV1PreflightResponse('/api/v1/uploads');
}

export const POST = admittingNewFiles(async function POST(req: NextRequest, context: UploadRouteContext) {
  const params = await context.params;
  if (params?.id?.[0] === 'direct') {
    if (params.id[1] === 'complete') {
      return directCompletePostHandler(req);
    }
    return directPostHandler(req);
  }

  const instanceUri = req.nextUrl?.pathname || '/api/v1/uploads';
  const sessionId = resolveSessionId(params);

  // If a session ID is provided in POST, reject as invalid TUS method
  if (sessionId) {
    return createProblemDetailsResponse(405, 'POST on existing upload resource is not supported. Use PATCH.', instanceUri);
  }

  const { searchParams } = new URL(req.url);
  const action = searchParams.get('action');

  // 1. Guard check: Authenticate API key or user session with 'convert:write' scope
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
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

  return withRateLimitHeaders(await postUploadAuthorized(req, action, searchParams, instanceUri, auth.user), auth.rateLimit);
}, isNewTusUpload);

export async function HEAD(req: NextRequest, context: UploadRouteContext) {
  const params = await context.params;
  const versionMismatch = checkTusVersion(req);
  if (versionMismatch) return versionMismatch;

  const instanceUri = req.nextUrl?.pathname || '/api/v1/uploads';
  const sessionId = resolveSessionId(params);
  if (!sessionId) {
    return tusProblemResponse(404, 'TUS upload session ID required in request path.', instanceUri);
  }

  // Guard check: Require authenticated access
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        { 'Tus-Resumable': TUS_RESUMABLE_VERSION, ...authErrorHeaders(auth) }
      ),
      auth.rateLimit
    );
  }

  return withRateLimitHeaders(await headUploadAuthorized(sessionId, auth.user.id), auth.rateLimit);
}

export async function PATCH(req: NextRequest, context: UploadRouteContext) {
  const params = await context.params;
  const versionMismatch = checkTusVersion(req);
  if (versionMismatch) return versionMismatch;

  const instanceUri = req.nextUrl?.pathname || '/api/v1/uploads';
  const sessionId = resolveSessionId(params);
  if (!sessionId) {
    return tusProblemResponse(404, 'TUS upload session ID required in request path.', instanceUri);
  }

  // Guard check: Authenticate API key or user session with 'convert:write' scope
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        { 'Tus-Resumable': TUS_RESUMABLE_VERSION, ...authErrorHeaders(auth) }
      ),
      auth.rateLimit
    );
  }

  return withRateLimitHeaders(await patchUploadAuthorized(req, sessionId, instanceUri, auth.user), auth.rateLimit);
}

export async function PUT(req: NextRequest, context: UploadRouteContext) {
  const params = await context.params;
  if (params?.id?.[0] === 'direct' && params.id[1] === 'part') {
    return directPartPutHandler(req);
  }
  return new NextResponse('Method Not Allowed', { status: 405 });
}

export async function DELETE(req: NextRequest, context: UploadRouteContext) {
  const params = await context.params;
  if (params?.id?.[0] === 'direct' && params.id[1]) {
    return directDeleteHandler(req, { params: Promise.resolve({ id: params.id[1] }) });
  }

  const versionMismatch = checkTusVersion(req);
  if (versionMismatch) return versionMismatch;

  const instanceUri = req.nextUrl?.pathname || '/api/v1/uploads';
  const sessionId = resolveSessionId(params);
  if (!sessionId) {
    return tusProblemResponse(404, 'TUS upload session ID required in request path.', instanceUri);
  }

  // Guard check: Authenticate API key or user session with 'convert:write' scope
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        { 'Tus-Resumable': TUS_RESUMABLE_VERSION, ...authErrorHeaders(auth) }
      ),
      auth.rateLimit
    );
  }

  return withRateLimitHeaders(await deleteUploadAuthorized(sessionId, auth.user.id), auth.rateLimit);
}
