import { NextRequest, NextResponse } from 'next/server';
import { dashboardRefusal as refusal, notFoundRefusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { deleteAccountApiKey } from '@/lib/api-keys/account-keys';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { ASSIGNABLE_API_KEY_SCOPES, ApiKeyConflictError, ApiKeyScope, ApiKeyUpdateOptions } from '@/lib/api-keys/types';
import { toPublicApiKey } from '@/lib/api-keys/public-views';
import { getWebhookSecretStore } from '@/lib/api-keys/webhook-secret-store';
import { InvalidWebhookConfigError, validateWebhookUrl } from '@/lib/security/ssrf';
import { MAX_KEY_NAME_LENGTH, MAX_WEBHOOK_SECRET_LENGTH, allowedIpsListError } from '@/lib/api/field-limits';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const caller = await resolveDashboardCaller(req, { action: 'delete API keys', adminKey: true });
  if ('refused' in caller) return caller.refused;
  const { user } = caller;
  const { id: keyId } = await context.params;

  if (!(await deleteAccountApiKey(user.id, keyId))) {
    return withRateLimitHeaders(notFoundRefusal('API key not found or not owned by the current user.'), caller.rateLimit);
  }

  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      message: 'API key successfully deleted.',
    }),
    caller.rateLimit
  );
}

function parseWebhookUpdates(
  body: Record<string, unknown>,
  updates: ApiKeyUpdateOptions
): string | null {
  if (body.webhookUrl !== undefined) {
    if (typeof body.webhookUrl !== 'string') {
      return 'webhookUrl must be a string.';
    }
    updates.webhookUrl = body.webhookUrl.trim();
    if (updates.webhookUrl) {
      const urlCheck = validateWebhookUrl(updates.webhookUrl);
      if (!urlCheck.valid) {
        return urlCheck.error!;
      }
    }
  }

  if (body.webhookSecret !== undefined) {
    if (typeof body.webhookSecret !== 'string') {
      return 'webhookSecret must be a string.';
    }
    updates.webhookSecret = body.webhookSecret.trim();
    if (updates.webhookSecret.length > MAX_WEBHOOK_SECRET_LENGTH) {
      return `webhookSecret must be at most ${MAX_WEBHOOK_SECRET_LENGTH} characters long.`;
    }
  }

  return null;
}

function parseAccessUpdates(
  body: Record<string, unknown>,
  updates: ApiKeyUpdateOptions
): string | null {
  if (body.allowedIps !== undefined) {
    if (!Array.isArray(body.allowedIps)) {
      return 'allowedIps must be an array of strings.';
    }
    const listError = allowedIpsListError(body.allowedIps);
    if (listError) return listError;
    updates.allowedIps = body.allowedIps.map((ip) => ip.trim());
  }

  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
      return 'scopes must be a non-empty array of valid scopes.';
    }
    const valid = new Set<ApiKeyScope>([...ASSIGNABLE_API_KEY_SCOPES, '*']);
    for (const s of body.scopes) {
      if (typeof s !== 'string' || !valid.has(s as ApiKeyScope)) {
        return `Invalid scope '${String(s)}'. Valid scopes are: ${[...ASSIGNABLE_API_KEY_SCOPES, '*'].join(', ')}.`;
      }
    }
    updates.scopes = [...new Set(body.scopes as ApiKeyScope[])];
    updates.scopeVersion = 2;
  }

  return null;
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const caller = await resolveDashboardCaller(req, { action: 'update API keys', adminKey: true });
  if ('refused' in caller) return caller.refused;
  const { user } = caller;
  const { id: keyId } = await context.params;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const updates: ApiKeyUpdateOptions = {};

  const reply = (res: NextResponse) => withRateLimitHeaders(res, caller.rateLimit);

  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return reply(refusal(400, 'invalid_key_settings', 'name must be a non-empty string.'));
    }
    updates.name = body.name.trim();
    if (updates.name.length > MAX_KEY_NAME_LENGTH) {
      return reply(refusal(400, 'invalid_key_settings', `name must be at most ${MAX_KEY_NAME_LENGTH} characters long.`));
    }
  }

  const accessError = parseAccessUpdates(body, updates);
  if (accessError) {
    return reply(refusal(400, 'invalid_key_settings', accessError));
  }

  const webhookError = parseWebhookUpdates(body, updates);
  if (webhookError) {
    return reply(refusal(400, 'invalid_key_settings', webhookError));
  }

  if (body.expiresAt !== undefined) {
    if (typeof body.expiresAt !== 'number' || !Number.isFinite(body.expiresAt) || body.expiresAt <= Date.now()) {
      return reply(refusal(400, 'invalid_key_settings', 'expiresAt must be a timestamp in the future.'));
    }
    updates.expiresAt = body.expiresAt;
  }

  let updatedKey;
  try {
    updatedKey = await redisKeyStore.updateApiKey(user.id, keyId, updates);
  } catch (err: unknown) {
    if (err instanceof InvalidWebhookConfigError) {
      return reply(refusal(400, 'invalid_key_settings', err.message));
    }
    if (err instanceof ApiKeyConflictError) {
      return reply(refusal(409, undefined, err.message));
    }
    throw err;
  }
  if (!updatedKey) {
    return reply(notFoundRefusal('API key not found, inactive, or not owned by the current user.'));
  }
  // A cleared address leaves no rotated secret behind to sign for the next address set on the key.
  if (updates.webhookUrl === '') await getWebhookSecretStore().deleteSecretRecord(user.id, keyId);

  return reply(
    NextResponse.json({
      success: true,
      key: toPublicApiKey(updatedKey),
      message: 'API key successfully updated.',
    })
  );
}
