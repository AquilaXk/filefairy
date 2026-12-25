import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as accountDelete } from '../src/app/api/auth/account/route';
import { POST as passwordChangePost } from '../src/app/api/auth/password-change/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import * as authCrypto from '../src/lib/auth/crypto';
import {
  LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL,
  resetLoginRateLimiterStore,
} from '../src/lib/auth/login-rate-limiter';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { createSessionToken, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { AuthStoreUnavailableError } from '../src/lib/auth/store-unavailable';
import * as billingIndex from '../src/lib/billing';
import { PaddleBillingProvider } from '../src/lib/billing/paddle-provider';
import { subscriptionStore } from '../src/lib/billing/subscription-store';
import { spyOnServerLog } from './helpers/log-capture';

const TEST_CLIENT_IP = '198.51.100.42';

async function createEmailUser(password = 'ValidPass#2026') {
  const email = `boundary_${crypto.randomBytes(6).toString('hex')}@example.test`;
  const hashed = await authCrypto.hashPassword(password);
  const user = await redisUserStore.createUser({
    email,
    name: 'Boundary User',
    tier: 'free',
    provider: 'email',
    passwordHash: hashed.hash,
    salt: hashed.salt,
    passwordIterations: hashed.iterations,
    emailVerified: true,
  });
  const token = createSessionToken(redisUserStore.sanitizeUser(user));
  return { user, token, email, password };
}

function authRequest(pathname: string, method: 'POST' | 'DELETE', token: string, body: unknown, ip = TEST_CLIENT_IP): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    method,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${token}`,
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  redisKeyStore.setRedisClient(null);
  redisKeyStore.resetStore();
  redisUserStore.setRedisClient(null);
  redisUserStore.resetStore();
  subscriptionStore.resetStore();
  resetLoginRateLimiterStore();
  vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
});

afterEach(() => {
  resetLoginRateLimiterStore();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('DELETE /api/auth/account security and resilience boundaries', () => {
  it('enforces 429 login rate limit with Retry-After after repeated wrong passwords', async () => {
    const { user, token } = await createEmailUser();

    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL; i += 1) {
      const res = await accountDelete(
        authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password: `wrong-${i}` })
      );
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe('invalid_credentials');
    }

    const locked = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password: 'ValidPass#2026' })
    );
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await locked.json()).code).toBe('login_locked');
    expect(await redisUserStore.findById(user.id)).not.toBeNull();
  });

  it('rejects passwords longer than 1024 characters through the timing-safe dummy verify path and counts failed attempts', async () => {
    const { user, token, password } = await createEmailUser();
    const verifySpy = vi.spyOn(authCrypto, 'verifyPassword');
    const oversized = 'p'.repeat(1025);

    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL; i += 1) {
      const res = await accountDelete(
        authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password: oversized })
      );
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe('invalid_credentials');
    }
    // Confirm the dummy PBKDF2 verification ran on every attempt rather than fast-failing on length.
    expect(verifySpy).toHaveBeenCalledTimes(LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL);
    expect(verifySpy).toHaveBeenCalledWith('invalid-length', '0'.repeat(128), '0'.repeat(32));

    // Oversized attempts must have counted toward the rate limit, locking even a valid password.
    const locked = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password })
    );
    expect(locked.status).toBe(429);
    expect((await locked.json()).code).toBe('login_locked');
    expect(await redisUserStore.findById(user.id)).not.toBeNull();
  });

  it('aborts account deletion when Paddle subscription cancellation throws an error, keeping account and subscription intact', async () => {
    const { user, token, password } = await createEmailUser();
    await subscriptionStore.apply({
      eventId: `evt_${crypto.randomUUID()}`,
      eventAt: Date.now(),
      userId: user.id,
      subscription: {
        provider: 'paddle',
        providerCustomerId: 'ctm_abort_1',
        providerSubscriptionId: 'sub_abort_1',
        credits: 1000,
        status: 'active',
        currentPeriodEnd: Date.now() + 86_400_000,
      },
    });

    const cancelMock = vi.fn().mockRejectedValue(new Error('Paddle 502 upstream error'));
    const provider = new PaddleBillingProvider(
      {
        apiKey: 'pdl_sdbx_apikey_test',
        webhookSecret: 'pdl_ntfset_test',
        clientToken: 'test_client_token',
        environment: 'sandbox',
        packagePriceIds: { 500: 'pri_1', 1000: 'pri_2', 2500: 'pri_3', 5000: 'pri_4', 10000: 'pri_5' },
        subscriptionPriceIds: { 1000: 'pri_6', 2500: 'pri_7', 5000: 'pri_8', 10000: 'pri_9' },
      },
      { subscriptions: { cancel: cancelMock } } as never
    );
    vi.spyOn(billingIndex, 'getBillingProvider').mockReturnValueOnce({ config: {} as never, provider });
    const errSpy = spyOnServerLog('error');

    const res = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password })
    );
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('billing_provider_failed');
    expect(cancelMock).toHaveBeenCalledWith('sub_abort_1', { effectiveFrom: 'immediately' });
    expect(errSpy).toHaveBeenCalled();
    expect(await redisUserStore.findById(user.id)).not.toBeNull();
    expect((await subscriptionStore.findByUser(user.id))?.status).toBe('active');

    // Also aborts erasure with 503 billing_unavailable when billing provider is not configured.
    vi.spyOn(billingIndex, 'getBillingProvider').mockReturnValueOnce(null);
    const unavailableRes = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password })
    );
    expect(unavailableRes.status).toBe(503);
    expect((await unavailableRes.json()).code).toBe('billing_unavailable');
    expect(await redisUserStore.findById(user.id)).not.toBeNull();
    expect((await subscriptionStore.findByUser(user.id))?.status).toBe('active');
  });

  it('returns 503 with Retry-After when AuthStoreUnavailableError is thrown during account erasure', async () => {
    const { token, password } = await createEmailUser();
    vi.spyOn(redisUserStore, 'findById').mockRejectedValueOnce(new AuthStoreUnavailableError('Redis offline'));

    const res = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE', password })
    );
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await res.json()).error).toContain('temporarily unavailable');
  });

  it('returns 401 when unauthenticated and 400 for invalid JSON or missing confirm/password', async () => {
    const unauth = await accountDelete(new NextRequest('http://localhost/api/auth/account', { method: 'DELETE' }));
    expect(unauth.status).toBe(401);

    const { token } = await createEmailUser();
    const badJson = await accountDelete(authRequest('/api/auth/account', 'DELETE', token, '{not-json'));
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).code).toBe('invalid_json');

    const badConfirm = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'NOPE', password: 'ValidPass#2026' })
    );
    expect(badConfirm.status).toBe(400);
    expect((await badConfirm.json()).code).toBe('missing_fields');

    const missingPw = await accountDelete(
      authRequest('/api/auth/account', 'DELETE', token, { confirm: 'DELETE' })
    );
    expect(missingPw.status).toBe(400);
    expect((await missingPw.json()).code).toBe('missing_fields');
  });
});

describe('POST /api/auth/password-change security and resilience boundaries', () => {
  it('refuses OAuth-only accounts with 400 invalid_credentials after running the dummy password check', async () => {
    const oauthUser = await redisUserStore.createUser({
      email: `oauth_${crypto.randomBytes(6).toString('hex')}@example.test`,
      name: 'OAuth Only',
      tier: 'free',
      provider: 'google',
      emailVerified: true,
    });
    const token = createSessionToken(redisUserStore.sanitizeUser(oauthUser));
    const verifySpy = vi.spyOn(authCrypto, 'verifyPassword');

    const res = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, {
        currentPassword: 'AnyPassword#2026',
        newPassword: 'NewPassword#2026',
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('invalid_credentials');
    expect(verifySpy).toHaveBeenCalledWith('not-a-password-account', '0'.repeat(128), '0'.repeat(32));
  });

  it('enforces 429 rate limit after repeated wrong currentPassword submissions', async () => {
    const { user, token, password } = await createEmailUser();

    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL; i += 1) {
      const res = await passwordChangePost(
        authRequest('/api/auth/password-change', 'POST', token, {
          currentPassword: `wrong-${i}`,
          newPassword: 'BrandNewPass#2026',
        })
      );
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe('invalid_credentials');
    }

    const locked = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, {
        currentPassword: password,
        newPassword: 'BrandNewPass#2026',
      })
    );
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await locked.json()).code).toBe('login_locked');

    // Password remains the original one.
    const unchanged = await redisUserStore.findById(user.id);
    expect(await authCrypto.verifyPassword(password, unchanged!.passwordHash!, unchanged!.salt!)).toBe(true);
  });

  it('rejects >1024-char currentPassword through the timing-safe dummy check and rejects invalid newPassword bounds', async () => {
    const { user, token, password } = await createEmailUser();
    const verifySpy = vi.spyOn(authCrypto, 'verifyPassword');

    const tooShortNew = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, {
        currentPassword: password,
        newPassword: 'short',
      })
    );
    expect(tooShortNew.status).toBe(400);
    expect((await tooShortNew.json()).code).toBe('password_length');

    const tooLongNew = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, {
        currentPassword: password,
        newPassword: 'n'.repeat(1025),
      })
    );
    expect(tooLongNew.status).toBe(400);
    expect((await tooLongNew.json()).code).toBe('password_length');

    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL; i += 1) {
      const tooLongCurrent = await passwordChangePost(
        authRequest('/api/auth/password-change', 'POST', token, {
          currentPassword: 'c'.repeat(1025),
          newPassword: 'BrandNewPass#2026',
        })
      );
      expect(tooLongCurrent.status).toBe(401);
      expect((await tooLongCurrent.json()).code).toBe('invalid_credentials');
    }
    expect(verifySpy).toHaveBeenCalledTimes(LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL);
    expect(verifySpy).toHaveBeenCalledWith('invalid-length', '0'.repeat(128), '0'.repeat(32));

    const lockedAfterOversized = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, {
        currentPassword: password,
        newPassword: 'BrandNewPass#2026',
      })
    );
    expect(lockedAfterOversized.status).toBe(429);
    expect((await lockedAfterOversized.json()).code).toBe('login_locked');

    const unchanged = await redisUserStore.findById(user.id);
    expect(await authCrypto.verifyPassword(password, unchanged!.passwordHash!, unchanged!.salt!)).toBe(true);
  });

  it('returns 401 when unauthenticated and 400 for invalid JSON or missing password fields', async () => {
    const unauth = await passwordChangePost(
      new NextRequest('http://localhost/api/auth/password-change', { method: 'POST' })
    );
    expect(unauth.status).toBe(401);

    const { token } = await createEmailUser();
    const badJson = await passwordChangePost(authRequest('/api/auth/password-change', 'POST', token, '{bad'));
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).code).toBe('invalid_json');

    const missingFields = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, { currentPassword: 'ValidPass#2026' })
    );
    expect(missingFields.status).toBe(400);
    expect((await missingFields.json()).code).toBe('missing_fields');
  });

  it('returns 503 with Retry-After when AuthStoreUnavailableError is thrown during password change', async () => {
    const { token, password } = await createEmailUser();
    vi.spyOn(redisUserStore, 'findById').mockRejectedValueOnce(new AuthStoreUnavailableError('Redis down'));

    const res = await passwordChangePost(
      authRequest('/api/auth/password-change', 'POST', token, {
        currentPassword: password,
        newPassword: 'BrandNewPass#2026',
      })
    );
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await res.json()).error).toContain('temporarily unavailable');
  });
});
