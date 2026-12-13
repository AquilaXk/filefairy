/**
 * FLAC frame header CRC-8 (polynomial 0x07) and frame footer CRC-16 (polynomial 0x8005)
 * using slicing-by-8 over a contiguous 2048-entry Uint16Array lookup table.
 */

export const FLAC_CRC8_TABLE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i;
  for (let b = 0; b < 8; b++) {
    crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  FLAC_CRC8_TABLE[i] = crc;
}

export function flacCrc8(data: Uint8Array | Buffer, length = data.length): number {
  let crc = 0;
  for (let i = 0; i < length; i++) {
    crc = FLAC_CRC8_TABLE[crc ^ data[i]];
  }
  return crc;
}

const FLAC_CRC16_TABLES = new Uint16Array(8 * 256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let b = 0; b < 8; b++) {
    crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
  }
  FLAC_CRC16_TABLES[i] = crc;
}
for (let k = 1; k < 8; k++) {
  const prevOffset = (k - 1) * 256;
  const curOffset = k * 256;
  for (let i = 0; i < 256; i++) {
    const prev = FLAC_CRC16_TABLES[prevOffset + i];
    FLAC_CRC16_TABLES[curOffset + i] = ((prev << 8) ^ FLAC_CRC16_TABLES[prev >>> 8]) & 0xffff;
  }
}

export const FLAC_CRC16_TABLE = FLAC_CRC16_TABLES.subarray(0, 256);

export function flacCrc16(data: Uint8Array | Buffer, length = data.length): number {
  const t = FLAC_CRC16_TABLES;
  let crc = 0;
  let i = 0;
  const stridedEnd = length & ~7;
  while (i < stridedEnd) {
    crc =
      t[7 * 256 + ((crc >>> 8) ^ data[i])] ^
      t[6 * 256 + ((crc & 0xff) ^ data[i + 1])] ^
      t[5 * 256 + data[i + 2]] ^
      t[4 * 256 + data[i + 3]] ^
      t[3 * 256 + data[i + 4]] ^
      t[2 * 256 + data[i + 5]] ^
      t[256 + data[i + 6]] ^
      t[data[i + 7]];
    i += 8;
  }
  for (; i < length; i++) {
    crc = ((crc << 8) ^ t[((crc >>> 8) ^ data[i]) & 0xff]) & 0xffff;
  }
  return crc;
}
