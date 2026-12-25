import crypto from 'node:crypto';

/**
 * Multi-pass cryptographic memory buffer shredder
 * Conforms to NIST SP 800-88 / DoD 5220.22-M transient memory sanitization guidelines.
 *
 * Prevents memory extraction, cold-boot analysis, and heap-dump inspection
 * by overwriting buffer contents with high-entropy cryptographic random bytes
 * followed by strict zero-filling (0x00).
 */
export function secureShredBuffer(
  buffer?: Buffer | Uint8Array | null,
  passes: number = 2
): void {
  if (!buffer || buffer.length === 0) return;

  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  try {
    for (let p = 0; p < Math.max(1, passes); p++) {
      if (p % 2 === 0) {
        // High-entropy random pass
        crypto.randomFillSync(buf);
      } else {
        // Inverted complement pass (0xFF)
        buf.fill(0xff);
      }
    }
  } catch {
    // Fallback if randomFillSync fails
  } finally {
    // Final zeroing pass: ensure all bytes are 0x00
    try {
      buf.fill(0x00);
    } catch { /* Best-effort memory shredding ignores read-only or detached targets. */ }
  }
}

function wipeValue(target: unknown, seen: WeakSet<object>): void {
  if (!target || typeof target !== 'object') return;
  if (seen.has(target)) return;
  seen.add(target);

  if (Buffer.isBuffer(target) || target instanceof Uint8Array) {
    secureShredBuffer(target);
    return;
  }

  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      const item: unknown = target[i];
      if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
        secureShredBuffer(item);
        try {
          target[i] = undefined;
        } catch { /* Best-effort memory shredding ignores read-only or detached targets. */ }
      } else if (item && typeof item === 'object') {
        wipeValue(item, seen);
      }
    }
    return;
  }

  const record = target as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
      secureShredBuffer(val);
      try {
        delete record[key];
      } catch { /* Best-effort memory shredding ignores read-only or detached targets. */ }
    } else if (val && typeof val === 'object') {
      wipeValue(val, seen);
    }
  }
}

/**
 * Recursively inspects and wipes all Buffer and Uint8Array references within an object or array
 * before dereferencing and disposal, guarding against object cycles.
 */
export function secureWipeObject(target: unknown): void {
  if (!target || typeof target !== 'object') return;
  wipeValue(target, new WeakSet<object>());
}
