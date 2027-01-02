import { MAX_AVATAR_URL_LENGTH, MAX_DISPLAY_NAME_LENGTH } from '../api/field-limits';
import { isUserTier } from '../plan-limits';
import { isEmailVerified } from './email-verified';
import type { User, UserRecord, UserRecordUpdates } from './types';

export type TwoFactorChallengeConsumption = 'ok' | 'replayed_jti' | 'replayed_step' | 'invalid_state';
export type TotpStepConsumption = 'ok' | 'replayed_step' | 'invalid_state';

/** Validates and normalizes an email address to trimmed lowercase. */
export function normalizeUserEmail(email: string): string {
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new Error('Invalid email format: email must be a valid email string');
  }
  return email.toLowerCase().trim();
}

/** Refuses display names or avatar URLs exceeding `field-limits.ts` caps. */
export function assertUserTextLengths(fields: { name?: unknown; avatarUrl?: unknown }): void {
  if (typeof fields.name === 'string' && fields.name.trim().length > MAX_DISPLAY_NAME_LENGTH) {
    throw new Error(`Invalid name: name must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`);
  }
  if (typeof fields.avatarUrl === 'string' && fields.avatarUrl.length > MAX_AVATAR_URL_LENGTH) {
    throw new Error(`Invalid avatarUrl: avatarUrl must be at most ${MAX_AVATAR_URL_LENGTH} characters`);
  }
}

/** Strips JSON `null` optional fields into absent properties (`undefined`) after deserialization. */
export function normalizeOptionalUserFields(record: UserRecord): UserRecord {
  if (
    record.tierUntil !== null &&
    record.suspendedAt !== null &&
    record.suspendedReason !== null &&
    record.avatarUrl !== null &&
    record.acceptedTermsVersion !== null &&
    record.githubId !== null
  ) {
    return record;
  }
  const clean: Record<string, unknown> = { ...record };
  for (const [key, value] of Object.entries(clean)) {
    if (value === null) {
      delete clean[key];
    }
  }
  return clean as unknown as UserRecord;
}

/** Parses a serialized user record, returning null for missing or structurally invalid JSON. */
export function parseStoredUserRecord(raw: string | null): UserRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && typeof (parsed as UserRecord).id === 'string'
      ? (parsed as UserRecord)
      : null;
  } catch {
    return null;
  }
}

/** Resolves a user record's effective tier at `now`, downgrading expired or legacy tiers to `free`. */
export function resolveCurrentUserTier(record: UserRecord, now: number = Date.now()): UserRecord {
  const normalized = normalizeOptionalUserFields(record);
  if (!isUserTier(normalized.tier)) {
    return { ...normalized, tier: 'free' };
  }
  if (normalized.tierUntil === undefined || normalized.tier === 'free' || normalized.tierUntil > now) {
    return normalized;
  }
  return { ...normalized, tier: 'free' };
}

/** Strips sensitive authentication and lifecycle internal fields before returning a `User` view. */
export function sanitizeUserRecord(record: UserRecord): User {
  const {
    passwordHash: _passwordHash,
    salt: _salt,
    passwordIterations: _passwordIterations,
    githubId: _githubId,
    verifiedAt: _verifiedAt,
    purgingAt: _purgingAt,
    erasingAt: _erasingAt,
    twoFactorSecret: _twoFactorSecret,
    twoFactorPendingSecret: _twoFactorPendingSecret,
    twoFactorPendingAt: _twoFactorPendingAt,
    twoFactorLastUsedStep: _twoFactorLastUsedStep,
    unverifiedSince: _unverifiedSince,
    ...safeUser
  } = record;
  return safeUser;
}

/**
 * Pure transition for `updateUser`, mirroring `UPDATE_USER_LUA_SCRIPT`:
 * - Refuses confirming email (`emailVerified: true`) once `purgingAt` is stamped.
 * - Deletes fields explicitly set to `null`, applies defined fields, and preserves the monotonic `sessionVersion`.
 */
export function applyUserRecordUpdates(
  existing: UserRecord,
  updates: UserRecordUpdates,
  liveSessionVersion: number | undefined,
  now: number = Date.now()
): UserRecord | null {
  if (existing.purgingAt !== undefined && updates.emailVerified === true) {
    return null;
  }
  const nextRecord: Record<string, unknown> = {
    ...existing,
    updatedAt: now,
  };
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) {
      delete nextRecord[key];
    } else if (value !== undefined) {
      nextRecord[key] = value;
    }
  }
  const updated = nextRecord as unknown as UserRecord;
  if (liveSessionVersion !== undefined && (updated.sessionVersion ?? 1) < liveSessionVersion) {
    updated.sessionVersion = liveSessionVersion;
  }
  return updated;
}

/**
 * Pure transition for `changeEmail`, mirroring `CHANGE_EMAIL_LUA_SCRIPT`:
 * updates `email`, resets `emailVerified` to `false`, clears `verifiedAt`, and stamps `unverifiedSince` / `updatedAt`.
 */
export function applyUserEmailChange(
  existing: UserRecord,
  normalizedEmail: string,
  now: number = Date.now()
): UserRecord {
  const next: UserRecord = {
    ...existing,
    email: normalizedEmail,
    emailVerified: false,
    unverifiedSince: now,
    updatedAt: now,
  };
  delete next.verifiedAt;
  return next;
}

/** Whether `record` is unverified and its unverified age is at or before `createdBefore`. */
export function isEligibleForUnverifiedPurge(record: UserRecord, createdBefore: number): boolean {
  if (isEmailVerified(record)) return false;
  return Math.max(record.createdAt, record.unverifiedSince ?? 0) <= createdBefore;
}

/**
 * Pure transition for `claimUnverifiedForPurge`, mirroring `CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT`:
 * returns the claimed record (idempotently preserving an existing `purgingAt`), or null if ineligible.
 */
export function claimUserRecordForPurge(
  record: UserRecord,
  createdBefore: number,
  now: number = Date.now()
): UserRecord | null {
  if (!isEligibleForUnverifiedPurge(record, createdBefore)) return null;
  return { ...record, purgingAt: record.purgingAt ?? now };
}

/**
 * Pure transition for `consumeTwoFactorChallenge`, mirroring `CONSUME_TWO_FACTOR_CHALLENGE_LUA_SCRIPT`.
 */
export function evaluateTwoFactorChallengeConsumption(
  record: UserRecord | undefined,
  params: {
    jtiAlreadyRevoked: boolean;
    step: number;
    sessionVersionAtChallenge: number;
    liveSessionVersion?: number;
    now?: number;
  }
): { outcome: TwoFactorChallengeConsumption; nextRecord?: UserRecord } {
  if (params.jtiAlreadyRevoked) {
    return { outcome: 'replayed_jti' };
  }
  if (!record || typeof record.suspendedAt === 'number' || !record.twoFactorEnabled || !record.twoFactorSecret) {
    return { outcome: 'invalid_state' };
  }
  const currentVersion = Math.max(record.sessionVersion ?? 1, params.liveSessionVersion ?? 1);
  if (params.sessionVersionAtChallenge < currentVersion) {
    return { outcome: 'invalid_state' };
  }
  if (record.twoFactorLastUsedStep !== undefined && params.step <= record.twoFactorLastUsedStep) {
    return { outcome: 'replayed_step' };
  }
  const now = params.now ?? Date.now();
  return {
    outcome: 'ok',
    nextRecord: {
      ...record,
      twoFactorLastUsedStep: params.step,
      sessionVersion: currentVersion,
      updatedAt: now,
    },
  };
}

/**
 * Pure transition for `consumeTotpStep`, mirroring `CONSUME_TOTP_STEP_LUA_SCRIPT`.
 */
export function evaluateTotpStepConsumption(
  record: UserRecord | undefined,
  step: number,
  now: number = Date.now()
): { outcome: TotpStepConsumption; nextRecord?: UserRecord } {
  if (!record || typeof record.suspendedAt === 'number' || !record.twoFactorEnabled || !record.twoFactorSecret) {
    return { outcome: 'invalid_state' };
  }
  if (record.twoFactorLastUsedStep !== undefined && step <= record.twoFactorLastUsedStep) {
    return { outcome: 'replayed_step' };
  }
  return {
    outcome: 'ok',
    nextRecord: {
      ...record,
      twoFactorLastUsedStep: step,
      updatedAt: now,
    },
  };
}

/** Computes the next monotonic session version from stored record and live counter floors. */
export function computeNextSessionVersion(recordVersion?: number, liveVersion?: number): number {
  return Math.max(recordVersion ?? 1, liveVersion ?? 1) + 1;
}
