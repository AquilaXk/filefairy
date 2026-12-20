/**
 * Bounded PDF content stream tokenizer, graphics/text state tracker, and physical text-operator exciser.
 * Removes intersecting text operators/glyphs (splitting `TJ`/`Tj` cleanly while preserving unredacted spans),
 * detects intersecting raster/form XObjects and Type3 text, and paints solid opaque redaction fills.
 */
import { Encodings, Font, FontNames } from '@pdf-lib/standard-fonts';
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  type PDFDocument,
} from 'pdf-lib';
import { InflateBudget, inflatePdfFlate } from '../bounded-inflate';
import { multiplyPdfMatrix } from '../office/affine';
import { decodeAscii85, decodeAsciiHex } from '../pdf-filters';
import { CHAR_SPACE, CHAR_LF, CHAR_CR, isDigit, isWhite } from '../pdf-values';
import type { ParsedPdfColor } from './color';
import type { PdfRedactionRect } from './redact-patterns';

const MAX_TOKENS_PER_STREAM = 1_500_000;
const MAX_GRAPHICS_STACK_DEPTH = 256;
const MAX_INHERITED_PARENT_HOPS = 64;
const MAX_CID_WIDTH_STEPS = 65_536;
const DEFAULT_ASCENT = 0.9;
const DEFAULT_DESCENT = -0.25;
const GLYPH_MIN_OVERLAP_FRACTION = 0.15;
const CENTER_TOLERANCE_PT = 0.35;
const DELIMITER_CHARS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);

const ESCAPE_CHAR_MAP: Readonly<Record<number, number>> = {
  0x6e: 0x0a, // \n
  0x72: 0x0d, // \r
  0x74: 0x09, // \t
  0x62: 0x08, // \b
  0x66: 0x0c, // \f
};

type Matrix2D = [number, number, number, number, number, number];

interface TextState {
  ctm: Matrix2D;
  charSpace: number;
  wordSpace: number;
  scale: number;
  leading: number;
  fontName: string | null;
  fontSize: number;
  rise: number;
}

interface PdfFontInfo {
  twoByte: boolean;
  isType3: boolean;
  ascent: number;
  descent: number;
  defaultWidth: number;
  widths: Map<number, number>;
  spaceCodes: Set<number>;
}

type XObjectInfo =
  | { kind: 'image' }
  | { kind: 'form'; bbox: [number, number, number, number] | null; matrix: Matrix2D };

type StreamToken =
  | { kind: 'number'; numValue: number; start: number; end: number }
  | { kind: 'name'; name: string; start: number; end: number }
  | { kind: 'string'; bytes: Buffer; start: number; end: number }
  | { kind: 'hex'; bytes: Buffer; start: number; end: number }
  | { kind: 'arrayStart' | 'arrayEnd' | 'dictStart' | 'dictEnd' | 'inlineImage'; start: number; end: number }
  | { kind: 'operator'; op: string; start: number; end: number };

type StreamOperand =
  | number
  | string
  | { kind: 'str'; bytes: Buffer }
  | { kind: 'array'; items: Array<{ kind: 'str'; bytes: Buffer } | { kind: 'adj'; tjValue: number }> };

export type StreamRedactionOutcome =
  | { outcome: 'redacted'; streamBytes: Buffer }
  | { outcome: 'escalate'; reason: string };

const STANDARD_FONT_MAP: Readonly<Record<string, FontNames>> = {
  Courier: FontNames.Courier,
  'Courier-Bold': FontNames.CourierBold,
  'Courier-Oblique': FontNames.CourierOblique,
  'Courier-BoldOblique': FontNames.CourierBoldOblique,
  Helvetica: FontNames.Helvetica,
  'Helvetica-Bold': FontNames.HelveticaBold,
  'Helvetica-Oblique': FontNames.HelveticaOblique,
  'Helvetica-BoldOblique': FontNames.HelveticaBoldOblique,
  'Times-Roman': FontNames.TimesRoman,
  'Times-Bold': FontNames.TimesRomanBold,
  'Times-Italic': FontNames.TimesRomanItalic,
  'Times-BoldItalic': FontNames.TimesRomanBoldItalic,
  Symbol: FontNames.Symbol,
  ZapfDingbats: FontNames.ZapfDingbats,
};

const standardFontCache = new Map<FontNames, Font>();

function loadStandardFont(name: FontNames): Font {
  let cached = standardFontCache.get(name);
  if (!cached) {
    cached = Font.load(name);
    standardFontCache.set(name, cached);
  }
  return cached;
}

function transformPoint(x: number, y: number, m: Matrix2D): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function transformedBounds(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  m: Matrix2D
): { x0: number; y0: number; x1: number; y1: number } {
  const c1 = transformPoint(x0, y0, m);
  const c2 = transformPoint(x1, y0, m);
  const c3 = transformPoint(x0, y1, m);
  const c4 = transformPoint(x1, y1, m);
  return {
    x0: Math.min(c1[0], c2[0], c3[0], c4[0]),
    y0: Math.min(c1[1], c2[1], c3[1], c4[1]),
    x1: Math.max(c1[0], c2[0], c3[0], c4[0]),
    y1: Math.max(c1[1], c2[1], c3[1], c4[1]),
  };
}

interface IndexedRedactionRects {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Sorted ascending by `x0 = r.x - tol`. */
  sorted: readonly PdfRedactionRect[];
  x0: Float64Array;
  x1: Float64Array;
  y0: Float64Array;
  y1: Float64Array;
  /** Prefix maximum of `x1[0..i]` for O(log R) sweep pruning. */
  prefixMaxX1: Float64Array;
}

const redactionRectIndexCache = new WeakMap<readonly PdfRedactionRect[], IndexedRedactionRects>();

function getRedactionRectIndex(rects: readonly PdfRedactionRect[]): IndexedRedactionRects {
  const cached = redactionRectIndexCache.get(rects);
  if (cached && cached.sorted.length === rects.length) return cached;
  const n = rects.length;
  const entries = rects.map((r) => {
    const tol = r.fromPattern ? CENTER_TOLERANCE_PT : 0;
    return { r, x0: r.x - tol, x1: r.x + r.width + tol, y0: r.y - tol, y1: r.y + r.height + tol };
  });
  entries.sort((a, b) => a.x0 - b.x0);
  const sorted: PdfRedactionRect[] = new Array(n);
  const x0 = new Float64Array(n);
  const x1 = new Float64Array(n);
  const y0 = new Float64Array(n);
  const y1 = new Float64Array(n);
  const prefixMaxX1 = new Float64Array(n);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let runningMaxX1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const e = entries[i];
    sorted[i] = e.r;
    x0[i] = e.x0;
    x1[i] = e.x1;
    y0[i] = e.y0;
    y1[i] = e.y1;
    if (e.x0 < minX) minX = e.x0;
    if (e.y0 < minY) minY = e.y0;
    if (e.x1 > maxX) maxX = e.x1;
    if (e.y1 > maxY) maxY = e.y1;
    if (e.x1 > runningMaxX1) runningMaxX1 = e.x1;
    prefixMaxX1[i] = runningMaxX1;
  }
  const built: IndexedRedactionRects = { minX, minY, maxX, maxY, sorted, x0, x1, y0, y1, prefixMaxX1 };
  redactionRectIndexCache.set(rects, built);
  return built;
}

/** Upper bound: count of indices `i` with `arr[i] <= limit`. */
function upperBoundLe(arr: Float64Array, limit: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function rectIntersectsAny(
  box: { x0: number; y0: number; x1: number; y1: number },
  rects: readonly PdfRedactionRect[]
): boolean {
  if (rects.length === 0) return false;
  if (rects.length <= 4) {
    for (const r of rects) {
      if (box.x1 > r.x && box.x0 < r.x + r.width && box.y1 > r.y && box.y0 < r.y + r.height) {
        return true;
      }
    }
    return false;
  }
  const idx = getRedactionRectIndex(rects);
  if (box.x1 <= idx.minX || box.x0 >= idx.maxX || box.y1 <= idx.minY || box.y0 >= idx.maxY) return false;
  const end = upperBoundLe(idx.x0, box.x1);
  for (let i = end - 1; i >= 0; i--) {
    if (idx.prefixMaxX1[i] <= box.x0) break;
    if (idx.x1[i] <= box.x0 || idx.y1[i] <= box.y0 || idx.y0[i] >= box.y1) continue;
    const r = idx.sorted[i];
    if (box.x1 > r.x && box.x0 < r.x + r.width && box.y1 > r.y && box.y0 < r.y + r.height) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if any rect in `rects` covers at least `minFraction` of `area` inside `box`,
 * using the cached x-sorted spatial index when `rects.length > 4`.
 */
export function boxMeetsOverlapFraction(
  box: { x0: number; y0: number; x1: number; y1: number },
  area: number,
  rects: readonly PdfRedactionRect[],
  minFraction: number
): boolean {
  if (rects.length === 0) return false;
  if (rects.length <= 4) {
    for (const r of rects) {
      const ix = Math.max(0, Math.min(box.x1, r.x + r.width) - Math.max(box.x0, r.x));
      const iy = Math.max(0, Math.min(box.y1, r.y + r.height) - Math.max(box.y0, r.y));
      if ((ix * iy) / area >= minFraction) return true;
    }
    return false;
  }
  const idx = getRedactionRectIndex(rects);
  if (box.x1 <= idx.minX || box.x0 >= idx.maxX || box.y1 <= idx.minY || box.y0 >= idx.maxY) return false;
  const end = upperBoundLe(idx.x0, box.x1);
  for (let i = end - 1; i >= 0; i--) {
    if (idx.prefixMaxX1[i] <= box.x0) break;
    if (idx.x1[i] <= box.x0 || idx.y1[i] <= box.y0 || idx.y0[i] >= box.y1) continue;
    const r = idx.sorted[i];
    const ix = Math.max(0, Math.min(box.x1, r.x + r.width) - Math.max(box.x0, r.x));
    const iy = Math.max(0, Math.min(box.y1, r.y + r.height) - Math.max(box.y0, r.y));
    if ((ix * iy) / area >= minFraction) return true;
  }
  return false;
}

function glyphIntersectsAny(
  box: { x0: number; y0: number; x1: number; y1: number },
  rects: readonly PdfRedactionRect[]
): boolean {
  if (rects.length === 0) return false;
  const cx = (box.x0 + box.x1) / 2;
  const cy = (box.y0 + box.y1) / 2;
  const glyphW = Math.max(0.01, box.x1 - box.x0);
  const glyphH = Math.max(0.01, box.y1 - box.y0);
  const glyphArea = glyphW * glyphH;

  if (rects.length <= 4) {
    for (const r of rects) {
      const tol = r.fromPattern ? CENTER_TOLERANCE_PT : 0;
      if (cx >= r.x - tol && cx <= r.x + r.width + tol && cy >= r.y - tol && cy <= r.y + r.height + tol) {
        return true;
      }
      const ix = Math.max(0, Math.min(box.x1, r.x + r.width) - Math.max(box.x0, r.x));
      const iy = Math.max(0, Math.min(box.y1, r.y + r.height) - Math.max(box.y0, r.y));
      if ((ix * iy) / glyphArea >= GLYPH_MIN_OVERLAP_FRACTION) {
        return true;
      }
    }
    return false;
  }

  const idx = getRedactionRectIndex(rects);
  const minNeedX = Math.min(box.x0, box.x1, cx);
  const maxNeedX = Math.max(box.x0, box.x1, cx);
  const minNeedY = Math.min(box.y0, box.y1, cy);
  const maxNeedY = Math.max(box.y0, box.y1, cy);
  if (maxNeedX < idx.minX || minNeedX > idx.maxX || maxNeedY < idx.minY || minNeedY > idx.maxY) return false;
  const end = upperBoundLe(idx.x0, maxNeedX);
  for (let i = end - 1; i >= 0; i--) {
    if (idx.prefixMaxX1[i] < minNeedX) break;
    if (idx.x1[i] < minNeedX) continue;
    if (idx.y1[i] < minNeedY || idx.y0[i] > maxNeedY) continue;
    const r = idx.sorted[i];
    if (cx >= idx.x0[i] && cx <= idx.x1[i] && cy >= idx.y0[i] && cy <= idx.y1[i]) {
      return true;
    }
    const ix = Math.max(0, Math.min(box.x1, r.x + r.width) - Math.max(box.x0, r.x));
    const iy = Math.max(0, Math.min(box.y1, r.y + r.height) - Math.max(box.y0, r.y));
    if ((ix * iy) / glyphArea >= GLYPH_MIN_OVERLAP_FRACTION) {
      return true;
    }
  }
  return false;
}

function isOctalDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x37;
}

function consumeEscapedByte(content: string, pos: number, out: number[]): number {
  if (pos >= content.length) return pos;
  const esc = content.charCodeAt(pos);
  if (esc === CHAR_CR) return pos + (content.charCodeAt(pos + 1) === CHAR_LF ? 2 : 1);
  if (esc === CHAR_LF) return pos + 1;
  if (isOctalDigit(esc)) {
    let octal = esc - 0x30;
    let cur = pos + 1;
    for (let step = 0; step < 2 && cur < content.length && isOctalDigit(content.charCodeAt(cur)); step++) {
      octal = octal * 8 + (content.charCodeAt(cur) - 0x30);
      cur++;
    }
    out.push(octal & 0xff);
    return cur;
  }
  out.push((ESCAPE_CHAR_MAP[esc] ?? esc) & 0xff);
  return pos + 1;
}

function parseLiteralString(content: string, start: number): { bytes: Buffer; end: number } {
  let pos = start + 1;
  let depth = 1;
  const out: number[] = [];

  while (pos < content.length && depth > 0) {
    const ch = content.charCodeAt(pos);
    if (ch === 0x5c) {
      pos = consumeEscapedByte(content, pos + 1, out);
      continue;
    }
    if (ch === 0x28) {
      depth++;
      out.push(ch);
      pos++;
      continue;
    }
    if (ch === 0x29) {
      depth--;
      pos++;
      if (depth > 0) out.push(ch);
      continue;
    }
    out.push(ch & 0xff);
    pos++;
  }
  return { bytes: Buffer.from(out), end: pos };
}

function parseHexString(content: string, start: number): { bytes: Buffer; end: number } {
  let pos = start + 1;
  let hex = '';
  while (pos < content.length) {
    const code = content.charCodeAt(pos);
    if (code === 0x3e) {
      pos++;
      break;
    }
    if (!isWhite(code)) hex += content[pos];
    pos++;
  }
  if (hex.length % 2 === 1) hex += '0';
  const clean = hex.replace(/[^0-9A-Fa-f]/g, '0');
  return { bytes: Buffer.from(clean, 'hex'), end: pos };
}

function unescapePdfName(raw: string): string {
  return raw.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
}

function findInlineImageEnd(content: string, from: number): number {
  const eiRegex = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
  eiRegex.lastIndex = from;
  const match = eiRegex.exec(content);
  return match ? match.index + 3 : content.length;
}

function isTokenStop(code: number, ch: string): boolean {
  return isWhite(code) || DELIMITER_CHARS.has(ch);
}

function skipCommentLine(content: string, pos: number): number {
  const nl = content.indexOf('\n', pos);
  const cr = content.indexOf('\r', pos);
  if (nl < 0 && cr < 0) return content.length;
  if (nl >= 0 && cr >= 0) return Math.min(nl, cr) + 1;
  return Math.max(nl, cr) + 1;
}

function skipInlineImageSequence(content: string, afterBI: number): number {
  let pos = afterBI;
  while (pos < content.length) {
    const code = content.charCodeAt(pos);
    if (isWhite(code)) {
      pos++;
      continue;
    }
    const ch = content[pos];
    if (ch === '(') {
      pos = parseLiteralString(content, pos).end;
      continue;
    }
    if (ch === '<' && content[pos + 1] !== '<') {
      pos = parseHexString(content, pos).end;
      continue;
    }
    if (!DELIMITER_CHARS.has(ch)) {
      const start = pos;
      while (pos < content.length && !isTokenStop(content.charCodeAt(pos), content[pos])) pos++;
      if (content.slice(start, pos) === 'ID') return findInlineImageEnd(content, pos);
      continue;
    }
    pos++;
  }
  return content.length;
}

function parseNumericToken(raw: string): number | null {
  const first = raw[0];
  if (!isDigit(raw.charCodeAt(0)) && first !== '+' && first !== '-' && first !== '.') return null;
  if (raw === '+' || raw === '-' || raw === '.') return null;
  const val = Number(raw);
  return Number.isFinite(val) ? val : null;
}

function nextStreamToken(content: string, pos: number): { token: StreamToken | null; nextPos: number } {
  const ch = content[pos];
  if (ch === '%') return { token: null, nextPos: skipCommentLine(content, pos) };
  if (ch === '(') {
    const { bytes, end } = parseLiteralString(content, pos);
    return { token: { kind: 'string', bytes, start: pos, end }, nextPos: end };
  }
  if (ch === '<') {
    if (content[pos + 1] === '<') {
      return { token: { kind: 'dictStart', start: pos, end: pos + 2 }, nextPos: pos + 2 };
    }
    const { bytes, end } = parseHexString(content, pos);
    return { token: { kind: 'hex', bytes, start: pos, end }, nextPos: end };
  }
  if (ch === '>') {
    if (content[pos + 1] === '>') {
      return { token: { kind: 'dictEnd', start: pos, end: pos + 2 }, nextPos: pos + 2 };
    }
    return { token: null, nextPos: pos + 1 };
  }
  if (ch === '[' || ch === ']') {
    const kind = ch === '[' ? 'arrayStart' : 'arrayEnd';
    return { token: { kind, start: pos, end: pos + 1 }, nextPos: pos + 1 };
  }
  if (ch === '/') {
    let end = pos + 1;
    while (end < content.length && !isTokenStop(content.charCodeAt(end), content[end])) end++;
    return { token: { kind: 'name', name: unescapePdfName(content.slice(pos + 1, end)), start: pos, end }, nextPos: end };
  }
  if (ch === '{' || ch === '}' || ch === ')') return { token: null, nextPos: pos + 1 };

  let end = pos;
  while (end < content.length && !isTokenStop(content.charCodeAt(end), content[end])) end++;
  const raw = content.slice(pos, end);
  if (raw === 'BI') {
    const imgEnd = skipInlineImageSequence(content, end);
    return { token: { kind: 'inlineImage', start: pos, end: imgEnd }, nextPos: imgEnd };
  }
  const numVal = parseNumericToken(raw);
  if (numVal !== null) return { token: { kind: 'number', numValue: numVal, start: pos, end }, nextPos: end };
  return { token: { kind: 'operator', op: raw, start: pos, end }, nextPos: end };
}

function tokenizeStream(content: string): StreamToken[] | null {
  const tokens: StreamToken[] = [];
  let pos = 0;
  while (pos < content.length) {
    if (isWhite(content.charCodeAt(pos))) {
      pos++;
      continue;
    }
    if (tokens.length >= MAX_TOKENS_PER_STREAM) return null;
    const { token, nextPos } = nextStreamToken(content, pos);
    if (token !== null) tokens.push(token);
    pos = nextPos;
  }
  return tokens;
}

function decodePdfStreamBytes(rawStream: PDFRawStream, budget: InflateBudget, label: string): Buffer | null {
  let data: Buffer = Buffer.from(rawStream.getContents());
  const filterObj = rawStream.dict.get(PDFName.of('Filter'));
  const filters: string[] = [];
  if (filterObj instanceof PDFName) filters.push(filterObj.decodeText());
  else if (filterObj instanceof PDFArray) {
    for (let i = 0; i < filterObj.size(); i++) {
      const item = filterObj.get(i);
      if (item instanceof PDFName) filters.push(item.decodeText());
    }
  } else if (filterObj !== undefined) {
    return null;
  }

  for (const name of filters) {
    if (name === 'FlateDecode' || name === 'Fl') data = inflatePdfFlate(data, { label, budget });
    else if (name === 'ASCIIHexDecode' || name === 'AHx') data = decodeAsciiHex(data, label, budget);
    else if (name === 'ASCII85Decode' || name === 'A85') data = decodeAscii85(data, label, budget);
    else return null;
  }
  if (filters.length === 0) budget.charge(data.length, label);
  return data;
}

function getNumber(pdfDoc: PDFDocument, value: unknown): number | undefined {
  const num = pdfDoc.context.lookupMaybe(value as never, PDFNumber);
  return num ? num.asNumber() : undefined;
}

function collectInheritedResources(pdfDoc: PDFDocument, pageNode: PDFDict): PDFDict | undefined {
  let current: PDFDict | undefined = pageNode;
  for (let hop = 0; hop < MAX_INHERITED_PARENT_HOPS && current; hop++) {
    const res = pdfDoc.context.lookupMaybe(current.get(PDFName.of('Resources')), PDFDict);
    if (res) return res;
    current = pdfDoc.context.lookupMaybe(current.get(PDFName.of('Parent')), PDFDict);
  }
  return undefined;
}

function parseCidWidths(pdfDoc: PDFDocument, wArr: PDFArray): Map<number, number> {
  const widths = new Map<number, number>();
  let steps = 0;
  for (let i = 0; i + 1 < wArr.size() && steps < MAX_CID_WIDTH_STEPS; i += 2) {
    steps++;
    const start = getNumber(pdfDoc, wArr.get(i));
    if (start === undefined || !Number.isInteger(start)) break;
    const second = pdfDoc.context.lookup(wArr.get(i + 1));
    if (second instanceof PDFArray) {
      const limit = Math.min(second.size(), MAX_CID_WIDTH_STEPS - steps);
      for (let j = 0; j < limit; j++) {
        steps++;
        const w = getNumber(pdfDoc, second.get(j));
        if (w !== undefined) widths.set(start + j, w);
      }
    } else if (second instanceof PDFNumber && i + 2 < wArr.size()) {
      const end = second.asNumber();
      const w = getNumber(pdfDoc, wArr.get(i + 2));
      i++;
      if (w !== undefined && end >= start && end - start <= MAX_CID_WIDTH_STEPS) {
        for (let cid = start; cid <= end && steps < MAX_CID_WIDTH_STEPS; cid++) {
          steps++;
          widths.set(cid, w);
        }
      }
    }
  }
  return widths;
}

function buildType0FontInfo(pdfDoc: PDFDocument, fontDict: PDFDict, budget: InflateBudget): PdfFontInfo {
  const enc = pdfDoc.context.lookup(fontDict.get(PDFName.of('Encoding')));
  let twoByte = true;
  if (enc instanceof PDFRawStream) {
    const decoded = decodePdfStreamBytes(enc, budget, 'Font CMap');
    if (decoded && /1\s+begincodespacerange\s*<[0-9A-Fa-f]{2}>/.test(decoded.toString('latin1'))) {
      twoByte = false;
    }
  }
  const descArr = pdfDoc.context.lookupMaybe(fontDict.get(PDFName.of('DescendantFonts')), PDFArray);
  const cidDict = descArr && descArr.size() > 0 ? pdfDoc.context.lookupMaybe(descArr.get(0), PDFDict) : undefined;
  const dw = (cidDict ? getNumber(pdfDoc, cidDict.get(PDFName.of('DW'))) : undefined) ?? 1000;
  const wArr = cidDict ? pdfDoc.context.lookupMaybe(cidDict.get(PDFName.of('W')), PDFArray) : undefined;
  const widths = wArr ? parseCidWidths(pdfDoc, wArr) : new Map<number, number>();
  const fd = cidDict ? pdfDoc.context.lookupMaybe(cidDict.get(PDFName.of('FontDescriptor')), PDFDict) : undefined;
  const asc = (fd ? getNumber(pdfDoc, fd.get(PDFName.of('Ascent'))) : undefined) ?? 900;
  const desc = (fd ? getNumber(pdfDoc, fd.get(PDFName.of('Descent'))) : undefined) ?? -250;
  return {
    twoByte,
    isType3: false,
    ascent: asc / 1000,
    descent: desc / 1000,
    defaultWidth: dw,
    widths,
    spaceCodes: new Set([CHAR_SPACE]),
  };
}

function buildSimpleFontInfo(pdfDoc: PDFDocument, fontDict: PDFDict, isType3: boolean): PdfFontInfo {
  const widths = new Map<number, number>();
  const baseName = pdfDoc.context.lookupMaybe(fontDict.get(PDFName.of('BaseFont')), PDFName)?.decodeText() ?? '';
  const stdName = STANDARD_FONT_MAP[baseName];
  const stdFont = stdName ? loadStandardFont(stdName) : undefined;
  const fd = pdfDoc.context.lookupMaybe(fontDict.get(PDFName.of('FontDescriptor')), PDFDict);
  const fdAsc = fd ? getNumber(pdfDoc, fd.get(PDFName.of('Ascent'))) : undefined;
  const fdDesc = fd ? getNumber(pdfDoc, fd.get(PDFName.of('Descent'))) : undefined;
  let ascent = DEFAULT_ASCENT;
  if (fdAsc !== undefined) ascent = fdAsc / 1000;
  else if (typeof stdFont?.Ascender === 'number') ascent = stdFont.Ascender / 1000;

  let descent = DEFAULT_DESCENT;
  if (fdDesc !== undefined) descent = fdDesc / 1000;
  else if (typeof stdFont?.Descender === 'number') descent = stdFont.Descender / 1000;

  if (stdFont) {
    for (let code = 32; code <= 255; code++) {
      try {
        const w = stdFont.getWidthOfGlyph(Encodings.WinAnsi.encodeUnicodeCodePoint(code).name);
        if (typeof w === 'number') widths.set(code, w);
      } catch {
        // Unmapped code point falls back to MissingWidth
      }
    }
  }

  const firstChar = getNumber(pdfDoc, fontDict.get(PDFName.of('FirstChar')));
  const widthsArr = pdfDoc.context.lookupMaybe(fontDict.get(PDFName.of('Widths')), PDFArray);
  if (firstChar !== undefined && widthsArr) {
    for (let i = 0; i < widthsArr.size() && i < 256; i++) {
      const w = getNumber(pdfDoc, widthsArr.get(i));
      if (w !== undefined) widths.set(firstChar + i, w);
    }
  }

  const missingW = (fd ? getNumber(pdfDoc, fd.get(PDFName.of('MissingWidth'))) : undefined) ?? 550;
  return { twoByte: false, isType3, ascent, descent, defaultWidth: missingW, widths, spaceCodes: new Set([CHAR_SPACE]) };
}

function buildFontInfo(pdfDoc: PDFDocument, fontDict: PDFDict, budget: InflateBudget): PdfFontInfo {
  const subtype = pdfDoc.context.lookupMaybe(fontDict.get(PDFName.of('Subtype')), PDFName)?.decodeText();
  if (subtype === 'Type0') return buildType0FontInfo(pdfDoc, fontDict, budget);
  return buildSimpleFontInfo(pdfDoc, fontDict, subtype === 'Type3');
}

function readStrictNumArray(pdfDoc: PDFDocument, arr: PDFArray | undefined, len: number): number[] | null {
  if (!arr || arr.size() < len) return null;
  const result: number[] = [];
  for (let i = 0; i < len; i++) {
    const val = getNumber(pdfDoc, arr.get(i));
    if (val === undefined || !Number.isFinite(val)) return null;
    result.push(val);
  }
  return result;
}

function buildResourceTables(
  pdfDoc: PDFDocument,
  resources: PDFDict | undefined,
  budget: InflateBudget
): { fonts: Map<string, PdfFontInfo>; xobjects: Map<string, XObjectInfo> } {
  const fonts = new Map<string, PdfFontInfo>();
  const xobjects = new Map<string, XObjectInfo>();
  if (!resources) return { fonts, xobjects };

  const fontDict = pdfDoc.context.lookupMaybe(resources.get(PDFName.of('Font')), PDFDict);
  if (fontDict) {
    for (const [key, val] of fontDict.entries()) {
      const resolved = pdfDoc.context.lookupMaybe(val, PDFDict);
      if (resolved) fonts.set(key.decodeText(), buildFontInfo(pdfDoc, resolved, budget));
    }
  }

  const xobjDict = pdfDoc.context.lookupMaybe(resources.get(PDFName.of('XObject')), PDFDict);
  if (xobjDict) {
    for (const [key, val] of xobjDict.entries()) {
      const stream = pdfDoc.context.lookup(val);
      if (!(stream instanceof PDFRawStream)) continue;
      const subtype = pdfDoc.context.lookupMaybe(stream.dict.get(PDFName.of('Subtype')), PDFName)?.decodeText();
      const name = key.decodeText();
      if (subtype === 'Image') {
        xobjects.set(name, { kind: 'image' });
      } else if (subtype === 'Form') {
        const bboxArr = pdfDoc.context.lookupMaybe(stream.dict.get(PDFName.of('BBox')), PDFArray);
        const bbox = readStrictNumArray(pdfDoc, bboxArr, 4) as [number, number, number, number] | null;
        const rawMatrix = stream.dict.get(PDFName.of('Matrix'));
        let matrix: Matrix2D | null = [1, 0, 0, 1, 0, 0];
        if (rawMatrix !== undefined) {
          matrix = readStrictNumArray(pdfDoc, pdfDoc.context.lookupMaybe(rawMatrix, PDFArray), 6) as Matrix2D | null;
        }
        xobjects.set(name, {
          kind: 'form',
          bbox: bbox && matrix ? bbox : null,
          matrix: matrix ?? [1, 0, 0, 1, 0, 0],
        });
      }
    }
  }

  return { fonts, xobjects };
}

const DEFAULT_FONT_INFO: PdfFontInfo = {
  twoByte: false,
  isType3: false,
  ascent: DEFAULT_ASCENT,
  descent: DEFAULT_DESCENT,
  defaultWidth: 550,
  widths: new Map(),
  spaceCodes: new Set([CHAR_SPACE]),
};

function glyphUnitsOf(
  bytes: Buffer,
  font: PdfFontInfo,
  state: TextState
): Array<{ codeBytes: Buffer; textSpaceAdvance: number }> {
  const units: Array<{ codeBytes: Buffer; textSpaceAdvance: number }> = [];
  const step = font.twoByte ? 2 : 1;
  const hScale = state.scale / 100;

  for (let i = 0; i < bytes.length; i += step) {
    const code = step === 2 && i + 1 < bytes.length ? (bytes[i] << 8) | bytes[i + 1] : bytes[i];
    const codeBytes = bytes.subarray(i, Math.min(bytes.length, i + step));
    const widthUnits = font.widths.get(code) ?? font.defaultWidth;
    const isSpace = !font.twoByte && font.spaceCodes.has(code);
    const wordAdd = isSpace ? state.wordSpace : 0;
    const tx = ((widthUnits / 1000) * state.fontSize + state.charSpace + wordAdd) * hScale;
    units.push({ codeBytes, textSpaceAdvance: tx });
  }
  return units;
}

interface TextItemEval {
  chunks: Array<{ kind: 'hex'; buf: Buffer } | { kind: 'kern'; textSpaceDx: number }>;
  anyRemoved: boolean;
  anyType3Hit: boolean;
}

function evaluateTextUnits(
  elements: Array<{ kind: 'str'; bytes: Buffer } | { kind: 'adj'; tjValue: number }>,
  font: PdfFontInfo,
  state: TextState,
  tm: Matrix2D,
  pageRects: readonly PdfRedactionRect[]
): { evalResult: TextItemEval; nextTm: Matrix2D } {
  let curTm = tm;
  const denom = state.fontSize * (state.scale / 100);
  const ascY = font.ascent * state.fontSize + state.rise;
  const descY = font.descent * state.fontSize + state.rise;

  const chunks: TextItemEval['chunks'] = [];
  let keptBytes: Buffer[] = [];
  let removedDx = 0;
  let anyRemoved = false;
  let anyType3Hit = false;

  const flushKept = (): void => {
    if (keptBytes.length > 0) {
      chunks.push({ kind: 'hex', buf: Buffer.concat(keptBytes) });
      keptBytes = [];
    }
  };
  const flushRemoved = (): void => {
    if (Math.abs(removedDx) > 1e-4) {
      chunks.push({ kind: 'kern', textSpaceDx: removedDx });
      removedDx = 0;
    }
  };

  for (const elem of elements) {
    if (elem.kind === 'adj') {
      const dx = (-elem.tjValue / 1000) * denom;
      curTm = multiplyPdfMatrix([1, 0, 0, 1, dx, 0], curTm);
      if (keptBytes.length > 0 || !anyRemoved) {
        flushKept();
        chunks.push({ kind: 'kern', textSpaceDx: dx });
      } else {
        removedDx += dx;
      }
      continue;
    }

    for (const unit of glyphUnitsOf(elem.bytes, font, state)) {
      const box = transformedBounds(0, descY, unit.textSpaceAdvance, ascY, multiplyPdfMatrix(curTm, state.ctm));
      curTm = multiplyPdfMatrix([1, 0, 0, 1, unit.textSpaceAdvance, 0], curTm);
      if (glyphIntersectsAny(box, pageRects)) {
        if (font.isType3) anyType3Hit = true;
        anyRemoved = true;
        flushKept();
        removedDx += unit.textSpaceAdvance;
      } else {
        flushRemoved();
        keptBytes.push(unit.codeBytes);
      }
    }
  }

  flushKept();
  flushRemoved();
  return { evalResult: { chunks, anyRemoved, anyType3Hit }, nextTm: curTm };
}

function serializeRewrittenTj(evalResult: TextItemEval, state: TextState, prefixOps: string): string {
  const denom = state.fontSize * (state.scale / 100);
  if (Math.abs(denom) < 1e-9) return prefixOps;

  const parts: string[] = [];
  let hasHex = false;
  let totalKernOnly = 0;
  for (const chunk of evalResult.chunks) {
    if (chunk.kind === 'hex') {
      hasHex = true;
      parts.push(`<${chunk.buf.toString('hex')}>`);
    } else {
      totalKernOnly += chunk.textSpaceDx;
      const tjNum = (-chunk.textSpaceDx * 1000) / denom;
      if (Math.abs(tjNum) > 0.001) parts.push(tjNum.toFixed(3));
    }
  }

  if (!hasHex) {
    if (Math.abs(totalKernOnly) > 1e-4) {
      return `${prefixOps}[ ${((-totalKernOnly * 1000) / denom).toFixed(3)} ] TJ\n`;
    }
    return prefixOps;
  }
  return `${prefixOps}[ ${parts.join(' ')} ] TJ\n`;
}

function encodeWinAnsiHex(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes.push(code >= 0x20 && code <= 0xff ? code : 0x3f);
  }
  return `<${Buffer.from(bytes).toString('hex')}>`;
}

function drawRedactionBoxesStream(
  rects: readonly PdfRedactionRect[],
  fillColor: ParsedPdfColor,
  overlayText: string | undefined,
  overlayFontKey: string
): string {
  const ops: string[] = ['\nq', `${fillColor.r.toFixed(3)} ${fillColor.g.toFixed(3)} ${fillColor.b.toFixed(3)} rg`];
  for (const r of rects) {
    ops.push(`${r.x.toFixed(3)} ${r.y.toFixed(3)} ${r.width.toFixed(3)} ${r.height.toFixed(3)} re f`);
  }
  if (overlayText && overlayText.length > 0) {
    const luminance = 0.299 * fillColor.r + 0.587 * fillColor.g + 0.114 * fillColor.b;
    const ink = luminance < 0.5 ? '1 1 1 rg' : '0 0 0 rg';
    const winAnsiHex = encodeWinAnsiHex(overlayText);
    for (const r of rects) {
      const fs = Math.max(4, Math.min(r.height * 0.65, 11));
      const textY = r.y + Math.max(1, (r.height - fs * 0.72) / 2);
      const textX = r.x + Math.min(3, r.width * 0.08);
      ops.push(
        'q',
        `${r.x.toFixed(3)} ${r.y.toFixed(3)} ${r.width.toFixed(3)} ${r.height.toFixed(3)} re W n`,
        ink,
        'BT',
        `/${overlayFontKey} ${fs.toFixed(2)} Tf`,
        `1 0 0 1 ${textX.toFixed(2)} ${textY.toFixed(2)} Tm`,
        `${winAnsiHex} Tj`,
        'ET',
        'Q'
      );
    }
  }
  ops.push('Q\n');
  return ops.join('\n');
}

function shallowCloneDict(pdfDoc: PDFDocument, src: PDFDict): PDFDict {
  const cloned = pdfDoc.context.obj({});
  for (const [key, val] of src.entries()) {
    cloned.set(key, val);
  }
  return cloned;
}

function ensureOverlayFont(pdfDoc: PDFDocument, pageNode: PDFDict): string {
  const rawRes = pageNode.get(PDFName.of('Resources'));
  const directRes = pdfDoc.context.lookupMaybe(rawRes, PDFDict);
  let resources: PDFDict;
  if (directRes) {
    // Shallow-clone if indirect so sibling pages sharing a /Resources object remain untouched.
    resources = rawRes instanceof PDFRef ? shallowCloneDict(pdfDoc, directRes) : directRes;
    if (resources !== directRes) pageNode.set(PDFName.of('Resources'), resources);
  } else {
    const inherited = collectInheritedResources(pdfDoc, pageNode);
    resources = inherited ? shallowCloneDict(pdfDoc, inherited) : pdfDoc.context.obj({});
    pageNode.set(PDFName.of('Resources'), resources);
  }

  const existingFont = pdfDoc.context.lookupMaybe(resources.get(PDFName.of('Font')), PDFDict);
  const fontDict = existingFont ? shallowCloneDict(pdfDoc, existingFont) : pdfDoc.context.obj({});
  resources.set(PDFName.of('Font'), fontDict);

  let keyName = '_ECRedactF';
  let idx = 1;
  while (fontDict.has(PDFName.of(keyName))) keyName = `_ECRedactF${idx++}`;
  const type1Dict = pdfDoc.context.obj({
    Type: PDFName.of('Font'),
    Subtype: PDFName.of('Type1'),
    BaseFont: PDFName.of('Helvetica'),
    Encoding: PDFName.of('WinAnsiEncoding'),
  });
  fontDict.set(PDFName.of(keyName), pdfDoc.context.register(type1Dict));
  return keyName;
}

function collectPageContentStreams(pdfDoc: PDFDocument, pageNode: PDFDict, budget: InflateBudget): string | null {
  const contentsVal = pageNode.get(PDFName.of('Contents'));
  if (!contentsVal) return '';
  const resolved = pdfDoc.context.lookup(contentsVal);
  const streams: PDFRawStream[] = [];
  if (resolved instanceof PDFRawStream) {
    streams.push(resolved);
  } else if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i++) {
      const item = pdfDoc.context.lookup(resolved.get(i));
      if (item instanceof PDFRawStream) streams.push(item);
    }
  }
  const parts: string[] = [];
  for (let i = 0; i < streams.length; i++) {
    const decoded = decodePdfStreamBytes(streams[i], budget, `Page content stream ${i + 1}`);
    if (decoded === null) return null;
    parts.push(decoded.toString('latin1'));
  }
  return parts.join('\n');
}

function numArg(operands: readonly StreamOperand[], indexFromEnd: number, fallback = 0): number {
  const item = operands[operands.length - indexFromEnd];
  return typeof item === 'number' && Number.isFinite(item) ? item : fallback;
}

interface StreamCursor {
  state: TextState;
  stack: TextState[];
  tm: Matrix2D;
  tlm: Matrix2D;
}

function applyGraphicsOrMatrixOp(op: string, operands: readonly StreamOperand[], cur: StreamCursor): void {
  if (op === 'q') {
    if (cur.stack.length < MAX_GRAPHICS_STACK_DEPTH) cur.stack.push({ ...cur.state, ctm: [...cur.state.ctm] });
  } else if (op === 'Q') {
    const prev = cur.stack.pop();
    if (prev) cur.state = prev;
  } else if (op === 'cm') {
    const m: Matrix2D = [
      numArg(operands, 6, 1), numArg(operands, 5, 0), numArg(operands, 4, 0),
      numArg(operands, 3, 1), numArg(operands, 2, 0), numArg(operands, 1, 0),
    ];
    cur.state.ctm = multiplyPdfMatrix(m, cur.state.ctm);
  } else if (op === 'BT') {
    cur.tm = [1, 0, 0, 1, 0, 0];
    cur.tlm = [1, 0, 0, 1, 0, 0];
  } else if (op === 'Tf') {
    const fname = operands[operands.length - 2];
    if (typeof fname === 'string') cur.state.fontName = fname;
    cur.state.fontSize = numArg(operands, 1, 0);
  } else if (op === 'Tc') cur.state.charSpace = numArg(operands, 1, 0);
  else if (op === 'Tw') cur.state.wordSpace = numArg(operands, 1, 0);
  else if (op === 'Tz') cur.state.scale = numArg(operands, 1, 100);
  else if (op === 'TL') cur.state.leading = numArg(operands, 1, 0);
  else if (op === 'Ts') cur.state.rise = numArg(operands, 1, 0);
  else if (op === 'Td' || op === 'TD') {
    const ty = numArg(operands, 1, 0);
    if (op === 'TD') cur.state.leading = -ty;
    cur.tlm = multiplyPdfMatrix([1, 0, 0, 1, numArg(operands, 2, 0), ty], cur.tlm);
    cur.tm = [...cur.tlm];
  } else if (op === 'Tm') {
    cur.tlm = [
      numArg(operands, 6, 1), numArg(operands, 5, 0), numArg(operands, 4, 0),
      numArg(operands, 3, 1), numArg(operands, 2, 0), numArg(operands, 1, 0),
    ];
    cur.tm = [...cur.tlm];
  } else if (op === 'T*') {
    cur.tlm = multiplyPdfMatrix([1, 0, 0, 1, 0, -cur.state.leading], cur.tlm);
    cur.tm = [...cur.tlm];
  }
}

function checkXObjectDo(
  operands: readonly StreamOperand[],
  xobjects: ReadonlyMap<string, XObjectInfo>,
  ctm: Matrix2D,
  pageRects: readonly PdfRedactionRect[]
): string | null {
  const xobjName = operands[operands.length - 1];
  if (typeof xobjName !== 'string') return null;
  const xobj = xobjects.get(xobjName);
  if (!xobj) return `Unresolved XObject "${xobjName}" cannot be verified safely.`;
  if (xobj.kind === 'image') {
    if (rectIntersectsAny(transformedBounds(0, 0, 1, 1, ctm), pageRects)) {
      return 'An image XObject intersects a redaction region.';
    }
    return null;
  }
  if (xobj.bbox === null) {
    return `Form XObject "${xobjName}" is missing a valid /BBox or /Matrix.`;
  }
  const box = transformedBounds(xobj.bbox[0], xobj.bbox[1], xobj.bbox[2], xobj.bbox[3], multiplyPdfMatrix(xobj.matrix, ctm));
  return rectIntersectsAny(box, pageRects) ? 'A form XObject intersects a redaction region.' : null;
}

function applyTextShowOp(
  op: string,
  operands: readonly StreamOperand[],
  cur: StreamCursor,
  fonts: ReadonlyMap<string, PdfFontInfo>,
  pageRects: readonly PdfRedactionRect[]
): { replaced?: string; escalateReason?: string } {
  const font = (cur.state.fontName ? fonts.get(cur.state.fontName) : undefined) ?? DEFAULT_FONT_INFO;
  let prefixOps = '';
  if (op === "'" || op === '"') {
    if (op === '"') {
      const aw = numArg(operands, 3, 0);
      const ac = numArg(operands, 2, 0);
      cur.state.wordSpace = aw;
      cur.state.charSpace = ac;
      prefixOps = `${aw} Tw ${ac} Tc T*\n`;
    } else {
      prefixOps = 'T*\n';
    }
    cur.tlm = multiplyPdfMatrix([1, 0, 0, 1, 0, -cur.state.leading], cur.tlm);
    cur.tm = [...cur.tlm];
  }

  const lastArg = operands[operands.length - 1];
  let elements: Array<{ kind: 'str'; bytes: Buffer } | { kind: 'adj'; tjValue: number }> = [];
  if (op === 'TJ' && typeof lastArg === 'object' && lastArg !== null && 'items' in lastArg) {
    elements = lastArg.items;
  } else if (typeof lastArg === 'object' && lastArg !== null && 'bytes' in lastArg) {
    elements = [{ kind: 'str', bytes: lastArg.bytes }];
  }

  const { evalResult, nextTm } = evaluateTextUnits(elements, font, cur.state, cur.tm, pageRects);
  cur.tm = nextTm;
  if (evalResult.anyType3Hit) {
    return { escalateReason: 'Type3 font text intersects a redaction region.' };
  }
  return evalResult.anyRemoved ? { replaced: serializeRewrittenTj(evalResult, cur.state, prefixOps) } : {};
}

function consumeArrayOperand(tokens: readonly StreamToken[], idx: number, operands: StreamOperand[]): number {
  const items: Array<{ kind: 'str'; bytes: Buffer } | { kind: 'adj'; tjValue: number }> = [];
  let cur = idx + 1;
  while (cur < tokens.length && tokens[cur].kind !== 'arrayEnd') {
    const inner = tokens[cur];
    if (inner.kind === 'string' || inner.kind === 'hex') items.push({ kind: 'str', bytes: inner.bytes });
    else if (inner.kind === 'number') items.push({ kind: 'adj', tjValue: inner.numValue });
    cur++;
  }
  operands.push({ kind: 'array', items });
  return cur < tokens.length && tokens[cur].kind === 'arrayEnd' ? cur + 1 : cur;
}

function skipDictTokens(tokens: readonly StreamToken[], idx: number): number {
  let depth = 1;
  let cur = idx + 1;
  while (cur < tokens.length && depth > 0) {
    if (tokens[cur].kind === 'dictStart') depth++;
    else if (tokens[cur].kind === 'dictEnd') depth--;
    cur++;
  }
  return cur;
}

interface RewriteState {
  content: string;
  out: string[];
  emittedEnd: number;
  openQDepth: number;
  inTextObject: boolean;
}

function handleRewriteOperator(params: {
  tok: Extract<StreamToken, { kind: 'operator' }>;
  operands: readonly StreamOperand[];
  operandStart: number;
  cur: StreamCursor;
  fonts: ReadonlyMap<string, PdfFontInfo>;
  xobjects: ReadonlyMap<string, XObjectInfo>;
  pageRects: readonly PdfRedactionRect[];
  rw: RewriteState;
}): string | null {
  const { tok, operands, operandStart, cur, fonts, xobjects, pageRects, rw } = params;
  if (tok.op === 'Do') {
    return checkXObjectDo(operands, xobjects, cur.state.ctm, pageRects);
  }
  if (tok.op === 'Tj' || tok.op === "'" || tok.op === '"' || tok.op === 'TJ') {
    const { replaced, escalateReason } = applyTextShowOp(tok.op, operands, cur, fonts, pageRects);
    if (escalateReason) return escalateReason;
    if (replaced !== undefined) {
      rw.out.push(rw.content.slice(rw.emittedEnd, operandStart), replaced);
      rw.emittedEnd = tok.end;
    }
    return null;
  }
  if (tok.op === 'q') {
    rw.openQDepth++;
    if (rw.openQDepth > MAX_GRAPHICS_STACK_DEPTH) {
      return 'Page graphics state stack depth exceeds stream-redaction budget.';
    }
    applyGraphicsOrMatrixOp(tok.op, operands, cur);
    return null;
  }
  if (tok.op === 'Q') {
    if (rw.openQDepth === 0) {
      rw.out.push(rw.content.slice(rw.emittedEnd, tok.start), ' ');
      rw.emittedEnd = tok.end;
    } else {
      rw.openQDepth--;
      applyGraphicsOrMatrixOp(tok.op, operands, cur);
    }
    return null;
  }
  if (tok.op === 'BT') rw.inTextObject = true;
  else if (tok.op === 'ET') rw.inTextObject = false;
  applyGraphicsOrMatrixOp(tok.op, operands, cur);
  return null;
}

function pushLiteralOperandToken(
  tok: StreamToken,
  tokens: readonly StreamToken[],
  idx: number,
  operands: StreamOperand[]
): { handled: boolean; nextIdx: number } {
  if (tok.kind === 'number') { operands.push(tok.numValue); return { handled: true, nextIdx: idx + 1 }; }
  if (tok.kind === 'name') { operands.push(tok.name); return { handled: true, nextIdx: idx + 1 }; }
  if (tok.kind === 'string' || tok.kind === 'hex') { operands.push({ kind: 'str', bytes: tok.bytes }); return { handled: true, nextIdx: idx + 1 }; }
  if (tok.kind === 'arrayStart') return { handled: true, nextIdx: consumeArrayOperand(tokens, idx, operands) };
  if (tok.kind === 'dictStart') return { handled: true, nextIdx: skipDictTokens(tokens, idx) };
  if (tok.kind === 'operator' && (tok.op === 'true' || tok.op === 'false' || tok.op === 'null')) {
    operands.push(tok.op);
    return { handled: true, nextIdx: idx + 1 };
  }
  return { handled: false, nextIdx: idx + 1 };
}

/**
 * Rewrites a single page's content stream(s), physically deleting text glyphs intersecting `pageRects`
 * and drawing solid redaction rectangles. Returns `{ outcome: 'escalate' }` when an image XObject,
 * Form XObject, inline image, Type3 glyph, or unsupported filter intersects a redaction region.
 */
export function redactPageContentStream(params: {
  pdfDoc: PDFDocument;
  pageNode: PDFDict;
  pageRects: readonly PdfRedactionRect[];
  fillColor: ParsedPdfColor;
  overlayText?: string;
  budget: InflateBudget;
}): StreamRedactionOutcome {
  const { pdfDoc, pageNode, pageRects, fillColor, overlayText, budget } = params;
  const content = collectPageContentStreams(pdfDoc, pageNode, budget);
  if (content === null) {
    return { outcome: 'escalate', reason: 'Page uses a stream filter outside the lossless stream redactor subset.' };
  }
  const tokens = tokenizeStream(content);
  if (tokens === null) {
    return { outcome: 'escalate', reason: 'Page content stream exceeds the token budget for stream redaction.' };
  }

  const { fonts, xobjects } = buildResourceTables(pdfDoc, collectInheritedResources(pdfDoc, pageNode), budget);
  const cur: StreamCursor = {
    state: { ctm: [1, 0, 0, 1, 0, 0], charSpace: 0, wordSpace: 0, scale: 100, leading: 0, fontName: null, fontSize: 0, rise: 0 },
    stack: [],
    tm: [1, 0, 0, 1, 0, 0],
    tlm: [1, 0, 0, 1, 0, 0],
  };

  const rw: RewriteState = { content, out: ['q\n'], emittedEnd: 0, openQDepth: 0, inTextObject: false };
  const operands: StreamOperand[] = [];
  let operandStart = 0;
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (operands.length === 0) operandStart = tok.start;

    const lit = pushLiteralOperandToken(tok, tokens, idx, operands);
    if (lit.handled) { idx = lit.nextIdx; continue; }

    if (tok.kind === 'inlineImage') {
      if (rectIntersectsAny(transformedBounds(0, 0, 1, 1, cur.state.ctm), pageRects)) {
        return { outcome: 'escalate', reason: 'An inline image intersects a redaction region.' };
      }
      operands.length = 0;
      idx++;
      continue;
    }
    if (tok.kind !== 'operator') { idx++; continue; }

    const escalate = handleRewriteOperator({ tok, operands, operandStart, cur, fonts, xobjects, pageRects, rw });
    if (escalate) return { outcome: 'escalate', reason: escalate };
    operands.length = 0;
    idx++;
  }

  rw.out.push(content.slice(rw.emittedEnd), rw.inTextObject ? '\nET\n' : '\n', 'Q\n'.repeat(1 + rw.openQDepth));
  const overlayFontKey = overlayText && overlayText.length > 0 ? ensureOverlayFont(pdfDoc, pageNode) : '_ECRedactF';
  rw.out.push(drawRedactionBoxesStream(pageRects, fillColor, overlayText, overlayFontKey));
  return { outcome: 'redacted', streamBytes: Buffer.from(rw.out.join(''), 'latin1') };
}
