import type { DlaLayoutRegion } from './dla-engine';
import { PDFDocument, PDFFont, PDFPage, StandardFonts, PDFNumber, PDFHexString, PDFName, PDFArray, PDFDict, PDFString, PDFStream, PDFRef, concatTransformationMatrix, degrees, drawObject, popGraphicsState,
  pushGraphicsState,
} from 'pdf-lib';
import { ConversionOptions } from '../types';
import {
  GLYPHLESS_ASCENT,
  GLYPHLESS_DESCENT,
  LazyCidToGidMapStream,
  LazyToUnicodeStream,
  NARROW_GLYPH_ADVANCE,
  TEXT_LAYER_FONT_GLYPH_COUNT,
  TextLayerCidMap,
  WIDE_GLYPH_ADVANCE,
  buildToUnicodeCMapFromCids,
  glyphAdvanceForCodePoint,
} from './ocr-text-layer-font';
import { resolvePdfAConformance } from './pdf-export-options';
import { getPdfASrgbIccProfile, PDFA_SRGB_OUTPUT_CONDITION, PDFA_SRGB_REGISTRY_NAME } from './pdfa-srgb-icc';
import { combineWordMerge, mergeWordsWithPageText, type OcrWordMerge } from './ocr-word-merge';
import type { OcrOrientation } from './ocr-osd';
import { resolveImageDpi, type ImageDpi } from './ocr-dpi';
import { mapOcrResultToSource } from './ocr-geometry';
import { sortLineBlocksTopological } from './ocr-reading-order';
export {
  deskewBlock,
  detectColumnGutters,
  extractDominantRotationRadians,
  sortLineBlocksTopological,
  sortTableBlocksReadingOrder,
  type ColumnGutter,
} from './ocr-reading-order';
import { unrotatedPageGeometry, unrotatedPageScale, type RenderedPdfPage } from './pdf-page-geometry';
import { type PlacedWord, placeWords, writeTextLayer } from './ocr-text-layer';
import { levelPageToText } from './ocr-output-deskew';
import { embedImagePlan, type PdfImagePlan } from './pdf-image-xobject';

/** The first allocated CID; CID 0 is reserved for .notdef. */
const FIRST_TEXT_LAYER_CID = 1;

export interface OcrTableCellInfo {
  rowIndex: number;
  colIndex: number;
  rowSpan?: number;
  colSpan?: number;
}

export interface OcrBBox {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  angle?: number;
  rotationDegrees?: number;
  rotationRadians?: number;
  skewX?: number;
  skewY?: number;
  tableCell?: OcrTableCellInfo;
}

export interface OcrWord {
  text: string;
  bbox: OcrBBox;
  /**
   * Probability that the word is correct, 0..1. It is calibrated when the result says
   * `confidenceCalibrated`, and the engine's raw score divided by 100 otherwise.
   */
  confidence?: number;
}

/**
 * A block or paragraph of the recognizer's layout. Every line of one group points at the same
 * object, so group membership survives reordering and merging of line blocks.
 */
export interface OcrLayoutGroup {
  /** The engine's own box; when absent the union of the group's line boxes is used. */
  bbox?: OcrBBox;
  /** Language of the group, as the engine code (`eng`) or a BCP 47 tag. */
  language?: string;
}

/** The line a text row rests on, as two absolute points in image pixels with y pointing down. */
export interface OcrBaseline {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface OcrLineBlock {
  text: string;
  bbox: OcrBBox;
  words: OcrWord[];
  tableId?: string | number;
  /** Layout block (hOCR `ocr_carea`) holding this line, when the source had one. */
  block?: OcrLayoutGroup;
  /** Paragraph (hOCR `ocr_par`) holding this line, when the source had one. */
  paragraph?: OcrLayoutGroup;
  baseline?: OcrBaseline;
  /**
   * Direction the text runs in the page as scanned, in degrees clockwise from the x axis (y points
   * down); absent for horizontal text. Set when the page was turned or levelled before recognition,
   * so that a line without a baseline still has its direction.
   */
  angleDegrees?: number;
  /** Height of the text row (hOCR `x_size`), in pixels. */
  rowHeight?: number;
  /** Height of the tallest ascender above the x-height (hOCR `x_ascenders`), in pixels. */
  ascenders?: number;
  /** Depth of the deepest descender below the baseline (hOCR `x_descenders`), in pixels. */
  descenders?: number;
}

/** Where a page's text comes from: recognized from pixels, or read from the PDF's own text layer. */
export type OcrTextSource = 'ocr' | 'text-layer';

export interface OcrPageResult {
  pageNumber: number;
  width: number;
  height: number;
  text: string;
  /** Mean word confidence 0..1; null when the page has none, as a page read from the PDF's text layer. */
  confidence: number | null;
  /** Where the text comes from; absent means recognized. */
  source?: OcrTextSource;
  lineBlocks: OcrLineBlock[];
  lines?: string[];
  /** Recognition language, as the engine code (`eng`) or a BCP 47 tag. */
  language?: string;
  /** Whether the word boxes were rebuilt into whole words from the page text; see ocr-word-merge.ts. */
  wordMerge?: OcrWordMerge;
  /** What orientation detection found and did; the boxes are in the page's orientation as scanned. */
  orientation?: OcrOrientation;
}

export interface OcrResult {
  text: string;
  /** Mean word confidence weighted by word length in characters, 0..1; null when no word has one. */
  confidence: number | null;
  /** Whether the word and page confidences are calibrated probabilities; false for raw engine scores. */
  confidenceCalibrated?: boolean;
  wordCount: number;
  lines: string[];
  lineBlocks?: OcrLineBlock[];
  imageWidth?: number;
  imageHeight?: number;
  pages?: OcrPageResult[];
  /** Recognition language, as the engine code (`eng`) or a BCP 47 tag. */
  language?: string;
  /** Whether the word boxes were rebuilt into whole words from the page text; see ocr-word-merge.ts. */
  wordMerge?: OcrWordMerge;
  /** What orientation detection found and did; the boxes are in the page's orientation as scanned. */
  orientation?: OcrOrientation;
  /** Resolution of the scan, from its header or assumed (`assumed` true); the searchable PDF is sized with it. */
  imageDpi?: ImageDpi;
  /** Optional semantic regions detected by the opt-in ONNX layout tier (`EASYCONVERT_OCR_LAYOUT_ONNX=auto`). */
  layoutRegions?: DlaLayoutRegion[];
  /** Where the text comes from; absent means recognized. */
  source?: OcrTextSource;
  /** Directory the recognition's language data was read from; for diagnostics, never sent to a client. */
  languageDataDirectory?: string;
  /**
   * Confidence-weighted character sum computed before CJK word-merging collapses long unbroken lines
   * to the minimum single-character confidence. Used internally to rank alternative preparations.
   */
  unmergedEvidence?: number;
  /**
   * Set when the result is of a PDF page rendered for recognition: how the page's pixels relate to the PDF page
   * (frame, resolution, size), so the boxes can be placed on the page in user space.
   */
  pageRender?: RenderedPdfPage;
  /**
   * The engine's own markup of the page, when it was asked for (`ocrEngineMarkup`): for checking the product hOCR or
   * ALTO against what the engine wrote. Its boxes are in the pixels of the page as submitted.
   */
  engineMarkup?: { format: 'hocr' | 'alto'; content: string };
  /** Set when the first engine failed and another read the page (ONNX by WebAssembly, WebAssembly by the native tool); absent otherwise. */
  engineFallback?: OcrEngineFallback;
}

/** A page the first engine could not read and the next one did, with the class of failure. */
export interface OcrEngineFallback {
  from: 'wasm' | 'onnx';
  to: 'cli' | 'wasm';
  /** Documented recoverable failure class of the first engine (see ocr-engine-failure.ts, ocr-onnx-helper.ts). */
  reason: string;
  previous?: OcrEngineFallback; // the earlier fallback this one answered (ONNX, then WebAssembly, then the native tool)
}

const ENGINE_CONFIDENCE_PERCENT_SCALE = 100;

interface TesseractBoxLike {
  x0?: unknown;
  y0?: unknown;
  x1?: unknown;
  y1?: unknown;
}

interface TesseractWordLike {
  text?: string | null;
  confidence?: unknown;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  rotation?: number;
  angle?: number;
  skewX?: number;
  skewY?: number;
}

interface TesseractLineLike {
  text?: string | null;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  words?: TesseractWordLike[] | null;
  baseline?: TesseractBoxLike | null;
  rowAttributes?: { rowHeight?: unknown; ascenders?: unknown; descenders?: unknown } | null;
  rotation?: number;
  angle?: number;
  skewX?: number;
  skewY?: number;
}

interface TesseractParagraphLike {
  bbox?: TesseractBoxLike | null;
  lines?: TesseractLineLike[] | null;
}

export interface TesseractBlockLike {
  bbox?: TesseractBoxLike | null;
  paragraphs?: TesseractParagraphLike[] | null;
  rotation?: number;
  angle?: number;
  skewX?: number;
  skewY?: number;
}

/** The engine reports a word score in percent; it is kept as a fraction, or undefined when it has none. */
function engineConfidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(1, value / ENGINE_CONFIDENCE_PERCENT_SCALE);
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A block or paragraph box from the engine (`x0 y0 x1 y1`), or undefined when it is missing or empty. */
function engineBox(box: TesseractBoxLike | null | undefined): OcrBBox | undefined {
  const x0 = finiteOrUndefined(box?.x0);
  const y0 = finiteOrUndefined(box?.y0);
  const x1 = finiteOrUndefined(box?.x1);
  const y1 = finiteOrUndefined(box?.y1);
  if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined) return undefined;
  if (x1 <= x0 || y1 <= y0) return undefined;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The engine reports no baseline for a line as a zero-length segment; only a real one is kept. */
function engineBaseline(baseline: TesseractBoxLike | null | undefined): OcrBaseline | undefined {
  const x0 = finiteOrUndefined(baseline?.x0);
  const y0 = finiteOrUndefined(baseline?.y0);
  const x1 = finiteOrUndefined(baseline?.x1);
  const y1 = finiteOrUndefined(baseline?.y1);
  if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined) return undefined;
  return x1 > x0 ? { x0, y0, x1, y1 } : undefined;
}

function parseTesseractLineWords(line: TesseractLineLike, block: TesseractBlockLike): OcrWord[] {
  const words: OcrWord[] = [];
  if (!line.words) return words;
  for (const w of line.words) {
    const wText = (w.text || '').trim();
    if (!wText) continue;
    words.push({
      text: wText,
      confidence: engineConfidence(w.confidence),
      bbox: {
        x: w.bbox.x0,
        y: w.bbox.y0,
        width: Math.max(1, w.bbox.x1 - w.bbox.x0),
        height: Math.max(1, w.bbox.y1 - w.bbox.y0),
        rotation: w.rotation ?? w.angle ?? line.rotation ?? line.angle ?? block.rotation ?? block.angle,
        skewX: w.skewX ?? line.skewX,
        skewY: w.skewY ?? line.skewY,
      },
    });
  }
  return words;
}

function parseTesseractLine(
  line: TesseractLineLike,
  block: TesseractBlockLike,
  blockGroup: OcrLayoutGroup,
  paragraphGroup: OcrLayoutGroup,
  mergeOutcomes: OcrWordMerge[]
): OcrLineBlock | null {
  const text = (line.text || '').trim();
  if (!text) return null;

  const words = parseTesseractLineWords(line, block);
  // The engine's own line text keeps the original spacing, which the per-character boxes of
  // CJK text do not carry; whole words are rebuilt from it.
  if (words.length > 0) {
    const merged = mergeWordsWithPageText(text, words);
    words.splice(0, words.length, ...merged.words);
    mergeOutcomes.push(merged.wordMerge);
  }

  return {
    text,
    bbox: {
      x: line.bbox.x0,
      y: line.bbox.y0,
      width: Math.max(1, line.bbox.x1 - line.bbox.x0),
      height: Math.max(1, line.bbox.y1 - line.bbox.y0),
      rotation: line.rotation ?? line.angle ?? block.rotation ?? block.angle,
      skewX: line.skewX ?? block.skewX,
      skewY: line.skewY ?? block.skewY,
    },
    words,
    block: blockGroup,
    paragraph: paragraphGroup,
    baseline: engineBaseline(line.baseline),
    rowHeight: finiteOrUndefined(line.rowAttributes?.rowHeight),
    ascenders: finiteOrUndefined(line.rowAttributes?.ascenders),
    descenders: finiteOrUndefined(line.rowAttributes?.descenders),
  };
}

/**
 * Parses raw Tesseract recognition block hierarchy into clean lines and blocks
 * ordered with topological reading order (preserving multi-column structure).
 * Shared between server and client edge pipelines. Each line keeps the block and paragraph it
 * came from (`block`, `paragraph`) and, when the engine reports them, its baseline and row metrics.
 */
export function parseTesseractBlocks(
  blocks: readonly unknown[] | null | undefined,
  pageWidth?: number,
  pageHeight?: number,
  language?: string
): { lines: string[]; lineBlocks: OcrLineBlock[]; wordMerge?: OcrWordMerge } {
  const lineBlocks: OcrLineBlock[] = [];
  const mergeOutcomes: OcrWordMerge[] = [];
  if (!blocks || blocks.length === 0) return { lines: [], lineBlocks: [] };

  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as TesseractBlockLike;
    if (!block.paragraphs) continue;
    const blockGroup: OcrLayoutGroup = { bbox: engineBox(block.bbox) };
    for (const para of block.paragraphs) {
      if (!para.lines) continue;
      const paragraphGroup: OcrLayoutGroup = { bbox: engineBox(para.bbox), language };
      for (const line of para.lines) {
        const parsed = parseTesseractLine(line, block, blockGroup, paragraphGroup, mergeOutcomes);
        if (parsed) lineBlocks.push(parsed);
      }
    }
  }

  const sortedLineBlocks = sortLineBlocksTopological(lineBlocks, pageWidth, pageHeight);
  const lines = sortedLineBlocks.map((b) => b.text);

  return { lines, lineBlocks: sortedLineBlocks, wordMerge: combineWordMerge(mergeOutcomes) };
}

/**
 * Creates an ISO 32000-1 compliant ToUnicode CMap stream for the 16-bit (Identity-H) text-layer
 * font. Each `[cid, codePoint]` pair becomes one `bfchar` entry with a UTF-16BE destination
 * (a surrogate pair for astral code points). No `bfrange` is emitted: §9.10.3 only lets the last
 * byte of a code vary inside a range, which a 2-byte CID to code point table cannot satisfy.
 */
export function createToUnicodeCMap(
  mappings: Array<[number, number]> | Map<number, number> = []
): string {
  return buildToUnicodeCMapFromCids([...mappings]);
}

export interface UnicodeFontInfo {
  fontName: string;
  fontRef: PDFRef;
  /**
   * Encodes text (normalized to NFC) as Identity-H hex, allocating one dense CID per distinct
   * code point. The font's ToUnicode CMap and /W array are kept in step with the allocations.
   */
  encodeText: (text: string) => string;
}

const unicodeFontCache = new WeakMap<PDFDocument, UnicodeFontInfo>();

let cachedMinimalTrueTypeFont: Buffer | null = null;

/**
 * Generates an ISO 32000-1 / OpenType compliant minimal TrueType (SFNT) binary font.
 * Includes all 10 mandatory standard tables (OS/2, cmap, glyf, head, hhea, hmtx, loca, maxp, name, post)
 * with strict 4-byte alignment and checksum calculations, allowing strict PDF viewers
 * to parse embedded /FontFile2 CIDFontType2 glyph streams without missing font errors.
 */
export function buildMinimalTrueTypeFont(): Buffer {
  if (cachedMinimalTrueTypeFont !== null) return Buffer.from(cachedMinimalTrueTypeFont);
  const calcTableChecksum = (buf: Buffer): number => {
    let sum = 0;
    const n = Math.floor(buf.length / 4);
    for (let i = 0; i < n; i++) sum = (sum + buf.readUInt32BE(i * 4)) >>> 0;
    return sum;
  };

  // 1. Table 'head' (54 bytes)
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0); // version 1.0
  head.writeUInt32BE(0x00010000, 4); // fontRevision 1.0
  head.writeUInt32BE(0x00000000, 8); // checkSumAdjustment (calculated later)
  head.writeUInt32BE(0x5f0f3cf5, 12); // magicNumber
  head.writeUInt16BE(0x0003, 16); // flags
  head.writeUInt16BE(1000, 18); // unitsPerEm
  head.writeInt16BE(-1000, 36); // xMin
  head.writeInt16BE(-GLYPHLESS_DESCENT, 38); // yMin
  head.writeInt16BE(1000, 40); // xMax
  head.writeInt16BE(GLYPHLESS_ASCENT, 42); // yMax
  head.writeUInt16BE(0, 44); // macStyle
  head.writeUInt16BE(6, 46); // lowestRecPPEM
  head.writeInt16BE(2, 48); // fontDirectionHint
  head.writeInt16BE(0, 50); // indexToLocFormat: 0 (16-bit offset / 2)
  head.writeInt16BE(0, 52); // glyphDataFormat: 0

  // 2. Table 'hhea' (36 bytes)
  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0); // version 1.0
  hhea.writeInt16BE(GLYPHLESS_ASCENT, 4); // ascender
  hhea.writeInt16BE(-GLYPHLESS_DESCENT, 6); // descender
  hhea.writeInt16BE(0, 8); // lineGap
  hhea.writeUInt16BE(1000, 10); // advanceWidthMax
  hhea.writeInt16BE(0, 12); // minLeftSideBearing
  hhea.writeInt16BE(0, 14); // minRightSideBearing
  hhea.writeInt16BE(1000, 16); // xMaxExtent
  hhea.writeInt16BE(1, 18); // caretSlopeRise
  hhea.writeInt16BE(0, 20); // caretSlopeRun
  hhea.writeInt16BE(0, 22); // caretOffset
  hhea.writeInt16BE(0, 32); // metricDataFormat
  hhea.writeUInt16BE(TEXT_LAYER_FONT_GLYPH_COUNT, 34); // numberOfHMetrics (GID 0=1000, GID 1=500, GID 2=0)

  // 3. Table 'maxp' (32 bytes)
  const maxp = Buffer.alloc(32);
  maxp.writeUInt32BE(0x00010000, 0); // version 1.0
  maxp.writeUInt16BE(TEXT_LAYER_FONT_GLYPH_COUNT, 4); // numGlyphs = 3 (wide, narrow, zero-width)

  // 4. Table 'OS/2' (86 bytes)
  const os2 = Buffer.alloc(86);
  os2.writeUInt16BE(1, 0); // version 1
  os2.writeInt16BE(1000, 2); // xAvgCharWidth
  os2.writeUInt16BE(400, 4); // usWeightClass (Regular)
  os2.writeUInt16BE(5, 6); // usWidthClass (Medium)
  os2.writeUInt16BE(0, 8); // fsType (0 = installable)
  os2.writeInt16BE(650, 10); // ySubscriptXSize
  os2.writeInt16BE(600, 12); // ySubscriptYSize
  os2.writeInt16BE(0, 14); // ySubscriptXOffset
  os2.writeInt16BE(75, 16); // ySubscriptYOffset
  os2.writeInt16BE(650, 18); // ySuperscriptXSize
  os2.writeInt16BE(600, 20); // ySuperscriptYSize
  os2.writeInt16BE(0, 22); // ySuperscriptXOffset
  os2.writeInt16BE(350, 24); // ySuperscriptYOffset
  os2.writeInt16BE(50, 26); // yStrikeoutSize
  os2.writeInt16BE(300, 28); // yStrikeoutPosition
  os2.writeInt16BE(0, 30); // sFamilyClass
  os2.write('ECVT', 58, 4, 'ascii'); // achVendID
  os2.writeUInt16BE(0x0040, 62); // fsSelection (REGULAR)
  os2.writeUInt16BE(0x0020, 64); // usFirstCharIndex
  os2.writeUInt16BE(0xffff, 66); // usLastCharIndex
  os2.writeInt16BE(GLYPHLESS_ASCENT, 68); // sTypoAscender
  os2.writeInt16BE(-GLYPHLESS_DESCENT, 70); // sTypoDescender
  os2.writeInt16BE(0, 72); // sTypoLineGap
  os2.writeUInt16BE(GLYPHLESS_ASCENT, 74); // usWinAscent
  os2.writeUInt16BE(GLYPHLESS_DESCENT, 76); // usWinDescent

  // 5. Table 'hmtx' (3 glyphs * 4 bytes = 12 bytes: GID 0=1000, GID 1=500, GID 2=0)
  const hmtx = Buffer.alloc(TEXT_LAYER_FONT_GLYPH_COUNT * 4);
  hmtx.writeUInt16BE(WIDE_GLYPH_ADVANCE, 0); // GID 0 (.notdef / wide) advanceWidth = 1000
  hmtx.writeInt16BE(0, 2); // GID 0 leftSideBearing = 0
  hmtx.writeUInt16BE(NARROW_GLYPH_ADVANCE, 4); // GID 1 (Latin-1 narrow) advanceWidth = 500
  hmtx.writeInt16BE(0, 6); // GID 1 leftSideBearing = 0
  hmtx.writeUInt16BE(0, 8); // GID 2 (combining mark) advanceWidth = 0
  hmtx.writeInt16BE(0, 10); // GID 2 leftSideBearing = 0

  // 6. Table 'loca' (numGlyphs + 1 = 4 uint16 entries = 8 bytes; short format = byte offset / 2)
  const loca = Buffer.alloc((TEXT_LAYER_FONT_GLYPH_COUNT + 1) * 2);
  loca.writeUInt16BE(0, 0); // GID 0 offset: 0 / 2 = 0 (10-byte empty glyph header)
  loca.writeUInt16BE(5, 2); // GID 1 offset: 10 / 2 = 5 (0-byte empty glyph)
  loca.writeUInt16BE(5, 4); // GID 2 offset: 10 / 2 = 5 (0-byte empty glyph)
  loca.writeUInt16BE(5, 6); // end offset: 10 / 2 = 5

  // 7. Table 'glyf' (10 bytes -> padded to 12)
  const glyf = Buffer.alloc(10);
  glyf.writeInt16BE(0, 0); // numberOfContours: 0 (empty .notdef glyph)
  glyf.writeInt16BE(0, 2); // xMin
  glyf.writeInt16BE(0, 4); // yMin
  glyf.writeInt16BE(0, 6); // xMax
  glyf.writeInt16BE(0, 8); // yMax

  // 8. Table 'name'
  const nameStrings = [
    'FileFairy-ToUnicode', // 1: Family
    'Regular', // 2: Subfamily
    'FileFairy-ToUnicode', // 3: Unique ID
    'FileFairy-ToUnicode', // 4: Full Name
    'FileFairy-ToUnicode', // 6: PostScript Name
  ];
  const nameIds = [1, 2, 3, 4, 6];
  const stringBuffers = nameStrings.map((s) => {
    const b = Buffer.alloc(s.length * 2);
    for (let j = 0; j < s.length; j++) {
      b.writeUInt16BE(s.codePointAt(j) ?? 0, j * 2);
    }
    return b;
  });
  const stringHeaderSize = 6 + nameIds.length * 12;
  const stringDataTotal = stringBuffers.reduce((acc, b) => acc + b.length, 0);

  const name = Buffer.alloc(stringHeaderSize + stringDataTotal);
  name.writeUInt16BE(0, 0); // format 0
  name.writeUInt16BE(nameIds.length, 2); // count
  name.writeUInt16BE(stringHeaderSize, 4); // stringOffset

  let curStrOffset = 0;
  for (let i = 0; i < nameIds.length; i++) {
    const recOff = 6 + i * 12;
    name.writeUInt16BE(3, recOff); // platformID: Windows
    name.writeUInt16BE(1, recOff + 2); // encodingID: Unicode BMP
    name.writeUInt16BE(0x0409, recOff + 4); // languageID: English US
    name.writeUInt16BE(nameIds[i], recOff + 6); // nameID
    name.writeUInt16BE(stringBuffers[i].length, recOff + 8); // length
    name.writeUInt16BE(curStrOffset, recOff + 10); // offset
    stringBuffers[i].copy(name, stringHeaderSize + curStrOffset);
    curStrOffset += stringBuffers[i].length;
  }

  // 9. Table 'post' (32 bytes)
  const post = Buffer.alloc(32);
  post.writeUInt32BE(0x00030000, 0); // format 3.0
  post.writeUInt32BE(0, 4); // italicAngle
  post.writeInt16BE(-100, 8); // underlinePosition
  post.writeInt16BE(50, 10); // underlineThickness
  post.writeUInt32BE(0, 12); // isFixedPitch = 0 (proportional: 1000 / 500 / 0 advances)

  // 10. Table 'cmap' (44 bytes)
  const cmap = Buffer.alloc(44);
  cmap.writeUInt16BE(0, 0); // version 0
  cmap.writeUInt16BE(1, 2); // numTables = 1
  cmap.writeUInt16BE(3, 4); // platformID: Windows
  cmap.writeUInt16BE(1, 6); // encodingID: Unicode BMP
  cmap.writeUInt32BE(12, 8); // subtable offset = 12

  // cmap subtable format 4 (32 bytes at offset 12)
  const sub = cmap.subarray(12);
  sub.writeUInt16BE(4, 0); // format 4
  sub.writeUInt16BE(32, 2); // length 32
  sub.writeUInt16BE(0, 4); // language 0
  sub.writeUInt16BE(4, 6); // segCountX2 = 4 (2 segments)
  sub.writeUInt16BE(4, 8); // searchRange
  sub.writeUInt16BE(1, 10); // entrySelector
  sub.writeUInt16BE(0, 12); // rangeShift
  sub.writeUInt16BE(0x0020, 14); // endCode seg 0
  sub.writeUInt16BE(0xffff, 16); // endCode seg 1
  sub.writeUInt16BE(0, 18); // reservedPad
  sub.writeUInt16BE(0x0020, 20); // startCode seg 0
  sub.writeUInt16BE(0xffff, 22); // startCode seg 1
  sub.writeInt16BE(-0x001f, 24); // idDelta seg 0 (U+0020 -> GID 1, advance 500)
  sub.writeInt16BE(1, 26); // idDelta seg 1
  sub.writeUInt16BE(0, 28); // idRangeOffset seg 0
  sub.writeUInt16BE(0, 30); // idRangeOffset seg 1

  // Alphabetically sorted table entries
  const rawTables: Array<{ tag: string; buf: Buffer }> = [
    { tag: 'OS/2', buf: os2 },
    { tag: 'cmap', buf: cmap },
    { tag: 'glyf', buf: glyf },
    { tag: 'head', buf: head },
    { tag: 'hhea', buf: hhea },
    { tag: 'hmtx', buf: hmtx },
    { tag: 'loca', buf: loca },
    { tag: 'maxp', buf: maxp },
    { tag: 'name', buf: name },
    { tag: 'post', buf: post },
  ];

  const tables = rawTables.map((t) => {
    const pad = (4 - (t.buf.length % 4)) % 4;
    const paddedBuf = pad === 0 ? t.buf : Buffer.concat([t.buf, Buffer.alloc(pad)]);
    return { tag: t.tag, origLength: t.buf.length, paddedBuf, checksum: calcTableChecksum(paddedBuf) };
  });

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let totalSize = headerSize;
  for (const t of tables) totalSize += t.paddedBuf.length;

  const fontFile = Buffer.alloc(totalSize);
  fontFile.writeUInt32BE(0x00010000, 0); // sfntVersion (TrueType)
  fontFile.writeUInt16BE(numTables, 4);
  const maxPow2 = 1 << Math.floor(Math.log2(numTables));
  fontFile.writeUInt16BE(maxPow2 * 16, 6); // searchRange
  fontFile.writeUInt16BE(Math.floor(Math.log2(numTables)), 8); // entrySelector
  fontFile.writeUInt16BE(numTables * 16 - maxPow2 * 16, 10); // rangeShift

  let curOffset = headerSize;
  let headTableOffset = 0;

  for (let i = 0; i < numTables; i++) {
    const t = tables[i];
    const dirOffset = 12 + i * 16;
    fontFile.write(t.tag, dirOffset, 4, 'ascii');
    fontFile.writeUInt32BE(t.checksum, dirOffset + 4);
    fontFile.writeUInt32BE(curOffset, dirOffset + 8);
    fontFile.writeUInt32BE(t.origLength, dirOffset + 12);

    t.paddedBuf.copy(fontFile, curOffset);
    if (t.tag === 'head') {
      headTableOffset = curOffset;
    }
    curOffset += t.paddedBuf.length;
  }

  const fullFontChecksum = calcTableChecksum(fontFile);
  const checkSumAdjustment = (0xb1b0afba - fullFontChecksum) >>> 0;
  fontFile.writeUInt32BE(checkSumAdjustment, headTableOffset + 8);

  cachedMinimalTrueTypeFont = fontFile;
  return Buffer.from(fontFile);
}

const TEXT_LAYER_FONT_RESOURCE_BASE = 'ECToUnicodeFont';

/** Font resource names used by any page of the document. */
function fontResourceNamesInUse(doc: PDFDocument): Set<string> {
  const names = new Set<string>();
  for (const page of doc.getPages()) {
    const resources = page.node.Resources();
    const resolved = resources ? doc.context.lookup(resources) : undefined;
    if (!(resolved instanceof PDFDict)) continue;
    const fonts = doc.context.lookup(resolved.get(PDFName.of('Font')));
    if (!(fonts instanceof PDFDict)) continue;
    for (const key of fonts.keys()) names.add(key.decodeText());
  }
  return names;
}

/** `base`, or `base` with the smallest numeric suffix that no page uses yet. */
function unusedFontResourceName(doc: PDFDocument, base: string): string {
  const inUse = fontResourceNamesInUse(doc);
  if (!inUse.has(base)) return base;
  let suffix = 1;
  while (inUse.has(`${base}${suffix}`)) suffix++;
  return `${base}${suffix}`;
}

/**
 * Ensures a Type 0 CIDFont with an embedded TrueType stream (/FontFile2)
 * and a 16-bit /ToUnicode CMap stream into the PDFDocument per ISO 32000-1.
 */
export function ensureUnicodeFont(doc: PDFDocument): UnicodeFontInfo {
  const cached = unicodeFontCache.get(doc);
  if (cached) {
    return cached;
  }

  // CIDs are allocated while text is laid out; the ToUnicode content is generated at save time and
  // the /W array grows with each new CID, so both always describe exactly the CIDs in use.
  const widths = PDFArray.withContext(doc.context);
  const firstCidWidths = PDFArray.withContext(doc.context);
  const cids = new TextLayerCidMap((cid, codePoint) => {
    if (cid === FIRST_TEXT_LAYER_CID) {
      widths.push(PDFNumber.of(FIRST_TEXT_LAYER_CID));
      widths.push(firstCidWidths);
    }
    firstCidWidths.push(PDFNumber.of(glyphAdvanceForCodePoint(codePoint)));
  });
  const cmapStream = new LazyToUnicodeStream(doc.context.obj({}), cids);
  const cmapRef = doc.context.register(cmapStream);
  const cidToGidStream = new LazyCidToGidMapStream(doc.context.obj({}), cids);
  const cidToGidRef = doc.context.register(cidToGidStream);

  const ttfBuffer = buildMinimalTrueTypeFont();
  const fontStream = doc.context.flateStream(ttfBuffer);
  fontStream.dict.set(PDFName.of('Length1'), PDFNumber.of(ttfBuffer.length));
  const fontStreamRef = doc.context.register(fontStream);

  const fontDescDict = doc.context.obj({
    Type: 'FontDescriptor',
    FontName: 'FileFairy-ToUnicode',
    Flags: 4,
    FontBBox: [-1000, -GLYPHLESS_DESCENT, 1000, GLYPHLESS_ASCENT],
    ItalicAngle: 0,
    Ascent: GLYPHLESS_ASCENT,
    Descent: -GLYPHLESS_DESCENT,
    CapHeight: GLYPHLESS_ASCENT,
    StemV: 80,
    FontFile2: fontStreamRef,
  });
  const fontDescRef = doc.context.register(fontDescDict);

  const cidFontDict = doc.context.obj({
    Type: 'Font',
    Subtype: 'CIDFontType2',
    BaseFont: 'FileFairy-ToUnicode',
    // ISO 32000-1 §9.7.3: Registry and Ordering are text strings, not names.
    CIDSystemInfo: {
      Registry: PDFString.of('Adobe'),
      Ordering: PDFString.of('Identity'),
      Supplement: 0,
    },
    FontDescriptor: fontDescRef,
    CIDToGIDMap: cidToGidRef,
    DW: WIDE_GLYPH_ADVANCE,
    // ISO 32000-1 §9.7.4.3: `c [w1 w2 ...]` lists consecutive CIDs starting at c.
    W: widths,
  });
  const cidFontRef = doc.context.register(cidFontDict);

  const type0FontDict = doc.context.obj({
    Type: 'Font',
    Subtype: 'Type0',
    BaseFont: 'FileFairy-ToUnicode',
    Encoding: 'Identity-H',
    DescendantFonts: [cidFontRef],
    ToUnicode: cmapRef,
  });
  const type0FontRef = doc.context.register(type0FontDict);
  // A page of a loaded PDF may already use this resource name for an earlier text layer whose CIDs
  // mean something else; overwriting it would make that layer decode through this font's map.
  const fontName = unusedFontResourceName(doc, TEXT_LAYER_FONT_RESOURCE_BASE);

  const fontInfo: UnicodeFontInfo = {
    fontName,
    fontRef: type0FontRef,
    encodeText: (text: string) => cids.encodeText(text),
  };
  unicodeFontCache.set(doc, fontInfo);
  return fontInfo;
}

/**
 * Ensures the Type 0 Unicode font is declared in the page's /Resources /Font dictionary,
 * dereferencing indirect object references (PDFRef) common in pre-existing PDF documents.
 */
export function registerFontOnPage(page: PDFPage, fontInfo: UnicodeFontInfo): void {
  const rawResources = page.node.Resources();
  let resources: PDFDict;
  if (!rawResources) {
    resources = page.doc.context.obj({});
    page.node.set(PDFName.of('Resources'), resources);
  } else {
    const resolved = page.doc.context.lookup(rawResources);
    if (resolved instanceof PDFDict) {
      resources = resolved;
    } else if (rawResources instanceof PDFDict) {
      resources = rawResources;
    } else {
      resources = page.doc.context.obj({});
      page.node.set(PDFName.of('Resources'), resources);
    }
  }

  const rawFontDict = resources.get(PDFName.of('Font'));
  let fontDict: PDFDict;
  if (!rawFontDict) {
    fontDict = page.doc.context.obj({});
    resources.set(PDFName.of('Font'), fontDict);
  } else {
    const resolved = page.doc.context.lookup(rawFontDict);
    if (resolved instanceof PDFDict) {
      fontDict = resolved;
    } else {
      fontDict = page.doc.context.obj({});
      resources.set(PDFName.of('Font'), fontDict);
    }
  }
  fontDict.set(PDFName.of(fontInfo.fontName), fontInfo.fontRef);
}

/**
 * Serializes text code points to exact 4-character hex strings (<XXXX>) without UTF-16BE BOM.
 * Encodes BMP characters as <XXXX> and astral plane characters (> 0xFFFF) as high/low surrogate pairs <XXXXYYYY>.
 */
export function encodeUnicodeTo4CharHex(text: string): string {
  let hex = '';
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    if (cp <= 0xffff) {
      hex += cp.toString(16).padStart(4, '0').toUpperCase();
    } else {
      const high = Math.floor((cp - 0x10000) / 0x400) + 0xd800;
      const low = ((cp - 0x10000) % 0x400) + 0xdc00;
      hex +=
        high.toString(16).padStart(4, '0').toUpperCase() +
        low.toString(16).padStart(4, '0').toUpperCase();
    }
  }
  return hex;
}

/**
 * Encodes text safely for PDF invisible text layer embedding.
 * Preserves CJK (Korean, Chinese, Japanese) and extended Unicode code points
 * by serializing into exact 4-character hex strings without BOM (<XXXX>) conforming to ISO 32000-1.
 */
export function safeEncodeText(font: PDFFont, text: string): PDFHexString | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) {
    if (text.length > 0) {
      try {
        return font.encodeText(text);
      } catch {
        return PDFHexString.of(encodeUnicodeTo4CharHex(text));
      }
    }
    return null;
  }

  // Check if text contains non-WinAnsi code points (CJK, symbols, Cyrillic, etc.)
  let hasNonWinAnsi = false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (!((code >= 32 && code <= 126) || (code >= 160 && code <= 255))) {
      hasNonWinAnsi = true;
      break;
    }
  }

  if (hasNonWinAnsi) {
    return PDFHexString.of(encodeUnicodeTo4CharHex(trimmed));
  }

  try {
    return font.encodeText(trimmed);
  } catch {
    return PDFHexString.of(encodeUnicodeTo4CharHex(trimmed));
  }
}

/**
 * Writes the invisible text layer of a recognized page onto a PDF page (see ocr-text-layer.ts).
 * `scaleX` and `scaleY` are points per pixel of the scan the result's boxes are in. Throws
 * OcrGeometryUnavailableError when the result has text but no boxes to place it with.
 */
export function injectInvisibleTextLayer(
  page: PDFPage,
  ocrResult: OcrResult,
  scaleX: number = 1.0,
  scaleY: number = 1.0,
  placement?: TextLayerPlacement
): PlacedWord[] {
  const safeScaleX = Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1.0;
  const safeScaleY = Number.isFinite(scaleY) && scaleY > 0 ? scaleY : 1.0;
  const { height: mediaHeight, width: pageWidth } = page.getSize();
  // The page's top edge in user space: the MediaBox top unless the caller placed the pixel grid on another box.
  const pageTop = placement?.top ?? mediaHeight;
  // Engine results come in reading order already (parseTesseractBlocks sorts them in the frame the
  // page was read in); a page that was turned must keep that order, because sorting by position in
  // the page as scanned would read its lines the wrong way. Results built by hand are sorted.
  const rawBlocks = ocrResult.lineBlocks ?? [];
  const turned = placement?.keepOrder === true || (ocrResult.orientation?.rotationApplied ?? 0) !== 0;
  const lineBlocks = turned
    ? rawBlocks
    : sortLineBlocksTopological(rawBlocks, ocrResult.imageWidth ?? pageWidth / safeScaleX, ocrResult.imageHeight ?? pageTop / safeScaleY);
  const words = placeWords({ ...ocrResult, lineBlocks }, safeScaleX, safeScaleY, pageTop, placement?.originX ?? 0);
  if (words.length === 0) return words;
  const font = ensureUnicodeFont(page.doc);
  registerFontOnPage(page, font);
  writeTextLayer(page, words, font);
  return words;
}

/** Where the result's pixel grid sits on the page: its top-left corner in user space. */
export interface TextLayerPlacement {
  /** User-space x of the grid's left edge. */
  originX: number;
  /** User-space y of the grid's top edge. */
  top: number;
  /** Keep the result's line order, for a result whose order was set in a frame other than the page's own. */
  keepOrder?: boolean;
}

/**
 * Writes the text layer of a page that was rendered for recognition. The boxes are in the pixels of the displayed
 * page (CropBox, turned by /Rotate), so they are first returned to the unrotated page, whose pixel grid starts at
 * the CropBox's top-left corner and is 72 / dpi points per pixel.
 */
export function injectRenderedPageTextLayer(page: PDFPage, ocrResult: OcrResult, render: RenderedPdfPage): PlacedWord[] {
  const unrotated = mapOcrResultToSource(ocrResult, unrotatedPageGeometry(render));
  const { scaleX, scaleY, originX, top } = unrotatedPageScale(render);
  return injectInvisibleTextLayer(page, unrotated, scaleX, scaleY, { originX, top, keepOrder: true });
}

/** PDF user space unit: 1/72 inch. */
const POINTS_PER_INCH = 72;
const DEFAULT_PDFA_CREATOR = 'FileFairy Lossless Sandwich PDF Engine';
const DEFAULT_PDFA_PRODUCER = 'FileFairy PDF/A Engine';
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

export type DirectPdfAConformance = 'pdfa-2b' | 'pdfa-3b';

export interface PdfADirectEnvelopeDocParams {
  conformance: DirectPdfAConformance;
  title?: string;
  creator?: string;
  producer?: string;
  hasTransparency?: boolean;
  pdfDate?: string;
  xmpDate?: string;
}

/**
 * Returns `'pdfa-2b'` or `'pdfa-3b'` when the request qualifies for single-pass direct PDF/A
 * emission; returns `null` for PDF/A-1b, non-PDF/A requests, or requests with watermark/optimize.
 */
export function directPdfAConformanceForOcr(options: ConversionOptions): DirectPdfAConformance | null {
  if (options.watermark || options.optimize !== undefined) return null;
  const conformance = resolvePdfAConformance(options);
  return conformance === 'pdfa-2b' || conformance === 'pdfa-3b' ? conformance : null;
}

function stripXmlControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_RE, '');
}

function escapeXmlText(text: string): string {
  return stripXmlControlChars(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatUtcDatesBrowserSafe(date: Date): { pdfDate: string; xmpDate: string } {
  const safe = Number.isFinite(date.getTime()) ? date : new Date(0);
  const y = String(Math.min(9999, Math.max(1, safe.getUTCFullYear()))).padStart(4, '0');
  const mo = String(safe.getUTCMonth() + 1).padStart(2, '0');
  const d = String(safe.getUTCDate()).padStart(2, '0');
  const h = String(safe.getUTCHours()).padStart(2, '0');
  const mi = String(safe.getUTCMinutes()).padStart(2, '0');
  const s = String(safe.getUTCSeconds()).padStart(2, '0');
  return {
    pdfDate: `D:${y}${mo}${d}${h}${mi}${s}Z`,
    xmpDate: `${y}-${mo}-${d}T${h}:${mi}:${s}Z`,
  };
}

function randomTrailerIdHex(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (Date.now() + i * 37) & 0xff;
    }
  }
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0').toUpperCase();
  }
  return hex;
}

function decodeOptionalInfoString(info: PDFDict, key: string): string | undefined {
  const raw = info.lookup(PDFName.of(key));
  if (raw instanceof PDFString || raw instanceof PDFHexString) {
    const text = stripXmlControlChars(raw.decodeText());
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

interface SyncedPdfAMetadata {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  creator: string;
  producer: string;
  pdfDate: string;
  xmpDate: string;
}

function syncPdfAInfoDict(doc: PDFDocument, params: PdfADirectEnvelopeDocParams): SyncedPdfAMetadata {
  const infoRef = doc.context.trailerInfo.Info;
  let infoDict = infoRef ? doc.context.lookupMaybe(infoRef, PDFDict) : undefined;
  if (!infoDict) {
    infoDict = doc.context.obj({});
    doc.context.trailerInfo.Info = doc.context.register(infoDict);
  }

  const existingTitle = decodeOptionalInfoString(infoDict, 'Title');
  const existingAuthor = decodeOptionalInfoString(infoDict, 'Author');
  const existingSubject = decodeOptionalInfoString(infoDict, 'Subject');
  const existingKeywords = decodeOptionalInfoString(infoDict, 'Keywords');
  const existingCreator = decodeOptionalInfoString(infoDict, 'Creator');

  const rawTitle = params.title !== undefined ? stripXmlControlChars(params.title) : existingTitle;
  const title = rawTitle && rawTitle.length > 0 ? rawTitle : undefined;
  const creator = stripXmlControlChars(params.creator ?? existingCreator ?? DEFAULT_PDFA_CREATOR);
  const producer = stripXmlControlChars(params.producer ?? DEFAULT_PDFA_PRODUCER);
  const fallbackDates = formatUtcDatesBrowserSafe(new Date());
  const pdfDate = params.pdfDate ?? fallbackDates.pdfDate;
  const xmpDate = params.xmpDate ?? fallbackDates.xmpDate;

  // Remove any unsynchronized or non-standard keys so /Info matches XMP 1:1 (ISO 19005-2 §6.6.4).
  for (const key of [...infoDict.keys()]) {
    infoDict.delete(key);
  }
  if (title !== undefined) infoDict.set(PDFName.of('Title'), PDFHexString.fromText(title));
  if (existingAuthor !== undefined) infoDict.set(PDFName.of('Author'), PDFHexString.fromText(existingAuthor));
  if (existingSubject !== undefined) infoDict.set(PDFName.of('Subject'), PDFHexString.fromText(existingSubject));
  if (existingKeywords !== undefined) infoDict.set(PDFName.of('Keywords'), PDFHexString.fromText(existingKeywords));
  infoDict.set(PDFName.of('Creator'), PDFHexString.fromText(creator));
  infoDict.set(PDFName.of('Producer'), PDFHexString.fromText(producer));
  infoDict.set(PDFName.of('CreationDate'), PDFString.of(pdfDate));
  infoDict.set(PDFName.of('ModDate'), PDFString.of(pdfDate));

  return { title, author: existingAuthor, subject: existingSubject, keywords: existingKeywords, creator, producer, pdfDate, xmpDate };
}

function buildPdfAXmpPacket(conformance: DirectPdfAConformance, meta: SyncedPdfAMetadata): string {
  const part = conformance === 'pdfa-3b' ? '3' : '2';
  const dcLines: string[] = [];
  if (meta.title !== undefined) {
    dcLines.push(`   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXmlText(meta.title)}</rdf:li></rdf:Alt></dc:title>`);
  }
  if (meta.author !== undefined) {
    dcLines.push(`   <dc:creator><rdf:Seq><rdf:li>${escapeXmlText(meta.author)}</rdf:li></rdf:Seq></dc:creator>`);
  }
  if (meta.subject !== undefined) {
    dcLines.push(`   <dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escapeXmlText(meta.subject)}</rdf:li></rdf:Alt></dc:description>`);
  }
  const dcBlock =
    dcLines.length > 0
      ? `  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">\n${dcLines.join('\n')}\n  </rdf:Description>\n`
      : '';
  const keywordsLine = meta.keywords !== undefined ? `   <pdf:Keywords>${escapeXmlText(meta.keywords)}</pdf:Keywords>\n` : '';

  return (
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">\n' +
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n' +
    '  <rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">\n' +
    `   <pdfaid:part>${part}</pdfaid:part>\n` +
    '   <pdfaid:conformance>B</pdfaid:conformance>\n' +
    '  </rdf:Description>\n' +
    dcBlock +
    '  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">\n' +
    `   <xmp:CreatorTool>${escapeXmlText(meta.creator)}</xmp:CreatorTool>\n` +
    `   <xmp:CreateDate>${meta.xmpDate}</xmp:CreateDate>\n` +
    `   <xmp:ModifyDate>${meta.xmpDate}</xmp:ModifyDate>\n` +
    `   <xmp:MetadataDate>${meta.xmpDate}</xmp:MetadataDate>\n` +
    '  </rdf:Description>\n' +
    '  <rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">\n' +
    `   <pdf:Producer>${escapeXmlText(meta.producer)}</pdf:Producer>\n` +
    keywordsLine +
    '  </rdf:Description>\n' +
    ' </rdf:RDF>\n' +
    '</x:xmpmeta>\n' +
    '<?xpacket end="w"?>'
  );
}

/**
 * Browser-safe PDF/A-2b/3b envelope attachment shared by `createLosslessSandwichPdfFromImage` and
 * `pdfa-direct-envelope.ts`: attaches `/OutputIntents` (GTS_PDFA1 + sRGB v2 ICC), uncompressed XMP
 * `/Metadata`, synchronized `/Info`, trailer `/ID`, and page transparency `/Group` when needed.
 */
export function applyPdfADirectEnvelopeToDoc(doc: PDFDocument, params: PdfADirectEnvelopeDocParams): void {
  const synced = syncPdfAInfoDict(doc, params);

  const iccStream = doc.context.flateStream(getPdfASrgbIccProfile(), { N: 3 });
  const iccRef = doc.context.register(iccStream);
  const outputIntent = doc.context.obj({
    Type: 'OutputIntent',
    S: 'GTS_PDFA1',
    OutputConditionIdentifier: PDFString.of(PDFA_SRGB_OUTPUT_CONDITION),
    RegistryName: PDFString.of(PDFA_SRGB_REGISTRY_NAME),
    Info: PDFString.of(PDFA_SRGB_OUTPUT_CONDITION),
    DestOutputProfile: iccRef,
  });
  const outputIntentRef = doc.context.register(outputIntent);
  doc.catalog.set(PDFName.of('OutputIntents'), doc.context.obj([outputIntentRef]));

  const xmpBytes = new TextEncoder().encode(buildPdfAXmpPacket(params.conformance, synced));
  const xmpStream = doc.context.stream(xmpBytes, { Type: 'Metadata', Subtype: 'XML' });
  const existingMetadataRef = doc.catalog.get(PDFName.of('Metadata'));
  if (existingMetadataRef instanceof PDFRef) {
    doc.context.assign(existingMetadataRef, xmpStream);
  } else {
    doc.catalog.set(PDFName.of('Metadata'), doc.context.register(xmpStream));
  }

  if (!doc.context.trailerInfo.ID) {
    const idHex = randomTrailerIdHex();
    doc.context.trailerInfo.ID = doc.context.obj([PDFHexString.of(idHex), PDFHexString.of(idHex)]);
  }

  if (params.hasTransparency === true) {
    for (const page of doc.getPages()) {
      if (!page.node.get(PDFName.of('Group'))) {
        page.node.set(
          PDFName.of('Group'),
          doc.context.obj({ Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' })
        );
      }
    }
  }
}

/** Inspects a materialized image XObject for `/SMask` transparency and unprofiled `/DeviceCMYK`. */
export function embeddedImageColorFlags(
  doc: PDFDocument,
  imageRef: PDFRef
): { hasTransparency: boolean; hasUnprofiledCmyk: boolean } {
  const obj = doc.context.lookup(imageRef);
  if (!(obj instanceof PDFStream)) {
    return { hasTransparency: false, hasUnprofiledCmyk: false };
  }
  const hasTransparency = obj.dict.has(PDFName.of('SMask'));
  const cs = obj.dict.lookup(PDFName.of('ColorSpace'));
  const hasUnprofiledCmyk = cs instanceof PDFName && cs.asString() === '/DeviceCMYK';
  return { hasTransparency, hasUnprofiledCmyk };
}

/**
 * Generates a Lossless Sandwich PDF from a single scanned bitmap image.
 * Uses pdf-lib (zero PDFKit reliance) to embed the visual bitmap at full fidelity
 * and layer invisible searchable text on top, with the page as large as the scan was:
 * pixels x 72 / dpi points, using the resolution the image (or the OCR result) declares and
 * OCR_DEFAULT_DPI when neither does.
 */
export async function createLosslessSandwichPdfFromImage(
  scannedImageBuffer: Buffer | Uint8Array,
  ocrResult: OcrResult,
  options: ConversionOptions = {},
  title: string = 'Searchable Document',
  imagePlan: PdfImagePlan | null = null
): Promise<Buffer> {
  const directConformance = directPdfAConformanceForOcr(options);
  const doc = await PDFDocument.create({ updateMetadata: directConformance === null });
  doc.setTitle(title);
  doc.setCreator(DEFAULT_PDFA_CREATOR);

  // Embed image: try PNG or JPG based on magic bytes
  const isJpg =
    scannedImageBuffer.length > 3 &&
    scannedImageBuffer[0] === 0xff &&
    scannedImageBuffer[1] === 0xd8 &&
    scannedImageBuffer[2] === 0xff;

  // A JPEG is embedded as its own DCT data, and a PNG as its own compressed rows when the caller planned that
  // (pdf-image-passthrough.ts, which needs Node and so stays out of this browser-safe module); any other PNG is
  // decoded and re-encoded.
  let imageRef: PDFRef;
  let imgWidth: number;
  let imgHeight: number;
  let hasTransparency = false;
  let hasUnprofiledCmyk = false;
  if (imagePlan !== null) {
    imageRef = embedImagePlan(doc, imagePlan);
    imgWidth = imagePlan.width;
    imgHeight = imagePlan.height;
  } else {
    const embedBytes =
      scannedImageBuffer.byteOffset === 0 && scannedImageBuffer.byteLength === scannedImageBuffer.buffer.byteLength
        ? scannedImageBuffer
        : Uint8Array.from(scannedImageBuffer);
    const embeddedImage = isJpg ? await doc.embedJpg(embedBytes) : await doc.embedPng(embedBytes);
    if (directConformance !== null) {
      await embeddedImage.embed();
      const flags = embeddedImageColorFlags(doc, embeddedImage.ref);
      hasTransparency = flags.hasTransparency;
      hasUnprofiledCmyk = flags.hasUnprofiledCmyk;
    }
    imageRef = embeddedImage.ref;
    imgWidth = embeddedImage.width;
    imgHeight = embeddedImage.height;
  }
  const { dpi } = ocrResult.imageDpi ?? resolveImageDpi(scannedImageBuffer);
  const pointsPerPixel = POINTS_PER_INCH / dpi;
  const pageWidth = imgWidth * pointsPerPixel;
  const pageHeight = imgHeight * pointsPerPixel;

  const page = doc.addPage([pageWidth, pageHeight]);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(pageWidth, 0, 0, pageHeight, 0, 0),
    drawObject(page.node.newXObject('Image', imageRef)),
    popGraphicsState()
  );

  // The result's boxes are in the pixels of the scan it was made from.
  const [scaleX, scaleY] = [pageWidth / (ocrResult.imageWidth || imgWidth), pageHeight / (ocrResult.imageHeight || imgHeight)];
  const placed = injectInvisibleTextLayer(page, ocrResult, scaleX, scaleY);
  if (options.ocrDeskew !== false) levelPageToText(page, placed);
  const rotation = ocrResult.orientation?.rotationApplied ?? 0;
  if (options.ocrDetectOrientation === true && (rotation === 90 || rotation === 180 || rotation === 270)) {
    page.setRotation(degrees(rotation));
  }

  if (directConformance !== null && !hasUnprofiledCmyk) {
    applyPdfADirectEnvelopeToDoc(doc, {
      conformance: directConformance,
      title,
      creator: DEFAULT_PDFA_CREATOR,
      hasTransparency,
    });
    return Buffer.from(await doc.save({ useObjectStreams: false }));
  }

  const pdfBytes = await doc.save();
  return Buffer.from(pdfBytes);
}
