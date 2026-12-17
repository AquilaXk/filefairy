import { NextResponse } from 'next/server';
import { conversionQueue } from '@/lib/queue/conversion-queue';
import { graphScheduler, type GraphExecutionState } from '@/lib/queue/graph';
import { normalizeNodeCompletionEngine } from '@/lib/queue/graph/scheduler-types';
import { graphProgress } from '@/lib/queue/graph/graph-progress';
import { graphJobResult, graphJobWarnings } from '@/lib/queue/graph/graph-result';
import { namedJobFields } from '@/lib/jobs/named-task-report';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { publicJobFailedReason } from '@/lib/api/typed-failure-response';
import { redactForOutput } from '@/lib/security/redact';
import { maskServerText } from '@/lib/security/server-paths';
import { engineTraceFields } from '@/lib/api/engine-trace';
import { conversionWarningsFields, publicConversionWarnings } from '@/lib/api/conversion-warnings';
import { droppedStreamsFields } from '@/lib/api/dropped-streams';
import type { ConversionJobResult } from '@/lib/types';
import { resultAvailability } from '@/lib/storage/retention-service';

export const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export function isTerminalJobStatus(status: string | undefined): boolean {
  return typeof status === 'string' && TERMINAL_JOB_STATUSES.has(status);
}

export function jobNotFoundResponse(jobId: string, instanceUri: string): NextResponse {
  return createProblemDetailsResponse(404, `Job with ID "${jobId}" not found.`, instanceUri, 'Not Found');
}

/** Stored text is masked again on the way out: rows written by older versions may still quote a secret or path. */
function maskedText(text: string | undefined): string | undefined {
  return text === undefined ? undefined : maskServerText(text);
}

/** The stored result with its engine fields in the public form: a result written by another version is not trusted. */
function publicResult(result: ConversionJobResult | undefined): ConversionJobResult | undefined {
  if (!result) return result;
  const view: ConversionJobResult = { ...result };
  delete view.engineUsed;
  delete view.engine;
  delete view.engineVersion;
  delete view.fallbackReason;
  delete view.droppedStreams;
  delete view.warnings;
  return { ...view, ...engineTraceFields(result), ...droppedStreamsFields(result), ...conversionWarningsFields(result) };
}

export type JobStatusViewResult =
  | { ok: true; status: string; payload: Record<string, unknown> }
  | { ok: false; response: NextResponse };

function formatGraphNodesStatus(graphState: GraphExecutionState | null | undefined) {
  if (!graphState) return undefined;
  return Object.fromEntries(
    Object.entries(graphState.nodes).map(([nid, ns]) => {
      const normalizedEngine = normalizeNodeCompletionEngine(ns);
      const warnings = publicConversionWarnings(ns.warnings);
      return [
        nid,
        {
          status: ns.status,
          outputs: ns.outputs || [],
          error: maskedText(ns.error),
          ...(normalizedEngine ? engineTraceFields(normalizedEngine) : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      ];
    })
  );
}

/** The warnings of a job result joined with those of its graph, when it has graph state. */
function combinedJobWarnings(result: ConversionJobResult | undefined, graphState: GraphExecutionState | undefined): string[] {
  return publicConversionWarnings([
    ...(conversionWarningsFields(result ?? {}).warnings ?? []),
    ...(graphState ? graphJobWarnings(graphState) : []),
  ]);
}

async function buildStandaloneGraphPayload(
  jobId: string,
  state: GraphExecutionState,
  nodesResponse: ReturnType<typeof formatGraphNodesStatus>
): Promise<Record<string, unknown>> {
  const warnings = graphJobWarnings(state);
  return {
    success: true,
    jobId,
    status: state.status,
    progress: graphProgress(state),
    sourceFormat: state.sourceFormat,
    targetFormat: state.targetFormat,
    originalFilename: state.originalFilename,
    ...(state.tag ? { tag: state.tag } : {}),
    createdAt: state.createdAt,
    finishedOn: state.finishedAt,
    failedReason: maskedText(state.failedReason),
    ...(warnings.length > 0 ? { warnings } : {}),
    // A job submitted as named tasks reports each task by its name where a pipeline job echoes its submitted stages.
    ...(state.namedTasks ? namedJobFields(state) : { tasks: redactForOutput(state.tasks), result: await graphJobResult(state) }),
    graph: redactForOutput(state.graph),
    nodes: nodesResponse,
  };
}

/**
 * Loads the public status payload of `jobId` for `userId`, enforcing strict tenant isolation
 * (missing or foreign jobs return 404).
 */
export async function readAuthorizedJobStatus(
  jobId: string,
  userId: string,
  instanceUri: string
): Promise<JobStatusViewResult> {
  if (!jobId) {
    return {
      ok: false,
      response: createProblemDetailsResponse(400, 'Missing job ID in request path.', instanceUri, 'Bad Request'),
    };
  }

  const job = await conversionQueue.getJob(jobId);
  const graphState = await graphScheduler.getGraphState(jobId);
  if (!job && !graphState) {
    return { ok: false, response: jobNotFoundResponse(jobId, instanceUri) };
  }

  // Enforce tenant boundary: foreign jobs return 404 so job IDs cannot be probed.
  const ownerId = job ? job.data?.userId : graphState?.ownerUserId;
  if (!ownerId || ownerId !== userId) {
    return { ok: false, response: jobNotFoundResponse(jobId, instanceUri) };
  }

  const nodesResponse = formatGraphNodesStatus(graphState);
  if (!job) {
    // A graph job has no queue job of its own; the 404 check above guarantees its state.
    const state = graphState as GraphExecutionState;
    const payload = await buildStandaloneGraphPayload(jobId, state, nodesResponse);
    return { ok: true, status: state.status, payload };
  }

  const resolvedStatus = graphState ? graphState.status : job.state;
  const tag = graphState?.tag ?? job.data?.tag;
  const retVal = job.returnvalue ?? {};
  const combinedWarnings = combinedJobWarnings(job.returnvalue, graphState);
  const payload: Record<string, unknown> = {
    success: true,
    jobId: job.id,
    status: resolvedStatus,
    progress: job.progress,
    sourceFormat: job.data?.sourceFormat,
    targetFormat: job.data?.targetFormat,
    originalFilename: job.data?.originalFilename,
    fileSize: job.data?.fileSize,
    ...(tag ? { tag } : {}),
    createdAt: job.timestamp,
    processedOn: job.processedOn,
    finishedOn: job.finishedOn,
    attemptsMade: job.attemptsMade,
    failedReason: graphState?.failedReason
      ? maskedText(graphState.failedReason)
      : publicJobFailedReason({
          state: job.state,
          failedReason: job.failedReason,
          failedStatus: job.failedStatus,
          attemptsMade: job.attemptsMade,
        }),
    failedCode: job.failedCode,
    failedStatus: job.failedStatus,
    ...engineTraceFields(retVal),
    ...droppedStreamsFields(retVal),
    ...conversionWarningsFields({ warnings: combinedWarnings }),
    result: publicResult(job.returnvalue),
    retention: job.returnvalue?.resultKey ? await resultAvailability(job.returnvalue.resultKey) : undefined,
    tasks: redactForOutput(job.data?.tasks),
    graph: redactForOutput(graphState?.graph || job.data?.graph),
    nodes: nodesResponse,
    logs: job.logs?.map(maskServerText),
  };
  return { ok: true, status: resolvedStatus, payload };
}
