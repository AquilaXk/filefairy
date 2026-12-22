import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_SECRET_BYTES = 20;
const TOTP_WINDOW_STEPS = 1;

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
