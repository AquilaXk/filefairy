import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { readJsonObject } from '@/lib/api/json-body';
import { isDisposableEmail } from '@/lib/auth/disposable-email';
import { isPasswordAccount, queueAccountMail } from '@/lib/auth/account-mail';
import { isAuthMailEnabled, mailLocale } from '@/lib/auth/mail-config';
import { isPlainMailbox, MAX_EMAIL_LENGTH } from '@/lib/auth/mailbox';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { verifyCurrentPasswordForAction } from '@/lib/auth/reauth';
import {
  authRateLimitRefusal,
  checkLoginRateLimit,
  consumeEmailChangeRateLimit,
  recordFailedLogin,
  resetLoginAttempts,
  resolveAuthClientIp,
} from '@/lib/auth/login-rate-limiter';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { unsealTotpSecret, verifyTotpCode } from '@/lib/auth/totp';
import type { AuthErrorCode } from '@/lib/refusal-codes';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/auth/email-change');

type EmailChangeUserRecord = NonNullable<Awaited<ReturnType<typeof redisUserStore.findById>>>;

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<AuthErrorCode>;

function requestedEmail(body: Record<string, unknown>): string {
  if (typeof body.email === 'string') return body.email;
  if (typeof body.newEmail === 'string') return body.newEmail;
  return '';
}

function validateRequestedEmail(email: string): NextResponse | null {
  if (!email) return refusal(400, 'missing_fields', 'Enter the new email address.');
  if (email.length > MAX_EMAIL_LENGTH || !isPlainMailbox(email)) {
    return refusal(400, 'invalid_email', 'A valid email address is required.');
  }
  if (isDisposableEmail(email)) {
    return refusal(400, 'disposable_email', 'Disposable email addresses cannot be used.');
  }
  return null;
}

async function reauthenticateForEmailChange(
  record: EmailChangeUserRecord,
  currentPassword: string,
  code: string,
  clientIp: string | null
): Promise<NextResponse | null> {
  if (isPasswordAccount(record)) {
    if (!currentPassword) return refusal(400, 'missing_fields', 'Your current password is required.');
    return verifyCurrentPasswordForAction(record, currentPassword, clientIp, 'Too many failed attempts.');
  }
  if (!record.twoFactorEnabled || !record.twoFactorSecret) {
    return codedRefusal(
      403,
      undefined,
      'Enable two-factor authentication before changing the email address of a Google account.'
    );
  }
  if (!code) return refusal(400, 'missing_fields', 'Enter the 6-digit code from your authenticator app.');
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
  const consumed = await redisUserStore.consumeTotpStep(record.id, verification.step);
  if (consumed !== 'ok') {
    await recordFailedLogin(clientIp, record.email);
    return refusal(401, 'invalid_code', 'The verification code is incorrect.');
  }
  return null;
}

/** Changes the email address of the signed-in account after re-checking its password, and mails a link to confirm the new address. */
export async function POST(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) return codedRefusal(401, undefined, 'Unauthorized: sign in to change your email address.');

  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');
  const email = requestedEmail(body).trim().toLowerCase();
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  const emailInvalid = validateRequestedEmail(email);
  if (emailInvalid) return emailInvalid;

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  try {
    // 1. Rate-limit email changes before reauthentication or any email-existence lookup.
    const routeLimit = await consumeEmailChangeRateLimit(clientIp, session.user.id);
    if (!routeLimit.allowed) {
      return authRateLimitRefusal(
        routeLimit.retryAfterSeconds,
        `Too many email change attempts. Please try again in ${routeLimit.retryAfterSeconds} seconds.`
      );
    }

    const record = await redisUserStore.findById(session.user.id);
    if (!record) return codedRefusal(404, undefined, 'Account not found.');

    // 2. Reauthenticate before checking whether the target email belongs to another account.
    const reauthDenied = await reauthenticateForEmailChange(record, currentPassword, code, clientIp);
    if (reauthDenied) return reauthDenied;

    if (record.email.trim().toLowerCase() === email) {
      return refusal(400, 'invalid_email', 'This is already the email address of your account.');
    }
    const owner = await redisUserStore.findByEmail(email);
    if (owner && owner.id !== record.id) {
      return refusal(400, 'email_in_use', 'This email address is already used by another account.');
    }

    const outcome = await redisUserStore.changeEmail(record.id, email);
    if (outcome === 'missing') return codedRefusal(404, undefined, 'Account not found.');
    if (outcome === 'conflict') return refusal(400, 'email_in_use', 'This email address is already used by another account.');

    const updated = await redisUserStore.findById(record.id);
    const mailOn = isAuthMailEnabled();
    if (updated && mailOn) {
      await queueAccountMail('verify', updated, mailLocale(body.locale)).catch(() => {
        log.warn('auth_mail_failure category=store');
      });
    }
    await resetLoginAttempts(record.email);
    await resetLoginAttempts(email);
    return NextResponse.json({ success: true, email, verificationSent: Boolean(mailOn && updated) });
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/email-change', err, 'Changing the email address failed on the server.');
  }
}
