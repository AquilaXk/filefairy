import { findOcrLanguage } from './ocr-languages';

/**
 * Tesseract recognition parameters shared by the WebAssembly worker and the native CLI.
 * Values are the numeric constants from the Tesseract API (PageSegMode / OcrEngineMode).
 */

/**
 * PSM 3: fully automatic page segmentation, finds columns and blocks.
 *
 * Trade-off: this is chosen for prose and multi-column pages (on the two-column golden pages the
 * character error rate falls from about 73% under single-block PSM 6 to under 1%). A table drawn without ruling
 * lines is read column by column instead of row by row, so row order is lost and a few cells can
 * be dropped (about 70% character error rate against row-wise reading, word recall 0.9 on the
 * golden fixture). Tables with ruling lines read correctly. A layout-aware recognizer, not a
 * different PSM, is the fix for borderless tables.
 */
export const OCR_PSM_AUTO = '3';
/** PSM 6: one uniform block of text; reads small crops and single lines that PSM 3 finds nothing in. */
export const OCR_PSM_SINGLE_BLOCK = '6';
/**
 * Images up to this height hold one or two text lines (a UI label, a cropped word or line) and no
 * page layout. Page layout analysis on them can return stray glyphs instead of the text (a 120x40
 * Korean label read as "00 [기" under PSM 3 on one engine build), so they are read as one block.
 */
export const OCR_SMALL_CROP_MAX_HEIGHT_PX = 100;
/**
 * PSM 7: a single text line. A one-row crop read as a block (PSM 6) can gain a ghost line, for
 * example "한글" read as "한글\n글" from a bitmap font, which line mode does not produce.
 */
export const OCR_PSM_SINGLE_LINE = '7';
/** Gray levels below this count as ink when counting text rows. */
const TEXT_ROW_INK_THRESHOLD = 128;
/** Ink bands thinner than this many rows are specks, not text rows. */
const TEXT_ROW_MIN_HEIGHT_PX = 2;
/** Border and page median luminance below this indicates a dark background (Leptonica histogram polarity). */
export const OCR_DARK_BACKGROUND_MAX_MEDIAN = 96;
/** Foreground strokes must exceed the dark background median by at least this many gray levels. */
export const OCR_DARK_BACKGROUND_MIN_CONTRAST = 40;
/** Minimum share of sampled pixels brighter than background + contrast to confirm light-on-dark content. */
const DARK_BACKGROUND_MIN_FG_SHARE = 0.001;
const DARK_BACKGROUND_MIN_FG_PIXELS = 4;
const DARK_BACKGROUND_BORDER_SHARE = 0.04;
const DARK_BACKGROUND_MAX_BORDER_PX = 8;
const DARK_BACKGROUND_SAMPLE_TARGET = 200_000;
const GRAY_LEVEL_COUNT = 256;
const GRAY_MAX_VALUE = 255;
/** The single-block retry replaces an empty automatic reading when it recognizes at least this many more words. */
export const OCR_FALLBACK_MIN_WORD_GAIN = 1;
/** PSM 5: a single uniform block of vertically aligned text, for `_vert` traineddata. */
export const OCR_PSM_VERTICAL_BLOCK = '5';
/** OEM 0: the legacy engine, which orientation and script detection needs. */
export const OCR_OEM_LEGACY_ONLY = 0;
/** OEM 1: LSTM neural-network engine only. */
export const OCR_OEM_LSTM_ONLY = 1;

const VERTICAL_DATA_SUFFIX = '_vert';
const LANGUAGE_SEPARATOR = '+';

export interface OcrSegmentation {
  pageSegMode: string;
  engineMode: number;
}

function isVerticalData(tesseractLang: string): boolean {
  return tesseractLang.split(LANGUAGE_SEPARATOR).some((lang) => lang.endsWith(VERTICAL_DATA_SUFFIX));
}

/**
 * Picks page segmentation and engine mode for a Tesseract language set such as `eng` or `jpn_vert`,
 * and for the image height in pixels when it is known.
 */
export function ocrSegmentationFor(tesseractLang: string, imageHeight?: number, textRows?: number): OcrSegmentation {
  let pageSegMode = OCR_PSM_AUTO;
  if (isVerticalData(tesseractLang)) {
    pageSegMode = OCR_PSM_VERTICAL_BLOCK;
  } else if (imageHeight !== undefined && imageHeight <= OCR_SMALL_CROP_MAX_HEIGHT_PX) {
    pageSegMode = textRows === 1 ? OCR_PSM_SINGLE_LINE : OCR_PSM_SINGLE_BLOCK;
  }
  return { pageSegMode, engineMode: OCR_OEM_LSTM_ONLY };
}

function histogramMedian(histogram: Uint32Array, total: number): number {
  const half = (total + 1) >> 1;
  let seen = 0;
  for (let level = 0; level < GRAY_LEVEL_COUNT; level++) {
    seen += histogram[level];
    if (seen >= half) return level;
  }
  return GRAY_MAX_VALUE;
}

function isDarkBackgroundFromHistograms(
  pageHist: Uint32Array,
  borderHist: Uint32Array,
  pageCount: number,
  borderCount: number
): boolean {
  if (pageCount === 0 || borderCount === 0) return false;
  const borderMedian = histogramMedian(borderHist, borderCount);
  if (borderMedian >= OCR_DARK_BACKGROUND_MAX_MEDIAN) return false;
  const pageMedian = histogramMedian(pageHist, pageCount);
  if (pageMedian >= OCR_DARK_BACKGROUND_MAX_MEDIAN) return false;
  const fgFloor = Math.min(GRAY_MAX_VALUE, borderMedian + OCR_DARK_BACKGROUND_MIN_CONTRAST);
  let brightPixels = 0;
  for (let level = fgFloor; level < GRAY_LEVEL_COUNT; level++) brightPixels += pageHist[level];
  const minBright = Math.max(DARK_BACKGROUND_MIN_FG_PIXELS, Math.floor(pageCount * DARK_BACKGROUND_MIN_FG_SHARE));
  return brightPixels >= minBright;
}

/**
 * Clean-room dark-background polarity detector modeled on Leptonica histogram polarity
 * (`DanBloomberg/leptonica`, BSD-2-Clause): returns true when both the border frame and the
 * overall page have median luminance below `OCR_DARK_BACKGROUND_MAX_MEDIAN` (96) and the page
 * carries brighter foreground strokes at least `OCR_DARK_BACKGROUND_MIN_CONTRAST` (40) levels
 * above the dark background.
 */
export function isDarkBackgroundGray(gray: Uint8Array, width: number, height: number): boolean {
  if (width <= 0 || height <= 0 || gray.length < width * height) return false;
  const pageHist = new Uint32Array(GRAY_LEVEL_COUNT);
  const borderHist = new Uint32Array(GRAY_LEVEL_COUNT);
  const borderY = Math.max(1, Math.min(DARK_BACKGROUND_MAX_BORDER_PX, Math.floor(height * DARK_BACKGROUND_BORDER_SHARE)));
  const borderX = Math.max(1, Math.min(DARK_BACKGROUND_MAX_BORDER_PX, Math.floor(width * DARK_BACKGROUND_BORDER_SHARE)));
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / DARK_BACKGROUND_SAMPLE_TARGET)));
  let pageCount = 0;
  let borderCount = 0;
  for (let y = 0; y < height; y += step) {
    const row = y * width;
    const onBorderY = y < borderY || y >= height - borderY;
    for (let x = 0; x < width; x += step) {
      const value = gray[row + x];
      pageHist[value]++;
      pageCount++;
      if (onBorderY || x < borderX || x >= width - borderX) {
        borderHist[value]++;
        borderCount++;
      }
    }
  }
  return isDarkBackgroundFromHistograms(pageHist, borderHist, pageCount, borderCount);
}

/**
 * Zero-allocation RGB variant of `isDarkBackgroundGray` using Rec. 601 integer luma
 * (`(77*R + 150*G + 29*B) >> 8`) so ONNX dark-mode polarity normalization checks packed RGB
 * pages directly without allocating a full-page grayscale buffer.
 */
export function isDarkBackgroundRgb(rgb: Uint8Array, width: number, height: number): boolean {
  if (width <= 0 || height <= 0 || rgb.length < width * height * 3) return false;
  const pageHist = new Uint32Array(GRAY_LEVEL_COUNT);
  const borderHist = new Uint32Array(GRAY_LEVEL_COUNT);
  const borderY = Math.max(1, Math.min(DARK_BACKGROUND_MAX_BORDER_PX, Math.floor(height * DARK_BACKGROUND_BORDER_SHARE)));
  const borderX = Math.max(1, Math.min(DARK_BACKGROUND_MAX_BORDER_PX, Math.floor(width * DARK_BACKGROUND_BORDER_SHARE)));
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / DARK_BACKGROUND_SAMPLE_TARGET)));
  let pageCount = 0;
  let borderCount = 0;
  for (let y = 0; y < height; y += step) {
    const row = y * width;
    const onBorderY = y < borderY || y >= height - borderY;
    for (let x = 0; x < width; x += step) {
      const base = (row + x) * 3;
      const value = (77 * rgb[base] + 150 * rgb[base + 1] + 29 * rgb[base + 2]) >> 8;
      pageHist[value]++;
      pageCount++;
      if (onBorderY || x < borderX || x >= width - borderX) {
        borderHist[value]++;
        borderCount++;
      }
    }
  }
  return isDarkBackgroundFromHistograms(pageHist, borderHist, pageCount, borderCount);
}

/**
 * Counts horizontal ink bands in an 8-bit gray image (one byte per pixel): runs of rows holding
 * at least one ink pixel, separated by blank rows. Handles both dark-on-light and light-on-dark
 * pages via `isDarkBackgroundGray`. Bands thinner than TEXT_ROW_MIN_HEIGHT_PX are ignored as specks.
 */
export function countTextRows(gray: Uint8Array, width: number, height: number): number {
  const darkBackground = isDarkBackgroundGray(gray, width, height);
  const brightInkThreshold = GRAY_MAX_VALUE - TEXT_ROW_INK_THRESHOLD;
  let rows = 0;
  let run = 0;
  for (let y = 0; y <= height; y++) {
    let ink = false;
    if (y < height) {
      const start = y * width;
      if (darkBackground) {
        for (let x = 0; x < width && !ink; x++) ink = gray[start + x] > brightInkThreshold;
      } else {
        for (let x = 0; x < width && !ink; x++) ink = gray[start + x] < TEXT_ROW_INK_THRESHOLD;
      }
    }
    if (ink) {
      run++;
      continue;
    }
    if (run >= TEXT_ROW_MIN_HEIGHT_PX) rows++;
    run = 0;
  }
  return rows;
}

/**
 * Segmentation for a second attempt when automatic segmentation recognized no words, or null when
 * there is none. Vertical data is already single-block, and PSM 6 would read it sideways.
 */
export function ocrFallbackPageSegMode(tesseractLang: string): string | null {
  return isVerticalData(tesseractLang) ? null : OCR_PSM_SINGLE_BLOCK;
}

/** Whether a retry found enough more words than the first reading to replace it. */
export function fallbackReadsMore(firstWordCount: number, retryWordCount: number): boolean {
  return retryWordCount - firstWordCount >= OCR_FALLBACK_MIN_WORD_GAIN;
}

/**
 * A page is read again with another preparation when its character-weighted confidence is below this (the
 * golden pages score 0.91 to 0.96 when read well; a page the recognizer cannot segment scores 0.82 and less).
 */
export const OCR_ALTERNATIVE_TRIGGER_QUALITY = 0.9;
/**
 * A second reading replaces the first when it recognizes at least this many times as much confident text. The
 * first reading is only questioned because it looked poor, so a second one that does as well is as good: the
 * confident characters of two readings of one page differ by a character or two when the readings are alike, and
 * any larger loss (binarizing blurred text, enlarging noise) shows as a drop well beyond that.
 */
export const OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN = 1;
/**
 * A page that Tesseract still reads at a character-weighted confidence below this after both of its alternative preparations is read a
 * second time by the ONNX engine (policy decision 302): the pages of heavy noise and the grids it cannot segment, which score 0.3 to 0.71
 * and which the preparations do not repair. Above it the ONNX reading found the same words as Tesseract's on the long scans measured, at
 * a cost of one reading more.
 */
export const OCR_ONNX_RESCUE_QUALITY = 0.75;

const LATIN_SCRIPT = 'Latn';

/**
 * Whether a page in this language set may be cut into bands and read in parts (see ocr-bands.ts): every language is
 * a left-to-right Latin-script one. The layout analysis of other scripts depends on the page as a whole (a Korean
 * page cut between two lines is read as characters scattered over several lines), so they are read whole.
 */
export function ocrBandsAllowedFor(tesseractLang: string): boolean {
  return tesseractLang.split(LANGUAGE_SEPARATOR).every((name) => {
    const language = findOcrLanguage(name);
    return language !== undefined && language.script === LATIN_SCRIPT && language.direction === 'ltr';
  });
}
