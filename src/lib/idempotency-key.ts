/**
 * Creates a client idempotency key from a CSPRNG.
 *
 * `crypto.randomUUID` covers secure contexts and Node; elsewhere (e.g. a browser page served over plain HTTP) random bytes
 * come from `crypto.getRandomValues`, which is available in every context. No non-cryptographic fallback is used.
 */
export function createIdempotencyKey(prefix: string): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new Error('A cryptographically secure random source is required to create an idempotency key.');
  }
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  let random = '';
  for (const byte of bytes) {
    random += byte.toString(16).padStart(2, '0');
  }
  return `${prefix}_${Date.now()}_${random}`;
}
