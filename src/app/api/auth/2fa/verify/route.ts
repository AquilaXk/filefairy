import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { readJsonObject } from '@/lib/api/json-body';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { DEFAULT_JWT_AUDIENCE, DEFAULT_JWT_ISSUER, verifyJwt } from '@/lib/auth/jwt';
import {
  authRateLimitRefusal,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts,
  resolveAuthClientIp,
} from '@/lib/auth/login-rate-limiter';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { createSessionCookie, createSessionToken, isSessionRevoked, revokeSession } from '@/lib/auth/session';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { verifyTotpCode } from '@/lib/auth/totp';
import type { AuthErrorCode } from '@/lib/refusal-codes';
import type { SessionPayload } from '@/lib/auth/types';

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<AuthErrorCode>;

/** Completes a sign-in that answered `requiresTwoFactor`: checks the code and issues the session cookie. */
export async function POST(req: NextRequest) {
  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');
  const challengeToken = typeof body.challengeToken === 'string' ? body.challengeToken : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!challengeToken || !code) {
    return refusal(400, 'missing_fields', 'A sign-in challenge and a 6-digit code are required.');
  }

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  const payload = verifyJwt<SessionPayload>(challengeToken, {
    issuer: DEFAULT_JWT_ISSUER,
    audience: DEFAULT_JWT_AUDIENCE,
  });
  if (!payload?.sub || !payload.jti || payload.purpose !== 'two_factor' || typeof payload.sessionVersionAtChallenge !== 'number') {
    return refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
  }

  try {
    if (await isSessionRevoked(payload.jti)) {
      return refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
    }
    const record = await redisUserStore.findById(payload.sub);
    if (!record || typeof record.suspendedAt === 'number') {
      return refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
    }
    if (!record.twoFactorEnabled || !record.twoFactorSecret) {
      return refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
    }
    const liveVersion = Math.max(record.sessionVersion ?? 1, await redisUserStore.getSessionVersion(record.id));
    if (payload.sessionVersionAtChallenge < liveVersion) {
      return refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
    }

    const rateLimit = await checkLoginRateLimit(clientIp, record.email);
    if (!rateLimit.allowed) {
      return authRateLimitRefusal(
        rateLimit.retryAfterSeconds,
        `Too many failed attempts. Please try again in ${rateLimit.retryAfterSeconds} seconds.`
      );
    }
    const verification = verifyTotpCode(record.twoFactorSecret, code);
    if (!verification.valid || typeof verification.step !== 'number' || verification.step <= (record.twoFactorLastUsedStep ?? Number.NEGATIVE_INFINITY)) {
      await recordFailedLogin(clientIp, record.email);
      return refusal(401, 'invalid_code', 'The verification code is incorrect.');
    }

    const accepted = await redisUserStore.updateUser(record.id, { twoFactorLastUsedStep: verification.step });
    if (!accepted) {
      return refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
    }
    await resetLoginAttempts(record.email);
    await revokeSession(payload.jti, 300);
    const user = await redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(record));
    const token = createSessionToken(user);
    const response = NextResponse.json({ success: true, user });
    response.headers.set('Set-Cookie', createSessionCookie(token));
    return response;
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/2fa/verify', err, 'Two-factor verification failed on the server.');
  }
}
