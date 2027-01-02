import sharp, { type Metadata } from 'sharp';
import type { OcrResult } from './ocr-pdf-combiner';
import type { OcrRescueGate } from './ocr-work-budget';
import {
  OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN,
  OCR_ONNX_RESCUE_QUALITY,
  OCR_SMALL_CROP_MAX_HEIGHT_PX,
} from './ocr-config';
import { locateLanguageData } from './ocr-language-data';
import type { OcrQuarterTurn } from './ocr-geometry';
import {
  languageForScript,
  OSD_SUSPECT_QUALITY,
  type OcrOrientation,
} from './ocr-osd';
import {
  characterWeightedConfidence,
  confidenceWeightedCharacters,
  type OcrEnginePath,
} from './ocr-calibration';
import {
  assessKoreanLayoutCoherence,
  includesKoreanLanguage,
} from './ocr-neural';
import {
  onnxEnglishSecondReadingOn,
  onnxOcrUnavailableReason,
} from './ocr-onnx-helper';
import {
  ONNX_WHOLE_STRIP_RESCUE_MAX_HEIGHT_PX,
  ONNX_WHOLE_STRIP_RESCUE_MIN_ASPECT,
  type OnnxRecognizer,
} from './ocr-onnx';
import {
  koreanOnnxLanguages,
  onnxPrimaryRecognizer,
  onnxSecondReadingRecognizer,
  onnxSingleLineSecondReadingRecognizer,
} from './ocr-onnx-route';
import {
  grayExceedsSpread,
  isRawGrayPage,
  OCR_BLANK_IMAGE_MAX_SPREAD,
  type OcrImageInput,
  type OcrPreprocessResult,
  type OcrPreprocessSteps,
} from './ocr-preprocess';

export const KOREAN_VERTICAL_FALLBACK_MAX_QUALITY = 0.7;

export function countWords(text: string | null | undefined): number {
  return (text || '').split(/\s+/).filter(Boolean).length;
}

/** A page as the engine read it, with word scores still raw, and the engine path that produced it. */
export interface RecognizedPage {
  result: OcrResult;
  enginePath: OcrEnginePath;
  /**
   * Raw character-weighted confidence (0..1) of Tesseract's reading of this page before any ONNX second reading, `null` when the page
   * held no words, detected text lines or uncovered ruled table (for example a blank scan back), or `undefined` when Tesseract did not
   * read the page.
   */
  tesseractQuality?: number | null;
  /**
   * Tesseract's chosen reading when the ONNX second reading replaced it in `result`, so callers that compare both engines of one
   * page do not run Tesseract again; left out when `result` is Tesseract's own reading.
   */
  tesseractResult?: OcrResult;
  /** True when `preferOnnx` was requested for this page and the ONNX helper was unavailable or failed, so Tesseract read it instead. */
  onnxDeclined?: boolean;
  /** True when the rotation-invariant ONNX text detector confirmed zero text boxes on a full-size page, allowing lazy OSD to exit early. */
  noTextDetected?: boolean;
  /** How the page was prepared for the reading that was kept. */
  preparation?: {
    binarized: boolean;
    unevenBackground: number;
    /** Engine runs the reading took: 1 for a page read whole, more for a page read in bands. */
    bands: number;
    /** Whether the decoded 8-bit grayscale source page was bitonal, when already inspected during preprocessing. */
    sourceBitonal?: boolean;
  };
}

export interface OcrRecognitionOptions {
  /** Page preparation steps; the default is OCR_PREPROCESS_STEPS. */
  steps?: OcrPreprocessSteps;
  /**
   * Which engine reads the page. Left out, a Korean page (`kor`, or `kor+eng`) is read by the ONNX engine in a sandboxed helper
   * (ocr-onnx-helper.ts) and every other page by Tesseract (an English page that Tesseract reads poorly gets a second reading by the
   * ONNX engine unless EASYCONVERT_OCR_ONNX_ENGLISH is off); when the ONNX engine cannot be used the page is read by Tesseract and
   * the result says so (`engineFallback`). `onnx` demands the ONNX engine and fails with OcrEngineUnavailableError without it;
   * `wasm`, `cli` and `neural` are the Tesseract paths (`cli` skips the WebAssembly engine and reads with the native tool; `neural`
   * is the Korean post-corrected Tesseract path) and never use the ONNX engine.
   */
  enginePath?: OcrEnginePath;
  /**
   * Whether to find the page's orientation and script first. Left out it runs when the `osd` data is
   * installed and is skipped, with the skip recorded, when it is not; `true` demands it and fails
   * with OcrEngineUnavailableError (503) when the data or engine is missing; `false` switches it off.
   */
  detectOrientation?: boolean;
  /**
   * Whether a page of plain text lines may be cut into bands that separate engine workers read side by side (see
   * ocr-bands.ts). On unless `false`; tests and measurements switch it off to read the same page whole.
   */
  parallelBands?: boolean;
  /**
   * Stops the page: checked before every stage that costs a reading, and given to the worker pool so that a reading
   * still waiting for a worker is dropped and a running one is interrupted. The signal's reason is thrown.
   */
  signal?: AbortSignal;
  /**
   * The page's gate for a second reading by the ONNX engine (see OcrRescueGate): the reading runs only when the document can afford
   * it and does not count against the page's own time limit. Left out, as for a single image, the reading is not limited.
   */
  rescue?: OcrRescueGate;
  /** Encoded image metadata already verified against input pixel limits by the caller. */
  precheckedHeader?: Metadata;
  /**
   * Read this page with the ONNX recognizer first when `enginePath` is unset, quietly falling back to Tesseract if the helper is
   * unavailable or fails (`recognizeRenderedPdfPages` sets this after earlier pages of an English scan scored below 0.6 in Tesseract).
   */
  preferOnnx?: boolean;
  /** Skip ONNX second-reading rescue (used by fast single-pass illustrated comic OCR; primary ONNX languages remain active). */
  skipOnnxRescue?: boolean;
}

export interface LanguageData {
  dir: string;
  gzip: boolean;
}


export interface RecognitionAttempt {
  imageBuffer: OcrImageInput;
  steps: OcrPreprocessSteps;
  /** Clockwise turn given to the page before it is prepared. */
  quarterTurn: OcrQuarterTurn;
  tesseractLang: string;
  languageData: LanguageData;
  enginePath?: OcrEnginePath;
  /** The language as the request named it, for messages. */
  language: string;
  parallelBands?: boolean;
  /** Reads the page with the ONNX engine, for the second reading of a page that Tesseract read poorly; absent when the request has none. */
  onnxSecondReading?: (knownHasInk?: boolean) => Promise<RecognizedPage | null>;
  /** When true, `onnxSecondReading` only fires on sparse single-line crops (not multi-line printed low-DPI banners such as `ja_b__dpi72`). */
  onnxSecondSingleLineOnly?: boolean;
  signal?: AbortSignal;
  precheckedHeader?: Metadata;
}

/**
 * Reads the page prepared with rescaling and levelling only, and looks for a better preparation only when that
 * reading calls for it: the page is unevenly lit (one threshold cannot separate its ink from its paper
 * everywhere, and the recognizer reads confident words from the lit part and nothing from the rest) or the
 * reading is poor. The alternatives are the page as submitted (enlarging blurred, noisy text can cost more than
 * it gains) and the page binarized (a hard threshold can destroy small or blurred strokes). An alternative is
 * kept only when it recognizes at least as much confident text as the reading so far, so a good page is never
 * read twice and a page that an alternative would only damage keeps its first reading.
 */
export function tesseractPageQuality(entry: {
  page: RecognizedPage;
  prepared: OcrPreprocessResult;
  uncoveredRuledTable: boolean;
}): number | null {
  const hasContent =
    entry.page.result.wordCount > 0 || entry.prepared.lineHeightPx !== null || entry.uncoveredRuledTable;
  return hasContent ? readingQuality(entry.page.result) : null;
}

const SINGLE_LINE_RESCUE_MAX_TESS_CHARS = 12;
const SINGLE_LINE_RESCUE_MIN_LINE_HEIGHT_SHARE = 0.25;

export function allowsSingleLineOnlyRescue(entry: { page: RecognizedPage; prepared: OcrPreprocessResult }): boolean {
  const compactChars = entry.page.result.text.replace(/\s+/g, '').length;
  if (compactChars > SINGLE_LINE_RESCUE_MAX_TESS_CHARS) return false;
  const lineH = entry.prepared.lineHeightPx;
  const sourceH = entry.prepared.geometry.sourceHeight;
  if (lineH !== null && sourceH > 0 && lineH < sourceH * SINGLE_LINE_RESCUE_MIN_LINE_HEIGHT_SHARE) {
    return false;
  }
  return true;
}

export interface AttemptOnnxPlan {
  primary: OnnxRecognizer | null;
  switchedEnglish: boolean;
  second: OnnxRecognizer | null;
  /** True when `second` is a single-line-only rescue (e.g. `jpn` handwriting crop) that must not fire on multi-line printed banners. */
  secondSingleLineOnly: boolean;
}

export function isWideSingleLineHeader(header: Metadata, quarterTurn: OcrQuarterTurn): boolean {
  const rawW = header.width ?? 0;
  const rawH = header.height ?? 0;
  if (rawW <= 0 || rawH <= 0) return false;
  const exifSwapped = header.orientation !== undefined && header.orientation >= 5;
  const turnSwapped = quarterTurn === 90 || quarterTurn === 270;
  const swapped = exifSwapped !== turnSwapped;
  const w = swapped ? rawH : rawW;
  const h = swapped ? rawW : rawH;
  return h <= ONNX_WHOLE_STRIP_RESCUE_MAX_HEIGHT_PX && w >= h * ONNX_WHOLE_STRIP_RESCUE_MIN_ASPECT;
}

export function resolveAttemptOnnxPlan(
  tesseractLang: string,
  enginePath: OcrEnginePath | undefined,
  preferOnnx: boolean | undefined,
  failedRecognizers: ReadonlySet<OnnxRecognizer>,
  options?: { isWideSingleLine?: boolean; skipOnnxRescue?: boolean }
): AttemptOnnxPlan {
  const langs = tesseractLang.split('+').filter(Boolean);
  const primaryCandidate = onnxPrimaryRecognizer(langs);
  const baseSecond = onnxSecondReadingRecognizer(langs);
  const singleLineSecond =
    baseSecond === null && options?.isWideSingleLine === true
      ? onnxSingleLineSecondReadingRecognizer(langs)
      : null;
  const secondCandidate = baseSecond ?? singleLineSecond;
  const secondAvailable =
    secondCandidate !== null &&
    !failedRecognizers.has(secondCandidate) &&
    (secondCandidate === 'eng' || onnxOcrUnavailableReason(undefined, secondCandidate) === null);
  const switchedEnglish =
    enginePath === undefined &&
    preferOnnx === true &&
    baseSecond !== null &&
    secondAvailable &&
    onnxEnglishSecondReadingOn();
  const second =
    enginePath === undefined &&
    options?.skipOnnxRescue !== true &&
    secondAvailable &&
    onnxEnglishSecondReadingOn()
      ? secondCandidate
      : null;

  let primary: OnnxRecognizer | null = null;
  if (enginePath === 'onnx') {
    primary = primaryCandidate ?? secondCandidate ?? 'kor';
  } else if (switchedEnglish) {
    primary = secondCandidate;
  } else if (enginePath === undefined && primaryCandidate !== null) {
    // Korean always enters the ONNX path (recording fallback if unavailable); optional script models run when installed.
    if (primaryCandidate === 'kor' || onnxOcrUnavailableReason(undefined, primaryCandidate) === null) {
      primary = primaryCandidate;
    }
  }
  if (primary !== null && failedRecognizers.has(primary)) {
    primary = null;
  }
  return { primary, switchedEnglish, second, secondSingleLineOnly: second !== null && singleLineSecond !== null };
}

export function resolveScriptSwitch(
  requested: { auto: boolean },
  requestedLanguage: string,
  orientation: OcrOrientation
): { switchTo: string | null; scriptData: LanguageData | undefined } {
  const scriptLanguage = requested.auto ? languageForScript(orientation) : null;
  if (scriptLanguage === null || scriptLanguage === requestedLanguage) {
    return { switchTo: null, scriptData: undefined };
  }
  const scriptData = locateLanguageData(scriptLanguage);
  if (scriptData) return { switchTo: scriptLanguage, scriptData };
  const onnxRec = onnxPrimaryRecognizer([scriptLanguage]);
  if (onnxRec !== null && onnxOcrUnavailableReason(undefined, onnxRec) === null) {
    return { switchTo: scriptLanguage, scriptData: undefined };
  }
  return { switchTo: null, scriptData: undefined };
}

const SIDEWAYS_LINE_MIN_ANGLE_DEGREES = 45;
const UPSIDE_DOWN_LINE_MIN_ANGLE_DEGREES = 135;
const SIDEWAYS_PAGE_MIN_LINE_SHARE = 0.5;
const SIDEWAYS_PAGE_MIN_LINES = 2;
const KOREAN_VERTICAL_BOX_ASPECT_RATIO = 1.3;

/**
 * True when an ONNX Korean reading produced mostly tall vertical boxes (`height > 1.3 * width`) with poor
 * confidence (`< 0.70`), indicating an upright vertical-Korean (tategaki) page rather than normal horizontal text.
 */
export function isLowQualityVerticalKoreanOnnx(page: RecognizedPage, tesseractLang: string): boolean {
  if (page.enginePath !== 'onnx') return false;
  const langs = tesseractLang.split('+').filter(Boolean);
  if (!koreanOnnxLanguages(langs)) return false;
  if (readingQuality(page.result) >= KOREAN_VERTICAL_FALLBACK_MAX_QUALITY) return false;
  const blocks = page.result.lineBlocks ?? [];
  if (blocks.length < SIDEWAYS_PAGE_MIN_LINES) return false;
  let verticalCount = 0;
  for (const block of blocks) {
    if (block.bbox.height > block.bbox.width * KOREAN_VERTICAL_BOX_ASPECT_RATIO) verticalCount++;
  }
  return verticalCount / blocks.length >= SIDEWAYS_PAGE_MIN_LINE_SHARE;
}

/**
 * True when a non-vertical language reading consists mostly of sideways-rotated line blocks
 * (for example, ONNX vertical crop rotation reading a 90-degree scanned page column-by-column in reverse order).
 */
export function isPredominantlySideways(result: OcrResult, tesseractLang: string): boolean {
  if (tesseractLang.split('+').some((lang) => lang.endsWith('_vert'))) return false;
  const blocks = result.lineBlocks ?? [];
  if (blocks.length < SIDEWAYS_PAGE_MIN_LINES) return false;
  let sidewaysCount = 0;
  for (const block of blocks) {
    if (typeof block.angleDegrees === 'number' && Math.abs(block.angleDegrees) >= SIDEWAYS_LINE_MIN_ANGLE_DEGREES) {
      sidewaysCount++;
    }
  }
  return sidewaysCount / blocks.length >= SIDEWAYS_PAGE_MIN_LINE_SHARE;
}

function lineAngleToQuarterTurn(angleDegrees: number | undefined): OcrQuarterTurn {
  if (typeof angleDegrees !== 'number' || !Number.isFinite(angleDegrees)) return 0;
  if (Math.abs(angleDegrees) < SIDEWAYS_LINE_MIN_ANGLE_DEGREES) return 0;
  if (angleDegrees >= UPSIDE_DOWN_LINE_MIN_ANGLE_DEGREES || angleDegrees <= -UPSIDE_DOWN_LINE_MIN_ANGLE_DEGREES) {
    return 180;
  }
  return angleDegrees > 0 ? 270 : 90;
}

/**
 * Infers the dominant clockwise quarter turn (90, 180, or 270) needed to bring a predominantly
 * rotated OCR result upright from its line block angles, or `null` when lines are upright,
 * belong to a vertical script (`*_vert`), or do not agree on a dominant rotated quadrant.
 */
export function inferDominantQuarterTurn(
  result: OcrResult,
  tesseractLang: string
): Exclude<OcrQuarterTurn, 0> | null {
  if (tesseractLang.split('+').some((lang) => lang.endsWith('_vert'))) return null;
  const blocks = result.lineBlocks ?? [];
  if (blocks.length < SIDEWAYS_PAGE_MIN_LINES) return null;
  let votes90 = 0;
  let votes180 = 0;
  let votes270 = 0;
  for (const block of blocks) {
    const turn = lineAngleToQuarterTurn(block.angleDegrees);
    if (turn === 90) votes90++;
    else if (turn === 180) votes180++;
    else if (turn === 270) votes270++;
  }
  const threshold = blocks.length * SIDEWAYS_PAGE_MIN_LINE_SHARE;
  if (votes180 >= threshold && votes180 > votes90 && votes180 > votes270) return 180;
  if (votes90 >= threshold && votes90 > votes180 && votes90 > votes270) return 90;
  if (votes270 >= threshold && votes270 > votes180 && votes270 > votes90) return 270;
  return null;
}

/** True when the rotation-invariant ONNX detector found zero text boxes on a full-size page (not a small crop). */
export function isConfirmedEmptyOnnxReading(page: RecognizedPage | null): boolean {
  return (
    page !== null &&
    (page.result.lineBlocks ?? []).length === 0 &&
    (page.result.imageHeight ?? Infinity) > OCR_SMALL_CROP_MAX_HEIGHT_PX
  );
}

/** How well a page was read, 0..1: the mean raw word score weighted by characters; 0 when no word was read. */
export function readingQuality(result: OcrResult): number {
  return characterWeightedConfidence(result.lineBlocks ?? []) ?? 0;
}

/**
 * Whether a page image holds any mark: some channel spans more than OCR_BLANK_IMAGE_MAX_SPREAD between its darkest and lightest pixel.
 * A blank scan or an empty rendered page is one flat colour with a little noise.
 */
export async function imageHasInk(image: OcrImageInput): Promise<boolean> {
  if (isRawGrayPage(image)) {
    return grayExceedsSpread(image.pixels, OCR_BLANK_IMAGE_MAX_SPREAD);
  }
  const { channels } = await sharp(image).stats();
  return channels.some((channel) => channel.max - channel.min > OCR_BLANK_IMAGE_MAX_SPREAD);
}

/** Whether a first reading is poor enough that the page may be turned or in another script. */
export function looksMisread(result: OcrResult): boolean {
  if (readingQuality(result) < OSD_SUSPECT_QUALITY) return true;
  return includesKoreanLanguage(result.language) && assessKoreanLayoutCoherence(result).fragmented;
}


const SCRIPT_LETTER_OR_DIGIT_CHAR = /[\p{L}\p{N}]/u;
const NOISE_PUNCTUATION_CHAR = /[|~^_`\\]/;
const STANDARD_PUNCTUATION_WEIGHT = 0.5;
const ONNX_RESCUE_QUALITY_SUPERIORITY_MARGIN = 0.15;
const ONNX_RESCUE_MIN_ALPHA_EVIDENCE = 1;

/**
 * Character-evidence score weighted by script letters and digits (discounting isolated OCR noise
 * punctuation `|~^_`\\` to 0 and ordinary punctuation to 0.5) so Tesseract cursive gibberish cannot
 * outscore clean PP-OCRv5 alphanumeric readings (policy decision 649).
 */
export function alphanumericReadingEvidence(result: OcrResult): number {
  const blocks = result.lineBlocks ?? [];
  const fallbackConf = result.confidence ?? 0;
  let evidence = 0;
  for (const block of blocks) {
    for (const word of block.words) {
      const conf = word.confidence ?? fallbackConf;
      if (!(conf > 0)) continue;
      let weight = 0;
      for (const ch of word.text) {
        if (SCRIPT_LETTER_OR_DIGIT_CHAR.test(ch)) weight += 1;
        else if (!NOISE_PUNCTUATION_CHAR.test(ch) && ch.trim() !== '') weight += STANDARD_PUNCTUATION_WEIGHT;
      }
      evidence += conf * weight;
    }
  }
  return evidence;
}

function isSidewaysOnnxResult(result: OcrResult): boolean {
  const blocks = result.lineBlocks ?? [];
  if (blocks.length === 0) return false;
  let sideways = 0;
  for (const block of blocks) {
    if (typeof block.angleDegrees === 'number' && Math.abs(block.angleDegrees) >= SIDEWAYS_LINE_MIN_ANGLE_DEGREES) {
      sideways++;
    }
  }
  return sideways / blocks.length >= SIDEWAYS_PAGE_MIN_LINE_SHARE;
}

/**
 * Chooses between an ONNX rescue reading and Tesseract's reading using alphanumeric-weighted evidence
 * plus a confidence-superiority tie-break when Tesseract fell below `OCR_ONNX_RESCUE_QUALITY` and ONNX
 * delivers a substantially higher-confidence upright reading (`>= tessQuality + 0.15 && >= 0.75`).
 */
export function selectBetterOnnxReading(onnx: RecognizedPage | null, tesseract: RecognizedPage): RecognizedPage | null {
  if (onnx === null) return null;
  const onnxEvidence = alphanumericReadingEvidence(onnx.result);
  const tessEvidence = alphanumericReadingEvidence(tesseract.result);
  if (onnxEvidence >= tessEvidence * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN && (onnxEvidence > 0 || tessEvidence === 0)) {
    return onnxEvidence > 0 || readingEvidence(onnx.result) >= readingEvidence(tesseract.result) * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN
      ? onnx
      : null;
  }
  const tessQuality = readingQuality(tesseract.result);
  const onnxQuality = readingQuality(onnx.result);
  if (
    !isSidewaysOnnxResult(onnx.result) &&
    tessQuality < OCR_ONNX_RESCUE_QUALITY &&
    onnxQuality >= OCR_ONNX_RESCUE_QUALITY &&
    onnxQuality >= tessQuality + ONNX_RESCUE_QUALITY_SUPERIORITY_MARGIN &&
    onnxEvidence >= ONNX_RESCUE_MIN_ALPHA_EVIDENCE
  ) {
    return onnx;
  }
  return null;
}

/** Near-tied character evidence ratio below which a candidate cannot win on word-confidence tie-break. */
const OCR_ALTERNATIVE_TIE_EVIDENCE_RATIO = 0.98;
/** Minimum relative mean word-confidence gain required to break a near-tied character-evidence score. */
const OCR_ALTERNATIVE_TIE_MIN_CONF_GAIN = 1.15;

export function isBetterAlternativeCandidate(
  candidateEvidence: number,
  bestEvidence: number,
  candidateConfidence: number | null,
  bestConfidence: number | null
): boolean {
  if (candidateEvidence >= bestEvidence * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN) return true;
  if (
    bestEvidence > 0 &&
    candidateEvidence >= bestEvidence * OCR_ALTERNATIVE_TIE_EVIDENCE_RATIO &&
    candidateConfidence !== null &&
    bestConfidence !== null &&
    bestConfidence > 0 &&
    candidateConfidence >= bestConfidence * OCR_ALTERNATIVE_TIE_MIN_CONF_GAIN
  ) {
    return true;
  }
  return false;
}

/** How much of a page was read, and how well: confident characters recognized (see confidenceWeightedCharacters). */
export function readingEvidence(result: OcrResult): number {
  return result.unmergedEvidence ?? confidenceWeightedCharacters(result.lineBlocks ?? []);
}
