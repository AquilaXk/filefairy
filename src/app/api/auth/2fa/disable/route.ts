import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { readJsonObject } from '@/lib/api/json-body';
import { isPasswordAccount } from '@/lib/auth/account-mail';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { verifyCurrentPasswordForAction } from '@/lib/auth/reauth';
import {
  authRateLimitRefusal,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts,
  resolveAuthClientIp,
} from '@/lib/auth/login-rate-limiter';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { unsealTotpSecret, verifyTotpCode } from '@/lib/auth/totp';
import type { AuthErrorCode } from '@/lib/refusal-codes';

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<AuthErrorCode>;

/** Turns off two-factor authentication after the current password (or a valid code for an account without a password). */
export async function POST(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) return codedRefusal(401, undefined, 'Unauthorized: sign in to disable two-factor authentication.');

  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  try {
    const record = await redisUserStore.findById(session.user.id);
    if (!record) return codedRefusal(404, undefined, 'Account not found.');
    if (!record.twoFactorEnabled || !record.twoFactorSecret) {
      return refusal(400, 'two_factor_state', 'Two-factor authentication is not enabled.');
    }

    const rateLimit = await checkLoginRateLimit(clientIp, record.email);
    if (!rateLimit.allowed) {
      return authRateLimitRefusal(
        rateLimit.retryAfterSeconds,
        `Too many failed attempts. Please try again in ${rateLimit.retryAfterSeconds} seconds.`
      );
    }
    if (isPasswordAccount(record)) {
      if (!currentPassword) return refusal(400, 'missing_fields', 'Your current password is required.');
      const passwordDenied = await verifyCurrentPasswordForAction(record, currentPassword, clientIp, 'Too many failed attempts.');
      if (passwordDenied) return passwordDenied;
    } else {
      if (!code) return refusal(400, 'missing_fields', 'Enter the 6-digit code from your authenticator app.');
      const plainSecret = unsealTotpSecret(record.twoFactorSecret, record.id);
      const verification = verifyTotpCode(plainSecret, code);
      if (!verification.valid || typeof verification.step !== 'number') {
        await recordFailedLogin(clientIp, record.email);
        return refusal(401, 'invalid_code', 'The verification code is incorrect.');
      }
      const consumed = await redisUserStore.consumeTotpStep(record.id, verification.step);
      if (consumed !== 'ok') {
        await recordFailedLogin(clientIp, record.email);
        return refusal(401, 'invalid_code', 'The verification code is incorrect.');
      }
    }

    const updated = await redisUserStore.updateUser(record.id, {
      twoFactorEnabled: null,
      twoFactorSecret: null,
      twoFactorPendingSecret: null,
      twoFactorPendingAt: null,
      twoFactorLastUsedStep: null,
    });
    if (!updated) return codedRefusal(404, undefined, 'Account not found.');
    await resetLoginAttempts(record.email);
    return NextResponse.json({ success: true, enabled: false });
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/2fa/disable', err, 'Disabling two-factor authentication failed on the server.');
  }
}
