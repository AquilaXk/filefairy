import { NextRequest, NextResponse } from 'next/server';
import { notFoundRefusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import { redactUrl } from '@/lib/security/redact';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  const caller = await resolveDashboardCaller(req, { action: 'replay DLQ entry', adminKey: true });
  if ('refused' in caller) return caller.refused;
  const { id } = await context.params;

  const result = await webhookDispatcher.replayDlq(id, caller.user.id);
  if (!result) {
    return withRateLimitHeaders(notFoundRefusal(`DLQ entry "${id}" not found.`), caller.rateLimit);
  }

  if (result.skipped) {
    const status = result.finalStatusCode === 503 ? 503 : 409;
    return withRateLimitHeaders(
      NextResponse.json(
        {
          success: false,
          deliveryId: result.id,
          url: redactUrl(result.url),
          event: result.event,
          statusCode: status,
          attempts: result.totalAttempts,
          durationMs: result.durationMs,
          message:
            status === 503
              ? 'Webhook replay lock service is temporarily unavailable. Retry shortly.'
              : 'Webhook replay is already in progress or this entry has already been replayed.',
        },
        { status, headers: { 'Retry-After': '5' } }
      ),
      caller.rateLimit
    );
  }

  return withRateLimitHeaders(
    NextResponse.json({
      success: result.success,
      deliveryId: result.id,
      url: redactUrl(result.url),
      event: result.event,
      statusCode: result.finalStatusCode,
      attempts: result.totalAttempts,
      durationMs: result.durationMs,
      message: result.success
        ? 'Webhook replayed successfully.'
        : 'Webhook replay attempted but delivery failed.',
    }),
    caller.rateLimit
  );
}
