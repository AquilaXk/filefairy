import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as login } from '../src/app/api/auth/login/route';
import { POST as setupTwoFactor } from '../src/app/api/auth/2fa/setup/route';
import { POST as enableTwoFactor } from '../src/app/api/auth/2fa/enable/route';
import { POST as disableTwoFactor } from '../src/app/api/auth/2fa/disable/route';
import { POST as verifyTwoFactor } from '../src/app/api/auth/2fa/verify/route';
import { POST as changeEmail } from '../src/app/api/auth/email-change/route';
import { hashPassword } from '../src/lib/auth/crypto';
import { resetLoginRateLimiterStore } from '../src/lib/auth/login-rate-limiter';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { createSessionToken, getSessionFromRequest, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { base32Encode, buildOtpAuthUrl, generateTotpSecret, isEncryptedTotpSecret, totpCode, unsealTotpSecret, verifyTotpCode } from '../src/lib/auth/totp';
import { jsonPost } from './helpers/auth-mail-fixtures';

const PASSWORD = 'correct horse battery staple';

async function createUser(label: string, provider: 'email' | 'google' = 'email') {
  const hashed = provider === 'email' ? await hashPassword(PASSWORD) : null;
  return redisUserStore.createUser({
    email: `${label}_${crypto.randomBytes(4).toString('hex')}@fixture.test`,
    name: label,
    provider,
    ...(hashed ? { passwordHash: hashed.hash, salt: hashed.salt, passwordIterations: hashed.iterations } : {}),
    emailVerified: true,
  });
}

function cookieOf(record: Awaited<ReturnType<typeof createUser>>): string {
  return `${SESSION_COOKIE_NAME}=${createSessionToken(redisUserStore.sanitizeUser(record))}`;
}

async function enableTwoFactorFor(record: Awaited<ReturnType<typeof createUser>>): Promise<{ secret: string; cookie: string }> {
  const cookie = cookieOf(record);
  const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
  expect(started.status).toBe(200);
  const { secret } = (await started.json()) as { secret: string };
  const enabled = await enableTwoFactor(
    jsonPost('/api/auth/2fa/enable', { code: totpCode(secret), currentPassword: PASSWORD }, { cookie })
  );
  expect(enabled.status).toBe(200);
  return { secret, cookie };
}

beforeEach(() => {
  redisUserStore.resetStore();
  resetLoginRateLimiterStore();
  vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('TOTP helpers', () => {
  it('encodes Base32 and matches the RFC 6238 SHA-1 test vectors at 6 digits', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(totpCode(secret, 59_000)).toBe('287082');
    expect(totpCode(secret, 1_111_111_109_000)).toBe('081804');
    expect(verifyTotpCode(secret, '287082', 59_000)).toEqual({ valid: true, step: 1 });
    expect(verifyTotpCode(secret, '000000', 59_000).valid).toBe(false);
    expect(verifyTotpCode(secret, 'abc', 59_000).valid).toBe(false);
  });

  it('builds a provisioning URI with the issuer, secret and algorithm parameters', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const url = new URL(buildOtpAuthUrl('member@example.test', secret));
    expect(url.protocol).toBe('otpauth:');
    expect(url.hostname).toBe('totp');
    expect(url.searchParams.get('secret')).toBe(secret);
    expect(url.searchParams.get('issuer')).toBe('FileFairy');
    expect(url.searchParams.get('digits')).toBe('6');
  });

  it('encodes spaces as percent escapes in the provisioning URI and rejects an undecodable secret', () => {
    const secret = generateTotpSecret();
    const raw = buildOtpAuthUrl('member name@example.test', secret, 'File Fairy');
    expect(raw).toContain('File%20Fairy:member%20name%40example.test');
    expect(raw).not.toContain('+');
    expect(verifyTotpCode('not base32!', '123456').valid).toBe(false);
  });
});

describe('two-factor authentication routes', () => {
  it('enables 2FA, withholds the session on the password step, and issues it only after a valid code', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const user = await createUser('twofactor');
    const { secret } = await enableTwoFactorFor(user);
    const record = await redisUserStore.findById(user.id);
    expect(record?.twoFactorEnabled).toBe(true);
    expect(record?.twoFactorSecret).toBeTruthy();
    expect(isEncryptedTotpSecret(record!.twoFactorSecret!)).toBe(true);
    expect(record?.twoFactorSecret).not.toBe(secret);
    expect(unsealTotpSecret(record!.twoFactorSecret!, user.id)).toBe(secret);
    expect(typeof record?.twoFactorLastUsedStep).toBe('number');
    expect(redisUserStore.sanitizeUser(record!)).not.toHaveProperty('twoFactorSecret');

    // Advance one TOTP period so sign-in uses a fresh code distinct from the enable code.
    nowSpy.mockReturnValue(baseNow + 30_000);
    const passwordStep = await login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD }));
    expect(passwordStep.status).toBe(200);
    const challenge = (await passwordStep.json()) as { success: boolean; requiresTwoFactor: boolean; challengeToken: string };
    expect(challenge).toMatchObject({ success: true, requiresTwoFactor: true });
    expect(passwordStep.headers.getSetCookie().some((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(false);

    const asSession = new NextRequest('http://localhost/api/auth/me', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${challenge.challengeToken}` },
    });
    expect(await getSessionFromRequest(asSession)).toBeNull();

    const wrong = await verifyTwoFactor(jsonPost('/api/auth/2fa/verify', { challengeToken: challenge.challengeToken, code: '000000' }));
    expect(wrong.status).toBe(401);
    expect((await wrong.json()).code).toBe('invalid_code');

    const verified = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { challengeToken: challenge.challengeToken, code: totpCode(secret, baseNow + 30_000) })
    );
    expect(verified.status).toBe(200);
    const sessionCookie = verified.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(sessionCookie).toBeTruthy();
    const sessionRequest = new NextRequest('http://localhost/api/auth/me', {
      headers: { cookie: sessionCookie!.split(';')[0] },
    });
    expect((await getSessionFromRequest(sessionRequest))?.id).toBe(user.id);
  });

  it('rejects replaying the enable code and replaying the same accepted TOTP time step at sign-in', async () => {
    const now = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const user = await createUser('tworeplay');
    const { secret } = await enableTwoFactorFor(user);
    const enableCode = totpCode(secret, now);

    // Replaying the code used during enable within the same time step is rejected.
    const sameStepLogin = await login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD }));
    const sameStepChallenge = (await sameStepLogin.json()) as { challengeToken: string };
    const replayedEnable = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { challengeToken: sameStepChallenge.challengeToken, code: enableCode })
    );
    expect(replayedEnable.status).toBe(401);
    expect((await replayedEnable.json()).code).toBe('invalid_code');

    // Advance one TOTP period: first sign-in succeeds, second sign-in with same step is rejected.
    const nextWindow = now + 30_000;
    nowSpy.mockReturnValue(nextWindow);
    const nextCode = totpCode(secret, nextWindow);

    const firstLogin = await login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD }));
    const firstChallenge = (await firstLogin.json()) as { challengeToken: string };
    const firstVerified = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { challengeToken: firstChallenge.challengeToken, code: nextCode })
    );
    expect(firstVerified.status).toBe(200);

    const secondLogin = await login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD }));
    const secondChallenge = (await secondLogin.json()) as { challengeToken: string };
    const replayed = await verifyTwoFactor(
      jsonPost('/api/auth/2fa/verify', { challengeToken: secondChallenge.challengeToken, code: nextCode })
    );
    expect(replayed.status).toBe(401);
    expect((await replayed.json()).code).toBe('invalid_code');
  });

  it('requires the current password to enable and disable, and restores password-only login after disabling', async () => {
    const user = await createUser('twodisable');
    const cookie = cookieOf(user);
    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    const { secret } = (await started.json()) as { secret: string };
    const wrongPassword = await enableTwoFactor(
      jsonPost('/api/auth/2fa/enable', { code: totpCode(secret), currentPassword: 'wrong password' }, { cookie })
    );
    expect(wrongPassword.status).toBe(401);
    expect((await wrongPassword.json()).code).toBe('invalid_credentials');

    const enabled = await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: totpCode(secret), currentPassword: PASSWORD }, { cookie }));
    expect(enabled.status).toBe(200);
    const disabled = await disableTwoFactor(jsonPost('/api/auth/2fa/disable', { currentPassword: PASSWORD }, { cookie }));
    expect(disabled.status).toBe(200);
    expect(await redisUserStore.findById(user.id)).not.toHaveProperty('twoFactorEnabled');

    const signedIn = await login(jsonPost('/api/auth/login', { email: user.email, password: PASSWORD }));
    expect(signedIn.status).toBe(200);
    const answer = (await signedIn.json()) as { user?: { id: string }; requiresTwoFactor?: boolean };
    expect(answer.user?.id).toBe(user.id);
    expect(answer.requiresTwoFactor).toBeUndefined();
  });

  it('refuses enabling without a pending setup and allows an OAuth account to disable with a fresh code only', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const passwordUser = await createUser('nosetup');
    const noSetup = await enableTwoFactor(
      jsonPost('/api/auth/2fa/enable', { code: '123456', currentPassword: PASSWORD }, { cookie: cookieOf(passwordUser) })
    );
    expect(noSetup.status).toBe(400);
    expect((await noSetup.json()).code).toBe('invalid_token');

    const oauthUser = await createUser('oauth2fa', 'google');
    const cookie = cookieOf(oauthUser);
    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    const { secret } = (await started.json()) as { secret: string };
    const enableCode = totpCode(secret, baseNow);
    expect((await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: enableCode }, { cookie }))).status).toBe(200);

    // Replaying the already-used enable code within the same TOTP step must not disable 2FA.
    const replayedDisable = await disableTwoFactor(jsonPost('/api/auth/2fa/disable', { code: enableCode }, { cookie }));
    expect(replayedDisable.status).toBe(401);
    expect((await replayedDisable.json()).code).toBe('invalid_code');
    expect((await redisUserStore.findById(oauthUser.id))?.twoFactorEnabled).toBe(true);

    nowSpy.mockReturnValue(baseNow + 30_000);
    const wrongCode = await disableTwoFactor(jsonPost('/api/auth/2fa/disable', { code: '000000' }, { cookie }));
    expect(wrongCode.status).toBe(401);
    const disabled = await disableTwoFactor(
      jsonPost('/api/auth/2fa/disable', { code: totpCode(secret, baseNow + 30_000) }, { cookie })
    );
    expect(disabled.status).toBe(200);
  });
});

describe('email change route', () => {
  it('moves a password account to a free address after the current password, unverified, and frees the old index', async () => {
    const user = await createUser('emailchange');
    const cookie = cookieOf(user);
    const newEmail = `moved_${crypto.randomBytes(4).toString('hex')}@fixture.test`;
    const wrong = await changeEmail(jsonPost('/api/auth/email-change', { email: newEmail, currentPassword: 'wrong' }, { cookie }));
    expect(wrong.status).toBe(401);
    expect(await redisUserStore.findByEmail(user.email)).not.toBeNull();

    const changed = await changeEmail(jsonPost('/api/auth/email-change', { email: newEmail, currentPassword: PASSWORD }, { cookie }));
    expect(changed.status).toBe(200);
    expect((await changed.json()).email).toBe(newEmail);
    expect(await redisUserStore.findByEmail(user.email)).toBeNull();
    const moved = await redisUserStore.findByEmail(newEmail);
    expect(moved?.id).toBe(user.id);
    expect(moved?.emailVerified).toBe(false);
  });

  it('refuses an address held by another account, an unchanged address, and a disposable domain', async () => {
    const user = await createUser('emailconflict');
    const other = await createUser('emailholder');
    const cookie = cookieOf(user);
    const taken = await changeEmail(jsonPost('/api/auth/email-change', { email: other.email, currentPassword: PASSWORD }, { cookie }));
    expect(taken.status).toBe(400);
    expect((await taken.json()).code).toBe('email_in_use');

    const same = await changeEmail(jsonPost('/api/auth/email-change', { email: user.email, currentPassword: PASSWORD }, { cookie }));
    expect(same.status).toBe(400);
    expect((await same.json()).code).toBe('invalid_email');

    const disposable = await changeEmail(
      jsonPost('/api/auth/email-change', { email: 'someone@mailinator.com', currentPassword: PASSWORD }, { cookie })
    );
    expect(disposable.status).toBe(400);
    expect((await disposable.json()).code).toBe('disposable_email');
    expect(await redisUserStore.findByEmail(user.email)).not.toBeNull();
  });

  it('rejects an OAuth account email change without 2FA and allows it after 2FA reauthentication', async () => {
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const user = await createUser('oauthmail', 'google');
    const cookie = cookieOf(user);
    const newEmail = `oauth_moved_${crypto.randomBytes(4).toString('hex')}@fixture.test`;

    const unauthedChange = await changeEmail(jsonPost('/api/auth/email-change', { email: newEmail }, { cookie }));
    expect(unauthedChange.status).toBe(403);
    expect(await redisUserStore.findByEmail(newEmail)).toBeNull();

    const started = await setupTwoFactor(jsonPost('/api/auth/2fa/setup', {}, { cookie }));
    const { secret } = (await started.json()) as { secret: string };
    expect((await enableTwoFactor(jsonPost('/api/auth/2fa/enable', { code: totpCode(secret, baseNow) }, { cookie }))).status).toBe(200);

    nowSpy.mockReturnValue(baseNow + 30_000);
    const missingCode = await changeEmail(jsonPost('/api/auth/email-change', { email: newEmail }, { cookie }));
    expect(missingCode.status).toBe(400);
    expect((await missingCode.json()).code).toBe('missing_fields');

    const response = await changeEmail(
      jsonPost('/api/auth/email-change', { email: newEmail, code: totpCode(secret, baseNow + 30_000) }, { cookie })
    );
    expect(response.status).toBe(200);
    expect((await redisUserStore.findByEmail(newEmail))?.id).toBe(user.id);
    expect((await redisUserStore.findByEmail(newEmail))?.emailVerified).toBe(false);
  });

  it('restarts the unverified retention window at an email change instead of purging an old account at once', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now - 45 * dayMs);
    const user = await createUser('emailaged');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const newEmail = `aged_moved_${crypto.randomBytes(4).toString('hex')}@fixture.test`;
    const changed = await changeEmail(jsonPost('/api/auth/email-change', { email: newEmail, currentPassword: PASSWORD }, { cookie: cookieOf(user) }));
    expect(changed.status).toBe(200);
    const moved = await redisUserStore.findById(user.id);
    expect(moved?.unverifiedSince).toBe(now);

    const cutoff = now - 30 * dayMs;
    const scanned: string[] = [];
    for await (const ids of redisUserStore.scanUnverifiedBefore(cutoff)) scanned.push(...ids);
    expect(scanned).not.toContain(user.id);
    expect(await redisUserStore.claimUnverifiedForPurge(user.id, cutoff)).toBe(false);
  });
});
