import sharp, { type Metadata, type Sharp } from 'sharp';
import { OcrPreprocessFaultError } from '../types';
import { oddWindow, SAUVOLA_INK, SAUVOLA_PAPER, sauvolaBinarize } from './ocr-sauvola';
import { estimateSkew, horizontalProjection, lineHeightFromProfile } from './ocr-text-metrics';
import { identityGeometry, type OcrGeometry, type OcrQuarterTurn } from './ocr-geometry';
import { ocrQueue } from './ocr-cli';
import { Semaphore } from '../workers/semaphore';
import { countTextRows, isDarkBackgroundGray, OCR_SMALL_CROP_MAX_HEIGHT_PX } from './ocr-config';
import { encodePbm, encodePgm, encodePpm, isBitonal } from './pnm';
import { measureInk, OCR_BAND_MIN_LINES, type OcrInkProfile } from './ocr-bands';
import { withImageThreads } from './image-threads';

/**
 * Prepares a page image for recognition: lines of text are levelled (deskew), scaled up to a size
 * the recognizer reads well (rescale), then binarized with Sauvola's adaptive threshold
 * (binarize). Each step can be switched off through OCR_PREPROCESS_STEPS; a step stays on only
 * where it lowers the mean character error rate on the golden pages (tests/fixtures/ocr).
 *
 * Binarization is the one step that can destroy a page: a hard threshold removes the grey levels that
 * carry the shapes of small or blurred strokes and turns speckle into marks. The recognizer
 * thresholds a page itself, so the step only pays where one global threshold cannot work, namely a
 * page whose background is uneven or one the recognizer reads badly. `unevenBackground` measures the
 * first; the caller reads the page unbinarized first and binarizes only when that signal or the
 * reading calls for it, and keeps the binarized reading only if it is the better one (ocr.ts).
 */

export interface OcrPreprocessSteps {
  readonly rescale: boolean;
  readonly deskew: boolean;
  readonly binarize: boolean;
  /**
   * When true and all geometric/binarization steps are disabled, decodes directly to 1-channel grayscale PGM
   * (skipping skew/Sauvola analysis and avoiding 3x RGB PPM IPC overhead on illustrated comic pages; policy decision 650).
   */
  readonly grayscaleOnly?: boolean;
}

/**
 * Already-decoded 8-bit grayscale page (for example P5 PGM pixels directly from Poppler `pdftoppm -gray`),
 * bypassing an intermediate PNG encode and decode round-trip (policy decision 654).
 */
export interface RawGrayPage {
  readonly kind: 'raw-gray';
  readonly pixels: Buffer;
  readonly width: number;
  readonly height: number;
  /** Known render resolution in DPI, when provided by the rasterizer. */
  readonly dpi?: number;
}

/** Image accepted by the OCR preparation, OSD, and ONNX input pipelines. */
export type OcrImageInput = Buffer | RawGrayPage;

export function isRawGrayPage(input: OcrImageInput): input is RawGrayPage {
  return !Buffer.isBuffer(input) && input.kind === 'raw-gray';
}

export const OCR_PREPROCESS_STEPS: OcrPreprocessSteps = {
  rescale: true,
  deskew: true,
  binarize: true,
};

/** Pages prepared at once; each holds a few page-sized buffers (up to about 200 MB at the pixel limit). */
export const OCR_PREPROCESS_MAX_CONCURRENCY = 2;
/** Pages allowed to wait for a slot before further requests are rejected. */
export const OCR_PREPROCESS_MAX_QUEUED = 64;
/** Pages with more pixels than this are passed on unchanged: the steps hold several page-sized buffers. */
export const OCR_PREPROCESS_MAX_PIXELS = 50_000_000;
/** Text lines shorter than this are scaled up; the recognizer reads 30 to 40 px lines best. */
export const OCR_MIN_LINE_HEIGHT_PX = 30;
/** Lines are scaled to this height, the middle of the 30 to 40 px range. */
export const OCR_TARGET_LINE_HEIGHT_PX = 35;
/** A page is never enlarged by more than this factor, however small its text. */
export const OCR_MAX_UPSCALE = 4;
/** Skews below this many degrees are left alone; a turn would cost more in resampling than it gains. */
export const OCR_DESKEW_MIN_DEGREES = 0.1;
/** The sharpest row profile must beat the unturned page's by this factor, or the skew is not trusted. */
export const OCR_DESKEW_MIN_IMPROVEMENT = 1.05;
/** The page is measured on a copy whose longest side is at most this long. */
export const OCR_ANALYSIS_MAX_SIDE_PX = 1600;
/** Sauvola window used while measuring, where the line height is not known yet. */
export const OCR_ANALYSIS_WINDOW_PX = 31;
/** Final Sauvola window as a multiple of the measured line height. */
export const SAUVOLA_WINDOW_LINE_FACTOR = 1.5;
/**
 * Text lines shorter than this are not binarized: at that size a stroke is about a pixel wide and
 * the grey levels from anti-aliasing carry the glyph shapes that a hard threshold removes.
 */
export const OCR_BINARIZE_MIN_LINE_PX = 20;
/** Side in analysis pixels of the cells the page background is sampled in. */
export const OCR_BACKGROUND_CELL_PX = 64;
/** A cell's background is this percentile of its gray levels: ink covers well under a tenth of the cells' pixels at the top. */
export const OCR_BACKGROUND_PERCENTILE = 0.9;
/** The page's background level spread is measured between these percentiles of its cells. */
export const OCR_BACKGROUND_SPREAD_PERCENTILES = { low: 0.05, high: 0.95 } as const;
/** Fewer cells than this cannot show a gradient, however small the page. */
export const OCR_BACKGROUND_MIN_CELLS = 4;
/** The darkest ink is read at this percentile of the page's gray levels. */
export const OCR_INK_LEVEL_PERCENTILE = 0.01;
/**
 * A page whose background level varies by more than this share of the contrast between paper and ink
 * is unevenly lit: one global threshold would put paper on one side of it and ink on the other.
 */
export const OCR_UNEVEN_BACKGROUND_RATIO = 0.25;
/**
 * Maximum background unevenness under which skew and line-height analysis use a fast 256-bin global
 * Otsu mask instead of adaptive Sauvola thresholding (modeled on Leptonica `src/binarize.c`, BSD-2-Clause).
 */
export const OCR_UNIFORM_BACKGROUND_MAX_RATIO = 0.08;
/** Spread between the darkest and lightest channel sample under which an image is flat (no ink). */
export const OCR_BLANK_IMAGE_MAX_SPREAD = 24;
/** Clean-room Leptonica `pixBackgroundNorm` (`src/adaptmap.c`, BSD-2-Clause) light-paper illumination guards (policy decision 649). */
const ILLUMINATION_TARGET_PAPER = 240;
const ILLUMINATION_MIN_BG_DIVISOR = 32;
const ILLUMINATION_MIN_MEDIAN_TILE = 110;
/** Bright-sky/white-backdrop scenes (`medianTile > 230`) already have white paper; skip so dark signs are not washed out. */
const ILLUMINATION_MAX_MEDIAN_TILE = 230;
const ILLUMINATION_MIN_NEUTRAL_BRIGHT_SHARE = 0.6;
const ILLUMINATION_MAX_NEUTRAL_CHROMA = 45;
const GRAY_MID_LEVEL = 128;
const GRAY_CHANNELS = 1;
const RGB_CHANNELS = 3;
const RGBA_CHANNELS = 4;
const GRAY_LEVELS = 256;
const GRAY_MAX = 255;
/** Alpha value at or above which a pixel counts as opaque foreground when choosing a flatten matte. */
const ALPHA_OPAQUE_MIN = 128;
/** Mean opaque foreground luminance at or above which transparent images carry light ink and matte onto black. */
const LIGHT_INK_MIN_LUMA = 140;
/** BT.601 integer luma weights summing to 256 for fast single-pass RGBA-to-gray compositing. */
const LUMA_R = 77;
const LUMA_G = 150;
const LUMA_B = 29;
const DEGREES_TO_RADIANS = Math.PI / 180;

export interface OcrPreprocessResult {
  /**
   * The page as a Netpbm image, which the recognizers read without a codec: P4 for a bitonal page,
   * P5 for gray, P6 for colour. It holds the same pixels the steps produced, uncompressed.
   */
  image: Buffer;
  /** Text rows of a page whose source is short enough to be read as a label or line; undefined for taller pages. */
  textRows?: number;
  geometry: OcrGeometry;
  /** Median text line height of the source in pixels, measured along the text, or null when no line was found. */
  lineHeightPx: number | null;
  /** Skew measured on the page in degrees (see SkewEstimate), whether or not it was corrected; 0 when not measured. */
  skewDegrees: number;
  /**
   * How unevenly the page is lit, as the spread of its local background level over the contrast between paper and
   * ink (0 for a flat background); 0 when the page was not measured.
   */
  unevenBackground: number;
  /** Whether the page has text lines large enough for binarization to apply, whatever the steps asked for. */
  binarizable: boolean;
  /**
   * Where the ink of the page sits, as handed to the recognizer, and the height of its text lines in those pixels, for
   * cutting the page into bands (see ocr-bands.ts). Left out for a colour page, a page whose text line height is
   * unknown and a page too short to hold two bands.
   */
  ink?: { profile: OcrInkProfile; lineHeightPx: number };
  /** Whether the decoded page exceeds `OCR_BLANK_IMAGE_MAX_SPREAD`, or undefined when an RGB page needs per-channel checking. */
  hasInk?: boolean;
  /** Whether the decoded 8-bit grayscale source page was bitonal, when already inspected during preprocessing. */
  sourceBitonal?: boolean;
  applied: { rescale: boolean; deskew: boolean; binarize: boolean };
}

/** True when any pixel pair in an 8-bit grayscale buffer spans more than `threshold` levels; exits early on the first mark. */
export function grayExceedsSpread(data: Uint8Array, threshold: number): boolean {
  if (data.length === 0) return false;
  let min = data[0];
  let max = min;
  for (let i = 1; i < data.length; i++) {
    const v = data[i];
    if (v < min) {
      min = v;
      if (max - min > threshold) return true;
    } else if (v > max) {
      max = v;
      if (max - min > threshold) return true;
    }
  }
  return false;
}

/**
 * The ink of a gray page for cutting it into bands, or nothing when the page cannot be cut into two or its text lines
 * are below OCR_MIN_LINE_HEIGHT_PX. Such a page is one the recognizer reads poorly to begin with (the pipeline enlarges
 * it, or reads it as submitted because enlarging made it worse), and a band of a few small noisy lines reads worse than
 * the page does: measured, a cut page as submitted lost up to 2 points of character error to the whole page, while the
 * page is so small that reading it whole is cheap.
 */
function bandInk(
  gray: Uint8Array,
  width: number,
  height: number,
  lineHeightPx: number | null
): OcrPreprocessResult['ink'] {
  if (lineHeightPx === null || lineHeightPx < OCR_MIN_LINE_HEIGHT_PX || height < 2 * OCR_BAND_MIN_LINES * lineHeightPx) return undefined;
  return { profile: measureInk(gray, width, height), lineHeightPx };
}

/**
 * Factor (at least 1) that brings text lines of `lineHeightPx` into the recognizer's range. Only
 * enlarges, never beyond OCR_MAX_UPSCALE, and never past the pixel budget.
 */
export function planRescale(lineHeightPx: number | null, width: number, height: number): number {
  if (lineHeightPx === null || lineHeightPx <= 0 || lineHeightPx >= OCR_MIN_LINE_HEIGHT_PX) return 1;
  const budget = Math.sqrt(OCR_PREPROCESS_MAX_PIXELS / (width * height));
  return Math.max(1, Math.min(OCR_TARGET_LINE_HEIGHT_PX / lineHeightPx, OCR_MAX_UPSCALE, budget));
}

/** Pixels of the bounding box of a `width` x `height` image turned by `degrees`. */
export function turnedPixelCount(width: number, height: number, degrees: number): number {
  const sin = Math.abs(Math.sin(degrees * DEGREES_TO_RADIANS));
  const cos = Math.abs(Math.cos(degrees * DEGREES_TO_RADIANS));
  return Math.ceil(width * cos + height * sin) * Math.ceil(width * sin + height * cos);
}

interface GrayPage {
  data: Buffer;
  width: number;
  height: number;
  /** True when dark-background or light-ink-on-alpha polarity was inverted to dark-on-light. */
  inverted?: boolean;
}

/** Inverts 8-bit grayscale pixels in place (`255 - p`) so light-on-dark pages become dark-on-light. */
export function invertGrayInPlace(data: Uint8Array): void {
  for (let i = 0; i < data.length; i++) data[i] = GRAY_MAX - data[i];
}

/**
 * Composites 8-bit RGBA pixels to 8-bit gray in a single pass with polarity-aware matting:
 * light ink on transparent pixels composites onto `#000000` and inverts, while dark ink composites
 * onto `#ffffff`. Modeled on Leptonica histogram polarity (`DanBloomberg/leptonica`, BSD-2-Clause).
 */
function flattenRgbaWithPolarity(rgba: Buffer, width: number, height: number): GrayPage {
  const pixelCount = width * height;
  let transparentCount = 0;
  let opaqueCount = 0;
  let opaqueLumaSum = 0;
  for (let i = 0, p = 0; i < pixelCount; i++, p += RGBA_CHANNELS) {
    const a = rgba[p + 3];
    if (a < ALPHA_OPAQUE_MIN) {
      transparentCount++;
    } else {
      opaqueCount++;
      opaqueLumaSum += (LUMA_R * rgba[p] + LUMA_G * rgba[p + 1] + LUMA_B * rgba[p + 2] + 128) >> 8;
    }
  }
  const lightOnTransparent =
    transparentCount > 0 && opaqueCount > 0 && opaqueLumaSum / opaqueCount >= LIGHT_INK_MIN_LUMA;
  const bg = lightOnTransparent ? 0 : GRAY_MAX;
  const data = Buffer.allocUnsafe(pixelCount);
  for (let i = 0, p = 0; i < pixelCount; i++, p += RGBA_CHANNELS) {
    const luma = (LUMA_R * rgba[p] + LUMA_G * rgba[p + 1] + LUMA_B * rgba[p + 2] + 128) >> 8;
    const a = rgba[p + 3];
    data[i] = a === GRAY_MAX ? luma : Math.round((luma * a + bg * (GRAY_MAX - a)) / GRAY_MAX);
  }
  const inverted = lightOnTransparent || isDarkBackgroundGray(data, width, height);
  if (inverted) invertGrayInPlace(data);
  return { data, width, height, inverted };
}

/** Reads a pipeline's output as one 8-bit gray channel. */
async function toGrayPage(pipeline: Sharp): Promise<GrayPage> {
  const { data, info } = await pipeline.toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== GRAY_CHANNELS) {
    throw new OcrPreprocessFaultError(`Expected one gray channel, decoded ${info.channels}.`);
  }
  return { data, width: info.width, height: info.height };
}

function fromGray(page: GrayPage): Sharp {
  return sharp(page.data, { raw: { width: page.width, height: page.height, channels: GRAY_CHANNELS } });
}

/**
 * Decodes `source` upright (EXIF orientation applied) as 8-bit gray with alpha-aware matting and
 * dark-background polarity normalization so light-on-dark and light-on-transparent pages reach
 * downstream binarization, skew estimation, and OSD as crisp dark ink on light paper.
 */
export async function decodeGrayWithPolarity(source: OcrImageInput, meta?: Metadata, maxPixels?: number): Promise<GrayPage> {
  if (isRawGrayPage(source)) {
    let gray: GrayPage;
    if (maxPixels !== undefined && source.width * source.height > maxPixels) {
      const shrink = Math.sqrt(maxPixels / (source.width * source.height));
      gray = await toGrayPage(
        sharp(source.pixels, { raw: { width: source.width, height: source.height, channels: GRAY_CHANNELS } }).resize({
          width: Math.max(1, Math.floor(source.width * shrink)),
          height: Math.max(1, Math.floor(source.height * shrink)),
          fit: 'fill',
        })
      );
    } else {
      gray = { data: source.pixels, width: source.width, height: source.height };
    }
    if (isDarkBackgroundGray(gray.data, gray.width, gray.height)) {
      const copy = gray.data === source.pixels ? Buffer.from(gray.data) : gray.data;
      invertGrayInPlace(copy);
      return { data: copy, width: gray.width, height: gray.height, inverted: true };
    }
    return gray;
  }
  const info = meta ?? (await sharp(source).metadata());
  const swapped = info.orientation !== undefined && info.orientation >= 5;
  const width = (swapped ? info.height : info.width) ?? 0;
  const height = (swapped ? info.width : info.height) ?? 0;
  let pipeline = sharp(source);
  if (info.orientation !== undefined && info.orientation !== 1) {
    pipeline = pipeline.rotate();
  }
  if (maxPixels !== undefined && width * height > maxPixels) {
    const shrink = Math.sqrt(maxPixels / (width * height));
    pipeline = pipeline.resize({
      width: Math.max(1, Math.floor(width * shrink)),
      height: Math.max(1, Math.floor(height * shrink)),
      fit: 'fill',
    });
  }
  if (info.hasAlpha) {
    const decoded = await pipeline.ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
    return flattenRgbaWithPolarity(decoded.data, decoded.info.width, decoded.info.height);
  }
  const gray = await toGrayPage(pipeline);
  if (isDarkBackgroundGray(gray.data, gray.width, gray.height)) {
    invertGrayInPlace(gray.data);
    gray.inverted = true;
  }
  return gray;
}

function decodeGray(source: OcrImageInput, meta?: Metadata): Promise<GrayPage> {
  return decodeGrayWithPolarity(source, meta);
}

async function analysisCopy(page: GrayPage): Promise<GrayPage> {
  const longest = Math.max(page.width, page.height);
  if (longest <= OCR_ANALYSIS_MAX_SIDE_PX) return page;
  return toGrayPage(
    fromGray(page).resize({
      // A side far shorter than the other would round to 0; keep at least one pixel.
      width: Math.max(1, Math.round((page.width * OCR_ANALYSIS_MAX_SIDE_PX) / longest)),
      height: Math.max(1, Math.round((page.height * OCR_ANALYSIS_MAX_SIDE_PX) / longest)),
      fit: 'fill',
    })
  );
}

/** Most common gray level: the paper, which fills the corners a turn uncovers. */
function paperLevel(page: GrayPage): number {
  const histogram = new Uint32Array(GRAY_LEVELS);
  for (let i = 0; i < page.data.length; i++) histogram[page.data[i]]++;
  return modeOfHistogram(histogram);
}

function modeOfHistogram(histogram: Uint32Array): number {
  let paper = 0;
  for (let level = 1; level < GRAY_LEVELS; level++) {
    if (histogram[level] > histogram[paper]) paper = level;
  }
  return paper;
}

/**
 * Fast 256-bin global Otsu binarization for uniformly lit pages during skew and line-height analysis
 * (Otsu 1979; modeled on Leptonica `DanBloomberg/leptonica`, BSD-2-Clause). Also returns the paper
 * mode from the same histogram so callers skip a second pass over the analysis buffer.
 */
function otsuAnalysisMask(gray: Uint8Array): { binary: Uint8Array; paper: number } {
  const total = gray.length;
  const histogram = new Uint32Array(GRAY_LEVELS);
  for (let i = 0; i < total; i++) histogram[gray[i]]++;
  const paper = modeOfHistogram(histogram);

  let minLevel = 0;
  while (minLevel < GRAY_LEVELS && histogram[minLevel] === 0) minLevel++;
  let maxLevel = GRAY_LEVELS - 1;
  while (maxLevel > minLevel && histogram[maxLevel] === 0) maxLevel--;

  const binary = new Uint8Array(total);
  if (total === 0 || maxLevel - minLevel <= OCR_BLANK_IMAGE_MAX_SPREAD) {
    binary.fill(maxLevel < GRAY_MID_LEVEL ? SAUVOLA_INK : SAUVOLA_PAPER);
    return { binary, paper };
  }

  let totalSum = 0;
  for (let level = minLevel; level <= maxLevel; level++) {
    totalSum += level * histogram[level];
  }

  let weightBg = 0;
  let sumBg = 0;
  let bestBetween = -1;
  let bestThreshold = minLevel;
  for (let level = minLevel; level < maxLevel; level++) {
    const count = histogram[level];
    if (count === 0) continue;
    weightBg += count;
    const weightFg = total - weightBg;
    if (weightFg === 0) break;
    sumBg += level * count;
    const meanBg = sumBg / weightBg;
    const meanFg = (totalSum - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const between = weightBg * weightFg * diff * diff;
    if (between > bestBetween) {
      bestBetween = between;
      bestThreshold = level;
    }
  }

  for (let i = 0; i < total; i++) {
    binary[i] = gray[i] <= bestThreshold ? SAUVOLA_INK : SAUVOLA_PAPER;
  }
  return { binary, paper };
}

function percentileOfHistogram(histogram: Uint32Array, total: number, fraction: number): number {
  const target = Math.max(1, Math.ceil(total * fraction));
  let seen = 0;
  for (let level = 0; level < GRAY_LEVELS; level++) {
    seen += histogram[level];
    if (seen >= target) return level;
  }
  return GRAY_LEVELS - 1;
}

interface TileBackgroundGrid {
  cellsAcross: number;
  cellsDown: number;
  tiles: Uint8Array;
  medianTile: number;
  brightNeutralShare: number;
  unevenBackground: number;
}

function computeTileBackgroundGrid(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3
): TileBackgroundGrid | null {
  const cellsAcross = Math.floor(width / OCR_BACKGROUND_CELL_PX);
  const cellsDown = Math.floor(height / OCR_BACKGROUND_CELL_PX);
  const cellCount = cellsAcross * cellsDown;
  if (cellCount < OCR_BACKGROUND_MIN_CELLS) return null;
  const tiles = new Uint8Array(cellCount);
  const pageHistogram = new Uint32Array(GRAY_LEVELS);
  const cellHistogram = new Uint32Array(GRAY_LEVELS);
  const cellPixels = OCR_BACKGROUND_CELL_PX * OCR_BACKGROUND_CELL_PX;
  let cellIndex = 0;
  let brightNeutralCount = 0;
  for (let cy = 0; cy < cellsDown; cy++) {
    const yStart = cy * OCR_BACKGROUND_CELL_PX;
    const yEnd = yStart + OCR_BACKGROUND_CELL_PX;
    for (let cx = 0; cx < cellsAcross; cx++) {
      const xStart = cx * OCR_BACKGROUND_CELL_PX;
      cellHistogram.fill(0);
      let chromaSum = 0;
      for (let y = yStart; y < yEnd; y++) {
        const row = y * width + xStart;
        if (channels === 1) {
          for (let x = 0; x < OCR_BACKGROUND_CELL_PX; x++) cellHistogram[pixels[row + x]]++;
        } else {
          for (let x = 0; x < OCR_BACKGROUND_CELL_PX; x++) {
            const p = (row + x) * 3;
            const r = pixels[p];
            const g = pixels[p + 1];
            const b = pixels[p + 2];
            const lum = (LUMA_R * r + LUMA_G * g + LUMA_B * b) >> 8;
            cellHistogram[lum]++;
            const hi = Math.max(r, g, b);
            const lo = Math.min(r, g, b);
            chromaSum += hi - lo;
          }
        }
      }
      const level = percentileOfHistogram(cellHistogram, cellPixels, OCR_BACKGROUND_PERCENTILE);
      tiles[cellIndex++] = level;
      const isNeutral = channels === 1 || chromaSum / cellPixels <= ILLUMINATION_MAX_NEUTRAL_CHROMA;
      if (level >= ILLUMINATION_MIN_MEDIAN_TILE && isNeutral) brightNeutralCount++;
      for (let bin = 0; bin < GRAY_LEVELS; bin++) pageHistogram[bin] += cellHistogram[bin];
    }
  }
  const sortedLevels = tiles.slice().sort();
  const at = (fraction: number): number =>
    sortedLevels[Math.min(sortedLevels.length - 1, Math.floor(sortedLevels.length * fraction))];
  const medianTile = at(0.5);
  const ink = percentileOfHistogram(pageHistogram, cellCount * cellPixels, OCR_INK_LEVEL_PERCENTILE);
  const contrast = medianTile - ink;
  const unevenBackground =
    contrast > 0
      ? (at(OCR_BACKGROUND_SPREAD_PERCENTILES.high) - at(OCR_BACKGROUND_SPREAD_PERCENTILES.low)) / contrast
      : 0;
  return {
    cellsAcross,
    cellsDown,
    tiles,
    medianTile,
    brightNeutralShare: brightNeutralCount / cellCount,
    unevenBackground,
  };
}

function shouldFlattenGrid(grid: TileBackgroundGrid | null): grid is TileBackgroundGrid {
  return (
    grid !== null &&
    grid.unevenBackground >= OCR_UNEVEN_BACKGROUND_RATIO &&
    grid.medianTile >= ILLUMINATION_MIN_MEDIAN_TILE &&
    grid.medianTile <= ILLUMINATION_MAX_MEDIAN_TILE &&
    grid.brightNeutralShare >= ILLUMINATION_MIN_NEUTRAL_BRIGHT_SHARE
  );
}

function smoothTileGrid3x3(tiles: Uint8Array, cellsAcross: number, cellsDown: number): Float32Array {
  const out = new Float32Array(cellsAcross * cellsDown);
  for (let ty = 0; ty < cellsDown; ty++) {
    const y0 = Math.max(0, ty - 1);
    const y1 = Math.min(cellsDown - 1, ty + 1);
    for (let tx = 0; tx < cellsAcross; tx++) {
      const x0 = Math.max(0, tx - 1);
      const x1 = Math.min(cellsAcross - 1, tx + 1);
      let sum = 0;
      let count = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const base = ny * cellsAcross;
        for (let nx = x0; nx <= x1; nx++) {
          sum += tiles[base + nx];
          count++;
        }
      }
      out[ty * cellsAcross + tx] = sum / count;
    }
  }
  return out;
}

interface SmoothedTileGrid {
  smoothed: Float32Array;
  cellsAcross: number;
  cellsDown: number;
}

function applyBilinearIlluminationNorm(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3,
  tileGrid: SmoothedTileGrid
): void {
  const { smoothed, cellsAcross, cellsDown } = tileGrid;
  const maxTx = cellsAcross - 1;
  const maxTy = cellsDown - 1;
  const invCell = 1 / OCR_BACKGROUND_CELL_PX;
  const x0Arr = new Int32Array(width);
  const x1Arr = new Int32Array(width);
  const fxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const gx = Math.max(0, Math.min(maxTx, (x + 0.5) * invCell - 0.5));
    const tx0 = Math.floor(gx);
    x0Arr[x] = tx0;
    x1Arr[x] = tx0 < maxTx ? tx0 + 1 : maxTx;
    fxArr[x] = gx - tx0;
  }

  for (let y = 0; y < height; y++) {
    const gy = Math.max(0, Math.min(maxTy, (y + 0.5) * invCell - 0.5));
    const ty0 = Math.floor(gy);
    const ty1 = ty0 < maxTy ? ty0 + 1 : maxTy;
    const fy = gy - ty0;
    const ify = 1 - fy;
    const rowTile0 = ty0 * cellsAcross;
    const rowTile1 = ty1 * cellsAcross;
    const rowPx = y * width;
    for (let x = 0; x < width; x++) {
      const tx0 = x0Arr[x];
      const tx1 = x1Arr[x];
      const fx = fxArr[x];
      const topBg = smoothed[rowTile0 + tx0] * (1 - fx) + smoothed[rowTile0 + tx1] * fx;
      const botBg = smoothed[rowTile1 + tx0] * (1 - fx) + smoothed[rowTile1 + tx1] * fx;
      const bg = topBg * ify + botBg * fy;
      const gain = ILLUMINATION_TARGET_PAPER / Math.max(bg, ILLUMINATION_MIN_BG_DIVISOR);
      if (channels === 1) {
        const idx = rowPx + x;
        const scaled = Math.round(pixels[idx] * gain);
        pixels[idx] = scaled > GRAY_MAX ? GRAY_MAX : scaled;
      } else {
        const p = (rowPx + x) * 3;
        const r = Math.round(pixels[p] * gain);
        const g = Math.round(pixels[p + 1] * gain);
        const b = Math.round(pixels[p + 2] * gain);
        pixels[p] = r > GRAY_MAX ? GRAY_MAX : r;
        pixels[p + 1] = g > GRAY_MAX ? GRAY_MAX : g;
        pixels[p + 2] = b > GRAY_MAX ? GRAY_MAX : b;
      }
    }
  }
}

/**
 * Clean-room Leptonica `pixBackgroundNorm` (`DanBloomberg/leptonica`, `src/adaptmap.c`, BSD-2-Clause)
 * multiplicative illumination flattening for unevenly lit grayscale light-paper scans.
 * Returns `true` when normalization was applied, or `false` on uniform/dark pages.
 */
export function flattenUnevenIlluminationGray(gray: Uint8Array, width: number, height: number): boolean {
  if (width <= 0 || height <= 0 || gray.length < width * height) return false;
  const grid = computeTileBackgroundGrid(gray, width, height, 1);
  if (!shouldFlattenGrid(grid)) return false;
  const smoothed = smoothTileGrid3x3(grid.tiles, grid.cellsAcross, grid.cellsDown);
  applyBilinearIlluminationNorm(gray, width, height, 1, { smoothed, cellsAcross: grid.cellsAcross, cellsDown: grid.cellsDown });
  return true;
}

/**
 * Clean-room RGB variant of `flattenUnevenIlluminationGray`: scales all three channels by the same
 * 3x3-smoothed tile luminance gain only on uneven (`>= 0.25`) neutral light-paper scenes
 * (`medianTile >= 110`, `>= 60%` neutral/bright tiles) so dark or colorful camera signs stay untouched.
 */
export function flattenUnevenIlluminationRgb(rgb: Uint8Array, width: number, height: number): boolean {
  if (width <= 0 || height <= 0 || rgb.length < width * height * 3) return false;
  const grid = computeTileBackgroundGrid(rgb, width, height, 3);
  if (!shouldFlattenGrid(grid)) return false;
  const smoothed = smoothTileGrid3x3(grid.tiles, grid.cellsAcross, grid.cellsDown);
  applyBilinearIlluminationNorm(rgb, width, height, 3, { smoothed, cellsAcross: grid.cellsAcross, cellsDown: grid.cellsDown });
  return true;
}

/**
 * How unevenly a page is lit: the page is cut into cells, each cell's background is its brightest
 * level (a high percentile, since ink is a minority of a cell), and the spread of those levels
 * (5th to 95th percentile of the cells) is returned as a share of the contrast between the page's paper (the
 * median cell) and its darkest ink. A uniformly lit page, however noisy, scores near 0; a ramp or a
 * vignette scores high. Pages with too few cells or no contrast score 0.
 */
export function measureUnevenBackground(page: GrayPage): number {
  return computeTileBackgroundGrid(page.data, page.width, page.height, 1)?.unevenBackground ?? 0;
}

/** Sauvola window for text lines of the given height, or null where the lines are too small to binarize. */
function sauvolaWindowFor(lineHeightPx: number | null): number | null {
  if (lineHeightPx === null || lineHeightPx < OCR_BINARIZE_MIN_LINE_PX) return null;
  return oddWindow(lineHeightPx * SAUVOLA_WINDOW_LINE_FACTOR);
}

/** Enlarges with a Lanczos kernel, which keeps stroke edges sharp better than bilinear or bicubic. */
function enlarge(page: GrayPage, width: number, height: number): Promise<GrayPage> {
  return toGrayPage(
    fromGray(page).resize({
      width,
      height,
      fit: 'fill',
      kernel: sharp.kernel.lanczos3,
    })
  );
}

/** Turns the page clockwise about its centre on a canvas that holds the whole result. */
function turn(page: GrayPage, degrees: number, paper: number): Promise<GrayPage> {
  return toGrayPage(fromGray(page).rotate(degrees, { background: { r: paper, g: paper, b: paper, alpha: 1 } }));
}

/** Enlarges and levels in one libvips pipeline so no intermediate full-page buffer is materialized. */
function enlargeAndTurn(page: GrayPage, width: number, height: number, degrees: number, paper: number): Promise<GrayPage> {
  return toGrayPage(
    fromGray(page)
      .resize({
        width,
        height,
        fit: 'fill',
        kernel: sharp.kernel.lanczos3,
      })
      .rotate(degrees, { background: { r: paper, g: paper, b: paper, alpha: 1 } })
  );
}

/**
 * No resolution is written into the image: with a 300 dpi hint the WebAssembly engine read the
 * golden pages at a mean 2.7% character error rate, without it at 0.6% (Korean layout analysis
 * suffered most), so the recognizer estimates the resolution itself. A Netpbm header has no
 * resolution field, so that holds by construction.
 */
function encodeGrayPage(pixels: Uint8Array, width: number, height: number): Buffer {
  return isBitonal(pixels) ? encodePbm(pixels, width, height) : encodePgm(pixels, width, height);
}

interface DecodedPage {
  data: Buffer;
  width: number;
  height: number;
  channels: typeof GRAY_CHANNELS | typeof RGB_CHANNELS;
}

/** Decodes the page upright (EXIF orientation applied) and flat on white, as 8-bit gray or RGB samples. */
async function decodeUprightPage(source: OcrImageInput, precheckedMeta?: Metadata): Promise<DecodedPage> {
  if (isRawGrayPage(source)) {
    return { data: source.pixels, width: source.width, height: source.height, channels: GRAY_CHANNELS };
  }
  const meta = precheckedMeta ?? (await sharp(source).metadata());
  const gray = meta.space === 'b-w' || meta.space === 'grey16';
  let pipeline = sharp(source);
  if (meta.orientation !== undefined && meta.orientation !== 1) {
    pipeline = pipeline.rotate();
  }
  if (meta.hasAlpha) {
    pipeline = pipeline.flatten({ background: '#ffffff' });
  }
  const { data, info } = await pipeline.toColourspace(gray ? 'b-w' : 'srgb').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  if (info.channels !== GRAY_CHANNELS && info.channels !== RGB_CHANNELS) {
    throw new OcrPreprocessFaultError(`Expected a gray or RGB page, decoded ${info.channels} channels.`);
  }
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function encodeDecodedPage(page: DecodedPage): Buffer {
  if (page.channels === RGB_CHANNELS) return encodePpm(page.data, page.width, page.height);
  return encodeGrayPage(page.data, page.width, page.height);
}

/** Text rows of a short page, counted on its gray pixels; undefined for a taller page. */
async function smallCropTextRows(page: DecodedPage, sourceHeight: number): Promise<number | undefined> {
  if (sourceHeight > OCR_SMALL_CROP_MAX_HEIGHT_PX) return undefined;
  const gray =
    page.channels === GRAY_CHANNELS
      ? page.data
      : await sharp(page.data, { raw: { width: page.width, height: page.height, channels: page.channels } })
          .greyscale()
          .raw()
          .toBuffer();
  return countTextRows(new Uint8Array(gray.buffer, gray.byteOffset, gray.length), page.width, page.height);
}

/** Geometry of a page that was only turned by quarters: no rescale, no levelling. */
function quarterTurnGeometry(
  sourceWidth: number,
  sourceHeight: number,
  turnedWidth: number,
  turnedHeight: number,
  quarterTurn: OcrQuarterTurn
): OcrGeometry {
  if (quarterTurn === 0) return identityGeometry(sourceWidth, sourceHeight);
  return {
    sourceWidth,
    sourceHeight,
    quarterTurnDegrees: quarterTurn,
    scaledWidth: turnedWidth,
    scaledHeight: turnedHeight,
    outputWidth: turnedWidth,
    outputHeight: turnedHeight,
    rotationDegrees: 0,
  };
}

const preparationSlots = new Semaphore(OCR_PREPROCESS_MAX_CONCURRENCY, ocrQueue(OCR_PREPROCESS_MAX_QUEUED, 'page preparations'));

export interface OcrPreprocessCacheStats {
  decodes: number;
  analyses: number;
  transforms: number;
}

/**
 * Per-attempt preprocessing cache shared between the unbinarized `plain` pass and its alternative passes
 * (`binarize: true` and `rescale: false`) for the same page and `quarterTurn`. Reuses the decoded grayscale
 * page, skew/line-height analysis, and rescaled+deskewed pixels so the binarized retry runs only Sauvola
 * thresholding with bit-identical output.
 */
export interface OcrPreprocessCache {
  decodedGray?: GrayPage;
  sourceWidth?: number;
  sourceHeight?: number;
  polarityInverted?: boolean;
  sourceBitonal?: boolean;
  hasInk?: boolean;
  analysis?: PageAnalysis & { hasPaper: boolean };
  transformed?: {
    rescale: boolean;
    deskew: boolean;
    page: GrayPage;
    scale: number;
    turned: boolean;
    scaledWidth: number;
    scaledHeight: number;
  };
  stats?: OcrPreprocessCacheStats;
}

/**
 * Decodes the page, measures its text and applies the enabled steps. The page is decoded upright
 * (EXIF orientation applied). A page above OCR_PREPROCESS_MAX_PIXELS is only re-encoded. At most
 * OCR_PREPROCESS_MAX_CONCURRENCY pages are prepared at once; beyond OCR_PREPROCESS_MAX_QUEUED
 * waiting pages a request is rejected with OcrEngineUnavailableError (503).
 *
 * The preparation runs on the image library's leased threads (see image-threads.ts), not on its single default
 * thread: the enlargement and the turn of a 840 x 260 scan made the preparation 30 ms on one thread and 22 ms on two.
 */
export function preprocessOcrImage(
  source: OcrImageInput,
  steps: OcrPreprocessSteps = OCR_PREPROCESS_STEPS,
  quarterTurn: OcrQuarterTurn = 0,
  precheckedMeta?: Metadata,
  cache?: OcrPreprocessCache
): Promise<OcrPreprocessResult> {
  return preparationSlots.run(() => withImageThreads(() => prepare(source, steps, quarterTurn, precheckedMeta, cache)));
}

/**
 * Turns an 8-bit page clockwise by a multiple of 90 degrees. Exact: every pixel moves, none is
 * resampled, and the page keeps its channels.
 */
async function turnByQuarters(page: DecodedPage, degrees: OcrQuarterTurn): Promise<DecodedPage> {
  if (degrees === 0) return page;
  const { data, info } = await sharp(page.data, {
    raw: { width: page.width, height: page.height, channels: page.channels },
  })
    .rotate(degrees)
    // A turned gray page comes back as three channels unless it is asked for as gray.
    .toColourspace(page.channels === GRAY_CHANNELS ? 'b-w' : 'srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== page.channels) {
    throw new OcrPreprocessFaultError(`Turning the page changed its channels from ${page.channels} to ${info.channels}.`);
  }
  return { data, width: info.width, height: info.height, channels: page.channels };
}

async function applyScaleAndRotation(
  page: GrayPage,
  steps: OcrPreprocessSteps,
  lineHeightPx: number | null,
  skew: { degrees: number; improvement: number },
  paper: number
): Promise<{ page: GrayPage; scale: number; turned: boolean; scaledWidth: number; scaledHeight: number }> {
  const scale = steps.rescale ? planRescale(lineHeightPx, page.width, page.height) : 1;
  const scaledWidth = scale > 1 ? Math.round(page.width * scale) : page.width;
  const scaledHeight = scale > 1 ? Math.round(page.height * scale) : page.height;
  const trusted = Math.abs(skew.degrees) >= OCR_DESKEW_MIN_DEGREES && skew.improvement >= OCR_DESKEW_MIN_IMPROVEMENT;
  const turned =
    steps.deskew && trusted && turnedPixelCount(scaledWidth, scaledHeight, skew.degrees) <= OCR_PREPROCESS_MAX_PIXELS;
  let nextPage = page;
  if (scale > 1 && turned) {
    nextPage = await enlargeAndTurn(nextPage, scaledWidth, scaledHeight, skew.degrees, paper);
  } else {
    if (scale > 1) nextPage = await enlarge(nextPage, scaledWidth, scaledHeight);
    if (turned) nextPage = await turn(nextPage, skew.degrees, paper);
  }
  return { page: nextPage, scale, turned, scaledWidth, scaledHeight };
}

interface UnchangedPageOptions {
  lineHeightPx: number | null;
  skewDegrees: number;
  unevenBackground?: number;
  binarizable?: boolean;
  alreadyDecodedGray?: GrayPage;
  illuminationFlattened?: boolean;
  hasInk?: boolean;
  sourceBitonal?: boolean;
}

interface PageAnalysis {
  unevenBackground: number;
  paper: number;
  skew: { degrees: number; improvement: number };
  lineHeightPx: number | null;
}

async function analyzePage(page: GrayPage, needPaper: boolean, sourceBitonal: boolean): Promise<PageAnalysis> {
  const analysis = await analysisCopy(page);
  const analysisScale = analysis.width / page.width;
  // A bitonal page holds only binary 0/255 pixels with no illumination gradient; re-running adaptive Sauvola
  // over a downsampled halftone scan distorts halftone patterns into false skew and forces redundant retries.
  const unevenBackground = sourceBitonal ? 0 : measureUnevenBackground(analysis);
  const analysisCells =
    Math.floor(analysis.width / OCR_BACKGROUND_CELL_PX) * Math.floor(analysis.height / OCR_BACKGROUND_CELL_PX);
  let rough: Uint8Array;
  let paper: number;
  if (sourceBitonal || (analysisCells >= OCR_BACKGROUND_MIN_CELLS && unevenBackground < OCR_UNIFORM_BACKGROUND_MAX_RATIO)) {
    const otsu = otsuAnalysisMask(analysis.data);
    rough = otsu.binary;
    paper = needPaper ? otsu.paper : 0;
  } else {
    rough = await sauvolaBinarize(analysis.data, analysis.width, analysis.height, {
      windowSize: OCR_ANALYSIS_WINDOW_PX,
    });
    paper = needPaper ? paperLevel(analysis) : 0;
  }
  // The skew is always measured: line heights are read off the levelled row profile when skew is trusted,
  // and off the upright 0-degree profile otherwise so an untrusted skew never triggers false upscaling.
  const skew = await estimateSkew(rough, analysis.width, analysis.height);
  const skewTrusted = Math.abs(skew.degrees) >= OCR_DESKEW_MIN_DEGREES && skew.improvement >= OCR_DESKEW_MIN_IMPROVEMENT;
  const profileForLineHeight = skewTrusted ? skew.profile : horizontalProjection(rough, analysis.width, analysis.height);
  const measured = lineHeightFromProfile(profileForLineHeight);
  const lineHeightPx = measured === null ? null : measured / analysisScale;
  return { unevenBackground, paper, skew, lineHeightPx };
}

interface TransformedPageParams {
  page: GrayPage;
  sourceWidth: number;
  sourceHeight: number;
  quarterTurn: OcrQuarterTurn;
  scale: number;
  turned: boolean;
  scaledWidth: number;
  scaledHeight: number;
  lineHeightPx: number | null;
  scaledLineHeight: number | null;
  skewDegrees: number;
  unevenBackground: number;
  binarizable: boolean;
  binarizeWindow: number | null;
  hasInk: boolean | undefined;
  sourceBitonal: boolean | undefined;
}

async function finalizeTransformedPage(params: TransformedPageParams): Promise<OcrPreprocessResult> {
  const {
    page,
    sourceWidth,
    sourceHeight,
    quarterTurn,
    scale,
    turned,
    scaledWidth,
    scaledHeight,
    lineHeightPx,
    scaledLineHeight,
    skewDegrees,
    unevenBackground,
    binarizable,
    binarizeWindow,
    hasInk,
    sourceBitonal,
  } = params;
  const pixels =
    binarizeWindow === null
      ? page.data
      : await sauvolaBinarize(page.data, page.width, page.height, { windowSize: binarizeWindow });
  const finalPage: DecodedPage = {
    data: Buffer.from(pixels.buffer, pixels.byteOffset, pixels.length),
    width: page.width,
    height: page.height,
    channels: GRAY_CHANNELS,
  };
  return {
    image: binarizeWindow === null ? encodeGrayPage(pixels, page.width, page.height) : encodePbm(pixels, page.width, page.height),
    // A label is judged by its height as submitted, before it is enlarged; after a quarter turn that is its width.
    textRows: await smallCropTextRows(finalPage, quarterTurn === 90 || quarterTurn === 270 ? sourceWidth : sourceHeight),
    geometry: {
      sourceWidth,
      sourceHeight,
      ...(quarterTurn === 0 ? {} : { quarterTurnDegrees: quarterTurn }),
      scaledWidth,
      scaledHeight,
      outputWidth: page.width,
      outputHeight: page.height,
      rotationDegrees: turned ? skewDegrees : 0,
    },
    lineHeightPx,
    skewDegrees,
    unevenBackground,
    binarizable,
    ink: bandInk(pixels, page.width, page.height, scaledLineHeight),
    ...(hasInk !== undefined ? { hasInk } : {}),
    ...(sourceBitonal !== undefined ? { sourceBitonal } : {}),
    applied: { rescale: scale > 1, deskew: turned, binarize: binarizeWindow !== null },
  };
}

interface CachedDecodedGray {
  page: GrayPage;
  sourceWidth: number;
  sourceHeight: number;
  polarityInverted: boolean;
  sourceBitonal: boolean | undefined;
  hasInk: boolean | undefined;
}

async function decodeGrayCached(
  source: OcrImageInput,
  meta: Metadata,
  quarterTurn: OcrQuarterTurn,
  sourceIsGray: boolean,
  cache?: OcrPreprocessCache
): Promise<CachedDecodedGray> {
  if (cache?.decodedGray !== undefined && cache.sourceWidth !== undefined && cache.sourceHeight !== undefined) {
    return {
      page: cache.decodedGray,
      sourceWidth: cache.sourceWidth,
      sourceHeight: cache.sourceHeight,
      polarityInverted: cache.polarityInverted === true,
      sourceBitonal: cache.sourceBitonal,
      hasInk: cache.hasInk,
    };
  }
  if (cache?.stats) cache.stats.decodes += 1;
  let page = await decodeGray(source, meta);
  const sourceWidth = page.width;
  const sourceHeight = page.height;
  const polarityInverted = page.inverted === true;
  const sourceBitonal = sourceIsGray && !meta.hasAlpha ? isBitonal(page.data) : undefined;
  const grayMarked = grayExceedsSpread(page.data, OCR_BLANK_IMAGE_MAX_SPREAD);
  // A marked gray projection implies at least one RGB channel exceeds the spread; a flat RGB page still defers to per-channel stats.
  const hasInk: boolean | undefined = sourceIsGray || grayMarked ? grayMarked : undefined;
  if (quarterTurn !== 0) {
    const turnedPage = await turnByQuarters({ ...page, channels: GRAY_CHANNELS }, quarterTurn);
    page = { data: turnedPage.data, width: turnedPage.width, height: turnedPage.height, inverted: polarityInverted };
  }
  if (cache) {
    cache.decodedGray = page;
    cache.sourceWidth = sourceWidth;
    cache.sourceHeight = sourceHeight;
    cache.polarityInverted = polarityInverted;
    cache.sourceBitonal = sourceBitonal;
    cache.hasInk = hasInk;
  }
  return { page, sourceWidth, sourceHeight, polarityInverted, sourceBitonal, hasInk };
}

async function analyzeAndTransformCached(
  decodedPage: GrayPage,
  steps: OcrPreprocessSteps,
  sourceBitonal: boolean,
  cache?: OcrPreprocessCache
): Promise<{
  analysis: PageAnalysis;
  transformed: { page: GrayPage; scale: number; turned: boolean; scaledWidth: number; scaledHeight: number };
}> {
  let analysis: PageAnalysis;
  if (cache?.analysis !== undefined && (!steps.deskew || cache.analysis.hasPaper)) {
    analysis = cache.analysis;
  } else {
    if (cache?.stats) cache.stats.analyses += 1;
    analysis = await analyzePage(decodedPage, steps.deskew, sourceBitonal);
    if (cache) {
      cache.analysis = { ...analysis, hasPaper: steps.deskew };
    }
  }
  let transformed: { page: GrayPage; scale: number; turned: boolean; scaledWidth: number; scaledHeight: number };
  if (
    cache?.transformed !== undefined &&
    cache.transformed.rescale === steps.rescale &&
    cache.transformed.deskew === steps.deskew
  ) {
    transformed = cache.transformed;
  } else {
    if (cache?.stats) cache.stats.transforms += 1;
    transformed = await applyScaleAndRotation(decodedPage, steps, analysis.lineHeightPx, analysis.skew, analysis.paper);
    if (cache) {
      cache.transformed = { rescale: steps.rescale, deskew: steps.deskew, ...transformed };
    }
  }
  return { analysis, transformed };
}

function rawGrayMetadata(source: RawGrayPage): Metadata {
  return {
    width: source.width,
    height: source.height,
    channels: GRAY_CHANNELS,
    space: 'b-w',
    hasAlpha: false,
    orientation: 1,
    ...(source.dpi !== undefined ? { density: source.dpi } : {}),
  } as Metadata;
}

interface UnchangedContext {
  source: OcrImageInput;
  meta: Metadata;
  sourceIsGray: boolean;
  width: number;
  height: number;
  quarterTurn: OcrQuarterTurn;
}

async function buildUnchangedPreprocessResult(
  ctx: UnchangedContext,
  options: UnchangedPageOptions
): Promise<OcrPreprocessResult> {
  const {
    lineHeightPx,
    skewDegrees,
    unevenBackground = 0,
    binarizable = false,
    alreadyDecodedGray,
    illuminationFlattened = false,
    hasInk,
    sourceBitonal,
  } = options;
  const reuseGray =
    alreadyDecodedGray !== undefined &&
    (ctx.sourceIsGray || alreadyDecodedGray.inverted === true || illuminationFlattened);
  const page: DecodedPage = reuseGray
    ? { data: alreadyDecodedGray.data, width: alreadyDecodedGray.width, height: alreadyDecodedGray.height, channels: GRAY_CHANNELS }
    : await turnByQuarters(await decodeUprightPage(ctx.source, ctx.meta), ctx.quarterTurn);
  const resolvedHasInk =
    hasInk === undefined && page.channels === GRAY_CHANNELS
      ? grayExceedsSpread(page.data, OCR_BLANK_IMAGE_MAX_SPREAD)
      : hasInk;
  return {
    image: encodeDecodedPage(page),
    textRows: await smallCropTextRows(page, page.height),
    geometry: quarterTurnGeometry(ctx.width, ctx.height, page.width, page.height, ctx.quarterTurn),
    lineHeightPx,
    skewDegrees,
    unevenBackground,
    binarizable,
    ink: page.channels === GRAY_CHANNELS ? bandInk(page.data, page.width, page.height, lineHeightPx) : undefined,
    ...(resolvedHasInk !== undefined ? { hasInk: resolvedHasInk } : {}),
    ...(sourceBitonal !== undefined ? { sourceBitonal } : {}),
    applied: { rescale: false, deskew: false, binarize: false },
  };
}

async function prepareGrayscaleOnly(ctx: UnchangedContext): Promise<OcrPreprocessResult> {
  let gray = await decodeGray(ctx.source, ctx.meta);
  if (ctx.quarterTurn !== 0) {
    const turned = await turnByQuarters({ ...gray, channels: GRAY_CHANNELS }, ctx.quarterTurn);
    gray = { data: turned.data, width: turned.width, height: turned.height, inverted: gray.inverted };
  }
  return buildUnchangedPreprocessResult(ctx, {
    lineHeightPx: null,
    skewDegrees: 0,
    alreadyDecodedGray: { ...gray, inverted: true },
    hasInk: grayExceedsSpread(gray.data, OCR_BLANK_IMAGE_MAX_SPREAD),
  });
}

function isSharedPreprocessBuffer(
  source: OcrImageInput,
  data: Buffer,
  cache?: OcrPreprocessCache
): boolean {
  if (isRawGrayPage(source) && data === source.pixels) return true;
  if (cache === undefined) return false;
  return data === cache.decodedGray?.data || data === cache.transformed?.page.data;
}

async function prepare(
  source: OcrImageInput,
  steps: OcrPreprocessSteps,
  quarterTurn: OcrQuarterTurn,
  precheckedMeta?: Metadata,
  cache?: OcrPreprocessCache
): Promise<OcrPreprocessResult> {
  const meta = isRawGrayPage(source) ? rawGrayMetadata(source) : (precheckedMeta ?? (await sharp(source).metadata()));
  const sourceIsGray = meta.space === 'b-w' || meta.space === 'grey16';
  const swapped = meta.orientation !== undefined && meta.orientation >= 5;
  const width = (swapped ? meta.height : meta.width) ?? 0;
  const height = (swapped ? meta.width : meta.height) ?? 0;
  const unchangedCtx: UnchangedContext = { source, meta, sourceIsGray, width, height, quarterTurn };
  const enabled = steps.rescale || steps.deskew || steps.binarize;
  const withinLimit = width * height <= OCR_PREPROCESS_MAX_PIXELS;
  if (!enabled || !withinLimit) {
    if (!enabled && steps.grayscaleOnly === true && withinLimit) return prepareGrayscaleOnly(unchangedCtx);
    return buildUnchangedPreprocessResult(unchangedCtx, { lineHeightPx: null, skewDegrees: 0 });
  }

  // Only the current page is referenced, so the previous stage's buffer can be freed (unless shared via `cache`).
  const decoded = await decodeGrayCached(source, meta, quarterTurn, sourceIsGray, cache);
  const { sourceWidth, sourceHeight, polarityInverted, sourceBitonal, hasInk } = decoded;
  const { analysis, transformed } = await analyzeAndTransformCached(decoded.page, steps, sourceBitonal === true, cache);
  const { unevenBackground, skew, lineHeightPx } = analysis;
  let page = transformed.page;
  const { scale, turned, scaledWidth, scaledHeight } = transformed;

  const scaledLineHeight = lineHeightPx === null ? null : lineHeightPx * scale;
  const binarizableWindow = sauvolaWindowFor(scaledLineHeight);
  const binarizeWindow = steps.binarize ? binarizableWindow : null;
  // On unevenly lit light-paper pages where hard Sauvola binarization is unsafe (small/unmeasured strokes),
  // apply clean-room Leptonica multiplicative illumination flattening while preserving grayscale anti-aliasing.
  const willFlatten =
    sourceBitonal !== true &&
    binarizableWindow === null &&
    unevenBackground >= OCR_UNEVEN_BACKGROUND_RATIO;
  if (willFlatten && isSharedPreprocessBuffer(source, page.data, cache)) {
    page = { ...page, data: Buffer.from(page.data) };
  }
  const illuminationFlattened = willFlatten && flattenUnevenIlluminationGray(page.data, page.width, page.height);
  if (scale === 1 && !turned && binarizeWindow === null) {
    return buildUnchangedPreprocessResult(unchangedCtx, {
      lineHeightPx,
      skewDegrees: skew.degrees,
      unevenBackground,
      binarizable: binarizableWindow !== null,
      alreadyDecodedGray: { ...page, inverted: polarityInverted },
      illuminationFlattened,
      hasInk,
      sourceBitonal,
    });
  }

  return finalizeTransformedPage({
    page,
    sourceWidth,
    sourceHeight,
    quarterTurn,
    scale,
    turned,
    scaledWidth,
    scaledHeight,
    lineHeightPx,
    scaledLineHeight,
    skewDegrees: skew.degrees,
    unevenBackground,
    binarizable: binarizableWindow !== null,
    binarizeWindow,
    hasInk,
    sourceBitonal,
  });
}
