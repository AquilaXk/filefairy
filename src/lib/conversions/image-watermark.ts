import sharp, { type OverlayOptions, type Sharp } from 'sharp';
import {
  ConversionFailedError,
  PayloadLimitError,
  UnsupportedOptionError,
  type PdfWatermarkOptions,
  type PdfWatermarkPosition,
} from '../types';
import { escapeXmlText } from './document-model/xml-text';
import { assertEncodedImageWithinLimit } from './image-input-limits';
import { WATERMARK_MAX_CHARS } from './pdf-postprocess/watermark';

export const IMAGE_WATERMARK_FORMATS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif']);

const ALLOWED_POSITIONS: ReadonlySet<PdfWatermarkPosition> = new Set([
  'tile',
  'top-left',
  'top-center',
  'top-right',
  'center-left',
  'center',
  'center-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]);

const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB_COLOR = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;
const CONTROL_OR_BREAK = /[\x00-\x1f\x7f\u2028\u2029]/;
const DEFAULT_WATERMARK_TEXT = 'CONFIDENTIAL';
const MAX_WATERMARK_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SVG_TEXT_TILES = 400;
const MAX_IMAGE_TILES = 64;
const DEFAULT_OPACITY = 0.35;
const DEFAULT_FONT_SIZE = 36;
const DEFAULT_SCALE = 1;
const MARGIN_RATIO = 0.04;
const MIN_MARGIN_PX = 16;

export interface ParsedWatermarkColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** CSS `#rrggbb` form. */
  readonly cssHex: string;
  /** FFmpeg `0xRRGGBB` form. */
  readonly ffmpegHex: string;
}

export interface ValidatedWatermarkOptions {
  readonly type: 'text' | 'image';
  readonly text: string;
  readonly fontSize: number;
  readonly color: ParsedWatermarkColor;
  readonly opacity: number;
  readonly rotation: number;
  readonly position: PdfWatermarkPosition;
  readonly scale: number;
  readonly imageBuffer?: Buffer;
}

function toHexByte(n: number): string {
  return n.toString(16).padStart(2, '0');
}

export function parseWatermarkColor(colorStr?: string): ParsedWatermarkColor {
  if (colorStr === undefined) {
    return { r: 128, g: 128, b: 128, cssHex: '#808080', ffmpegHex: '0x808080' };
  }
  if (typeof colorStr !== 'string') {
    throw new UnsupportedOptionError('Watermark fontColor must be a #rgb, #rrggbb or rgb(r,g,b) string.');
  }
  const str = colorStr.trim();
  const hex = HEX_COLOR.exec(str);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join('') : hex[1];
    const r = Number.parseInt(digits.slice(0, 2), 16);
    const g = Number.parseInt(digits.slice(2, 4), 16);
    const b = Number.parseInt(digits.slice(4, 6), 16);
    const full = `${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    return { r, g, b, cssHex: `#${full}`, ffmpegHex: `0x${full}` };
  }
  const rgbMatch = RGB_COLOR.exec(str);
  if (rgbMatch) {
    const r = Number.parseInt(rgbMatch[1], 10);
    const g = Number.parseInt(rgbMatch[2], 10);
    const b = Number.parseInt(rgbMatch[3], 10);
    if (r <= 255 && g <= 255 && b <= 255) {
      const full = `${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
      return { r, g, b, cssHex: `#${full}`, ffmpegHex: `0x${full}` };
    }
  }
  throw new UnsupportedOptionError(`The watermark fontColor "${colorStr}" is not a #rgb, #rrggbb or rgb(r,g,b) colour.`);
}

function decodeWatermarkImage(imageSource: Buffer | string): Buffer {
  let buf: Buffer;
  if (Buffer.isBuffer(imageSource)) {
    buf = imageSource;
  } else if (typeof imageSource === 'string') {
    const base64Data = imageSource.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').trim();
    if (base64Data.length === 0) {
      throw new UnsupportedOptionError('Watermark image data is empty.');
    }
    const approxBytes = Math.floor((base64Data.length * 3) / 4);
    if (approxBytes > MAX_WATERMARK_IMAGE_BYTES) {
      throw new PayloadLimitError(`Watermark image exceeds the ${MAX_WATERMARK_IMAGE_BYTES} byte limit.`);
    }
    buf = Buffer.from(base64Data, 'base64');
  } else {
    throw new UnsupportedOptionError('Invalid watermark image: expected Buffer or Base64 string.');
  }
  if (buf.length > MAX_WATERMARK_IMAGE_BYTES) {
    throw new PayloadLimitError(`Watermark image exceeds the ${MAX_WATERMARK_IMAGE_BYTES} byte limit.`);
  }
  if (buf.length < 12) {
    throw new UnsupportedOptionError('Invalid watermark image buffer: too small.');
  }
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!isPng && !isJpeg && !isWebp) {
    throw new UnsupportedOptionError('Unsupported watermark image format: only PNG, JPEG, and WebP are supported.');
  }
  return buf;
}

function requireFiniteInRange(value: unknown, fallback: number, min: number, max: number, label: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved < min || resolved > max) {
    throw new UnsupportedOptionError(`Watermark ${label} must be a finite number between ${min} and ${max}.`);
  }
  return resolved;
}

function validateWatermarkText(raw: unknown): string {
  const text = raw ?? DEFAULT_WATERMARK_TEXT;
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new UnsupportedOptionError('Text watermark requires non-empty "text".');
  }
  if (CONTROL_OR_BREAK.test(text)) {
    throw new UnsupportedOptionError('Watermark text must be a single line without control characters.');
  }
  if ([...text].length > WATERMARK_MAX_CHARS) {
    throw new UnsupportedOptionError(`Watermark text exceeds the ${WATERMARK_MAX_CHARS} character limit.`);
  }
  return text;
}

export function validateWatermarkOptions(options: PdfWatermarkOptions): ValidatedWatermarkOptions {
  if (!options || typeof options !== 'object') {
    throw new UnsupportedOptionError('Watermark options must be an object.');
  }
  const type: 'text' | 'image' =
    options.type ?? (options.image !== undefined && options.text === undefined ? 'image' : 'text');
  if (type !== 'text' && type !== 'image') {
    throw new UnsupportedOptionError(`Watermark type must be "text" or "image"; got ${JSON.stringify(type)}.`);
  }

  const position: PdfWatermarkPosition = options.position ?? 'center';
  if (!ALLOWED_POSITIONS.has(position)) {
    throw new UnsupportedOptionError(`Unsupported watermark position "${String(position)}".`);
  }

  const opacity = requireFiniteInRange(options.opacity, DEFAULT_OPACITY, 0, 1, 'opacity');
  const fontSize = requireFiniteInRange(options.fontSize, DEFAULT_FONT_SIZE, 6, 200, 'fontSize');
  const rotation = requireFiniteInRange(options.rotation, position === 'tile' ? -30 : 0, -360, 360, 'rotation');
  const scale = requireFiniteInRange(options.scale, DEFAULT_SCALE, 0.01, 10, 'scale');
  const color = parseWatermarkColor(options.fontColor);

  if (type === 'image') {
    if (!options.image) {
      throw new UnsupportedOptionError('Image watermark requires the "image" option.');
    }
    return {
      type: 'image',
      text: '',
      fontSize,
      color,
      opacity,
      rotation,
      position,
      scale,
      imageBuffer: decodeWatermarkImage(options.image),
    };
  }

  return { type: 'text', text: validateWatermarkText(options.text), fontSize, color, opacity, rotation, position, scale };
}

function textPositionAttrs(
  position: PdfWatermarkPosition,
  width: number,
  height: number,
  fontSize: number
): { x: number; y: number; anchor: 'start' | 'middle' | 'end' } {
  const marginX = Math.max(MIN_MARGIN_PX, Math.round(width * MARGIN_RATIO));
  const marginY = Math.max(MIN_MARGIN_PX, Math.round(height * MARGIN_RATIO));
  switch (position) {
    case 'top-left':
      return { x: marginX, y: marginY + fontSize, anchor: 'start' };
    case 'top-center':
      return { x: Math.round(width / 2), y: marginY + fontSize, anchor: 'middle' };
    case 'top-right':
      return { x: Math.max(marginX, width - marginX), y: marginY + fontSize, anchor: 'end' };
    case 'center-left':
      return { x: marginX, y: Math.round(height / 2 + fontSize / 3), anchor: 'start' };
    case 'center-right':
      return { x: Math.max(marginX, width - marginX), y: Math.round(height / 2 + fontSize / 3), anchor: 'end' };
    case 'bottom-left':
      return { x: marginX, y: Math.max(fontSize, height - marginY), anchor: 'start' };
    case 'bottom-center':
      return { x: Math.round(width / 2), y: Math.max(fontSize, height - marginY), anchor: 'middle' };
    case 'bottom-right':
      return { x: Math.max(marginX, width - marginX), y: Math.max(fontSize, height - marginY), anchor: 'end' };
    case 'center':
    case 'tile':
    default:
      return { x: Math.round(width / 2), y: Math.round(height / 2 + fontSize / 3), anchor: 'middle' };
  }
}

/** Builds a safe, bounded SVG text watermark overlay of exact `(width, height)`. */
export function buildTextWatermarkSvg(width: number, height: number, opts: ValidatedWatermarkOptions): string {
  const safeText = escapeXmlText(opts.text);
  const fontSize = Math.round(opts.fontSize * opts.scale * 100) / 100;
  const clampedFontSize = Math.max(6, Math.min(400, fontSize));
  const fill = opts.color.cssHex;
  const opacity = Math.round(opts.opacity * 1000) / 1000;

  if (opts.position === 'tile') {
    const estWidth = Math.max(clampedFontSize * 2, [...opts.text].length * clampedFontSize * 0.65);
    let stepX = Math.max(80, Math.round(estWidth * 1.5));
    let stepY = Math.max(60, Math.round(clampedFontSize * 3));
    let cols = Math.ceil(width / stepX) + 1;
    let rows = Math.ceil(height / stepY) + 1;
    if (cols * rows > MAX_SVG_TEXT_TILES) {
      const factor = Math.sqrt((cols * rows) / MAX_SVG_TEXT_TILES);
      stepX = Math.ceil(stepX * factor);
      stepY = Math.ceil(stepY * factor);
      cols = Math.ceil(width / stepX) + 1;
      rows = Math.ceil(height / stepY) + 1;
    }
    const elements: string[] = [];
    for (let r = 0; r < rows && elements.length < MAX_SVG_TEXT_TILES; r++) {
      const y = Math.round(r * stepY + stepY / 2);
      for (let c = 0; c < cols && elements.length < MAX_SVG_TEXT_TILES; c++) {
        const x = Math.round(c * stepX + stepX / 2);
        const transform = opts.rotation !== 0 ? ` transform="rotate(${opts.rotation} ${x} ${y})"` : '';
        elements.push(
          `<text x="${x}" y="${y}" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="${clampedFontSize}" font-weight="600" fill="${fill}" fill-opacity="${opacity}"${transform}>${safeText}</text>`
        );
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${elements.join('')}</svg>`;
  }

  const { x, y, anchor } = textPositionAttrs(opts.position, width, height, clampedFontSize);
  const transform = opts.rotation !== 0 ? ` transform="rotate(${opts.rotation} ${x} ${y})"` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="${clampedFontSize}" font-weight="600" fill="${fill}" fill-opacity="${opacity}"${transform}>${safeText}</text>` +
    `</svg>`
  );
}

/** Renders a transparent PNG overlay containing the text watermark (used for video overlay fallback and rotated/tiled video watermarks). */
export async function renderTextWatermarkOverlayPng(
  width: number,
  height: number,
  opts: ValidatedWatermarkOptions
): Promise<Buffer> {
  const svg = buildTextWatermarkSvg(width, height, opts);
  return sharp(Buffer.from(svg, 'utf-8')).png().toBuffer();
}

/** Prepares an image watermark overlay as raw 4-channel RGBA (auto-oriented, scaled, rotated, clamped to canvas, opacity-adjusted). */
async function prepareImageOverlayRaw(
  overlayBuffer: Buffer,
  canvasWidth: number,
  canvasHeight: number,
  opts: ValidatedWatermarkOptions
): Promise<{ data: Buffer; width: number; height: number }> {
  await assertEncodedImageWithinLimit(overlayBuffer);
  const meta = await sharp(overlayBuffer, { failOn: 'error' }).metadata();
  const swapsAxes = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8;
  const srcW = (swapsAxes ? meta.height : meta.width) ?? 1;
  const srcH = (swapsAxes ? meta.width : meta.height) ?? 1;
  const targetW = Math.max(1, Math.min(canvasWidth, Math.round(srcW * opts.scale)));
  const targetH = Math.max(1, Math.min(canvasHeight, Math.round(srcH * opts.scale)));

  let pipeline = sharp(overlayBuffer, { failOn: 'error' })
    .rotate()
    .ensureAlpha()
    .resize({ width: targetW, height: targetH, fit: 'inside', withoutEnlargement: false });

  if (opts.rotation !== 0) {
    pipeline = pipeline
      .rotate(opts.rotation, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .resize({ width: canvasWidth, height: canvasHeight, fit: 'inside', withoutEnlargement: true });
  }

  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  if (opts.opacity < 1) {
    for (let i = 3; i < data.length; i += 4) {
      data[i] = Math.round(data[i] * opts.opacity);
    }
  }
  return { data, width: info.width, height: info.height };
}

/** Prepares an image watermark overlay buffer (auto-oriented, scaled, rotated, clamped to canvas, opacity-adjusted PNG). */
export async function prepareImageOverlayPng(
  overlayBuffer: Buffer,
  canvasWidth: number,
  canvasHeight: number,
  opts: ValidatedWatermarkOptions
): Promise<{ buffer: Buffer; width: number; height: number }> {
  const { data, width, height } = await prepareImageOverlayRaw(overlayBuffer, canvasWidth, canvasHeight, opts);
  const png = await sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
  return { buffer: png, width, height };
}

function buildTiledImageComposites(
  prepared: { data: Buffer; width: number; height: number },
  canvasWidth: number,
  canvasHeight: number
): OverlayOptions[] {
  const composites: OverlayOptions[] = [];
  let stepX = Math.max(prepared.width + 24, 64);
  let stepY = Math.max(prepared.height + 24, 64);
  let cols = Math.ceil(canvasWidth / stepX);
  let rows = Math.ceil(canvasHeight / stepY);
  if (cols * rows > MAX_IMAGE_TILES) {
    const factor = Math.sqrt((cols * rows) / MAX_IMAGE_TILES);
    stepX = Math.ceil(stepX * factor);
    stepY = Math.ceil(stepY * factor);
    cols = Math.ceil(canvasWidth / stepX);
    rows = Math.ceil(canvasHeight / stepY);
  }
  const rawSpec = { width: prepared.width, height: prepared.height, channels: 4 as const };
  for (let r = 0; r < rows && composites.length < MAX_IMAGE_TILES; r++) {
    const top = r * stepY;
    if (top >= canvasHeight) break;
    for (let c = 0; c < cols && composites.length < MAX_IMAGE_TILES; c++) {
      const left = c * stepX;
      if (left >= canvasWidth) break;
      composites.push({ input: prepared.data, raw: rawSpec, top, left });
    }
  }
  return composites;
}

/** Renders a full-canvas transparent PNG containing tiled image watermarks (shared with video watermarking). */
export async function renderTiledImageOverlayPng(
  overlayBuffer: Buffer,
  canvasWidth: number,
  canvasHeight: number,
  opts: ValidatedWatermarkOptions
): Promise<Buffer> {
  const prepared = await prepareImageOverlayRaw(overlayBuffer, canvasWidth, canvasHeight, opts);
  const tiles = buildTiledImageComposites(prepared, canvasWidth, canvasHeight);
  return sharp({
    create: { width: canvasWidth, height: canvasHeight, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite(tiles)
    .png()
    .toBuffer();
}

function overlayCoordinates(
  position: PdfWatermarkPosition,
  canvasW: number,
  canvasH: number,
  overlayW: number,
  overlayH: number
): { left: number; top: number } {
  const marginX = Math.max(MIN_MARGIN_PX, Math.round(canvasW * MARGIN_RATIO));
  const marginY = Math.max(MIN_MARGIN_PX, Math.round(canvasH * MARGIN_RATIO));
  const clamp = (v: number, max: number) => Math.max(0, Math.min(Math.max(0, max), Math.round(v)));
  const maxX = canvasW - overlayW;
  const maxY = canvasH - overlayH;
  switch (position) {
    case 'top-left':
      return { left: clamp(marginX, maxX), top: clamp(marginY, maxY) };
    case 'top-center':
      return { left: clamp((canvasW - overlayW) / 2, maxX), top: clamp(marginY, maxY) };
    case 'top-right':
      return { left: clamp(canvasW - marginX - overlayW, maxX), top: clamp(marginY, maxY) };
    case 'center-left':
      return { left: clamp(marginX, maxX), top: clamp((canvasH - overlayH) / 2, maxY) };
    case 'center-right':
      return { left: clamp(canvasW - marginX - overlayW, maxX), top: clamp((canvasH - overlayH) / 2, maxY) };
    case 'bottom-left':
      return { left: clamp(marginX, maxX), top: clamp(canvasH - marginY - overlayH, maxY) };
    case 'bottom-center':
      return { left: clamp((canvasW - overlayW) / 2, maxX), top: clamp(canvasH - marginY - overlayH, maxY) };
    case 'bottom-right':
      return { left: clamp(canvasW - marginX - overlayW, maxX), top: clamp(canvasH - marginY - overlayH, maxY) };
    case 'center':
    case 'tile':
    default:
      return { left: clamp((canvasW - overlayW) / 2, maxX), top: clamp((canvasH - overlayH) / 2, maxY) };
  }
}

async function buildImageWatermarkComposites(
  validated: ValidatedWatermarkOptions,
  width: number,
  height: number,
  signal?: AbortSignal
): Promise<OverlayOptions[]> {
  if (validated.type === 'text') {
    const svg = buildTextWatermarkSvg(width, height, validated);
    return [{ input: Buffer.from(svg, 'utf-8'), top: 0, left: 0 }];
  }
  const prepared = await prepareImageOverlayRaw(validated.imageBuffer!, width, height, validated);
  signal?.throwIfAborted();
  if (validated.position === 'tile') {
    return buildTiledImageComposites(prepared, width, height);
  }
  const { left, top } = overlayCoordinates(validated.position, width, height, prepared.width, prepared.height);
  return [{ input: prepared.data, raw: { width: prepared.width, height: prepared.height, channels: 4 }, top, left }];
}

function encodeWatermarkedImage(pipeline: Sharp, fmt: string): Sharp {
  switch (fmt) {
    case 'png':
      return pipeline.png();
    case 'jpg':
    case 'jpeg':
      return pipeline.jpeg({ quality: 90, mozjpeg: true });
    case 'webp':
      return pipeline.webp({ quality: 90 });
    case 'tif':
    case 'tiff':
      return pipeline.tiff();
    default:
      return pipeline;
  }
}

/**
 * Applies a text or image watermark to a raster image (`png`, `jpg`, `jpeg`, `webp`, `tiff`, `tif`) via sharp/libvips.
 */
export async function applyImageWatermark(
  inputBuffer: Buffer,
  format: string,
  options: PdfWatermarkOptions,
  signal?: AbortSignal
): Promise<Buffer> {
  signal?.throwIfAborted();
  const fmt = format.trim().replace(/^\./, '').toLowerCase();
  if (!IMAGE_WATERMARK_FORMATS.has(fmt)) {
    throw new UnsupportedOptionError(`Image watermark does not support format "${fmt}".`);
  }
  const validated = validateWatermarkOptions(options);
  await assertEncodedImageWithinLimit(inputBuffer);
  signal?.throwIfAborted();

  try {
    const base = sharp(inputBuffer, { failOn: 'error' }).rotate();
    const meta = await base.metadata();
    signal?.throwIfAborted();
    const swapsAxes = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8;
    const width = (swapsAxes ? meta.height : meta.width) ?? 0;
    const height = (swapsAxes ? meta.width : meta.height) ?? 0;
    if (width <= 0 || height <= 0) {
      throw new ConversionFailedError('Image watermark failed: input image has invalid dimensions.');
    }

    const composites = await buildImageWatermarkComposites(validated, width, height, signal);
    signal?.throwIfAborted();
    return await encodeWatermarkedImage(base.keepIccProfile().composite(composites), fmt).toBuffer();
  } catch (err) {
    if (
      signal?.aborted ||
      err instanceof UnsupportedOptionError ||
      err instanceof PayloadLimitError ||
      err instanceof ConversionFailedError
    ) {
      throw err;
    }
    throw new ConversionFailedError(`Image watermark failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
