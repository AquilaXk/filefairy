import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { conversionQueue } from '@/lib/queue/conversion-queue';
import { cancelSingleGraphJob, cancelSingleQueueJob } from '@/lib/queue/cancel-work';
import { graphScheduler } from '@/lib/queue/graph';
import { graphNodeJobId, nodeJobCancelRefusal } from '@/lib/queue/graph/node-jobs';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { isTerminalJobStatus, jobNotFoundResponse, readAuthorizedJobStatus } from '@/lib/api/job-status-view';
import { storageProvider as s3Storage } from '@/lib/storage';
import { eraseUnheldResult } from '@/lib/storage/retention-service';

export const dynamic = 'force-dynamic';

const JOBS_PATH = '/api/v1/jobs';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOBS_PATH, () => readJob(req, context));
}

async function readJob(req: NextRequest, context: RouteContext) {
  const resolvedParams = await Promise.resolve(context.params);
  const jobId = resolvedParams.id;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/jobs/${jobId || ''}`;

  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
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

  const view = await readAuthorizedJobStatus(jobId, auth.user.id, instanceUri);
  const response = view.ok ? NextResponse.json(view.payload) : view.response;
  return withRateLimitHeaders(response, auth.rateLimit);
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOBS_PATH, () => cancelOrDeleteJobRequest(req, context));
}

async function cancelOrDeleteJobRequest(req: NextRequest, context: RouteContext) {
  const resolvedParams = await Promise.resolve(context.params);
  const jobId = resolvedParams.id;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/jobs/${jobId || ''}`;

  // Require write access to cancel or delete conversion job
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

  return withRateLimitHeaders(await cancelOrDeleteJobAuthorized(jobId, auth.user.id, instanceUri), auth.rateLimit);
}

async function bestEffortDeleteKeys(keys: Iterable<string>): Promise<void> {
  const unique = new Set<string>();
  for (const key of keys) {
    if (key) unique.add(key);
  }
  await Promise.all(
    [...unique].map((key) =>
      eraseUnheldResult(s3Storage, key).catch(() => false)
    )
  );
}

async function deleteTerminalQueueJob(
  jobId: string,
  state: string,
  resultKey: string | undefined
): Promise<NextResponse> {
  if (resultKey) {
    await bestEffortDeleteKeys([resultKey]);
  }
  await conversionQueue.remove(jobId);
  return NextResponse.json({
    success: true,
    jobId,
    status: 'deleted',
    cancelled: false,
    deleted: true,
    quotaRollback: false,
    message: `Terminal job in state "${state}" was deleted.`,
  });
}

function isGraphOwnedArtifactKey(jobId: string, key: string): boolean {
  return key.startsWith(`intermediate/${jobId}/`) || key.startsWith(`results/${jobId}/`);
}

async function deleteTerminalGraphJob(
  jobId: string,
  state: NonNullable<Awaited<ReturnType<typeof graphScheduler.getGraphState>>>
): Promise<NextResponse> {
  const artifactKeys: string[] = [];
  const nodeIds = Object.keys(state.nodes);
  for (const nodeState of Object.values(state.nodes)) {
    for (const outputKey of nodeState.outputs || []) {
      if (isGraphOwnedArtifactKey(jobId, outputKey)) {
        artifactKeys.push(outputKey);
      }
    }
  }
  await bestEffortDeleteKeys(artifactKeys);
  await Promise.all(nodeIds.map((nid) => conversionQueue.remove(graphNodeJobId(jobId, nid)).catch(() => false)));
  await graphScheduler.deleteGraph(jobId);
  return NextResponse.json({
    success: true,
    jobId,
    status: 'deleted',
    cancelled: false,
    deleted: true,
    quotaRollback: false,
    message: `Terminal job in state "${state.status}" was deleted.`,
  });
}

async function cancelOrDeleteJobAuthorized(jobId: string, userId: string, instanceUri: string) {
  if (!jobId) {
    return createProblemDetailsResponse(
      400,
      'Missing job ID in request path.',
      instanceUri,
      'Bad Request'
    );
  }

  const job = await conversionQueue.getJob(jobId);
  if (!job) {
    return cancelOrDeleteGraphJob(jobId, userId, instanceUri);
  }

  // Enforce tenant boundary: foreign jobs return 404 so job IDs cannot be probed.
  if (!job.data?.userId || job.data.userId !== userId) {
    return jobNotFoundResponse(jobId, instanceUri);
  }

  const nodeRefusal = nodeJobCancelRefusal(job.data);
  if (nodeRefusal) {
    return createProblemDetailsResponse(409, nodeRefusal.detail, instanceUri, 'Conflict', undefined, undefined, undefined, { graphId: nodeRefusal.graphId });
  }

  if (isTerminalJobStatus(job.state)) {
    return deleteTerminalQueueJob(jobId, job.state, job.returnvalue?.resultKey);
  }

  // The queue's cancellation listener refunds the reserved quota unit and publishes the cancel event exactly once.
  const cancelled = await cancelSingleQueueJob(jobId, 'Cancelled by user');
  if (!cancelled) {
    // Re-read once in case the worker transitioned the job to a terminal state concurrently.
    const latest = await conversionQueue.getJob(jobId);
    if (latest && latest.data?.userId === userId && isTerminalJobStatus(latest.state)) {
      return deleteTerminalQueueJob(jobId, latest.state, latest.returnvalue?.resultKey);
    }
    return createProblemDetailsResponse(
      409,
      `Unable to cancel job in state "${latest?.state ?? job.state}".`,
      instanceUri,
      'Conflict'
    );
  }

  return NextResponse.json({
    success: true,
    jobId,
    status: 'cancelled',
    cancelled: true,
    deleted: false,
    quotaRollback: true,
    message: 'Job was successfully cancelled and quota reservation was refunded.',
  });
}

/** Cancels a running graph job, or deletes a terminal graph job and cleans up its stored artifacts. */
async function cancelOrDeleteGraphJob(jobId: string, userId: string, instanceUri: string) {
  const state = await graphScheduler.getGraphState(jobId);
  if (!state || state.ownerUserId !== userId) {
    return jobNotFoundResponse(jobId, instanceUri);
  }

  if (isTerminalJobStatus(state.status)) {
    return deleteTerminalGraphJob(jobId, state);
  }

  // cancelSingleGraphJob cancels every node job and refunds the graph's quota reservation.
  if (state.status !== 'running' || !(await cancelSingleGraphJob(jobId, 'Cancelled by user'))) {
    const latest = await graphScheduler.getGraphState(jobId);
    if (latest && latest.ownerUserId === userId && isTerminalJobStatus(latest.status)) {
      return deleteTerminalGraphJob(jobId, latest);
    }
    return createProblemDetailsResponse(
      409,
      `Unable to cancel job in state "${latest?.status ?? state.status}".`,
      instanceUri,
      'Conflict'
    );
  }
  return NextResponse.json({
    success: true,
    jobId,
    status: 'cancelled',
    cancelled: true,
    deleted: false,
    quotaRollback: true,
    message: 'Job was successfully cancelled and quota reservation was refunded.',
  });
}
