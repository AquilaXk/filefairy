import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { getWebhookSecretStore, generateWebhookSecret } from '@/lib/api-keys/webhook-secret-store';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { respondOnce } from '@/lib/api/with-idempotency';
import { formatSafeLogError } from '@/lib/security/redact';
import {
  serializeWebhookSubscription,
  validateWebhookCreateInput,
  webhookSubscriptionStore,
  WebhookSubscriptionLimitError,
  WebhookSubscriptionStoreUnavailableError,
} from '@/lib/webhooks';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/webhooks');

export const dynamic = 'force-dynamic';

function handleStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof WebhookSubscriptionLimitError) {
    return createProblemDetailsResponse(
      err.status,
      err.message,
      instanceUri,
      'Webhook Subscription Limit Reached',
      undefined,
      undefined,
      undefined,
      { code: err.code }
    );
  }
  if (err instanceof WebhookSubscriptionStoreUnavailableError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
  }
  log.error('[v1/webhooks]', { error: formatSafeLogError(err) });
  return createProblemDetailsResponse(500, 'Failed to process webhook subscription request.', instanceUri, 'Internal Server Error');
}

function unauthorized(auth: Awaited<ReturnType<typeof validateApiAccess>>, instanceUri: string): NextResponse {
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

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/webhooks';
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:write',
    legacyScopeFallback: 'convert:write',
  });
  if (!auth.authorized || !auth.user) return unauthorized(auth, instanceUri);
  const userId = auth.user.id;
  const extraHeaders = authResponseHeaders(auth);

  const bounded = await readBoundedJsonText(req, SMALL_REQUEST_BODY_MAX_BYTES, instanceUri);
  if ('refusal' in bounded) return withRateLimitHeaders(bounded.refusal, auth.rateLimit, extraHeaders);
  const parsedBody = parseJsonObject(bounded.text);
  if (!parsedBody) {
    return withRateLimitHeaders(createProblemDetailsResponse(400, 'Invalid JSON request body.', instanceUri), auth.rateLimit, extraHeaders);
  }
  const validation = validateWebhookCreateInput(parsedBody);
  if (!validation.ok) {
    const { status, title, detail } = validation.failure;
    return withRateLimitHeaders(createProblemDetailsResponse(status, detail, instanceUri, title), auth.rateLimit, extraHeaders);
  }

  try {
    const response = await respondOnce(
      req,
      userId,
      instanceUri,
      async () => {
        const secret = validation.data.secret ?? generateWebhookSecret();
        let record;
        try {
          record = await webhookSubscriptionStore.create(userId, validation.data);
        } catch (err) {
          return handleStoreError(err, instanceUri);
        }
        try {
          await getWebhookSecretStore().setPrimarySecret(userId, record.id, secret);
        } catch (err) {
          await webhookSubscriptionStore.delete(record.id, userId).catch(() => false);
          return handleStoreError(err, instanceUri);
        }
        return NextResponse.json(
          { success: true, webhook: serializeWebhookSubscription(record), secret },
          { status: 201 }
        );
      },
      { parsedBody, afterFailedRecord: 'keep-lock' }
    );
    return withRateLimitHeaders(response, auth.rateLimit, extraHeaders);
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function GET(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/webhooks';
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:read',
    legacyScopeFallback: 'convert:read',
  });
  if (!auth.authorized || !auth.user) return unauthorized(auth, instanceUri);
  const extraHeaders = authResponseHeaders(auth);
  try {
    const webhooks = await webhookSubscriptionStore.list(auth.user.id);
    return withRateLimitHeaders(
      NextResponse.json({
        success: true,
        total: webhooks.length,
        webhooks: webhooks.map(serializeWebhookSubscription),
      }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}
