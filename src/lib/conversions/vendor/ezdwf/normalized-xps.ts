/*
 * Port of the XPS half of crates/ezdwf-core/src/normalized.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * Canvas groups that are not the identity keep only their opacity and clip: the opacity multiplies the style opacity and the clip joins the clip chain, so
 * a sheet draws the way a compositing group would for the solid brushes this port reads. Opacity masks are not read.
 */
import { dwfErrors } from './dwf-error';
import type { XpsBrush, XpsEntity, XpsGeometry, XpsPathGeometry, XpsPoint, XpsStyle } from './dwfx-model';
import type { W2dFont } from './w2d-model';
import { defaultW2dFont } from './w2d-model';
import {
  affineFromXps,
  composeAffine,
  nominalScale,
  pointLength,
  transformVector,
  transformXpsPoint,
  type Affine2D,
  type NormalizedBrush,
  type NormalizedClip,
  type NormalizedEntity,
  type NormalizedGeometry,
  type NormalizedPathFigure,
  type NormalizedPathSegment,
  type NormalizedStyle,
  type Point2D,
  type Rgba,
} from './normalized';

void dwfErrors;

export function xpsBoxToPaper(value: [number, number, number, number], pageHeight: number): [number, number, number, number] {
  const [x, y, width, height] = value;
  return [x, pageHeight - y - height, x + width, pageHeight - y];
}

export function normalizeXpsEntity(
  entity: XpsEntity,
  pageTransform: Affine2D,
  pageIndex: number,
  documentIndex: number,
  entityIndex: number,
  resourceHref: string
): NormalizedEntity {
  const transform = composeAffine(pageTransform, affineFromXps(entity.transform));
  let geometry: NormalizedGeometry;
  let font: W2dFont = defaultW2dFont();
  let glyphOutline: NormalizedPathFigure[] | null = null;
  if (entity.geometry.kind === 'path') {
    const pathGeometry = entity.geometry.geometry;
    geometry = { kind: 'path', fillRule: pathGeometry.fillRule, figures: normalizeXpsPath(pathGeometry, composeAffine(transform, affineFromXps(pathGeometry.transform))) };
  } else {
    const glyphs = entity.geometry.glyphs;
    const position = transformXpsPoint(transform, glyphs.origin);
    if (glyphs.outline !== null) {
      glyphOutline = normalizeXpsPath(glyphs.outline, composeAffine(transform, affineFromXps(glyphs.outline.transform)));
    }
    geometry = { kind: 'text', position, text: glyphs.unicodeString, bounds: null };
    const simulations = glyphs.styleSimulations?.toLowerCase();
    font = {
      ...defaultW2dFont(),
      name: glyphs.fontUri,
      canonicalName: glyphs.normalizedFontUri,
      bold: simulations === undefined ? null : simulations.includes('bold'),
      italic: simulations === undefined ? null : simulations.includes('italic'),
    };
  }
  const clips: NormalizedClip[] = entity.clipChain.map((clip) => ({
    fillRule: clip.geometry.fillRule,
    figures: normalizeXpsPath(clip.geometry, composeAffine(composeAffine(pageTransform, affineFromXps(clip.transform)), affineFromXps(clip.geometry.transform))),
  }));
  const localClips: NormalizedClip[] =
    entity.clip === null
      ? []
      : [{ fillRule: entity.clip.fillRule, figures: normalizeXpsPath(entity.clip, composeAffine(transform, affineFromXps(entity.clip.transform))) }];
  const style = normalizeXpsStyle(entity.style, entity.geometry, transform, font, pageIndex, documentIndex, resourceHref);
  for (const group of entity.canvasGroups) style.opacity *= group.opacity;
  style.visible &&= style.opacity > 0;
  style.layerName = entity.canvasName;
  return {
    sectionIndex: pageIndex,
    streamIndex: documentIndex,
    entityIndex,
    resourceHref,
    resourceRole: 'xps fixed page',
    isMarkup: false,
    geometry,
    clips,
    localClips,
    glyphOutline,
    style,
    source: { offset: entity.source.offset, length: entity.source.length, opcode: entity.source.element, decodedOffset: null, decodedLength: null, compressionDepth: 0 },
  };
}

export function normalizeXpsPath(geometry: XpsPathGeometry, transform: Affine2D): NormalizedPathFigure[] {
  return geometry.figures.map((figure) => {
    let current = figure.start;
    const segments: NormalizedPathSegment[] = [];
    for (const segment of figure.segments) {
      let normalized: NormalizedPathSegment;
      switch (segment.kind) {
        case 'line':
          normalized = { kind: 'line', end: transformXpsPoint(transform, segment.end), stroked: segment.stroked, smoothJoin: segment.smoothJoin };
          break;
        case 'cubic_bezier':
          normalized = {
            kind: 'cubic_bezier',
            control1: transformXpsPoint(transform, segment.control1),
            control2: transformXpsPoint(transform, segment.control2),
            end: transformXpsPoint(transform, segment.end),
            stroked: segment.stroked,
            smoothJoin: segment.smoothJoin,
          };
          break;
        case 'quadratic_bezier':
          normalized = {
            kind: 'quadratic_bezier',
            control: transformXpsPoint(transform, segment.control),
            end: transformXpsPoint(transform, segment.end),
            stroked: segment.stroked,
            smoothJoin: segment.smoothJoin,
          };
          break;
        case 'arc': {
          const arc = arcParameters(current, segment.end, segment.radius, segment.rotationDegrees, segment.largeArc, segment.sweepClockwise);
          normalized =
            arc === null
              ? { kind: 'line', end: transformXpsPoint(transform, segment.end), stroked: segment.stroked, smoothJoin: segment.smoothJoin }
              : {
                  kind: 'elliptical_arc',
                  center: transformXpsPoint(transform, arc.center),
                  xAxis: transformVector(transform, arc.xAxis),
                  yAxis: transformVector(transform, arc.yAxis),
                  startAngleDegrees: arc.startAngleDegrees,
                  sweepAngleDegrees: arc.sweepAngleDegrees,
                  end: transformXpsPoint(transform, segment.end),
                  stroked: segment.stroked,
                  smoothJoin: segment.smoothJoin,
                };
          break;
        }
      }
      current = segment.end;
      segments.push(normalized);
    }
    return { start: transformXpsPoint(transform, figure.start), segments, closed: figure.closed, filled: figure.filled };
  });
}

interface ArcParameters {
  center: XpsPoint;
  xAxis: Point2D;
  yAxis: Point2D;
  startAngleDegrees: number;
  sweepAngleDegrees: number;
}

function arcParameters(start: XpsPoint, end: XpsPoint, radius: XpsPoint, rotationDegrees: number, largeArc: boolean, sweepClockwise: boolean): ArcParameters | null {
  let rx = Math.abs(radius.x);
  let ry = Math.abs(radius.y);
  if (rx === 0 || ry === 0 || (start.x === end.x && start.y === end.y)) return null;
  const phi = (rotationDegrees * Math.PI) / 180;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const halfDx = (start.x - end.x) * 0.5;
  const halfDy = (start.y - end.y) * 0.5;
  const xPrime = cosPhi * halfDx + sinPhi * halfDy;
  const yPrime = -sinPhi * halfDx + cosPhi * halfDy;
  const radiiScale = xPrime ** 2 / rx ** 2 + yPrime ** 2 / ry ** 2;
  if (!Number.isFinite(radiiScale)) return null;
  if (radiiScale > 1) {
    const scale = Math.sqrt(radiiScale);
    rx *= scale;
    ry *= scale;
  }
  const numerator = (rx * ry) ** 2 - (rx * yPrime) ** 2 - (ry * xPrime) ** 2;
  const denominator = (rx * yPrime) ** 2 + (ry * xPrime) ** 2;
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const sign = largeArc === sweepClockwise ? -1 : 1;
  const coefficient = sign * Math.sqrt(Math.max(numerator, 0) / denominator);
  if (!Number.isFinite(coefficient)) return null;
  const centerPrimeX = (coefficient * rx * yPrime) / ry;
  const centerPrimeY = (coefficient * -ry * xPrime) / rx;
  const center = {
    x: cosPhi * centerPrimeX + (-sinPhi * centerPrimeY + (start.x + end.x) * 0.5),
    y: sinPhi * centerPrimeX + (cosPhi * centerPrimeY + (start.y + end.y) * 0.5),
  };
  const startVector: [number, number] = [(xPrime - centerPrimeX) / rx, (yPrime - centerPrimeY) / ry];
  const endVector: [number, number] = [(-xPrime - centerPrimeX) / rx, (-yPrime - centerPrimeY) / ry];
  const startAngle = Math.atan2(startVector[1], startVector[0]);
  let sweepAngle = vectorAngle(startVector, endVector);
  if (sweepClockwise && sweepAngle < 0) sweepAngle += 2 * Math.PI;
  else if (!sweepClockwise && sweepAngle > 0) sweepAngle -= 2 * Math.PI;
  return {
    center,
    xAxis: { x: rx * cosPhi, y: rx * sinPhi },
    yAxis: { x: -ry * sinPhi, y: ry * cosPhi },
    startAngleDegrees: (startAngle * 180) / Math.PI,
    sweepAngleDegrees: (sweepAngle * 180) / Math.PI,
  };
}

function vectorAngle(left: [number, number], right: [number, number]): number {
  const cross = left[0] * right[1] - left[1] * right[0];
  const dot = left[0] * right[0] + left[1] * right[1];
  return Math.atan2(cross, dot);
}

function normalizeXpsStyle(
  style: XpsStyle,
  geometry: XpsGeometry,
  transform: Affine2D,
  font: W2dFont,
  pageIndex: number,
  documentIndex: number,
  resourceHref: string
): NormalizedStyle {
  const strokeColor = solidColor(style.stroke);
  const fillColor = solidColor(style.fill);
  let fontHeight: number | null = null;
  let fontRotationDegrees: number | null = null;
  if (geometry.kind === 'glyphs') {
    fontHeight = pointLength(transformVector(transform, { x: 0, y: geometry.glyphs.fontRenderingEmSize }));
    const direction = transformVector(transform, { x: 1, y: 0 });
    fontRotationDegrees = (Math.atan2(direction.y, direction.x) * 180) / Math.PI;
  }
  const scale = nominalScale(transform);
  return {
    layerNumber: null,
    layerName: null,
    color: strokeColor ?? fillColor,
    colorIndex: null,
    linePattern: null,
    lineWeightLogical: null,
    nominalStrokeWidth: style.stroke === null ? null : style.strokeThickness * scale,
    fill: style.fill !== null,
    fillPattern: style.fill !== null && style.fill.kind === 'unsupported' ? style.fill.brushType : null,
    font,
    fontHeight,
    fontRotationDegrees,
    visible: style.opacity > 0,
    viewport: null,
    strokeColor,
    fillColor,
    opacity: style.opacity,
    strokeDashArray: style.strokeDashArray.map((value) => value * style.strokeThickness * scale),
    strokeDashOffset: style.strokeDashOffset * style.strokeThickness * scale,
    fillBrush: style.fill === null ? null : normalizeXpsBrush(style.fill, transform, pageIndex, documentIndex, resourceHref),
    strokeBrush: style.stroke === null ? null : normalizeXpsBrush(style.stroke, transform, pageIndex, documentIndex, resourceHref),
    strokeThickness: style.strokeThickness * scale,
    strokeLineJoin: style.strokeLineJoin,
    strokeStartLineCap: style.strokeStartLineCap,
    strokeMiterLimit: style.strokeMiterLimit,
  };
}

const VISUAL_LOCAL_TRANSFORM: Affine2D = { a: 1, b: 0, c: 0, d: -1, e: 0, f: 0 };

function normalizeXpsBrush(brush: XpsBrush, transform: Affine2D, pageIndex: number, documentIndex: number, resourceHref: string): NormalizedBrush {
  switch (brush.kind) {
    case 'solid':
      return { kind: 'solid', color: [...brush.color] as Rgba, opacity: brush.opacity };
    case 'image': {
      const brushTransform = composeAffine(transform, affineFromXps(brush.transform));
      return {
        kind: 'image',
        brush: {
          source: brush.source,
          resourcePart: brush.resourcePart,
          contentType: brush.contentType,
          data: brush.data,
          pixelWidth: brush.imageMetadata?.pixelWidth ?? null,
          pixelHeight: brush.imageMetadata?.pixelHeight ?? null,
          dpiX: brush.imageMetadata?.dpiX ?? null,
          dpiY: brush.imageMetadata?.dpiY ?? null,
          physicalSizeDip:
            brush.imageMetadata === null
              ? null
              : [(brush.imageMetadata.pixelWidth * 96) / brush.imageMetadata.dpiX, (brush.imageMetadata.pixelHeight * 96) / brush.imageMetadata.dpiY],
          viewbox: brush.viewbox,
          viewport: brush.viewport === null ? null : boxBounds(brush.viewport, brushTransform),
          sourceViewport: brush.viewport,
          viewboxUnits: brush.viewboxUnits,
          viewportUnits: brush.viewportUnits,
          tileMode: brush.tileMode,
          transform: brushTransform,
          opacity: brush.opacity,
        },
      };
    }
    case 'linear_gradient':
      return {
        kind: 'linear_gradient',
        brush: {
          startPoint: { x: brush.startPoint.x, y: brush.startPoint.y },
          endPoint: { x: brush.endPoint.x, y: brush.endPoint.y },
          stops: brush.stops.map((stop) => ({ color: [...stop.color] as Rgba, offset: stop.offset })),
          spreadMethod: brush.spreadMethod,
          mappingMode: brush.mappingMode,
          colorInterpolationMode: brush.colorInterpolationMode,
          transform: composeAffine(transform, affineFromXps(brush.transform)),
          opacity: brush.opacity,
        },
      };
    case 'radial_gradient':
      return {
        kind: 'radial_gradient',
        brush: {
          center: { x: brush.center.x, y: brush.center.y },
          gradientOrigin: { x: brush.gradientOrigin.x, y: brush.gradientOrigin.y },
          radiusX: brush.radiusX,
          radiusY: brush.radiusY,
          stops: brush.stops.map((stop) => ({ color: [...stop.color] as Rgba, offset: stop.offset })),
          spreadMethod: brush.spreadMethod,
          mappingMode: brush.mappingMode,
          colorInterpolationMode: brush.colorInterpolationMode,
          transform: composeAffine(transform, affineFromXps(brush.transform)),
          opacity: brush.opacity,
        },
      };
    case 'visual': {
      const brushTransform = composeAffine(transform, affineFromXps(brush.transform));
      const entities = brush.visuals.map((child, childIndex) =>
        normalizeXpsEntity(child, VISUAL_LOCAL_TRANSFORM, pageIndex, documentIndex, childIndex, resourceHref)
      );
      return {
        kind: 'visual',
        brush: {
          entities,
          viewbox: [...brush.viewbox] as [number, number, number, number],
          viewport: [...brush.viewport] as [number, number, number, number],
          viewboxUnits: brush.viewboxUnits,
          viewportUnits: brush.viewportUnits,
          tileMode: brush.tileMode,
          transform: brushTransform,
          opacity: brush.opacity,
        },
      };
    }
    case 'unsupported':
      return { kind: 'unsupported', brushType: brush.brushType };
  }
}

function boxBounds(value: [number, number, number, number], transform: Affine2D): [number, number, number, number] {
  const [x, y, width, height] = value;
  const points = [
    transformXpsPoint(transform, { x, y }),
    transformXpsPoint(transform, { x: x + width, y }),
    transformXpsPoint(transform, { x, y: y + height }),
    transformXpsPoint(transform, { x: x + width, y: y + height }),
  ];
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function solidColor(brush: XpsBrush | null): Rgba | null {
  if (brush === null || brush.kind !== 'solid') return null;
  const color: Rgba = [...brush.color] as Rgba;
  color[3] = Math.min(255, Math.max(0, Math.round(color[3] * brush.opacity)));
  return color;
}
