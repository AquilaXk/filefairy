import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { readJsonObject } from '@/lib/api/json-body';
import { isDisposableEmail } from '@/lib/auth/disposable-email';
import { isPasswordAccount, queueAccountMail } from '@/lib/auth/account-mail';
import { isAuthMailEnabled, mailLocale } from '@/lib/auth/mail-config';
import { isPlainMailbox, MAX_EMAIL_LENGTH } from '@/lib/auth/mailbox';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { verifyCurrentPasswordForAction } from '@/lib/auth/reauth';
import { resetLoginAttempts, resolveAuthClientIp } from '@/lib/auth/login-rate-limiter';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import type { AuthErrorCode } from '@/lib/refusal-codes';

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<AuthErrorCode>;

function requestedEmail(body: Record<string, unknown>): string {
  if (typeof body.email === 'string') return body.email;
  if (typeof body.newEmail === 'string') return body.newEmail;
  return '';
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
  if (!email) return refusal(400, 'missing_fields', 'Enter the new email address.');

  if (email.length > MAX_EMAIL_LENGTH || !isPlainMailbox(email)) {
    return refusal(400, 'invalid_email', 'A valid email address is required.');
  }
  if (isDisposableEmail(email)) {
    return refusal(400, 'disposable_email', 'Disposable email addresses cannot be used.');
  }

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  try {
    const record = await redisUserStore.findById(session.user.id);
    if (!record) return codedRefusal(404, undefined, 'Account not found.');
    if (record.email.trim().toLowerCase() === email) {
      return refusal(400, 'invalid_email', 'This is already the email address of your account.');
    }
    const owner = await redisUserStore.findByEmail(email);
    if (owner && owner.id !== record.id) {
      return refusal(400, 'email_in_use', 'This email address is already used by another account.');
    }

    if (isPasswordAccount(record)) {
      if (!currentPassword) return refusal(400, 'missing_fields', 'Your current password is required.');
      const passwordDenied = await verifyCurrentPasswordForAction(record, currentPassword, clientIp, 'Too many failed attempts.');
      if (passwordDenied) return passwordDenied;
    }

    const outcome = await redisUserStore.changeEmail(record.id, email);
    if (outcome === 'missing') return codedRefusal(404, undefined, 'Account not found.');
    if (outcome === 'conflict') return refusal(400, 'email_in_use', 'This email address is already used by another account.');

    const updated = await redisUserStore.findById(record.id);
    const mailOn = isAuthMailEnabled();
    if (updated && mailOn && updated.provider !== 'google') {
      await queueAccountMail('verify', updated, mailLocale(body.locale)).catch(() => {
        console.warn('auth_mail_failure category=store');
      });
    }
    if (isPasswordAccount(record)) await resetLoginAttempts(record.email);
    await resetLoginAttempts(email);
    return NextResponse.json({ success: true, email, verificationSent: Boolean(mailOn && updated?.provider !== 'google') });
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/email-change', err, 'Changing the email address failed on the server.');
  }
}
