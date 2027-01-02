import fs from 'node:fs';
import type { DecodedLine, OnnxRuntime, OrtSession, RotatedBox } from './ocr-onnx';

/**
 * Clean-room selective English cursive handwriting rescue using the lazy-loaded Kraken PP-OCRv6 small HTR model
 * (`rec-htr.onnx`, 12.37 MB FP32 CTC ONNX, Apache-2.0) and its character codec (`dict-htr.json`).
 *
 * Provenance & Attribution:
 * - Original weights: Benjamin Kiessling, ALMAnaCH / Inria Paris, "PP-OCRv6 (small) multilingual handwritten and
 *   printed text recognition model" (Apache-2.0, Zenodo 21788405, `mittagessen/kraken` tag 7.3).
 * - Pinned ONNX export: `Magn1mf/pp-ocrv6-small-htr-onnx` commit `a1407c6f95a480177421d289d9d17df4f2e44d18`
 *   (`htr-small-fp32.onnx`, standard ONNX opset 17, 0 custom ops, 0 external data; `codec.json`).
 *
 * Design invariants (policy decision 651):
 * - Zero overhead (`0 ms`, `0 MB` idle RSS) on printed, scene, dark-mode, curved, and table pages: `rec-htr.onnx` is
 *   never loaded unless an English ONNX page passes the neutral light-paper page guard AND has at least one eligible
 *   horizontal non-warped line whose Pass-1 `rec-eng.onnx` confidence is strictly below `HTR_SUSPECT_CONFIDENCE` (0.80).
 * - Optional on disk: missing `rec-htr.onnx` or `dict-htr.json` returns `null` silently with zero error.
 * - Latin-only CTC class mask (`Uint8Array` + precomputed allowed-class index table) masks out non-Latin scripts
 *   (Hebrew, Arabic, Cyrillic, Greek, CJK, etc.) in Kraken's 1,623-class multilingual codec when reading English so
 *   foreign-script character leakage can never occur.
 * - Strict anti-regression accept guard keeps an HTR decoding only when it produces clean non-empty alphanumeric text
 *   with strictly better confidence or spacing quality than Pass-1 `rec-eng.onnx`.
 */

export const ONNX_OCR_HTR_FILE = 'rec-htr.onnx';
export const ONNX_OCR_HTR_DICT_FILE = 'dict-htr.json';

/** Fixed input height expected by Kraken PP-OCRv6 small HTR (`[1, 3, 96, width]`). */
export const HTR_INPUT_HEIGHT = 96;
/** White side margin (pixels, `0.0` after inversion) added to each end of an HTR strip. */
export const HTR_SIDE_PADDING_PX = 16;
/** Minimum and maximum unpadded strip content widths fed into `rec-htr.onnx`. */
export const HTR_MIN_CONTENT_WIDTH = 16;
export const HTR_MAX_CONTENT_WIDTH = 2048;
/** Aligns total padded strip width to 64 px (exact `0.0` right padding) for SIMD conv alignment and ORT CPU arena reuse. */
export const HTR_WIDTH_ALIGN_PX = 64;
/** Caps `rec-htr.onnx` intra-op threads at 2: pinned `rec-htr.onnx` has static batch=1 BiLSTM, where >=4 threads thrash sync barriers. */
export const HTR_MAX_INTRA_OP_THREADS = 2;
/** Pass-1 `rec-eng.onnx` confidence ceiling below which an eligible line triggers selective HTR rescue. */
export const HTR_SUSPECT_CONFIDENCE = 0.8;
/** Minimum horizontal box geometry to skip tiny noise specks and isolated single-character boxes. */
export const HTR_MIN_BOX_WIDTH_PX = 36;
export const HTR_MIN_BOX_HEIGHT_PX = 10;
export const HTR_MIN_BOX_ASPECT = 1.4;
/** Upper bound on lines rescued with HTR per page to keep worst-case latency bounded. */
export const HTR_MAX_LINES_PER_PAGE = 96;
/** Minimum HTR mean confidence required to accept a replacement decoding. */
export const HTR_MIN_ACCEPT_CONFIDENCE = 0.72;
/** Minimum confidence gain over Pass-1 `rec-eng.onnx` for normal replacement. */
export const HTR_MIN_CONFIDENCE_GAIN = 0.05;
/** Minimum HTR confidence when rescuing a spaceless Pass-1 cursive string into properly spaced English words. */
export const HTR_SPACING_RESCUE_MIN_CONFIDENCE = 0.8;
/** Maximum allowed codec classes and JSON file bytes (fail-closed parser limits). */
const HTR_MAX_CODEC_BYTES = 512 * 1024;
const HTR_MAX_CLASSES = 65_536;

/** Neutral light-paper page guard thresholds (verified empirically across cursive, printed, dark, and outdoor scene fixtures). */
const PAPER_SAMPLE_BUDGET = 4096;
const PAPER_MIN_MEDIAN_LUMINANCE = 160;
const PAPER_BRIGHT_LUMINANCE = 150;
const PAPER_NEUTRAL_MAX_CHROMA = 45;
const PAPER_MIN_BRIGHT_NEUTRAL_SHARE = 0.72;
const PAPER_VIVID_CHROMA = 60;
const PAPER_MAX_VIVID_SHARE = 0.08;

/** Common English typographic punctuation & currency symbols permitted alongside printable ASCII `0x20..0x7e`. */
const ENGLISH_EXTRA_TYPOGRAPHIC_CHARS = new Set([
  '\u00a2', // ¢
  '\u00a3', // £
  '\u00b0', // °
  '\u2013', // –
  '\u2014', // —
  '\u2018', // ‘
  '\u2019', // ’
  '\u201c', // “
  '\u201d', // ”
  '\u2026', // …
  '\u20ac', // €
]);

/** Common European Latin typographic punctuation & currency symbols permitted alongside ASCII + Latin Extended. */
const EUROPEAN_EXTRA_PUNCTUATION_CHARS = new Set([
  ...ENGLISH_EXTRA_TYPOGRAPHIC_CHARS,
  '\u00a1', // ¡
  '\u00a7', // §
  '\u00ab', // «
  '\u00bb', // »
  '\u00bf', // ¿
  '\u201e', // „
  '\u2116', // №
]);

const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const ENGLISH_LANGUAGE_RE = /(?:^|\+)(?:eng|en)(?:\+|$)/i;

export interface HtrCodec {
  blankIndex: number;
  classes: number;
  /** Length `classes`; `idToChar[blankIndex] === ''`. */
  idToChar: readonly string[];
  /** Length `classes`; `1` for blank + allowed ASCII/English punctuation classes, `0` otherwise. */
  latinMask: Uint8Array;
  /** Compact precomputed list of class IDs where `latinMask[c] === 1` for fast CTC decoding. */
  latinAllowedClasses: Int32Array;
  /** Length `classes`; `1` for blank + ASCII + Latin-1 Supplement / Latin Extended-A/B (`U+00C0..U+024F`) + European punctuation. */
  latinExtendedMask: Uint8Array;
  /** Compact precomputed list of class IDs where `latinExtendedMask[c] === 1` for European Latin HTR decoding. */
  latinExtendedAllowedClasses: Int32Array;
}

export interface LoadedHtrRecognizer {
  session: OrtSession;
  codec: HtrCodec;
}

/**
 * Returns true when `ch` is an allowed English/ASCII printable character (or common English typographic punctuation)
 * for Kraken HTR Latin-only CTC class masking. Excludes Hebrew, Arabic, Cyrillic, Greek, CJK, and foreign diacritics.
 */
export function isAllowedEnglishHtrChar(ch: string): boolean {
  if (ch.length !== 1) return false;
  const code = ch.charCodeAt(0);
  if (code >= 0x20 && code <= 0x7e) return true;
  return ENGLISH_EXTRA_TYPOGRAPHIC_CHARS.has(ch);
}

/**
 * Returns true when `ch` is an allowed European Latin printable character (`U+0020..U+007E`, `U+00C0..U+024F`,
 * or common European typographic punctuation) for Kraken HTR European Latin (`fra`, `deu`, `spa`, `ita`, `por`, etc.)
 * CTC class masking. Excludes Hebrew, Arabic, Cyrillic, Greek, and CJK classes.
 */
export function isAllowedLatinExtendedHtrChar(ch: string): boolean {
  if (ch.length !== 1) return false;
  const code = ch.charCodeAt(0);
  if ((code >= 0x20 && code <= 0x7e) || (code >= 0x00c0 && code <= 0x024f)) return true;
  return EUROPEAN_EXTRA_PUNCTUATION_CHARS.has(ch);
}

function buildHtrClassMask(
  idToChar: readonly string[],
  blankIndex: number,
  allowChar: (ch: string) => boolean
): Uint8Array {
  const mask = new Uint8Array(idToChar.length);
  if (blankIndex >= 0 && blankIndex < mask.length) mask[blankIndex] = 1;
  for (let i = 0; i < idToChar.length; i++) {
    if (i !== blankIndex && allowChar(idToChar[i])) mask[i] = 1;
  }
  return mask;
}

/**
 * Builds a `Uint8Array` allowed-class mask of length `classes` keeping ONLY the CTC blank token and printable
 * ASCII / common English punctuation classes from `idToChar`.
 */
export function buildLatinHtrClassMask(idToChar: readonly string[], blankIndex: number): Uint8Array {
  return buildHtrClassMask(idToChar, blankIndex, isAllowedEnglishHtrChar);
}

/**
 * Builds a `Uint8Array` allowed-class mask of length `classes` keeping the CTC blank token, printable ASCII,
 * Latin Extended (`U+00C0..U+024F`), and common European punctuation classes from `idToChar`.
 */
export function buildLatinExtendedHtrClassMask(idToChar: readonly string[], blankIndex: number): Uint8Array {
  return buildHtrClassMask(idToChar, blankIndex, isAllowedLatinExtendedHtrChar);
}

function collectAllowedClasses(mask: Uint8Array): Int32Array {
  let count = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) count++;
  const list = new Int32Array(count);
  let pos = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== 0) list[pos++] = i;
  }
  return list;
}

/**
 * Parses and validates a Kraken `codec.json` (`dict-htr.json`) payload fail-closed.
 * Returns `null` if the payload exceeds bounds or violates the expected schema.
 */
export function parseHtrCodecJson(raw: string): HtrCodec | null {
  if (raw.length === 0 || raw.length > HTR_MAX_CODEC_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const classes = obj.classes;
  const blankIndex = obj.brancoIndice ?? 0;
  const chars = obj.caracteres;
  if (
    typeof classes !== 'number' ||
    !Number.isInteger(classes) ||
    classes < 2 ||
    classes > HTR_MAX_CLASSES
  ) {
    return null;
  }
  if (typeof blankIndex !== 'number' || !Number.isInteger(blankIndex) || blankIndex < 0 || blankIndex >= classes) {
    return null;
  }
  if (typeof chars !== 'object' || chars === null || Array.isArray(chars)) return null;

  const idToChar = new Array<string>(classes).fill('');
  for (const [ch, rawId] of Object.entries(chars as Record<string, unknown>)) {
    if (typeof rawId !== 'number' || !Number.isInteger(rawId)) continue;
    if (rawId < 0 || rawId >= classes || rawId === blankIndex) continue;
    if (ch.length === 1) idToChar[rawId] = ch;
  }
  const latinMask = buildLatinHtrClassMask(idToChar, blankIndex);
  const latinAllowedClasses = collectAllowedClasses(latinMask);
  const latinExtendedMask = buildLatinExtendedHtrClassMask(idToChar, blankIndex);
  const latinExtendedAllowedClasses = collectAllowedClasses(latinExtendedMask);
  return { blankIndex, classes, idToChar, latinMask, latinAllowedClasses, latinExtendedMask, latinExtendedAllowedClasses };
}

/** Loads `dict-htr.json` from disk with strict byte cap; returns `null` if unreadable or malformed. */
export function loadHtrCodecFile(filePath: string): HtrCodec | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > HTR_MAX_CODEC_BYTES) return null;
    return parseHtrCodecJson(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Neutral light-paper page guard: returns true only for bright, low-chroma document/letter/notebook paper pages,
 * rejecting dark-mode screens and colorful outdoor scene signs (`curved_en_img623.jpg`, `perspective_en_img10.jpg`).
 */
export function isNeutralLightPaperPage(rgb: Uint8Array, width: number, height: number, channels: 1 | 3 = 3): boolean {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgb.length < pixelCount * channels) return false;
  const stride = Math.max(1, Math.floor(pixelCount / PAPER_SAMPLE_BUDGET));
  const lums: number[] = [];
  let sampled = 0;
  let brightNeutral = 0;
  let vivid = 0;
  if (channels === 1) {
    for (let i = 0; i < pixelCount; i += stride) {
      const lum = rgb[i];
      lums.push(lum);
      if (lum >= PAPER_BRIGHT_LUMINANCE) brightNeutral++;
      sampled++;
    }
  } else {
    for (let i = 0; i < pixelCount; i += stride) {
      const p = i * 3;
      const r = rgb[p];
      const g = rgb[p + 1];
      const b = rgb[p + 2];
      const lum = (r + (g << 1) + b) >>> 2;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const chroma = maxC - minC;
      lums.push(lum);
      if (lum >= PAPER_BRIGHT_LUMINANCE && chroma <= PAPER_NEUTRAL_MAX_CHROMA) brightNeutral++;
      if (chroma > PAPER_VIVID_CHROMA) vivid++;
      sampled++;
    }
  }
  if (sampled === 0) return false;
  lums.sort((a, b) => a - b);
  const medianLum = lums[lums.length >> 1];
  return (
    medianLum >= PAPER_MIN_MEDIAN_LUMINANCE &&
    brightNeutral >= sampled * PAPER_MIN_BRIGHT_NEUTRAL_SHARE &&
    vivid <= sampled * PAPER_MAX_VIVID_SHARE
  );
}

/**
 * Whether a single detected box + Pass-1 `rec-eng.onnx` decoding qualifies for selective cursive HTR rescue.
 * Skips vertical boxes, polar arcs, perspective quads, curved lines, tiny specks, and already-confident lines (>= 0.80).
 */
export function isEligibleLineForHtr(
  box: Omit<RotatedBox, 'score'>,
  line: DecodedLine,
  allowVertical: boolean
): boolean {
  if (allowVertical) return false;
  if (box.arc !== undefined || box.quad !== undefined || box.curve !== undefined) return false;
  if (box.width < HTR_MIN_BOX_WIDTH_PX || box.height < HTR_MIN_BOX_HEIGHT_PX) return false;
  if (box.width < box.height * HTR_MIN_BOX_ASPECT) return false;
  return line.confidence < HTR_SUSPECT_CONFIDENCE;
}

/** Collects indices of lines eligible for selective HTR rescue, bounded by `maxLines`. */
export function collectHtrCandidateIndices(
  boxes: readonly RotatedBox[],
  allowVerticals: readonly boolean[],
  lines: ReadonlyMap<number, DecodedLine>,
  maxLines: number = HTR_MAX_LINES_PER_PAGE
): number[] {
  const candidates: number[] = [];
  for (let i = 0; i < boxes.length && candidates.length < maxLines; i++) {
    const line = lines.get(i);
    if (line && isEligibleLineForHtr(boxes[i], line, allowVerticals[i] === true)) {
      candidates.push(i);
    }
  }
  return candidates;
}

export interface HtrCropInput {
  data: Float32Array;
  totalWidth: number;
  contentWidth: number;
  padPx: number;
}

/**
 * Crops one horizontal rotated box directly from page RGB at Kraken's native `96 px` height with `16 px` white
 * side margins (`0.0` after inversion), bilinear sampling, and inverted `[0, 1]` normalization (`cropMax - v/255`
 * so slightly aged cream/sepia paper aligns seamlessly with the `0.0` side margins).
 */
export function cropLineForHtr(
  rgb: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  box: Omit<RotatedBox, 'score'>,
  channels: 1 | 3 = 3
): HtrCropInput {
  const contentWidth = Math.min(
    HTR_MAX_CONTENT_WIDTH,
    Math.max(HTR_MIN_CONTENT_WIDTH, Math.ceil((HTR_INPUT_HEIGHT * box.width) / Math.max(1, box.height)))
  );
  const padPx = HTR_SIDE_PADDING_PX;
  const minTotalWidth = contentWidth + 2 * padPx;
  const totalWidth = Math.ceil(minTotalWidth / HTR_WIDTH_ALIGN_PX) * HTR_WIDTH_ALIGN_PX;
  const plane = HTR_INPUT_HEIGHT * totalWidth;
  // Zero-initialized: left margin `[0, padPx)` and right margin `[padPx + contentWidth, totalWidth)` stay at exact `0.0` (inverted white).
  const data = new Float32Array(3 * plane);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const maxX = imageWidth - 1;
  const maxY = imageHeight - 1;
  const stepX = box.width / contentWidth;
  const stepUx = stepX * cos;
  const stepUy = stepX * sin;
  const lx0 = (0.5 / contentWidth - 0.5) * box.width;
  const baseX = box.cx + lx0 * cos - 0.5;
  const baseY = box.cy + lx0 * sin - 0.5;
  const inv255 = 1 / 255;

  let maxVal = 0;
  for (let v = 0; v < HTR_INPUT_HEIGHT; v++) {
    const ly = ((v + 0.5) / HTR_INPUT_HEIGHT - 0.5) * box.height;
    let rawSx = baseX - ly * sin;
    let rawSy = baseY + ly * cos;
    const rowDst = v * totalWidth + padPx;
    for (let u = 0; u < contentWidth; u++) {
      let sx = rawSx;
      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      let sy = rawSy;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const dst = rowDst + u;
      if (channels === 1) {
        const row0 = y0 * imageWidth;
        const row1 = y1 * imageWidth;
        const gray = (rgb[row0 + x0] * w00 + rgb[row0 + x1] * w10 + rgb[row1 + x0] * w01 + rgb[row1 + x1] * w11) * inv255;
        data[dst] = gray;
        data[plane + dst] = gray;
        data[2 * plane + dst] = gray;
        if (gray > maxVal) maxVal = gray;
      } else {
        const i00 = (y0 * imageWidth + x0) * 3;
        const i10 = (y0 * imageWidth + x1) * 3;
        const i01 = (y1 * imageWidth + x0) * 3;
        const i11 = (y1 * imageWidth + x1) * 3;

        const r = (rgb[i00] * w00 + rgb[i10] * w10 + rgb[i01] * w01 + rgb[i11] * w11) * inv255;
        const g = (rgb[i00 + 1] * w00 + rgb[i10 + 1] * w10 + rgb[i01 + 1] * w01 + rgb[i11 + 1] * w11) * inv255;
        const b = (rgb[i00 + 2] * w00 + rgb[i10 + 2] * w10 + rgb[i01 + 2] * w01 + rgb[i11 + 2] * w11) * inv255;

        data[dst] = r;
        data[plane + dst] = g;
        data[2 * plane + dst] = b;
        if (r > maxVal) maxVal = r;
        if (g > maxVal) maxVal = g;
        if (b > maxVal) maxVal = b;
      }
      rawSx += stepUx;
      rawSy += stepUy;
    }
  }
  const paperMax = Math.max(0.5, maxVal);
  for (let c = 0; c < 3; c++) {
    const chBase = c * plane;
    for (let v = 0; v < HTR_INPUT_HEIGHT; v++) {
      const start = chBase + v * totalWidth + padPx;
      const end = start + contentWidth;
      for (let idx = start; idx < end; idx++) {
        const inverted = paperMax - data[idx];
        data[idx] = inverted > 0 ? inverted : 0;
      }
    }
  }
  return { data, totalWidth, contentWidth, padPx };
}

export interface DecodeHtrCtcOptions {
  /** Allowed-class mask (`Uint8Array` of length `classes`). Defaults to `codec.latinMask`. */
  allowedMask?: Uint8Array;
  /** Precomputed list of allowed class IDs matching `allowedMask` (optional fast path). */
  allowedClasses?: Int32Array;
  /** Unpadded content width (px) for accurate word-box coordinate mapping. */
  contentWidth?: number;
  /** Left white padding width (px) included in the model input. */
  padPx?: number;
  /** Full padded tensor width (px), including any right alignment padding (`totalWidth >= contentWidth + 2 * padPx`). */
  totalWidth?: number;
}

/**
 * Greedy CTC decode for Kraken `[1, classes, steps]` channel-first softmax outputs with optional Latin-only class
 * masking and padding-compensated step coordinates so `buildLineBlock` preserves accurate word bounding boxes.
 */
export function decodeHtrCtc(
  probabilities: ArrayLike<number>,
  classes: number,
  steps: number,
  codec: HtrCodec,
  options: DecodeHtrCtcOptions = {}
): DecodedLine {
  const blank = codec.blankIndex;
  const mask = options.allowedMask ?? codec.latinMask;
  const allowed =
    options.allowedClasses ?? (mask === codec.latinMask ? codec.latinAllowedClasses : collectAllowedClasses(mask));
  const contentWidth = options.contentWidth ?? steps;
  const padPx = options.padPx ?? 0;
  const totalWidth = Math.max(contentWidth + 2 * padPx, options.totalWidth ?? contentWidth + 2 * padPx);
  const contentSteps = Math.max(1, padPx > 0 || totalWidth > contentWidth ? Math.round((steps * contentWidth) / Math.max(1, totalWidth)) : steps);

  const chars: DecodedLine['chars'] = [];
  let previous = blank;
  let probSum = 0;
  for (let t = 0; t < steps; t++) {
    const blankProb = probabilities[blank * steps + t];
    let best = blank;
    let bestValue = blankProb;
    if (blankProb <= 0.5) {
      for (let k = 0; k < allowed.length; k++) {
        const cls = allowed[k];
        if (cls === blank || cls >= classes) continue;
        const val = probabilities[cls * steps + t];
        if (val > bestValue) {
          bestValue = val;
          best = cls;
          if (bestValue > 0.5) break;
        }
      }
    }
    if (best !== blank && best !== previous) {
      const ch = codec.idToChar[best] ?? '';
      if (ch.length > 0) {
        const xTotal = ((t + 0.5) / Math.max(1, steps)) * totalWidth;
        const frac = Math.max(0, Math.min(1, (xTotal - padPx) / Math.max(1, contentWidth)));
        const mappedStep = Math.max(0, Math.min(contentSteps - 1, Math.floor(frac * contentSteps)));
        chars.push({ char: ch, step: mappedStep, probability: bestValue });
        probSum += bestValue;
      }
    }
    previous = best;
  }
  // Trim leading/trailing spaces emitted inside side margins so word boxes stay tight.
  while (chars.length > 0 && chars[0].char === ' ') {
    probSum -= chars[0].probability;
    chars.shift();
  }
  while (chars.length > 0 && chars[chars.length - 1].char === ' ') {
    probSum -= chars[chars.length - 1].probability;
    chars.pop();
  }
  const confidence = chars.length === 0 ? 0 : probSum / chars.length;
  return { text: chars.map((c) => c.char).join(''), confidence, chars, steps: contentSteps };
}

function lineQualityStats(line: DecodedLine): { alnum: number; words: number; alnumEvidence: number } {
  let alnum = 0;
  let alnumEvidence = 0;
  for (const ch of line.chars) {
    if (ALNUM_CHAR_RE.test(ch.char)) {
      alnum++;
      alnumEvidence += ch.probability;
    }
  }
  const trimmed = line.text.trim();
  const words = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
  return { alnum, words, alnumEvidence };
}

/**
 * Strict anti-regression acceptance criterion deciding whether an HTR decoding should replace a low-confidence
 * Pass-1 `rec-eng.onnx` decoding. Never replaces a line with empty text, non-alphanumeric garbage, or lower quality.
 */
export function shouldAcceptHtrLine(original: DecodedLine, candidate: DecodedLine): boolean {
  const cand = lineQualityStats(candidate);
  if (cand.alnum === 0 || candidate.confidence < HTR_MIN_ACCEPT_CONFIDENCE) return false;

  const orig = lineQualityStats(original);
  if (orig.alnum === 0) return true;

  const preservesLength = cand.alnum >= Math.max(2, Math.floor(orig.alnum * 0.5));
  if (!preservesLength) return false;

  if (candidate.confidence >= original.confidence + HTR_MIN_CONFIDENCE_GAIN) return true;

  // Rescue compressed spaceless cursive strings (e.g. "fromthehtetoafam") when HTR restores clean spaced English words.
  const spacingRescued =
    orig.alnum >= 14 &&
    orig.words <= 2 &&
    cand.words >= 3 &&
    candidate.confidence >= Math.max(original.confidence, HTR_SPACING_RESCUE_MIN_CONFIDENCE);
  return spacingRescued;
}

export interface HtrRescueParams {
  ort: OnnxRuntime;
  loadHtrRecognizer: () => Promise<LoadedHtrRecognizer | null>;
  rgb: Uint8Array;
  width: number;
  height: number;
  channels?: 1 | 3;
  language: string;
  recognizerKind?: 'eng' | 'latin';
  boxes: readonly RotatedBox[];
  allowVerticals: readonly boolean[];
  lines: Map<number, DecodedLine>;
  signal?: AbortSignal;
}

/**
 * Selectively rescues low-confidence (< 0.80) horizontal English or European Latin cursive lines on neutral
 * light-paper pages using lazy-loaded Kraken PP-OCRv6 small HTR with script-appropriate Latin CTC class masking.
 *
 * Returns the number of lines replaced. Returns `0` immediately without loading `rec-htr.onnx` on non-paper pages,
 * printed pages where all lines pass `>= 0.80`, or environments where `rec-htr.onnx` / `dict-htr.json` is absent.
 */
export async function rescueCursiveLinesWithHtr(params: HtrRescueParams): Promise<number> {
  const { ort, loadHtrRecognizer, rgb, width, height, language, recognizerKind, boxes, allowVerticals, lines, signal } = params;
  const channels = params.channels ?? 3;
  const candidates = collectHtrCandidateIndices(boxes, allowVerticals, lines, HTR_MAX_LINES_PER_PAGE);
  if (candidates.length === 0) return 0;
  if (!isNeutralLightPaperPage(rgb, width, height, channels)) return 0;

  const htr = await loadHtrRecognizer();
  if (!htr) return 0;

  const useExtendedLatin =
    recognizerKind === 'latin' || (recognizerKind !== 'eng' && !(ENGLISH_LANGUAGE_RE.test(language) || language.trim() === ''));
  const fullMask = useExtendedLatin ? htr.codec.latinExtendedMask : htr.codec.latinMask;
  const fullAllowed = useExtendedLatin ? htr.codec.latinExtendedAllowedClasses : htr.codec.latinAllowedClasses;
  const inputName = htr.session.inputNames[0];
  let replaced = 0;

  // Order candidates by expected strip width ascending so consecutive runs reuse the same 64 px ORT CPU memory arena bucket.
  const ordered = [...candidates].sort((a, b) => {
    const wa = boxes[a].width / Math.max(1, boxes[a].height);
    const wb = boxes[b].width / Math.max(1, boxes[b].height);
    return wa - wb;
  });

  for (const idx of ordered) {
    signal?.throwIfAborted();
    const original = lines.get(idx);
    if (!original) continue;
    const crop = cropLineForHtr(rgb, width, height, boxes[idx], channels);
    const output = await htr.session.run({
      [inputName]: new ort.Tensor('float32', crop.data, [1, 3, HTR_INPUT_HEIGHT, crop.totalWidth]),
    });
    const probs = Object.values(output)[0];
    if (!probs || probs.dims.length < 3) continue;
    const classes = probs.dims[1];
    const steps = probs.dims[2];
    if (classes <= 0 || steps <= 0) continue;

    const decoded = decodeHtrCtc(probs.data, classes, steps, htr.codec, {
      allowedMask: fullMask,
      allowedClasses: fullAllowed,
      contentWidth: crop.contentWidth,
      padPx: crop.padPx,
      totalWidth: crop.totalWidth,
    });
    if (shouldAcceptHtrLine(original, decoded)) {
      lines.set(idx, decoded);
      replaced++;
    }
  }
  return replaced;
}
