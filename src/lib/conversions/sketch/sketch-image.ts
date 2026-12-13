import sharp from 'sharp';
import { assertEncodedImageWithinLimit, openLimitedSharp, rethrowInputPixelLimit } from '../image-input-limits';
import { reportConversionWarning } from '../conversion-warnings';
import { MAX_SKETCH_CONICAL_SIDE, MAX_SKETCH_IMAGE_PIXELS, SKETCH_CONICAL_RASTER_DPI } from './sketch-limits';
import type { SkGradientStop, SkPattern } from './sketch-model';

/** A picture of the drawing ready for an SVG `<image>`: a data URI of a PNG or a JPEG, and its size in pixels. */
export interface SketchPicture {
  href: string;
  width: number;
  height: number;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const PNM_ASCII_FIRST = 0x31; // '1'
const PNM_ASCII_LAST = 0x36; // '6'
const MAX_PNM_VALUE = 255;
const MIN_PNM_HEADER_FIELDS = 3;
const SPACE = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c]);
const COMMENT = 0x23;
const LINE_FEED = 0x0a;
const GRAY_CHANNELS = 1;
const RGB_CHANNELS = 3;
const PNM_BINARY_PIXMAP = 6;
const PNM_BINARY_GRAYMAP = 5;
const PNM_ASCII_PIXMAP = 3;
const PNM_ASCII_GRAYMAP = 2;

function startsWith(bytes: Buffer, prefix: readonly number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function dataUri(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

/** Counts the pixels of the pictures of one drawing against a pixel cap. */
export class PictureBudget {
  private pixels = 0;

  constructor(private readonly limit = MAX_SKETCH_IMAGE_PIXELS) {}

  canCharge(width: number, height: number): boolean {
    const area = width * height;
    return Number.isFinite(area) && width >= 0 && height >= 0 && this.pixels + area <= this.limit;
  }

  charge(width: number, height: number): boolean {
    if (!this.canCharge(width, height)) return false;
    this.pixels += width * height;
    return true;
  }
}

interface PnmImage {
  width: number;
  height: number;
  channels: number;
  pixels: Buffer;
}

/** Reads the header of a Netpbm file: the magic, then width, height and (but for a bitmap) the maximum value, with `#` comments between. */
function readPnmHeader(bytes: Buffer): { kind: number; fields: number[]; dataStart: number } | null {
  const kind = bytes[1] - 0x30;
  const wanted = kind === 1 || kind === 4 ? 2 : MIN_PNM_HEADER_FIELDS;
  const fields: number[] = [];
  let at = 2;
  while (fields.length < wanted && at < bytes.length) {
    if (bytes[at] === COMMENT) {
      while (at < bytes.length && bytes[at] !== LINE_FEED) at++;
    } else if (SPACE.has(bytes[at])) {
      at++;
    } else {
      const start = at;
      while (at < bytes.length && !SPACE.has(bytes[at]) && bytes[at] !== COMMENT) at++;
      const value = Number(bytes.toString('latin1', start, at));
      if (!Number.isInteger(value) || value < 0) return null;
      fields.push(value);
    }
  }
  return fields.length === wanted ? { kind, fields, dataStart: at + 1 } : null;
}

function asciiSamples(bytes: Buffer, from: number, count: number): Buffer | null {
  const out = Buffer.alloc(count);
  const tokens = bytes.toString('latin1', from).split(/\s+/).filter((token) => token !== '' && !token.startsWith('#'));
  if (tokens.length < count) return null;
  for (let i = 0; i < count; i++) out[i] = Math.min(MAX_PNM_VALUE, Number(tokens[i]) || 0);
  return out;
}

/** The 8-bit graymaps and pixmaps of Netpbm (P2, P3, P5, P6), the pictures the oldest Sketch files carry; a bitmap or a deeper sample is not read. */
function readPnm(bytes: Buffer): PnmImage | null {
  const header = readPnmHeader(bytes);
  if (!header || header.fields.length < MIN_PNM_HEADER_FIELDS || header.fields[2] > MAX_PNM_VALUE || header.fields[2] === 0) return null;
  const [width, height] = header.fields;
  const channels = header.kind === PNM_BINARY_PIXMAP || header.kind === PNM_ASCII_PIXMAP ? RGB_CHANNELS : GRAY_CHANNELS;
  const count = width * height * channels;
  if (width === 0 || height === 0 || width * height > MAX_SKETCH_IMAGE_PIXELS) return null;
  const binary = header.kind === PNM_BINARY_PIXMAP || header.kind === PNM_BINARY_GRAYMAP;
  const ascii = header.kind === PNM_ASCII_PIXMAP || header.kind === PNM_ASCII_GRAYMAP;
  if (!binary && !ascii) return null;
  const pixels = binary ? bytes.subarray(header.dataStart, header.dataStart + count) : asciiSamples(bytes, header.dataStart, count);
  return pixels && pixels.length === count ? { width, height, channels, pixels } : null;
}

async function pngOfPnm(bytes: Buffer, budget: PictureBudget): Promise<SketchPicture | null> {
  const image = readPnm(bytes);
  if (!image || !budget.charge(image.width, image.height)) return null;
  const png = await sharp(image.pixels, { raw: { width: image.width, height: image.height, channels: image.channels as 1 | 3 } }).png().toBuffer();
  return { href: dataUri('image/png', png), width: image.width, height: image.height };
}

/** A JPEG that holds CMYK or YCCK samples is redrawn as RGB: an SVG renderer draws such a file in the wrong colours or not at all. */
async function jpegPicture(bytes: Buffer, space: string | undefined, size: { width: number; height: number }): Promise<SketchPicture> {
  if (space !== 'cmyk') return { href: dataUri('image/jpeg', bytes), ...size };
  const png = await openLimitedSharp(bytes).toColourspace('srgb').png().toBuffer();
  return { href: dataUri('image/png', png), ...size };
}

/** The picture of the bytes of a `bm` record, or null when the bytes are no picture this reader draws (the picture is then left out). */
export async function prepareSketchPicture(bytes: Buffer, budget: PictureBudget): Promise<SketchPicture | null> {
  try {
    if (bytes[0] === 0x50 && bytes[1] >= PNM_ASCII_FIRST && bytes[1] <= PNM_ASCII_LAST) return await pngOfPnm(bytes, budget);
    const isPng = startsWith(bytes, PNG_MAGIC);
    if (!isPng && !startsWith(bytes, JPEG_MAGIC)) return null;
    const meta = await assertEncodedImageWithinLimit(bytes);
    const size = { width: meta.width as number, height: meta.height as number };
    if (!budget.charge(size.width, size.height)) return null;
    return isPng ? { href: dataUri('image/png', bytes), ...size } : await jpegPicture(bytes, meta.space, size);
  } catch (error) {
    rethrowInputPixelLimit(error);
    reportConversionWarning(`A picture of the drawing could not be decoded and is left out: ${error instanceof Error ? error.message : 'unreadable'}.`);
    return null;
  }
}

const POINTS_PER_INCH = 72;
const RGBA_CHANNELS = 4;
const CONICAL_PNG_COMPRESSION = 3;
const BYTE_MAX = 255;

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return BYTE_MAX;
  return Math.round(value * BYTE_MAX);
}

/** Pixel dimensions for a conical gradient fill of `width` by `height` Sketch points, capped to `MAX_SKETCH_CONICAL_SIDE`. */
export function conicalBitmapSize(width: number, height: number): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || !(width > 0) || !(height > 0)) return null;
  const rawW = Math.max(1, Math.ceil((width * SKETCH_CONICAL_RASTER_DPI) / POINTS_PER_INCH));
  const rawH = Math.max(1, Math.ceil((height * SKETCH_CONICAL_RASTER_DPI) / POINTS_PER_INCH));
  const scale = Math.min(1, MAX_SKETCH_CONICAL_SIDE / Math.max(rawW, rawH));
  return { width: Math.max(1, Math.round(rawW * scale)), height: Math.max(1, Math.round(rawH * scale)) };
}

function writeStopPixel(stops: readonly SkGradientStop[], t: number, out: Buffer, offset: number, hasAlpha: boolean): void {
  const first = stops[0];
  let lo = first;
  let hi = stops[stops.length - 1];
  let mix = 0;
  if (t <= first.pos) {
    hi = first;
  } else if (t >= hi.pos) {
    lo = hi;
  } else {
    let left = 0;
    let right = stops.length - 1;
    while (left + 1 < right) {
      const mid = (left + right) >>> 1;
      if (stops[mid].pos <= t) left = mid;
      else right = mid;
    }
    lo = stops[left];
    hi = stops[right];
    const span = hi.pos - lo.pos;
    mix = span > 0 ? (t - lo.pos) / span : 1;
  }
  const inv = 1 - mix;
  out[offset] = clampByte(lo.colour.r * inv + hi.colour.r * mix);
  out[offset + 1] = clampByte(lo.colour.g * inv + hi.colour.g * mix);
  out[offset + 2] = clampByte(lo.colour.b * inv + hi.colour.b * mix);
  if (hasAlpha) out[offset + 3] = clampByte(lo.colour.a * inv + hi.colour.a * mix);
}

/**
 * Renders a Sketch or sK1 conical gradient as a smooth PNG data URI so EMF and WMF metafiles embed a bitmap instead of 180 polygon wedges.
 * Returns null when the shape has zero area or when the conical or image pixel budget does not fit the bitmap.
 */
export async function rasterizeConicalGradient(
  pattern: Extract<SkPattern, { kind: 'conical' }>,
  width: number,
  height: number,
  conicalBudget: PictureBudget,
  imageBudget: PictureBudget
): Promise<SketchPicture | null> {
  const size = conicalBitmapSize(width, height);
  if (!size) return null;
  if (!conicalBudget.canCharge(size.width, size.height) || !imageBudget.canCharge(size.width, size.height)) return null;
  conicalBudget.charge(size.width, size.height);
  imageBudget.charge(size.width, size.height);
  const hasAlpha = pattern.stops.some((stop) => stop.colour.a < 1);
  const channels: 3 | 4 = hasAlpha ? RGBA_CHANNELS : RGB_CHANNELS;
  const pixels = Buffer.allocUnsafe(size.width * size.height * channels);
  const cx = pattern.cx * width;
  const cy = pattern.cy * height;
  const refLen = Math.hypot(pattern.dx, pattern.dy);
  const ux = refLen > 0 ? pattern.dx / refLen : 1;
  const uy = refLen > 0 ? pattern.dy / refLen : 0;
  const invPi = 1 / Math.PI;
  let offset = 0;
  for (let row = 0; row < size.height; row++) {
    const dy = ((size.height - 0.5 - row) / size.height) * height - cy;
    for (let col = 0; col < size.width; col++) {
      const dx = ((col + 0.5) / size.width) * width - cx;
      const len = Math.hypot(dx, dy);
      const cos = len > 0 ? (dx * ux + dy * uy) / len : 1;
      const clamped = Math.max(-1, Math.min(1, cos));
      writeStopPixel(pattern.stops, Math.acos(clamped) * invPi, pixels, offset, hasAlpha);
      offset += channels;
    }
  }
  const png = await sharp(pixels, { raw: { width: size.width, height: size.height, channels } })
    .png({ compressionLevel: CONICAL_PNG_COMPRESSION })
    .toBuffer();
  return { href: dataUri('image/png', png), width: size.width, height: size.height };
}
