/*
 * Port of crates/ezdwf-core/src/normalized.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * Backend-neutral 2D entities in bottom-left-origin paper coordinates. W2D logical integers remain available through the raw model. This module applies
 * DWF ePlot or XPS transforms and keeps source indexes so callers can move between normalized and raw entities without reparsing or guessing.
 *
 * Differences from the Rust file: the XPS opacity-mask brushes and canvas compositing groups beyond opacity/clip are not normalized, while solid, image,
 * linear/radial gradient, and visual brushes are normalized; `Math.fma` is not available, so `mul_add` is a multiply and an add.
 */
import { dwfErrors, DwfError } from './dwf-error';
import type { DwfPackage, DwfSection } from './dwf-model';
import type { DwfxPackage, XpsBrush, XpsColorInterpolationMode, XpsEntity, XpsMappingMode, XpsMatrix, XpsPage, XpsPathGeometry, XpsPoint, XpsSpreadMethod } from './dwfx-model';
import {
  defaultW2dFont,
  type W2dEntity,
  type W2dFont,
  type W2dGeometry,
  type W2dPoint,
  type W2dRendition,
  type W2dSourceSpan,
  type W2dStream,
} from './w2d-model';
import { normalizeXpsEntity, xpsBoxToPaper } from './normalized-xps';
import { ChainedEntityList, LazyEntityList, type NormalizedEntityList } from './normalized-list';
import type { W2dEntityStore } from './w2d-entity-store';

export type Rgba = [number, number, number, number];

const W2D_FULL_TURN = 65_536;

export interface Point2D {
  x: number;
  y: number;
}

export const pointLength = (point: Point2D): number => Math.hypot(point.x, point.y);

/**
 * A two-dimensional affine matrix using SVG's `(a, b, c, d, e, f)` order. Points are transformed as `x' = a*x + c*y + e` and `y' = b*x + d*y + f`.
 */
export interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export const IDENTITY: Affine2D = Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });

export function affineFromResource(values: readonly number[] | null, section: string, resource: string): Affine2D {
  if (values === null) return IDENTITY;
  if (values.length !== 16) throw dwfErrors.invalidTransform(section, resource, `expected 16 matrix values, got ${values.length}`);
  if (values.some((value) => !Number.isFinite(value))) throw dwfErrors.invalidTransform(section, resource, 'matrix contains a non-finite value');
  // DWF/ePlot serializes its 4x4 transform in column-major order.
  return { a: values[0], b: values[1], c: values[4], d: values[5], e: values[12], f: values[13] };
}

export function transformPoint(transform: Affine2D, point: W2dPoint): Point2D {
  return { x: transform.a * point.x + (transform.c * point.y + transform.e), y: transform.b * point.x + (transform.d * point.y + transform.f) };
}

export function transformXpsPoint(transform: Affine2D, point: XpsPoint): Point2D {
  return transformPoint(transform, point);
}

export function affineFromXps(matrix: XpsMatrix): Affine2D {
  return { a: matrix.m11, b: matrix.m12, c: matrix.m21, d: matrix.m22, e: matrix.offsetX, f: matrix.offsetY };
}

/** Compose transforms so the returned transform applies `local`, then `outer`. */
export function composeAffine(outer: Affine2D, local: Affine2D): Affine2D {
  return {
    a: outer.a * local.a + outer.c * local.b,
    b: outer.b * local.a + outer.d * local.b,
    c: outer.a * local.c + outer.c * local.d,
    d: outer.b * local.c + outer.d * local.d,
    e: outer.a * local.e + (outer.c * local.f + outer.e),
    f: outer.b * local.e + (outer.d * local.f + outer.f),
  };
}

export function transformVector(transform: Affine2D, vector: Point2D): Point2D {
  return { x: transform.a * vector.x + transform.c * vector.y, y: transform.b * vector.x + transform.d * vector.y };
}

export function nominalScale(transform: Affine2D): number {
  const xScale = Math.hypot(transform.a, transform.b);
  const yScale = Math.hypot(transform.c, transform.d);
  return (xScale + yScale) * 0.5;
}

export interface NormalizedImageBrush {
  source: string;
  resourcePart: string;
  contentType: string | null;
  data: Uint8Array;
  pixelWidth: number | null;
  pixelHeight: number | null;
  dpiX: number | null;
  dpiY: number | null;
  /** Intrinsic raster size in XPS device-independent pixels. */
  physicalSizeDip: [number, number] | null;
  viewbox: [number, number, number, number] | null;
  /** Axis-aligned paper-space bounds retained for compatibility. */
  viewport: [number, number, number, number] | null;
  /** Original viewport before applying `transform`. */
  sourceViewport: [number, number, number, number] | null;
  viewboxUnits: string;
  viewportUnits: string;
  tileMode: string | null;
  /** Maps brush-local coordinates to normalized paper coordinates. */
  transform: Affine2D;
  opacity: number;
}

export interface NormalizedGradientStop {
  color: Rgba;
  offset: number;
}

export interface NormalizedLinearGradientBrush {
  startPoint: Point2D;
  endPoint: Point2D;
  stops: NormalizedGradientStop[];
  spreadMethod: XpsSpreadMethod;
  mappingMode: XpsMappingMode;
  colorInterpolationMode: XpsColorInterpolationMode;
  /** Maps brush-local XPS coordinates to normalized paper coordinates (when `mappingMode` is `'absolute'`). */
  transform: Affine2D;
  opacity: number;
}

export interface NormalizedRadialGradientBrush {
  center: Point2D;
  gradientOrigin: Point2D;
  radiusX: number;
  radiusY: number;
  stops: NormalizedGradientStop[];
  spreadMethod: XpsSpreadMethod;
  mappingMode: XpsMappingMode;
  colorInterpolationMode: XpsColorInterpolationMode;
  /** Maps brush-local XPS coordinates to normalized paper coordinates (when `mappingMode` is `'absolute'`). */
  transform: Affine2D;
  opacity: number;
}

export interface NormalizedVisualBrush {
  /** Child entities normalized in the visual's local XPS coordinate space (reflected by `{ a: 1, b: 0, c: 0, d: -1, e: 0, f: 0 }`). */
  entities: NormalizedEntity[];
  viewbox: [number, number, number, number];
  viewport: [number, number, number, number];
  viewboxUnits: string;
  viewportUnits: string;
  tileMode: string | null;
  /** Maps brush-local XPS coordinates to normalized paper coordinates. */
  transform: Affine2D;
  opacity: number;
}

export type NormalizedBrush =
  | { kind: 'solid'; color: Rgba; opacity: number }
  | { kind: 'image'; brush: NormalizedImageBrush }
  | { kind: 'linear_gradient'; brush: NormalizedLinearGradientBrush }
  | { kind: 'radial_gradient'; brush: NormalizedRadialGradientBrush }
  | { kind: 'visual'; brush: NormalizedVisualBrush }
  | { kind: 'unsupported'; brushType: string };

export interface NormalizedStyle {
  layerNumber: number | null;
  layerName: string | null;
  color: Rgba | null;
  colorIndex: number | null;
  linePattern: string | null;
  lineWeightLogical: number | null;
  /** Nominal paper-space width. For anisotropic transforms this uses the mean of the transformed x/y unit-vector lengths. */
  nominalStrokeWidth: number | null;
  fill: boolean;
  fillPattern: string | null;
  font: W2dFont;
  fontHeight: number | null;
  fontRotationDegrees: number | null;
  visible: boolean;
  viewport: string | null;
  /** XPS can use different stroke and fill brushes; `color` remains the backend-neutral primary color. */
  strokeColor: Rgba | null;
  fillColor: Rgba | null;
  opacity: number;
  strokeDashArray: number[];
  strokeDashOffset: number;
  fillBrush: NormalizedBrush | null;
  strokeBrush: NormalizedBrush | null;
  /** XPS stroke thickness in paper units, when the style comes from an XPS path. */
  strokeThickness: number | null;
  strokeLineJoin: string | null;
  strokeStartLineCap: string | null;
  strokeMiterLimit: number | null;
}

export interface NormalizedColoredPoint {
  point: Point2D;
  color: Rgba;
}

export interface NormalizedImage {
  format: string;
  identifier: number;
  columns: number;
  rows: number;
  min: Point2D;
  max: Point2D;
  colorMap: Rgba[];
  data: Uint8Array;
}

export type NormalizedPathSegment =
  | { kind: 'line'; end: Point2D; stroked: boolean; smoothJoin: boolean }
  | { kind: 'cubic_bezier'; control1: Point2D; control2: Point2D; end: Point2D; stroked: boolean; smoothJoin: boolean }
  | { kind: 'quadratic_bezier'; control: Point2D; end: Point2D; stroked: boolean; smoothJoin: boolean }
  | {
      kind: 'elliptical_arc';
      center: Point2D;
      xAxis: Point2D;
      yAxis: Point2D;
      startAngleDegrees: number;
      sweepAngleDegrees: number;
      end: Point2D;
      stroked: boolean;
      smoothJoin: boolean;
    };

export interface NormalizedPathFigure {
  start: Point2D;
  segments: NormalizedPathSegment[];
  closed: boolean;
  filled: boolean;
}

export interface NormalizedClip {
  fillRule: string;
  figures: NormalizedPathFigure[];
}

export type NormalizedGeometry =
  | { kind: 'line'; points: [Point2D, Point2D] }
  | { kind: 'polyline'; points: Point2D[] }
  /** Marker glyphs at each point (draw-polymarker opcodes). */
  | { kind: 'polymarker'; points: Point2D[] }
  | { kind: 'polygon'; points: Point2D[] }
  | { kind: 'circle'; center: Point2D; xAxis: Point2D; yAxis: Point2D }
  | { kind: 'arc'; center: Point2D; xAxis: Point2D; yAxis: Point2D; startAngleDegrees: number; endAngleDegrees: number }
  | { kind: 'ellipse'; center: Point2D; xAxis: Point2D; yAxis: Point2D; startAngleDegrees: number; endAngleDegrees: number; closed: boolean }
  | { kind: 'poly_bezier'; points: Point2D[] }
  | { kind: 'text'; position: Point2D; text: string; bounds: [Point2D, Point2D, Point2D, Point2D] | null }
  | { kind: 'polytriangle'; points: Point2D[] }
  | { kind: 'gouraud_polyline'; points: NormalizedColoredPoint[] }
  | { kind: 'gouraud_polytriangle'; points: NormalizedColoredPoint[] }
  | { kind: 'textured_polytriangle'; points: Point2D[] }
  | { kind: 'contour_set'; contours: Point2D[][] }
  | { kind: 'image'; image: NormalizedImage }
  | { kind: 'path'; fillRule: string; figures: NormalizedPathFigure[] };

/** The entity type name of the `kind()` method of the Rust enum. */
export function geometryTypeName(geometry: NormalizedGeometry): string {
  switch (geometry.kind) {
    case 'gouraud_polyline':
      return 'GOURAUD_POLYLINE';
    case 'gouraud_polytriangle':
      return 'GOURAUD_POLYTRIANGLE';
    case 'textured_polytriangle':
      return 'TEXTURED_POLYTRIANGLE';
    case 'contour_set':
      return 'CONTOUR_SET';
    case 'poly_bezier':
      return 'POLYBEZIER';
    default:
      return geometry.kind.toUpperCase();
  }
}

export interface NormalizedEntity {
  sectionIndex: number;
  streamIndex: number;
  entityIndex: number;
  resourceHref: string;
  resourceRole: string;
  isMarkup: boolean;
  geometry: NormalizedGeometry;
  /** Effective ancestor-to-visual clip chain. Shared with the other entities under the same Canvas clips. */
  clips: NormalizedClip[];
  /** The visual's local clip, rendered inside its Canvas compositing groups. */
  localClips: NormalizedClip[];
  /** Positioned packaged-font outlines for XPS Glyphs, when available. */
  glyphOutline: NormalizedPathFigure[] | null;
  /** Shared between consecutive W2D entities drawn with the same rendition. */
  style: NormalizedStyle;
  source: W2dSourceSpan;
}

export interface NormalizedSheet {
  sectionIndex: number;
  name: string;
  title: string | null;
  plotOrder: number | null;
  units: string | null;
  paperBounds: [number, number, number, number] | null;
  clip: [number, number, number, number] | null;
  backgroundColor: [number, number, number] | null;
  /** Conservative paper-space geometry bounds. Curves use their complete transformed ellipse or control hull rather than a sweep-tight bound. */
  contentBounds: [number, number, number, number] | null;
  /** Translation added on top of the file's transform when the whole sheet would otherwise lie outside its paper or at the end of the int32 range. */
  contentShift: [number, number] | null;
  entities: NormalizedEntityList;
  markupEntities: NormalizedEntityList;
}

export interface NormalizedDrawing {
  sheets: NormalizedSheet[];
}

/** Normalize a single decoded ePlot section into paper coordinates. */
export function normalizePackageSection(section: DwfSection, sectionIndex: number): NormalizedSheet | null {
  const page = section.page;
  if (page === null) return null;
  const entityParts: NormalizedEntityList[] = [];
  const markupParts: NormalizedEntityList[] = [];
  const paper = page.paper;
  const paperBounds: [number, number, number, number] | null =
    paper !== null && paper.width !== null && paper.height !== null ? [0, 0, paper.width, paper.height] : null;
  const contentShift = paperBounds === null ? null : offPaperShift(section, paperBounds);
  const [shiftX, shiftY] = contentShift ?? [0, 0];
  section.w2dStreams.forEach((stream, streamIndex) => {
    const isMarkup = isMarkupRole(stream.role);
    const transform = { ...affineFromResource(stream.transform, section.name, stream.href) };
    transform.e += shiftX;
    transform.f += shiftY;
    const list = new StreamEntityList(stream.entities, { transform, sectionIndex, streamIndex, resourceHref: stream.href, resourceRole: stream.role, isMarkup });
    (isMarkup ? markupParts : entityParts).push(list);
  });
  const entities = new ChainedEntityList(entityParts);
  const markupEntities = new ChainedEntityList(markupParts);
  const clip = paper?.clip ? sliceBox(paper.clip) : null;
  return {
    sectionIndex,
    name: page.name,
    title: section.title,
    plotOrder: page.plotOrder,
    units: paper?.units ?? null,
    paperBounds,
    clip,
    backgroundColor: paper?.color ?? null,
    contentBounds: geometryBounds(entities),
    contentShift,
    entities,
    markupEntities,
  };
}

/** Build a backend-neutral drawing in each ePlot page's paper coordinates. Markup-role streams stay out of the primary drawing view. */
export function normalizePackage(pkg: DwfPackage): NormalizedDrawing {
  const sheets: NormalizedSheet[] = [];
  pkg.manifest.sections.forEach((section, sectionIndex) => {
    const sheet = normalizePackageSection(section, sectionIndex);
    if (sheet !== null) sheets.push(sheet);
  });
  return { sheets };
}

/**
 * Bring a sheet back onto its paper when its transform leaves the whole drawing off the sheet on an axis. A real AutoCAD plot keeps its logical X right
 * below `i32::MAX` while the page transform holds only the paper offset, which puts a sheet that fits its A0 paper 136 km away from it. The shape is
 * intact, so it is centred.
 */
function offPaperShift(section: DwfSection, paper: [number, number, number, number]): [number, number] | null {
  let bounds: [number, number, number, number] | null = null;
  for (const stream of section.w2dStreams) {
    if (stream.logicalBounds === null) continue;
    const [minX, minY, maxX, maxY] = stream.logicalBounds;
    let transform: Affine2D;
    try {
      transform = affineFromResource(stream.transform, section.name, stream.href);
    } catch (error) {
      if (error instanceof DwfError) return null;
      throw error;
    }
    for (const [x, y] of [
      [minX, minY],
      [minX, maxY],
      [maxX, minY],
      [maxX, maxY],
    ]) {
      const point = transformPoint(transform, { x, y });
      const current: [number, number, number, number] = (bounds ??= [point.x, point.y, point.x, point.y]);
      current[0] = Math.min(current[0], point.x);
      current[1] = Math.min(current[1], point.y);
      current[2] = Math.max(current[2], point.x);
      current[3] = Math.max(current[3], point.y);
    }
  }
  if (bounds === null) return null;
  const [minX, minY, maxX, maxY] = bounds;
  const centre = (low: number, high: number, paperLow: number, paperHigh: number): number =>
    high < paperLow || low > paperHigh ? (paperLow + paperHigh - low - high) / 2 : 0;
  const shift: [number, number] = [centre(minX, maxX, paper[0], paper[2]), centre(minY, maxY, paper[1], paper[3])];
  return shift[0] !== 0 || shift[1] !== 0 ? shift : null;
}

/** A stream without paper has no position of its own, so a drawing that sits entirely in the far half of the int32 range starts at zero on that axis. */
function farRangeShift(stream: W2dStream): [number, number] | null {
  const FAR = 2 ** 30;
  if (stream.logicalBounds === null) return null;
  const [minX, minY, maxX, maxY] = stream.logicalBounds;
  const shift = (low: number, high: number): number => (low >= FAR || high <= -FAR ? -low : 0);
  const result: [number, number] = [shift(minX, maxX), shift(minY, maxY)];
  return result[0] !== 0 || result[1] !== 0 ? result : null;
}

/** Normalize a single XPS FixedPage into bottom-left, positive-Y-up paper coordinates. */
export function normalizeDwfxPage(page: XpsPage, pageIndex: number, documentIndex: number): NormalizedSheet {
  const pageTransform: Affine2D = { a: 1, b: 0, c: 0, d: -1, e: 0, f: page.height };
  const entities = page.entities.map((entity: XpsEntity, entityIndex: number) =>
    normalizeXpsEntity(entity, pageTransform, pageIndex, documentIndex, entityIndex, page.partName)
  );
  return {
    sectionIndex: pageIndex,
    name: page.name,
    title: null,
    plotOrder: pageIndex,
    units: 'dip',
    paperBounds: [0, 0, page.width, page.height],
    clip: page.contentBox === null ? null : xpsBoxToPaper(page.contentBox, page.height),
    backgroundColor: [255, 255, 255],
    contentBounds: geometryBounds(entities),
    contentShift: null,
    entities,
    markupEntities: [],
  };
}

/**
 * Build the backend-neutral paper-space view for a DWFx OPC/XPS package. XPS coordinates use a top-left origin with positive Y downward. The normalized
 * API uses the same bottom-left, positive-Y-up paper convention as DWF ePlot, so the page-height reflection is applied after every XPS visual transform.
 */
export function normalizeDwfx(pkg: DwfxPackage): NormalizedDrawing {
  const sheets: NormalizedSheet[] = [];
  let pageIndex = 0;
  pkg.documents.forEach((document, documentIndex) => {
    for (const page of document.pages) {
      sheets.push(normalizeDwfxPage(page, pageIndex, documentIndex));
      pageIndex += 1;
    }
  });
  return { sheets };
}

/** Build the same high-level view for a standalone legacy WHIP/DWF stream. */
export function normalizeStream(stream: W2dStream): NormalizedDrawing {
  const contentShift = farRangeShift(stream);
  const [shiftX, shiftY] = contentShift ?? [0, 0];
  const transform: Affine2D = { ...IDENTITY, e: shiftX, f: shiftY };
  const entities = new StreamEntityList(stream.entities, {
    transform,
    sectionIndex: 0,
    streamIndex: 0,
    resourceHref: stream.href,
    resourceRole: stream.role,
    isMarkup: false,
  });
  return {
    sheets: [
      {
        sectionIndex: 0,
        name: 'Model',
        title: null,
        plotOrder: 0,
        units: stream.units !== null && stream.units.name !== '' ? stream.units.name : null,
        paperBounds: null,
        clip: null,
        backgroundColor: null,
        contentBounds: geometryBounds(entities),
        contentShift,
        entities,
        markupEntities: new ChainedEntityList([]),
      },
    ],
  };
}

function isMarkupRole(role: string): boolean {
  return role.toLowerCase().includes('markup');
}

interface NormalizeStreamContext {
  transform: Affine2D;
  sectionIndex: number;
  streamIndex: number;
  resourceHref: string;
  resourceRole: string;
  isMarkup: boolean;
}

/**
 * The normalized entities of one W2D stream, built from its typed arrays when they are read. Consecutive W2D entities share their rendition snapshot, so the
 * normalized style is computed once for each rendition of the stream and not once for each entity.
 */
class StreamEntityList extends LazyEntityList {
  readonly length: number;

  private readonly styles: Array<NormalizedStyle | undefined> = [];

  constructor(
    private readonly store: W2dEntityStore,
    private readonly context: NormalizeStreamContext
  ) {
    super();
    this.length = store.length;
  }

  /** The geometry of an entity: the points of the common kinds go from the typed arrays through the transform without the objects of the raw model. */
  private geometryAt(index: number, transform: Affine2D): NormalizedGeometry {
    const direct = this.store.transformedPointsAt(index, transform);
    if (direct === null) return normalizeW2dGeometry(this.store.geometryAt(index), transform);
    return direct.kind === 'line' ? { kind: 'line', points: [direct.points[0], direct.points[1]] } : { kind: direct.kind, points: direct.points };
  }

  at(index: number): NormalizedEntity | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return undefined;
    const { transform, sectionIndex, streamIndex, resourceHref, resourceRole, isMarkup } = this.context;
    const renditionId = this.store.renditionIdAt(index);
    const style = (this.styles[renditionId] ??= normalizeStyle(this.store.renditionAt(index), transform));
    return {
      sectionIndex,
      streamIndex,
      entityIndex: index,
      resourceHref,
      resourceRole,
      isMarkup,
      geometry: this.geometryAt(index, transform),
      clips: NO_CLIPS,
      localClips: NO_CLIPS,
      glyphOutline: null,
      style,
      source: this.store.sourceAt(index),
    };
  }
}

/** The clips of an entity that has none: one array for all of them (no writer changes it). */
const NO_CLIPS: NormalizedClip[] = Object.freeze([] as NormalizedClip[]) as NormalizedClip[];

function transformPoints(points: readonly W2dPoint[], transform: Affine2D): Point2D[] {
  return points.map((point) => transformPoint(transform, point));
}

function normalizeW2dGeometry(geometry: W2dGeometry, transform: Affine2D): NormalizedGeometry {
  switch (geometry.kind) {
    case 'line':
      return { kind: 'line', points: [transformPoint(transform, geometry.start), transformPoint(transform, geometry.end)] };
    case 'polyline':
    case 'polymarker':
    case 'polygon':
    case 'poly_bezier':
    case 'polytriangle':
    case 'textured_polytriangle':
      return { kind: geometry.kind, points: transformPoints(geometry.points, transform) };
    case 'circle': {
      const center = transformPoint(transform, geometry.center);
      const xAxis = transformVector(transform, { x: geometry.radius, y: 0 });
      const yAxis = transformVector(transform, { x: 0, y: geometry.radius });
      if (isFullTurn(geometry.startAngle, geometry.endAngle)) return { kind: 'circle', center, xAxis, yAxis };
      return {
        kind: 'arc',
        center,
        xAxis,
        yAxis,
        startAngleDegrees: angleDegrees(geometry.startAngle),
        endAngleDegrees: angleDegrees(geometry.endAngle),
      };
    }
    case 'ellipse': {
      const tiltRadians = (angleDegrees(geometry.tilt) * Math.PI) / 180;
      const sinTilt = Math.sin(tiltRadians);
      const cosTilt = Math.cos(tiltRadians);
      const xAxis = transformVector(transform, { x: geometry.major * cosTilt, y: geometry.major * sinTilt });
      const yAxis = transformVector(transform, { x: -geometry.minor * sinTilt, y: geometry.minor * cosTilt });
      return {
        kind: 'ellipse',
        center: transformPoint(transform, geometry.center),
        xAxis,
        yAxis,
        startAngleDegrees: angleDegrees(geometry.startAngle),
        endAngleDegrees: angleDegrees(geometry.endAngle),
        closed: isFullTurn(geometry.startAngle, geometry.endAngle),
      };
    }
    case 'text':
      return {
        kind: 'text',
        position: transformPoint(transform, geometry.position),
        text: geometry.text,
        bounds:
          geometry.bounds === null
            ? null
            : [
                transformPoint(transform, geometry.bounds[0]),
                transformPoint(transform, geometry.bounds[1]),
                transformPoint(transform, geometry.bounds[2]),
                transformPoint(transform, geometry.bounds[3]),
              ],
      };
    case 'gouraud_polyline':
    case 'gouraud_polytriangle':
      return {
        kind: geometry.kind,
        points: geometry.points.map((value) => ({ point: transformPoint(transform, value.point), color: [...value.color] as Rgba })),
      };
    case 'contour_set':
      return { kind: 'contour_set', contours: geometry.contours.map((points) => transformPoints(points, transform)) };
    case 'image':
      return {
        kind: 'image',
        image: {
          format: geometry.image.format,
          identifier: geometry.image.identifier,
          columns: geometry.image.columns,
          rows: geometry.image.rows,
          min: transformPoint(transform, geometry.image.min),
          max: transformPoint(transform, geometry.image.max),
          colorMap: geometry.image.colorMap.map((color) => [...color] as Rgba),
          data: geometry.image.data,
        },
      };
  }
}

function normalizeStyle(rendition: W2dRendition, transform: Affine2D): NormalizedStyle {
  const font = rendition.font;
  const fontRotationDegrees =
    font.rotation === null
      ? null
      : (() => {
          const rawAngle = (angleDegrees(font.rotation) * Math.PI) / 180;
          const direction = transformVector(transform, { x: Math.cos(rawAngle), y: Math.sin(rawAngle) });
          return (Math.atan2(direction.y, direction.x) * 180) / Math.PI;
        })();
  const fontHeight =
    font.height === null
      ? null
      : (() => {
          const angle = font.rotation === null ? 0 : (angleDegrees(font.rotation) * Math.PI) / 180;
          return pointLength(transformVector(transform, { x: -font.height * Math.sin(angle), y: font.height * Math.cos(angle) }));
        })();
  return {
    layerNumber: rendition.layer === null ? null : rendition.layer.number,
    layerName: rendition.layer?.name ?? null,
    color: rendition.color,
    colorIndex: rendition.colorIndex,
    linePattern: rendition.line.pattern,
    lineWeightLogical: rendition.line.weight,
    nominalStrokeWidth: rendition.line.weight === null ? null : Math.abs(rendition.line.weight) * nominalScale(transform),
    fill: rendition.fill,
    fillPattern: rendition.fillPattern,
    font: { ...defaultW2dFont(), ...font },
    fontHeight,
    fontRotationDegrees,
    visible: rendition.visibility,
    viewport: rendition.viewport,
    strokeColor: rendition.color,
    fillColor: rendition.fill ? rendition.color : null,
    opacity: 1,
    strokeDashArray: [],
    strokeDashOffset: 0,
    fillBrush: null,
    strokeBrush: null,
    strokeThickness: null,
    strokeLineJoin: rendition.line.lineJoin,
    strokeStartLineCap: rendition.line.lineStartCap,
    strokeMiterLimit: null,
  };
}

export function transformBox(value: [number, number, number, number], transform: Affine2D): [number, number, number, number] {
  const [x, y, width, height] = value;
  const corners = [
    transformXpsPoint(transform, { x, y }),
    transformXpsPoint(transform, { x: x + width, y }),
    transformXpsPoint(transform, { x, y: y + height }),
    transformXpsPoint(transform, { x: x + width, y: y + height }),
  ];
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function angleDegrees(angle: number): number {
  return (angle * 360) / W2D_FULL_TURN;
}

function isFullTurn(start: number, end: number): boolean {
  return start === end || Math.max(0, end - start) >= 65_536;
}

function sliceBox(values: readonly number[]): [number, number, number, number] | null {
  return values.length === 4 ? [values[0], values[1], values[2], values[3]] : null;
}

type Bounds = [number, number, number, number] | null;

function includePoint(bounds: { value: Bounds }, point: Point2D): void {
  const current = bounds.value;
  if (current === null) {
    bounds.value = [point.x, point.y, point.x, point.y];
  } else {
    current[0] = Math.min(current[0], point.x);
    current[1] = Math.min(current[1], point.y);
    current[2] = Math.max(current[2], point.x);
    current[3] = Math.max(current[3], point.y);
  }
}

function includePoints(bounds: { value: Bounds }, points: readonly Point2D[]): void {
  for (const point of points) includePoint(bounds, point);
}

function includeEllipse(bounds: { value: Bounds }, center: Point2D, xAxis: Point2D, yAxis: Point2D): void {
  const xRadius = Math.hypot(xAxis.x, yAxis.x);
  const yRadius = Math.hypot(xAxis.y, yAxis.y);
  includePoint(bounds, { x: center.x - xRadius, y: center.y - yRadius });
  includePoint(bounds, { x: center.x + xRadius, y: center.y + yRadius });
}

export function geometryBounds(entities: Iterable<NormalizedEntity>): [number, number, number, number] | null {
  const bounds: { value: Bounds } = { value: null };
  for (const entity of entities) {
    const geometry = entity.geometry;
    switch (geometry.kind) {
      case 'line':
      case 'polyline':
      case 'polymarker':
      case 'polygon':
      case 'poly_bezier':
      case 'polytriangle':
      case 'textured_polytriangle':
        includePoints(bounds, geometry.points);
        break;
      case 'gouraud_polyline':
      case 'gouraud_polytriangle':
        for (const point of geometry.points) includePoint(bounds, point.point);
        break;
      case 'contour_set':
        for (const contour of geometry.contours) includePoints(bounds, contour);
        break;
      case 'image':
        includePoint(bounds, geometry.image.min);
        includePoint(bounds, geometry.image.max);
        break;
      case 'path':
        for (const figure of geometry.figures) {
          includePoint(bounds, figure.start);
          for (const segment of figure.segments) {
            switch (segment.kind) {
              case 'line':
                includePoint(bounds, segment.end);
                break;
              case 'cubic_bezier':
                includePoints(bounds, [segment.control1, segment.control2, segment.end]);
                break;
              case 'quadratic_bezier':
                includePoints(bounds, [segment.control, segment.end]);
                break;
              case 'elliptical_arc':
                includeEllipse(bounds, segment.center, segment.xAxis, segment.yAxis);
                includePoint(bounds, segment.end);
                break;
            }
          }
        }
        break;
      case 'circle':
      case 'arc':
      case 'ellipse':
        includeEllipse(bounds, geometry.center, geometry.xAxis, geometry.yAxis);
        break;
      case 'text':
        includePoint(bounds, geometry.position);
        if (geometry.bounds !== null) includePoints(bounds, geometry.bounds);
        break;
    }
  }
  return bounds.value;
}

export type { XpsBrush, XpsPathGeometry };
