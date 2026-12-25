import { NextRequest, NextResponse } from 'next/server';
import { dashboardRefusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import { toPublicDlqEntry } from '@/lib/api-keys/public-views';
import { DLQ_PAGE_DEFAULT, DLQ_PAGE_MAX } from '@/lib/api-keys/webhook-dlq-store';

export const dynamic = 'force-dynamic';

function parseBoundedNonNegativeInt(raw: string | null, defaultValue: number, min: number, max: number): number | null {
  if (raw === null) return defaultValue;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export async function GET(req: NextRequest) {
  const caller = await resolveDashboardCaller(req, {
    action: 'read failed webhooks',
    scope: 'webhooks:read',
    legacyScopeFallback: 'convert:read',
  });
  if ('refused' in caller) return caller.refused;

  const { searchParams } = new URL(req.url);
  const limit = parseBoundedNonNegativeInt(searchParams.get('limit'), DLQ_PAGE_DEFAULT, 1, DLQ_PAGE_MAX);
  if (limit === null) {
    return withRateLimitHeaders(
      dashboardRefusal(400, undefined, `Invalid "limit" parameter: must be an integer between 1 and ${DLQ_PAGE_MAX}.`),
      caller.rateLimit,
      caller.responseHeaders
    );
  }
  const offset = parseBoundedNonNegativeInt(searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset === null) {
    return withRateLimitHeaders(
      dashboardRefusal(400, undefined, 'Invalid "offset" parameter: must be a non-negative integer.'),
      caller.rateLimit,
      caller.responseHeaders
    );
  }
  const page = await webhookDispatcher.getDlqPage(caller.user.id, { limit, offset });
  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      total: page.total,
      entries: page.entries.map(toPublicDlqEntry),
    }),
    caller.rateLimit,
    caller.responseHeaders
  );
}

export async function DELETE(req: NextRequest) {
  const caller = await resolveDashboardCaller(req, { action: 'clear DLQ', adminKey: true });
  if ('refused' in caller) return caller.refused;

  await webhookDispatcher.clearDlq(caller.user.id);
  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      message: 'Dead letter queue cleared successfully.',
    }),
    caller.rateLimit
  );
}
