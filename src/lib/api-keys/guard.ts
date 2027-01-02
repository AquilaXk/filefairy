import { extractQuotaAllowance, redisKeyStore } from './redis-key-store';
import { unlimitedQuotaUsage, type QuotaAllowance } from './quota-window';
import { isPricingEnabled } from '../billing/config';
import { parseStrictIntEnv } from '../config/env-parse';
import {
  freeActivityReservationId,
  parseFreeActivityReservationId,
  RESERVATION_LEASE,
} from './reservation-ledger';
import { chargeOptionsOf } from './conversion-charge';
import { leaseToHandedOffWork, markUnknownHandOffError, RECOVERY_UNKNOWN, renewLease, RESERVATION_ENGINE, type Recovery, type ReservedUnit } from './hand-off';
import { QueueUnavailableError } from '../types';
import type { TokenBucketOptions } from './redis-key-store';
import { API_KEY_BURST_LIMITS, isUserTier, type QuotaPeriod } from '../plan-limits';
import { getSessionFromRequest } from '../auth/session';
import { AuthStoreUnavailableError } from '../auth/store-unavailable';
import { anonymousUserId, isAnonymousUserId, isUnattributedAnonymous } from '../auth/anonymous-identity';
import { countsAsAnonymousForConversions } from '../auth/email-verified';
import type { User } from '../auth/types';
import type { ApiKey, ApiKeyScope, QuotaUsage } from './types';
import { webhookDispatcher } from './webhook-dispatcher';
import { extractClientIp } from './ip-utils';
import { CLIENT_IP_CONFIG_RETRY_AFTER_SECONDS, ClientIpConfigError, ClientIpError, rateLimitKey } from '@/lib/security/client-ip';
import { RATE_LIMITED_PROBLEM_TYPE, SANDBOX_ROUTE_NOT_ALLOWED_PROBLEM_TYPE } from '../api/problem-details';
import {
  checkRequestRegion,
  REGION_MISMATCH_CODE,
  REGION_MISMATCH_PROBLEM_TYPE,
  regionResponseHeaders,
} from '../api/region';
import { observeLegacyScopeFallback } from '../metrics/instruments';
import { HTTP_SERVICE_UNAVAILABLE, HTTP_TOO_MANY_REQUESTS, QUOTA_EXCEEDED_PROBLEM_TYPE, SERVICE_UNAVAILABLE_PROBLEM_TYPE } from '../refusal-codes';
import { extractApiKeySecret } from './extract-secret';
import { createLogger } from '../logger';

const log = createLogger('api-keys/guard');

export { extractApiKeySecret, extractClientIp };

export interface ApiAuthResult {
  authorized: boolean;
  user?: User;
  apiKey?: ApiKey;
  authMethod?: 'api_key' | 'session';
  error?: string;
  status?: number;
  reservationId?: string;
  remaining?: number;
  /** Seconds the caller should wait before retrying; set on burst rate limit (429) rejections. */
  retryAfterSeconds?: number;
  /** RFC 9457 problem type for the rejection when it differs from the status default (burst limit). */
  problemType?: string;
  /** Optional machine-readable error code when rejecting (for example `sandbox_route_not_allowed`). */
  code?: string;
  /** Quota usage snapshot when resolved during auth/quota verification, for consistent `RateLimit-*` response headers. */
  rateLimit?: QuotaUsage;
  /** True when authenticated with a sandbox (`ff_sandbox_...`) API key. */
  sandbox?: boolean;
  /** True when a pre-v2 API key (`scopeVersion === undefined`) was accepted via deprecated `legacyScopeFallback`. */
  legacyScopeFallbackUsed?: boolean;
  /** Extra response headers emitted by the auth/region guard (e.g. `Warning: 299 ...`, `X-FileFairy-Region`). */
  responseHeaders?: Record<string, string>;
  /** Extra RFC 9457 extension fields when rejecting (e.g. `availableRegions` on `region_mismatch`). */
  problemExtensions?: Record<string, unknown>;
}

/** HTTP Warning header emitted when a legacy pre-v2 API key falls back to `convert:read` / `convert:write`. */
export const LEGACY_SCOPE_FALLBACK_WARNING =
  '299 - "Deprecated API key scope fallback; migrate key to granular scopes"';

export const SANDBOX_HOURLY_RATE_LIMIT = {
  capacity: 60,
  refillRate: 60 / 3600,
  ttlSeconds: 3600,
} as const satisfies TokenBucketOptions;

interface AccessScopeOptions {
  requiredScope?: string;
  scope?: string;
  /** Deprecated fallback scope (`convert:read` / `convert:write`) honored only for pre-v2 keys (`scopeVersion === undefined`). */
  legacyScopeFallback?: ApiKeyScope;
  allowAnonymous?: boolean;
  /** Whether sandbox (`ff_sandbox_...`) API keys may access this endpoint (defaults to false, fail closed). */
  allowSandbox?: boolean;
}

export type ValidateApiAccessOptions = AccessScopeOptions & {
  /** Credits to reserve (1 when absent; 0 for a request that costs none, such as a link import, which a used-up day does not refuse). */
  requiredUnits?: number;
};

const WILDCARD_SCOPE = '*';
const HTTP_BAD_REQUEST = 400;
const QUOTA_ENGINE_OFFLINE = 'Service Unavailable: distributed quota engine is temporarily offline';

/** The words of the English refusal for each quota period. */
export const PERIOD_WORDS: Readonly<Record<QuotaPeriod, { adjective: string; unit: string; resets: string; now: string }>> = {
  day: { adjective: 'Daily', unit: 'day', resets: 'It resets at midnight UTC.', now: 'today' },
  month: { adjective: 'Monthly', unit: 'month', resets: 'It resets when the billing period renews.', now: 'this month' },
};

/**
 * The refusal text of a caller whose credits are used up: the allowance of its window (`ANONYMOUS_DAILY_LIMIT` without an account,
 * the 10 of the free plan, the credits of a subscription), the period it is counted in, and when it resets. A window that is a
 * subscription's period also says that no package credits are left, since those are spent after it.
 */
function creditsExceeded(usage: QuotaUsage): string {
  const words = PERIOD_WORDS[usage.period];
  const packages = usage.period === 'month' ? ' No package credits are left.' : '';
  return `${words.adjective} credit quota exceeded (${usage.dailyLimit} credits per ${words.unit}).${packages} ${words.resets}`;
}

type BurstLimit = Required<Pick<TokenBucketOptions, 'capacity' | 'refillRate'>>;

export { API_KEY_BURST_LIMITS };

const ANONYMOUS_BURST_CAPACITY_DEFAULT = 10;
const ANONYMOUS_BURST_REFILL_RATE_DEFAULT = 1;
const ANONYMOUS_BURST_MAX = 2_147_483_647;

function readPositiveIntEnv(name: string, fallback: number, min: number = 1): number {
  try {
    return parseStrictIntEnv(process.env, name, { min, max: ANONYMOUS_BURST_MAX, fallback });
  } catch (error: unknown) {
    throw new ClientIpConfigError(error instanceof Error ? error.message : `${name} must be an integer >= ${min}.`);
  }
}

export function getAnonymousBurstLimit(): BurstLimit {
  return {
    capacity: readPositiveIntEnv('ANONYMOUS_BURST_CAPACITY', ANONYMOUS_BURST_CAPACITY_DEFAULT, 1),
    refillRate: readPositiveIntEnv('ANONYMOUS_BURST_REFILL_RATE', ANONYMOUS_BURST_REFILL_RATE_DEFAULT, 0),
  };
}

// The unattributed identity is every anonymous caller whose address cannot be trusted, so its bucket is sized
// for site-wide traffic like the edge middleware's shared bucket (600 burst, 100/s), not for one client.
const UNATTRIBUTED_BURST_CAPACITY_DEFAULT = 600;
const UNATTRIBUTED_BURST_REFILL_RATE_DEFAULT = 100;

/** Shared anonymous burst limits for the `unattributed` identity (env: ANONYMOUS_UNATTRIBUTED_BURST_*). */
export function getUnattributedBurstLimit(): BurstLimit {
  return {
    capacity: readPositiveIntEnv('ANONYMOUS_UNATTRIBUTED_BURST_CAPACITY', UNATTRIBUTED_BURST_CAPACITY_DEFAULT),
    refillRate: readPositiveIntEnv('ANONYMOUS_UNATTRIBUTED_BURST_REFILL_RATE', UNATTRIBUTED_BURST_REFILL_RATE_DEFAULT),
  };
}

const API_KEY_RATE_LIMIT_PREFIX = 'apikey:';
const MIN_RETRY_AFTER_SECONDS = 1;
const MS_PER_SECOND = 1000;

function toRetryAfterSeconds(retryAfterMs: number): number {
  return Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(retryAfterMs / MS_PER_SECOND));
}

/**
 * Builds the extra response headers for a failed authorization result
 * (`Retry-After` when a burst rate limit rejected the request, and `X-FileFairy-Region` when configured).
 */
export function authErrorHeaders(
  auth: Pick<ApiAuthResult, 'retryAfterSeconds' | 'responseHeaders'>
): Record<string, string> {
  const headers: Record<string, string> = {
    ...regionResponseHeaders(),
    ...(auth.responseHeaders ?? {}),
  };
  if (auth.retryAfterSeconds !== undefined) {
    headers['Retry-After'] = String(auth.retryAfterSeconds);
  }
  return headers;
}

/**
 * Builds response headers produced by authentication/guard evaluation on an authorized request
 * (`Warning: 299 ...` on legacy scope fallback, and `X-FileFairy-Region` when configured).
 */
export function authResponseHeaders(
  auth: Pick<ApiAuthResult, 'legacyScopeFallbackUsed' | 'responseHeaders'>
): Record<string, string> {
  const headers: Record<string, string> = {
    ...regionResponseHeaders(),
    ...(auth.responseHeaders ?? {}),
  };
  if (auth.legacyScopeFallbackUsed) {
    headers.Warning = LEGACY_SCOPE_FALLBACK_WARNING;
  }
  return headers;
}

/** Applies guard response headers (such as legacy scope fallback `Warning` and `X-FileFairy-Region`) without overwriting existing headers. */
export function applyAuthResponseHeaders<T extends Response>(
  response: T,
  auth: Pick<ApiAuthResult, 'legacyScopeFallbackUsed' | 'responseHeaders'> | undefined
): T {
  if (!auth) return response;
  for (const [key, value] of Object.entries(authResponseHeaders(auth))) {
    if (!response.headers.has(key)) {
      response.headers.set(key, value);
    }
  }
  return response;
}

/**
 * Validates whether an API key's granted scopes satisfy the required permission scope.
 * Only an exact match, the root wildcard ('*'), or a same-namespace wildcard
 * (e.g. 'convert:*' for 'convert:write') is accepted; there are no cross-namespace aliases.
 */
export function isScopeAllowed(grantedScopes?: string[], requiredScope?: string): boolean {
  if (!requiredScope) return true;
  // An explicit empty scope list grants NO access (least privilege).
  if (Array.isArray(grantedScopes) && grantedScopes.length === 0) return false;
  // Legacy keys created before scopes existed carry undefined scopes; they keep full access for backward compatibility.
  if (grantedScopes === undefined) return true;
  if (grantedScopes.includes(WILDCARD_SCOPE)) return true;
  if (grantedScopes.includes(requiredScope)) return true;

  const colonIndex = requiredScope.indexOf(':');
  if (colonIndex > 0) {
    const namespaceWildcard = `${requiredScope.substring(0, colonIndex)}:${WILDCARD_SCOPE}`;
    return grantedScopes.includes(namespaceWildcard);
  }

  return false;
}

function checkPreExpiryNotification(key: ApiKey): void {
  if (!key.expiresAt || key.expiresAt <= Date.now() || !key.webhookUrl) {
    return;
  }
  const timeUntilExpiry = key.expiresAt - Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  if (timeUntilExpiry <= sevenDaysMs) {
    const oneDayMs = 24 * 60 * 60 * 1000;
    if (key.lastExpiryNotifiedAt && Date.now() - key.lastExpiryNotifiedAt < oneDayMs) {
      return;
    }
    key.lastExpiryNotifiedAt = Date.now();
    redisKeyStore.markKeyExpiryNotified(key.id, key.lastExpiryNotifiedAt);
    const expiryPayload = {
      keyId: key.id,
      keyName: key.name,
      prefix: key.prefix,
      expiresAt: key.expiresAt,
      daysRemaining: Math.max(1, Math.ceil(timeUntilExpiry / (24 * 60 * 60 * 1000))),
    };
    webhookDispatcher.enqueueDelivery(
      key.webhookUrl,
      'key.expiring_soon',
      expiryPayload,
      key.webhookSecret || '',
      { ownerUserId: key.userId, ownerKeyId: key.id }
    ).catch(() => {});
    void import('../webhooks/dispatch')
      .then(({ fanOutWebhookEventToSubscriptions }) =>
        fanOutWebhookEventToSubscriptions({
          ownerUserId: key.userId,
          event: 'key.expiring_soon',
          data: expiryPayload,
          sourceId: `key:${key.id}`,
        })
      )
      .catch(() => undefined);
  }
}

interface QuotaCheck {
  allowed: boolean;
  error?: string;
  reservationId?: string;
  remaining?: number;
  serviceUnavailable?: boolean;
  usage?: QuotaUsage;
}

/** Why the quota of a caller could not be reserved: the quota store is offline (503), or the conversions of the day are used up (429). */
type QuotaRefusal = Required<Pick<ApiAuthResult, 'error' | 'status' | 'problemType'>> & Pick<ApiAuthResult, 'remaining' | 'rateLimit'>;

/** The refusal of `userId` for a quota check that did not allow it. */
function quotaRefusal(quota: QuotaCheck, userId: string): QuotaRefusal {
  const anonymous = isAnonymousUserId(userId);
  if (quota.serviceUnavailable) {
    return {
      error: anonymous ? QUOTA_ENGINE_OFFLINE : quota.error || 'Service Unavailable',
      status: HTTP_SERVICE_UNAVAILABLE,
      remaining: 0,
      problemType: SERVICE_UNAVAILABLE_PROBLEM_TYPE,
    };
  }
  return {
    error: quota.error ?? '',
    status: HTTP_TOO_MANY_REQUESTS,
    remaining: quota.remaining,
    problemType: QUOTA_EXCEEDED_PROBLEM_TYPE,
    ...(quota.usage ? { rateLimit: quota.usage } : {}),
  };
}

async function checkQuotaAndReserve(
  userId: string,
  need: number,
  allowance?: QuotaAllowance,
  cachedUsage?: QuotaUsage
): Promise<QuotaCheck> {
  if (!isPricingEnabled()) {
    const usage = cachedUsage ?? unlimitedQuotaUsage();
    return { allowed: true, remaining: usage.remaining, usage };
  }
  if (need > 0) {
    const reservation = await redisKeyStore.reserveQuota(userId, need, allowance);
    if (!reservation.allowed) {
      if (reservation.serviceUnavailable) {
        return {
          allowed: false,
          error: reservation.error || 'Service Unavailable: distributed quota engine is temporarily offline',
          remaining: 0,
          serviceUnavailable: true,
        };
      }
      // The store that just refused can fail before it says what the window holds: the refusal is then the offline one.
      const usage = cachedUsage ?? (await redisKeyStore.getQuotaUsage(userId).catch(() => undefined));
      if (!usage) return { allowed: false, error: QUOTA_ENGINE_OFFLINE, remaining: 0, serviceUnavailable: true };
      return {
        allowed: false,
        error: creditsExceeded(usage),
        remaining: reservation.remaining,
        usage,
      };
    }
    return {
      allowed: true,
      reservationId: reservation.reservationId,
      remaining: reservation.remaining,
    };
  }

  // Zero-unit check (reads/downloads/status inspections, link imports) - non-consuming, must not lock out user
  try {
    const quota = await redisKeyStore.getQuotaUsage(userId);
    return {
      allowed: true,
      remaining: quota.remaining,
      usage: quota,
    };
  } catch {
    return {
      allowed: false,
      error: 'Service Unavailable: distributed quota engine is temporarily offline',
      remaining: 0,
      serviceUnavailable: true,
    };
  }
}

interface VerifyKeyAccessParams {
  request: Request;
  apiKeySecret: string;
  need: number;
  allowAnonymous: boolean;
  requiredScope?: string;
  legacyScopeFallback?: ApiKeyScope;
  clientIp?: string;
  allowSandbox?: boolean;
}

async function enforceApiKeyRateLimit(
  user: User,
  apiKey: ApiKey,
  isSandbox: boolean
): Promise<ApiAuthResult | null> {
  const effectiveTier = isUserTier(user.tier) ? user.tier : 'free';
  const rateCheck = isSandbox
    ? await redisKeyStore.checkTokenBucketRateLimit(`sandbox_user:${user.id}`, SANDBOX_HOURLY_RATE_LIMIT)
    : await redisKeyStore.checkTokenBucketRateLimit(
        `${API_KEY_RATE_LIMIT_PREFIX}${apiKey.id}`,
        API_KEY_BURST_LIMITS[effectiveTier]
      );
  if (rateCheck.allowed) return null;
  const sandboxFlag = isSandbox ? { sandbox: true } : {};
  if (rateCheck.serviceUnavailable) {
    return {
      authorized: false,
      user,
      apiKey,
      ...sandboxFlag,
      error: rateCheck.error || 'Service Unavailable: distributed rate limit engine is temporarily offline',
      status: 503,
      retryAfterSeconds: 5,
      problemType: SERVICE_UNAVAILABLE_PROBLEM_TYPE,
    };
  }
  return {
    authorized: false,
    user,
    apiKey,
    ...sandboxFlag,
    error: isSandbox
      ? 'Rate limit exceeded: too many sandbox requests for this account. Retry after the delay in the Retry-After header.'
      : 'Rate limit exceeded: too many requests for this API key. Retry after the delay in the Retry-After header.',
    status: 429,
    retryAfterSeconds: toRetryAfterSeconds(rateCheck.retryAfterMs),
    problemType: RATE_LIMITED_PROBLEM_TYPE,
  };
}

async function verifyKeyAccess({
  request,
  apiKeySecret,
  need,
  allowAnonymous,
  requiredScope,
  legacyScopeFallback,
  clientIp,
  allowSandbox = false,
}: VerifyKeyAccessParams): Promise<ApiAuthResult> {
  const verification = await redisKeyStore.verifyApiKey(apiKeySecret, clientIp);
  if (verification.serviceUnavailable) return storeUnavailable(verification.error);
  if (!verification.valid || !verification.user || !verification.key) {
    const isIpDenied = verification.error?.includes('IP');
    return {
      authorized: false,
      error: verification.error || 'Invalid or non-existent API key provided',
      status: isIpDenied ? 403 : 401,
    };
  }

  if (typeof verification.user.suspendedAt === 'number') {
    return {
      authorized: false,
      user: verification.user,
      apiKey: verification.key,
      error: 'Forbidden: account is suspended.',
      status: 403,
    };
  }

  // Enforce Key Expiration
  if (verification.key.expiresAt && Date.now() > verification.key.expiresAt) {
    return {
      authorized: false,
      error: 'API key has expired.',
      status: 401,
    };
  }

  // Pre-expiry notification check (within 7 days of expiration, throttled to 24h)
  checkPreExpiryNotification(verification.key);

  // Scope enforcement (strict least-privilege for scopeVersion 2; deprecated fallback for pre-v2 keys)
  let legacyScopeFallbackUsed = false;
  if (requiredScope && !isScopeAllowed(verification.key.scopes, requiredScope)) {
    const canFallback =
      verification.key.scopeVersion === undefined &&
      legacyScopeFallback !== undefined &&
      isScopeAllowed(verification.key.scopes, legacyScopeFallback);
    if (canFallback) {
      legacyScopeFallbackUsed = true;
      observeLegacyScopeFallback(requiredScope);
    } else {
      return {
        authorized: false,
        user: verification.user,
        apiKey: verification.key,
        error: `Forbidden: API key lacks required scope '${requiredScope}'`,
        status: 403,
      };
    }
  }

  const isSandbox = Boolean(verification.key.sandbox);
  if (isSandbox && !allowSandbox) {
    return {
      authorized: false,
      user: verification.user,
      apiKey: verification.key,
      sandbox: true,
      error: 'Forbidden: sandbox API keys are not allowed on this route.',
      status: 403,
      code: 'sandbox_route_not_allowed',
      problemType: SANDBOX_ROUTE_NOT_ALLOWED_PROBLEM_TYPE,
    };
  }
  const rateLimitRefusal = await enforceApiKeyRateLimit(verification.user, verification.key, isSandbox);
  if (rateLimitRefusal) return rateLimitRefusal;

  const unconfirmed = await accessOfUnconfirmedAccount(request, verification.user, need, allowAnonymous);
  if (unconfirmed) return unconfirmed;

  const quota = await checkQuotaAndReserve(verification.user.id, isSandbox ? 0 : need);
  if (!quota.allowed) {
    return { authorized: false, user: verification.user, apiKey: verification.key, ...quotaRefusal(quota, verification.user.id) };
  }

  const responseHeaders: Record<string, string> = {
    ...regionResponseHeaders(),
    ...(legacyScopeFallbackUsed ? { Warning: LEGACY_SCOPE_FALLBACK_WARNING } : {}),
  };

  return {
    authorized: true,
    user: verification.user,
    apiKey: verification.key,
    authMethod: 'api_key',
    sandbox: isSandbox,
    ...(legacyScopeFallbackUsed ? { legacyScopeFallbackUsed: true } : {}),
    ...(Object.keys(responseHeaders).length > 0 ? { responseHeaders } : {}),
    ...(isSandbox ? {} : { reservationId: quota.reservationId }),
    remaining: quota.remaining,
    ...(quota.usage ? { rateLimit: quota.usage } : {}),
  };
}

const STORE_UNAVAILABLE_MESSAGE = 'Service Unavailable: the account store is temporarily unavailable';

/** The refusal of a request whose key or session the account store could not check: 503 with Retry-After, never an acceptance. */
function storeUnavailable(error = STORE_UNAVAILABLE_MESSAGE, retryAfterSeconds = 5): ApiAuthResult {
  return { authorized: false, error, status: HTTP_SERVICE_UNAVAILABLE, retryAfterSeconds, problemType: SERVICE_UNAVAILABLE_PROBLEM_TYPE };
}

const CLIENT_IP_CONFIG_ERROR_MESSAGE = 'Server misconfiguration: client IP trust settings are invalid.';
const CLIENT_IP_INVALID_ERROR_MESSAGE = 'Bad Request: malformed client address in forwarding headers.';

/**
 * Resolves the client identity through the shared trusted-proxy resolver. A malformed forwarding chain
 * becomes a 400 rejection and invalid trust configuration a 503 (with Retry-After), so no request is ever attributed by guess.
 */
function resolveClientIpForAuth(request: Request): { clientIp: string } | { rejection: ApiAuthResult } {
  try {
    return { clientIp: extractClientIp(request) };
  } catch (error) {
    if (!(error instanceof ClientIpError)) throw error;
    const malformed = error.status === HTTP_BAD_REQUEST;
    return {
      rejection: {
        authorized: false,
        error: malformed ? CLIENT_IP_INVALID_ERROR_MESSAGE : CLIENT_IP_CONFIG_ERROR_MESSAGE,
        status: error.status,
        ...(malformed ? {} : { retryAfterSeconds: CLIENT_IP_CONFIG_RETRY_AFTER_SECONDS }),
      },
    };
  }
}

function buildAnonymousUser(id: string): User {
  return {
    id,
    email: 'anonymous@filefairy.local',
    name: 'Anonymous Client',
    tier: 'free',
    provider: 'email',
    createdAt: 0,
    updatedAt: 0,
  };
}

async function verifyAnonymousAccess(clientIp: string, need: number): Promise<ApiAuthResult> {
  // Anonymous burst and daily quota buckets: IPv6 clients share their /64.
  const anonBucket = rateLimitKey(clientIp);
  const anonIdentifier = `rate:anon:${anonBucket}`;
  const anonUserId = anonymousUserId(anonBucket);
  const unattributed = isUnattributedAnonymous(anonUserId);

  // 1. Enforce IP burst rate limit (the shared unattributed identity gets site-wide sizing)
  let burstLimit: BurstLimit;
  try {
    burstLimit = unattributed ? getUnattributedBurstLimit() : getAnonymousBurstLimit();
  } catch (error) {
    if (!(error instanceof ClientIpConfigError)) throw error;
    // A malformed limit is a deployment fault: refuse like invalid trust configuration, without echoing the value.
    log.error(`[guard] ${error.message}`);
    return {
      authorized: false,
      error: CLIENT_IP_CONFIG_ERROR_MESSAGE,
      status: error.status,
      retryAfterSeconds: CLIENT_IP_CONFIG_RETRY_AFTER_SECONDS,
    };
  }
  const burst = await redisKeyStore.checkTokenBucketRateLimit(anonIdentifier, burstLimit);
  if (!burst.allowed) {
    if (burst.serviceUnavailable) {
      return {
        authorized: false,
        error: 'Service Unavailable: distributed rate limit engine is temporarily offline',
        status: 503,
        problemType: SERVICE_UNAVAILABLE_PROBLEM_TYPE,
      };
    }
    return {
      authorized: false,
      error: 'Rate limit exceeded: too many requests from this IP address. Retry after the delay in the Retry-After header.',
      status: 429,
      retryAfterSeconds: toRetryAfterSeconds(burst.retryAfterMs),
      problemType: RATE_LIMITED_PROBLEM_TYPE,
    };
  }

  // 2. Check anonymous daily quota
  if (unattributed) {
    // No daily quota for the shared identity: it would let a single client exhaust it for every caller
    // (docs/client-ip-trust.md, item 5). Only the shared burst limiter above applies until TRUSTED_PROXIES is declared.
    return { authorized: true, user: buildAnonymousUser(anonUserId), authMethod: 'session' };
  }
  const quota = await checkQuotaAndReserve(anonUserId, need);
  if (!quota.allowed) return { authorized: false, ...quotaRefusal(quota, anonUserId) };

  return {
    authorized: true,
    user: buildAnonymousUser(anonUserId),
    authMethod: 'session',
    reservationId: quota.reservationId,
    remaining: quota.remaining,
    ...(quota.usage ? { rateLimit: quota.usage } : {}),
  };
}

const UNCONFIRMED_ADDRESS_MESSAGE = 'Confirm your email address to use this: open the link in the mail we sent, or ask for a new link on your dashboard.';

/**
 * The access of an account whose address was never confirmed (`countsAsAnonymousForConversions`), or undefined for any other
 * account. A route open to anonymous callers answers as for an anonymous visitor of the same address bucket, whatever it
 * needs, so what the route reserves afterwards is the visitor's allowance and not one of the account; a route that is not
 * open to them refuses the account when it asks for a conversion here, and lets it through when it asks for none. A route
 * that asks for none and reserves its conversions later (the REST routes) is stopped by `reserveConversionUnit`.
 */
async function accessOfUnconfirmedAccount(
  request: Request,
  user: User,
  need: number,
  allowAnonymous: boolean
): Promise<ApiAuthResult | undefined> {
  if (!isPricingEnabled()) return undefined;
  if (!countsAsAnonymousForConversions(user)) return undefined;
  if (allowAnonymous) {
    const resolved = resolveClientIpForAuth(request);
    if ('rejection' in resolved) return resolved.rejection;
    return verifyAnonymousAccess(resolved.clientIp, need);
  }
  if (need > 0) return { authorized: false, user, error: UNCONFIRMED_ADDRESS_MESSAGE, status: 403 };
  return undefined;
}

/**
 * Validates programmatic REST API requests using either API Key header or User session.
 * Supports 2-phase quota transactions (reserve), anonymous IP protection, and granular scope verification.
 */
export async function validateApiAccess(
  request: Request,
  optionsOrUnits: number | ValidateApiAccessOptions = 1,
  legacyScope?: string
): Promise<ApiAuthResult> {
  try {
    return await authenticateRequest(request, optionsOrUnits, legacyScope);
  } catch (error) {
    if (error instanceof AuthStoreUnavailableError) return storeUnavailable(undefined, error.retryAfterSeconds);
    throw error;
  }
}

async function authenticateRequest(
  request: Request,
  optionsOrUnits: number | ValidateApiAccessOptions,
  legacyScope?: string
): Promise<ApiAuthResult> {
  const regionCheck = checkRequestRegion(request);
  if (!regionCheck.ok) {
    return {
      authorized: false,
      status: 422,
      error: regionCheck.detail,
      code: REGION_MISMATCH_CODE,
      problemType: REGION_MISMATCH_PROBLEM_TYPE,
      problemExtensions: {
        code: REGION_MISMATCH_CODE,
        availableRegions: regionCheck.availableRegions,
      },
      responseHeaders: regionResponseHeaders(),
    };
  }

  let need: number = 1;
  let requiredScope: string | undefined = legacyScope;
  let legacyScopeFallback: ApiKeyScope | undefined;
  let allowAnonymous = false;
  let allowSandbox = false;

  if (typeof optionsOrUnits === 'number') {
    need = optionsOrUnits;
  } else if (typeof optionsOrUnits === 'object' && optionsOrUnits !== null) {
    need = optionsOrUnits.requiredUnits ?? 1;
    requiredScope = optionsOrUnits.requiredScope || optionsOrUnits.scope || legacyScope;
    legacyScopeFallback = optionsOrUnits.legacyScopeFallback;
    allowAnonymous = Boolean(optionsOrUnits.allowAnonymous);
    allowSandbox = Boolean(optionsOrUnits.allowSandbox);
  }

  const apiKeySecret = extractApiKeySecret(request);
  if (apiKeySecret) {
    const resolved = resolveClientIpForAuth(request);
    if ('rejection' in resolved) return resolved.rejection;
    return verifyKeyAccess({
      request,
      apiKeySecret,
      need,
      allowAnonymous,
      requiredScope,
      legacyScopeFallback,
      clientIp: resolved.clientIp,
      allowSandbox,
    });
  }

  const sessionUser = await getSessionFromRequest(request);
  if (sessionUser) {
    const unconfirmed = await accessOfUnconfirmedAccount(request, sessionUser, need, allowAnonymous);
    if (unconfirmed) return unconfirmed;
    const quota = await checkQuotaAndReserve(sessionUser.id, need);
    if (!quota.allowed) return { authorized: false, user: sessionUser, ...quotaRefusal(quota, sessionUser.id) };
    const regionHeaders = regionResponseHeaders();
    return {
      authorized: true,
      user: sessionUser,
      authMethod: 'session',
      sandbox: false,
      ...(Object.keys(regionHeaders).length > 0 ? { responseHeaders: regionHeaders } : {}),
      reservationId: quota.reservationId,
      remaining: quota.remaining,
      ...(quota.usage ? { rateLimit: quota.usage } : {}),
    };
  }

  if (allowAnonymous) {
    const resolved = resolveClientIpForAuth(request);
    if ('rejection' in resolved) return resolved.rejection;
    return verifyAnonymousAccess(resolved.clientIp, need);
  }

  return {
    authorized: false,
    error: 'Authentication required. Please provide a valid Bearer API key or sign in.',
    status: 401,
  };
}

/**
 * Directly records quota usage against redisKeyStore.
 */
export async function recordUsage(userId: string, count: number = 1): Promise<{ allowed: boolean; remaining: number }> {
  return redisKeyStore.recordUsage(userId, count);
}

/**
 * Retrieves distributed quota usage for a user via redisKeyStore, or an unlimited snapshot when pricing is suspended.
 */
export async function getQuotaUsage(userId: string): Promise<QuotaUsage> {
  if (!isPricingEnabled()) return unlimitedQuotaUsage();
  return redisKeyStore.getQuotaUsage(userId);
}

/**
 * Why the conversions a request needs were refused, as data for the route layer to answer (`conversionRefusalResponse`):
 * the quota store is offline, the account's address is not confirmed so it has no allowance of its own (403), or the period
 * has fewer conversions left than the request needs. `usage` is the period's count
 * with `remaining` as the refusal found it.
 */
export type ConversionRefusal =
  | { reason: 'offline'; error: string }
  | { reason: 'unconfirmed'; error: string }
  | { reason: 'used-up'; error: string; usage: QuotaUsage; requiredUnits: number };

/** Conversion units of a caller, reserved after the request was authenticated with none; or why they were refused. */
export type ConversionUnit = { reserved: true; reservationId?: string } | { reserved: false; refusal: ConversionRefusal };

function creditsNeeded(units: number): string {
  return units === 1 ? '1 credit' : `${units} credits`;
}

/** The refusal of a request of `user` that needs `requiredUnits` conversions on a day with `usage.remaining` left. */
export function creditsUsedUp(user: User, usage: QuotaUsage, requiredUnits: number): ConversionRefusal {
  const allowance = creditsExceeded(usage);
  const left = Math.max(0, usage.remaining);
  const error = `${allowance} This request needs ${creditsNeeded(requiredUnits)} and ${left} ${left === 1 ? 'is' : 'are'} left ${PERIOD_WORDS[usage.period].now}.`;
  return { reason: 'used-up', error, usage: { ...usage, remaining: left }, requiredUnits };
}

/**
 * Reserves `units` conversion units for `user`, whose request was authenticated with none so that a repeat answered from
 * its idempotency key costs nothing, or a batch reserves only for the files it will convert. The shared identity of
 * requests no proxy attributes has no daily quota (docs/client-ip-trust.md, item 5), so it reserves nothing.
 *
 * Every conversion of every route is reserved here, so this is where an account whose address was never confirmed
 * (`countsAsAnonymousForConversions`) is kept off its own daily allowance, whatever route it came by and whatever the route
 * asked of `validateApiAccess` (a route that authenticates with no units, as the REST routes do, reserves only now). A route
 * open to visitors has turned such an account into the visitor of its address bucket before it gets here; one that is not
 * has no address to charge, so the account is refused with 403 until it confirms the address (docs/policy-decisions.md, entry 288).
 */
export async function reserveConversionUnit(
  user: User,
  units: number = 1,
  options?: { sandbox?: boolean; allowance?: QuotaAllowance; rateLimit?: QuotaUsage }
): Promise<ConversionUnit> {
  if (!isPricingEnabled()) {
    if (isUnattributedAnonymous(user.id) || options?.sandbox) return { reserved: true };
    return { reserved: true, reservationId: freeActivityReservationId(user.id) };
  }
  if (isUnattributedAnonymous(user.id)) return { reserved: true };
  if (!isAnonymousUserId(user.id) && countsAsAnonymousForConversions(user)) {
    return { reserved: false, refusal: { reason: 'unconfirmed', error: UNCONFIRMED_ADDRESS_MESSAGE } };
  }
  if (options?.sandbox) return { reserved: true };
  const allowance = options?.allowance ?? extractQuotaAllowance(options?.rateLimit);
  const quota = await checkQuotaAndReserve(user.id, units, allowance, options?.rateLimit);
  if (quota.allowed) return { reserved: true, reservationId: quota.reservationId };
  const offline = (): ConversionUnit => ({ reserved: false, refusal: { reason: 'offline', error: quotaRefusal({ allowed: false, serviceUnavailable: true }, user.id).error } });
  if (quota.serviceUnavailable) return offline();
  const usage = quota.usage ?? options?.rateLimit ?? (await redisKeyStore.getQuotaUsage(user.id).catch(() => undefined));
  if (!usage) return offline();
  return { reserved: false, refusal: creditsUsedUp(user, { ...usage, remaining: quota.remaining ?? 0 }, units) };
}

/**
 * Holds the rest of the cost of a conversion's class in a reservation that was made for one credit, because the request reserved before
 * it knew the formats: the cost minus the credit already held. Answers the refusal to send when the account cannot cover it, else undefined.
 */
export async function holdBaseCredits(unit: ReservedUnit, user: User, baseCredits: number): Promise<ConversionRefusal | undefined> {
  if (!isPricingEnabled()) return undefined;
  if (baseCredits <= 1) return undefined;
  const held = await unit.hold('class', baseCredits - 1);
  if (held.status === 'extended') return undefined;
  const offline: ConversionRefusal = { reason: 'offline', error: quotaRefusal({ allowed: false, serviceUnavailable: true }, user.id).error };
  // A reservation that is gone (its lease ended) is not an account without credits.
  if (held.status === 'no-reservation') return offline;
  const usage = await redisKeyStore.getQuotaUsage(user.id).catch(() => undefined);
  if (!usage) return offline;
  // What the extension could not hold, plus the credit the reservation holds already, is what the account has for this conversion.
  return creditsUsedUp(user, { ...usage, remaining: held.remaining + 1 }, baseCredits);
}

/** Starts handed-off work and runs `work.recover()` if the start throws after storing the job. */
async function startWithRecovery<W>(
  work: { start: (reservationId: string | undefined) => Promise<W>; recover: () => Promise<Recovery<W>> },
  reservationId: string | undefined,
  onSettled?: () => void
): Promise<W> {
  return work.start(reservationId).catch(async (error: unknown) => {
    const recovery = await work.recover().catch((lookupErr: unknown): Recovery<never> => {
      log.error(`[Guard] Work that may hold reservation ${reservationId ?? 'none'} could not be looked up:`, { error: lookupErr });
      return RECOVERY_UNKNOWN;
    });
    if (recovery.status === 'not-started') throw error;
    onSettled?.();
    if (recovery.status === 'unknown') {
      markUnknownHandOffError(error);
      throw error;
    }
    return recovery.work;
  });
}

const NO_RESERVATION: ReservedUnit = {
  commit: async () => undefined,
  settle: async () => undefined,
  hold: async () => ({ status: 'extended' }),
  handOff: (work) => startWithRecovery(work, undefined),
};

/** Renews the provisional lease of `reservationId` every heartbeat until stopped; a renewal that fails is logged by `renewLease`. */
function keepLeaseAlive(reservationId: string): () => void {
  const timer = setInterval(() => {
    renewLease(reservationId, RESERVATION_LEASE.provisionalMs).catch(() => undefined);
  }, RESERVATION_LEASE.heartbeatMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Runs `run` while `reservationId` is reserved, and gives the reservation back when `run` ends, by an answer or a throw,
 * unless `run` committed it or handed it off. Only a successful conversion is charged (docs/policy-decisions.md, entry 15),
 * so no early return of a route has to remember the reservation. While `run` holds the reservation its lease is renewed, so
 * the unit of a process that dies comes back when the lease ends. A hand-off starts nothing once the lease is lost: a renewal
 * just before the start is the proof that the reservation still counts, as a fencing token proves a lock. The reservation
 * keeps the provisional lease through the start, and takes the lease of handed-off work only once its work is known to be
 * stored, as a lease holder extends a lease after the work it covers is confirmed; a start whose outcome is unknown then
 * needs no further write to the store that failed.
 */
export async function withReservedUnit<T>(reservationId: string | undefined, run: (unit: ReservedUnit) => Promise<T>): Promise<T> {
  if (reservationId === undefined) return run(NO_RESERVATION);
  if (parseFreeActivityReservationId(reservationId)) {
    let settled = false;
    const freeUnit: ReservedUnit = {
      commit: async (charge) => {
        if (settled) return;
        settled = true;
        await redisKeyStore.commitQuota(reservationId, charge && chargeOptionsOf(charge));
      },
      settle: async (charge) => {
        if (settled) return;
        settled = true;
        await redisKeyStore.settleQuota(reservationId, charge.base, chargeOptionsOf(charge));
      },
      hold: async () => ({ status: 'extended' }),
      handOff: async (work) => {
        const started = await startWithRecovery(work, reservationId, () => {
          settled = true;
        });
        settled = true;
        return started;
      },
    };
    return run(freeUnit);
  }
  let held = true;
  const stopRenewing = keepLeaseAlive(reservationId);
  const release = (): boolean => {
    const wasHeld = held;
    held = false;
    stopRenewing();
    return wasHeld;
  };
  const unit: ReservedUnit = {
    commit: async (charge) => {
      if (release()) await redisKeyStore.commitQuota(reservationId, charge && chargeOptionsOf(charge));
    },
    settle: async (charge) => {
      if (release()) await redisKeyStore.settleQuota(reservationId, charge.base, chargeOptionsOf(charge));
    },
    hold: async (extensionId, credits) => (held ? redisKeyStore.extendQuota(reservationId, extensionId, credits) : { status: 'no-reservation' }),
    handOff: async (work) => {
      if (!held) return startWithRecovery(work, undefined);
      if (!(await renewLease(reservationId, RESERVATION_LEASE.provisionalMs))) {
        release();
        throw new QueueUnavailableError(RESERVATION_ENGINE, `the lease of reservation ${reservationId} ended before its work was queued`);
      }
      const started = await startWithRecovery(work, reservationId, release);
      release();
      await leaseToHandedOffWork(reservationId);
      return started;
    },
  };
  try {
    return await run(unit);
  } finally {
    if (release()) await redisKeyStore.rollbackQuota(reservationId);
  }
}
