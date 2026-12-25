import crypto from 'node:crypto';
import { ConfigurationError, readConfigVar } from '../config';
import { currentEnv } from '../config/env-parse';
import { MIN_PRODUCTION_SEALING_KEY_LENGTH, secretForms } from '../security/secret-forms';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_SECRET_BYTES = 20;
const TOTP_WINDOW_STEPS = 1;
const TOTP_ENCRYPTION_PREFIX = 'enc:totp:v1:';
const TOTP_HKDF_SALT = 'easyconvert-totp-salt';
const TOTP_HKDF_INFO = 'easyconvert-totp-secret-v1';
const DEV_TOTP_SEALING_SECRET = 'easyconvert-dev-totp-secret-sealing-key';
const GCM_IV_BYTES = 12;
const GCM_AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;

/** Base32 (RFC 4648, no padding) encoding of a byte buffer. */
export function base32Encode(bytes: Buffer | Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/** Decodes Base32 text; returns null for characters outside the alphabet. */
export function base32Decode(encoded: string): Buffer | null {
  const clean = encoded.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) return null;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** A new random Base32 secret (160 bits) for an authenticator app. */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(TOTP_SECRET_BYTES));
}

/** The RFC 6238 TOTP code of `secret` at `timeMs` (HMAC-SHA1, 30 s period, 6 digits). */
export function totpCode(secret: string, timeMs: number = Date.now()): string {
  const key = base32Decode(secret);
  if (!key) throw new Error('Invalid TOTP secret');
  const counter = Math.floor(timeMs / 1000 / TOTP_PERIOD_SECONDS);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export interface TotpVerification {
  valid: boolean;
  /** The time step of the accepted code, when valid. */
  step?: number;
}

/** Verifies a 6-digit code against the secret, allowing one step of clock drift in either direction. */
export function verifyTotpCode(secret: string, code: string, now: number = Date.now()): TotpVerification {
  const candidate = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  if (!/^\d{6}$/.test(candidate) || !secret) return { valid: false };
  if (!base32Decode(secret)) return { valid: false };
  const baseStep = Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);
  const candidateBuffer = Buffer.from(candidate, 'utf8');
  for (let delta = -TOTP_WINDOW_STEPS; delta <= TOTP_WINDOW_STEPS; delta += 1) {
    const step = baseStep + delta;
    const expected = totpCode(secret, step * TOTP_PERIOD_SECONDS * 1000);
    const expectedBuffer = Buffer.from(expected, 'utf8');
    if (candidateBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(candidateBuffer, expectedBuffer)) {
      return { valid: true, step };
    }
  }
  return { valid: false };
}

/** RFC 3986 encoding for the key URI label and query values, matching authenticator app expectations (`%20`, not `+`). */
function encodeOtpComponent(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The provisioning URI an authenticator app reads (or scans as a QR code) to add the account. */
export function buildOtpAuthUrl(accountName: string, secret: string, issuer = 'FileFairy'): string {
  const label = `${encodeOtpComponent(issuer)}:${encodeOtpComponent(accountName)}`;
  const query = [
    ['secret', secret],
    ['issuer', issuer],
    ['algorithm', 'SHA1'],
    ['digits', String(TOTP_DIGITS)],
    ['period', String(TOTP_PERIOD_SECONDS)],
  ]
    .map(([key, value]) => `${encodeOtpComponent(key)}=${encodeOtpComponent(value)}`)
    .join('&');
  return `otpauth://totp/${label}?${query}`;
}

/** Raised when a TOTP secret cannot be sealed or opened safely. */
export class TotpSecretSealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TotpSecretSealError';
  }
}

function readOptionalTotpKeySecret(
  name: 'KEY_ENCRYPTION_KEY' | 'JWT_SECRET' | 'JWT_SECRET_PREVIOUS'
): string | undefined {
  try {
    return readConfigVar(name, { [name]: currentEnv()[name] });
  } catch (error) {
    if (error instanceof ConfigurationError) return undefined;
    throw error;
  }
}

function deriveTotpAesKey(secret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from(TOTP_HKDF_SALT, 'utf8'),
      Buffer.from(TOTP_HKDF_INFO, 'utf8'),
      KEY_BYTES
    )
  );
}

function totpAad(userId: string): Buffer {
  if (!userId || typeof userId !== 'string') {
    throw new TotpSecretSealError('[TOTP] A user id is required to bind the sealed secret.');
  }
  return Buffer.from(`totp:${userId}`, 'utf8');
}

function resolveTotpSealingSecret(): string | null {
  const isProd = readConfigVar('NODE_ENV') === 'production';
  const kek = readOptionalTotpKeySecret('KEY_ENCRYPTION_KEY')?.trim();
  const jwt = readOptionalTotpKeySecret('JWT_SECRET')?.trim();
  if (isProd) {
    if (kek && Buffer.byteLength(kek, 'utf8') >= MIN_PRODUCTION_SEALING_KEY_LENGTH) return kek;
    if (jwt && Buffer.byteLength(jwt, 'utf8') >= MIN_PRODUCTION_SEALING_KEY_LENGTH) return jwt;
    return null;
  }
  return kek || jwt || DEV_TOTP_SEALING_SECRET;
}

function buildTotpDecryptionCandidates(): Buffer[] {
  const sealingSecret = resolveTotpSealingSecret();
  const rawSecrets = [
    ...(sealingSecret === null ? [] : [sealingSecret]),
    ...secretForms(readOptionalTotpKeySecret('KEY_ENCRYPTION_KEY')),
    ...secretForms(readOptionalTotpKeySecret('JWT_SECRET')),
    ...secretForms(readOptionalTotpKeySecret('JWT_SECRET_PREVIOUS')),
    ...(readConfigVar('NODE_ENV') !== 'production' ? [DEV_TOTP_SEALING_SECRET] : []),
  ];
  const seen = new Set<string>();
  const keys: Buffer[] = [];
  for (const secret of rawSecrets) {
    const key = deriveTotpAesKey(secret);
    const hex = key.toString('hex');
    if (!seen.has(hex)) {
      seen.add(hex);
      keys.push(key);
    }
  }
  return keys;
}

/** True when `value` carries the AES-256-GCM TOTP envelope prefix. */
export function isEncryptedTotpSecret(value: string): boolean {
  return value.startsWith(TOTP_ENCRYPTION_PREFIX);
}

/**
 * Encrypts a plaintext Base32 TOTP secret with AES-256-GCM bound to `userId` as AAD.
 * Fails closed in production when neither KEY_ENCRYPTION_KEY nor JWT_SECRET meets the length rule.
 */
export function sealTotpSecret(plainSecret: string, userId: string): string {
  if (!plainSecret || typeof plainSecret !== 'string') {
    throw new TotpSecretSealError('[TOTP] Cannot seal an empty TOTP secret.');
  }
  if (isEncryptedTotpSecret(plainSecret)) {
    return plainSecret;
  }
  const aad = totpAad(userId);
  const sealingSecret = resolveTotpSealingSecret();
  if (sealingSecret === null) {
    throw new TotpSecretSealError(
      '[TOTP] KEY_ENCRYPTION_KEY or JWT_SECRET (at least 32 bytes) is required in production to seal TOTP secrets.'
    );
  }
  const key = deriveTotpAesKey(sealingSecret);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_AUTH_TAG_BYTES });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plainSecret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${TOTP_ENCRYPTION_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts an AES-256-GCM sealed TOTP secret bound to `userId`.
 * Returns legacy plaintext Base32 values unchanged for backward compatibility; rejects malformed or tampered envelopes.
 */
export function unsealTotpSecret(storedSecret: string, userId: string): string {
  if (!storedSecret || typeof storedSecret !== 'string') {
    throw new TotpSecretSealError('[TOTP] Stored TOTP secret is empty.');
  }
  if (!isEncryptedTotpSecret(storedSecret)) {
    if (storedSecret.startsWith('enc:') || storedSecret.startsWith('sealed:')) {
      throw new TotpSecretSealError('[TOTP] Unsupported encrypted TOTP secret format.');
    }
    return storedSecret;
  }
  const aad = totpAad(userId);
  const parts = storedSecret.slice(TOTP_ENCRYPTION_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new TotpSecretSealError('[TOTP] Malformed encrypted TOTP secret payload.');
  }
  const [ivB64, tagB64, encB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const enc = Buffer.from(encB64, 'base64');
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_AUTH_TAG_BYTES) {
    throw new TotpSecretSealError('[TOTP] Invalid AES-GCM IV or authentication tag length.');
  }
  const candidates = buildTotpDecryptionCandidates();
  for (const key of candidates) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_AUTH_TAG_BYTES });
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(enc), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      // Try next candidate key.
    }
  }
  throw new TotpSecretSealError('[TOTP] Failed to decrypt TOTP secret.');
}
