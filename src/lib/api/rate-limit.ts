import type { QuotaUsage } from '../api-keys/types';
import { applyRegionHeader } from './region';

const MIN_RETRY_AFTER_SECONDS = 1;

/** The `w` of `RateLimit-Policy`: a day, or the nominal month of 30 days (the reset header is the exact time left). */
const WINDOW_SECONDS = { day: 86_400, month: 2_592_000 } as const;

/**
 * Builds standard IETF Draft RateLimit headers (draft-ietf-httpapi-ratelimit-headers)
 * and legacy X-RateLimit headers for developer experience and cross-client compatibility.
 */
export function buildRateLimitHeaders(quota: QuotaUsage): Record<string, string> {
  if (quota.unlimited) return {};
  const now = Date.now();
  const resetDeltaSeconds = Math.max(0, Math.ceil((quota.resetAt - now) / 1000));
  // The credits the account can spend in the period: the window's allowance, the promotional credits and the package balance, which `remaining` counts too.
  const limitStr = Math.max(0, quota.dailyLimit + quota.promoCredits + quota.packageCredits).toString();
  const remainingStr = Math.max(0, quota.remaining).toString();
  const resetStr = resetDeltaSeconds.toString();
  const policyStr = `${limitStr};w=${WINDOW_SECONDS[quota.period]};comment="${quota.tier} ${quota.period === 'month' ? 'monthly' : 'daily'} credits"`;

  const headers: Record<string, string> = {
    'RateLimit': `limit=${limitStr}, remaining=${remainingStr}, reset=${resetStr}`,
    'RateLimit-Limit': limitStr,
    'RateLimit-Remaining': remainingStr,
    'RateLimit-Reset': resetStr,
    'RateLimit-Policy': policyStr,
    'X-RateLimit-Limit': limitStr,
    'X-RateLimit-Remaining': remainingStr,
    'X-RateLimit-Reset': resetStr,
  };

  // RFC 9110 Retry-After (delay-seconds) once the quota of the period is exhausted.
  if (quota.remaining <= 0) {
    headers['Retry-After'] = Math.max(MIN_RETRY_AFTER_SECONDS, resetDeltaSeconds).toString();
  }

  return headers;
}

/** Applies IETF `RateLimit-*`, `X-RateLimit-*`, optional extra headers (e.g. `Warning`), and `X-FileFairy-Region` onto an outgoing Response without overwriting an existing Retry-After. */
export function withRateLimitHeaders<T extends Response>(
  response: T,
  quota: QuotaUsage | undefined,
  extraHeaders?: Record<string, string>
): T {
  applyRegionHeader(response);
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (!response.headers.has(key)) {
        response.headers.set(key, value);
      }
    }
  }
  if (!quota) return response;
  for (const [key, value] of Object.entries(buildRateLimitHeaders(quota))) {
    if (key === 'Retry-After' && response.headers.has('Retry-After')) continue;
    response.headers.set(key, value);
  }
  return response;
}
