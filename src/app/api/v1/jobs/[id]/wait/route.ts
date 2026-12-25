import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { isTerminalJobStatus, jobNotFoundResponse, pollAuthorizedJobStatus, readAuthorizedJobStatus } from '@/lib/api/job-status-view';
import { conversionQueue } from '@/lib/queue/conversion-queue';
import { graphScheduler } from '@/lib/queue/graph';
import { createJobTelemetryWakeup } from '@/lib/queue/job-telemetry';

export const dynamic = 'force-dynamic';

const DEFAULT_WAIT_TIMEOUT_SECONDS = 30;
const MIN_WAIT_TIMEOUT_SECONDS = 0.05;
/** Below the CDN's 100 s first-byte timeout, with headroom for edge and origin latency. */
const MAX_WAIT_TIMEOUT_SECONDS = 90;
/** Both queue telemetry and graph Pub/Sub wake the waiter immediately; this coarse poll only catches missed events. */
const FALLBACK_POLL_INTERVAL_MS = 5_000;

interface RouteContext {
  params: Promise<{ id: string }>;
}

function parseTimeoutSeconds(raw: string | null): { ok: true; seconds: number } | { ok: false; detail: string } {
  if (raw === null || raw.trim() === '') {
    return { ok: true, seconds: DEFAULT_WAIT_TIMEOUT_SECONDS };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < MIN_WAIT_TIMEOUT_SECONDS || value > MAX_WAIT_TIMEOUT_SECONDS) {
    return {
      ok: false,
      detail: `Query parameter "timeout" must be a number between ${MIN_WAIT_TIMEOUT_SECONDS} and ${MAX_WAIT_TIMEOUT_SECONDS} seconds.`,
    };
  }
  return { ok: true, seconds: value };
}

export async function GET(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || '/api/v1/jobs', () => waitForJob(req, context));
}

async function waitForJob(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const resolvedParams = await Promise.resolve(context.params);
  const jobId = resolvedParams.id;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/jobs/${jobId || ''}/wait`;

  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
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

  const parsedTimeout = parseTimeoutSeconds(req.nextUrl?.searchParams?.get('timeout') ?? new URL(req.url).searchParams.get('timeout'));
  if (!parsedTimeout.ok) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, parsedTimeout.detail, instanceUri, 'Bad Request'),
      auth.rateLimit
    );
  }

  const timeoutMs = Math.round(parsedTimeout.seconds * 1000);
  const deadlineAt = Date.now() + timeoutMs;
  // Subscribe to BOTH queue telemetry and graph terminal events BEFORE the initial status read.
  const wakeup = createJobTelemetryWakeup(conversionQueue, jobId, graphScheduler);

  try {
    let lastView = await readAuthorizedJobStatus(jobId, auth.user.id, instanceUri);
    if (!lastView.ok) {
      return withRateLimitHeaders(lastView.response, auth.rateLimit);
    }
    if (isTerminalJobStatus(lastView.status)) {
      return withRateLimitHeaders(NextResponse.json(lastView.payload), auth.rateLimit);
    }

    const kind = lastView.kind;
    let polledInLoop = false;
    while (!req.signal.aborted) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) break;

      await wakeup.waitForChange(Math.min(remainingMs, FALLBACK_POLL_INTERVAL_MS), req.signal);
      if (req.signal.aborted) break;

      polledInLoop = true;
      const polled = await pollAuthorizedJobStatus(jobId, auth.user.id, kind);
      if (!polled.found) {
        return withRateLimitHeaders(jobNotFoundResponse(jobId, instanceUri), auth.rateLimit);
      }
      if (isTerminalJobStatus(polled.status)) {
        lastView = await readAuthorizedJobStatus(jobId, auth.user.id, instanceUri);
        if (!lastView.ok) {
          return withRateLimitHeaders(lastView.response, auth.rateLimit);
        }
        return withRateLimitHeaders(NextResponse.json(lastView.payload), auth.rateLimit);
      }
    }

    if (req.signal.aborted) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(499, 'Client aborted while waiting for job completion.', instanceUri, 'Client Closed Request'),
        auth.rateLimit
      );
    }

    const latestView = polledInLoop ? await readAuthorizedJobStatus(jobId, auth.user.id, instanceUri) : lastView;
    if (!latestView.ok) {
      return withRateLimitHeaders(latestView.response, auth.rateLimit);
    }
    if (isTerminalJobStatus(latestView.status)) {
      return withRateLimitHeaders(NextResponse.json(latestView.payload), auth.rateLimit);
    }

    return withRateLimitHeaders(
      NextResponse.json({ ...latestView.payload, timedOut: true }, { status: 202 }),
      auth.rateLimit
    );
  } finally {
    wakeup.unsubscribe();
  }
}
