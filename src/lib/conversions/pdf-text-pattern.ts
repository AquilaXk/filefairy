import { parseColour, type Rgb } from './pdf-content-colours';
import { multiplyPdfMatrix } from './office/affine';
import { isLightColour } from './pdf-content-shapes';
import { boxFromList, matrixFromList, type Matrix, type Point, type RectBox } from './pdf-text-shading';
import type { PdfContentImage, PdfContentShape, PdfDropShadow, PdfPatternFill, PdfPatternPreset } from './pdf-text-types';

/**
 * Bounded extraction of PDF Type 1 tiling patterns (`getTilingPatternIR`, ISO 32000-1 §8.7.3) into DrawingML preset
 * pattern fills (ECMA-376 §20.1.8.47 `<a:pattFill>`) and PDF drop shadows (both soft-masked shadow layers and vector
 * offset shadow pairs) into DrawingML outer shadows (ECMA-376 §20.1.8.45 `<a:outerShdw>`).
 */

const PATH_MOVE_TO = 0;
const PATH_LINE_TO = 1;
const PATH_CURVE_TO = 2;
const PATH_QUADRATIC_TO = 3;
const PATH_CLOSE = 4;

const MAX_TILING_OPS = 256;
const MAX_TILING_STATE_DEPTH = 32;
const MAX_TILING_PATH_NUMBERS = 1_024;
const MAX_MASK_PIXELS = 4_096;
const MIN_TILING_STEP = 1e-4;
const MAX_TILING_STEP = 10_000;
const TILING_PAINT_COLORED = 1;
const TILING_PAINT_UNCOLORED = 2;
const AXIS_SLOPE_TAN = 0.27; // ~15 deg
const FULL_TILE_SHARE = 0.85;
const HEAVY_STROKE_SHARE = 0.28;
const SMALL_CELL_PT = 6;

const SHADOW_LOOKBACK = 8;
const MAX_SHADOW_OFFSET_PT = 24;
const MIN_SHADOW_OFFSET_PT = 0.5;
const MAX_SHADOW_SPREAD_PT = 8;
export const MAX_SHADOW_DIST_PT = 72;
export const MAX_SHADOW_BLUR_PT = 36;
const MAX_SHADOW_LUMINANCE = 0.45;
const OPAQUE_SHADOW_LUMINANCE_GAP = 0.15;
const PATH_POINT_TOLERANCE = 2;

const MATRIX_IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export const VALID_PATTERN_PRESETS: ReadonlySet<PdfPatternPreset> = new Set([
  'horz',
  'ltHorz',
  'vert',
  'ltVert',
  'dnDiag',
  'ltDnDiag',
  'upDiag',
  'ltUpDiag',
  'cross',
  'diagCross',
  'smGrid',
  'lgGrid',
  'smCheck',
  'lgCheck',
  'pct10',
  'pct20',
  'pct25',
  'pct30',
  'pct50',
  'pct75',
  'dotGrid',
]);

export interface TilingOperatorListLike {
  fnArray: number[];
  argsArray: unknown[][];
}

export interface TilingPatternRef {
  paintType: 1 | 2;
  color: Rgb | null;
  operatorList: TilingOperatorListLike;
  matrix: Matrix;
  bbox: [number, number, number, number];
  xstep: number;
  ystep: number;
}

export type ResolvedTilingPattern =
  | { kind: 'pattern'; pattern: PdfPatternFill }
  | { kind: 'solid'; color: Rgb; alpha: number };

export interface SoftMaskShadowCandidate {
  box: RectBox;
  color: Rgb;
  alpha: number;
  z: number;
}

function applyPoint(m: Matrix, x: number, y: number): Point {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function rgbFromGray(arg: unknown): Rgb | null {
  if (typeof arg !== 'number' || !Number.isFinite(arg)) return null;
  const v = Math.round(clamp01(arg) * 255) & 0xff;
  return (v << 16) | (v << 8) | v;
}

function rgbFromCmyk(args: readonly unknown[]): Rgb | null {
  if (args.length < 4) return null;
  const nums = [args[0], args[1], args[2], args[3]];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const [c, m, y, k] = (nums as number[]).map(clamp01);
  const r = Math.round(255 * (1 - c) * (1 - k)) & 0xff;
  const g = Math.round(255 * (1 - m) * (1 - k)) & 0xff;
  const b = Math.round(255 * (1 - y) * (1 - k)) & 0xff;
  return (r << 16) | (g << 8) | b;
}

/** Validates and extracts a `TilingPatternRef` from a pdfjs `setFillColorN` operand, or returns null on malformed input. */
export function tilingPatternOperand(args: readonly unknown[] | undefined): TilingPatternRef | null {
  if (!Array.isArray(args) || args[0] !== 'TilingPattern') return null;
  const paintType = args[7];
  if (paintType !== TILING_PAINT_COLORED && paintType !== TILING_PAINT_UNCOLORED) return null;
  const opList = args[2] as Partial<TilingOperatorListLike> | null | undefined;
  if (!opList || !Array.isArray(opList.fnArray) || !Array.isArray(opList.argsArray)) return null;
  if (opList.fnArray.length === 0 || opList.fnArray.length > MAX_TILING_OPS) return null;
  if (opList.fnArray.length !== opList.argsArray.length) return null;
  const bbox = boxFromList(args[4]);
  if (bbox === null || bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) return null;
  const xstep = typeof args[5] === 'number' && Number.isFinite(args[5]) ? Math.abs(args[5]) : 0;
  const ystep = typeof args[6] === 'number' && Number.isFinite(args[6]) ? Math.abs(args[6]) : 0;
  if (xstep < MIN_TILING_STEP || xstep > MAX_TILING_STEP || ystep < MIN_TILING_STEP || ystep > MAX_TILING_STEP) return null;
  const matrix = matrixFromList(args[3]) ?? MATRIX_IDENTITY;
  const color = paintType === TILING_PAINT_UNCOLORED ? parseColour(args[1]) : null;
  if (paintType === TILING_PAINT_UNCOLORED && color === null) return null;
  return {
    paintType,
    color,
    operatorList: opList as TilingOperatorListLike,
    matrix,
    bbox,
    xstep,
    ystep,
  };
}

interface TileMarks {
  bgColor?: Rgb;
  fgColor: Rgb | null;
  hasHoriz: boolean;
  hasVert: boolean;
  hasUpDiag: boolean;
  hasDnDiag: boolean;
  strokeWidthSum: number;
  strokeCount: number;
  filledArea: number;
  fillCount: number;
  maskDensity: number | null;
  quadrantMask: number;
  markCount: number;
}

interface TileWalkState {
  ctm: Matrix;
  fill: Rgb;
  stroke: Rgb;
  lineWidth: number;
}

function classifyVector(marks: TileMarks, dx: number, dy: number): void {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < 1e-4 && ay < 1e-4) return;
  if (ay <= AXIS_SLOPE_TAN * ax) marks.hasHoriz = true;
  else if (ax <= AXIS_SLOPE_TAN * ay) marks.hasVert = true;
  else if (dx * dy > 0) marks.hasDnDiag = true;
  else marks.hasUpDiag = true;
}

function classifySubpathOrientation(pts: readonly Point[], marks: TileMarks, toViewport: (p: Point) => Point): void {
  for (let i = 1; i < pts.length; i++) {
    const a = toViewport(pts[i - 1]);
    const b = toViewport(pts[i]);
    classifyVector(marks, b.x - a.x, b.y - a.y);
  }
}

function readTilePathData(operand: unknown): ArrayLike<number>[] {
  if (operand === null || typeof operand !== 'object') return [];
  const candidate = operand as ArrayLike<unknown>;
  if (typeof candidate.length === 'number' && (candidate.length === 0 || typeof candidate[0] === 'number')) {
    return [candidate as ArrayLike<number>];
  }
  if (!Array.isArray(operand)) return [];
  return operand.filter(
    (entry): entry is ArrayLike<number> =>
      entry !== null &&
      typeof entry === 'object' &&
      typeof (entry as ArrayLike<unknown>).length === 'number' &&
      ((entry as ArrayLike<unknown>).length === 0 || typeof (entry as ArrayLike<unknown>)[0] === 'number')
  );
}

function extractTileSubpaths(data: ArrayLike<number>, ctm: Matrix): { points: Point[]; closed: boolean }[] {
  const out: { points: Point[]; closed: boolean }[] = [];
  let current: { points: Point[]; closed: boolean } | null = null;
  let at = 0;
  const limit = Math.min(data.length, MAX_TILING_PATH_NUMBERS);
  while (at < limit) {
    const op = data[at++];
    if (op === PATH_MOVE_TO && at + 2 <= limit) {
      current = { points: [applyPoint(ctm, data[at], data[at + 1])], closed: false };
      out.push(current);
      at += 2;
    } else if (op === PATH_LINE_TO && at + 2 <= limit) {
      current?.points.push(applyPoint(ctm, data[at], data[at + 1]));
      at += 2;
    } else if (op === PATH_CURVE_TO && at + 6 <= limit) {
      current?.points.push(applyPoint(ctm, data[at + 4], data[at + 5]));
      at += 6;
    } else if (op === PATH_QUADRATIC_TO && at + 4 <= limit) {
      current?.points.push(applyPoint(ctm, data[at + 2], data[at + 3]));
      at += 4;
    } else if (op === PATH_CLOSE) {
      if (current) current.closed = true;
    } else {
      break;
    }
  }
  return out;
}

function subpathBox(pts: readonly Point[]): RectBox | null {
  if (pts.length === 0) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of pts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, y0, x1, y1 };
}

function recordTileFill(
  subpaths: readonly { points: Point[]; closed: boolean }[],
  color: Rgb,
  cellArea: number,
  bbox: readonly [number, number, number, number],
  marks: TileMarks,
  toViewport: (p: Point) => Point
): void {
  const [bx0, by0, bx1, by1] = bbox;
  const cxMid = (bx0 + bx1) * 0.5;
  const cyMid = (by0 + by1) * 0.5;
  for (const sp of subpaths) {
    const box = subpathBox(sp.points);
    if (!box) continue;
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const area = w * h;
    if (area <= 1e-8) continue;
    if (marks.markCount === 0 && marks.bgColor === undefined && area >= FULL_TILE_SHARE * cellArea) {
      marks.bgColor = color;
      continue;
    }
    marks.markCount++;
    marks.fgColor ??= color;
    marks.filledArea += Math.min(area, cellArea);
    marks.fillCount++;
    const aspect = Math.max(w, h) / Math.max(Math.min(w, h), 1e-5);
    if (aspect >= 4 && Math.min(w, h) <= Math.min(bx1 - bx0, by1 - by0) * 0.45) {
      const p0 = toViewport({ x: box.x0, y: box.y0 });
      const p1 = toViewport(w >= h ? { x: box.x1, y: box.y0 } : { x: box.x0, y: box.y1 });
      classifyVector(marks, p1.x - p0.x, p1.y - p0.y);
      marks.strokeWidthSum += Math.min(w, h);
      marks.strokeCount++;
    } else if (sp.points.length >= 3 && w > 0 && h > 0) {
      const mx = (box.x0 + box.x1) * 0.5;
      const my = (box.y0 + box.y1) * 0.5;
      const qBit = (mx >= cxMid ? 1 : 0) | (my >= cyMid ? 2 : 0);
      marks.quadrantMask |= 1 << qBit;
    }
  }
}

function measureImageMaskDensity(maskArg: unknown): number | null {
  if (maskArg === null || typeof maskArg !== 'object') return null;
  const mask = maskArg as { width?: unknown; height?: unknown; data?: unknown };
  const width = typeof mask.width === 'number' ? mask.width : 0;
  const height = typeof mask.height === 'number' ? mask.height : 0;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  const total = width * height;
  if (total > MAX_MASK_PIXELS || !(mask.data instanceof Uint8Array || mask.data instanceof Uint8ClampedArray)) return null;
  const bytesPerRow = Math.ceil(width / 8);
  const packedBytes = bytesPerRow * height;
  // Matches pdfjs-dist PDFImage.createMask (1bpp MSB-first after inverseDecode, 0 = painted, 1 = transparent).
  if (mask.data.length === packedBytes) {
    let setBits = 0;
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const byte = mask.data[row * bytesPerRow + (col >> 3)];
        if (((byte >> (7 - (col & 7))) & 1) === 0) setBits++;
      }
    }
    return setBits / total;
  }
  if (mask.data.length >= total) {
    let dark = 0;
    for (let i = 0; i < total; i++) if (mask.data[i] < 128) dark++;
    return dark / total;
  }
  return null;
}

function densityPreset(density: number, smallCell: boolean, checkerboard: boolean): PdfPatternPreset | 'solid' {
  if (checkerboard && density >= 0.35 && density <= 0.65) return smallCell ? 'smCheck' : 'lgCheck';
  if (density >= 0.85) return 'solid';
  if (density >= 0.62) return 'pct75';
  if (density >= 0.4) return 'pct50';
  if (density >= 0.28) return 'pct30';
  if (density >= 0.22) return 'pct25';
  if (density >= 0.15) return 'pct20';
  return 'pct10';
}

function selectPatternPreset(marks: TileMarks, cellArea: number, cellPt: number): PdfPatternPreset | 'solid' {
  const hasLines = marks.hasHoriz || marks.hasVert || marks.hasUpDiag || marks.hasDnDiag;
  if (hasLines) {
    const heavy = marks.strokeCount > 0 && marks.strokeWidthSum / marks.strokeCount >= Math.sqrt(cellArea) * HEAVY_STROKE_SHARE;
    if (marks.hasHoriz && marks.hasVert) return cellPt <= SMALL_CELL_PT ? 'smGrid' : 'lgGrid';
    if (marks.hasUpDiag && marks.hasDnDiag) return 'diagCross';
    if (marks.hasHoriz) return heavy ? 'horz' : 'ltHorz';
    if (marks.hasVert) return heavy ? 'vert' : 'ltVert';
    if (marks.hasDnDiag) return heavy ? 'dnDiag' : 'ltDnDiag';
    return heavy ? 'upDiag' : 'ltUpDiag';
  }
  const density = marks.maskDensity !== null ? marks.maskDensity : clamp01(marks.filledArea / Math.max(cellArea, 1e-6));
  const checkerboard = marks.fillCount === 2 && (marks.quadrantMask === 0b1001 || marks.quadrantMask === 0b0110);
  return densityPreset(density, cellPt <= SMALL_CELL_PT, checkerboard);
}

interface TileOpsTable {
  save: number;
  restore: number;
  transform: number;
  setLineWidth: number;
  setFillRGBColor: number;
  setStrokeRGBColor: number;
  setFillGray: number;
  setStrokeGray: number;
  setFillCMYKColor: number;
  setStrokeCMYKColor: number;
  constructPath: number;
  paintImageMaskXObject: number;
  paintImageMaskXObjectGroup: number;
  fill: number;
  eoFill: number;
  stroke: number;
  closeStroke: number;
  fillStroke: number;
  eoFillStroke: number;
  closeFillStroke: number;
  closeEOFillStroke: number;
}

interface TileWalker {
  o: TileOpsTable;
  fillOps: ReadonlySet<number>;
  strokeOps: ReadonlySet<number>;
  uncolored: boolean;
  fixedColor: Rgb;
  cellArea: number;
  bbox: readonly [number, number, number, number];
  toViewport: (p: Point) => Point;
  marks: TileMarks;
  stack: TileWalkState[];
  state: TileWalkState;
}

function applyTileColourOp(fn: number, args: readonly unknown[] | undefined, w: TileWalker): boolean {
  const { o, state } = w;
  if (fn === o.setFillRGBColor) {
    const rgb = parseColour(args?.[0]);
    if (rgb !== null) state.fill = rgb;
    return true;
  }
  if (fn === o.setStrokeRGBColor) {
    const rgb = parseColour(args?.[0]);
    if (rgb !== null) state.stroke = rgb;
    return true;
  }
  if (fn === o.setFillGray) {
    const rgb = rgbFromGray(args?.[0]);
    if (rgb !== null) state.fill = rgb;
    return true;
  }
  if (fn === o.setStrokeGray) {
    const rgb = rgbFromGray(args?.[0]);
    if (rgb !== null) state.stroke = rgb;
    return true;
  }
  if (fn === o.setFillCMYKColor) {
    const rgb = rgbFromCmyk(args ?? []);
    if (rgb !== null) state.fill = rgb;
    return true;
  }
  if (fn === o.setStrokeCMYKColor) {
    const rgb = rgbFromCmyk(args ?? []);
    if (rgb !== null) state.stroke = rgb;
    return true;
  }
  return false;
}

function applyTilePathOp(args: readonly unknown[] | undefined, w: TileWalker): void {
  if (!Array.isArray(args)) return;
  const paintOp = typeof args[0] === 'number' ? args[0] : -1;
  const doesFill = w.fillOps.has(paintOp);
  const doesStroke = w.strokeOps.has(paintOp);
  if (!doesFill && !doesStroke) return;
  const subpaths = readTilePathData(args[1]).flatMap((data) => extractTileSubpaths(data, w.state.ctm));
  if (doesFill) {
    recordTileFill(subpaths, w.uncolored ? w.fixedColor : w.state.fill, w.cellArea, w.bbox, w.marks, w.toViewport);
  }
  if (doesStroke) {
    w.marks.markCount++;
    w.marks.fgColor ??= w.uncolored ? w.fixedColor : w.state.stroke;
    w.marks.strokeWidthSum += w.state.lineWidth;
    w.marks.strokeCount++;
    for (const sp of subpaths) classifySubpathOrientation(sp.points, w.marks, w.toViewport);
  }
}

function stepTileOp(fn: number, args: readonly unknown[] | undefined, w: TileWalker): void {
  const { o } = w;
  if (fn === o.save) {
    if (w.stack.length < MAX_TILING_STATE_DEPTH) w.stack.push({ ...w.state, ctm: [...w.state.ctm] as Matrix });
  } else if (fn === o.restore) {
    const prev = w.stack.pop();
    if (prev) w.state = prev;
  } else if (fn === o.transform) {
    const m = matrixFromList(args);
    if (m) w.state.ctm = multiplyPdfMatrix(m, w.state.ctm);
  } else if (fn === o.setLineWidth && typeof args?.[0] === 'number' && Number.isFinite(args[0])) {
    w.state.lineWidth = Math.abs(args[0]);
  } else if (!w.uncolored && applyTileColourOp(fn, args, w)) {
    return;
  } else if (fn === o.paintImageMaskXObject || fn === o.paintImageMaskXObjectGroup) {
    w.marks.markCount++;
    w.marks.fgColor ??= w.uncolored ? w.fixedColor : w.state.fill;
    w.marks.maskDensity = measureImageMaskDensity(args?.[0]) ?? 0.25;
  } else if (fn === o.constructPath) {
    applyTilePathOp(args, w);
  }
}

/**
 * Classifies a PDF Type 1 tiling pattern into a DrawingML `<a:pattFill>` preset (or solid fill for opaque full-cell
 * tiles), transforming tile marks into viewport orientation via `toViewport`.
 */
function toTileOpsTable(ops: Record<string, number>): TileOpsTable {
  const op = (name: keyof TileOpsTable): number => ops[name] ?? -1;
  return {
    save: op('save'),
    restore: op('restore'),
    transform: op('transform'),
    setLineWidth: op('setLineWidth'),
    setFillRGBColor: op('setFillRGBColor'),
    setStrokeRGBColor: op('setStrokeRGBColor'),
    setFillGray: op('setFillGray'),
    setStrokeGray: op('setStrokeGray'),
    setFillCMYKColor: op('setFillCMYKColor'),
    setStrokeCMYKColor: op('setStrokeCMYKColor'),
    constructPath: op('constructPath'),
    paintImageMaskXObject: op('paintImageMaskXObject'),
    paintImageMaskXObjectGroup: op('paintImageMaskXObjectGroup'),
    fill: op('fill'),
    eoFill: op('eoFill'),
    stroke: op('stroke'),
    closeStroke: op('closeStroke'),
    fillStroke: op('fillStroke'),
    eoFillStroke: op('eoFillStroke'),
    closeFillStroke: op('closeFillStroke'),
    closeEOFillStroke: op('closeEOFillStroke'),
  };
}

export function resolveTilingPattern(
  ref: TilingPatternRef,
  ops: Record<string, number>,
  toViewport: (p: Point) => Point,
  fillAlpha: number
): ResolvedTilingPattern | null {
  if (fillAlpha <= 0) return null;
  const o = toTileOpsTable(ops);
  const cellArea = Math.max(ref.xstep * ref.ystep, (ref.bbox[2] - ref.bbox[0]) * (ref.bbox[3] - ref.bbox[1]));
  if (!Number.isFinite(cellArea) || cellArea <= 1e-8) return null;
  const vp0 = toViewport({ x: 0, y: 0 });
  const vpX = toViewport({ x: ref.xstep, y: 0 });
  const vpY = toViewport({ x: 0, y: ref.ystep });
  const cellPt = (Math.hypot(vpX.x - vp0.x, vpX.y - vp0.y) + Math.hypot(vpY.x - vp0.x, vpY.y - vp0.y)) * 0.5;
  if (!Number.isFinite(cellPt) || cellPt <= 0) return null;

  const uncolored = ref.paintType === TILING_PAINT_UNCOLORED;
  const fixedColor = ref.color ?? 0;
  const marks: TileMarks = {
    fgColor: uncolored ? fixedColor : null,
    hasHoriz: false,
    hasVert: false,
    hasUpDiag: false,
    hasDnDiag: false,
    strokeWidthSum: 0,
    strokeCount: 0,
    filledArea: 0,
    fillCount: 0,
    maskDensity: null,
    quadrantMask: 0,
    markCount: 0,
  };
  const walker: TileWalker = {
    o,
    fillOps: new Set([o.fill, o.eoFill, o.fillStroke, o.eoFillStroke, o.closeFillStroke, o.closeEOFillStroke]),
    strokeOps: new Set([o.stroke, o.closeStroke, o.fillStroke, o.eoFillStroke, o.closeFillStroke, o.closeEOFillStroke]),
    uncolored,
    fixedColor,
    cellArea,
    bbox: ref.bbox,
    toViewport,
    marks,
    stack: [],
    state: { ctm: MATRIX_IDENTITY, fill: fixedColor, stroke: fixedColor, lineWidth: 1 },
  };
  const { fnArray, argsArray } = ref.operatorList;
  for (let i = 0; i < fnArray.length; i++) stepTileOp(fnArray[i], argsArray[i], walker);

  const clampedAlpha = clamp01(fillAlpha);
  if (marks.markCount === 0) {
    return marks.bgColor !== undefined ? { kind: 'solid', color: marks.bgColor, alpha: clampedAlpha } : null;
  }
  const fgColor = marks.fgColor ?? fixedColor;
  if (marks.bgColor === undefined && isLightColour(fgColor)) return null;
  const preset = selectPatternPreset(marks, cellArea, cellPt);
  if (preset === 'solid') return { kind: 'solid', color: fgColor, alpha: clampedAlpha };
  return {
    kind: 'pattern',
    pattern: {
      preset,
      fgColor,
      ...(marks.bgColor === undefined ? {} : { bgColor: marks.bgColor }),
      ...(clampedAlpha < 1 - 1e-4 ? { fgAlpha: Number(clampedAlpha.toFixed(4)) } : {}),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Drop shadow detection (vector offset pairs & soft-masked shadow boxes)
// ---------------------------------------------------------------------------------------------

function luminanceOf(color: Rgb): number {
  const r = ((color >> 16) & 0xff) / 255;
  const g = ((color >> 8) & 0xff) / 255;
  const b = (color & 0xff) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function boxesOverlap(a: RectBox, b: RectBox): boolean {
  return a.x0 < b.x1 - 0.5 && a.x1 > b.x0 + 0.5 && a.y0 < b.y1 - 0.5 && a.y1 > b.y0 + 0.5;
}

function pathOpCoordCount(op: number): number {
  if (op === PATH_MOVE_TO || op === PATH_LINE_TO) return 2;
  if (op === PATH_CURVE_TO) return 6;
  if (op === PATH_QUADRATIC_TO) return 4;
  if (op === PATH_CLOSE) return 0;
  return -1;
}

function matchingShiftedPath(shadowPath: readonly number[], fgPath: readonly number[], dx: number, dy: number): boolean {
  if (shadowPath.length !== fgPath.length || shadowPath.length === 0) return false;
  let at = 0;
  while (at < shadowPath.length) {
    const op = shadowPath[at];
    if (op !== fgPath[at]) return false;
    at++;
    const coords = pathOpCoordCount(op);
    if (coords < 0 || at + coords > shadowPath.length) return false;
    for (let i = 0; i < coords; i += 2) {
      if (Math.abs(shadowPath[at + i] - (fgPath[at + i] + dx)) > PATH_POINT_TOLERANCE) return false;
      if (Math.abs(shadowPath[at + i + 1] - (fgPath[at + i + 1] + dy)) > PATH_POINT_TOLERANCE) return false;
    }
    at += coords;
  }
  return true;
}

function isShadowCandidateShape(shape: PdfContentShape): boolean {
  if (shape.fill === undefined || shape.stroke !== undefined || shape.gradient !== undefined || shape.pattern !== undefined || shape.shadow !== undefined) {
    return false;
  }
  return luminanceOf(shape.fill) <= MAX_SHADOW_LUMINANCE;
}

function isDistinctForeground(shadow: PdfContentShape, fg: PdfContentShape): boolean {
  if (fg.shadow !== undefined) return false;
  if (fg.fill === undefined && fg.gradient === undefined && fg.pattern === undefined) return false;
  const translucentShadow = (shadow.alpha ?? 1) < 0.85;
  if (translucentShadow) return true;
  if (fg.gradient !== undefined || fg.pattern !== undefined) return true;
  if (fg.fill === undefined || shadow.fill === undefined) return false;
  if (fg.fill === shadow.fill && (fg.alpha ?? 1) === (shadow.alpha ?? 1)) return false;
  return luminanceOf(fg.fill) >= luminanceOf(shadow.fill) + OPAQUE_SHADOW_LUMINANCE_GAP;
}

function shadowFromPair(shadow: PdfContentShape, fg: PdfContentShape): PdfDropShadow | null {
  if (shadow.kind !== fg.kind || !isShadowCandidateShape(shadow) || !isDistinctForeground(shadow, fg)) return null;
  const sw = shadow.x1 - shadow.x0;
  const sh = shadow.y1 - shadow.y0;
  const fw = fg.x1 - fg.x0;
  const fh = fg.y1 - fg.y0;
  if (fw <= 4 || fh <= 4) return null;
  const dw = sw - fw;
  const dh = sh - fh;
  if (dw < -1 || dw > MAX_SHADOW_SPREAD_PT || dh < -1 || dh > MAX_SHADOW_SPREAD_PT) return null;
  const dx = (shadow.x0 + shadow.x1) * 0.5 - (fg.x0 + fg.x1) * 0.5;
  const dy = (shadow.y0 + shadow.y1) * 0.5 - (fg.y0 + fg.y1) * 0.5;
  const dist = Math.hypot(dx, dy);
  const maxDist = Math.min(MAX_SHADOW_OFFSET_PT, Math.max(fw, fh) * 0.35);
  if (!Number.isFinite(dist) || dist < MIN_SHADOW_OFFSET_PT || dist > maxDist) return null;
  if (shadow.kind === 'path' && (!shadow.path || !fg.path || !matchingShiftedPath(shadow.path, fg.path, dx, dy))) return null;
  const dirDeg = Number((((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360).toFixed(2));
  const blurPt = Number(Math.min(MAX_SHADOW_BLUR_PT, Math.max(0, (dw + dh) * 0.25)).toFixed(2));
  return {
    color: shadow.fill as Rgb,
    alpha: Number(clamp01(shadow.alpha ?? 1).toFixed(4)),
    distPt: Number(Math.min(MAX_SHADOW_DIST_PT, dist).toFixed(2)),
    dirDeg,
    blurPt,
  };
}

function shadowFromSoftMask(cand: SoftMaskShadowCandidate, box: RectBox): PdfDropShadow | null {
  const fw = box.x1 - box.x0;
  const fh = box.y1 - box.y0;
  if (fw <= 4 || fh <= 4) return null;
  const sw = cand.box.x1 - cand.box.x0;
  const sh = cand.box.y1 - cand.box.y0;
  if (sw < fw * 0.7 || sh < fh * 0.7 || sw > fw + 64 || sh > fh + 64) return null;
  if (!boxesOverlap(cand.box, box)) return null;
  const dx = (cand.box.x0 + cand.box.x1) * 0.5 - (box.x0 + box.x1) * 0.5;
  const dy = (cand.box.y0 + cand.box.y1) * 0.5 - (box.y0 + box.y1) * 0.5;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist > MAX_SHADOW_OFFSET_PT) return null;
  const padX = Math.max(0, (sw - fw) * 0.5);
  const padY = Math.max(0, (sh - fh) * 0.5);
  const blurPt = Number(Math.min(MAX_SHADOW_BLUR_PT, Math.max(1, (padX + padY) * 0.5)).toFixed(2));
  const dirDeg = dist > 1e-3 ? Number((((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360).toFixed(2)) : 45;
  return {
    color: cand.color,
    alpha: Number(clamp01(cand.alpha).toFixed(4)),
    distPt: Number(Math.min(MAX_SHADOW_DIST_PT, dist).toFixed(2)),
    dirDeg,
    blurPt,
  };
}

/**
 * Attaches native drop shadows onto foreground shapes and images from both soft-masked shadow rectangles and
 * immediately preceding offset shadow shapes, removing consumed duplicate shadow shapes.
 */
export function attachDropShadows(
  shapes: PdfContentShape[],
  images: PdfContentImage[],
  softMaskShadows: readonly SoftMaskShadowCandidate[]
): void {
  // 1. Pair soft-masked shadow candidates with the nearest subsequent overlapping shape or image.
  for (const cand of softMaskShadows) {
    if (cand.alpha <= 0) continue;
    let bestShape: PdfContentShape | null = null;
    for (const shape of shapes) {
      if (shape.z <= cand.z || shape.shadow !== undefined) continue;
      if (shape.fill === undefined && shape.gradient === undefined && shape.pattern === undefined) continue;
      const sh = shadowFromSoftMask(cand, shape);
      if (sh) {
        bestShape = shape;
        bestShape.shadow = sh;
        break;
      }
    }
    if (bestShape) continue;
    for (const img of images) {
      if ((img.z ?? 0) <= cand.z || img.shadow !== undefined) continue;
      const sh = shadowFromSoftMask(cand, { x0: img.x, y0: img.y, x1: img.x + img.width, y1: img.y + img.height });
      if (sh) {
        img.shadow = sh;
        break;
      }
    }
  }

  // 2. Pair immediately preceding vector offset shadow shapes with matching foreground shapes.
  const consumed = new Set<number>();
  for (let i = 1; i < shapes.length; i++) {
    const fg = shapes[i];
    if (fg.shadow !== undefined) continue;
    const minBack = Math.max(0, i - SHADOW_LOOKBACK);
    for (let j = i - 1; j >= minBack; j--) {
      if (consumed.has(j)) continue;
      const candidate = shapes[j];
      const shadow = shadowFromPair(candidate, fg);
      if (shadow) {
        fg.shadow = shadow;
        consumed.add(j);
        break;
      }
      if (boxesOverlap(candidate, fg)) break;
    }
  }
  if (consumed.size > 0) {
    let write = 0;
    for (let i = 0; i < shapes.length; i++) {
      if (!consumed.has(i)) shapes[write++] = shapes[i];
    }
    shapes.length = write;
  }
}

export function isValidDropShadow(shadow: { color: string; alpha: number; distPt: number; dirDeg: number; blurPt: number } | undefined): boolean {
  if (!shadow) return true;
  if (!/^[0-9a-fA-F]{6}$/.test(shadow.color)) return false;
  if (!Number.isFinite(shadow.alpha) || shadow.alpha <= 0 || shadow.alpha > 1) return false;
  if (!Number.isFinite(shadow.distPt) || shadow.distPt < 0 || shadow.distPt > MAX_SHADOW_DIST_PT) return false;
  if (!Number.isFinite(shadow.dirDeg)) return false;
  if (!Number.isFinite(shadow.blurPt) || shadow.blurPt < 0 || shadow.blurPt > MAX_SHADOW_BLUR_PT) return false;
  return true;
}
