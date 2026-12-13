import { NextRequest, NextResponse } from 'next/server';
import { UTF8_ENCODER } from '@/lib/text/decoders';
import { conversionQueue, getQueueForJob } from '@/lib/queue/conversion-queue';
import {
  subscribeToJobTelemetry,
  TERMINAL_JOB_STATES,
  TERMINAL_TELEMETRY_EVENTS,
  type JobTelemetryEvent,
} from '@/lib/queue/bullmq-engine';
import { failedTelemetryFieldsFromPayload } from '@/lib/queue/job-telemetry';
import { denyUnlessOwner } from '@/lib/api-keys/owner-access';
import { publicJobFailedReason } from '@/lib/api/typed-failure-response';
import { maskServerText } from '@/lib/security/server-paths';
import { withoutEngineTrace } from '@/lib/api/engine-trace';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { nodeJobCancelRefusal } from '@/lib/queue/graph/node-jobs';

export const dynamic = 'force-dynamic';

const JOB_PATH = '/api/queue/jobs';
const SSE_KEEPALIVE_INTERVAL_MS = 25_000;

// Next.js 15 passes route params as a promise.
interface JobRouteContext {
  params: Promise<{ id: string }>;
}

// Jobs created through the authenticated API carry `userId` and are visible only to that user;
// jobs without an owner (anonymous uploads) keep capability-URL access by job id.

export async function GET(req: NextRequest, context: JobRouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOB_PATH, () => readJob(req, context));
}

async function readJob(
  req: NextRequest,
  { params }: JobRouteContext
) {
  const { id: jobId } = await params;
  const notFound = () =>
    NextResponse.json(
      { success: false, error: `Job with ID "${jobId}" not found.` },
      { status: 404 }
    );

  const job = await conversionQueue.getJob(jobId);
  if (!job) {
    return notFound();
  }

  const denied = await denyUnlessOwner(req, job.data?.userId, 'convert:read', notFound);
  if (denied) {
    return denied;
  }

  const streamParam = req.nextUrl.searchParams.get('stream') === 'true';
  const acceptsStream = req.headers.get('accept')?.includes('text/event-stream');

  if (streamParam || acceptsStream) {
    const encoder = UTF8_ENCODER;

    let cleanupRef: (() => void) | null = null;
    const stream = new ReadableStream({
      start(controller) {
        // Send initial state snapshot
        const initialPayload = JSON.stringify({
          jobId: job.id,
          state: job.state,
          progress: job.progress,
          result: withoutEngineTrace(job.returnvalue),
          error: publicJobFailedReason({
            state: job.state,
            failedReason: job.failedReason,
            failedStatus: job.failedStatus,
            attemptsMade: job.attemptsMade,
          }),
        });
        controller.enqueue(encoder.encode(`event: initial\ndata: ${initialPayload}\n\n`));

        if (TERMINAL_JOB_STATES.has(job.state)) {
          controller.close();
          return;
        }

        let closed = false;
        let keepaliveTimer: NodeJS.Timeout | null = null;
        const unsubscribers: Array<() => void> = [];

        const closeStream = () => {
          if (closed) return;
          closed = true;
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          while (unsubscribers.length > 0) {
            unsubscribers.pop()?.();
          }
          try {
            controller.close();
          } catch {
            // Already closed
          }
        };
        cleanupRef = closeStream;

        keepaliveTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            closeStream();
          }
        }, SSE_KEEPALIVE_INTERVAL_MS);

        const onTelemetryEvent = (event: JobTelemetryEvent) => {
          if (closed) return;
          try {
            let outbound: unknown = event.data;
            if (event.event === 'completed') {
              outbound = withoutEngineTrace(event.data, 'result');
            } else if (event.event === 'failed' && event.data && typeof event.data === 'object') {
              const payload = event.data as Record<string, unknown>;
              const { failedStatus } = failedTelemetryFieldsFromPayload(payload);
              const rawError = typeof payload.error === 'string' ? payload.error : undefined;
              outbound = {
                ...payload,
                error: publicJobFailedReason({ state: 'failed', failedReason: rawError, failedStatus }),
              };
            } else if (event.event === 'cancelled' && event.data && typeof event.data === 'object') {
              const payload = event.data as Record<string, unknown>;
              if (typeof payload.error === 'string') {
                outbound = { ...payload, error: maskServerText(payload.error) };
              }
            }
            const dataStr = JSON.stringify(outbound);
            controller.enqueue(encoder.encode(`event: ${event.event}\ndata: ${dataStr}\n\n`));

            if (TERMINAL_TELEMETRY_EVENTS.has(event.event)) {
              closeStream();
            }
          } catch {
            closeStream();
          }
        };

        const targetQueue = getQueueForJob(job.data);
        unsubscribers.push(subscribeToJobTelemetry(targetQueue, jobId, onTelemetryEvent));
        if (targetQueue !== conversionQueue) {
          unsubscribers.push(subscribeToJobTelemetry(conversionQueue, jobId, onTelemetryEvent));
        }

        req.signal.addEventListener('abort', closeStream, { once: true });
        if (req.signal.aborted) closeStream();
      },
      cancel() {
        cleanupRef?.();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      },
    });
  }

  return NextResponse.json({
    success: true,
    id: job.id,
    state: job.state,
    progress: job.progress,
    timestamp: job.timestamp,
    processedOn: job.processedOn,
    finishedOn: job.finishedOn,
    attemptsMade: job.attemptsMade,
    data: {
      originalFilename: job.data.originalFilename,
      sourceFormat: job.data.sourceFormat,
      targetFormat: job.data.targetFormat,
    },
    returnvalue: withoutEngineTrace(job.returnvalue),
    failedReason: publicJobFailedReason({
      state: job.state,
      failedReason: job.failedReason,
      failedStatus: job.failedStatus,
      attemptsMade: job.attemptsMade,
    }),
    failedCode: job.failedCode,
    failedStatus: job.failedStatus,
    failedRefusalCode: job.failedRefusalCode,
    logs: job.logs.map(maskServerText),
  });
}

export async function DELETE(req: NextRequest, context: JobRouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOB_PATH, () => cancelJobRequest(req, context));
}

async function cancelJobRequest(
  req: NextRequest,
  { params }: JobRouteContext
) {
  const { id: jobId } = await params;
  const notFound = () => NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });

  const job = await conversionQueue.getJob(jobId);
  if (!job) {
    return notFound();
  }

  const denied = await denyUnlessOwner(req, job.data?.userId, 'convert:write', notFound);
  if (denied) {
    return denied;
  }

  const nodeRefusal = nodeJobCancelRefusal(job.data);
  if (nodeRefusal) {
    return NextResponse.json({ success: false, error: nodeRefusal.detail, graphId: nodeRefusal.graphId }, { status: 409 });
  }

  const cancelled = await conversionQueue.cancelJob(jobId, 'Job was cancelled by client request.');
  if (!cancelled) {
    return NextResponse.json(
      { success: false, error: `Job in state "${job.state}" cannot be cancelled.` },
      { status: 409 }
    );
  }

  return NextResponse.json({ success: true, message: 'Job cancelled successfully.' });
}
