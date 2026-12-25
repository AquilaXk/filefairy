import { NextRequest, NextResponse } from 'next/server';
import { notFoundRefusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import { toPublicDlqEntry } from '@/lib/api-keys/public-views';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, context: RouteContext) {
  const caller = await resolveDashboardCaller(req, {
    action: 'read failed webhooks',
    scope: 'webhooks:read',
    legacyScopeFallback: 'convert:read',
  });
  if ('refused' in caller) return caller.refused;
  const { id } = await context.params;

  const entry = await webhookDispatcher.getDlqEntry(id, caller.user.id);
  if (!entry) {
    return withRateLimitHeaders(notFoundRefusal(`DLQ entry "${id}" not found.`), caller.rateLimit, caller.responseHeaders);
  }

  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      entry: toPublicDlqEntry(entry),
    }),
    caller.rateLimit,
    caller.responseHeaders
  );
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const caller = await resolveDashboardCaller(req, { action: 'delete DLQ entry', adminKey: true });
  if ('refused' in caller) return caller.refused;
  const { id } = await context.params;

  const deleted = await webhookDispatcher.deleteDlqEntry(id, caller.user.id);
  if (!deleted) {
    return withRateLimitHeaders(notFoundRefusal(`DLQ entry "${id}" not found.`), caller.rateLimit);
  }

  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      message: `DLQ entry "${id}" removed successfully.`,
    }),
    caller.rateLimit
  );
}
