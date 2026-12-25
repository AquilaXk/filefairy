import { NextResponse } from 'next/server';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { payloadLimitStatus } from '@/lib/api/payload-limit';
import { deadlineErrorResponse } from '@/lib/api/sync-deadline';
import { describeStorageError } from '@/lib/api/storage-error-response';
import { QUEUE_UNAVAILABLE_DETAIL, queueRetryAfterHeaders } from '@/lib/api/queue-error-response';
import { publicJobFailedReason } from '@/lib/api/typed-failure-response';
import { namedTaskRefusal } from '@/lib/jobs/named-tasks';
import { namedJobFields } from '@/lib/jobs/named-task-report';
import { PresetStoreUnavailableError } from '@/lib/presets';
import { JobDeadlineError } from '@/lib/queue/job-deadline';
import { graphJobState, graphProcessedOn, type listVisibleWorkPage } from '@/lib/queue/user-jobs';
import { graphProgress } from '@/lib/queue/graph/graph-progress';
import { PROBLEM_TYPE_BASE, refusalCodeOf } from '@/lib/refusal-codes';
import { SealingKeyConfigError, SecretSealError } from '@/lib/security/job-secret-seal';
import { maskServerText } from '@/lib/security/server-paths';
import { QueueUnavailableError } from '@/lib/types';
import { createLogger } from '../../logger';

const log = createLogger('api/v1/jobs-response');

export type RateLimitArg = Parameters<typeof withRateLimitHeaders>[1];

export type FailReplyFn = (
  status: number,
  message: string,
  title?: string,
  invalidParams?: Array<{ name: string; reason: string }>,
  headers?: Record<string, string>,
  extensions?: Record<string, unknown>
) => Promise<NextResponse | Response>;

/** The 422 that refuses named tasks, typed by the first cause it names. */
export function namedTaskProblem(instanceUri: string, errors: Parameters<typeof namedTaskRefusal>[0]): NextResponse {
  const refusal = namedTaskRefusal(errors);
  return createProblemDetailsResponse(422, refusal.detail, instanceUri, 'Unprocessable Entity', refusal.type, undefined, refusal.invalidParams);
}

/**
 * The 422 of a graph, pipeline or named tasks that failed validation. Named tasks (no `prefix`) are typed by their first cause;
 * the others name the generic problem with the faults after `prefix`, or the `detail` given.
 */
export function invalidGraphProblem(
  instanceUri: string,
  prefix: string | undefined,
  errors: Parameters<typeof namedTaskRefusal>[0],
  detail?: string
): NextResponse {
  if (prefix === undefined && detail === undefined) return namedTaskProblem(instanceUri, errors);
  const text = detail ?? `${prefix}: ${errors.map((e) => e.message).join(' ')}`;
  return createProblemDetailsResponse(
    422,
    text,
    instanceUri,
    'Unprocessable Entity',
    `${PROBLEM_TYPE_BASE}unprocessable-entity`,
    undefined,
    errors.map((e) => ({ name: e.path, reason: e.message }))
  );
}

/** Maps an unhandled POST /api/v1/jobs error to an HTTP response with rate-limit headers. */
export function unhandledJobErrorResponse(error: unknown, instanceUri: string, rateLimit: RateLimitArg): NextResponse {
  if (error instanceof PresetStoreUnavailableError) {
    return withRateLimitHeaders(createProblemDetailsResponse(503, error.message, instanceUri, 'Service Unavailable'), rateLimit);
  }
  const deadlineProblem = deadlineErrorResponse(error, instanceUri);
  if (deadlineProblem) return withRateLimitHeaders(deadlineProblem, rateLimit);
  const limitStatus = payloadLimitStatus(error);
  if (limitStatus !== null) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        limitStatus,
        error instanceof Error ? error.message : String(error),
        instanceUri,
        'Payload Too Large',
        undefined,
        undefined,
        undefined,
        { code: refusalCodeOf(error) }
      ),
      rateLimit
    );
  }
  log.error('[Jobs] Unhandled job enqueue error:', { error: error });
  return withRateLimitHeaders(createProblemDetailsResponse(500, 'Internal server error', instanceUri, 'Internal Server Error'), rateLimit);
}

/** Maps known POST /api/v1/jobs catch-block exceptions into problem responses. */
export async function mapPostJobError(
  error: unknown,
  instanceUri: string,
  rateLimit: RateLimitArg,
  fail: FailReplyFn
): Promise<NextResponse | Response> {
  if (error instanceof SecretSealError && error.code === 'PLAINTEXT_TOO_LARGE') {
    return fail(400, 'A URL, header, or signing credential is too large to store securely.');
  }
  if (error instanceof SealingKeyConfigError) {
    // The detail names server configuration, so it stays in the server log.
    log.error('[Jobs] Job secret sealing is not configured:', { error: error.message });
    return fail(503, 'Job credentials cannot be stored securely right now. Try again later.', 'Service Unavailable');
  }
  if (error instanceof QueueUnavailableError) {
    // The queue could not store the job: release the quota reservation and let the client retry.
    return fail(503, QUEUE_UNAVAILABLE_DETAIL, 'Service Unavailable', undefined, queueRetryAfterHeaders());
  }
  const storageProblem = describeStorageError(error);
  if (storageProblem) {
    return fail(storageProblem.status, storageProblem.detail, storageProblem.title, undefined, storageProblem.headers);
  }
  if (error instanceof JobDeadlineError) {
    // The detail names a deadline setting, so it stays in the server log.
    log.error('[Jobs] Invalid deadline setting or input:', { error: error });
    return fail(500, 'Internal server error', 'Internal Server Error');
  }
  return unhandledJobErrorResponse(error, instanceUri, rateLimit);
}

type VisibleWorkPage = Awaited<ReturnType<typeof listVisibleWorkPage>>;

/** Serializes visible user jobs and graphs for GET /api/v1/jobs. */
export function formatVisibleWorkList(page: VisibleWorkPage, rateLimit: RateLimitArg): NextResponse {
  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      total: page.items.length,
      nextCursor: page.nextCursor,
      jobs: page.items.map((work) => {
        if (work.kind === 'graph') {
          const g = work.graph;
          return {
            jobId: g.graphId,
            status: graphJobState(g.status),
            progress: graphProgress(g),
            sourceFormat: g.sourceFormat,
            targetFormat: g.targetFormat,
            originalFilename: g.originalFilename,
            ...(g.tag ? { tag: g.tag } : {}),
            createdAt: g.createdAt,
            processedOn: graphProcessedOn(g),
            finishedOn: g.finishedAt,
            failedReason: g.failedReason === undefined ? undefined : maskServerText(g.failedReason),
            ...(g.namedTasks ? namedJobFields(g) : {}),
          };
        }
        const j = work.job;
        return {
          jobId: j.id,
          status: j.state,
          progress: j.progress,
          sourceFormat: j.data?.sourceFormat,
          targetFormat: j.data?.targetFormat,
          originalFilename: j.data?.originalFilename,
          fileSize: j.data?.fileSize,
          ...(j.data?.tag ? { tag: j.data.tag } : {}),
          createdAt: j.timestamp,
          processedOn: j.processedOn,
          finishedOn: j.finishedOn,
          failedReason: publicJobFailedReason({
            state: j.state,
            failedReason: j.failedReason,
            failedStatus: j.failedStatus,
            attemptsMade: j.attemptsMade,
          }),
          failedCode: j.failedCode,
          failedStatus: j.failedStatus,
          result: j.returnvalue,
        };
      }),
    }),
    rateLimit
  );
}
