/**
 * 7z UINT64 variable-length integer codec (7z format specification: 1..9 byte leading-ones prefix).
 */

const SEVENZIP_VARINT_LIMITS = [
  0x80,
  0x4000,
  0x200000,
  0x10000000,
  2 ** 35,
  2 ** 42,
  2 ** 49,
  2 ** 56,
] as const;

const SEVENZIP_POW2_BYTE = [
  1,
  0x100,
  0x10000,
  0x1000000,
  2 ** 32,
  2 ** 40,
  2 ** 48,
  2 ** 56,
] as const;

export function write7zVarint(arr: number[], value: number): void {
  if (value < 0x80) {
    arr.push(value);
    return;
  }
  if (value < 0x4000) {
    arr.push(0x80 | (value >>> 8), value & 0xff);
    return;
  }
  if (value < 0x200000) {
    arr.push(0xc0 | (value >>> 16), value & 0xff, (value >>> 8) & 0xff);
    return;
  }
  if (value < 0x10000000) {
    arr.push(0xe0 | (value >>> 24), value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff);
    return;
  }
  let extraBytes = 8;
  for (let i = 4; i <= 7; i++) {
    if (value < SEVENZIP_VARINT_LIMITS[i]) {
      extraBytes = i;
      break;
    }
  }
  const firstByteMask = (0xff00 >> extraBytes) & 0xff;
  const highBits = extraBytes === 8 ? 0 : Math.floor(value / SEVENZIP_POW2_BYTE[extraBytes]) & (0x7f >> extraBytes);
  arr.push(firstByteMask | highBits);
  let temp = value;
  for (let b = 0; b < extraBytes; b++) {
    arr.push(temp % 256);
    temp = Math.floor(temp / 256);
  }
}

export function read7zVarint(
  buf: Buffer | Uint8Array,
  offset: number
): { value: number; nextOffset: number } {
  if (offset >= buf.length) {
    return { value: 0, nextOffset: offset };
  }
  const firstByte = buf[offset++];
  if ((firstByte & 0x80) === 0) {
    return { value: firstByte, nextOffset: offset };
  }
  if ((firstByte & 0xc0) === 0x80) {
    if (offset >= buf.length) return { value: 0, nextOffset: offset };
    return { value: ((firstByte & 0x3f) << 8) | buf[offset], nextOffset: offset + 1 };
  }
  if ((firstByte & 0xe0) === 0xc0) {
    if (offset + 1 >= buf.length) {
      return { value: offset < buf.length ? buf[offset] : 0, nextOffset: Math.min(buf.length, offset + 1) };
    }
    return {
      value: ((firstByte & 0x1f) << 16) | buf[offset] | (buf[offset + 1] << 8),
      nextOffset: offset + 2,
    };
  }
  if ((firstByte & 0xf0) === 0xe0) {
    if (offset + 2 >= buf.length) {
      let partial = 0;
      for (let i = 0; i < 3 && offset < buf.length; i++) partial |= buf[offset++] << (i * 8);
      return { value: partial, nextOffset: offset };
    }
    return {
      value: (((firstByte & 0x0f) << 24) | buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16)) >>> 0,
      nextOffset: offset + 3,
    };
  }
  let mask = 0x80;
  let value = 0;
  for (let i = 0; i < 8; i++) {
    if ((firstByte & mask) === 0) {
      const highPart = firstByte & (mask - 1);
      value += highPart * SEVENZIP_POW2_BYTE[i];
      return { value, nextOffset: offset };
    }
    if (offset >= buf.length) {
      return { value, nextOffset: offset };
    }
    value += buf[offset++] * SEVENZIP_POW2_BYTE[i];
    mask >>= 1;
  }
  return { value, nextOffset: offset };
}
