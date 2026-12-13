/**
 * Packed 10-bit, 12-bit, 14-bit, and 16-bit camera RAW sensor bit unpackers.
 */

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function unpackRaw12(chunk: Buffer, out: Uint16Array, pixelCount: number, isLittleEndian: boolean): void {
  let bytePos = 0;
  let pixPos = 0;
  if (isLittleEndian) {
    while (bytePos + 3 <= chunk.length && pixPos + 1 < pixelCount) {
      const b0 = chunk[bytePos];
      const b1 = chunk[bytePos + 1];
      const b2 = chunk[bytePos + 2];
      out[pixPos] = b0 | ((b1 & 0x0f) << 8);
      out[pixPos + 1] = (b1 >> 4) | (b2 << 4);
      bytePos += 3;
      pixPos += 2;
    }
  } else {
    while (bytePos + 3 <= chunk.length && pixPos + 1 < pixelCount) {
      const b0 = chunk[bytePos];
      const b1 = chunk[bytePos + 1];
      const b2 = chunk[bytePos + 2];
      out[pixPos] = (b0 << 4) | (b1 >> 4);
      out[pixPos + 1] = ((b1 & 0x0f) << 8) | b2;
      bytePos += 3;
      pixPos += 2;
    }
  }
  if (pixPos < pixelCount && bytePos + 2 <= chunk.length) {
    const b0 = chunk[bytePos];
    const b1 = chunk[bytePos + 1];
    out[pixPos] = isLittleEndian ? b0 | ((b1 & 0x0f) << 8) : (b0 << 4) | (b1 >> 4);
  }
}

function unpackRaw10(chunk: Buffer, out: Uint16Array, pixelCount: number, isLittleEndian: boolean): void {
  let bytePos = 0;
  let pixPos = 0;
  if (isLittleEndian) {
    while (bytePos + 5 <= chunk.length && pixPos + 3 < pixelCount) {
      const b0 = chunk[bytePos];
      const b1 = chunk[bytePos + 1];
      const b2 = chunk[bytePos + 2];
      const b3 = chunk[bytePos + 3];
      const b4 = chunk[bytePos + 4];
      out[pixPos] = b0 | ((b1 & 0x03) << 8);
      out[pixPos + 1] = (b1 >> 2) | ((b2 & 0x0f) << 6);
      out[pixPos + 2] = (b2 >> 4) | ((b3 & 0x3f) << 4);
      out[pixPos + 3] = (b3 >> 6) | (b4 << 2);
      bytePos += 5;
      pixPos += 4;
    }
  } else {
    while (bytePos + 5 <= chunk.length && pixPos + 3 < pixelCount) {
      const b0 = chunk[bytePos];
      const b1 = chunk[bytePos + 1];
      const b2 = chunk[bytePos + 2];
      const b3 = chunk[bytePos + 3];
      const b4 = chunk[bytePos + 4];
      out[pixPos] = (b0 << 2) | (b1 >> 6);
      out[pixPos + 1] = ((b1 & 0x3f) << 4) | (b2 >> 4);
      out[pixPos + 2] = ((b2 & 0x0f) << 6) | (b3 >> 2);
      out[pixPos + 3] = ((b3 & 0x03) << 8) | b4;
      bytePos += 5;
      pixPos += 4;
    }
  }
  if (pixPos < pixelCount && bytePos + 2 <= chunk.length) {
    const b0 = chunk[bytePos];
    const b1 = chunk[bytePos + 1];
    out[pixPos] = isLittleEndian ? b0 | ((b1 & 0x03) << 8) : (b0 << 2) | (b1 >> 6);
    pixPos++;
    if (pixPos < pixelCount && bytePos + 3 <= chunk.length) {
      const b2 = chunk[bytePos + 2];
      out[pixPos] = isLittleEndian ? (b1 >> 2) | ((b2 & 0x0f) << 6) : ((b1 & 0x3f) << 4) | (b2 >> 4);
      pixPos++;
      if (pixPos < pixelCount && bytePos + 4 <= chunk.length) {
        const b3 = chunk[bytePos + 3];
        out[pixPos] = isLittleEndian ? (b2 >> 4) | ((b3 & 0x3f) << 4) : ((b2 & 0x0f) << 6) | (b3 >> 2);
      }
    }
  }
}

function unpackRaw14(chunk: Buffer, out: Uint16Array, pixelCount: number, isLittleEndian: boolean): void {
  let bytePos = 0;
  let pixPos = 0;
  if (isLittleEndian) {
    while (bytePos + 7 <= chunk.length && pixPos + 3 < pixelCount) {
      const b0 = chunk[bytePos];
      const b1 = chunk[bytePos + 1];
      const b2 = chunk[bytePos + 2];
      const b3 = chunk[bytePos + 3];
      const b4 = chunk[bytePos + 4];
      const b5 = chunk[bytePos + 5];
      const b6 = chunk[bytePos + 6];
      out[pixPos] = b0 | ((b1 & 0x3f) << 8);
      out[pixPos + 1] = (b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10);
      out[pixPos + 2] = (b3 >> 4) | (b4 << 4) | ((b5 & 0x03) << 12);
      out[pixPos + 3] = (b5 >> 2) | (b6 << 6);
      bytePos += 7;
      pixPos += 4;
    }
  } else {
    while (bytePos + 7 <= chunk.length && pixPos + 3 < pixelCount) {
      const b0 = chunk[bytePos];
      const b1 = chunk[bytePos + 1];
      const b2 = chunk[bytePos + 2];
      const b3 = chunk[bytePos + 3];
      const b4 = chunk[bytePos + 4];
      const b5 = chunk[bytePos + 5];
      const b6 = chunk[bytePos + 6];
      out[pixPos] = (b0 << 6) | (b1 >> 2);
      out[pixPos + 1] = ((b1 & 0x03) << 12) | (b2 << 4) | (b3 >> 4);
      out[pixPos + 2] = ((b3 & 0x0f) << 10) | (b4 << 2) | (b5 >> 6);
      out[pixPos + 3] = ((b5 & 0x3f) << 8) | b6;
      bytePos += 7;
      pixPos += 4;
    }
  }
  if (pixPos < pixelCount && bytePos + 2 <= chunk.length) {
    const b0 = chunk[bytePos];
    const b1 = chunk[bytePos + 1];
    out[pixPos] = isLittleEndian ? b0 | ((b1 & 0x3f) << 8) : (b0 << 6) | (b1 >> 2);
    pixPos++;
    if (pixPos < pixelCount && bytePos + 4 <= chunk.length) {
      const b2 = chunk[bytePos + 2];
      const b3 = chunk[bytePos + 3];
      out[pixPos] = isLittleEndian
        ? (b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)
        : ((b1 & 0x03) << 12) | (b2 << 4) | (b3 >> 4);
      pixPos++;
      if (pixPos < pixelCount && bytePos + 6 <= chunk.length) {
        const b4 = chunk[bytePos + 4];
        const b5 = chunk[bytePos + 5];
        out[pixPos] = isLittleEndian
          ? (b3 >> 4) | (b4 << 4) | ((b5 & 0x03) << 12)
          : ((b3 & 0x0f) << 10) | (b4 << 2) | (b5 >> 6);
      }
    }
  }
}

/**
 * Unpacks packed 10-bit, 12-bit, 14-bit, or 16-bit camera RAW sensor strips into a Uint16Array (or Uint8Array for <= 8-bit).
 */
export function unpackRawSensorBits(
  chunk: Buffer,
  width: number,
  height: number,
  bitsPerSample: number,
  isLittleEndian: boolean = true
): Uint16Array | Uint8Array {
  const pixelCount = width * height;
  if (bitsPerSample <= 8) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, Math.min(pixelCount, chunk.length));
  }

  const out = new Uint16Array(pixelCount);
  if (bitsPerSample === 16 && chunk.length >= pixelCount * 2) {
    const outBytes = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    chunk.copy(outBytes, 0, 0, pixelCount * 2);
    if (isLittleEndian !== IS_LITTLE_ENDIAN) outBytes.swap16();
    return out;
  }
  if (bitsPerSample === 12) {
    unpackRaw12(chunk, out, pixelCount, isLittleEndian);
    return out;
  }
  if (bitsPerSample === 10) {
    unpackRaw10(chunk, out, pixelCount, isLittleEndian);
    return out;
  }
  if (bitsPerSample === 14) {
    unpackRaw14(chunk, out, pixelCount, isLittleEndian);
    return out;
  }

  const maxWords = Math.min(pixelCount, Math.floor(chunk.length / 2));
  if (maxWords > 0) {
    const outBytes = Buffer.from(out.buffer, out.byteOffset, maxWords * 2);
    chunk.copy(outBytes, 0, 0, maxWords * 2);
    if (isLittleEndian !== IS_LITTLE_ENDIAN) outBytes.swap16();
  }
  return out;
}
