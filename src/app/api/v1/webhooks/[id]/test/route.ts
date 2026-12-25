import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { getWebhookSecretStore, generateWebhookSecret } from '@/lib/api-keys/webhook-secret-store';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import { createProblemDetailsResponse, RATE_LIMITED_PROBLEM_TYPE } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { redactUrl } from '@/lib/security/redact';
import { maskFailure } from '@/lib/security/server-paths';
import { subscriptionSecret, webhookSubscriptionStore, WebhookSubscriptionStoreUnavailableError } from '@/lib/webhooks';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/webhooks/[id]/test');

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/webhooks/${id}/test`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:write',
    legacyScopeFallback: 'convert:write',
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
  try {
    const subscription = await webhookSubscriptionStore.get(id, auth.user.id);
    if (!subscription) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(404, `Webhook subscription "${id}" not found.`, instanceUri, 'Not Found'),
        auth.rateLimit,
        extraHeaders
      );
    }
    const cooldown = await webhookSubscriptionStore.acquireTestCooldown(auth.user.id, subscription.id);
    if (!cooldown.allowed) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(
          429,
          `Wait ${cooldown.retryAfterSeconds} second${cooldown.retryAfterSeconds === 1 ? '' : 's'} before sending another test delivery to this subscription.`,
          instanceUri,
          'Too Many Requests',
          RATE_LIMITED_PROBLEM_TYPE,
          { 'Retry-After': String(cooldown.retryAfterSeconds) }
        ),
        auth.rateLimit,
        extraHeaders
      );
    }
    let secret = await subscriptionSecret(auth.user.id, subscription.id);
    if (!secret) {
      secret = generateWebhookSecret();
      await getWebhookSecretStore().setPrimarySecret(auth.user.id, subscription.id, secret);
    }
    const result = await webhookDispatcher.dispatch(
      subscription.url,
      'webhook.test',
      { webhookId: subscription.id, message: 'Test delivery from FileFairy webhook subscription.' },
      secret,
      {
        ownerUserId: auth.user.id,
        targetId: subscription.id,
        subscriptionId: subscription.id,
        maxRetries: 1,
        skipDlq: true,
      }
    );
    const errorMessage = result.success ? undefined : result.attempts.at(-1)?.error ?? 'Webhook delivery failed.';
    return withRateLimitHeaders(
      NextResponse.json({
        success: result.success,
        delivered: result.success,
        webhookId: subscription.id,
        deliveryId: result.id,
        url: redactUrl(subscription.url),
        event: 'webhook.test',
        ...(result.finalStatusCode !== undefined ? { statusCode: result.finalStatusCode } : {}),
        attempts: result.totalAttempts,
        durationMs: result.durationMs,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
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
    log.error('[v1/webhooks/[id]/test]', { error: maskFailure(err) });
    return withRateLimitHeaders(
      createProblemDetailsResponse(500, 'Failed to send test webhook.', instanceUri, 'Internal Server Error'),
      auth.rateLimit,
      extraHeaders
    );
  }
}
