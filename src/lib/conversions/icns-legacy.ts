/**
 * Decodes legacy Apple ICNS bitmap elements: 24-bit per-channel RLE elements (`is32`, `il32`,
 * `ih32`, `it32`) paired with optional 8-bit alpha masks (`s8mk`, `l8mk`, `h8mk`, `t8mk`), and
 * 32-bit `ARGB`-tagged per-channel RLE elements (`ic04`, `ic05`).
 *
 * Binary layout per the Apple ICNS container specification:
 * - Each colour plane holds `side * side` bytes coded with PackBits-style byte runs:
 *   - control byte `0x00..0x7F`: copy `control + 1` literal bytes
 *   - control byte `0x80..0xFF`: repeat the next byte `control - 125` times (3..130 bytes)
 * - `it32` (128x128) begins with four leading zero bytes before the R, G, B planes.
 * - `ic04` (16x16) and `ic05` (32x32) begin with the 4-byte ASCII tag `ARGB` followed by A, R, G, B planes.
 */

/** A decoded legacy ICNS raster as straight row-major RGBA bytes. */
export interface LegacyIcnsPicture {
  width: number;
  height: number;
  rgba: Buffer;
}

/** Raised when an ICNS element payload is truncated, malformed, or does not match its declared size. */
export class LegacyIcnsError extends Error {}

interface RgbElementDescriptor {
  readonly dimension: number;
  readonly maskFourCC: string;
  readonly hasZeroPrefix: boolean;
}

const RGB_ELEMENT_TABLE: ReadonlyMap<string, RgbElementDescriptor> = new Map([
  ['is32', { dimension: 16, maskFourCC: 's8mk', hasZeroPrefix: false }],
  ['il32', { dimension: 32, maskFourCC: 'l8mk', hasZeroPrefix: false }],
  ['ih32', { dimension: 48, maskFourCC: 'h8mk', hasZeroPrefix: false }],
  ['it32', { dimension: 128, maskFourCC: 't8mk', hasZeroPrefix: true }],
]);

const ARGB_DIMENSION_BY_FOURCC: ReadonlyMap<string, number> = new Map([
  ['ic04', 16],
  ['ic05', 32],
]);

const PREFIX_BYTES = 4;
const ARGB_MAGIC = 0x41524742; // 'ARGB' big-endian
const RGB_STRIDE = 3;
const RGBA_STRIDE = 4;
const FULL_ALPHA = 0xff;
const REPEAT_BIT = 0x80;
const REPEAT_LENGTH_OFFSET = 125;

/** Decompresses `channelCount` consecutive PackBits-style RLE planes of `pixelCount` bytes each. */
function decodeRlePlanes(
  payload: Buffer,
  offset: number,
  pixelCount: number,
  channelCount: number
): Buffer[] {
  const planes: Buffer[] = [];
  let cursor = offset;

  for (let ch = 0; ch < channelCount; ch += 1) {
    const plane = Buffer.allocUnsafe(pixelCount);
    let written = 0;

    while (written < pixelCount) {
      if (cursor >= payload.length) {
        throw new LegacyIcnsError(`ICNS channel ${ch} truncated (${pixelCount - written} bytes short)`);
      }
      const tag = payload[cursor];
      cursor += 1;

      if ((tag & REPEAT_BIT) !== 0) {
        const runLen = tag - REPEAT_LENGTH_OFFSET;
        if (cursor >= payload.length) {
          throw new LegacyIcnsError(`ICNS channel ${ch} truncated inside repeat run`);
        }
        if (written + runLen > pixelCount) {
          throw new LegacyIcnsError(`ICNS channel ${ch} repeat run exceeds plane size`);
        }
        const byteVal = payload[cursor];
        cursor += 1;
        plane.fill(byteVal, written, written + runLen);
        written += runLen;
      } else {
        const litLen = tag + 1;
        if (written + litLen > pixelCount) {
          throw new LegacyIcnsError(`ICNS channel ${ch} literal block exceeds plane size`);
        }
        if (cursor + litLen > payload.length) {
          throw new LegacyIcnsError(`ICNS channel ${ch} truncated inside literal block`);
        }
        payload.copy(plane, written, cursor, cursor + litLen);
        cursor += litLen;
        written += litLen;
      }
    }
    planes.push(plane);
  }

  if (cursor !== payload.length) {
    throw new LegacyIcnsError(`ICNS payload has ${payload.length - cursor} unexpected trailing bytes`);
  }
  return planes;
}

/** Interleaves separate R, G, B planes and an optional A plane into packed RGBA bytes. */
function packRgbaPlanes(
  red: Buffer,
  green: Buffer,
  blue: Buffer,
  alpha: Buffer | null,
  pixelCount: number
): Buffer {
  const rgba = Buffer.allocUnsafe(pixelCount * RGBA_STRIDE);
  for (let i = 0, out = 0; i < pixelCount; i += 1, out += RGBA_STRIDE) {
    rgba[out] = red[i];
    rgba[out + 1] = green[i];
    rgba[out + 2] = blue[i];
    rgba[out + 3] = alpha !== null ? alpha[i] : FULL_ALPHA;
  }
  return rgba;
}

function decodeRgbElement(
  desc: RgbElementDescriptor,
  payload: Buffer,
  maskPayload: Buffer | undefined
): LegacyIcnsPicture {
  const pixelCount = desc.dimension * desc.dimension;
  let dataStart = 0;

  if (desc.hasZeroPrefix) {
    if (payload.length < PREFIX_BYTES || payload.readUInt32BE(0) !== 0) {
      throw new LegacyIcnsError('ICNS 128x128 element is missing its 4-byte zero prefix');
    }
    dataStart = PREFIX_BYTES;
  }

  let alpha: Buffer | null = null;
  if (maskPayload !== undefined) {
    if (maskPayload.length !== pixelCount) {
      throw new LegacyIcnsError(`ICNS mask length ${maskPayload.length} does not match ${pixelCount} pixels`);
    }
    alpha = maskPayload;
  }

  const bodyLen = payload.length - dataStart;
  if (bodyLen === pixelCount * RGB_STRIDE) {
    const rgba = Buffer.allocUnsafe(pixelCount * RGBA_STRIDE);
    for (let i = 0, src = dataStart, dst = 0; i < pixelCount; i += 1, src += RGB_STRIDE, dst += RGBA_STRIDE) {
      rgba[dst] = payload[src];
      rgba[dst + 1] = payload[src + 1];
      rgba[dst + 2] = payload[src + 2];
      rgba[dst + 3] = alpha !== null ? alpha[i] : FULL_ALPHA;
    }
    return { width: desc.dimension, height: desc.dimension, rgba };
  }

  const [r, g, b] = decodeRlePlanes(payload, dataStart, pixelCount, RGB_STRIDE);
  return { width: desc.dimension, height: desc.dimension, rgba: packRgbaPlanes(r, g, b, alpha, pixelCount) };
}

function decodeArgbElement(dimension: number, payload: Buffer): LegacyIcnsPicture {
  if (payload.length < PREFIX_BYTES || payload.readUInt32BE(0) !== ARGB_MAGIC) {
    throw new LegacyIcnsError('ICNS ARGB element is missing its ARGB header tag');
  }
  const pixelCount = dimension * dimension;
  const [a, r, g, b] = decodeRlePlanes(payload, PREFIX_BYTES, pixelCount, RGBA_STRIDE);
  return { width: dimension, height: dimension, rgba: packRgbaPlanes(r, g, b, a, pixelCount) };
}

/**
 * Decodes and returns the largest legacy bitmap element present in `elements`, or `null`
 * if none of the recognized legacy element types are present.
 */
export function decodeLegacyIcns(elements: ReadonlyArray<{ type: string; data: Buffer }>): LegacyIcnsPicture | null {
  const payloadByType = new Map<string, Buffer>();
  for (const el of elements) payloadByType.set(el.type, el.data);

  let largest: LegacyIcnsPicture | null = null;
  const consider = (pic: LegacyIcnsPicture): void => {
    if (largest === null || pic.width > largest.width) largest = pic;
  };

  for (const [fourCC, desc] of RGB_ELEMENT_TABLE) {
    const data = payloadByType.get(fourCC);
    if (data !== undefined) {
      consider(decodeRgbElement(desc, data, payloadByType.get(desc.maskFourCC)));
    }
  }

  for (const [fourCC, dimension] of ARGB_DIMENSION_BY_FOURCC) {
    const data = payloadByType.get(fourCC);
    // ic04 and ic05 also hold PNG or JPEG 2000 in newer files; only ARGB-tagged payloads are legacy RLE.
    if (data !== undefined && data.length >= PREFIX_BYTES && data.readUInt32BE(0) === ARGB_MAGIC) {
      consider(decodeArgbElement(dimension, data));
    }
  }

  return largest;
}
