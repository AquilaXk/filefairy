import { blackColour, colourHex, mixColour } from './sketch-colour';
import { emptyExtent, extentIsEmpty, includeSubpath, type Extent } from './sketch-geometry';
import type { SketchPicture } from './sketch-image';
import { MAX_SKETCH_HATCH_LINES } from './sketch-limits';
import type { SkColour, SkGradientStop, SkPattern, SkShapeNode, SkStyle } from './sketch-model';
import { num, type SvgSheet } from './sketch-sheet';
import { reportConversionWarning } from '../conversion-warnings';

/** The width of a line the file gives no width (0, a hairline): the thinnest line that stays visible when the page is drawn. */
export const HAIRLINE_WIDTH = 0.25;
/** The miter limit of the original editors (the X11 rule, joins are cut at about 11 degrees). */
const MITER_LIMIT = 10;
const CONICAL_WEDGES = 180;
const WEDGE_OVERLAP = 0.35;
const FULL_TURN = Math.PI * 2;
const CAP_NAMES = ['butt', 'butt', 'round', 'square'];
const JOIN_NAMES = ['miter', 'round', 'bevel'];
const MIN_DASH_SCALE = 1;
const FAR_REACH = 1.5;

export interface Paint {
  /** Attribute text for the element: ` fill="..."` and the opacity. */
  attributes: string;
  /** Elements drawn under the shape, for the fills that SVG has no paint server for (a cone, hatching). */
  under: string[];
}

function opacityAttribute(name: string, alpha: number): string {
  return alpha < 1 ? ` ${name}-opacity="${num(alpha)}"` : '';
}

/** The colour at `t` of a gradient: linear in RGB between the stops, the end stops held outside. */
export function colourAt(stops: readonly SkGradientStop[], t: number): SkColour {
  if (t <= stops[0].pos) return stops[0].colour;
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i].pos) {
      const span = stops[i].pos - stops[i - 1].pos;
      return span <= 0 ? stops[i].colour : mixColour(stops[i - 1].colour, stops[i].colour, (t - stops[i - 1].pos) / span);
    }
  }
  return stops[stops.length - 1].colour;
}

/** The colour a pattern is reduced to where it cannot be drawn as itself (a line, a text): the first colour of it. */
export function firstColour(pattern: SkPattern): SkColour {
  switch (pattern.kind) {
    case 'solid':
      return pattern.colour;
    case 'hatch':
      return pattern.foreground;
    case 'tile':
      return blackColour();
    default:
      return pattern.stops[0].colour;
  }
}

export function shapeExtent(node: SkShapeNode): Extent {
  const extent = emptyExtent();
  for (const path of node.subpaths) includeSubpath(extent, path);
  return extent;
}

function stopElements(sheet: SvgSheet, stops: readonly SkGradientStop[], reversed: boolean): string {
  const ordered = reversed ? [...stops].reverse() : stops;
  return ordered
    .map((stop) => {
      const offset = reversed ? 1 - stop.pos : stop.pos;
      return `<stop offset="${num(offset)}" stop-color="${colourHex(stop.colour)}"${opacityAttribute('stop', sheet.alphaOf(stop.colour))}/>`;
    })
    .join('');
}

function linearGradient(sheet: SvgSheet, pattern: Extract<SkPattern, { kind: 'linear' }>, extent: Extent): string | null {
  const w = extent.maxX - extent.minX;
  const h = extent.maxY - extent.minY;
  const length = (w * Math.abs(pattern.dx) + h * Math.abs(pattern.dy)) * (1 - pattern.border);
  if (!(length > 0)) return null;
  const cx = (extent.minX + extent.maxX) / 2;
  const cy = (extent.minY + extent.maxY) / 2;
  const half = length / 2;
  const id = sheet.nextId('g');
  sheet.defs.push(
    `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(sheet.px(cx + pattern.dx * half))}" y1="${num(sheet.py(cy + pattern.dy * half))}" x2="${num(sheet.px(cx - pattern.dx * half))}" y2="${num(sheet.py(cy - pattern.dy * half))}">${stopElements(sheet, pattern.stops, false)}</linearGradient>`
  );
  return id;
}

function farthestCorner(extent: Extent, x: number, y: number): number {
  return Math.max(
    Math.hypot(extent.minX - x, extent.minY - y),
    Math.hypot(extent.maxX - x, extent.minY - y),
    Math.hypot(extent.minX - x, extent.maxY - y),
    Math.hypot(extent.maxX - x, extent.maxY - y)
  );
}

function radialGradient(sheet: SvgSheet, pattern: Extract<SkPattern, { kind: 'radial' }>, extent: Extent): string | null {
  const x = extent.minX + pattern.cx * (extent.maxX - extent.minX);
  const y = extent.minY + pattern.cy * (extent.maxY - extent.minY);
  const radius = farthestCorner(extent, x, y) * (1 - pattern.border);
  if (!(radius > 0)) return null;
  const id = sheet.nextId('g');
  // The first stop of the file is the rim and the last the centre: an SVG radial gradient starts at the centre.
  sheet.defs.push(
    `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${num(sheet.px(x))}" cy="${num(sheet.py(y))}" r="${num(radius)}">${stopElements(sheet, pattern.stops, true)}</radialGradient>`
  );
  return id;
}

function clipFor(sheet: SvgSheet, node: SkShapeNode): string {
  const id = sheet.nextId('c');
  sheet.defs.push(`<clipPath id="${id}"><path d="${sheet.pathData(node.subpaths)}" clip-rule="evenodd"/></clipPath>`);
  return id;
}

/** A cone gradient as a pre-rendered smooth picture cut to the shape, avoiding polygon-wedge moire in EMF and WMF viewers. */
function conicalPictureFill(sheet: SvgSheet, node: SkShapeNode, extent: Extent, picture: SketchPicture): string[] {
  const x = sheet.px(extent.minX);
  const y = sheet.py(extent.maxY);
  const w = extent.maxX - extent.minX;
  const h = extent.maxY - extent.minY;
  return [
    `<g clip-path="url(#${clipFor(sheet, node)})"><image x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" preserveAspectRatio="none" xlink:href="${picture.href}"/></g>`,
  ];
}

/** A cone gradient as thin wedges around the centre, cut to the shape: SVG has no angular paint. */
function conicalFill(sheet: SvgSheet, node: SkShapeNode, pattern: Extract<SkPattern, { kind: 'conical' }>, extent: Extent): string[] {
  const x = extent.minX + pattern.cx * (extent.maxX - extent.minX);
  const y = extent.minY + pattern.cy * (extent.maxY - extent.minY);
  const reach = farthestCorner(extent, x, y) * FAR_REACH;
  const reference = Math.atan2(pattern.dy, pattern.dx);
  const step = FULL_TURN / CONICAL_WEDGES;
  const wedges: string[] = [];
  for (let i = 0; i < CONICAL_WEDGES; i++) {
    const from = i * step;
    const to = from + step * (1 + WEDGE_OVERLAP);
    const middle = from + step / 2;
    let distance = Math.abs(((middle - reference + Math.PI) % FULL_TURN + FULL_TURN) % FULL_TURN - Math.PI);
    distance = Math.min(Math.PI, distance);
    const colour = colourAt(pattern.stops, distance / Math.PI);
    wedges.push(
      `<path d="M${sheet.point(x, y)}L${sheet.point(x + reach * Math.cos(from), y + reach * Math.sin(from))}L${sheet.point(x + reach * Math.cos(to), y + reach * Math.sin(to))}Z" fill="${colourHex(colour)}"${opacityAttribute('fill', sheet.alphaOf(colour))}/>`
    );
  }
  return [`<g clip-path="url(#${clipFor(sheet, node)})">${wedges.join('')}</g>`];
}

/** Hatching: the background, then lines of the foreground along the direction at the spacing, cut to the shape. */
function hatchFill(sheet: SvgSheet, node: SkShapeNode, pattern: Extract<SkPattern, { kind: 'hatch' }>, extent: Extent): string[] {
  const half = Math.hypot(extent.maxX - extent.minX, extent.maxY - extent.minY) / 2;
  const count = pattern.spacing > 0 ? Math.ceil(half / pattern.spacing) * 2 + 1 : 0;
  if (count === 0 || count > MAX_SKETCH_HATCH_LINES || !sheet.chargePieces(count)) {
    reportConversionWarning('A hatch fill with no usable spacing is drawn as its foreground colour.');
    return [];
  }
  const cx = (extent.minX + extent.maxX) / 2;
  const cy = (extent.minY + extent.maxY) / 2;
  const lines: string[] = [];
  for (let k = -(count - 1) / 2; k <= (count - 1) / 2; k++) {
    const ox = cx - pattern.dy * k * pattern.spacing;
    const oy = cy + pattern.dx * k * pattern.spacing;
    lines.push(`M${sheet.point(ox - pattern.dx * half, oy - pattern.dy * half)}L${sheet.point(ox + pattern.dx * half, oy + pattern.dy * half)}`);
  }
  const backdrop = `<path d="M${sheet.point(extent.minX, extent.minY)}L${sheet.point(extent.maxX, extent.minY)}L${sheet.point(extent.maxX, extent.maxY)}L${sheet.point(extent.minX, extent.maxY)}Z" fill="${colourHex(pattern.background)}"/>`;
  const strokes = `<path d="${lines.join('')}" fill="none" stroke="${colourHex(pattern.foreground)}" stroke-width="${num(Math.max(pattern.width, HAIRLINE_WIDTH))}"/>`;
  return [`<g clip-path="url(#${clipFor(sheet, node)})">${backdrop}${strokes}</g>`];
}

function solidAttributes(sheet: SvgSheet, colour: SkColour): string {
  return ` fill="${colourHex(colour)}"${opacityAttribute('fill', sheet.alphaOf(colour))}`;
}

const NO_FILL: Paint = { attributes: ' fill="none"', under: [] };

/** How a shape is filled: the attribute text and the elements that go under it. */
export function fillPaint(sheet: SvgSheet, node: SkShapeNode, conicalPictures?: ReadonlyMap<SkShapeNode, SketchPicture>): Paint {
  const pattern = node.style.fill;
  if (!pattern || pattern.kind === 'tile') return NO_FILL;
  if (pattern.kind === 'solid') return { attributes: solidAttributes(sheet, pattern.colour), under: [] };
  if (sheet.geometryOnly) return { attributes: solidAttributes(sheet, firstColour(pattern)), under: [] };
  const extent = shapeExtent(node);
  if (extentIsEmpty(extent)) return NO_FILL;
  if (pattern.kind === 'conical') {
    if (conicalPictures !== undefined) {
      const picture = conicalPictures.get(node);
      return picture
        ? { attributes: ' fill="none"', under: conicalPictureFill(sheet, node, extent, picture) }
        : { attributes: solidAttributes(sheet, firstColour(pattern)), under: [] };
    }
    return sheet.chargePieces(CONICAL_WEDGES)
      ? { attributes: ' fill="none"', under: conicalFill(sheet, node, pattern, extent) }
      : { attributes: solidAttributes(sheet, firstColour(pattern)), under: [] };
  }
  if (pattern.kind === 'hatch') {
    const under = hatchFill(sheet, node, pattern, extent);
    return under.length > 0 ? { attributes: ' fill="none"', under } : { attributes: solidAttributes(sheet, pattern.foreground), under: [] };
  }
  const id = pattern.kind === 'linear' ? linearGradient(sheet, pattern, extent) : radialGradient(sheet, pattern, extent);
  return id ? { attributes: ` fill="url(#${id})"`, under: [] } : { attributes: solidAttributes(sheet, pattern.stops[0].colour), under: [] };
}

/** The line colour of a style: black when the file says nothing, none for `le()`. */
export function lineColour(style: SkStyle): SkColour | null {
  if (style.line === null) return null;
  return style.line === undefined ? blackColour() : firstColour(style.line);
}

export function lineWidthOf(style: SkStyle): number {
  const width = style.lineWidth ?? 0;
  return width > 0 ? width : HAIRLINE_WIDTH;
}

/** The stroke attributes of a style; dashes are multiples of the width, and of 1 point for a line thinner than that. */
export function strokeAttributes(sheet: SvgSheet, style: SkStyle): string {
  const colour = lineColour(style);
  if (!colour) return ' stroke="none"';
  const width = lineWidthOf(style);
  let text = ` stroke="${colourHex(colour)}"${opacityAttribute('stroke', sheet.alphaOf(colour))} stroke-width="${num(width)}"`;
  const cap = CAP_NAMES[style.cap ?? 1] ?? 'butt';
  const join = JOIN_NAMES[style.join ?? 0] ?? 'miter';
  if (cap !== 'butt') text += ` stroke-linecap="${cap}"`;
  if (join === 'miter') text += ` stroke-miterlimit="${MITER_LIMIT}"`;
  else text += ` stroke-linejoin="${join}"`;
  if (style.dashes && style.dashes.length > 0) {
    const scale = Math.max(style.lineWidth ?? 0, MIN_DASH_SCALE);
    text += ` stroke-dasharray="${style.dashes.map((length) => num(length * scale)).join(' ')}"`;
  }
  return text;
}
