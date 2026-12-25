import zlib from 'node:zlib';

const IEEE_CRC32_POLY = 0xedb88320;
const CRC32_XOR_MASK = 0xffffffff;
const BYTE_VALUES = 256;
const BYTE_BITS = 8;

type NativeCrc32Fn = (data: Uint8Array, value?: number) => number;

/** Standard IEEE 802.3 reflected CRC-32 lookup table (polynomial 0xEDB88320). */
export const IEEE_CRC32_TABLE: Uint32Array = /* @__PURE__ */ (() => {
  const table = new Uint32Array(BYTE_VALUES);
  for (let i = 0; i < BYTE_VALUES; i++) {
    let crc = i;
    for (let bit = 0; bit < BYTE_BITS; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ IEEE_CRC32_POLY : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

const nativeCrc32: NativeCrc32Fn | undefined = /* @__PURE__ */ (() =>
  typeof (zlib as { crc32?: unknown }).crc32 === 'function'
    ? (zlib as unknown as { crc32: NativeCrc32Fn }).crc32
    : undefined)();

/**
 * Pure-JS IEEE 802.3 CRC-32 fallback for Node 20.0–20.14 and 22.0–22.1 where `zlib.crc32` is unavailable.
 * Produces output identical to `zlib.crc32(data, initial)`.
 */
export function crc32Fallback(data: Uint8Array, initial = 0): number {
  let crc = (initial ^ CRC32_XOR_MASK) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = IEEE_CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ CRC32_XOR_MASK) >>> 0;
}

/**
 * Computes the IEEE 802.3 CRC-32 checksum of `data`, optionally seeded with a prior CRC value `initial`.
 * Uses native SIMD-accelerated `zlib.crc32` when available (Node >=20.15, >=22.2, >=24) and falls back
 * to the reflected lookup table on older Node 20/22 releases.
 */
export function crc32(data: Uint8Array, initial = 0): number {
  if (nativeCrc32 !== undefined) {
    return nativeCrc32(data, initial) >>> 0;
  }
  return crc32Fallback(data, initial);
}
