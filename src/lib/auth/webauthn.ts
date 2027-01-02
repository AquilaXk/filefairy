import crypto from 'node:crypto';
import { getAppOrigin } from './oauth';
import type { PasskeyAlgorithm } from './types';
import { CborDecodeError, decodeCborExact, decodeCborPrefix, type CborMapKey, type CborValue } from './webauthn-cbor';

/**
 * Zero-dependency W3C WebAuthn Level 2/3 verifier using Node.js `node:crypto` + bounded RFC 8949 CBOR decoder.
 * Supports COSE_Key algorithms ES256 (-7, ECDSA P-256), RS256 (-257, RSA PKCS#1 v1.5 >= 2048 bits), and EdDSA (-8, Ed25519).
 */

export const PASSKEY_CHALLENGE_BYTES = 32;
export const PASSKEY_CHALLENGE_TTL_SECONDS = 300; // 5 minutes
export const MAX_PASSKEYS_PER_USER = 10;
export const MAX_PASSKEY_LABEL_LENGTH = 64;
export const MAX_CLIENT_DATA_JSON_BYTES = 4096;
export const MAX_ATTESTATION_OBJECT_BYTES = 16 * 1024;
export const MAX_AUTHENTICATOR_DATA_BYTES = 4096;
export const MAX_SIGNATURE_BYTES = 1024;
export const MIN_CREDENTIAL_ID_BYTES = 16;
export const MAX_CREDENTIAL_ID_BYTES = 1024;

export const SUPPORTED_PASSKEY_ALGORITHMS: readonly PasskeyAlgorithm[] = [-7, -257, -8];

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ALLOWED_TRANSPORTS: ReadonlySet<string> = new Set([
  'usb',
  'nfc',
  'ble',
  'smart-card',
  'hybrid',
  'internal',
]);

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL_DATA = 0x40;
const FLAG_EXTENSION_DATA = 0x80;
const MIN_AUTH_DATA_BYTES = 37;
const AAGUID_BYTES = 16;
const MIN_RSA_MODULUS_BYTES = 256; // 2048 bits
const MAX_RSA_MODULUS_BYTES = 512; // 4096 bits

export class WebAuthnVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebAuthnVerificationError';
  }
}

export interface WebAuthnRpConfig {
  rpId: string;
  rpName: string;
  origin: string;
}

export function resolveWebAuthnRpConfig(): WebAuthnRpConfig {
  const origin = getAppOrigin();
  const parsed = new URL(origin);
  return {
    rpId: parsed.hostname.toLowerCase(),
    rpName: 'FileFairy',
    origin: parsed.origin,
  };
}

/** Generates a 32-byte cryptographically random challenge encoded as base64url. */
export function generateWebAuthnChallenge(): string {
  return crypto.randomBytes(PASSKEY_CHALLENGE_BYTES).toString('base64url');
}

/** Strict base64url decoding with byte-length bounds. */
export function decodeBase64UrlBounded(
  input: unknown,
  fieldName: string,
  maxBytes: number,
  minBytes = 1
): Buffer {
  if (typeof input !== 'string' || input.length === 0) {
    throw new WebAuthnVerificationError(`${fieldName} is required`);
  }
  const maxEncodedLen = Math.ceil((maxBytes * 4) / 3) + 4;
  if (input.length > maxEncodedLen || !BASE64URL_RE.test(input)) {
    throw new WebAuthnVerificationError(`${fieldName} is not valid base64url`);
  }
  const buf = Buffer.from(input, 'base64url');
  if (buf.length < minBytes || buf.length > maxBytes) {
    throw new WebAuthnVerificationError(`${fieldName} byte length is out of bounds`);
  }
  return buf;
}

/** Sanitizes and validates an optional passkey label; defaults to `"Passkey"`. */
export function normalizePasskeyLabel(raw: unknown): string {
  if (raw === undefined || raw === null) return 'Passkey';
  if (typeof raw !== 'string') {
    throw new WebAuthnVerificationError('Passkey label must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'Passkey';
  if (trimmed.length > MAX_PASSKEY_LABEL_LENGTH) {
    throw new WebAuthnVerificationError(`Passkey label must be at most ${MAX_PASSKEY_LABEL_LENGTH} characters`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new WebAuthnVerificationError('Passkey label contains invalid control characters');
  }
  return trimmed;
}

/** Filters optional authenticator transport hints to known W3C WebAuthn values. */
export function sanitizePasskeyTransports(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw.slice(0, 8)) {
    if (typeof item === 'string' && ALLOWED_TRANSPORTS.has(item) && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

interface ParsedClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

function verifyClientDataJson(
  clientDataBytes: Buffer,
  expectedType: 'webauthn.create' | 'webauthn.get',
  expectedChallenge: string,
  expectedOrigin: string
): ParsedClientData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(clientDataBytes.toString('utf8'));
  } catch {
    throw new WebAuthnVerificationError('clientDataJSON is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WebAuthnVerificationError('clientDataJSON must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.type !== expectedType) {
    throw new WebAuthnVerificationError(`clientDataJSON.type must be ${expectedType}`);
  }
  if (typeof obj.challenge !== 'string' || !timingSafeEqualStrings(obj.challenge, expectedChallenge)) {
    throw new WebAuthnVerificationError('clientDataJSON.challenge does not match expected challenge');
  }
  if (typeof obj.origin !== 'string' || obj.origin !== expectedOrigin) {
    throw new WebAuthnVerificationError('clientDataJSON.origin does not match expected origin');
  }
  if (obj.crossOrigin === true) {
    throw new WebAuthnVerificationError('Cross-origin WebAuthn ceremonies are not permitted');
  }
  return {
    type: expectedType,
    challenge: obj.challenge,
    origin: obj.origin,
    crossOrigin: typeof obj.crossOrigin === 'boolean' ? obj.crossOrigin : undefined,
  };
}

function expectCborMap(value: CborValue, label: string): Map<CborMapKey, CborValue> {
  if (!(value instanceof Map)) {
    throw new WebAuthnVerificationError(`${label} must be a CBOR map`);
  }
  return value;
}

function expectCborBytes(value: CborValue | undefined, label: string): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new WebAuthnVerificationError(`${label} must be a CBOR byte string`);
  }
  return value;
}

function isRsaExponentValid(eBytes: Uint8Array): boolean {
  if (eBytes.length === 0 || eBytes.length > 8) return false;
  let acc = 0n;
  for (const byte of eBytes) {
    acc = (acc << 8n) | BigInt(byte);
  }
  return acc >= 3n && (acc & 1n) === 1n;
}

/**
 * Parses a COSE_Key CBOR map and constructs a validated Node.js `crypto.KeyObject`.
 * Supports ES256 (-7 / P-256), RS256 (-257 / RSA >= 2048-bit), and EdDSA (-8 / Ed25519).
 */
export function coseKeyToPublicKey(coseMap: Map<CborMapKey, CborValue>): {
  algorithm: PasskeyAlgorithm;
  publicKey: crypto.KeyObject;
} {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  if (alg === -7 && kty === 2) {
    if (coseMap.get(-1) !== 1) {
      throw new WebAuthnVerificationError('ES256 COSE key must use curve P-256 (crv=1)');
    }
    const x = expectCborBytes(coseMap.get(-2), 'COSE EC2 x');
    const y = expectCborBytes(coseMap.get(-3), 'COSE EC2 y');
    if (x.length !== 32 || y.length !== 32) {
      throw new WebAuthnVerificationError('ES256 COSE coordinates must be 32 bytes each');
    }
    try {
      const publicKey = crypto.createPublicKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: Buffer.from(x).toString('base64url'),
          y: Buffer.from(y).toString('base64url'),
        },
        format: 'jwk',
      });
      return { algorithm: -7, publicKey };
    } catch {
      throw new WebAuthnVerificationError('Invalid ES256 public key material');
    }
  }

  if (alg === -257 && kty === 3) {
    const n = expectCborBytes(coseMap.get(-1), 'COSE RSA n');
    const e = expectCborBytes(coseMap.get(-2), 'COSE RSA e');
    if (n.length < MIN_RSA_MODULUS_BYTES || n.length > MAX_RSA_MODULUS_BYTES) {
      throw new WebAuthnVerificationError('RS256 modulus must be between 2048 and 4096 bits');
    }
    if (n[0] === 0 || e[0] === 0) {
      throw new WebAuthnVerificationError('RS256 key parameters must not contain leading zero bytes');
    }
    if (!isRsaExponentValid(e)) {
      throw new WebAuthnVerificationError('RS256 public exponent is invalid');
    }
    let publicKey: crypto.KeyObject;
    try {
      publicKey = crypto.createPublicKey({
        key: {
          kty: 'RSA',
          n: Buffer.from(n).toString('base64url'),
          e: Buffer.from(e).toString('base64url'),
        },
        format: 'jwk',
      });
    } catch {
      throw new WebAuthnVerificationError('Invalid RS256 public key material');
    }
    const modulusLength = publicKey.asymmetricKeyDetails?.modulusLength;
    if (typeof modulusLength !== 'number' || modulusLength < 2048 || modulusLength > 4096) {
      throw new WebAuthnVerificationError('RS256 modulus must be between 2048 and 4096 bits');
    }
    return { algorithm: -257, publicKey };
  }

  if (alg === -8 && kty === 1) {
    if (coseMap.get(-1) !== 6) {
      throw new WebAuthnVerificationError('EdDSA COSE key must use curve Ed25519 (crv=6)');
    }
    const x = expectCborBytes(coseMap.get(-2), 'COSE OKP x');
    if (x.length !== 32) {
      throw new WebAuthnVerificationError('EdDSA COSE public key must be 32 bytes');
    }
    try {
      const publicKey = crypto.createPublicKey({
        key: {
          kty: 'OKP',
          crv: 'Ed25519',
          x: Buffer.from(x).toString('base64url'),
        },
        format: 'jwk',
      });
      return { algorithm: -8, publicKey };
    } catch {
      throw new WebAuthnVerificationError('Invalid EdDSA public key material');
    }
  }

  throw new WebAuthnVerificationError('Unsupported COSE public key algorithm or key type');
}

interface ParsedAuthDataHeader {
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  hasAttestedCredentialData: boolean;
  hasExtensions: boolean;
  signCount: number;
}

function parseAuthDataHeader(authData: Uint8Array, expectedRpId: string): ParsedAuthDataHeader {
  if (authData.length < MIN_AUTH_DATA_BYTES) {
    throw new WebAuthnVerificationError('authenticatorData is too short');
  }
  const expectedRpIdHash = crypto.createHash('sha256').update(expectedRpId, 'utf8').digest();
  const actualRpIdHash = Buffer.from(authData.subarray(0, 32));
  if (!crypto.timingSafeEqual(actualRpIdHash, expectedRpIdHash)) {
    throw new WebAuthnVerificationError('authenticatorData rpIdHash does not match expected RP ID');
  }
  const flags = authData[32]!;
  const userPresent = (flags & FLAG_USER_PRESENT) !== 0;
  if (!userPresent) {
    throw new WebAuthnVerificationError('authenticatorData user present (UP) flag is not set');
  }
  const view = new DataView(authData.buffer, authData.byteOffset + 33, 4);
  const signCount = view.getUint32(0, false);
  return {
    flags,
    userPresent,
    userVerified: (flags & FLAG_USER_VERIFIED) !== 0,
    hasAttestedCredentialData: (flags & FLAG_ATTESTED_CREDENTIAL_DATA) !== 0,
    hasExtensions: (flags & FLAG_EXTENSION_DATA) !== 0,
    signCount,
  };
}

function verifyTrailingExtensions(authData: Uint8Array, offset: number, hasExtensions: boolean): void {
  if (!hasExtensions) {
    if (offset !== authData.length) {
      throw new WebAuthnVerificationError('authenticatorData contains unexpected trailing bytes');
    }
    return;
  }
  if (offset >= authData.length) {
    throw new WebAuthnVerificationError('authenticatorData ED flag set without extension payload');
  }
  try {
    const ext = decodeCborPrefix(authData, offset);
    expectCborMap(ext.value, 'authenticatorData extensions');
    if (ext.nextOffset !== authData.length) {
      throw new WebAuthnVerificationError('authenticatorData contains trailing bytes after extensions');
    }
  } catch (err) {
    if (err instanceof WebAuthnVerificationError) throw err;
    throw new WebAuthnVerificationError('authenticatorData extensions CBOR is malformed');
  }
}

export interface VerifiedPasskeyRegistration {
  credentialId: string;
  publicKeyCose: string;
  algorithm: PasskeyAlgorithm;
  counter: number;
  userVerified: boolean;
}

/**
 * Verifies a WebAuthn registration response (`navigator.credentials.create`).
 * Enforces challenge, origin, `type === "webauthn.create"`, `rpIdHash`, `UP` and `AT` flags,
 * bounded CBOR attestationObject decoding, and COSE public key validation (ES256, RS256, EdDSA).
 */
export function verifyPasskeyRegistration(params: {
  clientDataJSON: string;
  attestationObject: string;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  claimedCredentialId?: string;
}): VerifiedPasskeyRegistration {
  const clientDataBytes = decodeBase64UrlBounded(
    params.clientDataJSON,
    'clientDataJSON',
    MAX_CLIENT_DATA_JSON_BYTES
  );
  verifyClientDataJson(clientDataBytes, 'webauthn.create', params.expectedChallenge, params.expectedOrigin);

  const attestationBytes = decodeBase64UrlBounded(
    params.attestationObject,
    'attestationObject',
    MAX_ATTESTATION_OBJECT_BYTES
  );

  let attMap: Map<CborMapKey, CborValue>;
  try {
    attMap = expectCborMap(decodeCborExact(attestationBytes), 'attestationObject');
  } catch (err) {
    if (err instanceof WebAuthnVerificationError) throw err;
    const reason = err instanceof CborDecodeError ? err.message : 'malformed CBOR';
    throw new WebAuthnVerificationError(`attestationObject decode failed: ${reason}`);
  }

  const fmt = attMap.get('fmt');
  if (typeof fmt !== 'string' || fmt.length === 0 || fmt.length > 32) {
    throw new WebAuthnVerificationError('attestationObject.fmt must be a non-empty string');
  }
  const authData = expectCborBytes(attMap.get('authData'), 'attestationObject.authData');
  if (authData.length > MAX_AUTHENTICATOR_DATA_BYTES) {
    throw new WebAuthnVerificationError('authenticatorData exceeds maximum length');
  }

  const header = parseAuthDataHeader(authData, params.expectedRpId);
  if (!header.hasAttestedCredentialData) {
    throw new WebAuthnVerificationError('Registration authenticatorData missing attested credential data (AT flag)');
  }

  const credLenOffset = MIN_AUTH_DATA_BYTES + AAGUID_BYTES;
  if (authData.length < credLenOffset + 2) {
    throw new WebAuthnVerificationError('authenticatorData truncated before credentialIdLength');
  }
  const credIdLength = (authData[credLenOffset]! << 8) | authData[credLenOffset + 1]!;
  if (credIdLength < MIN_CREDENTIAL_ID_BYTES || credIdLength > MAX_CREDENTIAL_ID_BYTES) {
    throw new WebAuthnVerificationError('Credential ID length is out of bounds');
  }
  const credIdStart = credLenOffset + 2;
  const coseStart = credIdStart + credIdLength;
  if (coseStart >= authData.length) {
    throw new WebAuthnVerificationError('authenticatorData truncated before COSE public key');
  }
  const credIdBytes = authData.subarray(credIdStart, coseStart);
  const credentialId = Buffer.from(credIdBytes).toString('base64url');

  if (params.claimedCredentialId !== undefined && !timingSafeEqualStrings(params.claimedCredentialId, credentialId)) {
    throw new WebAuthnVerificationError('Claimed credential ID does not match attested credential ID');
  }

  let coseDecoded: { value: CborValue; nextOffset: number };
  try {
    coseDecoded = decodeCborPrefix(authData, coseStart);
  } catch (err) {
    const reason = err instanceof CborDecodeError ? err.message : 'malformed COSE key';
    throw new WebAuthnVerificationError(`COSE public key decode failed: ${reason}`);
  }
  const coseMap = expectCborMap(coseDecoded.value, 'COSE public key');
  const { algorithm } = coseKeyToPublicKey(coseMap);
  verifyTrailingExtensions(authData, coseDecoded.nextOffset, header.hasExtensions);

  const coseKeyBytes = authData.subarray(coseStart, coseDecoded.nextOffset);
  return {
    credentialId,
    publicKeyCose: Buffer.from(coseKeyBytes).toString('base64url'),
    algorithm,
    counter: header.signCount,
    userVerified: header.userVerified,
  };
}

/**
 * Verifies a WebAuthn authentication assertion (`navigator.credentials.get`).
 * Enforces challenge, origin, `type === "webauthn.get"`, `rpIdHash`, `UP` flag, cryptographic signature over
 * `authenticatorData || sha256(clientDataJSON)`, and monotonic `signCount` rollback protection.
 */
export function verifyPasskeyAssertion(params: {
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  storedPublicKeyCose: string;
  storedCounter: number;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
}): { newCounter: number; userVerified: boolean } {
  const clientDataBytes = decodeBase64UrlBounded(
    params.clientDataJSON,
    'clientDataJSON',
    MAX_CLIENT_DATA_JSON_BYTES
  );
  verifyClientDataJson(clientDataBytes, 'webauthn.get', params.expectedChallenge, params.expectedOrigin);

  const authDataBytes = decodeBase64UrlBounded(
    params.authenticatorData,
    'authenticatorData',
    MAX_AUTHENTICATOR_DATA_BYTES,
    MIN_AUTH_DATA_BYTES
  );
  const signatureBytes = decodeBase64UrlBounded(params.signature, 'signature', MAX_SIGNATURE_BYTES);

  const header = parseAuthDataHeader(authDataBytes, params.expectedRpId);
  if (header.hasAttestedCredentialData) {
    throw new WebAuthnVerificationError('Assertion authenticatorData must not contain attested credential data');
  }
  verifyTrailingExtensions(authDataBytes, MIN_AUTH_DATA_BYTES, header.hasExtensions);

  const coseBytes = decodeBase64UrlBounded(params.storedPublicKeyCose, 'storedPublicKeyCose', MAX_ATTESTATION_OBJECT_BYTES);
  let coseMap: Map<CborMapKey, CborValue>;
  try {
    coseMap = expectCborMap(decodeCborExact(coseBytes), 'stored COSE public key');
  } catch (err) {
    if (err instanceof WebAuthnVerificationError) throw err;
    throw new WebAuthnVerificationError('Stored COSE public key is malformed');
  }
  const { algorithm, publicKey } = coseKeyToPublicKey(coseMap);

  const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();
  const signedData = Buffer.concat([authDataBytes, clientDataHash]);

  let signatureValid = false;
  if (algorithm === -7) {
    signatureValid = crypto.verify('sha256', signedData, publicKey, signatureBytes);
  } else if (algorithm === -257) {
    signatureValid = crypto.verify(
      'sha256',
      signedData,
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      signatureBytes
    );
  } else if (algorithm === -8) {
    signatureValid = crypto.verify(null, signedData, publicKey, signatureBytes);
  }

  if (!signatureValid) {
    throw new WebAuthnVerificationError('Passkey assertion signature verification failed');
  }

  if ((params.storedCounter > 0 || header.signCount > 0) && header.signCount <= params.storedCounter) {
    throw new WebAuthnVerificationError('Passkey signature counter rollback detected');
  }

  return {
    newCounter: header.signCount,
    userVerified: header.userVerified,
  };
}
