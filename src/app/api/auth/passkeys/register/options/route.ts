import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { isEmailVerified } from '@/lib/auth/email-verified';
import { createPasskeyChallenge, listPasskeysForUser } from '@/lib/auth/passkey-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import {
  MAX_PASSKEYS_PER_USER,
  PASSKEY_CHALLENGE_TTL_SECONDS,
  resolveWebAuthnRpConfig,
  SUPPORTED_PASSKEY_ALGORITHMS,
} from '@/lib/auth/webauthn';

export const dynamic = 'force-dynamic';

/** Generates single-use WebAuthn registration options bound to the signed-in user and RP origin. */
export async function POST(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) {
    return codedRefusal(401, undefined, 'Unauthorized: sign in to register a passkey.');
  }

  try {
    const record = await redisUserStore.findById(session.user.id);
    if (!record) return codedRefusal(404, undefined, 'Account not found.');
    if (typeof record.suspendedAt === 'number') {
      return codedRefusal(403, undefined, 'Forbidden: account is suspended.');
    }
    if (!isEmailVerified(record)) {
      return codedRefusal(403, undefined, 'Verify your email address before registering a passkey.');
    }

    const existingPasskeys = await listPasskeysForUser(record.id);
    if (existingPasskeys.length >= MAX_PASSKEYS_PER_USER) {
      return codedRefusal(400, undefined, `You can register at most ${MAX_PASSKEYS_PER_USER} passkeys per account.`);
    }

    const rp = resolveWebAuthnRpConfig();
    const challengeRecord = await createPasskeyChallenge({
      kind: 'register',
      userId: record.id,
      rpId: rp.rpId,
      origin: rp.origin,
    });

    return NextResponse.json(
      {
        success: true,
        challengeId: challengeRecord.challengeId,
        options: {
          challenge: challengeRecord.challenge,
          rp: { id: rp.rpId, name: rp.rpName },
          user: {
            id: Buffer.from(record.id, 'utf8').toString('base64url'),
            name: record.email,
            displayName: record.name,
          },
          pubKeyCredParams: SUPPORTED_PASSKEY_ALGORITHMS.map((alg) => ({ type: 'public-key' as const, alg })),
          timeout: PASSKEY_CHALLENGE_TTL_SECONDS * 1000,
          attestation: 'none' as const,
          excludeCredentials: existingPasskeys.map((pk) => ({
            type: 'public-key' as const,
            id: pk.id,
            ...(pk.transports && pk.transports.length > 0 ? { transports: pk.transports } : {}),
          })),
          authenticatorSelection: {
            residentKey: 'preferred' as const,
            userVerification: 'preferred' as const,
          },
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/passkeys/register/options', err, 'Failed to create passkey registration options.');
  }
}
