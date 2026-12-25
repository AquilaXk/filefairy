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
import { createSessionCookie, createSessionToken, isSessionRevoked } from '@/lib/auth/session';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { unsealTotpSecret, verifyTotpCode } from '@/lib/auth/totp';
import {
  clearTwoFactorChallengeCookie,
  readTwoFactorChallengeCookie,
  TWO_FACTOR_CHALLENGE_TTL_SECONDS,
} from '@/lib/auth/two-factor-challenge';
import type { AuthErrorCode } from '@/lib/refusal-codes';
import type { SessionPayload } from '@/lib/auth/types';

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<AuthErrorCode>;

/** Completes a sign-in that answered `requiresTwoFactor`: checks the code and issues the session cookie. */
export async function POST(req: NextRequest) {
  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');
  const bodyChallengeToken = typeof body.challengeToken === 'string' ? body.challengeToken : '';
  const cookieChallengeToken = readTwoFactorChallengeCookie(req);
  const challengeToken = bodyChallengeToken || cookieChallengeToken;
  const hasChallengeCookie = Boolean(cookieChallengeToken);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!challengeToken || !code) {
    return refusal(400, 'missing_fields', 'A sign-in challenge and a 6-digit code are required.');
  }

  const invalidChallengeRefusal = (): NextResponse => {
    const res = refusal(401, 'invalid_token', 'The sign-in challenge is not valid or has expired. Sign in again.');
    if (hasChallengeCookie) res.headers.append('Set-Cookie', clearTwoFactorChallengeCookie());
    return res;
  };

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  const payload = verifyJwt<SessionPayload>(challengeToken, {
    issuer: DEFAULT_JWT_ISSUER,
    audience: DEFAULT_JWT_AUDIENCE,
  });
  if (!payload?.sub || !payload.jti || payload.purpose !== 'two_factor' || typeof payload.sessionVersionAtChallenge !== 'number') {
    return invalidChallengeRefusal();
  }

  try {
    if (await isSessionRevoked(payload.jti)) {
      return invalidChallengeRefusal();
    }
    const record = await redisUserStore.findById(payload.sub);
    if (!record || typeof record.suspendedAt === 'number') {
      return invalidChallengeRefusal();
    }
    if (!record.twoFactorEnabled || !record.twoFactorSecret) {
      return invalidChallengeRefusal();
    }
    const liveVersion = Math.max(record.sessionVersion ?? 1, await redisUserStore.getSessionVersion(record.id));
    if (payload.sessionVersionAtChallenge < liveVersion) {
      return invalidChallengeRefusal();
    }

    const rateLimit = await checkLoginRateLimit(clientIp, record.email);
    if (!rateLimit.allowed) {
      return authRateLimitRefusal(
        rateLimit.retryAfterSeconds,
        `Too many failed attempts. Please try again in ${rateLimit.retryAfterSeconds} seconds.`
      );
    }
    const plainSecret = unsealTotpSecret(record.twoFactorSecret, record.id);
    const verification = verifyTotpCode(plainSecret, code);
    if (!verification.valid || typeof verification.step !== 'number') {
      await recordFailedLogin(clientIp, record.email);
      return refusal(401, 'invalid_code', 'The verification code is incorrect.');
    }

    const remainingTtl =
      typeof payload.exp === 'number'
        ? Math.max(1, Math.min(TWO_FACTOR_CHALLENGE_TTL_SECONDS, payload.exp - Math.floor(Date.now() / 1000)))
        : TWO_FACTOR_CHALLENGE_TTL_SECONDS;
    const consumed = await redisUserStore.consumeTwoFactorChallenge(
      record.id,
      payload.jti,
      verification.step,
      payload.sessionVersionAtChallenge,
      remainingTtl
    );
    if (consumed === 'replayed_step') {
      await recordFailedLogin(clientIp, record.email);
      return refusal(401, 'invalid_code', 'The verification code is incorrect.');
    }
    if (consumed !== 'ok') {
      return invalidChallengeRefusal();
    }

    await resetLoginAttempts(record.email);
    const user = await redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(record));
    const token = createSessionToken(user);
    const response = NextResponse.json({ success: true, user });
    response.headers.append('Set-Cookie', createSessionCookie(token));
    if (hasChallengeCookie) {
      response.headers.append('Set-Cookie', clearTwoFactorChallengeCookie());
    }
    return response;
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/2fa/verify', err, 'Two-factor verification failed on the server.');
  }
}
