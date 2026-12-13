import { Encodings, Font, FontNames } from '@pdf-lib/standard-fonts';
import type { Affine2D, NormalizedBrush, NormalizedEntity, NormalizedGeometry, NormalizedGradientStop, NormalizedPathFigure, NormalizedSheet, NormalizedStyle, Point2D, Rgba } from './vendor/ezdwf/normalized';
import { MappedEntityList } from './vendor/ezdwf/normalized-list';

/**
 * What a sheet of a DWF file is drawn from, shared by the SVG, PDF and DXF writers: the page of the sheet in points, the outline of every
 * entity as moves, lines and cubic curves, and its pen and fill (entry 524 of docs/policy-decisions.md).
 */

export type PathCommand =
  | { op: 'M'; x: number; y: number }
  | { op: 'L'; x: number; y: number }
  | { op: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { op: 'Z' };

export type Rgb = readonly [number, number, number];

/** Points of a unit of the paper: millimetre, centimetre, inch and the XPS device-independent pixel (1/96 inch). */
const POINTS_PER_UNIT: Readonly<Record<string, number>> = {
  mm: 72 / 25.4,
  millimeters: 72 / 25.4,
  millimetres: 72 / 25.4,
  cm: 72 / 2.54,
  in: 72,
  inch: 72,
  inches: 72,
  dip: 0.75,
  pt: 1,
  points: 1,
};

/** The long side of a sheet that has no paper (a DWF stream of release 0.xx), in points. */
export const UNPAPERED_LONG_SIDE_PT = 1000;
/** The margin around the content of a sheet that has no paper, as a share of its long side. */
const UNPAPERED_MARGIN_SHARE = 0.02;
const FULL_TURN = 2 * Math.PI;
const MAX_ARC_STEP = Math.PI / 2;

export interface SheetPage {
  /** The paper rectangle in the units of the sheet: the first corner is the bottom left (y points up). */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Points of one unit of the sheet. */
  scale: number;
  widthPt: number;
  heightPt: number;
  background: Rgb;
  /** Whether the file states the paper (an ePlot page) and not only its content. */
  paper: boolean;
}

const WHITE: Rgb = [255, 255, 255];

/** The ratio of light ink above which a sheet with no paper is drawn on black: such a stream was plotted for a black screen. */
const LIGHT_INK_SHARE = 0.5;
const LIGHT_CHANNEL = 200;

function isLight(color: Rgba | null): boolean {
  return color !== null && color[0] >= LIGHT_CHANNEL && color[1] >= LIGHT_CHANNEL && color[2] >= LIGHT_CHANNEL;
}

function drawsOnBlack(sheet: NormalizedSheet): boolean {
  let light = 0;
  let total = 0;
  for (const entity of sheet.entities) {
    if (entity.geometry.kind === 'image') continue;
    total += 1;
    if (isLight(inkColor(entity, entity.style.color))) light += 1;
  }
  return total > 0 && light / total > LIGHT_INK_SHARE;
}

/** The page of a sheet: its paper when the file gives one, else its content box with a margin, in points. */
export function sheetPage(sheet: NormalizedSheet): SheetPage {
  const unitScale = sheet.units === null ? undefined : POINTS_PER_UNIT[sheet.units.toLowerCase()];
  if (sheet.paperBounds !== null) {
    const [minX, minY, maxX, maxY] = sheet.paperBounds;
    const scale = unitScale ?? POINTS_PER_UNIT.mm;
    const background: Rgb = sheet.backgroundColor ?? WHITE;
    return { minX, minY, maxX, maxY, scale, widthPt: (maxX - minX) * scale, heightPt: (maxY - minY) * scale, background, paper: true };
  }
  const [minX, minY, maxX, maxY] = sheet.contentBounds ?? [0, 0, 1, 1];
  const longest = Math.max(maxX - minX, maxY - minY, Number.MIN_VALUE);
  const margin = longest * UNPAPERED_MARGIN_SHARE;
  const scale = UNPAPERED_LONG_SIDE_PT / (longest * (1 + 2 * UNPAPERED_MARGIN_SHARE));
  const box = { minX: minX - margin, minY: minY - margin, maxX: maxX + margin, maxY: maxY + margin };
  return {
    ...box,
    scale,
    widthPt: (box.maxX - box.minX) * scale,
    heightPt: (box.maxY - box.minY) * scale,
    background: drawsOnBlack(sheet) ? [0, 0, 0] : WHITE,
    paper: false,
  };
}

/** A point of the sheet on the page in points, y pointing down. */
export function toPage(page: SheetPage, point: Point2D): Point2D {
  return { x: (point.x - page.minX) * page.scale, y: (page.maxY - point.y) * page.scale };
}

function cubicArc(center: Point2D, xAxis: Point2D, yAxis: Point2D, start: number, sweep: number, commands: PathCommand[]): void {
  const steps = Math.max(1, Math.ceil(Math.abs(sweep) / MAX_ARC_STEP - 1e-9));
  const step = sweep / steps;
  const k = (4 / 3) * Math.tan(step / 4);
  const at = (t: number): Point2D => ({ x: center.x + xAxis.x * Math.cos(t) + yAxis.x * Math.sin(t), y: center.y + xAxis.y * Math.cos(t) + yAxis.y * Math.sin(t) });
  const derivative = (t: number): Point2D => ({ x: -xAxis.x * Math.sin(t) + yAxis.x * Math.cos(t), y: -xAxis.y * Math.sin(t) + yAxis.y * Math.cos(t) });
  for (let index = 0; index < steps; index += 1) {
    const t0 = start + index * step;
    const t1 = t0 + step;
    const p0 = at(t0);
    const p1 = at(t1);
    const d0 = derivative(t0);
    const d1 = derivative(t1);
    commands.push({ op: 'C', x1: p0.x + k * d0.x, y1: p0.y + k * d0.y, x2: p1.x - k * d1.x, y2: p1.y - k * d1.y, x: p1.x, y: p1.y });
  }
}

const degrees = (value: number): number => (value * Math.PI) / 180;

/** The commands of an ellipse or one of its arcs: parameters in degrees, the sweep running from the start angle to the end angle. */
export function ellipseCommands(center: Point2D, xAxis: Point2D, yAxis: Point2D, startDegrees: number, endDegrees: number, closed: boolean): PathCommand[] {
  const start = degrees(startDegrees);
  const sweep = closed ? FULL_TURN : degrees(endDegrees - startDegrees);
  const first = { x: center.x + xAxis.x * Math.cos(start) + yAxis.x * Math.sin(start), y: center.y + xAxis.y * Math.cos(start) + yAxis.y * Math.sin(start) };
  const commands: PathCommand[] = [{ op: 'M', x: first.x, y: first.y }];
  cubicArc(center, xAxis, yAxis, start, sweep, commands);
  if (closed) commands.push({ op: 'Z' });
  return commands;
}

function polyline(points: readonly Point2D[], closed: boolean): PathCommand[] {
  if (points.length === 0) return [];
  const commands: PathCommand[] = [{ op: 'M', x: points[0].x, y: points[0].y }];
  for (let index = 1; index < points.length; index += 1) commands.push({ op: 'L', x: points[index].x, y: points[index].y });
  if (closed) commands.push({ op: 'Z' });
  return commands;
}

/** A poly-Bezier of W2D: a start point and groups of three points (two controls and an end). */
function polyBezier(points: readonly Point2D[]): PathCommand[] {
  if (points.length === 0) return [];
  const commands: PathCommand[] = [{ op: 'M', x: points[0].x, y: points[0].y }];
  for (let index = 1; index + 2 < points.length; index += 3) {
    commands.push({ op: 'C', x1: points[index].x, y1: points[index].y, x2: points[index + 1].x, y2: points[index + 1].y, x: points[index + 2].x, y: points[index + 2].y });
  }
  return commands;
}

/** The triangles a strip of points makes: every three consecutive points. */
function triangleStrip(points: readonly Point2D[]): PathCommand[] {
  const commands: PathCommand[] = [];
  for (let index = 0; index + 2 < points.length; index += 1) commands.push(...polyline([points[index], points[index + 1], points[index + 2]], true));
  return commands;
}

/** The commands of the figures of an XPS or glyph path, the arcs as cubic curves. */
export function figureCommands(figures: readonly NormalizedPathFigure[]): PathCommand[] {
  const commands: PathCommand[] = [];
  for (const figure of figures) {
    commands.push({ op: 'M', x: figure.start.x, y: figure.start.y });
    for (const segment of figure.segments) {
      switch (segment.kind) {
        case 'line':
          commands.push({ op: 'L', x: segment.end.x, y: segment.end.y });
          break;
        case 'cubic_bezier':
          commands.push({ op: 'C', x1: segment.control1.x, y1: segment.control1.y, x2: segment.control2.x, y2: segment.control2.y, x: segment.end.x, y: segment.end.y });
          break;
        case 'quadratic_bezier': {
          const previous = lastPoint(commands, figure.start);
          commands.push({
            op: 'C',
            x1: previous.x + (2 / 3) * (segment.control.x - previous.x),
            y1: previous.y + (2 / 3) * (segment.control.y - previous.y),
            x2: segment.end.x + (2 / 3) * (segment.control.x - segment.end.x),
            y2: segment.end.y + (2 / 3) * (segment.control.y - segment.end.y),
            x: segment.end.x,
            y: segment.end.y,
          });
          break;
        }
        case 'elliptical_arc':
          cubicArc(segment.center, segment.xAxis, segment.yAxis, degrees(segment.startAngleDegrees), degrees(segment.sweepAngleDegrees), commands);
          break;
      }
    }
    if (figure.closed) commands.push({ op: 'Z' });
  }
  return commands;
}

function lastPoint(commands: readonly PathCommand[], fallback: Point2D): Point2D {
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const command = commands[index];
    if (command.op !== 'Z') return { x: command.x, y: command.y };
  }
  return fallback;
}

/** The marker of a draw-polymarker point: a small cross of this size in points, drawn at the point. */
export const MARKER_HALF_SIZE_PT = 1;

/** What an entity draws as a path, or null for the text and the picture, which are drawn on their own. */
export function geometryCommands(geometry: NormalizedGeometry): PathCommand[] | null {
  switch (geometry.kind) {
    case 'line':
    case 'polyline':
      return polyline(geometry.points, false);
    case 'polygon':
      return polyline(geometry.points, true);
    case 'polymarker':
      return geometry.points.flatMap((point) => polyline([point, point], false));
    case 'poly_bezier':
      return polyBezier(geometry.points);
    case 'polytriangle':
    case 'textured_polytriangle':
      return triangleStrip(geometry.points);
    case 'gouraud_polyline':
      return polyline(geometry.points.map((entry) => entry.point), false);
    case 'gouraud_polytriangle':
      return triangleStrip(geometry.points.map((entry) => entry.point));
    case 'contour_set':
      return geometry.contours.flatMap((contour) => polyline(contour, true));
    case 'circle':
      return ellipseCommands(geometry.center, geometry.xAxis, geometry.yAxis, 0, 360, true);
    case 'arc':
      return ellipseCommands(geometry.center, geometry.xAxis, geometry.yAxis, geometry.startAngleDegrees, geometry.endAngleDegrees, false);
    case 'ellipse':
      return ellipseCommands(geometry.center, geometry.xAxis, geometry.yAxis, geometry.startAngleDegrees, geometry.endAngleDegrees, geometry.closed);
    case 'path':
      return figureCommands(geometry.figures);
    case 'text':
    case 'image':
      return null;
  }
}

/** A piece of a Gouraud-shaded entity: a triangle filled with the mean of the colours of its corners, or a segment stroked with the colour of its first end. */
export interface ColoredPart {
  commands: PathCommand[];
  color: Rgb;
  alpha: number;
  filled: boolean;
  points: Point2D[];
}

const meanOf = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

/** The coloured pieces of a Gouraud triangle strip or polyline; null for any other geometry. */
export function gouraudParts(geometry: NormalizedGeometry): ColoredPart[] | null {
  if (geometry.kind === 'gouraud_polytriangle') {
    const parts: ColoredPart[] = [];
    for (let index = 0; index + 2 < geometry.points.length; index += 1) {
      const corners = [geometry.points[index], geometry.points[index + 1], geometry.points[index + 2]];
      const points = corners.map((corner) => corner.point);
      parts.push({
        commands: polyline(points, true),
        color: [
          Math.round(meanOf(corners.map((corner) => corner.color[0]))),
          Math.round(meanOf(corners.map((corner) => corner.color[1]))),
          Math.round(meanOf(corners.map((corner) => corner.color[2]))),
        ],
        alpha: meanOf(corners.map((corner) => corner.color[3])) / 255,
        filled: true,
        points,
      });
    }
    return parts;
  }
  if (geometry.kind === 'gouraud_polyline') {
    const parts: ColoredPart[] = [];
    for (let index = 0; index + 1 < geometry.points.length; index += 1) {
      const from = geometry.points[index];
      const points = [from.point, geometry.points[index + 1].point];
      parts.push({ commands: polyline(points, false), color: [from.color[0], from.color[1], from.color[2]], alpha: from.color[3] / 255, filled: false, points });
    }
    return parts;
  }
  return null;
}

export interface EntityInk {
  stroke: { color: Rgb; alpha: number; width: number; dash: number[]; cap: 'butt' | 'round' | 'square'; join: 'miter' | 'round' | 'bevel' } | null;
  fill: { color: Rgb; alpha: number; evenOdd: boolean } | null;
  strokeBrush: NormalizedBrush | null;
  fillBrush: NormalizedBrush | null;
}

export interface WhipTextLayout {
  text: string;
  /** Baseline origin in sheet units (before toPage). */
  position: Point2D;
  /** Unscaled font em-height in points. */
  heightPt: number;
  /** Counter-clockwise baseline angle in degrees (Y-up sheet coordinates). */
  rotationDeg: number;
  /** Horizontal scale factor applied along the rotated baseline. */
  scaleX: number;
  /** Oblique slant tan(angle) along the rotated baseline (positive leans top-right). */
  shear: number;
  bold: boolean;
  italic: boolean;
  fontName: string | null;
}

const WHIP_SCALE_MIN = 0.05;
const WHIP_SCALE_MAX = 20;
const WHIP_SHEAR_MAX = 2;
const WHIP_WIDTH_SCALE_UNIT = 1024;
const WHIP_OBLIQUE_TURN = 65_536;

const HELVETICA_FACES = [
  FontNames.Helvetica,
  FontNames.HelveticaBold,
  FontNames.HelveticaOblique,
  FontNames.HelveticaBoldOblique,
] as const;
const helveticaCache = new Map<string, { face: Font; table: Int32Array }>();
const LATIN_CODES = 256;
const MISSING_GLYPH_WIDTH = -1;
const FALLBACK_GLYPH_MILLE = 556;
const PER_MILLE = 1000;

function helveticaMetrics(bold: boolean, italic: boolean): { face: Font; table: Int32Array } {
  const name = HELVETICA_FACES[(bold ? 1 : 0) + (italic ? 2 : 0)];
  let entry = helveticaCache.get(name);
  if (!entry) {
    const face = Font.load(name);
    const table = new Int32Array(LATIN_CODES).fill(MISSING_GLYPH_WIDTH);
    for (let code = 0; code < LATIN_CODES; code += 1) {
      if (!Encodings.WinAnsi.canEncodeUnicodeCodePoint(code)) continue;
      const width = face.getWidthOfGlyph(Encodings.WinAnsi.encodeUnicodeCodePoint(code).name);
      if (width !== undefined) table[code] = width;
    }
    entry = { face, table };
    helveticaCache.set(name, entry);
  }
  return entry;
}

/** Approximates unscaled horizontal width of `text` in points using Helvetica standard-font metrics. */
export function measureHelveticaWidthPt(text: string, heightPt: number, bold: boolean, italic: boolean): number {
  const { face, table } = helveticaMetrics(bold, italic);
  let units = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index);
    if (code === undefined) continue;
    if (code > 0xffff) index += 1;
    let glyphWidth = code < LATIN_CODES ? table[code] : MISSING_GLYPH_WIDTH;
    if (glyphWidth < 0 && Encodings.WinAnsi.canEncodeUnicodeCodePoint(code)) {
      glyphWidth = face.getWidthOfGlyph(Encodings.WinAnsi.encodeUnicodeCodePoint(code).name) ?? MISSING_GLYPH_WIDTH;
    }
    units += glyphWidth >= 0 ? glyphWidth : FALLBACK_GLYPH_MILLE;
  }
  return (units * heightPt) / PER_MILLE;
}

export function mulAffine(left: Affine2D, right: Affine2D): Affine2D {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f,
  };
}

export function translateAffine(tx: number, ty: number): Affine2D {
  return { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty };
}

/** Maps brush-local XPS coordinates through `brushTransform` into Y-down page coordinates scaled by `userScale`. */
export function pageBrushMatrix(brushTransform: Affine2D, page: SheetPage, userScale = 1): Affine2D {
  const scale = page.scale * userScale;
  return {
    a: brushTransform.a * scale,
    b: -brushTransform.b * scale,
    c: brushTransform.c * scale,
    d: -brushTransform.d * scale,
    e: (brushTransform.e - page.minX) * scale,
    f: (page.maxY - brushTransform.f) * scale,
  };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Clamps gradient stops to [0, 1] and pads endpoints at 0 and 1 per ECMA-388 §11.2.2 so Repeat/Reflect hold plateau intervals. */
export function padGradientStops(stops: readonly NormalizedGradientStop[]): NormalizedGradientStop[] {
  if (stops.length === 0) {
    return [
      { offset: 0, color: [0, 0, 0, 255] },
      { offset: 1, color: [0, 0, 0, 255] },
    ];
  }
  const clean = stops.map((stop) => ({ offset: clamp(stop.offset, 0, 1), color: stop.color }));
  if (clean[0].offset > 0) clean.unshift({ offset: 0, color: clean[0].color });
  if (clean[clean.length - 1].offset < 1) clean.push({ offset: 1, color: clean[clean.length - 1].color });
  return clean;
}

function obliqueShearFromW2d(oblique: number | null, italic: boolean): number {
  if (italic || oblique === null || oblique === 0) return 0;
  let degrees = ((oblique % WHIP_OBLIQUE_TURN) * 360) / WHIP_OBLIQUE_TURN;
  if (degrees > 180) degrees -= 360;
  if (Math.abs(degrees) < 1e-3) return 0;
  const shear = Math.tan((degrees * Math.PI) / 180);
  return Math.abs(shear) < 1e-4 ? 0 : clamp(shear, -WHIP_SHEAR_MAX, WHIP_SHEAR_MAX);
}

/**
 * Resolves WHIP/W2D text placement, rotation, horizontal scale and oblique shear from optional bounding quadrangle `[b0, b1, b2, b3]`,
 * falling back to `SetFont` height, rotation, `widthScale` and `oblique` when bounds are absent or degenerate.
 */
export function fitWhipText(
  entity: NormalizedEntity,
  page: SheetPage,
  measureWidthPt: (text: string, heightPt: number, bold: boolean, italic: boolean, fontName: string | null) => number
): WhipTextLayout | null {
  if (entity.geometry.kind !== 'text' || entity.geometry.text === '') return null;
  const { text, position, bounds } = entity.geometry;
  const font = entity.style.font;
  const bold = font.bold === true;
  const italic = font.italic === true;
  const fontName = font.canonicalName ?? font.name;
  const styleHeightPt = (entity.style.fontHeight ?? 0) * page.scale;

  if (bounds !== null) {
    const [b0, b1, , b3] = bounds;
    const ux = b1.x - b0.x;
    const uy = b1.y - b0.y;
    const uLen = Math.hypot(ux, uy);
    const vx = b3.x - b0.x;
    const vy = b3.y - b0.y;
    const cross = ux * vy - uy * vx;
    if (uLen > 1e-9 && Number.isFinite(cross) && Math.abs(cross) > 1e-12) {
      const uhx = ux / uLen;
      const uhy = uy / uLen;
      const nhx = cross >= 0 ? -uhy : uhy;
      const nhy = cross >= 0 ? uhx : -uhx;
      const perpUnits = vx * nhx + vy * nhy;
      const perpPt = perpUnits * page.scale;
      const heightPt = styleHeightPt > 0 && styleHeightPt <= perpPt * 1.2 ? styleHeightPt : perpPt;
      if (!(heightPt > 0)) return null;
      const rotationDeg = (Math.atan2(uy, ux) * 180) / Math.PI;
      const targetWidthPt = uLen * page.scale;
      const naturalWidthPt = measureWidthPt(text, heightPt, bold, italic, fontName);
      const scaleX = naturalWidthPt > 1e-6 ? clamp(targetWidthPt / naturalWidthPt, WHIP_SCALE_MIN, WHIP_SCALE_MAX) : 1;
      const vTan = vx * uhx + vy * uhy;
      const rawShear = perpUnits > 1e-9 && !italic ? vTan / perpUnits : 0;
      const shear = Math.abs(rawShear) < 1e-4 ? 0 : clamp(rawShear, -WHIP_SHEAR_MAX, WHIP_SHEAR_MAX);
      return { text, position, heightPt, rotationDeg, scaleX, shear, bold, italic, fontName };
    }
  }

  if (!(styleHeightPt > 0)) return null;
  const rawScaleX = font.widthScale !== null && font.widthScale > 0 ? font.widthScale / WHIP_WIDTH_SCALE_UNIT : 1;
  return {
    text,
    position,
    heightPt: styleHeightPt,
    rotationDeg: entity.style.fontRotationDegrees ?? 0,
    scaleX: clamp(rawScaleX, WHIP_SCALE_MIN, WHIP_SCALE_MAX),
    shear: obliqueShearFromW2d(font.oblique, italic),
    bold,
    italic,
    fontName,
  };
}

const BLACK: Rgb = [0, 0, 0];
/** The thinnest stroke drawn, in points: a W2D weight of 0 is the thinnest line the device draws. */
export const HAIRLINE_PT = 0.25;

const DASHES: ReadonlyArray<readonly [RegExp, number[]]> = [
  [/^dotted$|^iso_dot$|^sparse_dot$/i, [1, 3]],
  [/^dash_dot$|^iso_dash_dot$/i, [6, 2, 1, 2]],
  [/dot/i, [6, 2, 1, 2, 1, 2]],
  [/long/i, [12, 4]],
  [/short/i, [3, 2]],
  [/dash/i, [6, 3]],
];

function dashOf(pattern: string | null): number[] {
  if (pattern === null || pattern === '' || /^solid$/i.test(pattern) || pattern.startsWith('index:')) return [];
  return DASHES.find(([test]) => test.test(pattern))?.[1] ?? [];
}

const CAPS: Readonly<Record<string, 'butt' | 'round' | 'square'>> = { butt: 'butt', round: 'round', square: 'square', flat: 'butt' };
const JOINS: Readonly<Record<string, 'miter' | 'round' | 'bevel'>> = { miter: 'miter', round: 'round', bevel: 'bevel' };

function rgbOf(color: Rgba | null): Rgb {
  return color === null ? BLACK : [color[0], color[1], color[2]];
}

const CUBE_LEVELS = [0, 51, 102, 153, 204, 255];
const GRAY_STEPS = [0, 13, 26, 40, 53, 67, 80, 93, 107, 120, 134, 147, 161, 174, 187, 201, 214, 228, 241, 255];
/** The ten system colours at the start of the Windows palette and the ten at its end, as red, green, blue. */
const PALETTE_FIRST: readonly Rgb[] = [[0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0], [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192], [192, 220, 192], [166, 202, 240]];
const PALETTE_LAST: readonly Rgb[] = [[255, 251, 240], [160, 160, 164], [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0], [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255]];

let defaultPalette: Rgb[] | null = null;

/**
 * The colour map of a W2D stream that selects colours by index and never defines a map: the 256-colour Windows palette that the preset dictionary of the
 * compressed blocks of the format carries (`appendBinaryColorMap` of vendor/ezdwf/w2d-compression.ts holds it as blue, green, red bytes): ten system
 * colours, the 6 x 6 x 6 colour cube, twenty greys and ten system colours. Index 0 is black and index 255 white.
 */
export function defaultIndexedColor(index: number): Rgb | null {
  if (defaultPalette === null) {
    const palette: Rgb[] = [...PALETTE_FIRST];
    for (const red of CUBE_LEVELS) for (const green of CUBE_LEVELS) for (const blue of CUBE_LEVELS) palette.push([red, green, blue]);
    for (const gray of GRAY_STEPS) palette.push([gray, gray, gray]);
    palette.push(...PALETTE_LAST);
    defaultPalette = palette;
  }
  return defaultPalette[index] ?? null;
}

/** The colour an entity draws in: the colour the file states, else the entry of the default palette its colour index names, else black. */
function inkColor(entity: NormalizedEntity, color: Rgba | null): Rgba | null {
  if (color !== null || entity.style.colorIndex === null) return color;
  const entry = defaultIndexedColor(entity.style.colorIndex);
  return entry === null ? null : [entry[0], entry[1], entry[2], 255];
}

function representativeBrushColor(brush: NormalizedBrush): { color: Rgb; alpha: number } {
  switch (brush.kind) {
    case 'solid':
      return { color: [brush.color[0], brush.color[1], brush.color[2]], alpha: (brush.color[3] / 255) * brush.opacity };
    case 'linear_gradient':
    case 'radial_gradient': {
      const stop = brush.brush.stops[0]?.color ?? [0, 0, 0, 255];
      return { color: [stop[0], stop[1], stop[2]], alpha: (stop[3] / 255) * brush.brush.opacity };
    }
    case 'image':
    case 'visual':
      return { color: BLACK, alpha: brush.brush.opacity };
    case 'unsupported':
      return { color: BLACK, alpha: 1 };
  }
}

/**
 * The pen and the fill of an entity. A W2D entity strokes its outline and fills it only when the fill mode of the stream is on; an XPS path strokes
 * with its stroke brush and fills with its fill brush. The width is in points.
 */
export function entityInk(entity: NormalizedEntity, page: SheetPage): EntityInk {
  const style = entity.style;
  const isXps = entity.resourceRole === 'xps fixed page';
  const alpha = (color: Rgba | null): number => (color === null ? 1 : (color[3] / 255) * style.opacity);
  const strokeSource = inkColor(entity, style.strokeColor ?? style.color);
  const fillSource = inkColor(entity, style.fillColor ?? style.color);
  const widthPt = Math.max((isXps ? (style.strokeThickness ?? 0) : (style.nominalStrokeWidth ?? 0)) * page.scale, HAIRLINE_PT);
  const strokeBase: NonNullable<EntityInk['stroke']> = {
    color: rgbOf(strokeSource),
    alpha: alpha(strokeSource),
    width: widthPt,
    dash: isXps ? style.strokeDashArray.map((value) => value * page.scale) : dashOf(style.linePattern),
    cap: CAPS[(style.strokeStartLineCap ?? '').toLowerCase()] ?? (isXps ? 'butt' : 'round'),
    join: JOINS[(style.strokeLineJoin ?? '').toLowerCase()] ?? 'round',
  };
  if (isXps) {
    const evenOdd = entity.geometry.kind === 'path' && entity.geometry.fillRule === 'even_odd';
    const fillBrush = style.fillBrush !== null && style.fillBrush.kind !== 'unsupported' ? style.fillBrush : null;
    const strokeBrush = style.strokeBrush !== null && style.strokeBrush.kind !== 'unsupported' ? style.strokeBrush : null;
    let fill: EntityInk['fill'] = null;
    if (style.fillColor !== null) {
      fill = { color: rgbOf(style.fillColor), alpha: alpha(style.fillColor), evenOdd };
    } else if (fillBrush !== null) {
      const rep = representativeBrushColor(fillBrush);
      fill = { color: rep.color, alpha: rep.alpha * style.opacity, evenOdd };
    }
    let xpsStroke: EntityInk['stroke'] = null;
    if (style.strokeColor !== null) {
      xpsStroke = strokeBase;
    } else if (strokeBrush !== null) {
      const rep = representativeBrushColor(strokeBrush);
      xpsStroke = { ...strokeBase, color: rep.color, alpha: rep.alpha * style.opacity };
    }
    return { stroke: xpsStroke, fill, strokeBrush, fillBrush };
  }
  const geometry = entity.geometry.kind;
  const alwaysFilled = geometry === 'contour_set' || geometry === 'polytriangle' || geometry === 'textured_polytriangle' || geometry === 'gouraud_polytriangle';
  const closedShape = ['polygon', 'circle', 'ellipse'].includes(geometry);
  const filled = alwaysFilled || (style.fill && closedShape);
  if (filled) return { stroke: null, fill: { color: rgbOf(fillSource), alpha: alpha(fillSource), evenOdd: geometry === 'contour_set' }, strokeBrush: null, fillBrush: null };
  return { stroke: strokeBase, fill: null, strokeBrush: null, fillBrush: null };
}

const mapPoint = (point: Point2D, dx: number, dy: number, scale: number): Point2D => ({ x: (point.x + dx) * scale, y: (point.y + dy) * scale });
const mapVector = (vector: Point2D, scale: number): Point2D => ({ x: vector.x * scale, y: vector.y * scale });

function mapGeometry(geometry: NormalizedGeometry, dx: number, dy: number, scale: number): NormalizedGeometry {
  const point = (value: Point2D): Point2D => mapPoint(value, dx, dy, scale);
  switch (geometry.kind) {
    case 'line':
      return { kind: 'line', points: [point(geometry.points[0]), point(geometry.points[1])] };
    case 'polyline':
    case 'polymarker':
    case 'polygon':
    case 'poly_bezier':
    case 'polytriangle':
    case 'textured_polytriangle':
      return { kind: geometry.kind, points: geometry.points.map(point) };
    case 'gouraud_polyline':
    case 'gouraud_polytriangle':
      return { kind: geometry.kind, points: geometry.points.map((entry) => ({ point: point(entry.point), color: entry.color })) };
    case 'contour_set':
      return { kind: 'contour_set', contours: geometry.contours.map((contour) => contour.map(point)) };
    case 'circle':
      return { ...geometry, center: point(geometry.center), xAxis: mapVector(geometry.xAxis, scale), yAxis: mapVector(geometry.yAxis, scale) };
    case 'arc':
    case 'ellipse':
      return { ...geometry, center: point(geometry.center), xAxis: mapVector(geometry.xAxis, scale), yAxis: mapVector(geometry.yAxis, scale) };
    case 'text':
      return {
        kind: 'text',
        position: point(geometry.position),
        text: geometry.text,
        bounds: geometry.bounds === null ? null : [point(geometry.bounds[0]), point(geometry.bounds[1]), point(geometry.bounds[2]), point(geometry.bounds[3])],
      };
    case 'image':
      return { kind: 'image', image: { ...geometry.image, min: point(geometry.image.min), max: point(geometry.image.max) } };
    case 'path':
      return geometry;
  }
}

/**
 * A sheet that has no paper in the file (a DWF stream of release 0.xx, whose coordinates are 32-bit logical units that run into the billions) in the
 * coordinates of its page: the corner of its content at the origin and its long side `UNPAPERED_LONG_SIDE_PT` units, which is what a DXF of the sheet holds.
 * A sheet with paper is returned as it is.
 */
export function onPage(sheet: NormalizedSheet): NormalizedSheet {
  if (sheet.paperBounds !== null) return sheet;
  const page = sheetPage(sheet);
  const dx = -page.minX;
  const dy = -page.minY;
  const scale = page.scale;
  // Entities that share a style (a run of one pen) share its scaled copy.
  const scaled = new WeakMap<NormalizedStyle, NormalizedStyle>();
  const styleOnPage = (style: NormalizedStyle): NormalizedStyle => {
    let copy = scaled.get(style);
    if (copy === undefined) {
      copy = {
        ...style,
        fontHeight: style.fontHeight === null ? null : style.fontHeight * scale,
        nominalStrokeWidth: style.nominalStrokeWidth === null ? null : style.nominalStrokeWidth * scale,
      };
      scaled.set(style, copy);
    }
    return copy;
  };
  return {
    ...sheet,
    units: 'pt',
    paperBounds: [0, 0, page.widthPt, page.heightPt],
    contentBounds: null,
    entities: new MappedEntityList(sheet.entities, (entity) => ({
      ...entity,
      geometry: mapGeometry(entity.geometry, dx, dy, scale),
      style: styleOnPage(entity.style),
    })),
  };
}
