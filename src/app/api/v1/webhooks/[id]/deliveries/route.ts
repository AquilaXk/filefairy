import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { parseWebhookLogPagination } from '@/lib/webhooks/http';
import { formatSafeLogError } from '@/lib/security/redact';
import { listWebhookDeliveries, webhookSubscriptionStore, WebhookSubscriptionStoreUnavailableError } from '@/lib/webhooks';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/webhooks/[id]/deliveries');

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/webhooks/${id}/deliveries`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:read',
    legacyScopeFallback: 'convert:read',
  });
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
  const extraHeaders = authResponseHeaders(auth);
  const pagination = parseWebhookLogPagination(req, instanceUri);
  if ('refusal' in pagination) return withRateLimitHeaders(pagination.refusal, auth.rateLimit, extraHeaders);
  try {
    const subscription = await webhookSubscriptionStore.get(id, auth.user.id);
    if (!subscription) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(404, `Webhook subscription "${id}" not found.`, instanceUri, 'Not Found'),
        auth.rateLimit,
        extraHeaders
      );
    }
    const page = await listWebhookDeliveries(auth.user.id, {
      subscriptionId: id,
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
      auth.rateLimit,
      extraHeaders
    );
  } catch (err) {
    if (err instanceof WebhookSubscriptionStoreUnavailableError) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable'),
        auth.rateLimit,
        extraHeaders
      );
    }
    log.error('[v1/webhooks/[id]/deliveries]', { error: formatSafeLogError(err) });
    return withRateLimitHeaders(
      createProblemDetailsResponse(500, 'Failed to read webhook deliveries.', instanceUri, 'Internal Server Error'),
      auth.rateLimit,
      extraHeaders
    );
  }
}
