import { ZipArchive } from '../archive/zip-archive';
import { escapeXml10 } from '../text/escape';
import { CadExpansionLimitError, CadGeometryError, UnprocessableCadInputError } from '../types';
import type { DxfDrawing, DxfStroke, DxfText, Point } from './cad-dxf';
import {
  entityInk,
  figureCommands,
  fitWhipText,
  geometryCommands,
  gouraudParts,
  HAIRLINE_PT,
  MARKER_HALF_SIZE_PT,
  measureHelveticaWidthPt,
  sheetPage,
  type ColoredPart,
  type PathCommand,
  type Rgb,
  type SheetPage,
} from './cad-dwf-paths';
import { reportConversionWarning } from './conversion-warnings';
import type { NormalizedEntity, NormalizedSheet, Point2D } from './vendor/ezdwf/normalized';

/**
 * Clean-room DWF 6 ePlot package writer (`(DWF V06.00)` prefix + ZIP container with `manifest.xml`,
 * `sheet_N/descriptor.xml`, and `sheet_N/drawing.w2d` W2D V06.00 extended ASCII display-list streams).
 */

export const DWF_MIME_TYPE = 'drawing/x-dwf';

const DWF_PACKAGE_HEADER = Buffer.from('(DWF V06.00)', 'latin1');
const DWF_MANIFEST_NS = 'DWF-Manifest:6.0';
const DWF_EPLOT_NS = 'DWF-ePlot:1.2';
const EPLOT_INTERFACE_ID = '715941D4-1AC2-4545-8185-BC40E053B551';
const MM_PER_POINT = 25.4 / 72;
/** Default long side of a DXF plot sheet in millimetres (A4 long side). */
const DXF_LONG_SIDE_MM = 297;
const DXF_MARGIN_SHARE = 0.02;
const DXF_STROKE_MM = 0.25;
const DXF_STROKE_RGBA: readonly [number, number, number, number] = [92, 107, 192, 255];
const DXF_TEXT_RGBA: readonly [number, number, number, number] = [31, 35, 64, 255];
const MTEXT_LINE_PITCH = 5 / 3;
const TEXT_WIDTH_PER_CHARACTER = 0.6;
const ANCHOR_SHARE: Readonly<Record<DxfText['anchor'], number>> = { start: 0, middle: 0.5, end: 1 };

const W2D_FULL_TURN = 65_536;
const W2D_WIDTH_SCALE_UNIT = 1024;
const MAX_LOGICAL_COORD = 500_000_000;
const PREFERRED_UNITS_PER_MM = 1000;
const ORTHOGONAL_TOLERANCE = 1e-6;
const MIN_PAPER_MM = 1;

/** Fail-closed writer limits aligned with the reader's per-job caps. */
export const MAX_DWF_SHEETS = 512;
export const MAX_DWF_W2D_ENTITIES = 400_000;
export const MAX_DWF_W2D_POINTS = 10_000_000;
export const MAX_DWF_W2D_POINTS_PER_ENTITY = 1_000_000;

interface W2dBudget {
  entities: number;
  points: number;
}

interface BuiltDwfSheet {
  name: string;
  widthMm: number;
  heightMm: number;
  background: Rgb;
  scaleMmPerUnit: number;
  w2d: string;
}

function escapeXmlAttr(value: string): string {
  return escapeXml10(value);
}

function assertFinite(value: number, label = 'coordinate'): number {
  if (!Number.isFinite(value)) {
    throw new CadGeometryError(`Cannot write W2D ${label}: value is not finite.`);
  }
  return value;
}

function fmtFloat(value: number): string {
  assertFinite(value, 'coordinate');
  const rounded = Math.abs(value) < 1e-12 ? 0 : value;
  const text = rounded.toFixed(9);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') || '0' : text;
}

function toIntCoord(value: number): number {
  const rounded = Math.round(assertFinite(value, 'coordinate'));
  return Math.max(-MAX_LOGICAL_COORD, Math.min(MAX_LOGICAL_COORD, rounded));
}

function chargeW2dEntity(budget: W2dBudget, pointCount: number): void {
  if (pointCount > MAX_DWF_W2D_POINTS_PER_ENTITY) {
    throw new CadExpansionLimitError(`DWF entity exceeds the ${MAX_DWF_W2D_POINTS_PER_ENTITY.toLocaleString('en-US')}-point limit.`);
  }
  budget.entities += 1;
  budget.points += pointCount;
  if (budget.entities > MAX_DWF_W2D_ENTITIES) {
    throw new CadExpansionLimitError(`DWF output exceeds the ${MAX_DWF_W2D_ENTITIES.toLocaleString('en-US')}-entity limit.`);
  }
  if (budget.points > MAX_DWF_W2D_POINTS) {
    throw new CadExpansionLimitError(`DWF output exceeds the ${MAX_DWF_W2D_POINTS.toLocaleString('en-US')}-point limit.`);
  }
}

function w2dAngle(radians: number): number {
  assertFinite(radians, 'angle');
  const full = 2 * Math.PI;
  const norm = ((radians % full) + full) % full;
  return Math.round((norm / full) * W2D_FULL_TURN) % W2D_FULL_TURN;
}

function w2dAngleDegrees(degrees: number): number {
  assertFinite(degrees, 'angle');
  const norm = ((degrees % 360) + 360) % 360;
  return Math.round((norm / 360) * W2D_FULL_TURN) % W2D_FULL_TURN;
}

/** Encodes a string as a W2D extended-ASCII quoted string or UTF-16BE hex string for non-ASCII characters. */
function encodeW2dString(text: string): string {
  const clean = text.replace(/[\r\n]+/g, ' ');
  let isPrintableAscii = true;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      isPrintableAscii = false;
      break;
    }
  }
  if (isPrintableAscii) {
    return `'${clean.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  let hex = '';
  for (let i = 0; i < clean.length; i += 1) {
    hex += clean.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `"${hex}"`;
}

function w2dCap(cap: 'butt' | 'round' | 'square'): string {
  if (cap === 'round') return 'Round';
  if (cap === 'square') return 'Square';
  return 'Butt';
}

function w2dJoin(join: 'miter' | 'round' | 'bevel'): string {
  if (join === 'round') return 'Round';
  if (join === 'bevel') return 'Bevel';
  return 'Miter';
}

function w2dLinePattern(pattern: string | null, dash: readonly number[]): string {
  if (pattern !== null && pattern !== '' && !pattern.startsWith('index:')) return pattern;
  if (dash.length === 0) return 'Solid';
  if (dash.length >= 4) return 'Dash_Dot';
  if (dash[0] <= 1.5 && (dash[1] ?? 0) >= dash[0] * 1.5) return 'Dotted';
  if (dash[0] >= 10) return 'Long_Dash';
  if (dash[0] <= 3.5) return 'Short_Dash';
  return 'Dashed';
}

interface W2dFontSpec {
  heightLogical: number;
  rotationW2d: number;
  bold?: boolean;
  italic?: boolean;
  scaleX?: number;
  shear?: number;
}

class W2dStreamWriter {
  private readonly records: string[] = ['(W2D V06.00)'];
  private lastColorKey = '';
  private lastWeight = -1;
  private lastPattern = 'Solid';
  private lastStyleKey = '';
  private lastLayerKey = '';
  private lastFontKey = '';
  private lastFill = false;
  private readonly layerNumbers = new Map<string, number>();

  constructor(
    scaleMmPerUnit: number,
    private readonly budget: W2dBudget
  ) {
    const s = fmtFloat(scaleMmPerUnit);
    this.records.push(`(Units 'mm' ((${s} 0 0 0)(0 ${s} 0 0)(0 0 1 0)(0 0 0 1)))`);
  }

  setFill(enabled: boolean): void {
    if (enabled === this.lastFill) return;
    this.lastFill = enabled;
    this.records.push(enabled ? 'F' : 'f');
  }

  setLayer(name: string): void {
    const clean = name.trim() === '' ? '0' : name.trim();
    if (clean === this.lastLayerKey) return;
    let num = this.layerNumbers.get(clean);
    if (num === undefined) {
      num = this.layerNumbers.size;
      this.layerNumbers.set(clean, num);
      this.records.push(`(Layer ${num} ${encodeW2dString(clean)})`);
    } else {
      this.records.push(`(Layer ${num})`);
    }
    this.lastLayerKey = clean;
  }

  setColor(r: number, g: number, b: number, a: number): void {
    const cr = Math.max(0, Math.min(255, Math.round(assertFinite(r, 'color'))));
    const cg = Math.max(0, Math.min(255, Math.round(assertFinite(g, 'color'))));
    const cb = Math.max(0, Math.min(255, Math.round(assertFinite(b, 'color'))));
    const ca = Math.max(0, Math.min(255, Math.round(assertFinite(a, 'color'))));
    const key = `${cr},${cg},${cb},${ca}`;
    if (key === this.lastColorKey) return;
    this.lastColorKey = key;
    this.records.push(`(Color ${cr} ${cg} ${cb} ${ca})`);
  }

  setLineWeight(logicalWeight: number): void {
    const w = Math.max(0, Math.min(MAX_LOGICAL_COORD, Math.round(assertFinite(logicalWeight, 'line weight'))));
    if (w === this.lastWeight) return;
    this.lastWeight = w;
    this.records.push(`(LineWeight ${w})`);
  }

  setLinePattern(pattern: string): void {
    const clean = pattern.trim() === '' ? 'Solid' : pattern.trim();
    if (clean === this.lastPattern) return;
    this.lastPattern = clean;
    this.records.push(`(LinePattern ${encodeW2dString(clean)})`);
  }

  setLineStyle(cap: 'butt' | 'round' | 'square', join: 'miter' | 'round' | 'bevel'): void {
    const key = `${cap}|${join}`;
    if (key === this.lastStyleKey) return;
    this.lastStyleKey = key;
    const c = w2dCap(cap);
    const j = w2dJoin(join);
    this.records.push(`(LineStyle (LineStartCap ${c})(LineEndCap ${c})(LineJoin ${j}))`);
  }

  setFont(spec: W2dFontSpec): void {
    const h = Math.max(1, Math.min(MAX_LOGICAL_COORD, Math.round(assertFinite(spec.heightLogical, 'font height'))));
    const rot = ((Math.round(assertFinite(spec.rotationW2d, 'font rotation')) % W2D_FULL_TURN) + W2D_FULL_TURN) % W2D_FULL_TURN;
    const scaleX = assertFinite(spec.scaleX ?? 1, 'font width scale');
    const shear = assertFinite(spec.shear ?? 0, 'font oblique');
    const widthScale = Math.max(1, Math.min(0xffff, Math.round(scaleX * W2D_WIDTH_SCALE_UNIT)));
    const oblique = Math.abs(shear) > 1e-4 ? w2dAngle(Math.atan(shear)) : 0;
    const styleParts: string[] = [];
    if (spec.bold) styleParts.push('bold');
    if (spec.italic) styleParts.push('italic');
    const styleTag = styleParts.length > 0 ? `(Style ${styleParts.join(' ')})` : '';
    const widthTag = widthScale === W2D_WIDTH_SCALE_UNIT ? '' : `(Widthscale ${widthScale})`;
    const obliqueTag = oblique === 0 ? '' : `(Oblique ${oblique})`;
    const key = `${h}|${rot}|${styleTag}|${widthTag}|${obliqueTag}`;
    if (key === this.lastFontKey) return;
    this.lastFontKey = key;
    this.records.push(`(Font (Name 'Helvetica')${styleTag}(Height ${h})(Rotation ${rot})${widthTag}${obliqueTag})`);
  }

  line(x1: number, y1: number, x2: number, y2: number): void {
    this.setFill(false);
    chargeW2dEntity(this.budget, 2);
    this.records.push(`(Line ${toIntCoord(x1)} ${toIntCoord(y1)} ${toIntCoord(x2)} ${toIntCoord(y2)})`);
  }

  polyline(points: readonly Point2D[], closed: boolean): void {
    if (points.length < 2) return;
    this.setFill(false);
    const coords: number[] = [];
    for (const pt of points) coords.push(toIntCoord(pt.x), toIntCoord(pt.y));
    if (closed) {
      const firstX = coords[0];
      const firstY = coords[1];
      const lastX = coords[coords.length - 2];
      const lastY = coords[coords.length - 1];
      if (firstX !== lastX || firstY !== lastY) coords.push(firstX, firstY);
    }
    const count = coords.length / 2;
    chargeW2dEntity(this.budget, count);
    this.records.push(`(Polyline ${count} ${coords.join(' ')})`);
  }

  polygon(points: readonly Point2D[]): void {
    if (points.length < 3) return;
    this.setFill(true);
    const coords: number[] = [];
    for (const pt of points) coords.push(toIntCoord(pt.x), toIntCoord(pt.y));
    chargeW2dEntity(this.budget, points.length);
    this.records.push(`(Polygon ${points.length} ${coords.join(' ')})`);
  }

  contour(contours: ReadonlyArray<readonly Point2D[]>): void {
    const valid = contours.filter((ring) => ring.length >= 3);
    if (valid.length === 0) return;
    if (valid.length === 1) {
      this.polygon(valid[0]);
      return;
    }
    const counts: number[] = [];
    const coords: number[] = [];
    let totalPoints = 0;
    for (const ring of valid) {
      counts.push(ring.length);
      totalPoints += ring.length;
      for (const pt of ring) coords.push(toIntCoord(pt.x), toIntCoord(pt.y));
    }
    chargeW2dEntity(this.budget, totalPoints);
    this.records.push(`(Contour ${valid.length} ${counts.join(' ')} ${coords.join(' ')})`);
  }

  bezier(points: readonly Point2D[]): void {
    const curveCount = Math.floor((points.length - 1) / 3);
    if (curveCount < 1) return;
    this.setFill(false);
    const used = curveCount * 3 + 1;
    const coords: number[] = [];
    for (let i = 0; i < used; i += 1) coords.push(toIntCoord(points[i].x), toIntCoord(points[i].y));
    chargeW2dEntity(this.budget, used);
    this.records.push(`(Bezier ${curveCount} ${coords.join(' ')})`);
  }

  circle(cx: number, cy: number, radius: number, startAngle?: number, endAngle?: number, filled = false): void {
    const r = Math.round(assertFinite(radius, 'radius'));
    if (!(r > 0)) return;
    if (r > MAX_LOGICAL_COORD) {
      throw new CadGeometryError(`Cannot write W2D circle: radius ${r} exceeds logical coordinate limit.`);
    }
    this.setFill(filled);
    chargeW2dEntity(this.budget, 1);
    if (startAngle === undefined || endAngle === undefined) {
      this.records.push(`(Circle ${toIntCoord(cx)} ${toIntCoord(cy)} ${r})`);
    } else {
      const sa = Math.max(0, Math.round(assertFinite(startAngle, 'angle')));
      const ea = Math.max(0, Math.round(assertFinite(endAngle, 'angle')));
      this.records.push(`(Circle ${toIntCoord(cx)} ${toIntCoord(cy)} ${r} ${sa} ${ea})`);
    }
  }

  text(x: number, y: number, value: string): void {
    if (value === '') return;
    chargeW2dEntity(this.budget, 1);
    this.records.push(`(Text ${toIntCoord(x)} ${toIntCoord(y)} ${encodeW2dString(value)})`);
  }

  finish(): string {
    this.records.push('(EndOfDWF)');
    return this.records.join('\n');
  }
}

function scaleMmPerUnitFor(widthMm: number, heightMm: number): number {
  const maxDim = Math.max(assertFinite(widthMm, 'paper width'), assertFinite(heightMm, 'paper height'), MIN_PAPER_MM);
  const maxUnitsPerMm = MAX_LOGICAL_COORD / maxDim;
  if (maxUnitsPerMm >= 1) {
    return 1 / Math.min(PREFERRED_UNITS_PER_MM, Math.floor(maxUnitsPerMm));
  }
  return maxDim / MAX_LOGICAL_COORD;
}

function writeDxfStroke(writer: W2dStreamWriter, stroke: DxfStroke, toLogical: (p: Point) => Point2D, logicalScale: number): void {
  switch (stroke.kind) {
    case 'line': {
      const a = toLogical(stroke.a);
      const b = toLogical(stroke.b);
      writer.line(a.x, a.y, b.x, b.y);
      return;
    }
    case 'poly': {
      writer.polyline(stroke.points.map(toLogical), stroke.closed);
      return;
    }
    case 'circle': {
      const radius = assertFinite(stroke.radius, 'radius');
      const c = toLogical(stroke.centre);
      writer.circle(c.x, c.y, radius * logicalScale);
      return;
    }
    case 'arc': {
      const radius = assertFinite(stroke.radius, 'radius');
      const start = assertFinite(stroke.start, 'angle');
      const end = assertFinite(stroke.end, 'angle');
      const c = toLogical(stroke.centre);
      const sweep = Math.min(2 * Math.PI, Math.max(0, end - start));
      const sweepW2d = Math.round((sweep / (2 * Math.PI)) * W2D_FULL_TURN);
      if (sweepW2d >= W2D_FULL_TURN) {
        writer.circle(c.x, c.y, radius * logicalScale);
      } else if (sweepW2d > 0) {
        const startW2d = w2dAngle(start);
        writer.circle(c.x, c.y, radius * logicalScale, startW2d, startW2d + sweepW2d);
      }
    }
  }
}

function buildDxfSheet(drawing: DxfDrawing, title: string, budget: W2dBudget): BuiltDwfSheet {
  if (drawing.strokes.length === 0 && drawing.texts.length === 0) {
    throw new CadGeometryError('Cannot write DWF: drawing contains no geometry or text.');
  }
  const { extents } = drawing;
  assertFinite(extents.minX, 'extent');
  assertFinite(extents.minY, 'extent');
  assertFinite(extents.maxX, 'extent');
  assertFinite(extents.maxY, 'extent');
  const drawW = Math.max(0, extents.maxX - extents.minX);
  const drawH = Math.max(0, extents.maxY - extents.minY);
  const longest = Math.max(drawW, drawH, 1e-6);
  const mmPerDrawingUnit = DXF_LONG_SIDE_MM / longest;
  const marginMm = DXF_LONG_SIDE_MM * DXF_MARGIN_SHARE;
  const widthMm = Math.max(MIN_PAPER_MM, drawW * mmPerDrawingUnit + 2 * marginMm);
  const heightMm = Math.max(MIN_PAPER_MM, drawH * mmPerDrawingUnit + 2 * marginMm);
  const scaleMmPerUnit = scaleMmPerUnitFor(widthMm, heightMm);
  const unitsPerMm = 1 / scaleMmPerUnit;
  const logicalScale = mmPerDrawingUnit * unitsPerMm;
  const marginLogical = marginMm * unitsPerMm;
  const toLogical = (p: Point): Point2D => ({
    x: marginLogical + (assertFinite(p[0], 'coordinate') - extents.minX) * logicalScale,
    y: marginLogical + (assertFinite(p[1], 'coordinate') - extents.minY) * logicalScale,
  });

  const writer = new W2dStreamWriter(scaleMmPerUnit, budget);
  writer.setLayer('0');
  writer.setColor(DXF_STROKE_RGBA[0], DXF_STROKE_RGBA[1], DXF_STROKE_RGBA[2], DXF_STROKE_RGBA[3]);
  writer.setLineWeight(Math.max(1, Math.round(DXF_STROKE_MM * unitsPerMm)));
  writer.setLineStyle('round', 'round');

  for (const stroke of drawing.strokes) writeDxfStroke(writer, stroke, toLogical, logicalScale);

  if (drawing.texts.length > 0) {
    writer.setColor(DXF_TEXT_RGBA[0], DXF_TEXT_RGBA[1], DXF_TEXT_RGBA[2], DXF_TEXT_RGBA[3]);
    for (const text of drawing.texts) {
      const base = toLogical(text.at);
      const rawHeight = assertFinite(text.height, 'font height');
      const rawRotation = assertFinite(text.rotation, 'angle');
      const widthFactor = assertFinite(text.widthFactor ?? 1, 'font width scale');
      if (text.fitLength !== undefined) assertFinite(text.fitLength, 'text fit length');
      const longestLine = text.lines.reduce((most, line) => Math.max(most, line.length), 0);
      const effectiveHeight =
        text.fitLength !== undefined && longestLine > 0
          ? Math.min(rawHeight, text.fitLength / (longestLine * TEXT_WIDTH_PER_CHARACTER))
          : rawHeight;
      if (!(effectiveHeight > 0)) continue;
      const heightLogical = effectiveHeight * logicalScale;
      const rotationRad = text.fitLength !== undefined ? 0 : rawRotation;
      const rotW2d = w2dAngle(rotationRad);
      const cos = Math.cos(rotationRad);
      const sin = Math.sin(rotationRad);
      writer.setFont({ heightLogical, rotationW2d: rotW2d, scaleX: widthFactor });
      text.lines.forEach((line, index) => {
        if (line.trim() === '') return;
        const drop = ((text.hangsFromTop ? 1 : 0) * effectiveHeight + index * effectiveHeight * MTEXT_LINE_PITCH) * logicalScale;
        const estWidth = line.length * heightLogical * TEXT_WIDTH_PER_CHARACTER * widthFactor;
        const shift = ANCHOR_SHARE[text.anchor] * estWidth;
        // In y-up coordinates: line drop runs along (sin, -cos), horizontal anchor shift runs along (-cos, -sin).
        const lx = base.x + drop * sin - shift * cos;
        const ly = base.y - drop * cos - shift * sin;
        writer.text(lx, ly, line);
      });
    }
  }

  if (budget.entities === 0) {
    throw new CadGeometryError('Cannot write DWF: drawing contains no drawable geometry or text.');
  }

  return {
    name: title || 'Model',
    widthMm,
    heightMm,
    background: [255, 255, 255],
    scaleMmPerUnit,
    w2d: writer.finish(),
  };
}

function isOrthogonalCircle(xAxis: Point2D, yAxis: Point2D): { radius: number; mirrored: boolean; baseDeg: number } | null {
  const major = Math.hypot(xAxis.x, xAxis.y);
  const minor = Math.hypot(yAxis.x, yAxis.y);
  if (!(major > 0 && minor > 0)) return null;
  const dot = xAxis.x * yAxis.x + xAxis.y * yAxis.y;
  if (Math.abs(dot) > ORTHOGONAL_TOLERANCE * major * minor) return null;
  if (Math.abs(major - minor) > 1e-6 * Math.max(major, minor)) return null;
  return {
    radius: major,
    mirrored: xAxis.x * yAxis.y - xAxis.y * yAxis.x < 0,
    baseDeg: (Math.atan2(xAxis.y, xAxis.x) * 180) / Math.PI,
  };
}

function emitCommandsToW2d(
  writer: W2dStreamWriter,
  commands: readonly PathCommand[],
  mapPt: (pt: Point2D) => Point2D,
  filled: boolean
): void {
  const subPaths: Array<{ points: Point2D[]; hasCurve: boolean; closed: boolean; curvePoints: Point2D[] }> = [];
  let current: { points: Point2D[]; hasCurve: boolean; closed: boolean; curvePoints: Point2D[] } | null = null;
  for (const cmd of commands) {
    if (cmd.op === 'M') {
      const pt = mapPt({ x: cmd.x, y: cmd.y });
      current = { points: [pt], hasCurve: false, closed: false, curvePoints: [pt] };
      subPaths.push(current);
    } else if (current === null) {
      continue;
    } else if (cmd.op === 'L') {
      const pt = mapPt({ x: cmd.x, y: cmd.y });
      current.points.push(pt);
      if (current.hasCurve) {
        const prev = current.curvePoints[current.curvePoints.length - 1];
        current.curvePoints.push(prev, pt, pt);
      } else {
        current.curvePoints.push(pt);
      }
    } else if (cmd.op === 'C') {
      const c1 = mapPt({ x: cmd.x1, y: cmd.y1 });
      const c2 = mapPt({ x: cmd.x2, y: cmd.y2 });
      const end = mapPt({ x: cmd.x, y: cmd.y });
      if (!current.hasCurve && current.points.length > 1) {
        const converted: Point2D[] = [current.points[0]];
        for (let i = 1; i < current.points.length; i += 1) {
          converted.push(current.points[i - 1], current.points[i], current.points[i]);
        }
        current.curvePoints = converted;
      }
      current.hasCurve = true;
      current.curvePoints.push(c1, c2, end);
      const from = current.points[current.points.length - 1];
      for (let step = 1; step <= 8; step += 1) {
        const t = step / 8;
        const u = 1 - t;
        current.points.push({
          x: u ** 3 * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * end.x,
          y: u ** 3 * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * end.y,
        });
      }
    } else if (cmd.op === 'Z') {
      current.closed = true;
    }
  }

  if (filled) {
    const rings = subPaths.filter((sub) => sub.points.length >= 3).map((sub) => sub.points);
    if (rings.length > 0) writer.contour(rings);
    return;
  }

  for (const sub of subPaths) {
    if (sub.hasCurve && !sub.closed) {
      writer.bezier(sub.curvePoints);
    } else if (sub.points.length === 2 && !sub.closed) {
      writer.line(sub.points[0].x, sub.points[0].y, sub.points[1].x, sub.points[1].y);
    } else if (sub.points.length >= 2) {
      writer.polyline(sub.points, sub.closed);
    }
  }
}

interface W2dSheetTransform {
  mapPt: (pt: Point2D) => Point2D;
  logicalPerSheetUnit: number;
  logicalPerPoint: number;
}

function isNonSolidBrush(brush: ReturnType<typeof entityInk>['fillBrush']): boolean {
  return brush !== null && brush.kind !== 'solid';
}

function writeNormalizedText(writer: W2dStreamWriter, entity: NormalizedEntity, page: SheetPage, xform: W2dSheetTransform): void {
  const ink = entityInk(entity, page);
  if (entity.glyphOutline !== null) {
    if (entity.glyphOutline.length > 0 && (ink.fill ?? ink.stroke) !== null) {
      const chosen = (ink.fill ?? ink.stroke)!;
      writer.setColor(chosen.color[0], chosen.color[1], chosen.color[2], chosen.alpha * 255);
      emitCommandsToW2d(writer, figureCommands(entity.glyphOutline), xform.mapPt, true);
    }
    return;
  }
  const layout = fitWhipText(entity, page, (text, heightPt, bold, italic) => measureHelveticaWidthPt(text, heightPt, bold, italic));
  if (layout === null) return;
  const chosen = ink.fill ?? ink.stroke;
  const color = chosen?.color ?? [0, 0, 0];
  writer.setColor(color[0], color[1], color[2], (chosen?.alpha ?? 1) * 255);
  writer.setFont({
    heightLogical: layout.heightPt * xform.logicalPerPoint,
    rotationW2d: w2dAngleDegrees(layout.rotationDeg),
    bold: layout.bold,
    italic: layout.italic,
    scaleX: layout.scaleX,
    shear: layout.shear,
  });
  const pos = xform.mapPt(layout.position);
  writer.text(pos.x, pos.y, layout.text);
}

function writeNormalizedFillGeometry(writer: W2dStreamWriter, entity: NormalizedEntity, xform: W2dSheetTransform): void {
  const geometry = entity.geometry;
  if (geometry.kind === 'circle') {
    const circ = isOrthogonalCircle(geometry.xAxis, geometry.yAxis);
    if (circ !== null) {
      const c = xform.mapPt(geometry.center);
      writer.circle(c.x, c.y, circ.radius * xform.logicalPerSheetUnit, undefined, undefined, true);
      return;
    }
  }
  if (geometry.kind === 'contour_set') {
    writer.contour(geometry.contours.map((ring) => ring.map(xform.mapPt)));
    return;
  }
  const commands = geometryCommands(geometry);
  if (commands !== null && commands.length > 0) emitCommandsToW2d(writer, commands, xform.mapPt, true);
}

function writeNormalizedStrokeGeometry(writer: W2dStreamWriter, entity: NormalizedEntity, xform: W2dSheetTransform): void {
  const geometry = entity.geometry;
  if (geometry.kind === 'line') {
    const a = xform.mapPt(geometry.points[0]);
    const b = xform.mapPt(geometry.points[1]);
    writer.line(a.x, a.y, b.x, b.y);
    return;
  }
  if (geometry.kind === 'circle' || geometry.kind === 'arc') {
    const circ = isOrthogonalCircle(geometry.xAxis, geometry.yAxis);
    if (circ !== null) {
      const c = xform.mapPt(geometry.center);
      if (geometry.kind === 'circle') {
        writer.circle(c.x, c.y, circ.radius * xform.logicalPerSheetUnit, undefined, undefined, false);
        return;
      }
      const signedSweep = geometry.endAngleDegrees - geometry.startAngleDegrees;
      if (signedSweep > 0 && signedSweep < 360) {
        const sweepW2d = Math.round((signedSweep / 360) * W2D_FULL_TURN);
        if (sweepW2d > 0 && sweepW2d < W2D_FULL_TURN) {
          const startDeg = circ.mirrored ? circ.baseDeg - geometry.endAngleDegrees : circ.baseDeg + geometry.startAngleDegrees;
          const startW2d = w2dAngleDegrees(startDeg);
          writer.circle(c.x, c.y, circ.radius * xform.logicalPerSheetUnit, startW2d, startW2d + sweepW2d, false);
          return;
        }
      }
    }
  }
  const commands = geometryCommands(geometry);
  if (commands !== null && commands.length > 0) emitCommandsToW2d(writer, commands, xform.mapPt, false);
}

function writeNormalizedEntity(writer: W2dStreamWriter, entity: NormalizedEntity, page: SheetPage, xform: W2dSheetTransform): void {
  if (!entity.style.visible) return;
  writer.setLayer(entity.style.layerName ?? (entity.style.layerNumber === null ? '0' : `Layer ${entity.style.layerNumber}`));
  const geometry = entity.geometry;

  if (geometry.kind === 'image') {
    reportConversionWarning('A picture of the sheet is not embedded in the W2D stream and is left out.');
    return;
  }
  if (geometry.kind === 'text') {
    writeNormalizedText(writer, entity, page, xform);
    return;
  }

  const gouraud = gouraudParts(geometry);
  if (gouraud !== null) {
    for (const part of gouraud as ColoredPart[]) {
      writer.setColor(part.color[0], part.color[1], part.color[2], part.alpha * entity.style.opacity * 255);
      writer.setLineWeight(Math.max(1, Math.round(HAIRLINE_PT * xform.logicalPerPoint)));
      writer.setLinePattern('Solid');
      emitCommandsToW2d(writer, part.commands, xform.mapPt, part.filled);
    }
    return;
  }

  const ink = entityInk(entity, page);
  if (isNonSolidBrush(ink.fillBrush) || isNonSolidBrush(ink.strokeBrush)) {
    reportConversionWarning('A gradient or patterned brush of the sheet is not represented in the W2D stream.');
  }
  if (ink.fill !== null) {
    writer.setColor(ink.fill.color[0], ink.fill.color[1], ink.fill.color[2], ink.fill.alpha * 255);
    writeNormalizedFillGeometry(writer, entity, xform);
  }
  if (ink.stroke !== null) {
    const strokeWidthPt = geometry.kind === 'polymarker' ? Math.max(ink.stroke.width, MARKER_HALF_SIZE_PT) : ink.stroke.width;
    writer.setColor(ink.stroke.color[0], ink.stroke.color[1], ink.stroke.color[2], ink.stroke.alpha * 255);
    writer.setLineWeight(Math.max(1, Math.round(strokeWidthPt * xform.logicalPerPoint)));
    writer.setLinePattern(w2dLinePattern(entity.style.linePattern, ink.stroke.dash));
    writer.setLineStyle(ink.stroke.cap, ink.stroke.join);
    writeNormalizedStrokeGeometry(writer, entity, xform);
  }
}

function buildNormalizedSheet(sheet: NormalizedSheet, index: number, budget: W2dBudget): BuiltDwfSheet {
  const page = sheetPage(sheet);
  const widthMm = Math.max(MIN_PAPER_MM, assertFinite(page.widthPt, 'paper width') * MM_PER_POINT);
  const heightMm = Math.max(MIN_PAPER_MM, assertFinite(page.heightPt, 'paper height') * MM_PER_POINT);
  const scaleMmPerUnit = scaleMmPerUnitFor(widthMm, heightMm);
  const unitsPerMm = 1 / scaleMmPerUnit;
  const logicalPerPoint = MM_PER_POINT * unitsPerMm;
  const logicalPerSheetUnit = assertFinite(page.scale, 'sheet scale') * logicalPerPoint;
  const minX = assertFinite(page.minX, 'sheet minX');
  const minY = assertFinite(page.minY, 'sheet minY');
  const xform: W2dSheetTransform = {
    mapPt: (pt) => ({
      x: (assertFinite(pt.x, 'coordinate') - minX) * logicalPerSheetUnit,
      y: (assertFinite(pt.y, 'coordinate') - minY) * logicalPerSheetUnit,
    }),
    logicalPerSheetUnit,
    logicalPerPoint,
  };

  const writer = new W2dStreamWriter(scaleMmPerUnit, budget);
  for (const entity of sheet.entities) {
    writeNormalizedEntity(writer, entity, page, xform);
  }

  return {
    name: sheet.name || `Sheet ${index + 1}`,
    widthMm,
    heightMm,
    background: page.background,
    scaleMmPerUnit,
    w2d: writer.finish(),
  };
}

async function packageDwf6(sheets: readonly BuiltDwfSheet[]): Promise<Buffer> {
  const zip = new ZipArchive();
  const sections: string[] = [];

  sheets.forEach((sheet, idx) => {
    const order = idx + 1;
    const dir = `sheet_${order}`;
    const descHref = `${dir}/descriptor.xml`;
    const w2dHref = `${dir}/drawing.w2d`;
    const w = fmtFloat(sheet.widthMm);
    const h = fmtFloat(sheet.heightMm);
    const s = fmtFloat(sheet.scaleMmPerUnit);
    const bg = `${Math.round(sheet.background[0])} ${Math.round(sheet.background[1])} ${Math.round(sheet.background[2])}`;

    sections.push(
      `    <dwf:Section type="com.autodesk.dwf.ePlot" name="${dir}" title="${escapeXmlAttr(sheet.name)}">` +
        `<dwf:Toc>` +
        `<dwf:Resource role="descriptor" mime="text/xml" href="${descHref}"/>` +
        `<dwf:Resource role="2d streaming graphics" mime="application/x-w2d" href="${w2dHref}"/>` +
        `</dwf:Toc></dwf:Section>`
    );

    const descriptorXml = `<?xml version="1.0" encoding="UTF-8"?>
<ePlot:Page xmlns:ePlot="${DWF_EPLOT_NS}" version="1.2" plotOrder="${order}" name="${escapeXmlAttr(sheet.name)}">
  <ePlot:Paper show="true" units="mm" width="${w}" height="${h}" clip="0 0 ${w} ${h}" color="${bg}"/>
  <ePlot:Resources>
    <ePlot:GraphicResource role="2d streaming graphics" mime="application/x-w2d" href="${w2dHref}" transform="${s} 0 0 0 0 ${s} 0 0 0 0 1 0 0 0 0 1" clip="0 0 ${w} ${h}" extents="0 0 ${w} ${h}"/>
  </ePlot:Resources>
</ePlot:Page>`;

    zip.file(descHref, descriptorXml);
    zip.file(w2dHref, Buffer.from(sheet.w2d, 'latin1'));
  });

  const manifestXml = `<?xml version="1.0" encoding="UTF-8"?>
<dwf:Manifest xmlns:dwf="${DWF_MANIFEST_NS}" version="6.0">
  <dwf:Interfaces>
    <dwf:Interface objectId="${EPLOT_INTERFACE_ID}" name="ePlot"/>
  </dwf:Interfaces>
  <dwf:Sections>
${sections.join('\n')}
  </dwf:Sections>
</dwf:Manifest>`;
  zip.file('manifest.xml', manifestXml);

  const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return Buffer.concat([DWF_PACKAGE_HEADER, zipBuffer]);
}

/** Encodes a parsed 2D DXF drawing as a DWF 6 ePlot package. */
export async function dxfDrawingToDwf(drawing: DxfDrawing, title = 'Model'): Promise<Buffer> {
  const budget: W2dBudget = { entities: 0, points: 0 };
  const sheet = buildDxfSheet(drawing, title, budget);
  return packageDwf6([sheet]);
}

/** Encodes one or more normalized DWF/DWFx sheets as a DWF 6 ePlot package. */
export async function sheetsToDwf(
  sheets: Iterable<NormalizedSheet> | AsyncIterable<NormalizedSheet>
): Promise<Buffer> {
  const budget: W2dBudget = { entities: 0, points: 0 };
  const built: BuiltDwfSheet[] = [];
  for await (const sheet of sheets) {
    if (built.length >= MAX_DWF_SHEETS) {
      throw new CadExpansionLimitError(`DWF output exceeds the ${MAX_DWF_SHEETS}-sheet limit.`);
    }
    built.push(buildNormalizedSheet(sheet, built.length, budget));
  }
  if (built.length === 0) {
    throw new UnprocessableCadInputError('Cannot write DWF: source contains no 2D sheet.');
  }
  return packageDwf6(built);
}
