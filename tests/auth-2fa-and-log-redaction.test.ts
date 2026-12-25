import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as googleCallback } from '../src/app/api/auth/google/callback/route';
import { GET as googleUrl } from '../src/app/api/auth/google/url/route';
import { POST as login } from '../src/app/api/auth/login/route';
import { POST as setupTwoFactor } from '../src/app/api/auth/2fa/setup/route';
import { POST as enableTwoFactor } from '../src/app/api/auth/2fa/enable/route';
import { POST as verifyTwoFactor } from '../src/app/api/auth/2fa/verify/route';
import { POST as disableTwoFactor } from '../src/app/api/auth/2fa/disable/route';
import { POST as changeEmail } from '../src/app/api/auth/email-change/route';
import { POST as resendVerification } from '../src/app/api/auth/email-verification/resend/route';
import { POST as postCredentials } from '../src/app/api/v1/storage/credentials/route';
import { DELETE as deleteCredential } from '../src/app/api/v1/storage/credentials/[id]/route';
import { GET as listPresets } from '../src/app/api/v1/presets/route';
import { hashPassword } from '../src/lib/auth/crypto';
import { isEmailVerified } from '../src/lib/auth/email-verified';
import {
  EMAIL_CHANGE_MAX_PER_USER,
  resetLoginRateLimiterStore,
} from '../src/lib/auth/login-rate-limiter';
import * as accountMail from '../src/lib/auth/account-mail';
import { createOAuthSession, OAUTH_STATE_COOKIE_NAME } from '../src/lib/auth/oauth';
import {
  CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT,
  CONSUME_TOTP_STEP_LUA_SCRIPT,
  CONSUME_TWO_FACTOR_CHALLENGE_LUA_SCRIPT,
  redisUserStore,
} from '../src/lib/auth/redis-user-store';
import { createSessionToken, getSessionFromRequest, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { AccountHandoverNotAllowedError, handOverUnverifiedAccount } from '../src/lib/auth/standing-access';
import {
  generateTotpSecret,
  isEncryptedTotpSecret,
  sealTotpSecret,
  totpCode,
  TotpSecretSealError,
  unsealTotpSecret,
} from '../src/lib/auth/totp';
import { TWO_FACTOR_CHALLENGE_COOKIE_NAME } from '../src/lib/auth/two-factor-challenge';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '../src/lib/api/request-body-limit';
import { JSON_BODY_MAX_OPENERS } from '../src/lib/api/json-body-bounds';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { parseConfig, ConfigurationError } from '../src/lib/config';
import { captureServerLogs } from './helpers/log-capture';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { presetStore } from '../src/lib/presets';
import { formatSafeLogError } from '../src/lib/security/redact';
import { credentialsVault } from '../src/lib/storage';
import { jsonPost } from './helpers/auth-mail-fixtures';

const PASSWORD = 'correct horse battery staple';
const SANDBOX_GOOGLE_EMAIL = 'dev.sandbox@example.com';

async function createUser(
  options: {
    email?: string;
    name?: string;
    provider?: 'email' | 'google';
    emailVerified?: boolean;
  } = {}
) {
  const provider = options.provider ?? 'email';
  const hashed = provider === 'email' ? await hashPassword(PASSWORD) : null;
  return redisUserStore.createUser({
    email: options.email ?? `user_${crypto.randomBytes(4).toString('hex')}@fixture.test`,
    name: options.name ?? 'Fixture User',
    provider,
    ...(hashed ? { passwordHash: hashed.hash, salt: hashed.salt, passwordIterations: hashed.iterations } : {}),
    emailVerified: options.emailVerified ?? true,
  });
}

function sessionCookieHeader(record: Awaited<ReturnType<typeof createUser>>): string {
  return `${SESSION_COOKIE_NAME}=${createSessionToken(redisUserStore.sanitizeUser(record))}`;
}

async function signInWithGoogle(cookie = '', acceptedTermsVersion: string | null = TERMS_VERSION): Promise<Response> {
  const session = await createOAuthSession({ acceptedTermsVersion: acceptedTermsVersion ?? undefined });
  return googleCallback(
    new NextRequest(
      `http://localhost:3000/api/auth/google/callback?code=mock_code_${session.state}&state=${session.state}`,
      {
        headers: { cookie: `${OAUTH_STATE_COOKIE_NAME}=${session.state}${cookie ? `; ${cookie}` : ''}` },
      }
    )
  );
}

function findSetCookie(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`));
}

beforeEach(() => {
  redisUserStore.resetStore();
  redisKeyStore.resetStore();
  resetLoginRateLimiterStore();
  vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
});

afterEach(() => {
  redisUserStore.setRedisClient(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('P1-1: Google OAuth 2FA challenge enforcement', () => {
  it('withholds session cookie in google/callback when 2FA is enabled and completes sign-in via HttpOnly challenge cookie', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const googleUser = await createUser({ email: SANDBOX_GOOGLE_EMAIL, provider: 'google', emailVerified: true });
    const cookie = sessionCookieHeader(googleUser);

    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    expect(started.status).toBe(200);
    const { secret } = (await started.json()) as { secret: string };
    const enabled = await enableTwoFactor(
      jsonPost('/api/auth/2fa/enable', { code: totpCode(secret, baseNow) }, { cookie })
    );
    expect(enabled.status).toBe(200);

    // Advance one TOTP step and sign in via Google OAuth.
    nowSpy.mockReturnValue(baseNow + 30_000);
    const oauthRes = await signInWithGoogle();
    expect(oauthRes.status).toBe(307);
    expect(oauthRes.headers.get('location')).toBe('http://localhost:3000/auth?twoFactor=1');
    expect(findSetCookie(oauthRes, SESSION_COOKIE_NAME)).toBeUndefined();

    const challengeCookie = findSetCookie(oauthRes, TWO_FACTOR_CHALLENGE_COOKIE_NAME);
    expect(challengeCookie).toBeTruthy();
    expect(challengeCookie).toContain('HttpOnly');
    expect(challengeCookie).toContain('Path=/api/auth/2fa');
    expect(challengeCookie).toContain('SameSite=Lax');

    const challengeCookiePair = challengeCookie!.split(';')[0];

    // Wrong code fails without burning the challenge cookie.
    const wrong = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { code: '000000' }, { cookie: challengeCookiePair })
    );
    expect(wrong.status).toBe(401);
    expect((await wrong.json()).code).toBe('invalid_code');

    // Valid code with cookie-only challenge completes sign-in and clears the challenge cookie.
    const verified = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { code: totpCode(secret, baseNow + 30_000) }, { cookie: challengeCookiePair })
    );
    expect(verified.status).toBe(200);
    const issuedSession = findSetCookie(verified, SESSION_COOKIE_NAME);
    expect(issuedSession).toBeTruthy();
    const clearedChallenge = findSetCookie(verified, TWO_FACTOR_CHALLENGE_COOKIE_NAME);
    expect(clearedChallenge).toContain('Max-Age=0');

    const sessionUser = await getSessionFromRequest(
      new NextRequest('http://localhost/api/auth/me', { headers: { cookie: issuedSession!.split(';')[0] } })
    );
    expect(sessionUser?.id).toBe(googleUser.id);

    // Replaying the consumed challenge cookie even on a later TOTP step fails and clears the cookie.
    nowSpy.mockReturnValue(baseNow + 60_000);
    const replay = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { code: totpCode(secret, baseNow + 60_000) }, { cookie: challengeCookiePair })
    );
    expect(replay.status).toBe(401);
    expect((await replay.json()).code).toBe('invalid_token');
    expect(findSetCookie(replay, TWO_FACTOR_CHALLENGE_COOKIE_NAME)).toContain('Max-Age=0');
  });

  it('wipes squatter 2FA state during handOverUnverifiedAccount so the real owner is not locked out', async () => {
    const squatter = await createUser({ email: SANDBOX_GOOGLE_EMAIL, provider: 'email', emailVerified: false });
    const squatterCookie = sessionCookieHeader(squatter);
    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie: squatterCookie }));
    const { secret } = (await started.json()) as { secret: string };
    expect(
      (await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: totpCode(secret), currentPassword: PASSWORD }, { cookie: squatterCookie }))).status
    ).toBe(200);

    const oauthRes = await signInWithGoogle();
    expect(oauthRes.status).toBe(307);
    expect(oauthRes.headers.get('location')).toBe('http://localhost:3000/dashboard');
    expect(findSetCookie(oauthRes, SESSION_COOKIE_NAME)).toBeTruthy();
    const record = await redisUserStore.findById(squatter.id);
    expect(record?.twoFactorEnabled).toBeUndefined();
    expect(record?.twoFactorSecret).toBeUndefined();
  });
});

describe('P1-2: Email change rate limit, pre-reauth enumeration, Google reauth, and takeover prevention', () => {
  it('enforces password reauthentication BEFORE findByEmail so wrong passwords cannot enumerate existing accounts', async () => {
    const caller = await createUser({ name: 'Caller' });
    const target = await createUser({ name: 'Target' });
    const cookie = sessionCookieHeader(caller);

    const wrongPwOnTakenEmail = await changeEmail(
      jsonPost('/api/auth/email-change', { email: target.email, currentPassword: 'wrong-password' }, { cookie })
    );
    expect(wrongPwOnTakenEmail.status).toBe(401);
    expect((await wrongPwOnTakenEmail.json()).code).toBe('invalid_credentials');

    const missingPwOnTakenEmail = await changeEmail(
      jsonPost('/api/auth/email-change', { email: target.email }, { cookie })
    );
    expect(missingPwOnTakenEmail.status).toBe(400);
    expect((await missingPwOnTakenEmail.json()).code).toBe('missing_fields');
  });

  it('rate-limits /api/auth/email-change per account before checking findByEmail', async () => {
    const caller = await createUser({ name: 'RateLimited' });
    const target = await createUser({ name: 'Other' });
    const cookie = sessionCookieHeader(caller);

    for (let i = 0; i < EMAIL_CHANGE_MAX_PER_USER; i++) {
      const res = await changeEmail(
        jsonPost('/api/auth/email-change', { email: target.email, currentPassword: PASSWORD }, { cookie })
      );
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('email_in_use');
    }

    const throttled = await changeEmail(
      jsonPost('/api/auth/email-change', { email: `free_${iTag()}@fixture.test`, currentPassword: PASSWORD }, { cookie })
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).toBeTruthy();
  });

  it('prevents handOverUnverifiedAccount from taking over an established password account after an email change', async () => {
    const victim = await createUser({ email: 'victim@fixture.test', provider: 'email', emailVerified: true });
    const victimCookie = sessionCookieHeader(victim);
    const key = await redisKeyStore.generateApiKey(victim.id, 'victim key', { scopes: ['*'] });

    const swapped = await changeEmail(
      jsonPost('/api/auth/email-change', { email: SANDBOX_GOOGLE_EMAIL, currentPassword: PASSWORD }, { cookie: victimCookie })
    );
    expect(swapped.status).toBe(200);

    // An attacker signing in with Google for the unverified new address must NOT take over the victim account.
    const oauthRes = await signInWithGoogle();
    expect(oauthRes.status).toBe(307);
    expect(oauthRes.headers.get('location')).toContain('error=account_linking_required');
    expect(findSetCookie(oauthRes, SESSION_COOKIE_NAME)).toBeUndefined();

    const record = await redisUserStore.findById(victim.id);
    expect(record?.provider).toBe('email');
    expect(record?.passwordHash).toBeTruthy();
    expect((await redisKeyStore.verifyApiKey(key.secretKey)).valid).toBe(true);

    // Defense in depth: direct handover call is refused with AccountHandoverNotAllowedError.
    await expect(
      handOverUnverifiedAccount(victim.id, { acceptedTermsVersion: TERMS_VERSION })
    ).rejects.toBeInstanceOf(AccountHandoverNotAllowedError);
  });

  it('sends verification mail for Google+2FA email changes and blocks unauthenticated Google takeover until verified', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    vi.stubEnv('SMTP_HOST', 'smtp.example.test');
    vi.stubEnv('SMTP_USER', 'noreply@example.test');
    vi.stubEnv('SMTP_PASSWORD', 'smtp-app-secret');
    vi.stubEnv('APP_ORIGIN', 'https://convert.example.test');

    const queueMailSpy = vi.spyOn(accountMail, 'queueAccountMail').mockResolvedValue(undefined);
    const googleUser = await createUser({ email: 'owner@fixture.test', provider: 'google', emailVerified: true });
    const cookie = sessionCookieHeader(googleUser);

    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    const { secret } = (await started.json()) as { secret: string };
    expect((await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: totpCode(secret, baseNow) }, { cookie }))).status).toBe(200);

    nowSpy.mockReturnValue(baseNow + 30_000);
    const changed = await changeEmail(
      jsonPost('/api/auth/email-change', { email: SANDBOX_GOOGLE_EMAIL, code: totpCode(secret, baseNow + 30_000) }, { cookie })
    );
    expect(changed.status).toBe(200);
    const changePayload = (await changed.json()) as { success: boolean; verificationSent: boolean };
    expect(changePayload.verificationSent).toBe(true);
    expect(queueMailSpy).toHaveBeenCalledWith('verify', expect.objectContaining({ id: googleUser.id, email: SANDBOX_GOOGLE_EMAIL }), 'en');

    const updated = (await redisUserStore.findById(googleUser.id))!;
    expect(updated.emailVerified).toBe(false);
    expect(isEmailVerified(updated)).toBe(false);

    // An unauthenticated third party signing in with Google as SANDBOX_GOOGLE_EMAIL cannot enter the account.
    const unauthOAuth = await signInWithGoogle();
    expect(unauthOAuth.status).toBe(307);
    expect(unauthOAuth.headers.get('location')).toContain('error=account_linking_required');
    expect(findSetCookie(unauthOAuth, SESSION_COOKIE_NAME)).toBeUndefined();

    // Resending verification mail works for the Google account with an unverified changed email.
    queueMailSpy.mockClear();
    const resendRes = await resendVerification(jsonPost('/api/auth/email-verification/resend', {}, { cookie }));
    expect(resendRes.status).toBe(202);
    expect(queueMailSpy).toHaveBeenCalledTimes(1);
  });

  it('aligns CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT and in-memory claimUnverifiedForPurge on Google accounts with emailVerified false vs true/absent', async () => {
    const oldTs = 1_700_000_000_000;
    const cutoff = oldTs + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(oldTs);

    // Lua script structure must treat provider=="google" with emailVerified==false as claimable,
    // while keeping emailVerified==true and legacy absent emailVerified protected.
    expect(CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT).toContain(
      'if user["emailVerified"] == true or (user["provider"] == "google" and user["emailVerified"] ~= false) then'
    );

    const googleUnverified = await createUser({ email: 'g_unverified@fixture.test', provider: 'google', emailVerified: false });
    const googleVerified = await createUser({ email: 'g_verified@fixture.test', provider: 'google', emailVerified: true });
    const googleLegacy = await redisUserStore.createUser({
      email: 'g_legacy@fixture.test',
      name: 'Legacy Google',
      provider: 'google',
    });

    expect(isEmailVerified(googleUnverified)).toBe(false);
    expect(isEmailVerified(googleVerified)).toBe(true);
    expect(isEmailVerified(googleLegacy)).toBe(true);

    expect(await redisUserStore.claimUnverifiedForPurge(googleUnverified.id, cutoff)).toBe(true);
    expect(await redisUserStore.claimUnverifiedForPurge(googleVerified.id, cutoff)).toBe(false);
    expect(await redisUserStore.claimUnverifiedForPurge(googleLegacy.id, cutoff)).toBe(false);
  });
});

describe('P1-3: Encrypted TOTP secrets at rest and legacy plaintext compatibility', () => {
  it('seals TOTP secrets with AES-256-GCM bound to userId and fails closed on wrong userId or tampering', () => {
    const secret = generateTotpSecret();
    const sealedA = sealTotpSecret(secret, 'user-a');
    const sealedB = sealTotpSecret(secret, 'user-a');
    expect(isEncryptedTotpSecret(sealedA)).toBe(true);
    expect(sealedA).not.toBe(secret);
    expect(sealedA).not.toBe(sealedB); // unique random IV per seal
    expect(unsealTotpSecret(sealedA, 'user-a')).toBe(secret);

    // AAD mismatch rejects copying ciphertext to another account.
    expect(() => unsealTotpSecret(sealedA, 'user-b')).toThrow(TotpSecretSealError);

    // Tampered ciphertext fails GCM authentication.
    const parts = sealedA.split(':');
    parts[5] = Buffer.from('tampered-ciphertext').toString('base64');
    expect(() => unsealTotpSecret(parts.join(':'), 'user-a')).toThrow(TotpSecretSealError);
  });

  it('supports JWT_SECRET rotation via JWT_SECRET_PREVIOUS and fails closed in production without a sealing key', () => {
    const oldKey = 'old-jwt-secret-that-is-at-least-32-bytes-long';
    const newKey = 'new-jwt-secret-that-is-at-least-32-bytes-long';
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('KEY_ENCRYPTION_KEY', '');
    vi.stubEnv('JWT_SECRET', oldKey);
    const secret = generateTotpSecret();
    const sealedUnderOld = sealTotpSecret(secret, 'user-rotate');

    vi.stubEnv('JWT_SECRET', newKey);
    vi.stubEnv('JWT_SECRET_PREVIOUS', oldKey);
    expect(unsealTotpSecret(sealedUnderOld, 'user-rotate')).toBe(secret);

    vi.stubEnv('JWT_SECRET', '');
    vi.stubEnv('JWT_SECRET_PREVIOUS', '');
    expect(() => sealTotpSecret(secret, 'user-rotate')).toThrow(TotpSecretSealError);
  });

  it('encrypts twoFactorPendingSecret in setup and remains backward-compatible with legacy plaintext Base32 records', async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    const freshUser = await createUser({ name: 'FreshEncrypted' });
    const freshCookie = sessionCookieHeader(freshUser);
    const setupRes = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie: freshCookie }));
    const { secret: freshSecret } = (await setupRes.json()) as { secret: string };
    const storedPending = (await redisUserStore.findById(freshUser.id))?.twoFactorPendingSecret;
    expect(storedPending).toBeTruthy();
    expect(isEncryptedTotpSecret(storedPending!)).toBe(true);
    expect(storedPending).not.toBe(freshSecret);

    // Legacy user with plaintext Base32 secret stored before encryption was introduced.
    const legacyUser = await createUser({ name: 'LegacyPlaintext' });
    const legacySecret = generateTotpSecret();
    await redisUserStore.updateUser(legacyUser.id, {
      twoFactorEnabled: true,
      twoFactorSecret: legacySecret,
    });
    const loginRes = await login(jsonPost('/api/auth/login', { email: legacyUser.email, password: PASSWORD }));
    const { challengeToken } = (await loginRes.json()) as { challengeToken: string };
    const verifyRes = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { challengeToken, code: totpCode(legacySecret, now) })
    );
    expect(verifyRes.status).toBe(200);

    // Legacy plaintext OAuth account can also disable 2FA with a code.
    const legacyGoogle = await createUser({ name: 'LegacyGoogle', provider: 'google' });
    const googleSecret = generateTotpSecret();
    await redisUserStore.updateUser(legacyGoogle.id, {
      twoFactorEnabled: true,
      twoFactorSecret: googleSecret,
    });
    const disabled = await disableTwoFactor(
      jsonPost('/api/auth/2fa/disable', { code: totpCode(googleSecret, now) }, { cookie: sessionCookieHeader(legacyGoogle) })
    );
    expect(disabled.status).toBe(200);
  });
});

describe('P1-4: Atomic 2FA challenge consumption and concurrent verify race protection', () => {
  it('allows only one winner under concurrent verify requests using the same challenge token or same TOTP step', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const user = await createUser({ name: 'RaceUser' });
    const cookie = sessionCookieHeader(user);

    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    const { secret } = (await started.json()) as { secret: string };
    expect(
      (await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: totpCode(secret, baseNow), currentPassword: PASSWORD }, { cookie }))).status
    ).toBe(200);

    // Same challenge token raced 8 ways simultaneously.
    nowSpy.mockReturnValue(baseNow + 30_000);
    const loginRes = await login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD }));
    const { challengeToken } = (await loginRes.json()) as { challengeToken: string };
    const code1 = totpCode(secret, baseNow + 30_000);
    const sameChallengeResponses = await Promise.all(
      Array.from({ length: 8 }, () => verifyTwoFactor(jsonPost('/api/auth/2fa/verify', { challengeToken, code: code1 })))
    );
    expect(sameChallengeResponses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(sameChallengeResponses.filter((r) => r.status === 401)).toHaveLength(7);

    // Two distinct challenge tokens raced simultaneously with the same TOTP step.
    nowSpy.mockReturnValue(baseNow + 60_000);
    const [loginA, loginB] = await Promise.all([
      login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD })),
      login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD })),
    ]);
    const tokenA = ((await loginA.json()) as { challengeToken: string }).challengeToken;
    const tokenB = ((await loginB.json()) as { challengeToken: string }).challengeToken;
    const code2 = totpCode(secret, baseNow + 60_000);
    const crossChallengeResponses = await Promise.all([
      verifyTwoFactor(jsonPost('/api/auth/2fa/verify', { challengeToken: tokenA, code: code2 })),
      verifyTwoFactor(jsonPost('/api/auth/2fa/verify', { challengeToken: tokenB, code: code2 })),
    ]);
    expect(crossChallengeResponses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(crossChallengeResponses.filter((r) => r.status === 401)).toHaveLength(1);
  });

  it('rejects replaying a recently used TOTP code against POST /api/auth/2fa/disable', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const googleUser = await createUser({ email: SANDBOX_GOOGLE_EMAIL, provider: 'google', emailVerified: true });
    const cookie = sessionCookieHeader(googleUser);

    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    const { secret } = (await started.json()) as { secret: string };
    expect(
      (await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: totpCode(secret, baseNow) }, { cookie }))).status
    ).toBe(200);

    // Sign in on the next step via Google OAuth + 2FA verify.
    nowSpy.mockReturnValue(baseNow + 30_000);
    const oauthRes = await signInWithGoogle();
    const challengeCookiePair = findSetCookie(oauthRes, TWO_FACTOR_CHALLENGE_COOKIE_NAME)!.split(';')[0];
    const signInCode = totpCode(secret, baseNow + 30_000);
    expect(
      (await verifyTwoFactor(jsonPost('/api/auth/2fa/verify', { code: signInCode }, { cookie: challengeCookiePair }))).status
    ).toBe(200);

    // Replaying that sign-in code against 2fa/disable must be rejected with 401 invalid_code.
    const replayDisable = await disableTwoFactor(
      jsonPost('/api/auth/2fa/disable', { code: signInCode }, { cookie })
    );
    expect(replayDisable.status).toBe(401);
    expect((await replayDisable.json()).code).toBe('invalid_code');
    expect((await redisUserStore.findById(googleUser.id))?.twoFactorEnabled).toBe(true);

    // A code from the next time step succeeds.
    nowSpy.mockReturnValue(baseNow + 60_000);
    const validDisable = await disableTwoFactor(
      jsonPost('/api/auth/2fa/disable', { code: totpCode(secret, baseNow + 60_000) }, { cookie })
    );
    expect(validDisable.status).toBe(200);
    expect((await redisUserStore.findById(googleUser.id))?.twoFactorEnabled).toBeUndefined();
  });

  it('uses atomic Redis Lua scripts for consumeTwoFactorChallenge and consumeTotpStep when Redis is attached', async () => {
    const kv = new Map<string, string>();
    const seenScripts: string[] = [];
    const mockRedis = {
      eval: async (script: string, numKeys: number, ...rest: string[]) => {
        seenScripts.push(script);
        const keys = rest.slice(0, numKeys);
        const args = rest.slice(numKeys);
        if (script === CONSUME_TWO_FACTOR_CHALLENGE_LUA_SCRIPT) {
          const [userKey, _versionKey, jtiKey] = keys;
          const step = Number(args[0]);
          const ver = Number(args[1]);
          if (kv.has(jtiKey)) return 'replayed_jti';
          const raw = kv.get(userKey);
          if (!raw) return 'invalid_state';
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed.suspendedAt !== undefined || parsed.twoFactorEnabled !== true || !parsed.twoFactorSecret) return 'invalid_state';
          if (ver < Number(parsed.sessionVersion ?? 1)) return 'invalid_state';
          if (typeof parsed.twoFactorLastUsedStep === 'number' && step <= parsed.twoFactorLastUsedStep) return 'replayed_step';
          kv.set(jtiKey, '1');
          parsed.twoFactorLastUsedStep = step;
          kv.set(userKey, JSON.stringify(parsed));
          return 'ok';
        }
        if (script === CONSUME_TOTP_STEP_LUA_SCRIPT) {
          const [userKey] = keys;
          const step = Number(args[0]);
          const raw = kv.get(userKey);
          if (!raw) return 'invalid_state';
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (typeof parsed.twoFactorLastUsedStep === 'number' && step <= parsed.twoFactorLastUsedStep) return 'replayed_step';
          parsed.twoFactorLastUsedStep = step;
          kv.set(userKey, JSON.stringify(parsed));
          return 'ok';
        }
        return 1;
      },
    };
    const prefix = redisUserStore.getKeyPrefix();
    const userId = crypto.randomUUID();
    kv.set(
      `${prefix}${userId}`,
      JSON.stringify({ id: userId, twoFactorEnabled: true, twoFactorSecret: 'enc:totp:v1:x', sessionVersion: 1, twoFactorLastUsedStep: 10 })
    );
    redisUserStore.setRedisClient(mockRedis as never);

    expect(await redisUserStore.consumeTwoFactorChallenge(userId, 'jti-1', 10, 1, 300)).toBe('replayed_step');
    expect(await redisUserStore.consumeTwoFactorChallenge(userId, 'jti-1', 11, 1, 300)).toBe('ok');
    expect(await redisUserStore.consumeTwoFactorChallenge(userId, 'jti-1', 12, 1, 300)).toBe('replayed_jti');
    expect(await redisUserStore.consumeTotpStep(userId, 11)).toBe('replayed_step');
    expect(await redisUserStore.consumeTotpStep(userId, 12)).toBe('ok');
    expect(seenScripts).toContain(CONSUME_TWO_FACTOR_CHALLENGE_LUA_SCRIPT);
    expect(seenScripts).toContain(CONSUME_TOTP_STEP_LUA_SCRIPT);
  });
});

describe('P1-5: formatSafeLogError and route log redaction', () => {
  it('strips raw object properties, redacts credentials/URLs/paths, collapses newlines, and bounds output', () => {
    const leaky = Object.assign(
      new Error('Failed calling https://admin:supersecret@api.example.test/v1?token=tok_123 Bearer eyJsecret.jwt\n/app/private/key.pem password=hunter2'),
      {
        code: 'ECONNRESET',
        config: { headers: { Authorization: 'Bearer top-secret-header' } },
        cause: new Error('inner secret=raw_cause_secret'),
      }
    );
    const formatted = formatSafeLogError(leaky);
    expect(formatted).toContain('Error [ECONNRESET]:');
    expect(formatted).not.toContain('supersecret');
    expect(formatted).not.toContain('tok_123');
    expect(formatted).not.toContain('eyJsecret.jwt');
    expect(formatted).not.toContain('hunter2');
    expect(formatted).not.toContain('/app/private/key.pem');
    expect(formatted).not.toContain('top-secret-header');
    expect(formatted).not.toContain('raw_cause_secret');
    expect(formatted).not.toContain('\n');

    expect(formatSafeLogError({ authorization: 'Bearer hidden' })).toBe('NonError(object)');
    expect(formatSafeLogError('x'.repeat(1000)).length).toBeLessThanOrEqual(501);
  });

  it('logs redacted strings rather than raw Error objects on unexpected route failures', async () => {
    const user = await createUser({ name: 'PresetLogUser' });
    const key = await redisKeyStore.generateApiKey(user.id, 'log test', { scopes: ['convert:read'] });
    const logs = captureServerLogs();
    const leakyErr = Object.assign(new Error('Store failed for Bearer secret_tok_999'), {
      headers: { Authorization: 'Bearer raw_prop_secret' },
    });
    vi.spyOn(presetStore, 'list').mockRejectedValueOnce(leakyErr);

    const res = await listPresets(
      new NextRequest('http://localhost/api/v1/presets', {
        headers: { 'x-api-key': key.secretKey },
      })
    );
    expect(res.status).toBe(500);
    expect(logs.byLevel('error')).toHaveLength(1);
    expect(typeof logs.byLevel('error')[0].error).toBe('string');
    expect(logs.serialized('error').join('\n')).not.toContain('secret_tok_999');
    expect(logs.serialized('error').join('\n')).not.toContain('raw_prop_secret');

    // Also check /api/auth/google/url redacts unexpected errors.
    logs.clear();
    vi.stubEnv('GOOGLE_CLIENT_ID', 'cid');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'csec');
    vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => {
      throw new Error('entropy failed password=supersecret');
    });
    const urlRes = await googleUrl(new NextRequest('http://localhost/api/auth/google/url'));
    expect(urlRes.status).toBe(500);
    expect(logs.byLevel('error')).toHaveLength(1);
    expect(typeof logs.byLevel('error')[0].error).toBe('string');
    expect(logs.serialized('error').join('\n')).not.toContain('supersecret');
    logs.restore();
  });
});

describe('P2: Storage credentials body bounds, RFC 9457 delete 500, and Google OAuth mutual requires', () => {
  it('enforces bounded JSON body and opener limits on POST /api/v1/storage/credentials', async () => {
    const user = await createUser({ name: 'CredBoundsUser' });
    const key = await redisKeyStore.generateApiKey(user.id, 'cred key', { scopes: ['convert:write'] });

    const oversizedRes = await postCredentials(
      new NextRequest('http://localhost/api/v1/storage/credentials', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key.secretKey,
        },
        body: JSON.stringify({ providerType: 'http', credentials: { type: 'http', pad: 'a'.repeat(SMALL_REQUEST_BODY_MAX_BYTES + 16) } }),
      })
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get('content-type')).toContain('application/problem+json');

    const openerFlood = `[${'[],'.repeat(JSON_BODY_MAX_OPENERS + 5)}1]`;
    const floodRes = await postCredentials(
      new NextRequest('http://localhost/api/v1/storage/credentials', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key.secretKey,
        },
        body: openerFlood,
      })
    );
    expect(floodRes.status).toBe(413);
    expect(floodRes.headers.get('content-type')).toContain('application/problem+json');
  });

  it('returns RFC 9457 500 problem+json and logs safely when DELETE /api/v1/storage/credentials/[id] hits an unexpected error', async () => {
    const user = await createUser({ name: 'CredDeleteUser' });
    const key = await redisKeyStore.generateApiKey(user.id, 'cred del key', { scopes: ['convert:write'] });
    const logs = captureServerLogs();
    vi.spyOn(credentialsVault, 'delete').mockRejectedValueOnce(new Error('unexpected vault failure password=secret_pw'));

    const res = await deleteCredential(
      new NextRequest('http://localhost/api/v1/storage/credentials/cred_123456', {
        method: 'DELETE',
        headers: { 'x-api-key': key.secretKey },
      }),
      { params: Promise.resolve({ id: 'cred_123456' }) }
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = (await res.json()) as { status: number; detail: string };
    expect(body.status).toBe(500);
    expect(body.detail).toBe('Failed to delete credentials.');
    expect(JSON.stringify(body)).not.toContain('secret_pw');
    expect(logs.byLevel('error')).toHaveLength(1);
    expect(typeof logs.byLevel('error')[0].error).toBe('string');
    expect(logs.serialized('error').join('\n')).not.toContain('secret_pw');
    logs.restore();
  });

  it('enforces mutual requires between GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in parseConfig', () => {
    expect(() => parseConfig({ GOOGLE_CLIENT_ID: 'only-id' })).toThrow(ConfigurationError);
    try {
      parseConfig({ GOOGLE_CLIENT_ID: 'only-id' });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigurationError);
      expect((err as ConfigurationError).failures).toEqual([
        { variable: 'GOOGLE_CLIENT_ID', rule: expect.stringContaining('requires GOOGLE_CLIENT_SECRET') },
      ]);
    }

    expect(() => parseConfig({ GOOGLE_CLIENT_SECRET: 'only-secret' })).toThrow(ConfigurationError);
    try {
      parseConfig({ GOOGLE_CLIENT_SECRET: 'only-secret' });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigurationError);
      expect((err as ConfigurationError).failures).toEqual([
        { variable: 'GOOGLE_CLIENT_SECRET', rule: expect.stringContaining('requires GOOGLE_CLIENT_ID') },
      ]);
    }

    const both = parseConfig({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csec' });
    expect(both.GOOGLE_CLIENT_ID).toBe('cid');
    expect(both.GOOGLE_CLIENT_SECRET).toBe('csec');

    const neither = parseConfig({});
    expect(neither.GOOGLE_CLIENT_ID).toBeUndefined();
    expect(neither.GOOGLE_CLIENT_SECRET).toBeUndefined();
  });
});

function iTag(): string {
  return crypto.randomBytes(4).toString('hex');
}
