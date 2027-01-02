import { NextRequest, NextResponse } from 'next/server';
import { readJsonObject } from '@/lib/api/json-body';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { isEmailVerified } from '@/lib/auth/email-verified';
import { consumePasskeyChallenge, createPasskey, sanitizePasskey } from '@/lib/auth/passkey-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import {
  MAX_PASSKEYS_PER_USER,
  normalizePasskeyLabel,
  sanitizePasskeyTransports,
  verifyPasskeyRegistration,
  WebAuthnVerificationError,
} from '@/lib/auth/webauthn';
import { createLogger } from '@/lib/logger';
import type { AuthErrorCode } from '@/lib/refusal-codes';

const log = createLogger('api/auth/passkeys/register/verify');
const refusal = codedRefusal<AuthErrorCode>;

export const dynamic = 'force-dynamic';

interface RegistrationCredentialInput {
  claimedCredentialId?: string;
  clientDataJSON: string;
  attestationObject: string;
  transports?: string[];
}

function parseRegistrationCredential(body: Record<string, unknown>): RegistrationCredentialInput | null {
  const credential = body.credential;
  if (typeof credential !== 'object' || credential === null || Array.isArray(credential)) return null;
  const credObj = credential as Record<string, unknown>;
  const response = credObj.response;
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return null;
  const resObj = response as Record<string, unknown>;
  const clientDataJSON = typeof resObj.clientDataJSON === 'string' ? resObj.clientDataJSON : '';
  const attestationObject = typeof resObj.attestationObject === 'string' ? resObj.attestationObject : '';
  if (!clientDataJSON || !attestationObject) return null;

  let claimedCredentialId: string | undefined;
  if (typeof credObj.id === 'string' && credObj.id.length > 0) {
    claimedCredentialId = credObj.id;
  } else if (typeof credObj.rawId === 'string' && credObj.rawId.length > 0) {
    claimedCredentialId = credObj.rawId;
  }

  return {
    claimedCredentialId,
    clientDataJSON,
    attestationObject,
    transports: sanitizePasskeyTransports(resObj.transports ?? credObj.transports),
  };
}

/** Verifies a WebAuthn registration ceremony and stores the new passkey bound to the signed-in user. */
export async function POST(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) {
    return codedRefusal(401, undefined, 'Unauthorized: sign in to register a passkey.');
  }

  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');

  const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
  const credentialInput = parseRegistrationCredential(body);
  if (!challengeId || !credentialInput) {
    return refusal(400, 'missing_fields', 'challengeId and credential attestation response are required.');
  }

  let label: string;
  try {
    label = normalizePasskeyLabel(body.label);
  } catch (err) {
    const message = err instanceof WebAuthnVerificationError ? err.message : 'Invalid passkey label.';
    return codedRefusal(400, undefined, message);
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

    const challenge = await consumePasskeyChallenge(challengeId);
    if (!challenge || challenge.kind !== 'register' || challenge.userId !== record.id) {
      return refusal(401, 'invalid_token', 'Passkey registration challenge is invalid or expired.');
    }

    let verified;
    try {
      verified = verifyPasskeyRegistration({
        clientDataJSON: credentialInput.clientDataJSON,
        attestationObject: credentialInput.attestationObject,
        expectedChallenge: challenge.challenge,
        expectedOrigin: challenge.origin,
        expectedRpId: challenge.rpId,
        claimedCredentialId: credentialInput.claimedCredentialId,
      });
    } catch (err) {
      const detail = err instanceof WebAuthnVerificationError ? err.message : 'Passkey registration verification failed.';
      return refusal(400, 'invalid_credentials', detail);
    }

    const outcome = await createPasskey({
      id: verified.credentialId,
      userId: record.id,
      publicKeyCose: verified.publicKeyCose,
      algorithm: verified.algorithm,
      counter: verified.counter,
      label,
      ...(credentialInput.transports ? { transports: credentialInput.transports } : {}),
      createdAt: Date.now(),
    });

    if (outcome.status === 'duplicate') {
      return codedRefusal(409, undefined, 'This passkey credential is already registered.');
    }
    if (outcome.status === 'limit_reached') {
      return codedRefusal(400, undefined, `You can register at most ${MAX_PASSKEYS_PER_USER} passkeys per account.`);
    }

    log.info('auth_audit', {
      event: 'passkey.registered',
      userId: record.id,
      algorithm: verified.algorithm,
    });

    return NextResponse.json(
      {
        success: true,
        passkey: sanitizePasskey(outcome.passkey),
      },
      { status: 201, headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/passkeys/register/verify', err, 'Passkey registration failed on the server.');
  }
}
