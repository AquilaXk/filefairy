import { isIpAllowed } from './ip-utils';
import {
  hasGranularApiKeyScope,
  MAX_ACTIVE_API_KEYS,
  type ApiKey,
  type ApiKeyCreateOptions,
  type ApiKeyScope,
  type ApiKeyScopeVersion,
  type ApiKeyUpdateOptions,
} from './types';

export const DEFAULT_API_KEY_ROTATION_GRACE_SECONDS = 3600;
export const MAX_API_KEY_ROTATION_GRACE_SECONDS = 7 * 24 * 3600;

/** Validates and resolves the maximum active API keys allowed for an account. */
export function resolveMaxActiveKeys(options: Pick<ApiKeyCreateOptions, 'maxActiveKeys'>): number {
  if (options.maxActiveKeys === undefined) return MAX_ACTIVE_API_KEYS;
  if (!Number.isSafeInteger(options.maxActiveKeys) || options.maxActiveKeys < 1) {
    throw new RangeError('maxActiveKeys must be a positive safe integer.');
  }
  return options.maxActiveKeys;
}

/** Formats the AAD string binding an API key's encrypted webhook secret to `(userId, keyId)`. */
export function apiKeySecretAad(userId: string, keyId: string): string {
  return `apikey:${userId}:${keyId}`;
}

/** Clamps key rotation grace period to `[0, 7 days]` in seconds. */
export function clampRotationGraceSeconds(gracePeriodSeconds?: number): number {
  return Math.max(0, Math.min(gracePeriodSeconds ?? DEFAULT_API_KEY_ROTATION_GRACE_SECONDS, MAX_API_KEY_ROTATION_GRACE_SECONDS));
}

/** Resolves the stored `scopeVersion` for a newly created API key. */
export function resolveInitialScopeVersion(
  scopes: readonly ApiKeyScope[] | undefined,
  explicitVersion: ApiKeyScopeVersion | undefined
): ApiKeyScopeVersion | undefined {
  return explicitVersion ?? (hasGranularApiKeyScope(scopes) ? 2 : undefined);
}

/** Resolves the stored `scopeVersion` after applying an API key update. */
export function resolveUpdatedScopeVersion(
  currentVersion: ApiKeyScopeVersion | undefined,
  updates: Pick<ApiKeyUpdateOptions, 'scopes' | 'scopeVersion'>
): ApiKeyScopeVersion | undefined {
  if (updates.scopes !== undefined) {
    return updates.scopeVersion ?? 2;
  }
  if (updates.scopeVersion !== undefined) {
    return updates.scopeVersion;
  }
  return currentVersion;
}

/** Builds the canonical API key prefix and secret format for live vs sandbox keys. */
export function formatSecretKeyAndPrefix(rawHex: string, sandbox: boolean): { secretKey: string; prefix: string } {
  const secretKey = `${sandbox ? 'ff_sandbox_' : 'ec_live_'}${rawHex}`;
  const prefix = `${secretKey.substring(0, sandbox ? 15 : 12)}...`;
  return { secretKey, prefix };
}

export interface ApiKeyConstraintContext {
  matchedPreviousKey: boolean;
  clientIp?: string;
  now?: number;
}

/**
 * Single source of truth for API key verification constraints shared by in-memory `KeyStore`
 * and distributed `RedisKeyStore`:
 * 1. Active status (revocation check)
 * 2. Key expiration (`expiresAt`)
 * 3. Rotation grace window for previous key hash (`graceExpiresAt`)
 * 4. Client IP allowlist (`allowedIps`)
 */
export function validateApiKeyConstraints(
  key: Pick<ApiKey, 'status' | 'expiresAt' | 'graceExpiresAt' | 'allowedIps'>,
  context: ApiKeyConstraintContext
): string | null {
  const now = context.now ?? Date.now();
  if (key.status !== 'active') {
    return 'API key has been revoked';
  }
  if (key.expiresAt && now > key.expiresAt) {
    return 'API key has expired';
  }
  if (context.matchedPreviousKey && key.graceExpiresAt && now > key.graceExpiresAt) {
    return 'Previous API key has expired following key rotation';
  }
  if (key.allowedIps && key.allowedIps.length > 0 && context.clientIp && !isIpAllowed(context.clientIp, key.allowedIps)) {
    return 'Client IP address is not permitted by API key IP whitelist';
  }
  return null;
}

/** Returns true when a refreshed key snapshot differs in any security-relevant field from the cached copy. */
export function hasApiKeySnapshotChanged(existing: ApiKey | undefined, next: ApiKey): boolean {
  if (!existing) return true;
  return (
    existing.keyHash !== next.keyHash ||
    existing.previousKeyHash !== next.previousKeyHash ||
    existing.status !== next.status ||
    existing.webhookSecret !== next.webhookSecret ||
    existing.graceExpiresAt !== next.graceExpiresAt ||
    existing.scopeVersion !== next.scopeVersion
  );
}
