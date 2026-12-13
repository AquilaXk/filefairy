import { describe, expect, it } from 'vitest';
import { checkSignature, parseSignatureHeader, sameText } from '../src/lib/billing/webhook-signature';

/**
 * Independent HMAC-SHA256 test vectors for Paddle-Signature verification
 * (`ts=1735689600` = `2025-01-01T00:00:00Z`).
 */
const NOW = Date.UTC(2025, 0, 1, 0, 0, 0);
const TS = '1735689600';
const SECRET = 'ec_whsec_test_key_primary_2025';
const ROTATED_SECRET = 'ec_whsec_test_key_secondary_2025';
const BODY_ONE = '{"event":"transaction.completed","items":["a","b"]}';
const BODY_TWO = '{"event":"subscription.updated","status":"active"}';
const H1_BODY_ONE = '7c97284106cec775719c9e16dcda159d38bd7d3423ada29ac191bdf11119ffcd';
const H1_BODY_TWO_PRIMARY = 'e42ebf4dd5e089aeb32ac84dd6005440fdfed36fc4b0ada915260dda453d69d0';
const H1_BODY_TWO_ROTATED = '14c0fec6a491cd5082e88a3939071b1e625557d6923f6bb5e4dada37b87a4238';

describe('checkSignature', () => {
  it.each([
    ['Valid signature', BODY_ONE, `ts=${TS};h1=${H1_BODY_ONE}`, SECRET, true],
    [
      'Valid signature with multiple hashes (first h1 matches) and unknown h2',
      BODY_TWO,
      `ts=${TS};h1=${H1_BODY_TWO_PRIMARY};h1=${H1_BODY_TWO_ROTATED};h2=unknown_digest`,
      SECRET,
      true,
    ],
    [
      'Valid signature during key rotation (second h1 matches)',
      BODY_TWO,
      `ts=${TS};h1=${H1_BODY_TWO_PRIMARY};h1=${H1_BODY_TWO_ROTATED};h2=unknown_digest`,
      ROTATED_SECRET,
      true,
    ],
    ['Invalid secret', BODY_ONE, `ts=${TS};h1=${H1_BODY_ONE}`, 'ec_whsec_wrong_key', false],
    ['Mismatched timestamp', BODY_ONE, `ts=1700000000;h1=${H1_BODY_ONE}`, SECRET, false],
    ['Altered payload whitespace', '{ "event": "transaction.completed", "items": ["a", "b"] }', `ts=${TS};h1=${H1_BODY_ONE}`, SECRET, false],
    ['Invalid signature string', BODY_ONE, `ts=${TS};h1=not_a_valid_digest`, SECRET, false],
  ])('%s', (_, body, header, secret, expected) => {
    expect(checkSignature(secret, body, header, NOW).valid).toBe(expected);
  });

  it.each([
    ['Missing TS and H1', 'invalid_header'],
    ['Missing TS', 'h1=deadbeef'],
    ['Missing H1', `ts=${TS};h2=deadbeef`],
    ['Empty H1', `ts=${TS};h1=`],
  ])('a header with %s is malformed', (_, header) => {
    expect(parseSignatureHeader(header)).toBeNull();
    expect(checkSignature(SECRET, BODY_ONE, header, NOW)).toEqual({ valid: false, reason: 'malformed' });
  });

  it.each([
    ['Validates signature within 5 seconds (+1s)', Date.UTC(2025, 0, 1, 0, 0, 1), true],
    ['Validates signature at exact +5s boundary', Date.UTC(2025, 0, 1, 0, 0, 5), true],
    ['Validates signature at exact -5s boundary', Date.UTC(2024, 11, 31, 23, 59, 55), true],
    ['Rejects signature more than 5 seconds behind (+6s)', Date.UTC(2025, 0, 1, 0, 0, 6), false],
    ['Rejects signature several days old', Date.UTC(2025, 0, 5, 0, 0, 0), false],
    ['Rejects timestamp more than 5 seconds ahead (-6s)', Date.UTC(2024, 11, 31, 23, 59, 54), false],
  ])('%s', (_, now, expected) => {
    const header = `ts=${TS};h1=${H1_BODY_ONE}`;
    expect(checkSignature(SECRET, BODY_ONE, header, now).valid).toBe(expected);
  });

  it('names the skew of a genuine signature outside the window, and only then', () => {
    const header = `ts=${TS};h1=${H1_BODY_ONE}`;
    expect(checkSignature(SECRET, BODY_ONE, header, NOW + 12_000)).toEqual({ valid: false, reason: 'window', skewSeconds: 12 });
    expect(checkSignature(SECRET, BODY_ONE, header, NOW - 30_000)).toEqual({ valid: false, reason: 'window', skewSeconds: -30 });
    expect(checkSignature('ec_whsec_other', BODY_ONE, header, NOW + 12_000)).toEqual({ valid: false, reason: 'mismatch' });
  });
});

describe('parseSignatureHeader', () => {
  it('keeps every h1 in order and ignores unknown keys', () => {
    expect(parseSignatureHeader(`ts=${TS};h1=aa;h2=bb;h1=cc`)).toEqual({ timestamp: 1735689600, hashes: ['aa', 'cc'] });
  });

  it('refuses a timestamp that is not a plain unsigned integer', () => {
    expect(parseSignatureHeader('ts=NaN;h1=aa')).toBeNull();
    expect(parseSignatureHeader('ts=;h1=aa')).toBeNull();
    expect(parseSignatureHeader('ts=-5;h1=aa')).toBeNull();
  });
});

describe('header parsing strictness', () => {
  const check = (header: string) => checkSignature(SECRET, BODY_ONE, header, NOW);

  it('uses the last ts field when repeated', () => {
    expect(check(`ts=1700000000;ts=${TS};h1=${H1_BODY_ONE}`).valid).toBe(true);
    expect(check(`ts=${TS};ts=1700000000;h1=${H1_BODY_ONE}`)).toEqual({ valid: false, reason: 'mismatch' });
  });

  it('refuses keys or values padded with whitespace', () => {
    expect(check(`ts=${TS}; h1=${H1_BODY_ONE}`)).toEqual({ valid: false, reason: 'malformed' });
    expect(check(`ts=${TS};h1 =${H1_BODY_ONE}`)).toEqual({ valid: false, reason: 'malformed' });
    expect(check(` ts=${TS};h1=${H1_BODY_ONE}`)).toEqual({ valid: false, reason: 'malformed' });
    expect(check(`ts=${TS};h1= ${H1_BODY_ONE}`)).toEqual({ valid: false, reason: 'mismatch' });
  });

  it('refuses uppercase hex digests', () => {
    expect(check(`ts=${TS};h1=${H1_BODY_ONE.toUpperCase()}`)).toEqual({ valid: false, reason: 'mismatch' });
  });
});

describe('sameText', () => {
  it('is true for equal text and false for any difference in length or bytes', () => {
    expect(sameText('abc', 'abc')).toBe(true);
    expect(sameText('abc', 'abd')).toBe(false);
    expect(sameText('abc', 'abcd')).toBe(false);
    expect(sameText('', '')).toBe(true);
  });
});
