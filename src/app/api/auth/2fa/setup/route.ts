import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { buildOtpAuthUrl, generateTotpSecret, sealTotpSecret } from '@/lib/auth/totp';
import type { AuthErrorCode } from '@/lib/refusal-codes';

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<AuthErrorCode>;

/** Starts two-factor setup for the signed-in account and returns a fresh secret and its provisioning URI. */
export async function POST(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) return codedRefusal(401, undefined, 'Unauthorized: sign in to set up two-factor authentication.');

  try {
    const record = await redisUserStore.findById(session.user.id);
    if (!record) return codedRefusal(404, undefined, 'Account not found.');
    if (record.twoFactorEnabled && record.twoFactorSecret) {
      return refusal(400, 'two_factor_state', 'Two-factor authentication is already enabled.');
    }
    const secret = generateTotpSecret();
    const updated = await redisUserStore.updateUser(record.id, {
      twoFactorPendingSecret: sealTotpSecret(secret, record.id),
      twoFactorPendingAt: Date.now(),
    });
    if (!updated) return codedRefusal(404, undefined, 'Account not found.');
    return NextResponse.json({
      success: true,
      secret,
      otpauthUrl: buildOtpAuthUrl(record.email, secret),
    });
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/2fa/setup', err, 'Two-factor setup failed on the server.');
  }
}
