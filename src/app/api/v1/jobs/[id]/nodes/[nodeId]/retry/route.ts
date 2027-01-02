import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { mayUseStorageKeyAsJobInput, STORAGE_OBJECT_NOT_FOUND } from '@/lib/api-keys/owner-access';
import {
  assertSandboxStoredObjectAllowed,
  SandboxFileRejectedError,
  withSandboxHeader,
} from '@/lib/api-keys/sandbox-hashes';
import { collectCustomFontStorageKeys } from '@/lib/conversions/custom-fonts';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { jobNotFoundResponse } from '@/lib/api/job-status-view';
import { graphScheduler, getNodeInputs } from '@/lib/queue/graph';
import type { GraphExecutionState } from '@/lib/queue/graph/scheduler-types';
import { storageProvider as s3Storage } from '@/lib/storage';
import { isInlineInputKey } from '@/lib/storage/key-namespace';

export const dynamic = 'force-dynamic';

const JOBS_PATH = '/api/v1/jobs';

interface RouteContext {
  params: Promise<{ id: string; nodeId: string }>;
}

export const POST = admittingNewFiles(async function POST(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOBS_PATH, () => retryNodeRequest(req, context));
});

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

function graphTerminalConflict(jobId: string, state: string | undefined, instanceUri: string): NextResponse {
  const retryUrl = `/api/v1/jobs/${jobId}/retry`;
  return createProblemDetailsResponse(
    409,
    `Job "${jobId}" is already in terminal state "${state ?? 'unknown'}". Retry the full job via POST ${retryUrl}.`,
    instanceUri,
    'Conflict',
    undefined,
    undefined,
    undefined,
    { code: 'graph_terminal', state, retryUrl }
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
    ? `Job "${jobId}" was created in sandbox mode and can only be retried with a sandbox API key.`
    : `Job "${jobId}" was created in live mode and cannot be retried with a sandbox API key.`;
  return createProblemDetailsResponse(409, detail, instanceUri, 'Conflict', undefined, undefined, undefined, {
    code: 'sandbox_mode_mismatch',
  });
}

function collectRequiredInputKeys(state: GraphExecutionState, nodeId: string): {
  missingUpstreamIds: string[];
  storageKeys: string[];
} {
  const graphNode = state.graph.nodes[nodeId];
  const inputs = graphNode ? getNodeInputs(graphNode) : [];
  const missingUpstreamIds: string[] = [];
  const storageKeys = new Set<string>();

  for (const upId of inputs) {
    const upState = state.nodes[upId];
    if (!upState || upState.status !== 'completed') {
      missingUpstreamIds.push(upId);
      continue;
    }
    for (const key of upState.outputs || []) {
      if (key && !isInlineInputKey(key)) storageKeys.add(key);
    }
  }

  if (graphNode && graphNode.op === 'import.upload' && graphNode.storageKey && !isInlineInputKey(graphNode.storageKey)) {
    storageKeys.add(graphNode.storageKey);
  }

  return { missingUpstreamIds, storageKeys: [...storageKeys] };
}

async function retryNodeRequest(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const { id: jobId, nodeId } = await Promise.resolve(context.params);
  const instanceUri = req.nextUrl?.pathname || `/api/v1/jobs/${jobId || ''}/nodes/${nodeId || ''}/retry`;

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

  const response = await retryAuthorizedNode(jobId, nodeId, auth.user.id, Boolean(auth.sandbox), instanceUri);
  return withRateLimitHeaders(withSandboxHeader(response, auth.sandbox), auth.rateLimit);
}

async function authorizeNodeCustomFonts(
  state: GraphExecutionState,
  nodeId: string,
  userId: string,
  callerSandbox: boolean,
  instanceUri: string
): Promise<NextResponse | undefined> {
  const node = state.graph.nodes[nodeId];
  const nodeOptions = node && 'options' in node ? node.options : undefined;
  const fontKeys = collectCustomFontStorageKeys(nodeOptions);
  if (fontKeys.length === 0) return undefined;
  const allowed = await Promise.all(fontKeys.map((key) => mayUseStorageKeyAsJobInput(key, userId)));
  if (allowed.some((ok) => !ok)) {
    return createProblemDetailsResponse(404, STORAGE_OBJECT_NOT_FOUND, instanceUri, 'Not Found');
  }
  if (!callerSandbox) return undefined;
  try {
    for (const key of fontKeys) {
      await assertSandboxStoredObjectAllowed(s3Storage, key, userId);
    }
    return undefined;
  } catch (err) {
    if (err instanceof SandboxFileRejectedError) {
      return createProblemDetailsResponse(
        err.status,
        err.message,
        instanceUri,
        err.status === 413 ? 'Payload Too Large' : 'Forbidden',
        undefined,
        undefined,
        undefined,
        { code: err.code }
      );
    }
    throw err;
  }
}

async function retryAuthorizedNode(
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

  const targetNode = Object.hasOwn(state.nodes, nodeId) ? state.nodes[nodeId] : undefined;
  if (!targetNode) {
    return nodeNotFoundResponse(jobId, nodeId, instanceUri);
  }
  if (state.status !== 'running') {
    return graphTerminalConflict(jobId, state.status, instanceUri);
  }

  if (targetNode.status !== 'failed' && targetNode.status !== 'cancelled') {
    return createProblemDetailsResponse(
      409,
      `Node "${nodeId}" is in state "${targetNode.status}" and cannot be retried; only failed or cancelled nodes can be retried.`,
      instanceUri,
      'Conflict',
      undefined,
      undefined,
      undefined,
      { code: 'node_not_retryable', nodeStatus: targetNode.status }
    );
  }

  const { missingUpstreamIds, storageKeys } = collectRequiredInputKeys(state, nodeId);
  if (missingUpstreamIds.length > 0) {
    return createProblemDetailsResponse(
      409,
      `Upstream input node(s) (${missingUpstreamIds.join(', ')}) have not completed, so node "${nodeId}" cannot be retried yet.`,
      instanceUri,
      'Conflict',
      undefined,
      undefined,
      undefined,
      { code: 'upstream_not_completed', missingUpstreamIds }
    );
  }

  if (storageKeys.length > 0) {
    const stats = await Promise.all(storageKeys.map((key) => Promise.resolve(s3Storage.stat(key)).catch(() => null)));
    if (stats.some((info) => !info)) {
      return createProblemDetailsResponse(
        410,
        `One or more upstream outputs required by node "${nodeId}" have expired or were removed.`,
        instanceUri,
        'Gone',
        undefined,
        undefined,
        undefined,
        { code: 'input_unavailable' }
      );
    }
  }

  const fontRefusal = await authorizeNodeCustomFonts(state, nodeId, userId, callerSandbox, instanceUri);
  if (fontRefusal) return fontRefusal;

  if (typeof graphScheduler.retryGraphNode !== 'function') {
    return createProblemDetailsResponse(501, 'Per-node retry is not supported by this scheduler.', instanceUri, 'Not Implemented');
  }

  const result = await graphScheduler.retryGraphNode(jobId, nodeId);
  if (!result.applied) {
    if (result.reason === 'graph_not_found') return jobNotFoundResponse(jobId, instanceUri);
    if (result.reason === 'node_not_found') return nodeNotFoundResponse(jobId, nodeId, instanceUri);
    if (result.reason === 'graph_terminal') return graphTerminalConflict(jobId, result.graphStatus, instanceUri);
    if (result.reason === 'upstream_not_completed') {
      return createProblemDetailsResponse(
        409,
        `Upstream dependencies of node "${nodeId}" are not complete, so it cannot be retried yet.`,
        instanceUri,
        'Conflict',
        undefined,
        undefined,
        undefined,
        { code: 'upstream_not_completed', missingUpstreamIds: result.missingUpstreamIds }
      );
    }
    return createProblemDetailsResponse(
      409,
      `Node "${nodeId}" is in state "${result.nodeStatus ?? 'unknown'}" and cannot be retried.`,
      instanceUri,
      'Conflict',
      undefined,
      undefined,
      undefined,
      { code: 'node_not_retryable', nodeStatus: result.nodeStatus }
    );
  }

  const statusUrl = `/api/v1/jobs/${jobId}`;
  const response = NextResponse.json(
    {
      success: true,
      jobId,
      nodeId,
      status: result.nodeStatus,
      graphStatus: result.graphStatus,
      restoredNodes: result.restoredNodeIds,
      statusUrl,
    },
    { status: 202 }
  );
  response.headers.set('Location', statusUrl);
  return response;
}
