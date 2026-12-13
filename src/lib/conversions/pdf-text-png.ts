import zlib from 'node:zlib';

/**
 * The PNG of a small raster, written without the image library. The library's call costs about a millisecond whatever the size of the
 * picture (4 x 5 pixels: 1.08 ms, 100 x 100: 1.09 ms, 400 x 300: 1.65 ms; Linux VM, 4 cores), where deflating a few hundred bytes takes
 * microseconds (0.005 ms, 0.033 ms, 0.18 ms), and a page of a PDF can place thousands of small pictures. The file is the plain one of
 * ISO/IEC 15948: one IHDR, a `pHYs` for the density, one IDAT of rows with the filter type None, and IEND; the library writes the same
 * filter by default, but also an `iCCP` and an `eXIf` chunk of about 500 bytes and a gray picture as RGB.
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BIT_DEPTH = 8;
const BIT_DEPTH_1 = 1;
/** PNG colour types (section 11.2.2) of 1, 3 and 4 samples for each pixel. */
const COLOUR_TYPE_BY_CHANNELS = { 1: 0, 3: 2, 4: 6 } as const;
const FILTER_NONE = 0;
const IHDR_DATA_BYTES = 13;
const PHYS_DATA_BYTES = 9;
const PHYS_UNIT_METRE = 1;
const METRES_PER_INCH = 0.0254;
const CHUNK_OVERHEAD_BYTES = 12;
const PNG_MAX_DIMENSION = 0x7fff_ffff;
const MAX_UINT32 = 0xffff_ffff;

export type PngChannels = keyof typeof COLOUR_TYPE_BY_CHANNELS;

function validPngParams(width: number, height: number, dpi: number): boolean {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return false;
  if (width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION) return false;
  if (!Number.isFinite(dpi) || dpi <= 0) return false;
  const pixelsPerMetre = Math.round(dpi / METRES_PER_INCH);
  return pixelsPerMetre >= 0 && pixelsPerMetre <= MAX_UINT32;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(CHUNK_OVERHEAD_BYTES + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** The size and sample layout of a PNG: its header fields. */
interface PngLayout {
  width: number;
  height: number;
  bitDepth: number;
  colourType: number;
}

function finishPng({ width, height, bitDepth, colourType }: PngLayout, rows: Buffer, dpi: number, palette: Buffer[] = []): Buffer {
  const header = Buffer.alloc(IHDR_DATA_BYTES);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = bitDepth;
  header[9] = colourType;
  const density = Buffer.alloc(PHYS_DATA_BYTES);
  const pixelsPerMetre = Math.round(dpi / METRES_PER_INCH);
  density.writeUInt32BE(pixelsPerMetre, 0);
  density.writeUInt32BE(pixelsPerMetre, 4);
  density[8] = PHYS_UNIT_METRE;
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), ...palette, chunk('pHYs', density), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** The PNG of `samples` (8 bits, `channels` for each pixel, rows in order), or null when the samples are not as many as the size says. */
export function encodePdfPicturePng(width: number, height: number, channels: PngChannels, samples: Uint8Array, dpi: number): Buffer | null {
  if (!validPngParams(width, height, dpi)) return null;
  const rowBytes = width * channels;
  if (samples.length !== rowBytes * height) return null;
  const rows = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (rowBytes + 1);
    rows[at] = FILTER_NONE;
    rows.set(samples.subarray(y * rowBytes, (y + 1) * rowBytes), at + 1);
  }
  return finishPng({ width, height, bitDepth: BIT_DEPTH, colourType: COLOUR_TYPE_BY_CHANNELS[channels] }, rows, dpi);
}

/** The rows of a 1-bit PNG, each behind its filter byte, from MSB-first `packed` pixels, or null when `packed` is not `ceil(width / 8) * height` bytes. The padding bits of a row are cleared. */
function oneBitRows(width: number, height: number, packed: Uint8Array): Buffer | null {
  const rowBytes = Math.ceil(width / 8);
  if (packed.length !== rowBytes * height) return null;
  const tailBits = width & 7;
  const tailMask = tailBits === 0 ? 0xff : (0xff << (8 - tailBits)) & 0xff;
  const rows = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (rowBytes + 1);
    rows[at] = FILTER_NONE;
    rows.set(packed.subarray(y * rowBytes, (y + 1) * rowBytes), at + 1);
    if (tailBits !== 0) {
      rows[at + rowBytes] &= tailMask;
    }
  }
  return rows;
}

/**
 * The 1-bit grayscale PNG (colour type 0, bit depth 1) of MSB-first packed `packed` pixels (`0` = black, `1` = white),
 * or null when dimensions, density, or byte count do not match `Math.ceil(width / 8) * height`.
 */
export function encodePdfPicture1BitPng(width: number, height: number, packed: Uint8Array, dpi: number): Buffer | null {
  if (!validPngParams(width, height, dpi)) return null;
  const rows = oneBitRows(width, height, packed);
  return rows === null ? null : finishPng({ width, height, bitDepth: BIT_DEPTH_1, colourType: COLOUR_TYPE_BY_CHANNELS[1] }, rows, dpi);
}

/** PNG colour type 3 (indexed) and the largest opacity byte. */
const COLOUR_TYPE_INDEXED = 3;
const MAX_ALPHA = 255;

/**
 * The PNG of an image mask (a stencil) painted in one colour: a palette of one bit, entry 0 the colour with the opacity `alpha`
 * (0 to 1) where the mask's sample is 0, which is where a PDF paints (ISO 32000-2, 8.9.6.2), and entry 1 fully transparent. `packed`
 * is the mask as pdf.js decodes it (MSB first, `ceil(width / 8)` bytes a row, `Decode` already applied), and a mask that holds fewer
 * bytes than its rows need is open (1) from where it stops. Null when the size or the density does not fit.
 */
export function encodePdfStencilPng(width: number, height: number, packed: Uint8Array, rgb: number, alpha: number, dpi: number): Buffer | null {
  if (!validPngParams(width, height, dpi)) return null;
  const needed = Math.ceil(width / 8) * height;
  const whole = packed.length >= needed ? packed.subarray(0, needed) : Uint8Array.from({ length: needed }, (_, at) => packed[at] ?? 0xff);
  const rows = oneBitRows(width, height, whole);
  if (rows === null) return null;
  const colour = [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff];
  const palette = [chunk('PLTE', Buffer.from([...colour, ...colour])), chunk('tRNS', Buffer.from([Math.round(Math.min(1, Math.max(0, alpha)) * MAX_ALPHA), 0]))];
  return finishPng({ width, height, bitDepth: BIT_DEPTH_1, colourType: COLOUR_TYPE_INDEXED }, rows, dpi, palette);
}
