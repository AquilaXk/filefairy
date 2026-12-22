import { NextResponse } from 'next/server';
import { codedRefusal } from '@/lib/api/problem-details';
import type { AuthErrorCode } from '@/lib/refusal-codes';
import { iterationsOf, verifyPassword } from './crypto';
import { authRateLimitRefusal, checkLoginRateLimit, recordFailedLogin } from './login-rate-limiter';
import type { UserRecord } from './types';

const refusal = codedRefusal<AuthErrorCode>;
const DUMMY_HASH = '0'.repeat(128);
const DUMMY_SALT = '0'.repeat(32);
const MAX_PASSWORD_LENGTH = 1024;

/**
 * Re-checks the password of a signed-in password account before a security-sensitive change, under the sign-in lockout.
 * Returns the refusal to answer, or null when the password matched. The caller resets the attempt counters once the whole
 * action succeeds; a failed check already counted one attempt.
 */
export async function verifyCurrentPasswordForAction(
  record: UserRecord,
  password: string,
  clientIp: string | null,
  lockedDetail: string
): Promise<NextResponse | null> {
  const rateLimit = await checkLoginRateLimit(clientIp, record.email);
  if (!rateLimit.allowed) {
    return authRateLimitRefusal(rateLimit.retryAfterSeconds, lockedDetail);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    await verifyPassword('invalid-length', DUMMY_HASH, DUMMY_SALT);
    await recordFailedLogin(clientIp, record.email);
    return refusal(401, 'invalid_credentials', 'Current password is incorrect.');
  }
  const valid = await verifyPassword(password, record.passwordHash || DUMMY_HASH, record.salt || DUMMY_SALT, record.passwordHash ? iterationsOf(record) : undefined);
  if (!record.passwordHash || !record.salt || !valid) {
    await recordFailedLogin(clientIp, record.email);
    return refusal(401, 'invalid_credentials', 'Current password is incorrect.');
  }
  return null;
}
