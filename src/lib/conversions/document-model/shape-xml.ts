import { hexOf } from '../pdf-content-colours';
import { CLOSE, COORDINATES_OF, CURVE_TO, extentOf, LINE_TO, MOVE_TO, QUADRATIC_TO } from '../pdf-content-shapes';
import { isValidDropShadow, MAX_SHADOW_BLUR_PT, MAX_SHADOW_DIST_PT, VALID_PATTERN_PRESETS } from '../pdf-text-pattern';
import type { PdfContentShape, PdfDropShadow, PdfGradient, PdfPatternFill } from '../pdf-text-types';
import type { PageShape } from './model';

const ANGLE_UNITS_PER_DEGREE = 60_000;
const FULL_CIRCLE_DEGREES = 360;
const MAX_EFFECT_EXTENT_EMU = 1_000_000;

/**
 * DrawingML for the painted shapes of a PDF page: a rectangle is a `rect` preset, any other outline a custom geometry of the same
 * segments (ECMA-376 20.1.9.8, `a:custGeom`), each with its solid fill, its outline and its opacity. The geometry has no `a:rect`
 * (its text rectangle, optional): with it the office suite's export to PowerPoint 97 drops the shape.
 */

const HEX_RADIX = 16;
/** DrawingML opacity is in thousandths of a percent. */
const ALPHA_UNITS = 100_000;


/** Page points to the slide's EMU: the position of a point and the length of an extent. */
export interface SlideScale {
  x(points: number): number;
  y(points: number): number;
  length(points: number): number;
}

function solidFill(color: number, alpha?: number): string {
  const colour = alpha === undefined ? `<a:srgbClr val="${hexOf(color)}"/>` : `<a:srgbClr val="${hexOf(color)}"><a:alpha val="${Math.round(alpha * ALPHA_UNITS)}"/></a:srgbClr>`;
  return `<a:solidFill>${colour}</a:solidFill>`;
}

function gradFill(gradient: PdfGradient): string {
  const stops = gradient.stops
    .map((stop) => {
      const pos = Math.min(ALPHA_UNITS, Math.max(0, Math.round(stop.pos * ALPHA_UNITS)));
      const alpha = stop.alpha === undefined || stop.alpha >= 1 ? '' : `<a:alpha val="${Math.round(stop.alpha * ALPHA_UNITS)}"/>`;
      const colour = alpha ? `<a:srgbClr val="${hexOf(stop.color)}">${alpha}</a:srgbClr>` : `<a:srgbClr val="${hexOf(stop.color)}"/>`;
      return `<a:gs pos="${pos}">${colour}</a:gs>`;
    })
    .join('');
  if (gradient.kind === 'radial') {
    const fx = Math.min(1, Math.max(0, Number.isFinite(gradient.fx) ? gradient.fx : 0.5));
    const fy = Math.min(1, Math.max(0, Number.isFinite(gradient.fy) ? gradient.fy : 0.5));
    const l = Math.round(fx * ALPHA_UNITS);
    const t = Math.round(fy * ALPHA_UNITS);
    const r = ALPHA_UNITS - l;
    const b = ALPHA_UNITS - t;
    return `<a:gradFill flip="none" rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:path path="circle"><a:fillToRect l="${l}" t="${t}" r="${r}" b="${b}"/></a:path></a:gradFill>`;
  }
  const normDeg = ((gradient.angleDeg % FULL_CIRCLE_DEGREES) + FULL_CIRCLE_DEGREES) % FULL_CIRCLE_DEGREES;
  const ang = Math.round(normDeg * ANGLE_UNITS_PER_DEGREE) % (FULL_CIRCLE_DEGREES * ANGLE_UNITS_PER_DEGREE);
  return `<a:gradFill flip="none" rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:lin ang="${ang}" scaled="0"/></a:gradFill>`;
}

function pattFill(pattern: PdfPatternFill): string {
  const preset = VALID_PATTERN_PRESETS.has(pattern.preset) ? pattern.preset : 'pct25';
  const fgAlpha = pattern.fgAlpha === undefined || pattern.fgAlpha >= 1 ? '' : `<a:alpha val="${Math.round(Math.max(0, pattern.fgAlpha) * ALPHA_UNITS)}"/>`;
  const fgClr = fgAlpha ? `<a:srgbClr val="${hexOf(pattern.fgColor)}">${fgAlpha}</a:srgbClr>` : `<a:srgbClr val="${hexOf(pattern.fgColor)}"/>`;
  const bgClr =
    pattern.bgColor === undefined
      ? '<a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr>'
      : `<a:srgbClr val="${hexOf(pattern.bgColor)}"/>`;
  return `<a:pattFill prst="${preset}"><a:fgClr>${fgClr}</a:fgClr><a:bgClr>${bgClr}</a:bgClr></a:pattFill>`;
}

/** DrawingML `<a:effectLst>` carrying an outer drop shadow (ECMA-376 §20.1.8.45), or empty string when absent/invalid. */
export function shadowEffectXml(shadow: PdfDropShadow | undefined, scaleLength: (points: number) => number): string {
  if (!shadow || !Number.isInteger(shadow.color) || shadow.color < 0 || shadow.color > 0xffffff) return '';
  if (!Number.isFinite(shadow.distPt) || shadow.distPt < 0 || shadow.distPt > MAX_SHADOW_DIST_PT) return '';
  if (!Number.isFinite(shadow.blurPt) || shadow.blurPt < 0 || shadow.blurPt > MAX_SHADOW_BLUR_PT) return '';
  if (!Number.isFinite(shadow.dirDeg) || !Number.isFinite(shadow.alpha) || shadow.alpha <= 0 || shadow.alpha > 1) return '';
  const blurRad = Math.max(0, scaleLength(shadow.blurPt));
  const dist = Math.max(0, scaleLength(shadow.distPt));
  const normDeg = ((shadow.dirDeg % FULL_CIRCLE_DEGREES) + FULL_CIRCLE_DEGREES) % FULL_CIRCLE_DEGREES;
  const dir = Math.round(normDeg * ANGLE_UNITS_PER_DEGREE) % (FULL_CIRCLE_DEGREES * ANGLE_UNITS_PER_DEGREE);
  const alphaVal = Math.round(shadow.alpha * ALPHA_UNITS);
  const clr = alphaVal >= ALPHA_UNITS ? `<a:srgbClr val="${hexOf(shadow.color)}"/>` : `<a:srgbClr val="${hexOf(shadow.color)}"><a:alpha val="${alphaVal}"/></a:srgbClr>`;
  return `<a:effectLst><a:outerShdw blurRad="${blurRad}" dist="${dist}" dir="${dir}" algn="tl" rotWithShape="0">${clr}</a:outerShdw></a:effectLst>`;
}

/** The segments of a path as DrawingML path commands, in EMU relative to the shape's corner. */
function pathCommands(path: readonly number[], to: (x: number, y: number) => string): string {
  const point = (at: number): string => to(path[at], path[at + 1]);
  let out = '';
  let at = 0;
  while (at < path.length) {
    const code = path[at++];
    if (code === MOVE_TO) {
      out += `<a:moveTo>${point(at)}</a:moveTo>`;
      at += 2;
    } else if (code === LINE_TO) {
      out += `<a:lnTo>${point(at)}</a:lnTo>`;
      at += 2;
    } else if (code === CURVE_TO) {
      out += `<a:cubicBezTo>${point(at)}${point(at + 2)}${point(at + 4)}</a:cubicBezTo>`;
      at += 6;
    } else if (code === QUADRATIC_TO) {
      out += `<a:quadBezTo>${point(at)}${point(at + 2)}</a:quadBezTo>`;
      at += 4;
    } else if (code === CLOSE) {
      out += '<a:close/>';
    } else {
      break;
    }
  }
  return out;
}

/** The rectangle of all the coordinates of a path, control points included. */
export { extentOf };

function shapeFillXml(shape: PdfContentShape): string {
  if (shape.gradient) return gradFill(shape.gradient);
  if (shape.pattern) return pattFill(shape.pattern);
  return shape.fill === undefined ? '<a:noFill/>' : solidFill(shape.fill, shape.alpha);
}

/** The children of a shape's `spPr`: its place, geometry, fill, outline and optional outer shadow. */
export function shapeProperties(shape: PdfContentShape, scale: SlideScale, tag = 'p:spPr'): string {
  const dash = shape.dashed ? '<a:prstDash val="dash"/>' : '';
  const line =
    shape.stroke === undefined
      ? '<a:ln><a:noFill/></a:ln>'
      : `<a:ln w="${Math.max(scale.length(shape.strokeWidth ?? 0), 1)}">${solidFill(shape.stroke, shape.strokeAlpha)}${dash}</a:ln>`;
  const fill = shapeFillXml(shape);
  const effect = shadowEffectXml(shape.shadow, (pts) => scale.length(pts));
  if (shape.kind === 'rect' || !shape.path) {
    const width = Math.max(scale.length(Math.max(0, shape.x1 - shape.x0)), 1);
    const height = Math.max(scale.length(Math.max(0, shape.y1 - shape.y0)), 1);
    return (
      `<${tag}><a:xfrm><a:off x="${scale.x(shape.x0)}" y="${scale.y(shape.y0)}"/><a:ext cx="${width}" cy="${height}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}${line}${effect}</${tag}>`
    );
  }
  const box = extentOf(shape.path);
  const width = Math.max(scale.length(box.x1 - box.x0), 1);
  const height = Math.max(scale.length(box.y1 - box.y0), 1);
  const to = (x: number, y: number): string => `<a:pt x="${scale.length(x - box.x0)}" y="${scale.length(y - box.y0)}"/>`;
  const unfilled = shape.fill === undefined && shape.gradient === undefined && shape.pattern === undefined ? ' fill="none"' : '';
  return (
    `<${tag}><a:xfrm><a:off x="${scale.x(box.x0)}" y="${scale.y(box.y0)}"/><a:ext cx="${width}" cy="${height}"/></a:xfrm>` +
    `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:pathLst><a:path w="${width}" h="${height}"${unfilled}>${pathCommands(shape.path, to)}</a:path></a:pathLst></a:custGeom>` +
    `${fill}${line}${effect}</${tag}>`
  );
}

/** The namespace of Word's drawing shapes (`wps:wsp`), which Word 2010 and later and the office suite read. */
export const NS_WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
/** The namespace of Word's grouped drawing shapes (`wpg:wgp`, [MS-ODRAWXML] §2.6.2.1). */
export const NS_WPG = 'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup';
const EMU_PER_POINT = 12_700;

export const pointsToEmu = (points: number): number => Math.round(points * EMU_PER_POINT);
/** A shape's own coordinates are relative to its corner, so the place in its `xfrm` is the origin. */
const OWN_FRAME: SlideScale = { x: () => 0, y: () => 0, length: pointsToEmu };

function gradientContent(gradient: NonNullable<PageShape['gradient']>): PdfGradient {
  const stops = gradient.stops.map((stop) => ({
    pos: stop.pos,
    color: Number.parseInt(stop.color, HEX_RADIX),
    ...(stop.alpha === undefined ? {} : { alpha: stop.alpha }),
  }));
  if (gradient.kind === 'radial') return { kind: 'radial', fx: gradient.fx, fy: gradient.fy, stops };
  return { kind: 'linear', angleDeg: gradient.angleDeg, stops };
}

/** Converts a `PageShape` into the `PdfContentShape` structure `shapeProperties` expects. */
export function pageShapeContent(shape: PageShape, z: number): PdfContentShape {
  return {
    kind: shape.kind,
    x0: 0,
    y0: 0,
    x1: shape.width,
    y1: shape.height,
    ...(shape.fill === undefined ? {} : { fill: Number.parseInt(shape.fill, HEX_RADIX) }),
    ...(shape.gradient === undefined ? {} : { gradient: gradientContent(shape.gradient) }),
    ...(shape.pattern === undefined
      ? {}
      : {
          pattern: {
            preset: shape.pattern.preset,
            fgColor: Number.parseInt(shape.pattern.fgColor, HEX_RADIX),
            ...(shape.pattern.bgColor === undefined ? {} : { bgColor: Number.parseInt(shape.pattern.bgColor, HEX_RADIX) }),
            ...(shape.pattern.fgAlpha === undefined ? {} : { fgAlpha: shape.pattern.fgAlpha }),
          },
        }),
    ...(shape.shadow !== undefined && isValidDropShadow(shape.shadow)
      ? {
          shadow: {
            color: Number.parseInt(shape.shadow.color, HEX_RADIX),
            alpha: shape.shadow.alpha,
            distPt: shape.shadow.distPt,
            dirDeg: shape.shadow.dirDeg,
            blurPt: shape.shadow.blurPt,
          },
        }
      : {}),
    ...(shape.stroke === undefined ? {} : { stroke: Number.parseInt(shape.stroke, HEX_RADIX), strokeWidth: shape.strokeWidthPt ?? 0 }),
    ...(shape.alpha === undefined ? {} : { alpha: shape.alpha }),
    ...(shape.strokeAlpha === undefined ? {} : { strokeAlpha: shape.strokeAlpha }),
    ...(shape.dashed ? { dashed: true } : {}),
    ...(shape.path === undefined ? {} : { path: shape.path }),
    z,
  };
}

export function effectExtentPadEmu(shadow: PageShape['shadow'] | undefined): number {
  if (!shadow || !isValidDropShadow(shadow)) return 0;
  return Math.min(MAX_EFFECT_EXTENT_EMU, Math.max(0, pointsToEmu(shadow.distPt + shadow.blurPt)));
}

/**
 * A shape of a page as a floating drawing that Word lays behind the text (`wp:anchor` with `wrapNone`): its left edge is the page's
 * and its top is the paragraph's it hangs on (or the page's, for a shape that keeps its page position), so it stays against that text. `z` orders the shapes of a document.
 */
export function wordShapeAnchor(shape: PageShape, drawingId: number): string {
  const content = pageShapeContent(shape, drawingId);
  const cx = Math.max(pointsToEmu(shape.width), 1);
  const cy = Math.max(pointsToEmu(shape.height), 1);
  const pad = effectExtentPadEmu(shape.shadow);
  return (
    `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${drawingId}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">` +
    '<wp:simplePos x="0" y="0"/>' +
    `<wp:positionH relativeFrom="page"><wp:posOffset>${pointsToEmu(shape.x)}</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="${shape.pageRelative ? 'page' : 'paragraph'}"><wp:posOffset>${pointsToEmu(shape.y)}</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="${pad}" t="${pad}" r="${pad}" b="${pad}"/><wp:wrapNone/>` +
    `<wp:docPr id="${drawingId}" name="Shape ${drawingId}"/><wp:cNvGraphicFramePr/>` +
    `<a:graphic><a:graphicData uri="${NS_WPS}"><wps:wsp><wps:cNvSpPr/>${shapeProperties(content, OWN_FRAME, 'wps:spPr')}<wps:bodyPr/></wps:wsp></a:graphicData></a:graphic>` +
    '</wp:anchor></w:drawing></w:r>'
  );
}
