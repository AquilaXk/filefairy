import { NextRequest, NextResponse } from 'next/server';
import { dashboardRefusal as refusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { serverFault } from '@/lib/api/problem-details';
import { respondOnce } from '@/lib/api/with-idempotency';
import type { DashboardRefusalCode } from '@/lib/refusal-codes';
import { listAccountApiKeys } from '@/lib/api-keys/account-keys';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { ASSIGNABLE_API_KEY_SCOPES, ApiKeyLimitError, ApiKeyScope, MAX_ACTIVE_API_KEYS } from '@/lib/api-keys/types';
import { toPublicApiKey } from '@/lib/api-keys/public-views';
import { TERMS_VERSION, termsRefusal, termsRefusalText } from '@/lib/legal/documents';
import { resolveEffectiveWebhook } from '@/lib/security/ssrf';
import { MAX_KEY_NAME_LENGTH, allowedIpsListError } from '@/lib/api/field-limits';

export const dynamic = 'force-dynamic';

const MANAGE_KEYS = { action: 'manage API keys', adminKey: true };
const HTTP_CONFLICT = 409;
const KEY_LIMIT_MESSAGE = `An account holds at most ${MAX_ACTIVE_API_KEYS} active API keys. Delete a key you no longer use, then create a new one.`;

export async function GET(req: NextRequest) {
  const auth = await resolveDashboardCaller(req, MANAGE_KEYS);
  if ('refused' in auth) return auth.refused;

  const keys = await listAccountApiKeys(auth.user.id);
  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      keys: keys.map(toPublicApiKey),
    }),
    auth.rateLimit
  );
}

interface ParsedKeyPayload {
  keyName: string;
  allowedIps?: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  expiresAt?: number;
  scopes?: ApiKeyScope[];
  sandbox?: boolean;
  error?: string;
}

function parseKeyScopes(rawScopes: unknown): { scopes: ApiKeyScope[] } | { error: string } {
  if (rawScopes === undefined) return { scopes: ['convert:read'] };
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    return { error: 'scopes must be a non-empty array of valid scopes or omitted.' };
  }
  const valid = new Set<ApiKeyScope>([...ASSIGNABLE_API_KEY_SCOPES, '*']);
  for (const s of rawScopes) {
    if (typeof s !== 'string' || !valid.has(s as ApiKeyScope)) {
      return { error: `Invalid scope '${String(s)}'. Valid scopes are: ${[...ASSIGNABLE_API_KEY_SCOPES, '*'].join(', ')}.` };
    }
  }
  return { scopes: [...new Set(rawScopes as ApiKeyScope[])] };
}

function parseKeyCreationPayload(body: Record<string, unknown> | null | undefined): ParsedKeyPayload {
  const payload = body ?? {};
  const keyName = (typeof payload.name === 'string' && payload.name.trim()) || 'Production API Key';
  if (keyName.length > MAX_KEY_NAME_LENGTH) {
    return { keyName, error: `name must be at most ${MAX_KEY_NAME_LENGTH} characters long.` };
  }

  let allowedIps: string[] | undefined;
  if (payload.allowedIps !== undefined) {
    if (!Array.isArray(payload.allowedIps)) {
      return { keyName, error: 'allowedIps must be an array of IP addresses or CIDR blocks.' };
    }
    const allowedIpsError = allowedIpsListError(payload.allowedIps);
    if (allowedIpsError) return { keyName, error: allowedIpsError };
    allowedIps = payload.allowedIps.map((ip) => ip.trim());
  }

  if (payload.webhookUrl !== undefined && typeof payload.webhookUrl !== 'string') {
    return { keyName, error: 'webhookUrl must be a string.' };
  }
  if (payload.webhookSecret !== undefined && typeof payload.webhookSecret !== 'string') {
    return { keyName, error: 'webhookSecret must be a string.' };
  }
  const rawWebhookUrl = typeof payload.webhookUrl === 'string' && payload.webhookUrl.trim() ? payload.webhookUrl.trim() : undefined;
  const rawWebhookSecret = typeof payload.webhookSecret === 'string' && payload.webhookSecret.trim() ? payload.webhookSecret.trim() : undefined;
  const resolvedWebhook = resolveEffectiveWebhook(rawWebhookUrl, rawWebhookSecret, undefined, undefined);
  if (resolvedWebhook.error) {
    return { keyName, error: resolvedWebhook.error };
  }
  const { webhookUrl, webhookSecret } = resolvedWebhook;

  let expiresAt: number | undefined;
  if (payload.expiresAt !== undefined) {
    if (typeof payload.expiresAt !== 'number' || !Number.isFinite(payload.expiresAt)) {
      return { keyName, error: 'expiresAt must be a finite Unix timestamp in milliseconds.' };
    }
    if (payload.expiresAt <= Date.now()) {
      return { keyName, error: 'expiresAt must be a timestamp in the future.' };
    }
    expiresAt = payload.expiresAt;
  }

  const parsedScopes = parseKeyScopes(payload.scopes);
  if ('error' in parsedScopes) return { keyName, error: parsedScopes.error };

  let sandbox = false;
  if (payload.sandbox !== undefined) {
    if (typeof payload.sandbox !== 'boolean') {
      return { keyName, error: 'sandbox must be a boolean.' };
    }
    sandbox = payload.sandbox;
  }

  return { keyName, allowedIps, webhookUrl, webhookSecret, expiresAt, scopes: parsedScopes.scopes, sandbox };
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/keys';
  const auth = await resolveDashboardCaller(req, MANAGE_KEYS);
  if ('refused' in auth) return auth.refused;

  try {
    const body = await req.json().catch(() => ({}));
    const response = await respondOnce(
      req,
      auth.user.id,
      instanceUri,
      async () => {
        const termsRefused = termsRefusal(body?.acceptedTermsVersion);
        if (termsRefused) return refusal(400, termsRefused, termsRefusalText(termsRefused));
        const parsed = parseKeyCreationPayload(body);
        if (parsed.error) return refusal(400, 'invalid_key_settings', parsed.error);

        const result = await redisKeyStore.generateApiKey(auth.user.id, parsed.keyName, {
          allowedIps: parsed.allowedIps,
          webhookUrl: parsed.webhookUrl,
          webhookSecret: parsed.webhookSecret,
          scopes: parsed.scopes,
          scopeVersion: 2,
          expiresAt: parsed.expiresAt,
          acceptedTermsVersion: TERMS_VERSION,
          maxActiveKeys: MAX_ACTIVE_API_KEYS,
          sandbox: parsed.sandbox,
        });

        return NextResponse.json({
          success: true,
          key: toPublicApiKey(result.key),
          secretKey: result.secretKey,
          warning: 'Please copy your API key now. You will not be able to see it again.',
        });
      },
      { parsedBody: body, afterFailedRecord: 'keep-lock' }
    );
    return withRateLimitHeaders(response, auth.rateLimit);
  } catch (err: unknown) {
    if (err instanceof ApiKeyLimitError) {
      return withRateLimitHeaders(refusal(HTTP_CONFLICT, 'key_limit_reached', KEY_LIMIT_MESSAGE), auth.rateLimit);
    }
    return withRateLimitHeaders(
      serverFault<DashboardRefusalCode>('keys', err, 'Failed to generate API key.', 'key_create_failed'),
      auth.rateLimit
    );
  }
}

