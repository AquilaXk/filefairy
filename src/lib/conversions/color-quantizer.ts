/**
 * Perceptual palette quantization in Oklab (B. Ottosson, 2020) with linear-light dithering.
 *
 * Palette: a 5-bit-per-channel histogram holds every opaque pixel (nothing is sampled); median cut by variance
 * (P. Heckbert, "Color image quantization for frame buffer display", 1982, with the box chosen and split by
 * weighted variance as in M. Gervautz and W. Purgathofer, 1990) divides it into the requested number of boxes;
 * weighted k-means (S. Lloyd, 1982) over the histogram then refines the centroids until they stop moving.
 * An image that has no more distinct colours than the palette allows keeps them exactly.
 *
 * Mapping: a k-d tree over the palette gives the exact nearest colour in Oklab; without dithering it is asked once for
 * each distinct colour of the raster and `image-colour-memo.ts` keeps the answer for the pixels that repeat it. Floyd-Steinberg
 * error diffusion (1976) runs serpentine in linear light, so the average light of a dithered area matches the source; Riemersma
 * (1998) dithering follows a Hilbert curve; blue-noise dithering thresholds with a void-and-cluster mask
 * (`blue-noise-mask.ts`).
 *
 * Everything works on typed arrays; no object is allocated per pixel.
 */

import os from 'node:os';
import { ConversionFailedError } from '../types';
import { BLUE_NOISE_SIDE, blueNoiseCentred } from './blue-noise-mask';
import { COLOUR_MEMO_LAB_STRIDE, ColourMemo } from './image-colour-memo';
import { DirectColourMemo } from './image-colour-direct-memo';
import { GIF_PHOTO_PIXEL_BUDGET, QUANTIZER_PIXEL_BUDGET, assertPixelBudget } from './image-input-limits';
import { KdTree3 } from './kd-tree';
import { getCpuPool, runCpuTask, shareBytes } from '../workers/cpu-pool';
import {
  HISTOGRAM_BINS,
  HISTOGRAM_SHIFT,
  QUANT_ALPHA_THRESHOLD,
  QUANT_HISTOGRAM_BITS,
  QUANT_MAX_COLORS,
  clampColourCount,
  histogramStripesTransfer,
  mergeHistogramStripes,
  type HistogramStripePayload,
  type HistogramStripeResult,
  type MergedStripeHistogram,
} from './color-quantizer-histogram';

export { QUANT_ALPHA_THRESHOLD, QUANT_HISTOGRAM_BITS, QUANT_MAX_COLORS };

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a?: number;
}

export interface OklabColor {
  L: number;
  a: number;
  b: number;
  alpha?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Limits and constants
// ---------------------------------------------------------------------------------------------------------------

/** k-means passes over the histogram; the refinement usually settles in fewer. */
export const QUANT_MAX_ITERATIONS = 18;
/** k-means stops when no centroid moves more than this in Oklab (about a twentieth of a just-noticeable difference). */
export const QUANT_CONVERGENCE_DELTA = 1e-4;
/** Rasters of at least this many pixels are mapped through the candidate grid (it costs a few tens of ms to build). */
const GRID_MIN_PIXELS = 100_000;
/** Pixels from which the palette mapper keeps its colour answers in a table indexed by the colour (`DirectColourMemo`). */
export const DIRECT_MEMO_MIN_PIXELS = 1 << 20;
/** Hilbert-curve error queue length of Riemersma dithering. */
const RIEMERSMA_QUEUE_SIZE = 16;
/** Blue-noise amplitude, as a share of the typical spacing between palette colours. */
const BLUE_NOISE_STRENGTH = 1.0;
/** Offsets that decorrelate the mask samples of the three colour channels. */
const BLUE_NOISE_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [21, 37],
  [43, 11],
];

const RGBA_STRIDE = 4;
const RGB_STRIDE = 3;
const BYTE_MAX = 255;
/** Open-addressing table for the exact distinct-colour count: at most four times the palette limit. */
const EXACT_TABLE_SIZE = 4 * QUANT_MAX_COLORS;

// ---------------------------------------------------------------------------------------------------------------
// Colour conversions
// ---------------------------------------------------------------------------------------------------------------

const SRGB_TO_LINEAR_TABLE = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const norm = i / BYTE_MAX;
    table[i] = norm <= 0.04045 ? norm / 12.92 : Math.pow((norm + 0.055) / 1.055, 2.4);
  }
  return table;
})();

/** Converts an sRGB component (0..255) to linear light RGB (0..1). */
export function srgbToLinear(c: number): number {
  const norm = Math.max(0, Math.min(BYTE_MAX, c)) / BYTE_MAX;
  return norm <= 0.04045 ? norm / 12.92 : Math.pow((norm + 0.055) / 1.055, 2.4);
}

/** Converts a linear light RGB component (0..1) to sRGB (0..255). */
export function linearToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  const srgb = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1.0 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(BYTE_MAX, srgb * BYTE_MAX)));
}

/** Oklab of linear sRGB components, written to `out[offset..offset + 2]`. */
function linearToOklab(r: number, g: number, b: number, out: Float64Array, offset: number): void {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[offset] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[offset + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[offset + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
}

/** Converts 24-bit sRGB color into Ottosson's Oklab perceptual color space. */
export function rgbToOklab(rgb: RgbColor): OklabColor {
  const out = new Float64Array(3);
  linearToOklab(srgbToLinear(rgb.r), srgbToLinear(rgb.g), srgbToLinear(rgb.b), out, 0);
  return { L: out[0], a: out[1], b: out[2], alpha: rgb.a !== undefined ? rgb.a : BYTE_MAX };
}

/** Converts Oklab color back to 24-bit sRGB space. */
export function oklabToRgb(oklab: OklabColor): RgbColor {
  const { L, a, b, alpha } = oklab;
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    r: linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: alpha !== undefined ? alpha : BYTE_MAX,
  };
}

/** Perceptual Euclidean distance Delta E_OK between two Oklab colors. */
export function deltaEOk(c1: OklabColor, c2: OklabColor): number {
  const dL = c1.L - c2.L;
  const da = c1.a - c2.a;
  const db = c1.b - c2.b;
  return Math.sqrt(dL * dL + da * da + db * db);
}

/** Perceptual Delta E_OK directly between two RGB colors. */
export function deltaEOkRgb(rgb1: RgbColor, rgb2: RgbColor): number {
  return deltaEOk(rgbToOklab(rgb1), rgbToOklab(rgb2));
}

/** Index of the nearest color in an Oklab palette to a given Oklab target (a linear scan for small lists). */
export function findNearestColorIndexOklab(target: OklabColor, paletteOklab: OklabColor[]): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < paletteOklab.length; i++) {
    const dist = deltaEOk(target, paletteOklab[i]);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
      if (dist === 0) break;
    }
  }
  return bestIdx;
}

/**
 * 3D spatial voxel inverse colormap for exact nearest-palette-colour lookup using the
 * box-distance pruning theorem (P. Heckbert, SIGGRAPH '82): partitions `[0..255]^3` into
 * `32 x 32 x 32` axis-aligned 8-wide bins, precomputes 1D per-bin minimum/maximum squared
 * distances once, and lazily prunes each visited voxel to candidates with
 * `minDist²(p, voxel) <= min_q maxDist²(q, voxel)`.
 */
const VOXEL_BINS_PER_AXIS = 32;
const VOXEL_BIN_SHIFT = 3;
const VOXEL_BIN_WIDTH = 1 << VOXEL_BIN_SHIFT;
const VOXEL_TOTAL_CELLS = VOXEL_BINS_PER_AXIS ** 3;

function buildAxisBinDistances(
  coords: Uint8Array,
  size: number
): { near2: Int32Array; far2: Int32Array } {
  const near2 = new Int32Array(VOXEL_BINS_PER_AXIS * size);
  const far2 = new Int32Array(VOXEL_BINS_PER_AXIS * size);
  for (let bin = 0; bin < VOXEL_BINS_PER_AXIS; bin += 1) {
    const lo = bin << VOXEL_BIN_SHIFT;
    const hi = lo + VOXEL_BIN_WIDTH - 1;
    const base = bin * size;
    for (let i = 0; i < size; i += 1) {
      const v = coords[i];
      let dNear = 0;
      if (v < lo) dNear = lo - v;
      else if (v > hi) dNear = v - hi;
      const dFar = Math.max(Math.abs(v - lo), Math.abs(v - hi));
      near2[base + i] = dNear * dNear;
      far2[base + i] = dFar * dFar;
    }
  }
  return { near2, far2 };
}

export class PaletteInverseCmap {
  readonly size: number;
  private readonly pr: Uint8Array;
  private readonly pg: Uint8Array;
  private readonly pb: Uint8Array;
  private readonly nearR2: Int32Array;
  private readonly farR2: Int32Array;
  private readonly nearG2: Int32Array;
  private readonly farG2: Int32Array;
  private readonly nearB2: Int32Array;
  private readonly farB2: Int32Array;
  private readonly cells = new Int32Array(VOXEL_TOTAL_CELLS).fill(-1);
  private pool = new Uint16Array(2048);
  private poolLength = 0;
  private readonly minDistScratch: Int32Array;

  constructor(palette: Uint8Array, size: number) {
    if (!Number.isInteger(size) || size < 1 || size > QUANT_MAX_COLORS || palette.length < size * RGB_STRIDE) {
      throw new RangeError(`PaletteInverseCmap requires 1 to ${QUANT_MAX_COLORS} palette colours, got ${size}.`);
    }
    this.size = size;
    this.pr = new Uint8Array(size);
    this.pg = new Uint8Array(size);
    this.pb = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      this.pr[i] = palette[i * RGB_STRIDE];
      this.pg[i] = palette[i * RGB_STRIDE + 1];
      this.pb[i] = palette[i * RGB_STRIDE + 2];
    }
    const rTables = buildAxisBinDistances(this.pr, size);
    const gTables = buildAxisBinDistances(this.pg, size);
    const bTables = buildAxisBinDistances(this.pb, size);
    this.nearR2 = rTables.near2;
    this.farR2 = rTables.far2;
    this.nearG2 = gTables.near2;
    this.farG2 = gTables.far2;
    this.nearB2 = bTables.near2;
    this.farB2 = bTables.far2;
    this.minDistScratch = new Int32Array(size);
  }

  private populateVoxel(cellIndex: number, br: number, bg: number, bb: number): number {
    const { size, nearR2, farR2, nearG2, farG2, nearB2, farB2, minDistScratch } = this;
    const rBase = br * size;
    const gBase = bg * size;
    const bBase = bb * size;

    let upperBound = 0x7fffffff;
    for (let i = 0; i < size; i += 1) {
      const dMin = nearR2[rBase + i] + nearG2[gBase + i] + nearB2[bBase + i];
      minDistScratch[i] = dMin;
      const dMax = farR2[rBase + i] + farG2[gBase + i] + farB2[bBase + i];
      if (dMax < upperBound) upperBound = dMax;
    }

    let survivorCount = 0;
    let onlySurvivor = 0;
    for (let i = 0; i < size; i += 1) {
      if (minDistScratch[i] <= upperBound) {
        onlySurvivor = i;
        survivorCount += 1;
      }
    }

    if (survivorCount === 1) {
      this.cells[cellIndex] = onlySurvivor;
      return onlySurvivor;
    }

    if (this.poolLength + survivorCount + 1 > this.pool.length) {
      const expanded = new Uint16Array(Math.max(this.pool.length * 2, this.poolLength + survivorCount + 1024));
      expanded.set(this.pool.subarray(0, this.poolLength));
      this.pool = expanded;
    }

    const offset = this.poolLength;
    this.pool[offset] = survivorCount;
    let writePos = offset + 1;
    for (let i = 0; i < size; i += 1) {
      if (minDistScratch[i] <= upperBound) {
        this.pool[writePos] = i;
        writePos += 1;
      }
    }
    this.poolLength = writePos;

    const encoded = -(offset + 2);
    this.cells[cellIndex] = encoded;
    return encoded;
  }

  nearest(r: number, g: number, b: number): number {
    const cr = Math.max(0, Math.min(BYTE_MAX, r | 0));
    const cg = Math.max(0, Math.min(BYTE_MAX, g | 0));
    const cb = Math.max(0, Math.min(BYTE_MAX, b | 0));

    const br = cr >> VOXEL_BIN_SHIFT;
    const bg = cg >> VOXEL_BIN_SHIFT;
    const bb = cb >> VOXEL_BIN_SHIFT;
    const cellIndex = (br << 10) | (bg << 5) | bb;

    let entry = this.cells[cellIndex];
    if (entry === -1) {
      entry = this.populateVoxel(cellIndex, br, bg, bb);
    }
    if (entry >= 0) return entry;

    const offset = -entry - 2;
    const pool = this.pool;
    const count = pool[offset];
    let bestIdx = pool[offset + 1];

    const { pr, pg, pb } = this;
    const dr0 = cr - pr[bestIdx];
    const dg0 = cg - pg[bestIdx];
    const db0 = cb - pb[bestIdx];
    let bestDist = dr0 * dr0 + dg0 * dg0 + db0 * db0;
    if (bestDist === 0) return bestIdx;

    for (let k = 1; k < count; k += 1) {
      const idx = pool[offset + 1 + k];
      const dr = cr - pr[idx];
      const dg = cg - pg[idx];
      const db = cb - pb[idx];
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
        if (dist === 0) break;
      }
    }
    return bestIdx;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Palette construction
// ---------------------------------------------------------------------------------------------------------------

export type DitherKind = 'none' | 'floyd-steinberg' | 'riemersma' | 'blue-noise';

export interface QuantizeOptions {
  dither?: DitherKind;
  /**
   * 'ignore' (default): alpha plays no part and every pixel is mapped. 'threshold': a pixel below
   * `QUANT_ALPHA_THRESHOLD` maps to a reserved transparent index and leaves the palette and dither alone.
   */
  transparency?: 'ignore' | 'threshold';
  /**
   * Without dithering only: a pixel keeps the colour of the pixel before it when that colour is at most (1 + runTolerance)
   * times as far from it as the nearest colour is (0, the default, maps every pixel to its nearest colour). Where the
   * nearest colour flips between two neighbours of nearly equal distance the file gains a run for the LZW coder, as
   * a lossy GIF writer does, and the picture moves by less than the palette's own rounding.
   */
  runTolerance?: number;
}

export interface IndexedImage {
  /** Palette colours as r, g, b triples, transparent entry (if any) last as 0, 0, 0. */
  palette: Uint8Array;
  paletteSize: number;
  indices: Uint8Array;
  /** Index that stands for transparent pixels, or -1 when the image keeps none. */
  transparentIndex: number;
}

function assertRaster(pixels: ArrayLike<number>, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ConversionFailedError(`Palette quantization needs a positive integer size; got ${width} x ${height}.`);
  }
  if (pixels.length < width * height * RGBA_STRIDE) {
    throw new ConversionFailedError(`Palette quantization needs ${width * height * RGBA_STRIDE} bytes of RGBA pixels, got ${pixels.length}.`);
  }
}

/** The image's distinct opaque colours as packed 0xRRGGBB when there are at most `limit`; otherwise null. */
function exactColours(pixels: ArrayLike<number>, pixelCount: number, limit: number, ignoreTransparent: boolean): Int32Array | null {
  const table = new Int32Array(EXACT_TABLE_SIZE).fill(-1);
  const found = new Int32Array(limit);
  let count = 0;
  let lastKey = -1;
  for (let p = 0; p < pixelCount; p += 1) {
    const i = p * RGBA_STRIDE;
    if (ignoreTransparent && pixels[i + 3] < QUANT_ALPHA_THRESHOLD) continue;
    const key = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
    if (key === lastKey) continue;
    lastKey = key;
    let slot = Math.imul(key, 0x9e3779b1) >>> 22;
    slot %= EXACT_TABLE_SIZE;
    for (;;) {
      const held = table[slot];
      if (held === -1) {
        if (count === limit) return null;
        table[slot] = key;
        found[count] = key;
        count += 1;
        break;
      }
      if (held === key) break;
      slot = (slot + 1) % EXACT_TABLE_SIZE;
    }
  }
  return found.subarray(0, count);
}

interface Histogram {
  /** Occupied bins: pixel count, and mean colour in Oklab (L, a, b interleaved). */
  size: number;
  weight: Float64Array;
  lab: Float64Array;
}

const HISTOGRAM_COUNTS = new Uint32Array(HISTOGRAM_BINS);
const HISTOGRAM_SUMS_R = new Float64Array(HISTOGRAM_BINS);
const HISTOGRAM_SUMS_G = new Float64Array(HISTOGRAM_BINS);
const HISTOGRAM_SUMS_B = new Float64Array(HISTOGRAM_BINS);

/**
 * Pixels counted by one call of `countColours`. A call that runs for hundreds of milliseconds depends on the engine replacing its loop
 * while it runs; when the compiled code of an earlier call was dropped, that replacement was seen to take 0.6 s of a 5 megapixel
 * picture. A call that ends within a millisecond or two enters the compiled code the next time, whatever the engine did in between.
 */
const HISTOGRAM_CHUNK_PIXELS = 1 << 16;

const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

/** Adds the pixels from `from` up to `to` to the histogram tables. */
function countColours(pixels: ArrayLike<number>, from: number, to: number, ignoreTransparent: boolean): void {
  const counts = HISTOGRAM_COUNTS;
  const sumsR = HISTOGRAM_SUMS_R;
  const sumsG = HISTOGRAM_SUMS_G;
  const sumsB = HISTOGRAM_SUMS_B;
  if (
    (pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray) &&
    (pixels.byteOffset & 3) === 0 &&
    IS_LITTLE_ENDIAN
  ) {
    const u32 = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >>> 2);
    for (let p = from; p < to; p += 1) {
      const val = u32[p];
      if (ignoreTransparent && (val >>> 24) < QUANT_ALPHA_THRESHOLD) continue;
      const r = val & 0xff;
      const g = (val >>> 8) & 0xff;
      const b = (val >>> 16) & 0xff;
      const bin = ((r >> HISTOGRAM_SHIFT) << (2 * QUANT_HISTOGRAM_BITS)) | ((g >> HISTOGRAM_SHIFT) << QUANT_HISTOGRAM_BITS) | (b >> HISTOGRAM_SHIFT);
      counts[bin] += 1;
      sumsR[bin] += r;
      sumsG[bin] += g;
      sumsB[bin] += b;
    }
    return;
  }
  for (let p = from; p < to; p += 1) {
    const i = p * RGBA_STRIDE;
    if (ignoreTransparent && pixels[i + 3] < QUANT_ALPHA_THRESHOLD) continue;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const bin = ((r >> HISTOGRAM_SHIFT) << (2 * QUANT_HISTOGRAM_BITS)) | ((g >> HISTOGRAM_SHIFT) << QUANT_HISTOGRAM_BITS) | (b >> HISTOGRAM_SHIFT);
    counts[bin] += 1;
    sumsR[bin] += r;
    sumsG[bin] += g;
    sumsB[bin] += b;
  }
}

function histogramFromRawTotals(
  counts: Uint32Array,
  sumsR: ArrayLike<number>,
  sumsG: ArrayLike<number>,
  sumsB: ArrayLike<number>
): Histogram {
  let occupied = 0;
  for (let bin = 0; bin < HISTOGRAM_BINS; bin += 1) if (counts[bin] > 0) occupied += 1;
  const weight = new Float64Array(occupied);
  const lab = new Float64Array(occupied * RGB_STRIDE);
  let k = 0;
  for (let bin = 0; bin < HISTOGRAM_BINS; bin += 1) {
    const n = counts[bin];
    if (n === 0) continue;
    weight[k] = n;
    linearToOklab(
      srgbToLinear(sumsR[bin] / n),
      srgbToLinear(sumsG[bin] / n),
      srgbToLinear(sumsB[bin] / n),
      lab,
      k * RGB_STRIDE
    );
    k += 1;
  }
  return { size: occupied, weight, lab };
}

function buildHistogram(pixels: ArrayLike<number>, pixelCount: number, ignoreTransparent: boolean): Histogram {
  const counts = HISTOGRAM_COUNTS;
  const sumsR = HISTOGRAM_SUMS_R;
  const sumsG = HISTOGRAM_SUMS_G;
  const sumsB = HISTOGRAM_SUMS_B;
  counts.fill(0);
  sumsR.fill(0);
  sumsG.fill(0);
  sumsB.fill(0);
  for (let from = 0; from < pixelCount; from += HISTOGRAM_CHUNK_PIXELS) countColours(pixels, from, Math.min(pixelCount, from + HISTOGRAM_CHUNK_PIXELS), ignoreTransparent);
  return histogramFromRawTotals(counts, sumsR, sumsG, sumsB);
}

interface Box {
  start: number;
  end: number;
  /** Sum over the box of weight x squared distance to the box's mean: the error this box would leave. */
  error: number;
}

/** Weighted mean and total squared error of the histogram entries order[start..end). */
function boxStatistics(histogram: Histogram, order: Uint32Array, start: number, end: number, mean: Float64Array): number {
  let weightSum = 0;
  mean[0] = 0;
  mean[1] = 0;
  mean[2] = 0;
  for (let i = start; i < end; i += 1) {
    const e = order[i];
    const w = histogram.weight[e];
    weightSum += w;
    mean[0] += w * histogram.lab[e * RGB_STRIDE];
    mean[1] += w * histogram.lab[e * RGB_STRIDE + 1];
    mean[2] += w * histogram.lab[e * RGB_STRIDE + 2];
  }
  mean[0] /= weightSum;
  mean[1] /= weightSum;
  mean[2] /= weightSum;
  let error = 0;
  for (let i = start; i < end; i += 1) {
    const e = order[i];
    const dL = histogram.lab[e * RGB_STRIDE] - mean[0];
    const da = histogram.lab[e * RGB_STRIDE + 1] - mean[1];
    const db = histogram.lab[e * RGB_STRIDE + 2] - mean[2];
    error += histogram.weight[e] * (dL * dL + da * da + db * db);
  }
  return error;
}

/** Divides the histogram into at most `k` boxes by repeatedly splitting the box with the most error at its weighted median. */
function medianCut(histogram: Histogram, k: number): { order: Uint32Array; boxes: Box[] } {
  const order = new Uint32Array(histogram.size);
  for (let i = 0; i < histogram.size; i += 1) order[i] = i;
  const mean = new Float64Array(RGB_STRIDE);
  const boxes: Box[] = [{ start: 0, end: histogram.size, error: boxStatistics(histogram, order, 0, histogram.size, mean) }];
  while (boxes.length < k) {
    let pick = -1;
    let pickError = 0;
    for (let b = 0; b < boxes.length; b += 1) {
      if (boxes[b].end - boxes[b].start > 1 && boxes[b].error > pickError) {
        pickError = boxes[b].error;
        pick = b;
      }
    }
    if (pick === -1) break;
    const box = boxes[pick];
    // Split along the axis with the largest weighted variance.
    boxStatistics(histogram, order, box.start, box.end, mean);
    let axis = 0;
    let axisVariance = -1;
    for (let d = 0; d < RGB_STRIDE; d += 1) {
      let variance = 0;
      for (let i = box.start; i < box.end; i += 1) {
        const e = order[i];
        const delta = histogram.lab[e * RGB_STRIDE + d] - mean[d];
        variance += histogram.weight[e] * delta * delta;
      }
      if (variance > axisVariance) {
        axisVariance = variance;
        axis = d;
      }
    }
    order.subarray(box.start, box.end).sort((x, y) => histogram.lab[x * RGB_STRIDE + axis] - histogram.lab[y * RGB_STRIDE + axis] || x - y);
    // Weighted median: the first entry at which half of the box's weight is reached.
    let total = 0;
    for (let i = box.start; i < box.end; i += 1) total += histogram.weight[order[i]];
    let running = 0;
    let cut = box.start + 1;
    for (let i = box.start; i < box.end - 1; i += 1) {
      running += histogram.weight[order[i]];
      cut = i + 1;
      if (running * 2 >= total) break;
    }
    const left: Box = { start: box.start, end: cut, error: boxStatistics(histogram, order, box.start, cut, mean) };
    const right: Box = { start: cut, end: box.end, error: boxStatistics(histogram, order, cut, box.end, mean) };
    boxes.splice(pick, 1, left, right);
  }
  return { order, boxes };
}

/** Weighted k-means over the histogram from the median-cut centroids; returns the refined centroids (L, a, b). */
function refineCentroids(histogram: Histogram, initial: Float64Array, count: number, initialAssigned?: Int32Array): Float64Array {
  let centroids = Float64Array.from(initial);
  const sums = new Float64Array(count * RGB_STRIDE);
  const weights = new Float64Array(count);
  const assigned = initialAssigned ? Int32Array.from(initialAssigned) : new Int32Array(histogram.size).fill(-1);
  for (let iteration = 0; iteration < QUANT_MAX_ITERATIONS; iteration += 1) {
    const tree = new KdTree3(centroids, count);
    sums.fill(0);
    weights.fill(0);
    let worst = -1;
    let worstDistance = -1;
    let lastCluster = 0;
    for (let e = 0; e < histogram.size; e += 1) {
      const o = e * RGB_STRIDE;
      const hint = assigned[e] >= 0 ? assigned[e] : lastCluster;
      const c = tree.nearestIndex(histogram.lab[o], histogram.lab[o + 1], histogram.lab[o + 2], hint);
      assigned[e] = c;
      lastCluster = c;
      const w = histogram.weight[e];
      weights[c] += w;
      sums[c * RGB_STRIDE] += w * histogram.lab[o];
      sums[c * RGB_STRIDE + 1] += w * histogram.lab[o + 1];
      sums[c * RGB_STRIDE + 2] += w * histogram.lab[o + 2];
      if (tree.lastDistance2 * w > worstDistance) {
        worstDistance = tree.lastDistance2 * w;
        worst = e;
      }
    }
    const next = new Float64Array(count * RGB_STRIDE);
    let maxShift = 0;
    for (let c = 0; c < count; c += 1) {
      const o = c * RGB_STRIDE;
      if (weights[c] > 0) {
        next[o] = sums[o] / weights[c];
        next[o + 1] = sums[o + 1] / weights[c];
        next[o + 2] = sums[o + 2] / weights[c];
      } else if (worst >= 0) {
        // An empty cluster moves to the entry that is worst served, once per pass.
        next[o] = histogram.lab[worst * RGB_STRIDE];
        next[o + 1] = histogram.lab[worst * RGB_STRIDE + 1];
        next[o + 2] = histogram.lab[worst * RGB_STRIDE + 2];
        worst = -1;
      } else {
        next[o] = centroids[o];
        next[o + 1] = centroids[o + 1];
        next[o + 2] = centroids[o + 2];
      }
      maxShift = Math.max(maxShift, Math.hypot(next[o] - centroids[o], next[o + 1] - centroids[o + 1], next[o + 2] - centroids[o + 2]));
    }
    centroids = next;
    if (maxShift < QUANT_CONVERGENCE_DELTA) break;
  }
  return centroids;
}

function exactRgbPalette(exact: Int32Array): Uint8Array {
  if (exact.length === 0) return Uint8Array.of(0, 0, 0);
  const palette = new Uint8Array(exact.length * RGB_STRIDE);
  for (let i = 0; i < exact.length; i += 1) {
    palette[i * RGB_STRIDE] = (exact[i] >> 16) & BYTE_MAX;
    palette[i * RGB_STRIDE + 1] = (exact[i] >> 8) & BYTE_MAX;
    palette[i * RGB_STRIDE + 2] = exact[i] & BYTE_MAX;
  }
  return palette;
}

function paletteFromHistogram(histogram: Histogram, maxColors: number): Uint8Array {
  const { order, boxes } = medianCut(histogram, maxColors);
  const initial = new Float64Array(boxes.length * RGB_STRIDE);
  const initialAssigned = new Int32Array(histogram.size);
  const mean = new Float64Array(RGB_STRIDE);
  boxes.forEach((box, i) => {
    boxStatistics(histogram, order, box.start, box.end, mean);
    initial.set(mean, i * RGB_STRIDE);
    for (let j = box.start; j < box.end; j += 1) initialAssigned[order[j]] = i;
  });
  const centroids = refineCentroids(histogram, initial, boxes.length, initialAssigned);
  const palette = new Uint8Array(boxes.length * RGB_STRIDE);
  for (let i = 0; i < boxes.length; i += 1) {
    const rgb = oklabToRgb({ L: centroids[i * RGB_STRIDE], a: centroids[i * RGB_STRIDE + 1], b: centroids[i * RGB_STRIDE + 2] });
    palette[i * RGB_STRIDE] = rgb.r;
    palette[i * RGB_STRIDE + 1] = rgb.g;
    palette[i * RGB_STRIDE + 2] = rgb.b;
  }
  return palette;
}

/** Palette (r, g, b triples) for the image's opaque pixels, at most `maxColors` colours. */
function buildPalette(pixels: ArrayLike<number>, pixelCount: number, maxColors: number, ignoreTransparent: boolean): Uint8Array {
  const exact = exactColours(pixels, pixelCount, maxColors, ignoreTransparent);
  if (exact !== null) return exactRgbPalette(exact);
  return paletteFromHistogram(buildHistogram(pixels, pixelCount, ignoreTransparent), maxColors);
}

// ---------------------------------------------------------------------------------------------------------------
// Mapping and dithering
// ---------------------------------------------------------------------------------------------------------------

/** A palette prepared for lookups: Oklab and linear-light copies, and the k-d tree over the Oklab points. */
interface PaletteModel {
  size: number;
  tree: KdTree3;
  linear: Float32Array;
  oklab: Float64Array;
}

function modelOf(palette: Uint8Array, size: number): PaletteModel {
  const linear = new Float32Array(size * RGB_STRIDE);
  const oklab = new Float64Array(size * RGB_STRIDE);
  for (let i = 0; i < size; i += 1) {
    const r = SRGB_TO_LINEAR_TABLE[palette[i * RGB_STRIDE]];
    const g = SRGB_TO_LINEAR_TABLE[palette[i * RGB_STRIDE + 1]];
    const b = SRGB_TO_LINEAR_TABLE[palette[i * RGB_STRIDE + 2]];
    linear[i * RGB_STRIDE] = r;
    linear[i * RGB_STRIDE + 1] = g;
    linear[i * RGB_STRIDE + 2] = b;
    linearToOklab(r, g, b, oklab, i * RGB_STRIDE);
  }
  return { size, tree: new KdTree3(oklab, size), linear, oklab };
}

/** Typical distance between neighbouring palette colours, in linear light and in Oklab. */
function paletteSpacing(model: PaletteModel): { linear: number; oklab: number } {
  if (model.size < 2) return { linear: 0, oklab: 0 };
  const linear: number[] = [];
  const perceptual: number[] = [];
  for (let i = 0; i < model.size; i += 1) {
    let bestLinear = Infinity;
    let bestOklab = Infinity;
    for (let j = 0; j < model.size; j += 1) {
      if (i === j) continue;
      let dl = 0;
      let dk = 0;
      for (let d = 0; d < RGB_STRIDE; d += 1) {
        dl += (model.linear[i * RGB_STRIDE + d] - model.linear[j * RGB_STRIDE + d]) ** 2;
        dk += (model.oklab[i * RGB_STRIDE + d] - model.oklab[j * RGB_STRIDE + d]) ** 2;
      }
      if (dl < bestLinear) bestLinear = dl;
      if (dk < bestOklab) bestOklab = dk;
    }
    linear.push(Math.sqrt(bestLinear));
    perceptual.push(Math.sqrt(bestOklab));
  }
  const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1];
  return { linear: median(linear), oklab: median(perceptual) };
}

/** Whether a colour is at most `distanceFactor` (squared) times as far from palette colour `previous` as from its nearest one. */
function withinRunTolerance(memo: Pick<ColourMemo, 'lab'>, entry: number, model: PaletteModel, previous: number, distanceFactor: number): boolean {
  const at = entry * COLOUR_MEMO_LAB_STRIDE;
  const to = previous * RGB_STRIDE;
  const dx = memo.lab[at + 1] - model.oklab[to];
  const dy = memo.lab[at + 2] - model.oklab[to + 1];
  const dz = memo.lab[at + 3] - model.oklab[to + 2];
  return dx * dx + dy * dy + dz * dz <= memo.lab[at] * distanceFactor;
}

/**
 * The plain mapper: each pixel takes the nearest palette colour (answered once per distinct colour of the raster, see
 * `image-colour-memo.ts`), or, where `runTolerance` is set, the colour of the pixel before it when that is nearly as near. What a
 * pixel takes therefore depends on the pixels before it through three values, which `run` starts from and which `resumeAt` sets
 * from a raster mapped up to a pixel: the key and the index of the last opaque pixel, and whether the pixel just before is opaque.
 */
class NearestMapper {
  private readonly lab = new Float64Array(RGB_STRIDE);
  private readonly keepsRuns: boolean;
  private readonly distanceFactor: number;
  private readonly memo: ColourMemo | DirectColourMemo;
  private lastKey = -1;
  private lastIndex = 0;
  private lastNearest = 0;
  private previousIndex = -1;

  /** `memoPixels` is the number of pixels the mapper will see, which picks the kind of memo. */
  constructor(
    private readonly pixels: ArrayLike<number>,
    private readonly model: PaletteModel,
    private readonly transparentIndex: number,
    runTolerance: number,
    memoPixels: number
  ) {
    this.keepsRuns = runTolerance > 0;
    this.distanceFactor = (1 + runTolerance) ** 2;
    this.memo = memoPixels >= DIRECT_MEMO_MIN_PIXELS ? new DirectColourMemo(this.keepsRuns) : new ColourMemo(this.keepsRuns, memoPixels);
  }

  private isTransparent(p: number): boolean {
    return this.transparentIndex >= 0 && this.pixels[p * RGBA_STRIDE + 3] < QUANT_ALPHA_THRESHOLD;
  }

  private keyAt(p: number): number {
    const i = p * RGBA_STRIDE;
    return (this.pixels[i] << 16) | (this.pixels[i + 1] << 8) | this.pixels[i + 2];
  }

  /** Sets the state of a mapper that has mapped the pixels before `at`, whose indices are in `out`. */
  resumeAt(out: Uint8Array, at: number): void {
    this.lastKey = -1;
    this.lastIndex = 0;
    this.previousIndex = -1;
    if (at === 0) return;
    this.previousIndex = this.isTransparent(at - 1) ? -1 : out[at - 1];
    let last = at - 1;
    while (last >= 0 && this.isTransparent(last)) last -= 1;
    if (last < 0) return;
    this.lastKey = this.keyAt(last);
    this.lastIndex = out[last];
    this.lastNearest = this.lastIndex;
  }

  /**
   * Maps the pixels from `from` up to `to` into `out`. With `untilSame`, stops after the first opaque pixel whose index is the one
   * `out` already holds: the three values of the state are then the same as they were when `out` was written, so the pixels after
   * it hold what this mapper would give them. Returns the pixel after the last one it mapped.
   */
  run(out: Uint8Array, from: number, to: number, untilSame: boolean): number {
    const { pixels, model, memo, lab, keepsRuns, distanceFactor, transparentIndex } = this;
    let { lastKey, lastIndex, lastNearest, previousIndex } = this;
    for (let p = from; p < to; p += 1) {
      const i = p * RGBA_STRIDE;
      if (transparentIndex >= 0 && pixels[i + 3] < QUANT_ALPHA_THRESHOLD) {
        out[p] = transparentIndex;
        previousIndex = -1;
        continue;
      }
      const key = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
      if (key !== lastKey) {
        let entry = memo.find(key);
        if (entry < 0) {
          linearToOklab(SRGB_TO_LINEAR_TABLE[pixels[i]], SRGB_TO_LINEAR_TABLE[pixels[i + 1]], SRGB_TO_LINEAR_TABLE[pixels[i + 2]], lab, 0);
          const nearest = model.tree.nearestIndex(lab[0], lab[1], lab[2], lastNearest);
          entry = memo.add(key, nearest, model.tree.lastDistance2, lab[0], lab[1], lab[2]);
        }
        lastNearest = memo.index[entry];
        lastIndex = lastNearest;
        if (keepsRuns && previousIndex >= 0 && previousIndex !== lastIndex && withinRunTolerance(memo, entry, model, previousIndex, distanceFactor)) {
          lastIndex = previousIndex;
        }
        lastKey = key;
      }
      const same = untilSame && out[p] === lastIndex;
      out[p] = lastIndex;
      previousIndex = lastIndex;
      if (same) return p + 1;
    }
    return to;
  }
}

function mapNearest(pixels: ArrayLike<number>, pixelCount: number, model: PaletteModel, transparentIndex: number, runTolerance = 0): Uint8Array {
  const out = new Uint8Array(pixelCount);
  new NearestMapper(pixels, model, transparentIndex, runTolerance, pixelCount).run(out, 0, pixelCount, false);
  return out;
}

function clampUnit(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * A palette that does not surround the picture's colours (four greys for a colour picture) leaves residuals
 * that diffusion would grow without bound; a residual beyond this share of full scale is cut to it.
 */
const MAX_DIFFUSED_ERROR = 1;
/**
 * Share of each residual that is passed on. Full diffusion (1.0) conserves light exactly but adds noise that
 * lowers PSNR; 0.9 sits where the result is both closer than ImageMagick's Floyd-Steinberg on PSNR (+0.1 to
 * +4.5 dB on five test pictures, against -1.1 to +1.4 dB at 1.0) and on mean Delta E_OK (0.69 to 0.84 times
 * its). The area average of a flat region still lands within 0.03 of the source light.
 */
const FS_ERROR_DAMPING = 0.9;
function diffusedError(error: number): number {
  if (error > MAX_DIFFUSED_ERROR) return MAX_DIFFUSED_ERROR * FS_ERROR_DAMPING;
  if (error < -MAX_DIFFUSED_ERROR) return -MAX_DIFFUSED_ERROR * FS_ERROR_DAMPING;
  return error * FS_ERROR_DAMPING;
}

/** Reused Floyd-Steinberg error-diffusion state (allocated once per image, mutated per pixel/row). */
interface DiffusionRows {
  current: Float32Array;
  following: Float32Array;
  forwardNeighbour: number;
  backwardNeighbour: number;
  here: number;
}

/** Floyd-Steinberg weights (7, 3, 5, 1) / 16 of one channel's error: ahead on this row, behind/below/ahead on the next. */
function diffuse(rows: DiffusionRows, channel: number, error: number): void {
  const { current, following, forwardNeighbour, backwardNeighbour, here } = rows;
  current[forwardNeighbour + channel] += (error * 7) / 16;
  following[backwardNeighbour + channel] += (error * 3) / 16;
  following[here + channel] += (error * 5) / 16;
  following[forwardNeighbour + channel] += error / 16;
}

/** Serpentine Floyd-Steinberg error diffusion in linear light. */
function mapFloydSteinberg(pixels: ArrayLike<number>, width: number, height: number, model: PaletteModel, transparentIndex: number): Uint8Array {
  const out = new Uint8Array(width * height);
  if (width * height >= GRID_MIN_PIXELS) model.tree.enableGrid();
  // Error rows carry a one-pixel margin on each side so the kernel needs no bounds checks.
  const rows: DiffusionRows = {
    current: new Float32Array((width + 2) * RGB_STRIDE),
    following: new Float32Array((width + 2) * RGB_STRIDE),
    forwardNeighbour: 0,
    backwardNeighbour: 0,
    here: 0,
  };
  const lab = new Float64Array(RGB_STRIDE);
  let hint = 0;
  for (let y = 0; y < height; y += 1) {
    const forward = (y & 1) === 0;
    const direction = forward ? 1 : -1;
    const current = rows.current;
    rows.following.fill(0);
    for (let step = 0; step < width; step += 1) {
      const x = forward ? step : width - 1 - step;
      const p = y * width + x;
      const i = p * RGBA_STRIDE;
      if (transparentIndex >= 0 && pixels[i + 3] < QUANT_ALPHA_THRESHOLD) {
        out[p] = transparentIndex;
        continue;
      }
      const e = (x + 1) * RGB_STRIDE;
      // The error is measured from the unclamped value, so none of it is lost where the diffusion pushes a
      // colour out of gamut; the palette search sees the colour clipped to the gamut.
      const r = SRGB_TO_LINEAR_TABLE[pixels[i]] + current[e];
      const g = SRGB_TO_LINEAR_TABLE[pixels[i + 1]] + current[e + 1];
      const b = SRGB_TO_LINEAR_TABLE[pixels[i + 2]] + current[e + 2];
      linearToOklab(clampUnit(r), clampUnit(g), clampUnit(b), lab, 0);
      hint = model.tree.nearestIndex(lab[0], lab[1], lab[2], hint, y > 0 ? out[p - width] : -1);
      out[p] = hint;
      const q = hint * RGB_STRIDE;
      rows.here = e;
      rows.forwardNeighbour = (x + 1 + direction) * RGB_STRIDE;
      rows.backwardNeighbour = (x + 1 - direction) * RGB_STRIDE;
      diffuse(rows, 0, diffusedError(r - model.linear[q]));
      diffuse(rows, 1, diffusedError(g - model.linear[q + 1]));
      diffuse(rows, 2, diffusedError(b - model.linear[q + 2]));
    }
    rows.current = rows.following;
    rows.following = current;
  }
  return out;
}

/** The four unit steps of the grid (right, down, left, up) by direction code; `opposite` turns one around. */
const UNIT_X = [1, 0, -1, 0];
const UNIT_Y = [0, 1, 0, -1];
const opposite = (direction: number): number => (direction + 2) % 4;

/**
 * Calls `visit(x, y)` for every cell of a width x height picture, in the order of the Hilbert curve of the power-of-two
 * square that holds it with the cells outside the picture left out. The walk goes down the quadrants of the square and
 * skips every quadrant that lies wholly outside the picture, so its work is in proportion to the cells of the picture
 * (and the sides' bit length), not to the square: a 65,535 x 1 picture is 65,535 steps, not the 4.3 billion of its square.
 * A square of side s is placed by its origin (ox, oy) and the two directions a and b that its columns and rows go along.
 */
export function walkHilbertCurve(width: number, height: number, visit: (x: number, y: number) => void): void {
  if (!(width > 0 && height > 0)) return;
  let side = 1;
  const maxDim = Math.max(width, height);
  while (side < maxDim) side *= 2;
  // Iterative flat Int32Array stack (5 ints per frame: s, ox, oy, a, b) avoids recursive closure allocation.
  const stack = new Int32Array(256 * 5);
  let top = 0;
  stack[top++] = side;
  stack[top++] = 0;
  stack[top++] = 0;
  stack[top++] = 0;
  stack[top++] = 1;
  while (top > 0) {
    const b = stack[--top];
    const a = stack[--top];
    const oy = stack[--top];
    const ox = stack[--top];
    const s = stack[--top];
    const far = s - 1;
    const endX = ox + far * (UNIT_X[a] + UNIT_X[b]);
    const endY = oy + far * (UNIT_Y[a] + UNIT_Y[b]);
    if ((ox < endX ? ox : endX) >= width || (oy < endY ? oy : endY) >= height) continue;
    if (s === 1) {
      visit(ox, oy);
      continue;
    }
    const h = s >>> 1;
    // Push in reverse order so quadrant 1 is visited first (LIFO).
    const ob = opposite(b);
    const oa = opposite(a);
    stack[top++] = h;
    stack[top++] = ox + far * UNIT_X[a] + (h - 1) * UNIT_X[b];
    stack[top++] = oy + far * UNIT_Y[a] + (h - 1) * UNIT_Y[b];
    stack[top++] = ob;
    stack[top++] = oa;

    stack[top++] = h;
    stack[top++] = ox + h * (UNIT_X[a] + UNIT_X[b]);
    stack[top++] = oy + h * (UNIT_Y[a] + UNIT_Y[b]);
    stack[top++] = a;
    stack[top++] = b;

    stack[top++] = h;
    stack[top++] = ox + h * UNIT_X[b];
    stack[top++] = oy + h * UNIT_Y[b];
    stack[top++] = a;
    stack[top++] = b;

    stack[top++] = h;
    stack[top++] = ox;
    stack[top++] = oy;
    stack[top++] = b;
    stack[top++] = a;
  }
}

/** Hilbert-curve Riemersma error diffusion in Oklab, with a 16-entry exponentially decaying error queue. */
function mapRiemersma(pixels: ArrayLike<number>, width: number, height: number, model: PaletteModel, transparentIndex: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const ratio = Math.pow(16, -1 / (RIEMERSMA_QUEUE_SIZE - 1));
  const weights = new Float64Array(RIEMERSMA_QUEUE_SIZE);
  let weightSum = 0;
  for (let i = 0; i < RIEMERSMA_QUEUE_SIZE; i += 1) {
    weights[i] = Math.pow(ratio, i);
    weightSum += weights[i];
  }
  for (let i = 0; i < RIEMERSMA_QUEUE_SIZE; i += 1) weights[i] /= weightSum;
  const queue = new Float64Array(RIEMERSMA_QUEUE_SIZE * RGB_STRIDE);
  let head = 0;
  const lab = new Float64Array(RGB_STRIDE);
  let hint = 0;
  walkHilbertCurve(width, height, (x, y) => {
    const p = y * width + x;
    const i = p * RGBA_STRIDE;
    if (transparentIndex >= 0 && pixels[i + 3] < QUANT_ALPHA_THRESHOLD) {
      out[p] = transparentIndex;
      return;
    }
    linearToOklab(SRGB_TO_LINEAR_TABLE[pixels[i]], SRGB_TO_LINEAR_TABLE[pixels[i + 1]], SRGB_TO_LINEAR_TABLE[pixels[i + 2]], lab, 0);
    let eL = 0;
    let eA = 0;
    let eB = 0;
    for (let k = 0; k < RIEMERSMA_QUEUE_SIZE; k += 1) {
      const slot = ((head + k) & (RIEMERSMA_QUEUE_SIZE - 1)) * RGB_STRIDE;
      eL += weights[k] * queue[slot];
      eA += weights[k] * queue[slot + 1];
      eB += weights[k] * queue[slot + 2];
    }
    const L = Math.max(0, Math.min(1, lab[0] + eL));
    const a = lab[1] + eA;
    const b = lab[2] + eB;
    hint = model.tree.nearestIndex(L, a, b, hint);
    const q = hint * RGB_STRIDE;
    out[p] = hint;
    head = (head + RIEMERSMA_QUEUE_SIZE - 1) & (RIEMERSMA_QUEUE_SIZE - 1);
    const slot = head * RGB_STRIDE;
    queue[slot] = L - model.oklab[q];
    queue[slot + 1] = a - model.oklab[q + 1];
    queue[slot + 2] = b - model.oklab[q + 2];
  });
  return out;
}

/** Ordered dithering with the void-and-cluster mask, the threshold applied in linear light. */
function mapBlueNoise(pixels: ArrayLike<number>, width: number, height: number, model: PaletteModel, transparentIndex: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const mask = blueNoiseCentred();
  const amplitude = BLUE_NOISE_STRENGTH * paletteSpacing(model).linear;
  const lab = new Float64Array(RGB_STRIDE);
  const channel = new Float64Array(RGB_STRIDE);
  let hint = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      const i = p * RGBA_STRIDE;
      if (transparentIndex >= 0 && pixels[i + 3] < QUANT_ALPHA_THRESHOLD) {
        out[p] = transparentIndex;
        continue;
      }
      const maskMask = BLUE_NOISE_SIDE - 1;
      for (let d = 0; d < RGB_STRIDE; d += 1) {
        const mx = (x + BLUE_NOISE_OFFSETS[d][0]) & maskMask;
        const my = (y + BLUE_NOISE_OFFSETS[d][1]) & maskMask;
        const noise = mask[my * BLUE_NOISE_SIDE + mx] * amplitude;
        channel[d] = Math.min(1, Math.max(0, SRGB_TO_LINEAR_TABLE[pixels[i + d]] + noise));
      }
      linearToOklab(channel[0], channel[1], channel[2], lab, 0);
      hint = model.tree.nearestIndex(lab[0], lab[1], lab[2], hint);
      out[p] = hint;
    }
  }
  return out;
}

/**
 * Quantizes RGBA pixels to a palette of at most `maxColors` colours and maps every pixel to it. Throws
 * ConversionFailedError for a raster that is not `width` x `height` RGBA bytes.
 */
export function quantizeImage(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  maxColors: number = QUANT_MAX_COLORS,
  options: QuantizeOptions = {}
): IndexedImage {
  assertRaster(pixels, width, height);
  // Whoever calls: the dithering paths hold far more per pixel than the plain mapping, so each has its own line.
  assertPixelBudget(width, height, (options.dither ?? 'none') === 'none' ? GIF_PHOTO_PIXEL_BUDGET : QUANTIZER_PIXEL_BUDGET);
  const { palette, opaqueSize, transparentIndex } = paletteOfImage(pixels, width * height, maxColors, options.transparency === 'threshold');
  const indices = mapToPalette(pixels, width, height, palette, opaqueSize, {
    dither: options.dither ?? 'none',
    transparentIndex,
    runTolerance: options.runTolerance,
  });
  return { palette, paletteSize: palette.length / RGB_STRIDE, indices, transparentIndex };
}

/** The palette of a raster: the opaque colours, then the transparent entry (0, 0, 0) when transparency is kept and a pixel is transparent. */
function paletteOfImage(pixels: ArrayLike<number>, pixelCount: number, maxColors: number, keepsTransparency: boolean): { palette: Uint8Array; opaqueSize: number; transparentIndex: number } {
  let hasTransparent = false;
  if (keepsTransparency) {
    for (let p = 0; p < pixelCount; p += 1) {
      if (pixels[p * RGBA_STRIDE + 3] < QUANT_ALPHA_THRESHOLD) {
        hasTransparent = true;
        break;
      }
    }
  }
  // A transparent index takes one of the slots, so the opaque palette is one colour smaller.
  const opaqueColours = Math.max(1, clampColourCount(maxColors) - (hasTransparent ? 1 : 0));
  const opaque = buildPalette(pixels, pixelCount, opaqueColours, hasTransparent);
  const opaqueSize = opaque.length / RGB_STRIDE;
  const palette = new Uint8Array((opaqueSize + (hasTransparent ? 1 : 0)) * RGB_STRIDE);
  palette.set(opaque);
  return { palette, opaqueSize, transparentIndex: hasTransparent ? opaqueSize : -1 };
}

/**
 * Pixels from which the quantizers leave the calling thread: a 16 MP Riemersma run holds the event loop for seconds, and a
 * pool task (the raster is handed over, not copied) costs a few milliseconds.
 */
export const QUANTIZER_POOL_MIN_PIXELS = 500_000;

/** What the `quantize` pool task is asked to do; `pixels` is the RGBA raster handed over with the task. */
export interface QuantizeTaskPayload {
  pixels: Uint8Array;
  width: number;
  height: number;
  maxColors: number;
  options: QuantizeOptions;
  /** Also rebuild the raster from the palette and indices (each pixel keeps its own alpha). */
  withRaster: boolean;
}

export interface QuantizeTaskResult {
  image: IndexedImage;
  rgba?: Uint8ClampedArray;
}

/** The work of the `quantize` pool task, run on the pool thread (or in-line by the tests that compare both). */
export function runQuantizeTask(payload: QuantizeTaskPayload): QuantizeTaskResult {
  const image = quantizeImage(payload.pixels, payload.width, payload.height, payload.maxColors, payload.options);
  return { image, rgba: payload.withRaster ? rgbaOf(payload.pixels, image.indices, image.palette, payload.width * payload.height) : undefined };
}

/** The buffers of a task result, each exclusively owned by its array, to hand back without a copy. */
export function quantizeTaskTransfer(result: QuantizeTaskResult): ArrayBuffer[] {
  return [result.image.palette.buffer, result.image.indices.buffer, ...(result.rgba ? [result.rgba.buffer] : [])] as ArrayBuffer[];
}

/**
 * The pixels as a buffer the task can take over. A buffer that owns its whole ArrayBuffer moves without a copy; the buffers of the
 * image library live in memory it owns and cannot be transferred, and a view onto part of a buffer would take its neighbours along:
 * both are copied once.
 */
function handedOverPixels(pixels: Uint8Array): Uint8Array {
  const exclusive = pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength && pixels.buffer instanceof ArrayBuffer;
  if (!exclusive) return Uint8Array.prototype.slice.call(pixels);
  try {
    return new Uint8Array(structuredClone(pixels.buffer, { transfer: [pixels.buffer] }));
  } catch (error) {
    if ((error as { name?: string }).name !== 'DataCloneError') throw error;
    return Uint8Array.prototype.slice.call(pixels);
  }
}

function quantizeOnPool(payload: QuantizeTaskPayload, signal?: AbortSignal): Promise<QuantizeTaskResult> {
  const pixels = handedOverPixels(payload.pixels);
  return runCpuTask<QuantizeTaskResult>('quantize', { ...payload, pixels }, { signal, transfer: [pixels.buffer as ArrayBuffer] });
}

/**
 * `quantizeImage` that leaves the calling thread for a raster of `QUANTIZER_POOL_MIN_PIXELS` or more: the pixels' ArrayBuffer is
 * transferred to the pool thread (the caller must not read `pixels` afterwards) and the result's buffers are transferred back.
 * The result is byte-identical to `quantizeImage`.
 */
export async function quantizeImageAsync(
  pixels: Uint8Array,
  width: number,
  height: number,
  maxColors: number = QUANT_MAX_COLORS,
  options: QuantizeOptions & { signal?: AbortSignal } = {}
): Promise<IndexedImage> {
  const { signal, ...quantizeOptions } = options;
  if (width * height < QUANTIZER_POOL_MIN_PIXELS) return quantizeImage(pixels, width, height, maxColors, quantizeOptions);
  assertRaster(pixels, width, height);
  assertPixelBudget(width, height, (quantizeOptions.dither ?? 'none') === 'none' ? GIF_PHOTO_PIXEL_BUDGET : QUANTIZER_PIXEL_BUDGET);
  const stripes = (quantizeOptions.dither ?? 'none') === 'none' ? stripeCountFor(width * height, getCpuPool().threadLimit) : 1;
  if (stripes > 1) return quantizeInStripes(pixels, width, height, maxColors, { ...quantizeOptions, stripes, signal });
  return (await quantizeOnPool({ pixels, width, height, maxColors, options: quantizeOptions, withRaster: false }, signal)).image;
}

// ---------------------------------------------------------------------------------------------------------------
// The plain mapper in stripes
// ---------------------------------------------------------------------------------------------------------------

/** Pixels from which the plain mapper (no dithering) runs in stripes on the pool threads. */
export const STRIPED_MIN_PIXELS = 2_000_000;
/** Pixels a stripe holds at least: a stripe starts a colour memo of its own, and the colours it shares with its neighbours are searched again. */
const STRIPE_MIN_PIXELS = 1_000_000;
/** Pixels the memo of the repair is sized for; it grows when the repair of a stripe runs longer. */
const REPAIR_MEMO_PIXELS = 1 << 16;

/** How many stripes a raster is cut into on a pool of `threads` threads: one for a raster that is mapped on one thread. */
function stripeCountFor(pixelCount: number, threads: number): number {
  if (pixelCount < STRIPED_MIN_PIXELS) return 1;
  return Math.max(1, Math.min(threads, Math.floor(pixelCount / STRIPE_MIN_PIXELS)));
}

/** The first pixel of each of `stripes` stripes of whole rows, about as tall as each other (fewer stripes than asked for when there are fewer rows). */
export function stripeStarts(width: number, height: number, stripes: number): number[] {
  const count = Math.min(stripes, height);
  return Array.from({ length: count }, (_, k) => Math.floor((k * height) / count) * width);
}

/** What the stripes of one picture share: the raster, the indices they fill in, and the palette they map to. */
export interface PaletteMapTask {
  pixels: Uint8Array;
  indices: Uint8Array;
  palette: Uint8Array;
  /** Opaque colours of `palette` (a transparent entry after them takes no part in the search). */
  paletteSize: number;
  transparentIndex: number;
  runTolerance: number;
}

/**
 * Maps the pixels of one stripe, from a guess of what the mapper would carry into it: no colour before it. A stripe whose first
 * pixels keep the colour of the pixel before them in the one-pass mapper holds other indices there until `runRepairStripes`.
 */
export function runMapStripe(task: PaletteMapTask, range: { from: number; to: number }): void {
  const model = modelOf(task.palette, task.paletteSize);
  new NearestMapper(task.pixels, model, task.transparentIndex, task.runTolerance, range.to - range.from).run(task.indices, range.from, range.to, false);
}

/**
 * Puts right the first pixels of the stripes that start at `starts`, which follow one another and end at the next start (the last at
 * the end of the raster): each is mapped again from what the stripe before it ended on, until a pixel takes the index it already
 * holds, which is where the guess of its mapper and the true state have met. Run after every stripe is mapped, the indices are
 * those of the one-pass mapper.
 */
export function runRepairStripes(task: PaletteMapTask, starts: readonly number[]): void {
  if (starts.length === 0) return;
  const mapper = new NearestMapper(task.pixels, modelOf(task.palette, task.paletteSize), task.transparentIndex, task.runTolerance, REPAIR_MEMO_PIXELS);
  starts.forEach((from, k) => {
    mapper.resumeAt(task.indices, from);
    mapper.run(task.indices, from, k + 1 < starts.length ? starts[k + 1] : task.indices.length, true);
  });
}

/** What the `quantizePalette` pool task is asked to do. */
export interface PaletteTaskPayload {
  pixels: Uint8Array;
  pixelCount: number;
  maxColors: number;
  keepsTransparency: boolean;
}

export interface PaletteTaskResult {
  palette: Uint8Array;
  opaqueSize: number;
  transparentIndex: number;
}

/** The work of the `quantizePalette` pool task. */
export function runPaletteTask(payload: PaletteTaskPayload): PaletteTaskResult {
  return paletteOfImage(payload.pixels, payload.pixelCount, payload.maxColors, payload.keepsTransparency);
}

/** What the `quantizePaletteFromStripes` pool task is asked to merge and quantize. */
export interface PaletteFromStripesPayload {
  stripes: HistogramStripeResult[];
  maxColors: number;
  keepsTransparency: boolean;
}

function finalizeMergedPalette(merged: MergedStripeHistogram): PaletteTaskResult {
  const opaque =
    merged.exact !== null
      ? exactRgbPalette(merged.exact)
      : paletteFromHistogram(
          histogramFromRawTotals(merged.counts!, merged.sumsR!, merged.sumsG!, merged.sumsB!),
          merged.opaqueColours
        );
  const opaqueSize = opaque.length / RGB_STRIDE;
  const palette = new Uint8Array((opaqueSize + (merged.hasTransparent ? 1 : 0)) * RGB_STRIDE);
  palette.set(opaque);
  return { palette, opaqueSize, transparentIndex: merged.hasTransparent ? opaqueSize : -1 };
}

/** Merges stripe histograms and builds the exact or Oklab median-cut + k-means palette on a pool thread. */
export function runPaletteFromStripesTask(payload: PaletteFromStripesPayload): PaletteTaskResult {
  return finalizeMergedPalette(mergeHistogramStripes(payload.stripes, payload.maxColors, payload.keepsTransparency));
}

export function paletteTaskTransfer(result: PaletteTaskResult): ArrayBuffer[] {
  return [result.palette.buffer as ArrayBuffer];
}

/** `quantizeImageAsync` of a raster whose plain mapping and histogram counting run in stripes side by side on the pool. */
async function quantizeInStripes(
  pixels: Uint8Array,
  width: number,
  height: number,
  maxColors: number,
  options: QuantizeOptions & { stripes: number; signal?: AbortSignal }
): Promise<IndexedImage> {
  const { stripes, signal } = options;
  const pixelCount = width * height;
  const keepsTransparency = options.transparency === 'threshold';
  const shared = await shareBytes(pixels);
  const starts = stripeStarts(width, height, stripes);
  const stripeHistograms = await Promise.all(
    starts.map((from, k) =>
      runCpuTask<HistogramStripeResult>(
        'histogramStripe',
        {
          pixels: shared,
          from,
          to: k + 1 < starts.length ? starts[k + 1] : pixelCount,
          maxColors,
          keepsTransparency,
        } satisfies HistogramStripePayload,
        { signal }
      )
    )
  );
  const { palette, opaqueSize, transparentIndex } = await runCpuTask<PaletteTaskResult>(
    'quantizePaletteFromStripes',
    { stripes: stripeHistograms, maxColors, keepsTransparency } satisfies PaletteFromStripesPayload,
    { signal, transfer: histogramStripesTransfer(stripeHistograms) }
  );
  const indices = new Uint8Array(new SharedArrayBuffer(pixelCount));
  const task: PaletteMapTask = { pixels: shared, indices, palette, paletteSize: opaqueSize, transparentIndex, runTolerance: options.runTolerance ?? 0 };
  await Promise.all(starts.map((from, k) => runCpuTask<null>('mapStripe', { task, from, to: k + 1 < starts.length ? starts[k + 1] : pixelCount }, { signal })));
  await runCpuTask<null>('mapRepair', { task, starts: starts.slice(1) }, { signal });
  return { palette, paletteSize: palette.length / RGB_STRIDE, indices, transparentIndex };
}

export interface MapToPaletteOptions {
  dither?: DitherKind;
  transparentIndex?: number;
  runTolerance?: number;
}

/**
 * Maps every pixel of an RGBA raster to the nearest colour of a given palette (r, g, b triples, `paletteSize`
 * of them) in Oklab, dithered as asked. With `transparentIndex` set, pixels below `QUANT_ALPHA_THRESHOLD` alpha
 * take that index and take no part in the dither.
 */
export function mapToPalette(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  palette: Uint8Array,
  paletteSize: number,
  options: DitherKind | MapToPaletteOptions = 'none'
): Uint8Array {
  const dither: DitherKind = typeof options === 'string' ? options : (options.dither ?? 'none');
  const transparentIndex = typeof options === 'string' ? -1 : (options.transparentIndex ?? -1);
  const runTolerance = typeof options === 'string' ? 0 : (options.runTolerance ?? 0);
  assertRaster(pixels, width, height);
  if (!Number.isInteger(paletteSize) || paletteSize < 1 || paletteSize > QUANT_MAX_COLORS || palette.length < paletteSize * RGB_STRIDE) {
    throw new ConversionFailedError(`A palette holds 1 to ${QUANT_MAX_COLORS} colours; got ${paletteSize}.`);
  }
  const model = modelOf(palette, paletteSize);
  if (dither === 'floyd-steinberg') return mapFloydSteinberg(pixels, width, height, model, transparentIndex);
  if (dither === 'riemersma') return mapRiemersma(pixels, width, height, model, transparentIndex);
  if (dither === 'blue-noise') return mapBlueNoise(pixels, width, height, model, transparentIndex);
  return mapNearest(pixels, width * height, model, transparentIndex, runTolerance);
}

function paletteColours(image: IndexedImage): RgbColor[] {
  const colours: RgbColor[] = [];
  for (let i = 0; i < image.paletteSize; i += 1) {
    colours.push({ r: image.palette[i * RGB_STRIDE], g: image.palette[i * RGB_STRIDE + 1], b: image.palette[i * RGB_STRIDE + 2] });
  }
  return colours;
}

/** Oklab palette of at most `maxColors` colours for the RGBA pixels. */
export function quantizePaletteOklab(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  maxColors: number = QUANT_MAX_COLORS
): RgbColor[] {
  if (width * height === 0) return [{ r: 0, g: 0, b: 0, a: BYTE_MAX }];
  return paletteColours(quantizeImage(pixels, width, height, maxColors, { dither: 'none' })).map((c) => ({ ...c, a: BYTE_MAX }));
}

/** Hilbert space-filling curve coordinates for an arbitrary width x height image. */
export function generateHilbertCurveOrder(width: number, height: number): { x: number; y: number }[] {
  const result: { x: number; y: number }[] = [];
  walkHilbertCurve(width, height, (x, y) => result.push({ x, y }));
  return result;
}

/** Riemersma error-diffusion dithering of RGBA pixels to a given palette. */
export function riemersmaDither(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  palette: RgbColor[]
): { indexed: Uint8Array; rgba: Uint8ClampedArray } {
  assertPixelBudget(width, height, QUANTIZER_PIXEL_BUDGET);
  const pixelCount = width * height;
  if (palette.length === 0 || pixelCount === 0) {
    return { indexed: new Uint8Array(pixelCount), rgba: new Uint8ClampedArray(pixelCount * RGBA_STRIDE) };
  }
  const packed = new Uint8Array(palette.length * RGB_STRIDE);
  palette.forEach((c, i) => packed.set([c.r, c.g, c.b], i * RGB_STRIDE));
  const indexed = mapRiemersma(pixels, width, height, modelOf(packed, palette.length), -1);
  return { indexed, rgba: rgbaOf(pixels, indexed, packed, pixelCount) };
}

function rgbaOf(source: ArrayLike<number>, indexed: Uint8Array, palette: Uint8Array, pixelCount: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(pixelCount * RGBA_STRIDE);
  for (let p = 0; p < pixelCount; p += 1) {
    const q = indexed[p] * RGB_STRIDE;
    rgba[p * RGBA_STRIDE] = palette[q];
    rgba[p * RGBA_STRIDE + 1] = palette[q + 1];
    rgba[p * RGBA_STRIDE + 2] = palette[q + 2];
    rgba[p * RGBA_STRIDE + 3] = source[p * RGBA_STRIDE + 3] !== undefined ? source[p * RGBA_STRIDE + 3] : BYTE_MAX;
  }
  return rgba;
}

/**
 * Quantizes RGBA image data and maps it to the palette. `dither` true uses serpentine Floyd-Steinberg in linear
 * light unless `method` names another; the returned `rgba` keeps each pixel's own alpha.
 */
export function applyOklabQuantizationAndDither(
  imageData: { data: Uint8ClampedArray | Uint8Array; width: number; height: number },
  maxColors: number = QUANT_MAX_COLORS,
  dither: boolean = true,
  method: Exclude<DitherKind, 'none'> = 'floyd-steinberg'
): {
  palette: RgbColor[];
  indexed: Uint8Array;
  rgba: Uint8ClampedArray;
} {
  const { data, width, height } = imageData;
  const image = quantizeImage(data, width, height, maxColors, { dither: dither ? method : 'none' });
  return {
    palette: paletteColours(image),
    indexed: image.indices,
    rgba: rgbaOf(data, image.indices, image.palette, width * height),
  };
}

/** `applyOklabQuantizationAndDither` on the pool for a large raster; `imageData.data` is handed over like the pixels of `quantizeImageAsync`. */
export async function applyOklabQuantizationAndDitherAsync(
  imageData: { data: Uint8Array; width: number; height: number },
  maxColors: number = QUANT_MAX_COLORS,
  dither: boolean = true,
  method: Exclude<DitherKind, 'none'> = 'floyd-steinberg',
  signal?: AbortSignal
): Promise<{ palette: RgbColor[]; indexed: Uint8Array; rgba: Uint8ClampedArray }> {
  const { data, width, height } = imageData;
  if (width * height < QUANTIZER_POOL_MIN_PIXELS) return applyOklabQuantizationAndDither(imageData, maxColors, dither, method);
  assertRaster(data, width, height);
  assertPixelBudget(width, height, dither ? QUANTIZER_PIXEL_BUDGET : GIF_PHOTO_PIXEL_BUDGET);
  const { image, rgba } = await quantizeOnPool({ pixels: data, width, height, maxColors, options: { dither: dither ? method : 'none' }, withRaster: true }, signal);
  return { palette: paletteColours(image), indexed: image.indices, rgba: rgba! };
}
