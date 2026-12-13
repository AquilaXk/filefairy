/*
 * Port of crates/ezdwf-core/src/model.rs and format.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 */
import type { W2dStream } from './w2d-model';

export interface DwfVersion {
  major: number;
  minor: number;
}

/** Rust `{:02}.{:02}`. */
export function versionToString(version: DwfVersion): string {
  return `${String(version.major).padStart(2, '0')}.${String(version.minor).padStart(2, '0')}`;
}

export type DwfFormat =
  | { kind: 'legacy_dwf'; version: DwfVersion }
  | { kind: 'dwf_package'; version: DwfVersion }
  | { kind: 'dwfx' }
  /** A `(W2D V06.xx)` graphics stream that is not wrapped in a DWF 6 package; it is read like a legacy single-stream file. */
  | { kind: 'w2d_stream'; version: DwfVersion };

export const DWF_PACKAGE_HEADER_LEN = 12;

export function formatVersion(format: DwfFormat): DwfVersion | null {
  return format.kind === 'dwfx' ? null : format.version;
}

export function formatPackagePrefixLen(format: DwfFormat): number {
  return format.kind === 'dwf_package' ? DWF_PACKAGE_HEADER_LEN : 0;
}

export function formatToString(format: DwfFormat): string {
  switch (format.kind) {
    case 'legacy_dwf':
      return `legacy DWF ${versionToString(format.version)}`;
    case 'dwf_package':
      return `DWF package ${versionToString(format.version)}`;
    case 'dwfx':
      return 'DWFx OPC/XPS package';
    case 'w2d_stream':
      return `bare W2D stream ${versionToString(format.version)}`;
  }
}

export type DiagnosticSeverity = 'info' | 'warning' | 'error';

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  action: string;
  section: string | null;
  resource: string | null;
  offset: number | null;
  details: Map<string, string>;
}

export interface ArchiveEntry {
  originalName: string;
  normalizedName: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: string;
  isDirectory: boolean;
  encrypted: boolean;
}

export interface DwfProperty {
  name: string;
  category: string | null;
  value: string;
  valueType: string | null;
}

export interface DwfInterface {
  objectId: string | null;
  name: string;
  href: string | null;
}

export interface DwfSource {
  provider: string | null;
  href: string | null;
}

export interface DwfResource {
  role: string;
  mime: string;
  href: string;
  normalizedHref: string;
}

export interface EPlotPaper {
  show: boolean | null;
  units: string | null;
  width: number | null;
  height: number | null;
  clip: number[] | null;
  color: [number, number, number] | null;
}

export interface EPlotResource {
  kind: string;
  role: string;
  mime: string;
  href: string;
  normalizedHref: string;
  title: string | null;
  size: number | null;
  objectId: string | null;
  parentObjectId: string | null;
  transform: number[] | null;
  clip: number[] | null;
  extents: number[] | null;
  attributes: Map<string, string>;
}

export interface EPlotPage {
  version: string;
  name: string;
  objectId: string | null;
  plotOrder: number | null;
  color: [number, number, number] | null;
  paper: EPlotPaper | null;
  properties: DwfProperty[];
  resources: EPlotResource[];
}

export interface DwfSection {
  sectionType: string;
  name: string;
  title: string | null;
  source: DwfSource | null;
  resources: DwfResource[];
  page: EPlotPage | null;
  w2dStreams: W2dStream[];
}

export function sectionIsEPlotSheet(section: DwfSection): boolean {
  return section.resources.some(
    (resource) =>
      resource.role.toLowerCase() === '2d streaming graphics' ||
      (resource.mime.toLowerCase() === 'application/x-w2d' && !resource.role.toLowerCase().includes('markup'))
  );
}

export interface DwfManifest {
  version: string;
  objectId: string | null;
  properties: DwfProperty[];
  interfaces: DwfInterface[];
  sections: DwfSection[];
}

export interface DwfPackage {
  format: DwfFormat;
  entries: ArchiveEntry[];
  manifest: DwfManifest;
  diagnostics: Diagnostic[];
}

export function packageSheets(pkg: DwfPackage): DwfSection[] {
  return pkg.manifest.sections.filter((section) => section.page !== null);
}

export function packageSheetCount(pkg: DwfPackage): number {
  return packageSheets(pkg).length;
}
