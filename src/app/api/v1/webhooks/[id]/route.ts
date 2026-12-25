import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { getWebhookSecretStore } from '@/lib/api-keys/webhook-secret-store';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { formatSafeLogError } from '@/lib/security/redact';
import {
  serializeWebhookSubscription,
  validateWebhookUpdateInput,
  webhookSubscriptionStore,
  WebhookSubscriptionStoreUnavailableError,
} from '@/lib/webhooks';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/webhooks/[id]');

export const dynamic = 'force-dynamic';

const HTTP_NOT_FOUND = 404;

function handleStoreError(err: unknown, instanceUri: string): NextResponse {
  if (err instanceof WebhookSubscriptionStoreUnavailableError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable');
  }
  log.error('[v1/webhooks/[id]]', { error: formatSafeLogError(err) });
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

function notFound(id: string, instanceUri: string): NextResponse {
  return createProblemDetailsResponse(HTTP_NOT_FOUND, `Webhook subscription "${id}" not found.`, instanceUri, 'Not Found');
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/webhooks/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:read',
    legacyScopeFallback: 'convert:read',
  });
  if (!auth.authorized || !auth.user) return unauthorized(auth, instanceUri);
  const extraHeaders = authResponseHeaders(auth);
  try {
    const webhook = await webhookSubscriptionStore.get(id, auth.user.id);
    if (!webhook) return withRateLimitHeaders(notFound(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(
      NextResponse.json({ success: true, webhook: serializeWebhookSubscription(webhook) }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/webhooks/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:write',
    legacyScopeFallback: 'convert:write',
  });
  if (!auth.authorized || !auth.user) return unauthorized(auth, instanceUri);
  const extraHeaders = authResponseHeaders(auth);
  try {
    const existing = await webhookSubscriptionStore.get(id, auth.user.id);
    if (!existing) return withRateLimitHeaders(notFound(id, instanceUri), auth.rateLimit, extraHeaders);
    const bounded = await readBoundedJsonText(req, SMALL_REQUEST_BODY_MAX_BYTES, instanceUri);
    if ('refusal' in bounded) return withRateLimitHeaders(bounded.refusal, auth.rateLimit, extraHeaders);
    const parsedBody = parseJsonObject(bounded.text);
    if (!parsedBody) {
      return withRateLimitHeaders(createProblemDetailsResponse(400, 'Invalid JSON request body.', instanceUri), auth.rateLimit, extraHeaders);
    }
    const validation = validateWebhookUpdateInput(parsedBody);
    if (!validation.ok) {
      const { status, title, detail } = validation.failure;
      return withRateLimitHeaders(createProblemDetailsResponse(status, detail, instanceUri, title), auth.rateLimit, extraHeaders);
    }
    const updated = await webhookSubscriptionStore.update(id, auth.user.id, validation.data);
    if (!updated) return withRateLimitHeaders(notFound(id, instanceUri), auth.rateLimit, extraHeaders);
    return withRateLimitHeaders(
      NextResponse.json({ success: true, webhook: serializeWebhookSubscription(updated) }),
      auth.rateLimit,
      extraHeaders
    );
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/webhooks/${id}`;
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'webhooks:write',
    legacyScopeFallback: 'convert:write',
  });
  if (!auth.authorized || !auth.user) return unauthorized(auth, instanceUri);
  const extraHeaders = authResponseHeaders(auth);
  try {
    const deleted = await webhookSubscriptionStore.delete(id, auth.user.id);
    if (!deleted) return withRateLimitHeaders(notFound(id, instanceUri), auth.rateLimit, extraHeaders);
    await getWebhookSecretStore().deleteSecretRecord(auth.user.id, id).catch(() => false);
    return withRateLimitHeaders(new NextResponse(null, { status: 204 }), auth.rateLimit, extraHeaders);
  } catch (err) {
    return withRateLimitHeaders(handleStoreError(err, instanceUri), auth.rateLimit, extraHeaders);
  }
}
