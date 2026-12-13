import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { isTerminalJobStatus, readAuthorizedJobStatus } from '@/lib/api/job-status-view';

export const dynamic = 'force-dynamic';

const DEFAULT_WAIT_TIMEOUT_SECONDS = 30;
const MIN_WAIT_TIMEOUT_SECONDS = 0.05;
const MAX_WAIT_TIMEOUT_SECONDS = 120;
const INITIAL_POLL_INTERVAL_MS = 50;
const STEADY_POLL_INTERVAL_MS = 150;
const FAST_POLL_WINDOW_MS = 500;

interface RouteContext {
  params: Promise<{ id: string }>;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
        authErrorHeaders(auth)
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
  const startedAt = Date.now();
  const deadlineAt = startedAt + timeoutMs;

  let lastView = await readAuthorizedJobStatus(jobId, auth.user.id, instanceUri);
  if (!lastView.ok) {
    return withRateLimitHeaders(lastView.response, auth.rateLimit);
  }
  if (isTerminalJobStatus(lastView.status)) {
    return withRateLimitHeaders(NextResponse.json(lastView.payload), auth.rateLimit);
  }

  while (!req.signal.aborted) {
    const now = Date.now();
    const remainingMs = deadlineAt - now;
    if (remainingMs <= 0) break;

    const stepMs = Math.min(
      remainingMs,
      now - startedAt < FAST_POLL_WINDOW_MS ? INITIAL_POLL_INTERVAL_MS : STEADY_POLL_INTERVAL_MS
    );
    await sleepAbortable(stepMs, req.signal);
    if (req.signal.aborted) break;

    lastView = await readAuthorizedJobStatus(jobId, auth.user.id, instanceUri);
    if (!lastView.ok) {
      return withRateLimitHeaders(lastView.response, auth.rateLimit);
    }
    if (isTerminalJobStatus(lastView.status)) {
      return withRateLimitHeaders(NextResponse.json(lastView.payload), auth.rateLimit);
    }
  }

  if (req.signal.aborted) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(499, 'Client aborted while waiting for job completion.', instanceUri, 'Client Closed Request'),
      auth.rateLimit
    );
  }

  return withRateLimitHeaders(
    NextResponse.json({ ...lastView.payload, timedOut: true }, { status: 202 }),
    auth.rateLimit
  );
}
