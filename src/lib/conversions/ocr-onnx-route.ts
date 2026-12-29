import type { OnnxRecognizer } from './ocr-onnx';
import type { OnnxOcrFailedError, OnnxOcrUnavailableError } from './ocr-onnx-helper';
import type { OcrEngineFallback } from './ocr-pdf-combiner';
import { createLogger } from '../logger';

const log = createLogger('conversions/ocr-onnx-route');

/**
 * Which pages the ONNX engine reads, and how a page it did not read is reported. By default it reads a request that names Korean and
 * at most English beside it with the Korean PP-OCRv5 recognizer (Hangul, Latin letters, digits and punctuation); a request that names
 * another language (`kor+jpn`, `kor+deu`) needs that language's own data and stays with Tesseract, as every page of a language without
 * Korean does. English alone is read by Tesseract first and gets the English recognizer as the second reading of a page that Tesseract
 * read poorly (policy decision 302), or directly for the remaining pages once a contiguous window of text-bearing pages scores below 0.6
 * in Tesseract (policy decision 395).
 */

const ONNX_LANGUAGES: ReadonlySet<string> = new Set(['kor', 'eng']);
// Japanese (`jpn`) stays excluded from ONNX primary and rescue because Chinese-first `ch_PP-OCRv5_rec_mobile`
// regressed degraded printed `ja_b` (`dpi72`: 4.32% -> 16.05%, `skew3`: 3.09% -> 3.70%, `shade`: 3.09% -> 5.56% on Lima VM; policy decision 649).
const CJK_ONNX_LANGUAGES: ReadonlySet<string> = new Set(['chi_sim', 'chi_tra']);
// Vietnamese (`vie`) stays on Tesseract primary because `ppocrv5_latin_dict.txt` lacks 51/69 stacked-diacritic Vietnamese characters while `tesseract-ocr-vie` is bundled (policy decision 647).
const LATIN_ONNX_LANGUAGES: ReadonlySet<string> = new Set([
  'deu', 'fra', 'spa', 'ita', 'por', 'nld', 'pol', 'ces', 'dan', 'fin',
  'hrv', 'hun', 'ind', 'msa', 'nor', 'ron', 'slk', 'swe', 'tur',
]);
const ARABIC_ONNX_LANGUAGES: ReadonlySet<string> = new Set(['ara', 'fas']);
const ESLAV_ONNX_LANGUAGES: ReadonlySet<string> = new Set(['rus', 'ukr', 'bul']);

/** Contiguous text-bearing pages scored by Tesseract before switching the rest of an English scan to the ONNX recognizer. */
export const OCR_DOCUMENT_ONNX_SWITCH_PAGES = 4;
/** Mean raw Tesseract score below which `OCR_DOCUMENT_ONNX_SWITCH_PAGES` contiguous text-bearing pages switch the document to ONNX. */
export const OCR_DOCUMENT_ONNX_SWITCH_QUALITY = 0.6;

/**
 * Whether `scores` (indexed in document page order: `0..1` for a page with text, `null` for a blank or non-text page, `undefined` for
 * a page still in flight) contains `OCR_DOCUMENT_ONNX_SWITCH_PAGES` contiguous text-bearing pages in a finished prefix whose mean
 * Tesseract score is strictly below `OCR_DOCUMENT_ONNX_SWITCH_QUALITY`. Stopping at the first `undefined` makes the verdict
 * independent of which concurrent page finishes first.
 */
export function shouldSwitchDocumentToOnnx(scores: ReadonlyArray<number | null | undefined>): boolean {
  const window: number[] = [];
  for (const score of scores) {
    if (score === undefined) break;
    if (score === null) continue;
    window.push(score);
    if (window.length > OCR_DOCUMENT_ONNX_SWITCH_PAGES) window.shift();
    if (window.length === OCR_DOCUMENT_ONNX_SWITCH_PAGES) {
      let sum = 0;
      for (const value of window) sum += value;
      if (sum / OCR_DOCUMENT_ONNX_SWITCH_PAGES < OCR_DOCUMENT_ONNX_SWITCH_QUALITY) return true;
    }
  }
  return false;
}

/** Whether a request's traineddata names (`kor`, `kor+eng`, `eng+kor`) are all ones the ONNX recognizer reads, with Korean among them. */
export function koreanOnnxLanguages(traineddata: readonly string[]): boolean {
  return traineddata.includes('kor') && traineddata.every((name) => ONNX_LANGUAGES.has(name));
}

function matchesScriptFamily(traineddata: readonly string[], primary: ReadonlySet<string>, allowEnglish: boolean): boolean {
  return (
    traineddata.some((name) => primary.has(name)) &&
    traineddata.every((name) => primary.has(name) || (allowEnglish && name === 'eng'))
  );
}

/**
 * Primary PP-OCRv5 recognizer for a request's traineddata list, or null when Tesseract owns the primary reading
 * (English alone stays on Tesseract with ONNX rescue/switch; cross-script mixes stay on Tesseract).
 */
export function onnxPrimaryRecognizer(traineddata: readonly string[]): OnnxRecognizer | null {
  if (traineddata.length === 0) return null;
  if (koreanOnnxLanguages(traineddata)) return 'kor';
  if (matchesScriptFamily(traineddata, CJK_ONNX_LANGUAGES, true)) return 'cjk';
  if (matchesScriptFamily(traineddata, LATIN_ONNX_LANGUAGES, true)) return 'latin';
  if (matchesScriptFamily(traineddata, ARABIC_ONNX_LANGUAGES, false)) return 'arabic';
  if (matchesScriptFamily(traineddata, ESLAV_ONNX_LANGUAGES, true)) return 'eslav';
  return null;
}

export { onnxRecognizerIsRtl } from './ocr-onnx';

/** Whether gap-based space recovery should run for `recognizer` (off for Chinese/Japanese scripts written without spaces). */
export function onnxRecognizerRecoverSpaces(recognizer: OnnxRecognizer): boolean {
  return recognizer !== 'cjk';
}

/**
 * The recognizer that gives the second reading of a page Tesseract read poorly (ruled tables, handwriting, or heavy noise),
 * or null when no compatible ONNX recognizer exists for the requested language set.
 * Japanese (`jpn`) remains excluded because real-engine Lima VM evaluation (policy decision 649) confirmed
 * `rec-cjk.onnx` regresses degraded printed `ja_b` (`dpi72`: 16.05%, `skew3`: 3.70%) and fragments `handwritten_ja_omz`.
 */
export function onnxSecondReadingRecognizer(traineddata: readonly string[]): OnnxRecognizer | null {
  if (traineddata.length === 0) return null;
  if (traineddata.length === 1 && traineddata[0] === 'eng') return 'eng';
  if (matchesScriptFamily(traineddata, LATIN_ONNX_LANGUAGES, true)) return 'latin';
  if (matchesScriptFamily(traineddata, ESLAV_ONNX_LANGUAGES, true)) return 'eslav';
  if (matchesScriptFamily(traineddata, ARABIC_ONNX_LANGUAGES, true)) return 'arabic';
  if (matchesScriptFamily(traineddata, CJK_ONNX_LANGUAGES, true)) return 'cjk';
  return null;
}

/**
 * Recognizer used for second-reading rescue strictly on wide single-line crops (`width >= 3 * height`, `height <= 512`),
 * keeping full-page printed Japanese scans (`ja_a`, `ja_b`) exclusively on Tesseract (policy decision 649) while rescuing
 * single-line Japanese handwriting crops such as `handwritten_ja_omz.png` via `rec-cjk.onnx` (policy decision 650).
 */
export function onnxSingleLineSecondReadingRecognizer(traineddata: readonly string[]): OnnxRecognizer | null {
  if (traineddata.length === 1 && traineddata[0] === 'jpn') return 'cjk';
  return null;
}

/**
 * Longest side of the detector input. 2000 pixels read the measurement set at 0.33% character error against 0.41% at 1280, and
 * took 906 MB against 660 MB at the peak (policy decision 230); the product takes the smaller memory.
 */
export const ONNX_PRODUCT_DETECTOR_MAX_SIDE = 1280;

const said = new Set<string>();

/** One line in the server log per reason, the first time a page is read by Tesseract because the ONNX engine could not be used. */
export function sayOnnxFallbackOnce(error: OnnxOcrUnavailableError | OnnxOcrFailedError): void {
  if (said.has(error.reason)) return;
  said.add(error.reason);
  log.warn(`[ocr] Pages are read by Tesseract because the ONNX engine is not usable (${error.reason}): ${error.message}`);
}

/**
 * The fallback a result reports when the ONNX engine did not read the page (`onnx`) and the Tesseract reading itself fell back from the
 * WebAssembly engine to the native tool (`tesseract`): the later one, with the earlier one under `previous`, so that neither is lost.
 */
export function chainEngineFallbacks(onnx: OcrEngineFallback | undefined, tesseract: OcrEngineFallback | undefined): OcrEngineFallback | undefined {
  if (onnx && tesseract) return { ...tesseract, previous: onnx };
  return tesseract ?? onnx;
}
