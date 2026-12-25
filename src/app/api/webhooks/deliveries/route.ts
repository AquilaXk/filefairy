import { NextRequest, NextResponse } from 'next/server';
import { dashboardRefusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { listWebhookDeliveries } from '@/lib/webhooks';
import { parseWebhookLogPagination } from '@/lib/webhooks/http';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/webhooks/deliveries';
  const caller = await resolveDashboardCaller(req, {
    action: 'read webhook deliveries',
    scope: 'webhooks:read',
    legacyScopeFallback: 'convert:read',
  });
  if ('refused' in caller) return caller.refused;

  const pagination = parseWebhookLogPagination(req, instanceUri);
  if ('refusal' in pagination) return withRateLimitHeaders(pagination.refusal, caller.rateLimit, caller.responseHeaders);
  const { searchParams } = new URL(req.url);
  const subscriptionId = searchParams.get('subscriptionId') ?? searchParams.get('webhookId') ?? undefined;
  const page = await listWebhookDeliveries(caller.user.id, {
    ...(subscriptionId ? { subscriptionId } : {}),
    limit: pagination.limit,
    offset: pagination.offset,
  });
  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      total: page.total,
      deliveries: page.entries,
      entries: page.entries,
    }),
    caller.rateLimit,
    caller.responseHeaders
  );
}
