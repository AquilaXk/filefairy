/**
 * Verifies Paddle webhook `Paddle-Signature` headers per the Paddle Billing webhook signature
 * specification: `ts=<unix-seconds>;h1=<hex-hmac-sha256>` computed over `<ts>:<raw-body>`,
 * supporting multiple `h1` digests during secret rotation and enforcing a symmetric replay window.
 */
import crypto from 'node:crypto';

/** Maximum permitted absolute clock skew between the header timestamp and server time, in seconds. */
export const SIGNATURE_WINDOW_SECONDS = 5;

const MS_PER_SECOND = 1000;
const UNSIGNED_DIGITS = /^[0-9]+$/;

interface ParsedSignature {
  timestamp: number;
  hashes: string[];
}

/**
 * Extracts the last `ts` field and all non-empty `h1` digests from a `Paddle-Signature` header.
 * Unknown fields (such as future hash versions) are ignored; malformed keys or missing `ts`/`h1` return null.
 */
export function parseSignatureHeader(header: string): ParsedSignature | null {
  let rawTimestamp: string | null = null;
  const digests: string[] = [];

  for (const segment of header.split(';')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) continue;
    const field = segment.slice(0, eqIndex);
    const value = segment.slice(eqIndex + 1);
    if (field === 'ts') {
      rawTimestamp = value;
    } else if (field === 'h1' && value.length > 0) {
      digests.push(value);
    }
  }

  if (rawTimestamp === null || !UNSIGNED_DIGITS.test(rawTimestamp) || digests.length === 0) {
    return null;
  }

  return { timestamp: Number(rawTimestamp), hashes: digests };
}

/** Constant-time UTF-8 string equality check for equal-length secrets and hex digests. */
export function sameText(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  return leftBuf.length === rightBuf.length && crypto.timingSafeEqual(leftBuf, rightBuf);
}

export type SignatureCheck =
  | { valid: true }
  /** `malformed`: missing/invalid `ts` or no `h1`; `mismatch`: no `h1` matches HMAC-SHA256; `window`: authentic digest outside the replay window. */
  | { valid: false; reason: 'malformed' | 'mismatch' }
  | { valid: false; reason: 'window'; skewSeconds: number };

/** Validates `Paddle-Signature` against the raw request payload, webhook secret, and current epoch ms. */
export function checkSignature(secret: string, rawBody: string, header: string, nowMs: number): SignatureCheck {
  const parsed = parseSignatureHeader(header);
  if (parsed === null) {
    return { valid: false, reason: 'malformed' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${parsed.timestamp}:${rawBody}`, 'utf8')
    .digest('hex');

  let matched = false;
  for (const candidate of parsed.hashes) {
    if (sameText(candidate, expectedHex)) {
      matched = true;
    }
  }
  if (!matched) {
    return { valid: false, reason: 'mismatch' };
  }

  const driftMs = nowMs - parsed.timestamp * MS_PER_SECOND;
  if (Math.abs(driftMs) > SIGNATURE_WINDOW_SECONDS * MS_PER_SECOND) {
    return { valid: false, reason: 'window', skewSeconds: Math.round(driftMs / MS_PER_SECOND) };
  }

  return { valid: true };
}
