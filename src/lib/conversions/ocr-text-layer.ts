import bidiFactory from 'bidi-js';
import {
  PDFNumber,
  PDFHexString,
  PDFOperator,
  PDFOperatorNames,
  PDFPage,
  beginText,
  endText,
  popGraphicsState,
  pushGraphicsState,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  TextRenderingMode,
} from 'pdf-lib';
import { ConversionFailedError, OcrEngineUnavailableError } from '../types';
import type { ConversionRefusalCode } from '../refusal-codes';
import type { OcrLayoutGroup, OcrLineBlock, OcrResult, OcrWord } from './ocr-pdf-combiner';
import {
  GLYPH_UNITS_PER_EM,
  GLYPHLESS_ASCENT,
  GLYPHLESS_DESCENT,
  glyphAdvanceForCodePoint,
} from './ocr-text-layer-font';

/**
 * The searchable-PDF text layer: every recognized word is shown, invisibly (text render mode 3),
 * on the baseline the engine found for its line, with the horizontal scaling that makes the word
 * exactly as wide as the engine's box. Viewers use it for search, selection and copy, so a word's
 * glyphs must lie where the word is on the scan.
 *
 * The font is the glyphless one of ocr-text-layer-font.ts, whose advances are known exactly
 * (500 or 1000 units per character), so the scaling is a division, not an estimate, and it is not
 * clamped. Its ascent and descent are the proportions of a text row (ascender top to descender
 * bottom), so a word set at the row's height spans the row in a viewer's selection.
 */

/** Words written to one page; a dense page holds a few thousand, so more is not a scan. */
export const OCR_MAX_WORDS_PER_PAGE = 50_000;
/** Characters written to one page, bounding the size of the content stream. */
export const OCR_MAX_TEXT_LAYER_CHARS_PER_PAGE = 2_000_000;

const PERCENT = 100;
const MIN_SPACE_SCALING_PERCENT = 10;
const ASCENT_FRACTION = GLYPHLESS_ASCENT / GLYPH_UNITS_PER_EM;
const SPACE_CHARACTER = ' ';
const SPACE_ADVANCE_FRACTION = glyphAdvanceForCodePoint(SPACE_CHARACTER.codePointAt(0) as number) / GLYPH_UNITS_PER_EM;
const COORDINATE_DECIMALS = 4;
const MATRIX_DECIMALS = 6;
const DEGREES_TO_RADIANS = Math.PI / 180;
/**
 * A line tilted by less than 0.25 degrees is level: the baseline of a level page is measured to a tenth of a degree, and the box
 * of such a word is wider than the word by less than a third of a pixel on a 40 pixel row, under the engine's own pixel.
 * Beyond a cosine of the double angle of MIN_TILT_COS_DOUBLE, the box says little.
 */
const MIN_TILT_SINE = Math.sin(0.25 * DEGREES_TO_RADIANS);
const MIN_TILT_COS_DOUBLE = 0.1;
/**
 * Clean-room gentle-slope horizontal snap thresholds (modeled on OCRmyPDF fpdf_renderer Poppler constraints,
 * policy decision 647): near-horizontal baselines whose vertical rise stays within 1.25x font height snap to
 * slope 0 at their midpoint so Poppler's 0.5 pt word-split rule does not fragment or reverse slightly tilted lines.
 */
const GENTLE_SLOPE_MAX_TAN = 0.03;
const GENTLE_SLOPE_MAX_RISE_FONT_FACTOR = 1.25;
/** Maximum gap (as a share of row height) between adjacent Han/Kana tokens that suppresses a spurious ASCII space. */
const CJK_TIGHT_GAP_SHARE = 0.25;
/** Sibling line height agreement bounds (`0.7x..1.4x` of paragraph median) for Poppler-safe uniform rowHeight (policy decision 649). */
const PARAGRAPH_ROW_HEIGHT_MIN_RATIO = 0.7;
const PARAGRAPH_ROW_HEIGHT_MAX_RATIO = 1.4;
const HORIZONTAL_BASELINE_MAX_ANGLE_DEG = 0.25;
/** Strong right-to-left scripts (Hebrew, Arabic, Syriac, Thaana, N'Ko, presentation forms). */
const STRONG_RTL_CHAR =
  /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u07FF\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
/** Strong left-to-right letters and syllabaries used to judge dominant line direction. */
const STRONG_LTR_CHAR = /[A-Za-z\u00C0-\u024F\u0400-\u04FF\uAC00-\uD7AF\u3040-\u30FF\u4E00-\u9FFF]/;
/** Chinese and Japanese scripts written without inter-word spaces (Hangul is intentionally excluded). */
const NO_SPACE_CJK_CHAR =
  /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF01-\uFF60\u{20000}-\u{2FA1F}]/u;

let cachedBidi: ReturnType<typeof bidiFactory> | null = null;
function bidi(): ReturnType<typeof bidiFactory> {
  cachedBidi ??= bidiFactory();
  return cachedBidi;
}

/**
 * Reorders logical Unicode text into left-to-right PDF visual order per UAX #9 and ISO 32000-1 §14.8.2.3.3.
 * Pure LTR strings return untouched; RTL runs reverse code points while keeping surrogate pairs intact and mirroring brackets.
 */
export function toPdfVisualText(text: string, baseDirection: 'ltr' | 'rtl' | 'auto' = 'auto'): string {
  if (!STRONG_RTL_CHAR.test(text) && baseDirection !== 'rtl') return text;
  const engine = bidi();
  const levels = engine.getEmbeddingLevels(text, baseDirection);
  if (!levels.levels.some((level) => (level & 1) === 1)) return text;
  const mirrored = engine.getMirroredCharactersMap(text, levels.levels);
  const indices = engine.getReorderedIndices(text, levels);
  let visual = '';
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    const unit = text.charCodeAt(idx);
    if (unit >= 0xdc00 && unit <= 0xdfff && i + 1 < indices.length && indices[i + 1] === idx - 1) {
      visual += text.slice(idx - 1, idx + 1);
      i++;
      continue;
    }
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < indices.length && indices[i + 1] === idx + 1) {
      visual += text.slice(idx, idx + 2);
      i++;
      continue;
    }
    visual += mirrored.get(idx) ?? text[idx];
  }
  return visual;
}

function isRtlLine(words: readonly OcrWord[]): boolean {
  let rtl = 0;
  let ltr = 0;
  for (const word of words) {
    for (const ch of word.text) {
      if (STRONG_RTL_CHAR.test(ch)) rtl++;
      else if (STRONG_LTR_CHAR.test(ch)) ltr++;
    }
  }
  return rtl > 0 && rtl >= ltr;
}

function firstChar(text: string): string {
  const cp = text.codePointAt(0);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function lastChar(text: string): string {
  const chars = [...text];
  return chars.length === 0 ? '' : chars[chars.length - 1];
}

/**
 * Raised when a result has text but no line or word boxes to place it with. Nothing is invented: an
 * evenly spaced layer would put words where they are not on the page, so no PDF is made. The engine
 * returned no geometry, which is a fault of the engine rather than of the request (HTTP 503).
 */
export class OcrGeometryUnavailableError extends OcrEngineUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'OcrGeometryUnavailableError';
  }
}

/**
 * Raised when a page holds more words or characters than a text layer is allowed to: a limit on the page (400, final), not a
 * missing tool, so no other worker changes the answer and the queue does not run it again.
 */
export class OcrTextLayerLimitError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'input_over_limit';
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'OcrTextLayerLimitError';
  }
}

/** One word of the layer, in PDF user space (points, y up). */
export interface PlacedWord {
  text: string;
  /** Left-to-right PDF visual glyph order when BiDi reordering changed `text` (RTL scripts). */
  visualText?: string;
  /** Whether a space follows, so that copied text keeps the words apart. */
  spaceAfter: boolean;
  /** Horizontal scaling (Tz) in percent for the separately emitted trailing space. */
  spaceHorizontalScaling?: number;
  /** The word's origin on its baseline. */
  x: number;
  y: number;
  /** Counterclockwise rotation of the baseline from the x axis, in radians. */
  angle: number;
  fontSize: number;
  /** Horizontal scaling (Tz) in percent that makes the word as wide as its box. */
  horizontalScaling: number;
}

interface Vector {
  x: number;
  y: number;
}

function unit(dx: number, dy: number): Vector | null {
  const length = Math.hypot(dx, dy);
  return length > 0 ? { x: dx / length, y: dy / length } : null;
}

/** Direction the text of a line runs in the page as scanned (y down). */
function isVerticalLanguage(language: string | undefined): boolean {
  if (!language) return false;
  return language.split('+').some((part) => part.trim().endsWith('_vert'));
}

function isVerticalColumnLine(block: OcrLineBlock, words: readonly OcrWord[], language: string | undefined): boolean {
  if (block.baseline || block.angleDegrees !== undefined) return false;
  if (block.bbox.height <= block.bbox.width) return false;
  if (isVerticalLanguage(language)) return true;
  if (words.length < 2 || block.bbox.height <= block.bbox.width * 1.3) return false;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const w of words) {
    const cx = w.bbox.x + w.bbox.width * 0.5;
    const cy = w.bbox.y + w.bbox.height * 0.5;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }
  const firstY = words[0].bbox.y + words[0].bbox.height * 0.5;
  const lastY = words[words.length - 1].bbox.y + words[words.length - 1].bbox.height * 0.5;
  return maxY - minY > maxX - minX && lastY > firstY;
}

function computeParagraphMedianRowHeights(lines: readonly OcrLineBlock[]): Map<OcrLayoutGroup, number> {
  const heightsByPar = new Map<OcrLayoutGroup, number[]>();
  for (const block of lines) {
    if (!block.paragraph || block.baseline) continue;
    if (block.angleDegrees !== undefined && Math.abs(block.angleDegrees) >= HORIZONTAL_BASELINE_MAX_ANGLE_DEG) continue;
    const h = block.rowHeight && block.rowHeight > 0 ? block.rowHeight : block.bbox.height;
    if (!(h > 0) || !Number.isFinite(h)) continue;
    let list = heightsByPar.get(block.paragraph);
    if (!list) {
      list = [];
      heightsByPar.set(block.paragraph, list);
    }
    list.push(h);
  }
  const medians = new Map<OcrLayoutGroup, number>();
  for (const [par, list] of heightsByPar) {
    if (list.length < 2) continue;
    list.sort((a, b) => a - b);
    medians.set(par, list[list.length >> 1]);
  }
  return medians;
}

function resolveEffectiveLineBlock(
  block: OcrLineBlock,
  words: readonly OcrWord[],
  language: string | undefined,
  paragraphMedians: ReadonlyMap<OcrLayoutGroup, number>
): { block: OcrLineBlock; verticalColumn: boolean } {
  const verticalColumn = isVerticalColumnLine(block, words, language);
  if (verticalColumn) {
    // Align vertical-script column words (Tesseract *_vert PSM 5 omits baseline) to one shared column baseline so
    // viewers and Poppler pdftotext keep every character of the column in top-to-bottom column reading order.
    const baselineX = block.bbox.x + (1 - ASCENT_FRACTION) * block.bbox.width;
    return {
      verticalColumn: true,
      block: {
        ...block,
        baseline: { x0: baselineX, y0: block.bbox.y, x1: baselineX, y1: block.bbox.y + block.bbox.height },
        rowHeight: block.bbox.width,
      },
    };
  }
  const isHorizontalWithoutBaseline =
    !block.baseline &&
    (block.angleDegrees === undefined || Math.abs(block.angleDegrees) < HORIZONTAL_BASELINE_MAX_ANGLE_DEG);
  if (!isHorizontalWithoutBaseline) return { block, verticalColumn: false };

  const parMedian = block.paragraph ? paragraphMedians.get(block.paragraph) : undefined;
  // Synthesize a shared horizontal line baseline and paragraph-median rowHeight on multi-word TSV lines (and
  // trailing single-word lines inside a multi-line paragraph) so Poppler's 5% `maxBlockFontSizeDelta1` keeps
  // multi-column lines unified, while preserving standalone single-word box placement (policy decision 649).
  if (words.length < 2 && parMedian === undefined) return { block, verticalColumn: false };
  const rawH = block.rowHeight && block.rowHeight > 0 ? block.rowHeight : block.bbox.height;
  if (!(rawH > 0) || !Number.isFinite(rawH)) return { block, verticalColumn: false };
  const withinParagraphScale =
    parMedian !== undefined &&
    rawH >= parMedian * PARAGRAPH_ROW_HEIGHT_MIN_RATIO &&
    rawH <= parMedian * PARAGRAPH_ROW_HEIGHT_MAX_RATIO;
  const unifiedRowHeight = withinParagraphScale ? parMedian : rawH;
  const baselineY = block.bbox.y + ASCENT_FRACTION * block.bbox.height;
  return {
    verticalColumn: false,
    block: {
      ...block,
      baseline: {
        x0: block.bbox.x,
        y0: baselineY,
        x1: block.bbox.x + Math.max(1, block.bbox.width),
        y1: baselineY,
      },
      rowHeight: unifiedRowHeight,
    },
  };
}

function lineDirection(block: OcrLineBlock, verticalColumn: boolean): Vector {
  if (block.baseline) {
    const fromBaseline = unit(block.baseline.x1 - block.baseline.x0, block.baseline.y1 - block.baseline.y0);
    if (fromBaseline) return fromBaseline;
  }
  if (verticalColumn) return { x: 0, y: 1 };
  const radians = (block.angleDegrees ?? 0) * DEGREES_TO_RADIANS;
  return { x: Math.cos(radians), y: Math.sin(radians) };
}

function corners(word: OcrWord): Vector[] {
  const { x, y, width, height } = word.bbox;
  return [
    { x, y },
    { x: x + width, y },
    { x, y: y + height },
    { x: x + width, y: y + height },
  ];
}

/** The advance of a text in glyph units (1/1000 em). */
export function advanceUnits(text: string): number {
  let units = 0;
  for (const ch of text) units += glyphAdvanceForCodePoint(ch.codePointAt(0) as number);
  return units;
}

interface WordFrame {
  /** Origin of the word on its baseline, in the page as scanned (pixels, y down). */
  originX: number;
  originY: number;
  /** Coordinate of the word's start along the baseline vector `d`, in pixels. */
  uStart: number;
  /** Length of the word's box along the baseline, and the height of the text row, in pixels. */
  along: number;
  across: number;
}

/**
 * Where a word sits in the frame of its line (`d` along the text, `n` towards the descenders).
 * With the line's baseline known, the word starts where its box starts along the baseline and sits
 * on the baseline, at the engine's row height. Without one (the native tool's TSV has none) the
 * word's own box gives the row: it is as tall as the box and its baseline is the font's ascent
 * below the top.
 */
function frameOf(word: OcrWord, block: OcrLineBlock, d: Vector, n: Vector): WordFrame {
  const points = corners(word);
  const reference = block.baseline ? { x: block.baseline.x0, y: block.baseline.y0 } : points[0];
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const p of points) {
    const u = (p.x - reference.x) * d.x + (p.y - reference.y) * d.y;
    const v = (p.x - reference.x) * n.x + (p.y - reference.y) * n.y;
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
  }
  // The box of a word of a tilted line is the bounding box of its tilted rectangle: wider than the word along the
  // baseline by the line's height times sin(2 * tilt). Solving the bounding box for the rectangle gives the word.
  const sides = tiltedRectangleSides(word.bbox.width, word.bbox.height, d);
  if (sides) {
    const uCentre = (uMin + uMax) / 2;
    const vCentre = (vMin + vMax) / 2;
    uMin = uCentre - sides.along / 2;
    uMax = uCentre + sides.along / 2;
    vMin = vCentre - sides.across / 2;
    vMax = vCentre + sides.across / 2;
  }
  const boxHeight = vMax - vMin;
  if (block.baseline) {
    return {
      originX: reference.x + uMin * d.x,
      originY: reference.y + uMin * d.y,
      uStart: uMin,
      along: uMax - uMin,
      across: block.rowHeight && block.rowHeight > 0 ? block.rowHeight : boxHeight,
    };
  }
  const v = vMin + ASCENT_FRACTION * boxHeight;
  return {
    originX: reference.x + uMin * d.x + v * n.x,
    originY: reference.y + uMin * d.y + v * n.y,
    uStart: uMin,
    along: uMax - uMin,
    across: boxHeight,
  };
}

/**
 * The sides of a rectangle tilted by the angle of `d`, given the width and height of its bounding box: along the
 * direction of the tilt and across it. Null for a level line (the box is the rectangle) and for a tilt of 45 degrees or
 * more (the box does not determine the rectangle).
 */
function tiltedRectangleSides(boxWidth: number, boxHeight: number, d: Vector): { along: number; across: number } | null {
  const cos = Math.abs(d.x);
  const sin = Math.abs(d.y);
  const difference = cos * cos - sin * sin;
  if (sin < MIN_TILT_SINE || difference < MIN_TILT_COS_DOUBLE) return null;
  const along = (boxWidth * cos - boxHeight * sin) / difference;
  const across = (boxHeight * cos - boxWidth * sin) / difference;
  return along > 0 && across > 0 ? { along, across } : null;
}

function assertWithinLimits(words: number, characters: number): void {
  if (words > OCR_MAX_WORDS_PER_PAGE) {
    throw new OcrTextLayerLimitError(`The page has more than ${OCR_MAX_WORDS_PER_PAGE} words; no text layer is written.`);
  }
  if (characters > OCR_MAX_TEXT_LAYER_CHARS_PER_PAGE) {
    throw new OcrTextLayerLimitError(
      `The page has more than ${OCR_MAX_TEXT_LAYER_CHARS_PER_PAGE} characters; no text layer is written.`
    );
  }
}

function gapAlongBaseline(current: WordFrame, next: WordFrame, d: Vector): number {
  const dx = next.originX - current.originX;
  const dy = next.originY - current.originY;
  return dx * d.x + dy * d.y - current.along;
}

function shouldEmitSpaceAfter(
  currentText: string,
  nextText: string,
  gapPx: number,
  rowHeightPx: number,
  rtlLine: boolean
): boolean {
  // On RTL lines words step right-to-left, so a trailing space after the visual word lands on the wrong edge.
  if (rtlLine) return false;
  if (
    NO_SPACE_CJK_CHAR.test(lastChar(currentText)) &&
    NO_SPACE_CJK_CHAR.test(firstChar(nextText)) &&
    gapPx < CJK_TIGHT_GAP_SHARE * rowHeightPx
  ) {
    return false;
  }
  return true;
}

function spaceScalingForGap(gapPts: number, fontSize: number): number {
  const nominalSpace = SPACE_ADVANCE_FRACTION * fontSize;
  if (!(nominalSpace > 0) || !(gapPts > 0)) return PERCENT;
  return Math.min(PERCENT, Math.max(MIN_SPACE_SCALING_PERCENT, (gapPts / nominalSpace) * PERCENT));
}

function resolveGentleSlopeSnapY(params: {
  frames: readonly WordFrame[];
  d: Vector;
  rawAngle: number;
  scaleX: number;
  scaleY: number;
  pageHeight: number;
  originX: number;
}): number | null {
  const { frames, d, rawAngle, scaleX, scaleY, pageHeight, originX } = params;
  if (frames.length === 0 || d.x <= 0 || Math.abs(rawAngle) < 1e-6 || Math.abs(rawAngle) >= Math.PI / 4) return null;
  if (Math.abs(Math.tan(rawAngle)) >= GENTLE_SLOPE_MAX_TAN) return null;
  const first = frames[0];
  const last = frames[frames.length - 1];
  const x0 = originX + first.originX * scaleX;
  const y0 = pageHeight - first.originY * scaleY;
  const xEnd = originX + (last.originX + last.along * d.x) * scaleX;
  const yEnd = pageHeight - (last.originY + last.along * d.y) * scaleY;
  const lineWidthPts = Math.hypot(xEnd - x0, yEnd - y0);
  const lineFontSizePts = frames.reduce((sum, f) => sum + f.across, 0) / frames.length * scaleY;
  if (!(lineFontSizePts > 0)) return null;
  if (Math.abs(Math.sin(rawAngle)) * lineWidthPts > GENTLE_SLOPE_MAX_RISE_FONT_FACTOR * lineFontSizePts) return null;
  return (y0 + yEnd) * 0.5;
}

/**
 * The words of a result placed on a page, in reading order, in PDF user space. `scaleX` and `scaleY`
 * are points per pixel of the scan (72 / dpi, or the page's points over the rendered pixels), and
 * `pageHeight` is the user-space y of the pixel grid's top edge (the page's height for a page whose box starts at the
 * origin) and `originX` the user-space x of its left edge. A word of a tilted line is as wide as the word, not as its
 * bounding box (see frameOf). Throws OcrGeometryUnavailableError when the result has
 * text but a line without word boxes, or no lines at all.
 */
export function placeWords(
  result: OcrResult,
  scaleX: number,
  scaleY: number,
  pageHeight: number,
  originX = 0
): PlacedWord[] {
  const lines = result.lineBlocks ?? [];
  if (lines.length === 0) {
    if (result.text.trim() === '') return [];
    throw new OcrGeometryUnavailableError(
      'The OCR result has text but no line or word boxes, so a text layer cannot be placed on the page.'
    );
  }
  const paragraphMedians = computeParagraphMedianRowHeights(lines);
  const placed: PlacedWord[] = [];
  let characters = 0;
  for (const block of lines) {
    const words = block.words.filter((word) => word.text.trim() !== '');
    if (words.length === 0) {
      if (block.text.trim() === '') continue;
      throw new OcrGeometryUnavailableError(`The line '${block.text.trim().slice(0, 40)}' has no word boxes, so its text cannot be placed.`);
    }
    const { block: effectiveBlock, verticalColumn } = resolveEffectiveLineBlock(block, words, result.language, paragraphMedians);
    const d = lineDirection(effectiveBlock, verticalColumn);
    const n: Vector = { x: -d.y, y: d.x };
    const scaleAlong = Math.hypot(d.x * scaleX, d.y * scaleY);
    const scaleAcross = Math.hypot(n.x * scaleX, n.y * scaleY);
    const rawAngle = -Math.atan2(d.y * scaleY, d.x * scaleX);
    const rtlLine = isRtlLine(words);
    const baseDir = rtlLine ? 'rtl' : 'auto';
    const trimmedTexts = words.map((word) => word.text.trim());
    const frames = words.map((word) => frameOf(word, effectiveBlock, d, n));
    const snappedMidY = resolveGentleSlopeSnapY({ frames, d, rawAngle, scaleX, scaleY, pageHeight, originX });
    const angle = snappedMidY !== null ? 0 : rawAngle;
    for (let index = 0; index < words.length; index++) {
      const text = trimmedTexts[index];
      characters += text.length + 1;
      assertWithinLimits(placed.length + 1, characters);
      const frame = frames[index];
      const fontSize = frame.across * scaleAcross;
      const advance = (advanceUnits(text) / GLYPH_UNITS_PER_EM) * fontSize;
      const visual = toPdfVisualText(text, baseDir);
      let spaceAfter = false;
      let spaceHorizontalScaling: number | undefined;
      if (index < words.length - 1) {
        const gapPx = gapAlongBaseline(frame, frames[index + 1], d);
        spaceAfter = shouldEmitSpaceAfter(
          text,
          trimmedTexts[index + 1],
          gapPx,
          Math.max(frame.across, frames[index + 1].across),
          rtlLine
        );
        if (spaceAfter) {
          spaceHorizontalScaling = spaceScalingForGap(gapPx * scaleAlong, fontSize);
        }
      }
      placed.push({
        text,
        ...(visual !== text ? { visualText: visual } : {}),
        spaceAfter,
        ...(spaceHorizontalScaling !== undefined ? { spaceHorizontalScaling } : {}),
        x: originX + frame.originX * scaleX,
        y: snappedMidY !== null ? snappedMidY : pageHeight - frame.originY * scaleY,
        angle,
        fontSize,
        // Exactly as wide as the box; a word with no advance (combining marks only) has nothing to scale.
        horizontalScaling: advance > 0 ? ((frame.along * scaleAlong) / advance) * PERCENT : PERCENT,
      });
    }
  }
  return placed;
}

function fixed(value: number, decimals: number): PDFNumber {
  return PDFNumber.of(Number(value.toFixed(decimals)));
}

/** Writes placed words into the page's content, invisibly, in the glyphless text layer font. */
export function writeTextLayer(
  page: PDFPage,
  words: readonly PlacedWord[],
  font: { fontName: string; encodeText: (text: string) => string }
): void {
  if (words.length === 0) return;
  const operators = [pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible)];
  for (const word of words) {
    if (!(word.fontSize > 0) || !Number.isFinite(word.fontSize)) continue;
    const cos = Math.cos(word.angle);
    const sin = Math.sin(word.angle);
    const shown = word.visualText ?? word.text;
    operators.push(
      beginText(),
      setFontAndSize(font.fontName, Number(word.fontSize.toFixed(COORDINATE_DECIMALS))),
      PDFOperator.of(PDFOperatorNames.SetTextHorizontalScaling, [fixed(word.horizontalScaling, COORDINATE_DECIMALS)]),
      setTextMatrix(
        Number(cos.toFixed(MATRIX_DECIMALS)),
        Number(sin.toFixed(MATRIX_DECIMALS)),
        Number((-sin).toFixed(MATRIX_DECIMALS)),
        Number(cos.toFixed(MATRIX_DECIMALS)),
        Number(word.x.toFixed(COORDINATE_DECIMALS)),
        Number(word.y.toFixed(COORDINATE_DECIMALS))
      ),
      PDFOperator.of(PDFOperatorNames.ShowText, [PDFHexString.of(font.encodeText(shown))])
    );
    if (word.spaceAfter) {
      operators.push(
        PDFOperator.of(PDFOperatorNames.SetTextHorizontalScaling, [
          fixed(word.spaceHorizontalScaling ?? PERCENT, COORDINATE_DECIMALS),
        ]),
        PDFOperator.of(PDFOperatorNames.ShowText, [PDFHexString.of(font.encodeText(SPACE_CHARACTER))])
      );
    }
    operators.push(endText());
  }
  operators.push(popGraphicsState());
  page.pushOperators(...operators);
}
