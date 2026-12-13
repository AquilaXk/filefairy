/*
 * Port of crates/ezdwf-core/src/w2d/model.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * Rust i64 and u32 fields are JavaScript numbers (W2D coordinates are 32-bit values and sums of them stay below 2^53).
 */
import type { Diagnostic } from './dwf-model';
import type { W2dEntityStore } from './w2d-entity-store';

/** A raw logical-coordinate point from a W2D display list. */
export interface W2dPoint {
  x: number;
  y: number;
}

export interface W2dColoredPoint {
  point: W2dPoint;
  color: [number, number, number, number];
}

export interface W2dImage {
  format: string;
  identifier: number;
  columns: number;
  rows: number;
  min: W2dPoint;
  max: W2dPoint;
  colorMap: Array<[number, number, number, number]>;
  data: Uint8Array;
}

export interface W2dEmbeddedFont {
  request: number;
  privilege: number;
  charset: number;
  typefaceName: string;
  logfontName: string;
  data: Uint8Array;
  source: W2dSourceSpan;
}

export interface W2dBlockRef {
  format: string;
  /** The complete operand bytes are retained because BlockRef was a short-lived 0.55 metadata envelope with many revisioned fields. */
  payload: Uint8Array;
  source: W2dSourceSpan;
}

/** The source record responsible for one decoded entity. */
export interface W2dSourceSpan {
  /** Physical byte offset in the original resource. For an entity decoded from compressed data this points at the containing wrapper. */
  offset: number;
  /** Physical source length, or the record length for uncompressed data. */
  length: number;
  /** Opcode label, shared by every span of the same opcode in a stream. */
  opcode: string;
  /** Offset within the expanded wrapper, when compression was involved. */
  decodedOffset: number | null;
  /** Record length in expanded bytes, when compression was involved. */
  decodedLength: number | null;
  compressionDepth: number;
}

export interface W2dLayer {
  number: number;
  name: string | null;
}

/** Font rendition values. Numeric angles remain in native W2D units (65,536 units per full turn), and scale values remain unnormalized. */
export interface W2dFont {
  name: string | null;
  canonicalName: string | null;
  charset: number | null;
  pitch: number | null;
  family: number | null;
  bold: boolean | null;
  italic: boolean | null;
  underlined: boolean | null;
  height: number | null;
  rotation: number | null;
  widthScale: number | null;
  spacing: number | null;
  oblique: number | null;
  flags: number | null;
}

export function defaultW2dFont(): W2dFont {
  return {
    name: null,
    canonicalName: null,
    charset: null,
    pitch: null,
    family: null,
    bold: null,
    italic: null,
    underlined: null,
    height: null,
    rotation: null,
    widthScale: null,
    spacing: null,
    oblique: null,
    flags: null,
  };
}

export interface W2dLineStyle {
  pattern: string | null;
  weight: number | null;
  adaptPatterns: boolean | null;
  patternScale: number | null;
  lineStartCap: string | null;
  lineEndCap: string | null;
  dashStartCap: string | null;
  dashEndCap: string | null;
  lineJoin: string | null;
  miterAngle: number | null;
  miterLength: number | null;
}

export function defaultW2dLineStyle(): W2dLineStyle {
  return {
    pattern: null,
    weight: null,
    adaptPatterns: null,
    patternScale: null,
    lineStartCap: null,
    lineEndCap: null,
    dashStartCap: null,
    dashEndCap: null,
    lineJoin: null,
    miterAngle: null,
    miterLength: null,
  };
}

/** Resolved rendition state captured when an entity is emitted. */
export interface W2dRendition {
  color: [number, number, number, number] | null;
  colorIndex: number | null;
  layer: W2dLayer | null;
  line: W2dLineStyle;
  fill: boolean;
  fillPattern: string | null;
  font: W2dFont;
  visibility: boolean;
  viewport: string | null;
}

export function defaultW2dRendition(): W2dRendition {
  return {
    color: null,
    colorIndex: null,
    layer: null,
    line: defaultW2dLineStyle(),
    fill: false,
    fillPattern: null,
    font: defaultW2dFont(),
    visibility: true,
    viewport: null,
  };
}

export type W2dGeometry =
  | { kind: 'line'; start: W2dPoint; end: W2dPoint }
  | { kind: 'polyline'; points: W2dPoint[] }
  /** Marker glyphs at each point (`M` / `m` / `0x8D` draw-polymarker opcodes). */
  | { kind: 'polymarker'; points: W2dPoint[] }
  | { kind: 'polygon'; points: W2dPoint[] }
  | { kind: 'circle'; center: W2dPoint; radius: number; startAngle: number; endAngle: number }
  | { kind: 'ellipse'; center: W2dPoint; major: number; minor: number; startAngle: number; endAngle: number; tilt: number }
  | { kind: 'poly_bezier'; points: W2dPoint[] }
  | { kind: 'text'; position: W2dPoint; text: string; bounds: [W2dPoint, W2dPoint, W2dPoint, W2dPoint] | null }
  | { kind: 'polytriangle'; points: W2dPoint[] }
  | { kind: 'gouraud_polyline'; points: W2dColoredPoint[] }
  | { kind: 'gouraud_polytriangle'; points: W2dColoredPoint[] }
  | { kind: 'textured_polytriangle'; points: W2dPoint[] }
  | { kind: 'contour_set'; contours: W2dPoint[][] }
  | { kind: 'image'; image: W2dImage };

export interface W2dEntity {
  geometry: W2dGeometry;
  /** Rendition snapshot. Consecutive entities drawn with the same state share one object, so a stream of millions of entities stays compact. */
  rendition: W2dRendition;
  source: W2dSourceSpan;
}

export interface W2dUnits {
  name: string;
  transform: number[];
}

export interface W2dViewport {
  name: string;
  contours: W2dPoint[][];
  units: W2dUnits | null;
}

/** One decoded `application/x-w2d` package resource. */
export interface W2dStream {
  href: string;
  role: string;
  mime: string;
  /** `w2d` for package streams or `legacy_dwf` for WHIP 00.xx files. */
  sourceFormat: string;
  version: string;
  sourceSize: number;
  decompressedSize: number;
  compressedBlocks: number;
  complete: boolean;
  endOfDwfSeen: boolean;
  /** Conservative bounds in raw W2D logical coordinates: min-x, min-y, max-x, max-y. */
  logicalBounds: [number, number, number, number] | null;
  transform: number[] | null;
  clip: number[] | null;
  units: W2dUnits | null;
  layers: W2dLayer[];
  viewports: W2dViewport[];
  colorMaps: Array<Array<[number, number, number, number]>>;
  embeddedFonts: W2dEmbeddedFont[];
  blockRefs: W2dBlockRef[];
  /** The entities in typed arrays (`w2d-entity-store.ts`): `at(index)` is the `W2dEntity` the Rust decoder keeps. */
  entities: W2dEntityStore;
  diagnostics: Diagnostic[];
}
