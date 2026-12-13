/*
 * Port of crates/ezdwf-core/src/error.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * The Rust enum DwfError becomes one class with a `kind` tag: every variant keeps its name, its fields and its message.
 */

export type DwfErrorKind =
  | 'InputTooShort'
  | 'UnrecognizedFormat'
  | 'InvalidDwfHeader'
  | 'UnsupportedFormat'
  | 'FileSizeLimitExceeded'
  | 'InvalidArchive'
  | 'ArchiveEntryLimitExceeded'
  | 'EntrySizeLimitExceeded'
  | 'TotalUncompressedSizeLimitExceeded'
  | 'CompressionRatioLimitExceeded'
  | 'InvalidEntryName'
  | 'DuplicateEntryName'
  | 'DuplicateArchiveEntryNames'
  | 'MissingEntry'
  | 'EncryptedEntry'
  | 'XmlSizeLimitExceeded'
  | 'XmlDepthLimitExceeded'
  | 'InvalidXml'
  | 'InvalidManifest'
  | 'InvalidEPlot'
  | 'InvalidTransform'
  | 'MissingResource'
  | 'InvalidW2d'
  | 'UnsupportedW2dOpcode'
  | 'UnsupportedW2dVersion'
  | 'UnsupportedDwfxContent'
  | 'W2dSourceSizeLimitExceeded'
  | 'W2dRecordLimitExceeded'
  | 'W2dPointLimitExceeded'
  | 'W2dTotalPointLimitExceeded'
  | 'W2dStringLimitExceeded'
  | 'W2dNestingLimitExceeded'
  | 'W2dDecompressedSizeLimitExceeded'
  | 'W2dCompressionDepthLimitExceeded'
  | 'InvalidOpc'
  | 'MissingOpcPart'
  | 'InvalidXps'
  | 'XpsVisualLimitExceeded'
  | 'XpsPathSegmentLimitExceeded'
  | 'UnsupportedImage'
  | 'InvalidImage';

const LIMIT_KINDS: ReadonlySet<DwfErrorKind> = new Set<DwfErrorKind>([
  'FileSizeLimitExceeded',
  'ArchiveEntryLimitExceeded',
  'EntrySizeLimitExceeded',
  'TotalUncompressedSizeLimitExceeded',
  'CompressionRatioLimitExceeded',
  'XmlSizeLimitExceeded',
  'XmlDepthLimitExceeded',
  'W2dSourceSizeLimitExceeded',
  'W2dRecordLimitExceeded',
  'W2dPointLimitExceeded',
  'W2dTotalPointLimitExceeded',
  'W2dStringLimitExceeded',
  'W2dNestingLimitExceeded',
  'W2dDecompressedSizeLimitExceeded',
  'W2dCompressionDepthLimitExceeded',
  'XpsVisualLimitExceeded',
  'XpsPathSegmentLimitExceeded',
]);

const UNSUPPORTED_KINDS: ReadonlySet<DwfErrorKind> = new Set<DwfErrorKind>([
  'UnsupportedFormat',
  'EncryptedEntry',
  'UnsupportedW2dOpcode',
  'UnsupportedW2dVersion',
  'UnsupportedDwfxContent',
  'UnsupportedImage',
]);

/** Errors produced while identifying or inspecting a DWF file. */
export class DwfError extends Error {
  constructor(
    readonly kind: DwfErrorKind,
    message: string
  ) {
    super(message);
    this.name = 'DwfError';
  }

  /** Returns true when the error represents a configured resource limit. */
  isLimitError(): boolean {
    return LIMIT_KINDS.has(this.kind);
  }

  /** Returns true when a recognized DWF family is outside this reader's scope. */
  isUnsupportedError(): boolean {
    return UNSUPPORTED_KINDS.has(this.kind);
  }
}

/** Rust `{:?}` of a string: the text in double quotes with escapes. */
export function debugStr(value: string): string {
  return JSON.stringify(value);
}

export const dwfErrors = {
  inputTooShort: (needed: number, actual: number) =>
    new DwfError('InputTooShort', `input is too short to identify DWF format: need at least ${needed} bytes, got ${actual}`),
  unrecognizedFormat: (signature: string) => new DwfError('UnrecognizedFormat', `unrecognized DWF signature: ${signature}`),
  invalidDwfHeader: (context: string) => new DwfError('InvalidDwfHeader', `malformed DWF header: ${context}`),
  unsupportedFormat: (format: string) => new DwfError('UnsupportedFormat', `${format} is recognized but is not supported by the DWF 6 package inspector`),
  fileSizeLimitExceeded: (actual: number, limit: number) =>
    new DwfError('FileSizeLimitExceeded', `input size ${actual} bytes exceeds configured limit ${limit} bytes`),
  invalidArchive: (context: string) => new DwfError('InvalidArchive', `invalid ZIP package: ${context}`),
  archiveEntryLimitExceeded: (actual: number, limit: number) =>
    new DwfError('ArchiveEntryLimitExceeded', `ZIP entry count ${actual} exceeds configured limit ${limit}`),
  entrySizeLimitExceeded: (name: string, actual: number, limit: number) =>
    new DwfError('EntrySizeLimitExceeded', `ZIP entry ${debugStr(name)} declares ${actual} uncompressed bytes, exceeding configured limit ${limit}`),
  totalUncompressedSizeLimitExceeded: (actual: number, limit: number) =>
    new DwfError('TotalUncompressedSizeLimitExceeded', `ZIP entries declare ${actual} total uncompressed bytes, exceeding configured limit ${limit}`),
  compressionRatioLimitExceeded: (name: string, actual: number, limit: number) =>
    new DwfError('CompressionRatioLimitExceeded', `ZIP entry ${debugStr(name)} has compression ratio ${actual}, exceeding configured limit ${limit}`),
  invalidEntryName: (name: string, reason: string) => new DwfError('InvalidEntryName', `unsafe ZIP entry name ${debugStr(name)}: ${reason}`),
  duplicateEntryName: (normalized: string, first: string, second: string) =>
    new DwfError('DuplicateEntryName', `ZIP entries ${debugStr(first)} and ${debugStr(second)} normalize to the same path ${debugStr(normalized)}`),
  duplicateArchiveEntryNames: (actual: number, unique: number) =>
    new DwfError(
      'DuplicateArchiveEntryNames',
      `ZIP central directory contains ${actual} entries but only ${unique} unique names; duplicate entry names normalize to the same path`
    ),
  missingEntry: (name: string) => new DwfError('MissingEntry', `required ZIP entry ${debugStr(name)} is missing`),
  encryptedEntry: (name: string) => new DwfError('EncryptedEntry', `encrypted ZIP entry ${debugStr(name)} is not supported`),
  xmlSizeLimitExceeded: (document: string, actual: number, limit: number) =>
    new DwfError('XmlSizeLimitExceeded', `XML resource ${debugStr(document)} is ${actual} bytes, exceeding configured limit ${limit}`),
  xmlDepthLimitExceeded: (document: string, limit: number) =>
    new DwfError('XmlDepthLimitExceeded', `XML resource ${debugStr(document)} exceeds configured nesting depth ${limit}`),
  invalidXml: (document: string, context: string) => new DwfError('InvalidXml', `invalid XML in ${debugStr(document)}: ${context}`),
  invalidManifest: (context: string) => new DwfError('InvalidManifest', `invalid DWF manifest: ${context}`),
  invalidEPlot: (section: string, context: string) => new DwfError('InvalidEPlot', `invalid ePlot descriptor for section ${debugStr(section)}: ${context}`),
  invalidTransform: (section: string, resource: string, context: string) =>
    new DwfError(
      'InvalidTransform',
      `invalid paper-coordinate transform for resource ${debugStr(resource)} in section ${debugStr(section)}: ${context}`
    ),
  missingResource: (section: string, href: string, normalized: string) =>
    new DwfError(
      'MissingResource',
      `resource ${debugStr(href)} referenced by section ${debugStr(section)} is not present in the package (normalized path ${debugStr(normalized)})`
    ),
  invalidW2d: (resource: string, offset: number, context: string) =>
    new DwfError('InvalidW2d', `invalid W2D resource ${debugStr(resource)} at byte offset ${offset}: ${context}`),
  unsupportedW2dOpcode: (resource: string, offset: number, opcode: string) =>
    new DwfError('UnsupportedW2dOpcode', `unsupported W2D single-byte opcode ${opcode} in ${debugStr(resource)} at byte offset ${offset}`),
  unsupportedW2dVersion: (resource: string, version: string) =>
    new DwfError('UnsupportedW2dVersion', `W2D version ${version} in ${debugStr(resource)} is recognized but unsupported`),
  unsupportedDwfxContent: (found: string) =>
    new DwfError('UnsupportedDwfxContent', `DWFx package contains ${found}; only 2D plot (ePlot) content can be read`),
  w2dSourceSizeLimitExceeded: (resource: string, actual: number, limit: number) =>
    new DwfError('W2dSourceSizeLimitExceeded', `W2D resource ${debugStr(resource)} is ${actual} bytes, exceeding configured limit ${limit}`),
  w2dRecordLimitExceeded: (resource: string, limit: number) =>
    new DwfError('W2dRecordLimitExceeded', `W2D resource ${debugStr(resource)} contains more than ${limit} records`),
  w2dPointLimitExceeded: (resource: string, offset: number, actual: number, limit: number) =>
    new DwfError(
      'W2dPointLimitExceeded',
      `W2D drawable in ${debugStr(resource)} at byte offset ${offset} declares ${actual} points, exceeding configured limit ${limit}`
    ),
  w2dTotalPointLimitExceeded: (resource: string, limit: number) =>
    new DwfError('W2dTotalPointLimitExceeded', `W2D resource ${debugStr(resource)} declares more than ${limit} aggregate points`),
  w2dStringLimitExceeded: (resource: string, offset: number, limit: number) =>
    new DwfError('W2dStringLimitExceeded', `W2D string in ${debugStr(resource)} at byte offset ${offset} exceeds configured limit ${limit} bytes`),
  w2dNestingLimitExceeded: (resource: string, offset: number, limit: number) =>
    new DwfError(
      'W2dNestingLimitExceeded',
      `W2D extended ASCII record in ${debugStr(resource)} at byte offset ${offset} exceeds configured nesting depth ${limit}`
    ),
  w2dDecompressedSizeLimitExceeded: (resource: string, limit: number) =>
    new DwfError('W2dDecompressedSizeLimitExceeded', `expanded W2D data in ${debugStr(resource)} exceeds configured limit ${limit} bytes`),
  w2dCompressionDepthLimitExceeded: (resource: string, limit: number) =>
    new DwfError('W2dCompressionDepthLimitExceeded', `compressed W2D data in ${debugStr(resource)} exceeds configured nesting depth ${limit}`),
  invalidOpc: (part: string, context: string) => new DwfError('InvalidOpc', `invalid OPC package part ${debugStr(part)}: ${context}`),
  missingOpcPart: (sourcePart: string, target: string, normalized: string) =>
    new DwfError(
      'MissingOpcPart',
      `OPC relationship from ${debugStr(sourcePart)} targets missing package part ${debugStr(target)} (normalized path ${debugStr(normalized)})`
    ),
  invalidXps: (part: string, context: string) => new DwfError('InvalidXps', `invalid XPS part ${debugStr(part)}: ${context}`),
  xpsVisualLimitExceeded: (page: string, limit: number) =>
    new DwfError('XpsVisualLimitExceeded', `XPS FixedPage ${debugStr(page)} contains more than ${limit} visual elements`),
  xpsPathSegmentLimitExceeded: (page: string, limit: number) =>
    new DwfError('XpsPathSegmentLimitExceeded', `XPS FixedPage ${debugStr(page)} contains more than ${limit} path segments`),
  unsupportedImage: (format: string, context: string) => new DwfError('UnsupportedImage', `${format} image is not decoded: ${context}`),
  invalidImage: (format: string, context: string) => new DwfError('InvalidImage', `invalid ${format} image: ${context}`),
};
