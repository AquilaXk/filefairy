import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as listPasskeysRoute } from '../src/app/api/auth/passkeys/route';
import { POST as registerOptionsRoute } from '../src/app/api/auth/passkeys/register/options/route';
import { POST as registerVerifyRoute } from '../src/app/api/auth/passkeys/register/verify/route';
import { POST as loginOptionsRoute } from '../src/app/api/auth/passkeys/login/options/route';
import { POST as loginVerifyRoute } from '../src/app/api/auth/passkeys/login/verify/route';
import { DELETE as deletePasskeyRoute } from '../src/app/api/auth/passkeys/[id]/route';
import { hashPassword } from '../src/lib/auth/crypto';
import { eraseAccount, planAccountErasure } from '../src/lib/auth/erase-account';
import { resetLoginRateLimiterStore } from '../src/lib/auth/login-rate-limiter';
import {
  consumePasskeyChallenge,
  createPasskey,
  createPasskeyChallenge,
  deleteAllPasskeysForUser,
  deletePasskey,
  findPasskeyById,
  listPasskeysForUser,
  passkeyRecordKey,
  recordPasskeyUse,
  resetPasskeyStore,
  sanitizePasskey,
  userPasskeysIndexKey,
} from '../src/lib/auth/passkey-store';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { createSessionCookie, createSessionToken, getSessionFromRequest } from '../src/lib/auth/session';
import { revokeStandingAccess } from '../src/lib/auth/standing-access';
import { generateTotpSecret, sealTotpSecret } from '../src/lib/auth/totp';
import { coseKeyToPublicKey, MAX_PASSKEYS_PER_USER, WebAuthnVerificationError } from '../src/lib/auth/webauthn';
import { CborDecodeError, decodeCborExact, decodeCborPrefix, MAX_CBOR_BYTES, MAX_CBOR_ITEMS } from '../src/lib/auth/webauthn-cbor';
import { TERMS_VERSION } from '../src/lib/legal/documents';

const ORIGIN = 'http://localhost:3000';
const RP_ID = 'localhost';

// Minimal deterministic CBOR encoder used ONLY in tests to build real RFC 8949 WebAuthn payloads from real node:crypto keys.
function cborHeader(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  if (value < 65536) {
    const buf = Buffer.alloc(3);
    buf[0] = (major << 5) | 25;
    buf.writeUInt16BE(value, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = (major << 5) | 26;
  buf.writeUInt32BE(value, 1);
  return buf;
}

function encodeCbor(value: unknown): Buffer {
  if (typeof value === 'number') {
    return value >= 0 ? cborHeader(0, value) : cborHeader(1, -1 - value);
  }
  if (typeof value === 'string') {
    const utf8 = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHeader(3, utf8.length), utf8]);
  }
  if (value instanceof Uint8Array) {
    return Buffer.concat([cborHeader(2, value.length), Buffer.from(value)]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([cborHeader(4, value.length), ...value.map(encodeCbor)]);
  }
  if (value instanceof Map) {
    const parts: Buffer[] = [cborHeader(5, value.size)];
    for (const [k, v] of value.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported test CBOR value: ${typeof value}`);
}

interface RealAuthenticator {
  credentialId: string;
  credentialIdBytes: Buffer;
  algorithm: -7 | -257 | -8;
  privateKey: crypto.KeyObject;
  cosePublicKey: Buffer;
  counter: number;
}

function createRealAuthenticator(algorithm: -7 | -257 | -8, initialCounter = 0): RealAuthenticator {
  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');
  let privateKey: crypto.KeyObject;
  let coseMap: Map<number, unknown>;

  if (algorithm === -7) {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: 'jwk' });
    coseMap = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, 'base64url')],
      [-3, Buffer.from(jwk.y!, 'base64url')],
    ]);
  } else if (algorithm === -257) {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: 'jwk' });
    coseMap = new Map<number, unknown>([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(jwk.n!, 'base64url')],
      [-2, Buffer.from(jwk.e!, 'base64url')],
    ]);
  } else {
    const pair = crypto.generateKeyPairSync('ed25519');
    privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: 'jwk' });
    coseMap = new Map<number, unknown>([
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, Buffer.from(jwk.x!, 'base64url')],
    ]);
  }

  return {
    credentialId,
    credentialIdBytes,
    algorithm,
    privateKey,
    cosePublicKey: encodeCbor(coseMap),
    counter: initialCounter,
  };
}

function buildRegistrationPayload(
  auth: RealAuthenticator,
  challenge: string,
  overrides?: {
    type?: string;
    origin?: string;
    rpId?: string;
    flags?: number;
    crossOrigin?: boolean;
    counter?: number;
  }
) {
  const clientDataObj: Record<string, unknown> = {
    type: overrides?.type ?? 'webauthn.create',
    challenge,
    origin: overrides?.origin ?? ORIGIN,
  };
  if (overrides?.crossOrigin !== undefined) clientDataObj.crossOrigin = overrides.crossOrigin;
  const clientDataJSON = Buffer.from(JSON.stringify(clientDataObj), 'utf8').toString('base64url');

  const rpIdHash = crypto.createHash('sha256').update(overrides?.rpId ?? RP_ID, 'utf8').digest();
  const flags = Buffer.from([overrides?.flags ?? (0x01 | 0x04 | 0x40)]);
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(overrides?.counter ?? auth.counter, 0);
  const aaguid = Buffer.alloc(16, 0);
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(auth.credentialIdBytes.length, 0);
  const authData = Buffer.concat([rpIdHash, flags, counterBuf, aaguid, credIdLen, auth.credentialIdBytes, auth.cosePublicKey]);

  const attObj = encodeCbor(
    new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ])
  );

  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    response: {
      clientDataJSON,
      attestationObject: attObj.toString('base64url'),
      transports: ['internal', 'hybrid'],
    },
  };
}

function buildAssertionPayload(
  auth: RealAuthenticator,
  challenge: string,
  nextCounter: number,
  overrides?: {
    type?: string;
    origin?: string;
    rpId?: string;
    flags?: number;
    crossOrigin?: boolean;
    signWithKey?: crypto.KeyObject;
    userHandle?: string;
  }
) {
  const clientDataObj: Record<string, unknown> = {
    type: overrides?.type ?? 'webauthn.get',
    challenge,
    origin: overrides?.origin ?? ORIGIN,
  };
  if (overrides?.crossOrigin !== undefined) clientDataObj.crossOrigin = overrides.crossOrigin;
  const clientDataBuf = Buffer.from(JSON.stringify(clientDataObj), 'utf8');

  const rpIdHash = crypto.createHash('sha256').update(overrides?.rpId ?? RP_ID, 'utf8').digest();
  const flags = Buffer.from([overrides?.flags ?? (0x01 | 0x04)]);
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(nextCounter, 0);
  const authData = Buffer.concat([rpIdHash, flags, counterBuf]);

  const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  const signingKey = overrides?.signWithKey ?? auth.privateKey;

  let signature: Buffer;
  if (auth.algorithm === -7) {
    signature = crypto.sign('sha256', signedData, signingKey);
  } else if (auth.algorithm === -257) {
    signature = crypto.sign('sha256', signedData, { key: signingKey, padding: crypto.constants.RSA_PKCS1_PADDING });
  } else {
    signature = crypto.sign(null, signedData, signingKey);
  }

  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    response: {
      clientDataJSON: clientDataBuf.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: signature.toString('base64url'),
      ...(overrides?.userHandle ? { userHandle: overrides.userHandle } : {}),
    },
  };
}

function jsonPost(pathname: string, body: unknown, cookie?: string): NextRequest {
  return new NextRequest(`${ORIGIN}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function sessionCookieFor(user: ReturnType<typeof redisUserStore.sanitizeUser>): string {
  return createSessionCookie(createSessionToken(user)).split(';')[0]!;
}

async function createPasswordUser(email: string) {
  const { hash, salt, iterations } = await hashPassword('StrongPass123!');
  return redisUserStore.createUser({
    email,
    name: 'Passkey User',
    provider: 'email',
    passwordHash: hash,
    salt,
    passwordIterations: iterations,
    emailVerified: true,
    acceptedTermsVersion: TERMS_VERSION,
  });
}

describe('WebAuthn Passkeys', () => {
  beforeEach(() => {
    redisUserStore.resetStore();
    resetPasskeyStore();
    resetLoginRateLimiterStore();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    redisUserStore.resetStore();
    resetPasskeyStore();
    resetLoginRateLimiterStore();
  });

  it.each([
    { name: 'ES256 (P-256)', alg: -7 as const },
    { name: 'RS256 (RSA-2048)', alg: -257 as const },
    { name: 'EdDSA (Ed25519)', alg: -8 as const },
  ])('completes real cryptographic registration, listing, discoverable & email-scoped login, and deletion for $name', async ({ alg }) => {
    const user = await createPasswordUser(`pk_${alg}@example.com`);
    const cookie = sessionCookieFor(redisUserStore.sanitizeUser(user));
    const authenticator = createRealAuthenticator(alg, 0);

    // 1. Register options
    const optRes = await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookie));
    expect(optRes.status).toBe(200);
    const optJson = await optRes.json();
    expect(optJson.challengeId).toBeTruthy();
    expect(Buffer.from(optJson.options.challenge, 'base64url').length).toBe(32);
    expect(optJson.options.rp.id).toBe(RP_ID);

    // 2. Register verify
    const regCred = buildRegistrationPayload(authenticator, optJson.options.challenge);
    const verRes = await registerVerifyRoute(
      jsonPost('/api/auth/passkeys/register/verify', { challengeId: optJson.challengeId, label: `My ${alg} Key`, credential: regCred }, cookie)
    );
    expect(verRes.status).toBe(201);
    const verJson = await verRes.json();
    expect(verJson.passkey).toMatchObject({
      id: authenticator.credentialId,
      label: `My ${alg} Key`,
      transports: ['internal', 'hybrid'],
    });
    expect(verJson.passkey.publicKeyCose).toBeUndefined();
    expect(verJson.passkey.counter).toBeUndefined();

    // 3. List passkeys never exposes COSE public key or counter
    const listRes = await listPasskeysRoute(new NextRequest(`${ORIGIN}/api/auth/passkeys`, { headers: { cookie } }));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.passkeys).toHaveLength(1);
    expect(listJson.passkeys[0].id).toBe(authenticator.credentialId);
    expect(listJson.passkeys[0].publicKeyCose).toBeUndefined();
    expect(listJson.passkeys[0].algorithm).toBeUndefined();
    expect(listJson.passkeys[0].counter).toBeUndefined();

    // 4. Discoverable (usernameless) login: 0 -> 0 counter allowed per WebAuthn spec
    const discOptRes = await loginOptionsRoute(new NextRequest(`${ORIGIN}/api/auth/passkeys/login/options`, { method: 'POST' }));
    expect(discOptRes.status).toBe(200);
    const discOpt = await discOptRes.json();
    expect(discOpt.options.allowCredentials).toBeUndefined();

    const assertion0 = buildAssertionPayload(authenticator, discOpt.options.challenge, 0, {
      userHandle: Buffer.from(user.id, 'utf8').toString('base64url'),
    });
    const discLoginRes = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', { challengeId: discOpt.challengeId, credential: assertion0 })
    );
    expect(discLoginRes.status).toBe(200);
    const setCookie = discLoginRes.headers.get('set-cookie')!;
    expect(setCookie).toContain('easyconvert_session=');
    const authedUser = await getSessionFromRequest(
      new NextRequest(`${ORIGIN}/api/auth/me`, { headers: { cookie: setCookie.split(';')[0]! } })
    );
    expect(authedUser?.id).toBe(user.id);

    // 5. Email-scoped login with advancing counter (0 -> 5)
    const scopedOptRes = await loginOptionsRoute(jsonPost('/api/auth/passkeys/login/options', { email: user.email }));
    expect(scopedOptRes.status).toBe(200);
    const scopedOpt = await scopedOptRes.json();
    expect(scopedOpt.options.allowCredentials).toEqual([
      { type: 'public-key', id: authenticator.credentialId, transports: ['internal', 'hybrid'] },
    ]);

    const assertion5 = buildAssertionPayload(authenticator, scopedOpt.options.challenge, 5);
    const scopedLoginRes = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', { challengeId: scopedOpt.challengeId, credential: assertion5 })
    );
    expect(scopedLoginRes.status).toBe(200);
    const storedAfter = await findPasskeyById(authenticator.credentialId);
    expect(storedAfter?.counter).toBe(5);
    expect(typeof storedAfter?.lastUsedAt).toBe('number');

    // 6. Delete passkey (allowed because account has password)
    const delRes = await deletePasskeyRoute(
      new NextRequest(`${ORIGIN}/api/auth/passkeys/${encodeURIComponent(authenticator.credentialId)}`, {
        method: 'DELETE',
        headers: { cookie },
      }),
      { params: Promise.resolve({ id: authenticator.credentialId }) }
    );
    expect(delRes.status).toBe(200);
    expect(await findPasskeyById(authenticator.credentialId)).toBeNull();
  });

  it('rejects challenge replay, wrong origin, wrong rpIdHash, missing UP flag, tampered signature, and counter rollback', async () => {
    const user = await createPasswordUser('sec@example.com');
    const cookie = sessionCookieFor(redisUserStore.sanitizeUser(user));
    const auth = createRealAuthenticator(-7, 10);

    // Wrong origin on registration
    const opt1 = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookie))).json();
    const badOrigin = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        {
          challengeId: opt1.challengeId,
          credential: buildRegistrationPayload(auth, opt1.options.challenge, { origin: 'http://localhost:3000.evil.test' }),
        },
        cookie
      )
    );
    expect(badOrigin.status).toBe(400);

    // Replay of consumed registration challenge -> 401
    const replayReg = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        {
          challengeId: opt1.challengeId,
          credential: buildRegistrationPayload(auth, opt1.options.challenge),
        },
        cookie
      )
    );
    expect(replayReg.status).toBe(401);

    // Missing UP flag on registration -> 400
    const opt2 = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookie))).json();
    const noUp = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        {
          challengeId: opt2.challengeId,
          credential: buildRegistrationPayload(auth, opt2.options.challenge, { flags: 0x40 }),
        },
        cookie
      )
    );
    expect(noUp.status).toBe(400);

    // Wrong rpIdHash on registration -> 400
    const opt3 = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookie))).json();
    const badRp = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        {
          challengeId: opt3.challengeId,
          credential: buildRegistrationPayload(auth, opt3.options.challenge, { rpId: 'evil.test' }),
        },
        cookie
      )
    );
    expect(badRp.status).toBe(400);

    // Valid registration with initial counter = 10
    const optOk = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookie))).json();
    const regOk = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        { challengeId: optOk.challengeId, credential: buildRegistrationPayload(auth, optOk.options.challenge) },
        cookie
      )
    );
    expect(regOk.status).toBe(201);

    // Counter rollback (10 -> 10, 10 -> 5, 10 -> 0) must ALL be rejected
    for (const badCounter of [10, 5, 0]) {
      const lOpt = await (await loginOptionsRoute(jsonPost('/api/auth/passkeys/login/options', {}))).json();
      const res = await loginVerifyRoute(
        jsonPost('/api/auth/passkeys/login/verify', {
          challengeId: lOpt.challengeId,
          credential: buildAssertionPayload(auth, lOpt.options.challenge, badCounter),
        })
      );
      expect(res.status, `counter ${badCounter}`).toBe(401);
    }

    // Wrong signature (signed by different keypair) rejected
    const rogue = createRealAuthenticator(-7);
    const lOptSig = await (await loginOptionsRoute(jsonPost('/api/auth/passkeys/login/options', {}))).json();
    const badSigRes = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', {
        challengeId: lOptSig.challengeId,
        credential: buildAssertionPayload(auth, lOptSig.options.challenge, 11, { signWithKey: rogue.privateKey }),
      })
    );
    expect(badSigRes.status).toBe(401);

    // Replay of consumed login challenge rejected even with valid counter
    const lOptReplay = await (await loginOptionsRoute(jsonPost('/api/auth/passkeys/login/options', {}))).json();
    const validLogin = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', {
        challengeId: lOptReplay.challengeId,
        credential: buildAssertionPayload(auth, lOptReplay.options.challenge, 11),
      })
    );
    expect(validLogin.status).toBe(200);

    const replayLogin = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', {
        challengeId: lOptReplay.challengeId,
        credential: buildAssertionPayload(auth, lOptReplay.options.challenge, 12),
      })
    );
    expect(replayLogin.status).toBe(401);
  });

  it('enforces max 10 passkeys cap, duplicate rejection, cross-user ownership, lockout prevention, and erasure cleanup', async () => {
    const userA = await createPasswordUser('usera@example.com');
    const userB = await createPasswordUser('userb@example.com');
    const cookieA = sessionCookieFor(redisUserStore.sanitizeUser(userA));
    const cookieB = sessionCookieFor(redisUserStore.sanitizeUser(userB));

    // Register 10 passkeys for userA
    const registeredIds: string[] = [];
    for (let i = 0; i < MAX_PASSKEYS_PER_USER; i++) {
      const auth = createRealAuthenticator(-7);
      const opt = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookieA))).json();
      const res = await registerVerifyRoute(
        jsonPost(
          '/api/auth/passkeys/register/verify',
          { challengeId: opt.challengeId, label: `Key ${i + 1}`, credential: buildRegistrationPayload(auth, opt.options.challenge) },
          cookieA
        )
      );
      expect(res.status).toBe(201);
      registeredIds.push(auth.credentialId);
    }

    // 11th registration options refused with 400
    const opt11 = await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookieA));
    expect(opt11.status).toBe(400);

    // Cross-user deletion must return 404 and preserve userA's passkey
    const crossDel = await deletePasskeyRoute(
      new NextRequest(`${ORIGIN}/api/auth/passkeys/${encodeURIComponent(registeredIds[0]!)}`, {
        method: 'DELETE',
        headers: { cookie: cookieB },
      }),
      { params: Promise.resolve({ id: registeredIds[0]! }) }
    );
    expect(crossDel.status).toBe(404);
    expect(await findPasskeyById(registeredIds[0]!)).not.toBeNull();

    // Label > 64 chars rejected
    const optB = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookieB))).json();
    const authB = createRealAuthenticator(-8);
    const longLabel = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        {
          challengeId: optB.challengeId,
          label: 'x'.repeat(65),
          credential: buildRegistrationPayload(authB, optB.options.challenge),
        },
        cookieB
      )
    );
    expect(longLabel.status).toBe(400);

    // Lockout prevention: passwordless account with no OAuth cannot delete its sole passkey
    const passkeyOnlyUser = await redisUserStore.createUser({
      email: 'passkey-only@example.com',
      name: 'Passkey Only',
      provider: 'email',
      emailVerified: true,
      acceptedTermsVersion: TERMS_VERSION,
    });
    const cookieOnly = sessionCookieFor(redisUserStore.sanitizeUser(passkeyOnlyUser));
    const soleAuth = createRealAuthenticator(-7);
    const optSole = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookieOnly))).json();
    expect(
      (
        await registerVerifyRoute(
          jsonPost(
            '/api/auth/passkeys/register/verify',
            { challengeId: optSole.challengeId, credential: buildRegistrationPayload(soleAuth, optSole.options.challenge) },
            cookieOnly
          )
        )
      ).status
    ).toBe(201);

    const soleDelete = await deletePasskeyRoute(
      new NextRequest(`${ORIGIN}/api/auth/passkeys/${encodeURIComponent(soleAuth.credentialId)}`, {
        method: 'DELETE',
        headers: { cookie: cookieOnly },
      }),
      { params: Promise.resolve({ id: soleAuth.credentialId }) }
    );
    expect(soleDelete.status).toBe(400);
    expect(await findPasskeyById(soleAuth.credentialId)).not.toBeNull();

    // Account erasure deletes all passkeys cleanly
    const plan = await planAccountErasure(userA.id);
    expect(plan?.passkeyIds).toHaveLength(MAX_PASSKEYS_PER_USER);
    await eraseAccount(plan!, { drainMs: 0 });
    expect(await listPasskeysForUser(userA.id)).toEqual([]);
    for (const id of registeredIds) {
      expect(await findPasskeyById(id)).toBeNull();
    }
  });

  it('rejects malicious CBOR payloads (depth bomb, indefinite length, duplicate keys, oversized, trailing bytes)', () => {
    // Indefinite-length map (0xbf ... 0xff)
    expect(() => decodeCborExact(new Uint8Array([0xbf, 0xff]))).toThrow(CborDecodeError);
    // Deeply nested array (> MAX_CBOR_DEPTH = 8)
    const nested = new Uint8Array([0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x00]);
    expect(() => decodeCborExact(nested)).toThrow(CborDecodeError);
    // Duplicate map keys: { 1: 2, 1: 3 }
    expect(() => decodeCborExact(new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x03]))).toThrow(CborDecodeError);
    // Trailing garbage byte
    expect(() => decodeCborExact(new Uint8Array([0x01, 0x02]))).toThrow(CborDecodeError);
    // Oversized CBOR buffer (> 16 KiB)
    expect(() => decodeCborExact(new Uint8Array(16 * 1024 + 1))).toThrow(CborDecodeError);
  });

  it('rate-limits passkey login options and verify requests with 429 and Retry-After', async () => {
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
    let lastStatus = 200;
    let retryAfter: string | null = null;
    for (let i = 0; i < 25; i++) {
      const res = await loginOptionsRoute(
        new NextRequest(`${ORIGIN}/api/auth/passkeys/login/options`, {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.55' },
        })
      );
      lastStatus = res.status;
      retryAfter = res.headers.get('retry-after');
      if (lastStatus === 429) break;
    }
    expect(lastStatus).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);

    // Email-scoped rate limiting works even for unattributed clients
    vi.stubEnv('TRUSTED_PROXIES', '');
    let emailStatus = 200;
    for (let i = 0; i < 15; i++) {
      const res = await loginOptionsRoute(
        jsonPost('/api/auth/passkeys/login/options', { email: 'ratelimit-target@example.com' })
      );
      emailStatus = res.status;
      if (emailStatus === 429) break;
    }
    expect(emailStatus).toBe(429);
  });

  it('refuses passkey registration for unverified accounts and revokes standing passkeys in revokeStandingAccess', async () => {
    // Blocker #1a: unverified email account cannot start or verify passkey registration
    const { hash, salt, iterations } = await hashPassword('StrongPass123!');
    const unverified = await redisUserStore.createUser({
      email: 'unverified-pk@example.com',
      name: 'Unverified User',
      provider: 'email',
      passwordHash: hash,
      salt,
      passwordIterations: iterations,
      emailVerified: false,
      acceptedTermsVersion: TERMS_VERSION,
    });
    const unverifiedCookie = sessionCookieFor(redisUserStore.sanitizeUser(unverified));
    const optDenied = await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, unverifiedCookie));
    expect(optDenied.status).toBe(403);

    const directChallenge = await createPasskeyChallenge({
      kind: 'register',
      userId: unverified.id,
      rpId: RP_ID,
      origin: ORIGIN,
    });
    const auth = createRealAuthenticator(-7);
    const verDenied = await registerVerifyRoute(
      jsonPost(
        '/api/auth/passkeys/register/verify',
        { challengeId: directChallenge.challengeId, credential: buildRegistrationPayload(auth, directChallenge.challenge) },
        unverifiedCookie
      )
    );
    expect(verDenied.status).toBe(403);
    expect(await listPasskeysForUser(unverified.id)).toEqual([]);

    // Blocker #1b: revokeStandingAccess purges passkeys created before cutoff, or all when cutoff omitted
    const oldPasskey = createRealAuthenticator(-7);
    const newPasskey = createRealAuthenticator(-8);
    await createPasskey({
      id: oldPasskey.credentialId,
      userId: unverified.id,
      publicKeyCose: oldPasskey.cosePublicKey.toString('base64url'),
      algorithm: -7,
      counter: 0,
      label: 'Pre-verification squatter key',
      createdAt: 1_000,
    });
    await createPasskey({
      id: newPasskey.credentialId,
      userId: unverified.id,
      publicKeyCose: newPasskey.cosePublicKey.toString('base64url'),
      algorithm: -8,
      counter: 0,
      label: 'Post-verification owner key',
      createdAt: 5_000,
    });

    await revokeStandingAccess(unverified.id, 3_000);
    expect(await findPasskeyById(oldPasskey.credentialId)).toBeNull();
    expect(await findPasskeyById(newPasskey.credentialId)).not.toBeNull();

    await revokeStandingAccess(unverified.id);
    expect(await findPasskeyById(newPasskey.credentialId)).toBeNull();
    expect(await listPasskeysForUser(unverified.id)).toEqual([]);
  });

  it('requires TOTP 2FA challenge on UV=false passkey assertions when 2FA is enabled, and allows UV=true', async () => {
    // Blocker #3 regression
    const user = await createPasswordUser('pk-2fa@example.com');
    const cookie = sessionCookieFor(redisUserStore.sanitizeUser(user));
    const auth = createRealAuthenticator(-7, 0);

    const regOpt = await (await registerOptionsRoute(jsonPost('/api/auth/passkeys/register/options', {}, cookie))).json();
    expect(
      (
        await registerVerifyRoute(
          jsonPost(
            '/api/auth/passkeys/register/verify',
            { challengeId: regOpt.challengeId, credential: buildRegistrationPayload(auth, regOpt.options.challenge) },
            cookie
          )
        )
      ).status
    ).toBe(201);

    const totpSecret = generateTotpSecret();
    await redisUserStore.updateUser(user.id, {
      twoFactorEnabled: true,
      twoFactorSecret: sealTotpSecret(totpSecret, user.id),
    });

    // UV=false (flags = 0x01 only): must return 2FA challenge and NO session cookie
    const optUvFalse = await (await loginOptionsRoute(jsonPost('/api/auth/passkeys/login/options', {}))).json();
    const resUvFalse = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', {
        challengeId: optUvFalse.challengeId,
        credential: buildAssertionPayload(auth, optUvFalse.options.challenge, 1, { flags: 0x01 }),
      })
    );
    expect(resUvFalse.status).toBe(200);
    const bodyUvFalse = await resUvFalse.json();
    expect(bodyUvFalse.requiresTwoFactor).toBe(true);
    expect(bodyUvFalse.twoFactorRequired).toBe(true);
    expect(typeof bodyUvFalse.challengeToken).toBe('string');
    expect(resUvFalse.headers.get('set-cookie')).toBeNull();

    // UV=true (flags = 0x01 | 0x04): multi-factor passkey completes sign-in with session cookie
    const optUvTrue = await (await loginOptionsRoute(jsonPost('/api/auth/passkeys/login/options', {}))).json();
    const resUvTrue = await loginVerifyRoute(
      jsonPost('/api/auth/passkeys/login/verify', {
        challengeId: optUvTrue.challengeId,
        credential: buildAssertionPayload(auth, optUvTrue.options.challenge, 2, { flags: 0x01 | 0x04 }),
      })
    );
    expect(resUvTrue.status).toBe(200);
    expect(resUvTrue.headers.get('set-cookie')).toContain('easyconvert_session=');
  });

  it('rejects RS256 keys with leading-zero-padded weak modulus or leading-zero exponent', () => {
    // Blocker #4 regression: 512-bit RSA modulus left-padded with 192 zero bytes to 256 bytes
    const weakRsa = crypto.generateKeyPairSync('rsa', { modulusLength: 512 });
    const weakJwk = weakRsa.publicKey.export({ format: 'jwk' });
    const weakN = Buffer.from(weakJwk.n!, 'base64url');
    const paddedN = Buffer.concat([Buffer.alloc(256 - weakN.length, 0), weakN]);
    const validE = Buffer.from(weakJwk.e!, 'base64url');

    const paddedModulusMap = new Map<number, number | Uint8Array>([
      [1, 3],
      [3, -257],
      [-1, new Uint8Array(paddedN)],
      [-2, new Uint8Array(validE)],
    ]);
    expect(() => coseKeyToPublicKey(paddedModulusMap)).toThrow(WebAuthnVerificationError);

    // Leading zero on exponent must also be rejected
    const strongRsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const strongJwk = strongRsa.publicKey.export({ format: 'jwk' });
    const paddedE = Buffer.concat([Buffer.from([0x00]), Buffer.from(strongJwk.e!, 'base64url')]);
    const paddedExpMap = new Map<number, number | Uint8Array>([
      [1, 3],
      [3, -257],
      [-1, new Uint8Array(Buffer.from(strongJwk.n!, 'base64url'))],
      [-2, new Uint8Array(paddedE)],
    ]);
    expect(() => coseKeyToPublicKey(paddedExpMap)).toThrow(WebAuthnVerificationError);
  });

  it('decodes RFC 8949 integer widths, simple values, and rejects malformed/oversized CBOR fail-closed', () => {
    // 1-byte, 2-byte, 4-byte, and safe 8-byte unsigned integers plus simple values false/true/null
    expect(decodeCborExact(new Uint8Array([0x18, 0x2a]))).toBe(42);
    expect(decodeCborExact(new Uint8Array([0x19, 0x01, 0x00]))).toBe(256);
    expect(decodeCborExact(new Uint8Array([0x1a, 0x00, 0x01, 0x00, 0x00]))).toBe(65536);
    const safeU64 = Buffer.alloc(9);
    safeU64[0] = 0x1b;
    safeU64.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER), 1);
    expect(decodeCborExact(new Uint8Array(safeU64))).toBe(Number.MAX_SAFE_INTEGER);
    expect(decodeCborExact(new Uint8Array([0xf4]))).toBe(false);
    expect(decodeCborExact(new Uint8Array([0xf5]))).toBe(true);
    expect(decodeCborExact(new Uint8Array([0xf6]))).toBeNull();
    expect(decodeCborExact(encodeCbor([1, 'ok', new Uint8Array([9])]))).toEqual([1, 'ok', new Uint8Array([9])]);

    // Truncated 1/2/4/8-byte integers, unsafe 64-bit integer, unsafe negative integer, unsupported additional info
    const unsafeU64 = Buffer.alloc(9);
    unsafeU64[0] = 0x1b;
    unsafeU64.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 1);
    const unsafeNeg = Buffer.alloc(9);
    unsafeNeg[0] = 0x3b;
    unsafeNeg.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER), 1);

    const invalidInputs: Array<[string, Uint8Array, string]> = [
      ['empty', new Uint8Array([]), 'CBOR input must be a non-empty Uint8Array'],
      ['oversized', new Uint8Array(MAX_CBOR_BYTES + 1), `CBOR input exceeds ${MAX_CBOR_BYTES} byte limit`],
      ['trunc1', new Uint8Array([0x18]), 'CBOR truncated 1-byte argument'],
      ['trunc2', new Uint8Array([0x19, 0x01]), 'CBOR truncated 2-byte argument'],
      ['trunc4', new Uint8Array([0x1a, 0x00, 0x01]), 'CBOR truncated 4-byte argument'],
      ['trunc8', new Uint8Array([0x1b, 0x00, 0x01, 0x02]), 'CBOR truncated 8-byte argument'],
      ['unsafeU64', new Uint8Array(unsafeU64), 'CBOR 64-bit integer exceeds safe integer range'],
      ['unsafeNeg', new Uint8Array(unsafeNeg), 'CBOR negative integer exceeds safe integer range'],
      ['reserved28', new Uint8Array([0x1c]), 'CBOR unsupported additional info 28'],
      ['indefinite', new Uint8Array([0x5f]), 'CBOR unsupported additional info 31'],
      ['badUtf8', new Uint8Array([0x62, 0xff, 0xfe]), 'CBOR invalid UTF-8 text string'],
      ['bytesOob', new Uint8Array([0x45, 0x01, 0x02]), 'CBOR byte/text string length exceeds input bounds'],
      ['arrayTooLong', new Uint8Array([0x98, MAX_CBOR_ITEMS + 1]), 'CBOR array exceeds maximum item limit'],
      ['mapTooLong', new Uint8Array([0xb8, MAX_CBOR_ITEMS + 1]), 'CBOR map exceeds maximum item limit'],
      ['badMapKey', new Uint8Array([0xa1, 0xf5, 0x01]), 'CBOR map key must be an integer or text string'],
      ['dupMapKey', new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x03]), 'CBOR map contains duplicate key'],
      ['unsupportedSimple', new Uint8Array([0xf7]), 'CBOR unsupported simple/float value 23'],
      ['unsupportedMajor6', new Uint8Array([0xc0, 0x00]), 'CBOR unsupported major type 6'],
      ['trailingBytes', new Uint8Array([0x01, 0x02]), 'CBOR input contains trailing bytes'],
      ['truncatedArrayItem', new Uint8Array([0x82, 0x01]), 'CBOR unexpected end of input'],
    ];
    for (const [label, bytes, expectedMsg] of invalidInputs) {
      let caught: unknown;
      try {
        decodeCborExact(bytes);
      } catch (e) {
        caught = e;
      }
      expect(caught, label).toBeInstanceOf(CborDecodeError);
      expect((caught as Error).message, label).toBe(expectedMsg);
    }

    // Too many items total and out-of-bounds startOffset
    const manyItems = new Uint8Array(MAX_CBOR_ITEMS + 2);
    manyItems[0] = 0x98;
    manyItems[1] = MAX_CBOR_ITEMS;
    expect(() => decodeCborExact(manyItems)).toThrow('CBOR item count exceeds limit');
    expect(() => decodeCborPrefix(new Uint8Array([0x01]), 1)).toThrow('CBOR start offset out of bounds');
    expect(() => decodeCborPrefix(new Uint8Array([0x01]), -1)).toThrow('CBOR start offset out of bounds');
  });

  it('exercises passkey-store Redis paths, fail-closed errors, sanitizePasskey, and local edge cases', async () => {
    expect(sanitizePasskey({
      id: 'cred-s',
      userId: 'u1',
      label: 'MacBook',
      publicKeyCose: 'secret-cose',
      algorithm: -7,
      counter: 5,
      createdAt: 1000,
      lastUsedAt: 2000,
      transports: ['internal'],
    })).toEqual({
      id: 'cred-s',
      label: 'MacBook',
      createdAt: 1000,
      lastUsedAt: 2000,
      transports: ['internal'],
    });

    // Guard branches on invalid inputs
    expect(await consumePasskeyChallenge('')).toBeNull();
    expect(await consumePasskeyChallenge('x'.repeat(129))).toBeNull();
    expect(await findPasskeyById('')).toBeNull();
    expect(await listPasskeysForUser('')).toEqual([]);
    expect(await recordPasskeyUse('', 'u1', 1)).toBe('not_found');
    expect(await recordPasskeyUse('c1', 'u1', -1)).toBe('not_found');
    expect(await deletePasskey('', 'c1')).toBe(false);

    // Fake Redis backend covering every Redis branch in passkey-store.ts
    const kv = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const fakeRedis = {
      setex: vi.fn(async (key: string, _ttl: number, val: string) => {
        kv.set(key, val);
        return 'OK';
      }),
      getdel: vi.fn(async (key: string) => {
        const val = kv.get(key) ?? null;
        kv.delete(key);
        return val;
      }),
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
      del: vi.fn(async (...keys: string[]) => {
        let n = 0;
        for (const k of keys) {
          if (kv.delete(k) || sets.delete(k)) n++;
        }
        return n;
      }),
      eval: vi.fn(async (script: string, _numKeys: number, key1: string, argOrKey2: string, ...rest: string[]) => {
        if (script.includes("return 'limit_reached'")) {
          const [credId, rawJson, maxStr] = rest;
          if (kv.has(key1)) return 'duplicate';
          const set = sets.get(argOrKey2) ?? new Set<string>();
          if (set.size >= Number(maxStr)) return 'limit_reached';
          kv.set(key1, rawJson!);
          set.add(credId!);
          sets.set(argOrKey2, set);
          return 'ok';
        }
        if (script.includes("return 'counter_rollback'")) {
          const [nextCountStr, nowStr] = rest;
          const raw = kv.get(key1);
          if (!raw) return 'not_found';
          const rec = JSON.parse(raw) as { userId: string; counter: number; lastUsedAt?: number };
          if (rec.userId !== argOrKey2) return 'not_found';
          const nextCount = Number(nextCountStr);
          if ((rec.counter > 0 || nextCount > 0) && nextCount <= rec.counter) return 'counter_rollback';
          rec.counter = nextCount;
          rec.lastUsedAt = Number(nowStr);
          kv.set(key1, JSON.stringify(rec));
          return 'ok';
        }
        // DELETE_PASSKEY_LUA_SCRIPT
        const [expectedUserId, credId] = rest;
        const raw = kv.get(key1);
        if (!raw) return 0;
        const rec = JSON.parse(raw) as { userId: string };
        if (rec.userId !== expectedUserId) return 0;
        kv.delete(key1);
        sets.get(argOrKey2)?.delete(credId!);
        return 1;
      }),
    };

    const spy = vi.spyOn(redisUserStore, 'getRedisClient').mockReturnValue(fakeRedis as never);
    try {
      const ch = await createPasskeyChallenge({ kind: 'register', rpId: RP_ID, origin: ORIGIN, userId: 'u-redis' });
      expect(await consumePasskeyChallenge(ch.challengeId)).toEqual(ch);
      expect(await consumePasskeyChallenge(ch.challengeId)).toBeNull();
      // Corrupted JSON in Redis challenge returns null cleanly
      kv.set(`${redisUserStore.getKeyPrefix()}passkey_challenge:badjson`, '{not-json');
      expect(await consumePasskeyChallenge('badjson')).toBeNull();

      const rec = {
        id: 'cred-redis-1',
        userId: 'u-redis',
        label: 'Key 1',
        publicKeyCose: 'abc',
        algorithm: -7 as const,
        counter: 1,
        createdAt: 100,
      };
      expect(await createPasskey(rec)).toEqual({ status: 'ok', passkey: rec });
      expect(await createPasskey(rec)).toEqual({ status: 'duplicate' });
      expect(await findPasskeyById('cred-redis-1')).toEqual(rec);
      expect(await findPasskeyById('missing')).toBeNull();

      // Malformed record in mget is skipped while valid record is returned
      sets.get(userPasskeysIndexKey('u-redis'))?.add('corrupt-id');
      kv.set(passkeyRecordKey('corrupt-id'), '{broken');
      expect(await listPasskeysForUser('u-redis')).toEqual([rec]);
      expect(await listPasskeysForUser('no-keys-user')).toEqual([]);

      expect(await recordPasskeyUse('cred-redis-1', 'u-redis', 2, 500)).toBe('ok');
      expect(await recordPasskeyUse('cred-redis-1', 'u-redis', 2, 600)).toBe('counter_rollback');
      expect(await recordPasskeyUse('cred-redis-1', 'other-user', 3, 700)).toBe('not_found');

      expect(await deletePasskey('other-user', 'cred-redis-1')).toBe(false);
      expect(await deletePasskey('u-redis', 'cred-redis-1')).toBe(true);

      // Re-create and test deleteAllPasskeysForUser + limit_reached
      for (let i = 0; i < MAX_PASSKEYS_PER_USER; i++) {
        await createPasskey({ ...rec, id: `cred-r-${i}`, createdAt: 100 + i });
      }
      expect(await createPasskey({ ...rec, id: 'cred-r-over' })).toEqual({ status: 'limit_reached' });
      await deleteAllPasskeysForUser('u-redis');
      expect(await listPasskeysForUser('u-redis')).toEqual([]);

      // Fail-closed Redis error paths
      const boom = new Error('redis down');
      fakeRedis.setex.mockRejectedValueOnce(boom);
      await expect(createPasskeyChallenge({ kind: 'login', rpId: RP_ID, origin: ORIGIN })).rejects.toThrow();
      fakeRedis.getdel.mockRejectedValueOnce(boom);
      await expect(consumePasskeyChallenge('cid')).rejects.toThrow();
      fakeRedis.eval.mockRejectedValueOnce(boom);
      await expect(createPasskey(rec)).rejects.toThrow();
      fakeRedis.get.mockRejectedValueOnce(boom);
      await expect(findPasskeyById('cred-1')).rejects.toThrow();
      fakeRedis.smembers.mockRejectedValueOnce(boom);
      await expect(listPasskeysForUser('u-redis')).rejects.toThrow();
      fakeRedis.eval.mockRejectedValueOnce(boom);
      await expect(recordPasskeyUse('cred-1', 'u-redis', 1)).rejects.toThrow();
      fakeRedis.eval.mockRejectedValueOnce(boom);
      await expect(deletePasskey('u-redis', 'cred-1')).rejects.toThrow();
      fakeRedis.smembers.mockRejectedValueOnce(boom);
      await expect(deleteAllPasskeysForUser('u-redis')).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
