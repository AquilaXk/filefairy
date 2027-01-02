import { NextRequest, NextResponse } from 'next/server';
import { readJsonObject } from '@/lib/api/json-body';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import {
  authRateLimitRefusal,
  checkLoginRateLimit,
  consumePasskeyAuthRateLimit,
  recordFailedLogin,
  resetLoginAttempts,
  resolveAuthClientIp,
} from '@/lib/auth/login-rate-limiter';
import { consumePasskeyChallenge, findPasskeyById, recordPasskeyUse } from '@/lib/auth/passkey-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { createSessionCookie, createSessionToken } from '@/lib/auth/session';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { createTwoFactorChallengeToken } from '@/lib/auth/two-factor-challenge';
import {
  decodeBase64UrlBounded,
  MAX_CREDENTIAL_ID_BYTES,
  MIN_CREDENTIAL_ID_BYTES,
  verifyPasskeyAssertion,
  WebAuthnVerificationError,
} from '@/lib/auth/webauthn';
import { createLogger } from '@/lib/logger';
import type { AuthErrorCode } from '@/lib/refusal-codes';

const log = createLogger('api/auth/passkeys/login/verify');
const refusal = codedRefusal<AuthErrorCode>;
const MAX_USER_HANDLE_BYTES = 128;

export const dynamic = 'force-dynamic';

interface AssertionCredentialInput {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle?: string;
}

function parseAssertionCredential(body: Record<string, unknown>): AssertionCredentialInput | null {
  const credential = body.credential;
  if (typeof credential !== 'object' || credential === null || Array.isArray(credential)) return null;
  const credObj = credential as Record<string, unknown>;
  const response = credObj.response;
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return null;
  const resObj = response as Record<string, unknown>;

  let credentialId = '';
  if (typeof credObj.id === 'string' && credObj.id.length > 0) {
    credentialId = credObj.id;
  } else if (typeof credObj.rawId === 'string' && credObj.rawId.length > 0) {
    credentialId = credObj.rawId;
  }
  const clientDataJSON = typeof resObj.clientDataJSON === 'string' ? resObj.clientDataJSON : '';
  const authenticatorData = typeof resObj.authenticatorData === 'string' ? resObj.authenticatorData : '';
  const signature = typeof resObj.signature === 'string' ? resObj.signature : '';

  if (!credentialId || !clientDataJSON || !authenticatorData || !signature) return null;

  return {
    credentialId,
    clientDataJSON,
    authenticatorData,
    signature,
    userHandle: typeof resObj.userHandle === 'string' && resObj.userHandle.length > 0 ? resObj.userHandle : undefined,
  };
}

function matchesUserHandle(userHandle: string | undefined, expectedUserId: string): boolean {
  if (!userHandle) return true;
  try {
    const decoded = decodeBase64UrlBounded(userHandle, 'userHandle', MAX_USER_HANDLE_BYTES).toString('utf8');
    return decoded === expectedUserId;
  } catch {
    return false;
  }
}

/** Verifies a WebAuthn passkey assertion, enforces counter rollback protection, and issues a session cookie. */
export async function POST(req: NextRequest) {
  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');

  const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
  const assertionInput = parseAssertionCredential(body);
  if (!challengeId || !assertionInput) {
    return refusal(400, 'missing_fields', 'challengeId and credential assertion response are required.');
  }

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  try {
    const routeLimit = await consumePasskeyAuthRateLimit('verify', clientIp);
    if (!routeLimit.allowed) {
      return authRateLimitRefusal(
        routeLimit.retryAfterSeconds,
        `Too many passkey sign-in attempts. Please try again in ${routeLimit.retryAfterSeconds} seconds.`
      );
    }

    const challenge = await consumePasskeyChallenge(challengeId);
    if (!challenge || challenge.kind !== 'login') {
      return refusal(401, 'invalid_token', 'Passkey sign-in challenge is invalid or expired.');
    }

    try {
      decodeBase64UrlBounded(
        assertionInput.credentialId,
        'credentialId',
        MAX_CREDENTIAL_ID_BYTES,
        MIN_CREDENTIAL_ID_BYTES
      );
    } catch {
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }

    const passkey = await findPasskeyById(assertionInput.credentialId);
    if (!passkey) {
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }
    if (challenge.userId && challenge.userId !== passkey.userId) {
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }
    if (!matchesUserHandle(assertionInput.userHandle, passkey.userId)) {
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }

    const userRecord = await redisUserStore.findById(passkey.userId);
    if (!userRecord) {
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }
    if (typeof userRecord.suspendedAt === 'number') {
      return codedRefusal(403, undefined, 'Forbidden: account is suspended.');
    }

    const loginLimit = await checkLoginRateLimit(clientIp, userRecord.email);
    if (!loginLimit.allowed) {
      return authRateLimitRefusal(
        loginLimit.retryAfterSeconds,
        `Too many failed login attempts. Please try again in ${loginLimit.retryAfterSeconds} seconds.`
      );
    }

    let verified;
    try {
      verified = verifyPasskeyAssertion({
        clientDataJSON: assertionInput.clientDataJSON,
        authenticatorData: assertionInput.authenticatorData,
        signature: assertionInput.signature,
        storedPublicKeyCose: passkey.publicKeyCose,
        storedCounter: passkey.counter,
        expectedChallenge: challenge.challenge,
        expectedOrigin: challenge.origin,
        expectedRpId: challenge.rpId,
      });
    } catch (err) {
      await recordFailedLogin(clientIp, userRecord.email);
      if (err instanceof WebAuthnVerificationError && err.message.includes('rollback')) {
        log.warn('auth_audit', { event: 'passkey.counter_rollback', userId: userRecord.id });
      }
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }

    const recorded = await recordPasskeyUse(passkey.id, userRecord.id, verified.newCounter);
    if (recorded === 'counter_rollback') {
      await recordFailedLogin(clientIp, userRecord.email);
      log.warn('auth_audit', { event: 'passkey.counter_rollback', userId: userRecord.id });
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }
    if (recorded !== 'ok') {
      return refusal(401, 'invalid_credentials', 'Passkey verification failed.');
    }

    await resetLoginAttempts(userRecord.email);

    // Single-factor passkey assertions (UV=false) must still pass the account's TOTP 2FA gate when 2FA is enabled.
    if (userRecord.twoFactorEnabled && userRecord.twoFactorSecret && !verified.userVerified) {
      const challengeToken = createTwoFactorChallengeToken(userRecord);
      log.info('auth_audit', { event: 'passkey.signin.2fa_challenge', userId: userRecord.id });
      return NextResponse.json(
        {
          success: true,
          requiresTwoFactor: true,
          twoFactorRequired: true,
          challengeToken,
        },
        { headers: { 'Cache-Control': 'private, no-store' } }
      );
    }

    const user = await redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(userRecord));
    const token = createSessionToken(user);
    const response = NextResponse.json({ success: true, user }, { headers: { 'Cache-Control': 'private, no-store' } });
    response.headers.set('Set-Cookie', createSessionCookie(token));

    log.info('auth_audit', { event: 'passkey.signin', userId: userRecord.id });
    return response;
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/passkeys/login/verify', err, 'Passkey sign-in failed on the server.');
  }
}
