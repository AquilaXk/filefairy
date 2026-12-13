/*
 * Port of crates/ezdwf-core/src/dwfx/model.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * Extended beyond the Rust crate to support LinearGradientBrush, RadialGradientBrush, and VisualBrush in XPS FixedPages and ResourceDictionaries.
 */
import type { ArchiveEntry, Diagnostic, DwfFormat } from './dwf-model';

export interface OpcContentType {
  extension: string | null;
  partName: string | null;
  contentType: string;
}

export interface OpcRelationship {
  source: string | null;
  id: string;
  relationshipType: string;
  target: string;
  targetMode: string;
  normalizedTarget: string | null;
}

export interface XpsPoint {
  x: number;
  y: number;
}

export interface XpsMatrix {
  m11: number;
  m12: number;
  m21: number;
  m22: number;
  offsetX: number;
  offsetY: number;
}

export const XPS_IDENTITY: XpsMatrix = Object.freeze({ m11: 1, m12: 0, m21: 0, m22: 1, offsetX: 0, offsetY: 0 });

export function composeXpsMatrix(outer: XpsMatrix, local: XpsMatrix): XpsMatrix {
  return {
    m11: outer.m11 * local.m11 + outer.m21 * local.m12,
    m12: outer.m12 * local.m11 + outer.m22 * local.m12,
    m21: outer.m11 * local.m21 + outer.m21 * local.m22,
    m22: outer.m12 * local.m21 + outer.m22 * local.m22,
    offsetX: outer.m11 * local.offsetX + (outer.m21 * local.offsetY + outer.offsetX),
    offsetY: outer.m12 * local.offsetX + (outer.m22 * local.offsetY + outer.offsetY),
  };
}

export interface XpsSourceSpan {
  offset: number;
  length: number;
  element: string;
}

export type XpsPathSegment =
  | { kind: 'line'; end: XpsPoint; stroked: boolean; smoothJoin: boolean }
  | { kind: 'cubic_bezier'; control1: XpsPoint; control2: XpsPoint; end: XpsPoint; stroked: boolean; smoothJoin: boolean }
  | { kind: 'quadratic_bezier'; control: XpsPoint; end: XpsPoint; stroked: boolean; smoothJoin: boolean }
  | {
      kind: 'arc';
      radius: XpsPoint;
      rotationDegrees: number;
      largeArc: boolean;
      sweepClockwise: boolean;
      end: XpsPoint;
      stroked: boolean;
      smoothJoin: boolean;
    };

export interface XpsPathFigure {
  start: XpsPoint;
  segments: XpsPathSegment[];
  closed: boolean;
  filled: boolean;
}

export interface XpsPathGeometry {
  fillRule: string;
  figures: XpsPathFigure[];
  data: string | null;
  transform: XpsMatrix;
}

export function pathGeometrySegmentCount(geometry: XpsPathGeometry): number {
  return geometry.figures.reduce((sum, figure) => sum + figure.segments.length, 0);
}

export interface XpsImageMetadata {
  pixelWidth: number;
  pixelHeight: number;
  dpiX: number;
  dpiY: number;
}

export function physicalSizeDip(metadata: XpsImageMetadata): [number, number] {
  return [(metadata.pixelWidth * 96) / metadata.dpiX, (metadata.pixelHeight * 96) / metadata.dpiY];
}

export interface XpsGradientStop {
  color: [number, number, number, number];
  offset: number;
}

export type XpsSpreadMethod = 'pad' | 'reflect' | 'repeat';
export type XpsMappingMode = 'absolute' | 'relative';
export type XpsColorInterpolationMode = 'srgb' | 'scrgb';

export type XpsBrush =
  | { kind: 'solid'; color: [number, number, number, number]; opacity: number }
  | {
      kind: 'image';
      source: string;
      resourcePart: string;
      normalizedSource: string | null;
      contentType: string | null;
      data: Uint8Array;
      imageMetadata: XpsImageMetadata | null;
      viewbox: [number, number, number, number] | null;
      viewport: [number, number, number, number] | null;
      viewboxUnits: string;
      viewportUnits: string;
      tileMode: string | null;
      transform: XpsMatrix;
      opacity: number;
    }
  | {
      kind: 'linear_gradient';
      startPoint: XpsPoint;
      endPoint: XpsPoint;
      stops: XpsGradientStop[];
      spreadMethod: XpsSpreadMethod;
      mappingMode: XpsMappingMode;
      colorInterpolationMode: XpsColorInterpolationMode;
      transform: XpsMatrix;
      opacity: number;
    }
  | {
      kind: 'radial_gradient';
      center: XpsPoint;
      gradientOrigin: XpsPoint;
      radiusX: number;
      radiusY: number;
      stops: XpsGradientStop[];
      spreadMethod: XpsSpreadMethod;
      mappingMode: XpsMappingMode;
      colorInterpolationMode: XpsColorInterpolationMode;
      transform: XpsMatrix;
      opacity: number;
    }
  | {
      kind: 'visual';
      visuals: XpsEntity[];
      viewbox: [number, number, number, number];
      viewport: [number, number, number, number];
      viewboxUnits: string;
      viewportUnits: string;
      tileMode: string | null;
      transform: XpsMatrix;
      opacity: number;
    }
  | { kind: 'unsupported'; brushType: string };

export interface XpsStyle {
  fill: XpsBrush | null;
  stroke: XpsBrush | null;
  strokeThickness: number;
  strokeDashArray: number[];
  strokeDashOffset: number;
  strokeStartLineCap: string | null;
  strokeEndLineCap: string | null;
  strokeDashCap: string | null;
  strokeLineJoin: string | null;
  strokeMiterLimit: number | null;
  opacity: number;
}

export function defaultXpsStyle(): XpsStyle {
  return {
    fill: null,
    stroke: null,
    strokeThickness: 1,
    strokeDashArray: [],
    strokeDashOffset: 0,
    strokeStartLineCap: null,
    strokeEndLineCap: null,
    strokeDashCap: null,
    strokeLineJoin: null,
    strokeMiterLimit: null,
    opacity: 1,
  };
}

export interface XpsGlyphs {
  unicodeString: string;
  origin: XpsPoint;
  fontUri: string;
  fontResourcePart: string;
  normalizedFontUri: string | null;
  fontRenderingEmSize: number;
  indices: string | null;
  styleSimulations: string | null;
  bidiLevel: number | null;
  sideways: boolean;
  fontPart: string | null;
  fontContentType: string | null;
  fontObfuscated: boolean;
  outline: XpsPathGeometry | null;
}

export interface XpsCanvasGroup {
  id: number;
  name: string | null;
  opacity: number;
  transform: XpsMatrix;
  clip: XpsPathGeometry | null;
}

export type XpsGeometry = { kind: 'path'; geometry: XpsPathGeometry } | { kind: 'glyphs'; glyphs: XpsGlyphs };

export interface XpsClip {
  geometry: XpsPathGeometry;
  transform: XpsMatrix;
}

export interface XpsEntity {
  name: string | null;
  canvasName: string | null;
  navigateUri: string | null;
  transform: XpsMatrix;
  clip: XpsPathGeometry | null;
  clipChain: XpsClip[];
  canvasGroups: XpsCanvasGroup[];
  style: XpsStyle;
  geometry: XpsGeometry;
  source: XpsSourceSpan;
  attributes: Map<string, string>;
}

export interface XpsPage {
  partName: string;
  name: string;
  language: string | null;
  width: number;
  height: number;
  contentBox: [number, number, number, number] | null;
  bleedBox: [number, number, number, number] | null;
  resourceDictionaries: string[];
  relationships: OpcRelationship[];
  entities: XpsEntity[];
  diagnostics: Diagnostic[];
}

export interface XpsDocument {
  partName: string;
  relationships: OpcRelationship[];
  pages: XpsPage[];
}

export interface DwfxPackage {
  format: DwfFormat;
  entries: ArchiveEntry[];
  contentTypes: OpcContentType[];
  relationships: OpcRelationship[];
  documentSequence: string;
  documents: XpsDocument[];
  diagnostics: Diagnostic[];
}

export function dwfxSheetCount(pkg: DwfxPackage): number {
  return pkg.documents.reduce((sum, document) => sum + document.pages.length, 0);
}

export function dwfxEntityCount(pkg: DwfxPackage): number {
  return pkg.documents.reduce((sum, document) => sum + document.pages.reduce((inner, page) => inner + page.entities.length, 0), 0);
}
