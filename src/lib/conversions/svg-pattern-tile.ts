import zlib from 'node:zlib';
import type { AffineMatrix } from './svg-geometry';
import type { RgbColor } from './svg-paint';

/**
 * Synchronous bounded decoding and rectangle extraction for tiny inline PNG tiles used inside SVG `<pattern>` definitions
 * (such as Poppler's 8x8 bilevel stipple masks and 2-colour hatch tiles). Every cap fails closed: oversized, interlaced,
 * semi-transparent, soft-masked, or high-colour PNGs return null so the caller falls back to a bitmap region.
 *
 * PNG decoding follows ISO/IEC 15948 sections 5, 9, and 11 (signature, IHDR/PLTE/tRNS/IDAT/IEND chunks, filter types 0 to 4).
 */

export interface PatternNode {
  name: string;
  attrs: Map<string, string>;
  children: readonly PatternNode[];
}

export interface GridRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface DecodedSmallPng {
  width: number;
  height: number;
  /** Row-major RGBA bytes (`width * height * 4`). */
  rgba: Uint8Array;
}

export interface OpaquePngLayer {
  color: RgbColor;
  rects: GridRect[];
}

export interface OpaquePngTile {
  width: number;
  height: number;
  dominant: RgbColor;
  layers: OpaquePngLayer[];
}

/** Maximum side (pixels) of an inline PNG tile converted to vector rectangles. */
export const MAX_PATTERN_PNG_SIDE = 32;
/** Maximum base64 payload characters accepted for a tiny inline pattern PNG. */
const MAX_PATTERN_PNG_BASE64 = 24_000;
/** Maximum distinct RGB colours allowed in an opaque PNG pattern tile. */
const MAX_PATTERN_PNG_COLOURS = 16;

const PNG_DATA_URI = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IDENTITY_MATRIX: AffineMatrix = [1, 0, 0, 1, 0, 0];
const URL_REF = /^url\(\s*#([^)\s"']+)\s*\)$/;
const FILTER_TOLERANCE = 1e-4;
const BILEVEL_EPSILON = 1 / 255;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilterPngRow(filter: number, row: Uint8Array, prior: Uint8Array, bpp: number): boolean {
  const len = row.length;
  if (filter === 0) return true;
  if (filter === 1) {
    for (let i = bpp; i < len; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
    return true;
  }
  if (filter === 2) {
    for (let i = 0; i < len; i++) row[i] = (row[i] + prior[i]) & 0xff;
    return true;
  }
  if (filter === 3) {
    for (let i = 0; i < len; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      row[i] = (row[i] + ((left + prior[i]) >> 1)) & 0xff;
    }
    return true;
  }
  if (filter === 4) {
    for (let i = 0; i < len; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const upLeft = i >= bpp ? prior[i - bpp] : 0;
      row[i] = (row[i] + paethPredictor(left, prior[i], upLeft)) & 0xff;
    }
    return true;
  }
  return false;
}

interface PngChunks {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  plte: Buffer | null;
  trns: Buffer | null;
  idat: Buffer[];
}

function parsePngChunks(buf: Buffer): PngChunks | null {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  let sawIhdr = false;
  let sawIend = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) return null;
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return null;
      if (width < 1 || height < 1 || width > MAX_PATTERN_PNG_SIDE || height > MAX_PATTERN_PNG_SIDE) return null;
      sawIhdr = true;
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0) return null;
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  return sawIhdr && sawIend && idat.length > 0 ? { width, height, bitDepth, colorType, plte, trns, idat } : null;
}

function bitsPerPixelOf(colorType: number, bitDepth: number): number {
  const subByte = bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
  if (colorType === 0 && subByte) return bitDepth;
  if (colorType === 3 && subByte) return bitDepth;
  if (colorType === 2 && bitDepth === 8) return 24;
  if (colorType === 4 && bitDepth === 8) return 16;
  if (colorType === 6 && bitDepth === 8) return 32;
  return 0;
}

function sampleFromRow(row: Uint8Array, x: number, bitDepth: number): number {
  if (bitDepth === 8) return row[x];
  const samplesPerByte = 8 / bitDepth;
  const shift = 8 - bitDepth * ((x % samplesPerByte) + 1);
  return (row[Math.floor(x / samplesPerByte)] >> shift) & ((1 << bitDepth) - 1);
}

function writeRowToRgba(chunks: PngChunks, row: Uint8Array, y: number, rgba: Uint8Array): boolean {
  const { width, bitDepth, colorType, plte, trns } = chunks;
  const maxSample = (1 << bitDepth) - 1;
  const transparentGray = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const hasRgbTrns = colorType === 2 && trns !== null && trns.length >= 6;
  for (let x = 0; x < width; x++) {
    const out = (y * width + x) * 4;
    if (colorType === 0) {
      const sample = sampleFromRow(row, x, bitDepth);
      const gray = Math.round((sample * 255) / maxSample);
      rgba[out] = gray;
      rgba[out + 1] = gray;
      rgba[out + 2] = gray;
      rgba[out + 3] = sample === transparentGray ? 0 : 255;
    } else if (colorType === 3) {
      const index = sampleFromRow(row, x, bitDepth);
      if (!plte || index * 3 + 2 >= plte.length) return false;
      rgba[out] = plte[index * 3];
      rgba[out + 1] = plte[index * 3 + 1];
      rgba[out + 2] = plte[index * 3 + 2];
      rgba[out + 3] = trns && index < trns.length ? trns[index] : 255;
    } else if (colorType === 2) {
      const r = row[x * 3];
      const g = row[x * 3 + 1];
      const b = row[x * 3 + 2];
      rgba[out] = r;
      rgba[out + 1] = g;
      rgba[out + 2] = b;
      const isTrns = hasRgbTrns && r === trns.readUInt16BE(0) && g === trns.readUInt16BE(2) && b === trns.readUInt16BE(4);
      rgba[out + 3] = isTrns ? 0 : 255;
    } else if (colorType === 4) {
      const g = row[x * 2];
      rgba[out] = g;
      rgba[out + 1] = g;
      rgba[out + 2] = g;
      rgba[out + 3] = row[x * 2 + 1];
    } else {
      rgba[out] = row[x * 4];
      rgba[out + 1] = row[x * 4 + 1];
      rgba[out + 2] = row[x * 4 + 2];
      rgba[out + 3] = row[x * 4 + 3];
    }
  }
  return true;
}

/** Decodes a small non-interlaced inline PNG (`<= 32x32`) synchronously with strict inflate bounds; returns null on anything else. */
export function decodeSmallPngSync(dataUri: string): DecodedSmallPng | null {
  const trimmed = dataUri.trim();
  if (trimmed.length > MAX_PATTERN_PNG_BASE64 + 32) return null;
  const match = PNG_DATA_URI.exec(trimmed);
  if (!match || match[1].length > MAX_PATTERN_PNG_BASE64) return null;
  const raw = Buffer.from(match[1], 'base64');
  const chunks = parsePngChunks(raw);
  if (!chunks) return null;
  const bitsPerPixel = bitsPerPixelOf(chunks.colorType, chunks.bitDepth);
  if (bitsPerPixel === 0) return null;
  const rowBytes = Math.ceil((chunks.width * bitsPerPixel) / 8);
  const stride = rowBytes + 1;
  const expectedBytes = stride * chunks.height;
  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(chunks.idat), { maxOutputLength: expectedBytes });
  } catch {
    return null;
  }
  if (inflated.length !== expectedBytes) return null;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const rgba = new Uint8Array(chunks.width * chunks.height * 4);
  let prior = new Uint8Array(rowBytes);
  for (let y = 0; y < chunks.height; y++) {
    const start = y * stride;
    const row = new Uint8Array(inflated.subarray(start + 1, start + stride));
    if (!unfilterPngRow(inflated[start], row, prior, bpp)) return null;
    if (!writeRowToRgba(chunks, row, y, rgba)) return null;
    prior = row;
  }
  return { width: chunks.width, height: chunks.height, rgba };
}

/** Merges matching pixels of a discrete grid into maximal disjoint rectangles (horizontal runs collapsed vertically). */
export function mergeGridRects(width: number, height: number, match: (x: number, y: number) => boolean): GridRect[] {
  const done: GridRect[] = [];
  let active = new Map<string, GridRect>();
  for (let y = 0; y < height; y++) {
    const next = new Map<string, GridRect>();
    let x = 0;
    while (x < width) {
      while (x < width && !match(x, y)) x++;
      if (x >= width) break;
      const x0 = x;
      while (x < width && match(x, y)) x++;
      const key = `${x0}:${x}`;
      const prev = active.get(key);
      if (prev) {
        prev.y1 = y + 1;
        next.set(key, prev);
        active.delete(key);
      } else {
        next.set(key, { x0, y0: y, x1: x, y1: y + 1 });
      }
    }
    for (const rect of active.values()) done.push(rect);
    active = next;
  }
  for (const rect of active.values()) done.push(rect);
  return done;
}

/** Decodes an opaque low-colour PNG (`<= 32x32`, `<= 16` colours) into its dominant background colour plus merged foreground layers. */
export function extractOpaquePngTile(dataUri: string): OpaquePngTile | null {
  const png = decodeSmallPngSync(dataUri);
  if (!png) return null;
  const counts = new Map<number, number>();
  const { width, height, rgba } = png;
  const total = width * height;
  for (let i = 0; i < total; i++) {
    if (rgba[i * 4 + 3] !== 255) return null;
    const key = (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (counts.size > MAX_PATTERN_PNG_COLOURS) return null;
  }
  let dominantKey = 0;
  let dominantCount = -1;
  for (const [key, count] of counts) {
    if (count > dominantCount) [dominantKey, dominantCount] = [key, count];
  }
  const toRgb = (key: number): RgbColor => ({ r: (key >> 16) & 0xff, g: (key >> 8) & 0xff, b: key & 0xff });
  const layers: OpaquePngLayer[] = [];
  for (const key of counts.keys()) {
    if (key === dominantKey) continue;
    const [r, g, b] = [(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff];
    const rects = mergeGridRects(width, height, (x, y) => {
      const idx = (y * width + x) * 4;
      return rgba[idx] === r && rgba[idx + 1] === g && rgba[idx + 2] === b;
    });
    if (rects.length > 0) layers.push({ color: toRgb(key), rects });
  }
  return { width, height, dominant: toRgb(dominantKey), layers };
}

type MaskFilterSpec =
  | { kind: 'remove-color' }
  | { kind: 'luma-to-alpha'; weights: readonly [number, number, number] };

interface MaskFilterState {
  removeColor: boolean;
  lumaWeights: readonly [number, number, number] | null;
}

const ALIGN_FACTORS: Readonly<Record<string, number>> = { min: 0, mid: 0.5, max: 1 };

/**
 * Computes the affine matrix mapping `[0..srcW] x [0..srcH]` into `[dstX..dstX+dstW] x [dstY..dstY+dstH]` per SVG 1.1
 * `preserveAspectRatio` (default `xMidYMid meet`). Returns null on unsupported values or `slice` when aspect ratios differ.
 */
export function imagePlacementMatrix(
  preserveAspectRatio: string | undefined,
  dst: { x: number; y: number; width: number; height: number },
  src: { width: number; height: number }
): AffineMatrix | null {
  const parts = (preserveAspectRatio ?? 'xMidYMid meet').trim().split(/\s+/);
  const align = parts[0] ?? 'xMidYMid';
  if (align === 'none') {
    return [dst.width / src.width, 0, 0, dst.height / src.height, dst.x, dst.y];
  }
  const match = /^x(Min|Mid|Max)Y(Min|Mid|Max)$/.exec(align);
  if (!match) return null;
  const mode = parts[1] ?? 'meet';
  if (mode !== 'meet' && mode !== 'slice') return null;
  const sx = dst.width / src.width;
  const sy = dst.height / src.height;
  if (mode === 'slice' && Math.abs(sx - sy) > FILTER_TOLERANCE * Math.max(sx, sy)) return null;
  const scale = Math.min(sx, sy);
  const tx = dst.x + (dst.width - src.width * scale) * ALIGN_FACTORS[match[1].toLowerCase()];
  const ty = dst.y + (dst.height - src.height * scale) * ALIGN_FACTORS[match[2].toLowerCase()];
  return [scale, 0, 0, scale, tx, ty];
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= FILTER_TOLERANCE;
}

/** Classifies a `<filter>` node strictly by its `<feColorMatrix values>` numbers (never by id name). */
function classifyMaskFilter(filterRef: string | undefined, ids: ReadonlyMap<string, PatternNode>): MaskFilterSpec | null {
  if (!filterRef) return null;
  const id = URL_REF.exec(filterRef.trim())?.[1];
  const node = id ? ids.get(id) : undefined;
  if (!node || node.name !== 'filter' || node.children.length !== 1) return null;
  const matrix = node.children[0];
  if (matrix.name !== 'feColorMatrix') return null;
  const type = (matrix.attrs.get('type') ?? 'matrix').trim();
  if (type !== 'matrix') return null;
  const nums = (matrix.attrs.get('values') ?? '').trim().split(/[\s,]+/).map(Number);
  if (nums.length !== 20 || nums.some((n) => !Number.isFinite(n))) return null;
  // First three rows must map RGB -> constant white (1, 1, 1) as Poppler's Cairo SVG masks emit.
  const whiteRgb = [0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let i = 0; i < 15; i++) if (!near(nums[i], whiteRgb[i])) return null;
  if (near(nums[15], 0) && near(nums[16], 0) && near(nums[17], 0) && near(nums[18], 1) && near(nums[19], 0)) return { kind: 'remove-color' };
  const sum = nums[15] + nums[16] + nums[17];
  if (nums[15] >= 0 && nums[16] >= 0 && nums[17] >= 0 && near(sum, 1) && near(nums[18], 0) && near(nums[19], 0)) {
    return { kind: 'luma-to-alpha', weights: [nums[15], nums[16], nums[17]] };
  }
  return null;
}

function hasUnsupportedMaskNodeAttrs(node: PatternNode): boolean {
  if ((node.attrs.get('style') ?? '').trim() !== '') return true;
  if ((node.attrs.get('display') ?? '').trim() === 'none') return true;
  const vis = (node.attrs.get('visibility') ?? '').trim();
  if (vis !== '' && vis !== 'visible' && vis !== 'inherit') return true;
  const op = (node.attrs.get('opacity') ?? '').trim();
  if (op !== '' && op !== '1') return true;
  const clip = (node.attrs.get('clip-path') ?? '').trim();
  if (clip !== '' && clip !== 'none') return true;
  const mask = (node.attrs.get('mask') ?? '').trim();
  return mask !== '' && mask !== 'none';
}

function multiplyAffine(a: AffineMatrix, b: AffineMatrix): AffineMatrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

export interface BilevelMaskResult {
  rects: GridRect[];
  /** Transform mapping pixel-grid coordinates `[0..width] x [0..height]` into the mask's user space. */
  transform: AffineMatrix;
}

function resolveMaskImage(
  node: PatternNode,
  ids: ReadonlyMap<string, PatternNode>,
  transformOf: (value: string) => AffineMatrix,
  ctm: AffineMatrix,
  filters: MaskFilterState,
  depth: number
): { image: PatternNode; transform: AffineMatrix; filters: MaskFilterState } | null {
  if (depth > 8 || hasUnsupportedMaskNodeAttrs(node)) return null;
  const localCtm = node.attrs.has('transform') ? multiplyAffine(ctm, transformOf(node.attrs.get('transform') ?? '')) : ctm;
  let nextFilters = filters;
  if (node.attrs.has('filter')) {
    const mode = classifyMaskFilter(node.attrs.get('filter'), ids);
    if (!mode) return null;
    if (mode.kind === 'remove-color') {
      // An inner remove-color would erase RGB before an outer luma-to-alpha could read it.
      if (filters.lumaWeights !== null) return null;
      nextFilters = { removeColor: true, lumaWeights: null };
    } else {
      if (filters.lumaWeights !== null) return null;
      nextFilters = { removeColor: true, lumaWeights: mode.weights };
    }
  }
  if (node.name === 'image') return { image: node, transform: localCtm, filters: nextFilters };
  if (node.name === 'use') {
    const href = (node.attrs.get('href') ?? node.attrs.get('xlink:href') ?? '').trim();
    if (!href.startsWith('#')) return null;
    const target = ids.get(href.slice(1));
    if (!target) return null;
    const x = Number(node.attrs.get('x') ?? '0');
    const y = Number(node.attrs.get('y') ?? '0');
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const useCtm = x !== 0 || y !== 0 ? multiplyAffine(localCtm, [1, 0, 0, 1, x, y]) : localCtm;
    return resolveMaskImage(target, ids, transformOf, useCtm, nextFilters, depth + 1);
  }
  if (node.name === 'g' && node.children.length === 1) {
    return resolveMaskImage(node.children[0], ids, transformOf, localCtm, nextFilters, depth + 1);
  }
  return null;
}

function isSupportedMaskContainer(maskNode: PatternNode): boolean {
  if (maskNode.name !== 'mask' || maskNode.children.length !== 1 || hasUnsupportedMaskNodeAttrs(maskNode)) return false;
  if (maskNode.attrs.get('maskContentUnits')?.trim() === 'objectBoundingBox') return false;
  const maskType = maskNode.attrs.get('mask-type')?.trim() ?? '';
  if (maskType !== '' && maskType !== 'luminance') return false;
  return !maskNode.attrs.has('x') && !maskNode.attrs.has('y') && !maskNode.attrs.has('width') && !maskNode.attrs.has('height');
}

function bilevelMaskBits(png: DecodedSmallPng, filters: MaskFilterState): Uint8Array | null {
  const { lumaWeights, removeColor } = filters;
  const maskBits = new Uint8Array(png.width * png.height);
  for (let i = 0; i < maskBits.length; i++) {
    const r = png.rgba[i * 4] / 255;
    const g = png.rgba[i * 4 + 1] / 255;
    const b = png.rgba[i * 4 + 2] / 255;
    const a = png.rgba[i * 4 + 3] / 255;
    let opacity: number;
    if (lumaWeights !== null) {
      if (png.rgba[i * 4 + 3] !== 255) return null;
      opacity = lumaWeights[0] * r + lumaWeights[1] * g + lumaWeights[2] * b;
    } else if (removeColor) {
      opacity = a;
    } else {
      opacity = (0.2126 * r + 0.7152 * g + 0.0722 * b) * a;
    }
    if (opacity > BILEVEL_EPSILON && opacity < 1 - BILEVEL_EPSILON) return null;
    maskBits[i] = opacity >= 0.5 ? 1 : 0;
  }
  return maskBits;
}

/**
 * Extracts exact bilevel (0 or 1) mask rectangles from a Poppler/Cairo `<mask>` wrapping a tiny (`<= 32x32`) inline PNG.
 * Returns null if the mask uses unsupported filters, non-PNG images, or any intermediate opacity pixel.
 */
export function extractBilevelMaskRects(
  maskNode: PatternNode,
  ids: ReadonlyMap<string, PatternNode>,
  transformOf: (value: string) => AffineMatrix
): BilevelMaskResult | null {
  if (!isSupportedMaskContainer(maskNode)) return null;
  const resolved = resolveMaskImage(maskNode.children[0], ids, transformOf, IDENTITY_MATRIX, { removeColor: false, lumaWeights: null }, 0);
  if (!resolved) return null;
  const href = resolved.image.attrs.get('href') ?? resolved.image.attrs.get('xlink:href') ?? '';
  const png = decodeSmallPngSync(href);
  if (!png) return null;
  const imgX = Number(resolved.image.attrs.get('x') ?? '0');
  const imgY = Number(resolved.image.attrs.get('y') ?? '0');
  const imgW = Number(resolved.image.attrs.get('width') ?? String(png.width));
  const imgH = Number(resolved.image.attrs.get('height') ?? String(png.height));
  if (!Number.isFinite(imgX) || !Number.isFinite(imgY) || !(imgW > 0) || !(imgH > 0)) return null;
  const pixelToImg = imagePlacementMatrix(
    resolved.image.attrs.get('preserveAspectRatio'),
    { x: imgX, y: imgY, width: imgW, height: imgH },
    { width: png.width, height: png.height }
  );
  if (!pixelToImg) return null;
  const maskBits = bilevelMaskBits(png, resolved.filters);
  if (!maskBits) return null;
  const rects = mergeGridRects(png.width, png.height, (x, y) => maskBits[y * png.width + x] === 1);
  return { rects, transform: multiplyAffine(resolved.transform, pixelToImg) };
}
