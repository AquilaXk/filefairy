import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import {
  authRateLimitRefusal,
  consumePasskeyAuthRateLimit,
  resolveAuthClientIp,
} from '@/lib/auth/login-rate-limiter';
import { MAX_EMAIL_LENGTH } from '@/lib/auth/mailbox';
import { createPasskeyChallenge, listPasskeysForUser } from '@/lib/auth/passkey-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { PASSKEY_CHALLENGE_TTL_SECONDS, resolveWebAuthnRpConfig } from '@/lib/auth/webauthn';
import type { AuthErrorCode } from '@/lib/refusal-codes';

const refusal = codedRefusal<AuthErrorCode>;
const MAX_OPTIONS_BODY_BYTES = 2048;

export const dynamic = 'force-dynamic';

async function readOptionalJsonObject(req: NextRequest): Promise<Record<string, unknown> | null | 'empty'> {
  const raw = await req.text();
  if (raw.trim().length === 0) return 'empty';
  if (Buffer.byteLength(raw, 'utf8') > MAX_OPTIONS_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Issues a single-use WebAuthn authentication challenge for passkey sign-in.
 * Supports both discoverable/usernameless ceremonies (omit `email`) and email-scoped `allowCredentials`.
 */
export async function POST(req: NextRequest) {
  const parsedBody = await readOptionalJsonObject(req);
  if (parsedBody === null) {
    return refusal(400, 'invalid_json', 'Invalid JSON request payload.');
  }

  const email =
    parsedBody !== 'empty' && typeof parsedBody.email === 'string'
      ? parsedBody.email.trim().toLowerCase()
      : '';

  const resolvedIp = resolveAuthClientIp(req);
  if ('refused' in resolvedIp) return resolvedIp.refused;
  const { clientIp } = resolvedIp;

  try {
    const rateLimit = await consumePasskeyAuthRateLimit('options', clientIp, email || undefined);
    if (!rateLimit.allowed) {
      return authRateLimitRefusal(
        rateLimit.retryAfterSeconds,
        `Too many passkey requests. Please try again in ${rateLimit.retryAfterSeconds} seconds.`
      );
    }

    let boundUserId: string | undefined;
    let allowCredentials: Array<{ type: 'public-key'; id: string; transports?: string[] }> | undefined;

    if (email) {
      allowCredentials = [];
      if (email.length <= MAX_EMAIL_LENGTH) {
        const userRecord = await redisUserStore.findByEmail(email);
        if (userRecord && typeof userRecord.suspendedAt !== 'number') {
          const passkeys = await listPasskeysForUser(userRecord.id);
          if (passkeys.length > 0) {
            boundUserId = userRecord.id;
            allowCredentials = passkeys.map((pk) => ({
              type: 'public-key' as const,
              id: pk.id,
              ...(pk.transports && pk.transports.length > 0 ? { transports: pk.transports } : {}),
            }));
          }
        }
      }
    }

    const rp = resolveWebAuthnRpConfig();
    const challengeRecord = await createPasskeyChallenge({
      kind: 'login',
      userId: boundUserId,
      rpId: rp.rpId,
      origin: rp.origin,
    });

    return NextResponse.json(
      {
        success: true,
        challengeId: challengeRecord.challengeId,
        options: {
          challenge: challengeRecord.challenge,
          rpId: rp.rpId,
          timeout: PASSKEY_CHALLENGE_TTL_SECONDS * 1000,
          userVerification: 'preferred' as const,
          ...(allowCredentials !== undefined ? { allowCredentials } : {}),
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/passkeys/login/options', err, 'Failed to create passkey sign-in options.');
  }
}
