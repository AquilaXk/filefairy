import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { withSandboxHeader } from '@/lib/api-keys/sandbox-hashes';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { jobNotFoundResponse } from '@/lib/api/job-status-view';
import { graphScheduler } from '@/lib/queue/graph';

export const dynamic = 'force-dynamic';

const JOBS_PATH = '/api/v1/jobs';

interface RouteContext {
  params: Promise<{ id: string; nodeId: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOBS_PATH, () => cancelNodeRequest(req, context));
}

function nodeNotFoundResponse(jobId: string, nodeId: string, instanceUri: string): NextResponse {
  return createProblemDetailsResponse(
    404,
    `Node "${nodeId}" not found in job "${jobId}".`,
    instanceUri,
    'Not Found',
    undefined,
    undefined,
    undefined,
    { code: 'node_not_found' }
  );
}

function sandboxModeMismatchResponse(
  originalSandbox: boolean,
  callerSandbox: boolean,
  jobId: string,
  instanceUri: string
): NextResponse | undefined {
  if (originalSandbox === callerSandbox) return undefined;
  const detail = originalSandbox
    ? `Job "${jobId}" was created in sandbox mode and its nodes can only be cancelled with a sandbox API key.`
    : `Job "${jobId}" was created in live mode and its nodes cannot be cancelled with a sandbox API key.`;
  return createProblemDetailsResponse(409, detail, instanceUri, 'Conflict', undefined, undefined, undefined, {
    code: 'sandbox_mode_mismatch',
  });
}

async function cancelNodeRequest(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const { id: jobId, nodeId } = await Promise.resolve(context.params);
  const instanceUri = req.nextUrl?.pathname || `/api/v1/jobs/${jobId || ''}/nodes/${nodeId || ''}/cancel`;

  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth),
        undefined,
        auth.problemExtensions
      ),
      auth.rateLimit
    );
  }

  const response = await cancelAuthorizedNode(jobId, nodeId, auth.user.id, Boolean(auth.sandbox), instanceUri);
  return withRateLimitHeaders(withSandboxHeader(response, auth.sandbox), auth.rateLimit);
}

async function cancelAuthorizedNode(
  jobId: string,
  nodeId: string,
  userId: string,
  callerSandbox: boolean,
  instanceUri: string
): Promise<NextResponse> {
  if (!jobId || !nodeId) {
    return createProblemDetailsResponse(400, 'Missing job ID or node ID in request path.', instanceUri, 'Bad Request');
  }

  const state = await graphScheduler.getGraphState(jobId);
  if (!state || state.ownerUserId !== userId) {
    return jobNotFoundResponse(jobId, instanceUri);
  }
  const modeMismatch = sandboxModeMismatchResponse(Boolean(state.sandbox), callerSandbox, jobId, instanceUri);
  if (modeMismatch) return modeMismatch;
  if (!Object.hasOwn(state.nodes, nodeId)) {
    return nodeNotFoundResponse(jobId, nodeId, instanceUri);
  }

  if (typeof graphScheduler.cancelGraphNode !== 'function') {
    return createProblemDetailsResponse(501, 'Per-node cancellation is not supported by this scheduler.', instanceUri, 'Not Implemented');
  }

  const result = await graphScheduler.cancelGraphNode(jobId, nodeId, 'Cancelled by user');
  if (!result.applied) {
    if (result.reason === 'graph_not_found') {
      return jobNotFoundResponse(jobId, instanceUri);
    }
    if (result.reason === 'node_not_found') {
      return nodeNotFoundResponse(jobId, nodeId, instanceUri);
    }
    if (result.reason === 'graph_not_running') {
      return createProblemDetailsResponse(
        409,
        `Job "${jobId}" is in state "${result.graphStatus ?? 'unknown'}" and its nodes cannot be cancelled.`,
        instanceUri,
        'Conflict',
        undefined,
        undefined,
        undefined,
        { code: 'graph_not_running', state: result.graphStatus }
      );
    }
    return createProblemDetailsResponse(
      409,
      `Node "${nodeId}" is in state "${result.nodeStatus ?? 'unknown'}" and cannot be cancelled; only pending, waiting, or active nodes can be cancelled.`,
      instanceUri,
      'Conflict',
      undefined,
      undefined,
      undefined,
      { code: 'node_not_cancellable', nodeStatus: result.nodeStatus }
    );
  }

  return NextResponse.json({
    success: true,
    jobId,
    nodeId,
    status: result.nodeStatus,
    graphStatus: result.graphStatus,
    graphFinished: result.graphFinished,
    skippedNodes: result.skippedNodeIds,
    readyNodes: result.readyNodeIds,
    message: `Node "${nodeId}" was cancelled.`,
  });
}
