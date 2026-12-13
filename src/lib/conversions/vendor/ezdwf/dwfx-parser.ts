/*
 * Port of crates/ezdwf-core/src/dwfx/parser.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * What is ported: the OPC graph (content types, relationships, FixedDocumentSequence, FixedDocument, FixedPage), the FixedPage walk (Canvas transform, clip
 * and opacity; Path with abbreviated and explicit geometry; Glyphs with packaged-font outlines), resource dictionaries (inline and remote, keyed brushes,
 * visuals, geometries and matrices), solid, image, linear/radial gradient and visual brushes, and every limit of the Rust parser. What is not: opacity masks
 * (they are read past) and the second pass over the markup that the Rust code uses to find the resource scope of an element by byte offset: the walk keeps
 * the scopes on a stack instead, which gives the same scopes because XPS dictionaries come first in their scope.
 */
import sharp from 'sharp';
import { PackageArchive } from './dwf-archive';
import { dwfErrors, DwfError } from './dwf-error';
import { detectFormat } from './dwf-format';
import type { Diagnostic, DwfFormat } from './dwf-model';
import type { ParseOptions } from './dwf-options';
import { normalizeXmlEncoding, readXmlEvents, requiredAttribute, type XmlEvent } from './dwf-xml';
import { buildGlyphOutline, GlyphOutlineError, isObfuscatedFont, prepareFontData, validateGlyphSpec } from './dwfx-font';
import {
  composeXpsMatrix,
  defaultXpsStyle,
  pathGeometrySegmentCount,
  XPS_IDENTITY,
  type DwfxPackage,
  type OpcContentType,
  type OpcRelationship,
  type XpsBrush,
  type XpsCanvasGroup,
  type XpsClip,
  type XpsColorInterpolationMode,
  type XpsDocument,
  type XpsEntity,
  type XpsGlyphs,
  type XpsGradientStop,
  type XpsMappingMode,
  type XpsMatrix,
  type XpsPage,
  type XpsPathFigure,
  type XpsPathGeometry,
  type XpsPathSegment,
  type XpsPoint,
  type XpsSpreadMethod,
  type XpsStyle,
} from './dwfx-model';
import { parseAbbreviatedGeometry, type SegmentBudget } from './dwfx-path';
import { parseF64 } from './rust-parse';

const CONTENT_TYPES_PART = '[Content_Types].xml';
const ROOT_RELATIONSHIPS_PART = '_rels/.rels';
const REQUIRED_RESOURCE_RELATIONSHIP_SUFFIX = '/required-resource';
const MAX_XPS_VISUAL_BRUSH_DEPTH = 8;

type Attributes = Map<string, string>;

export interface OpenDwfxPackage {
  format: DwfFormat;
  archive: PackageArchive;
  contentTypes: OpcContentType[];
  relationships: OpcRelationship[];
  documentSequence: string;
  documents: Array<{ partName: string; relationships: OpcRelationship[]; pageParts: string[] }>;
  sheetCount: number;
}

/** Opens a DWFx OPC package and reads its document/page directory without inflating any FixedPage XML yet. */
export async function openDwfxPackage(data: Buffer, options: ParseOptions): Promise<OpenDwfxPackage> {
  const format = await detectFormat(data, options);
  if (format.kind !== 'dwfx') throw dwfErrors.unsupportedFormat(format.kind);

  const archive = PackageArchive.open(data, 0, options);
  const contentTypesXml = await archive.readEntry(CONTENT_TYPES_PART, options.maxXmlSize);
  const contentTypes = parseContentTypes(contentTypesXml, CONTENT_TYPES_PART, options);
  const rootRelationshipsXml = await archive.readEntry(ROOT_RELATIONSHIPS_PART, options.maxXmlSize);
  const rootRelationships = parseRelationships(rootRelationshipsXml, ROOT_RELATIONSHIPS_PART, null, options);

  let documentSequence: string | null =
    rootRelationships.find(
      (relationship) => relationship.targetMode.toLowerCase() === 'internal' && relationship.relationshipType.toLowerCase().endsWith('/fixedrepresentation')
    )?.normalizedTarget ?? null;
  if (documentSequence === null) {
    documentSequence = contentTypes.find((type) => type.contentType.toLowerCase().includes('fixeddocumentsequence') && type.partName !== null)?.partName ?? null;
  }
  if (documentSequence === null) {
    // No XPS document at all: classify by the DWF section kinds so a 3D-only package gets an actionable message instead of an OPC structure error.
    let hasEmodel = false;
    let hasEplot = false;
    for (const name of archive.entryNames()) {
      const lower = name.toLowerCase();
      hasEmodel ||= lower.includes('.emodel_');
      hasEplot ||= lower.includes('.eplot_');
    }
    if (hasEmodel && !hasEplot) throw dwfErrors.unsupportedDwfxContent('only 3D model (eModel) sections');
    throw dwfErrors.invalidOpc(ROOT_RELATIONSHIPS_PART, 'package has no internal fixed-representation relationship');
  }
  requirePart(archive, '/', documentSequence, documentSequence);

  const relationships = [...rootRelationships];
  await readPartRelationships(archive, documentSequence, options, relationships);
  const sequenceXml = await archive.readEntry(documentSequence, options.maxXmlSize);
  const documentSources = parseReferenceSources(sequenceXml, documentSequence, 'FixedDocumentSequence', 'DocumentReference', options);
  if (documentSources.length === 0) throw dwfErrors.invalidXps(documentSequence, 'FixedDocumentSequence contains no DocumentReference');

  const documents: OpenDwfxPackage['documents'] = [];
  let sheetCount = 0;
  for (const source of documentSources) {
    const documentPart = resolveInternalTarget(documentSequence, source);
    requirePart(archive, documentSequence, source, documentPart);

    const documentRelationships = await readPartRelationships(archive, documentPart, options, relationships);
    const documentXml = await archive.readEntry(documentPart, options.maxXmlSize);
    const pageSources = parseReferenceSources(documentXml, documentPart, 'FixedDocument', 'PageContent', options);
    if (pageSources.length === 0) throw dwfErrors.invalidXps(documentPart, 'FixedDocument contains no PageContent');
    const pageParts: string[] = [];
    for (const pageSource of pageSources) {
      const pagePart = resolveInternalTarget(documentPart, pageSource);
      requirePart(archive, documentPart, pageSource, pagePart);
      pageParts.push(pagePart);
      sheetCount += 1;
    }
    documents.push({ partName: documentPart, relationships: documentRelationships, pageParts });
  }

  return { format, archive, contentTypes, relationships, documentSequence, documents, sheetCount };
}

/** Streams FixedPage objects one at a time up to `maxSheets` so callers can draw and discard each page. */
export async function* streamDwfxPages(
  opened: OpenDwfxPackage,
  options: ParseOptions,
  maxSheets = Number.POSITIVE_INFINITY,
  resolveGlyphOutlines = true
): AsyncGenerator<{ documentIndex: number; pageIndex: number; page: XpsPage; diagnostics: Diagnostic[] }> {
  const fontCache = new Map<string, PreparedFontResource>();
  let pageIndex = 0;
  for (let documentIndex = 0; documentIndex < opened.documents.length; documentIndex += 1) {
    const doc = opened.documents[documentIndex];
    for (const pagePart of doc.pageParts) {
      if (pageIndex >= maxSheets) return;
      const pageRelationships = await readPartRelationships(opened.archive, pagePart, options, opened.relationships);
      const pageXml = await opened.archive.readEntry(pagePart, options.maxXmlSize);
      const page = await parseFixedPage(pageXml, pagePart, opened.archive, options);
      page.relationships = pageRelationships;
      const diagnostics: Diagnostic[] = [];
      await hydratePageResources(page, opened.archive, opened.contentTypes, options, diagnostics, fontCache, resolveGlyphOutlines);
      diagnostics.push(...page.diagnostics);
      yield { documentIndex, pageIndex, page, diagnostics };
      pageIndex += 1;
    }
  }
}

/** Inspect a DWFx OPC/XPS package and decode its ordered FixedPage visuals. */
export async function inspectDwfx(data: Buffer, options: ParseOptions): Promise<DwfxPackage> {
  return inspectDwfxImpl(data, options, true);
}

/** Inspect DWFx without materializing packaged-font outlines. */
export async function inspectDwfxWithoutGlyphOutlines(data: Buffer, options: ParseOptions): Promise<DwfxPackage> {
  return inspectDwfxImpl(data, options, false);
}

async function inspectDwfxImpl(data: Buffer, options: ParseOptions, resolveGlyphOutlines: boolean): Promise<DwfxPackage> {
  const opened = await openDwfxPackage(data, options);
  const documents: XpsDocument[] = opened.documents.map((doc) => ({ partName: doc.partName, relationships: doc.relationships, pages: [] }));
  const diagnostics: Diagnostic[] = [];
  for await (const { documentIndex, page, diagnostics: pageDiagnostics } of streamDwfxPages(opened, options, Number.POSITIVE_INFINITY, resolveGlyphOutlines)) {
    documents[documentIndex].pages.push(page);
    diagnostics.push(...pageDiagnostics);
  }
  return {
    format: opened.format,
    entries: [...opened.archive.entries()],
    contentTypes: opened.contentTypes,
    relationships: opened.relationships,
    documentSequence: opened.documentSequence,
    documents,
    diagnostics,
  };
}

// --- OPC parts ---

function checkXmlSize(xml: Uint8Array, document: string, options: ParseOptions): void {
  if (xml.length > options.maxXmlSize) throw dwfErrors.xmlSizeLimitExceeded(document, xml.length, options.maxXmlSize);
}

function checkDepth(depth: number, document: string, options: ParseOptions): void {
  if (depth > options.maxXmlDepth) throw dwfErrors.xmlDepthLimitExceeded(document, options.maxXmlDepth);
}

function popElement(stack: string[], name: string, document: string): void {
  const open = stack.pop();
  if (open === undefined) throw dwfErrors.invalidXml(document, `unexpected closing element ${JSON.stringify(name)}`);
  if (open !== name) throw dwfErrors.invalidXml(document, `closing element ${JSON.stringify(name)} does not match ${JSON.stringify(open)}`);
}

function xmlEventsOf(xml: Uint8Array, document: string, options: ParseOptions): XmlEvent[] {
  checkXmlSize(xml, document, options);
  return readXmlEvents(normalizeXmlEncoding(xml, document, options.maxXmlSize), document);
}

function parseContentTypes(xml: Uint8Array, document: string, options: ParseOptions): OpcContentType[] {
  const stack: string[] = [];
  const output: OpcContentType[] = [];
  const defaultExtensions = new Set<string>();
  const overrideParts = new Set<string>();
  let rootSeen = false;
  for (const event of xmlEventsOf(xml, document, options)) {
    if (event.type === 'start' || event.type === 'empty') {
      const { name, attributes: values } = event;
      if (stack.length === 0) {
        if (rootSeen || name !== 'Types') throw invalidOpc(document, 'Types must be the unique root');
        rootSeen = true;
      } else if (stack.length === 1 && stack[0] === 'Types' && name === 'Default') {
        const extension = requiredAttribute(values, 'Extension', document, 'Default').toLowerCase();
        if (defaultExtensions.has(extension)) throw invalidOpc(document, `duplicate Default extension ${JSON.stringify(extension)}`);
        defaultExtensions.add(extension);
        output.push({ extension, partName: null, contentType: requiredAttribute(values, 'ContentType', document, 'Default') });
      } else if (stack.length === 1 && stack[0] === 'Types' && name === 'Override') {
        const partName = normalizeAbsolutePartName(requiredAttribute(values, 'PartName', document, 'Override'));
        if (overrideParts.has(partName)) throw invalidOpc(document, `duplicate Override part ${JSON.stringify(partName)}`);
        overrideParts.add(partName);
        output.push({ extension: null, partName, contentType: requiredAttribute(values, 'ContentType', document, 'Override') });
      } else {
        throw invalidOpc(document, `unexpected element ${JSON.stringify(name)} in Content Types`);
      }
      if (event.type === 'start') {
        stack.push(name);
        checkDepth(stack.length, document, options);
      }
    } else if (event.type === 'end') {
      popElement(stack, event.name, document);
    } else if (event.type === 'doctype') {
      throw doctypeError(document);
    }
  }
  if (!rootSeen || stack.length > 0) throw invalidOpc(document, 'Content Types XML is incomplete or missing its root');
  if (output.length === 0) throw invalidOpc(document, 'Content Types table is empty');
  return output;
}

function parseRelationships(xml: Uint8Array, document: string, source: string | null, options: ParseOptions): OpcRelationship[] {
  const stack: string[] = [];
  const output: OpcRelationship[] = [];
  const identifiers = new Set<string>();
  let rootSeen = false;
  for (const event of xmlEventsOf(xml, document, options)) {
    if (event.type === 'start' || event.type === 'empty') {
      const { name, attributes: values } = event;
      if (stack.length === 0) {
        if (rootSeen || name !== 'Relationships') throw invalidOpc(document, 'Relationships must be the unique root');
        rootSeen = true;
      } else if (stack.length === 1 && stack[0] === 'Relationships' && name === 'Relationship') {
        const id = requiredAttribute(values, 'Id', document, 'Relationship');
        if (identifiers.has(id)) throw invalidOpc(document, `duplicate relationship Id ${JSON.stringify(id)}`);
        identifiers.add(id);
        const target = requiredAttribute(values, 'Target', document, 'Relationship');
        const targetMode = values.get('TargetMode') ?? 'Internal';
        let normalizedTarget: string | null;
        if (targetMode.toLowerCase() === 'external') normalizedTarget = null;
        else if (targetMode.toLowerCase() === 'internal') normalizedTarget = resolveInternalTarget(source, target);
        else throw invalidOpc(document, `invalid TargetMode ${JSON.stringify(targetMode)}`);
        output.push({ source, id, relationshipType: requiredAttribute(values, 'Type', document, 'Relationship'), target, targetMode, normalizedTarget });
      } else {
        throw invalidOpc(document, `unexpected element ${JSON.stringify(name)} in Relationships`);
      }
      if (event.type === 'start') {
        stack.push(name);
        checkDepth(stack.length, document, options);
      }
    } else if (event.type === 'end') {
      popElement(stack, event.name, document);
    } else if (event.type === 'doctype') {
      throw doctypeError(document);
    }
  }
  if (!rootSeen || stack.length > 0) throw invalidOpc(document, 'Relationships XML is incomplete or missing its root');
  return output;
}

function parseReferenceSources(xml: Uint8Array, document: string, expectedRoot: string, referenceElement: string, options: ParseOptions): string[] {
  const stack: string[] = [];
  let rootSeen = false;
  const sources: string[] = [];
  for (const event of xmlEventsOf(xml, document, options)) {
    if (event.type === 'start' || event.type === 'empty') {
      const { name, attributes: values } = event;
      if (stack.length === 0) {
        if (rootSeen || name !== expectedRoot) throw dwfErrors.invalidXps(document, `expected ${expectedRoot} root, got ${name}`);
        rootSeen = true;
      } else if (name === referenceElement) {
        sources.push(requiredAttribute(values, 'Source', document, referenceElement));
      }
      if (event.type === 'start') {
        stack.push(name);
        checkDepth(stack.length, document, options);
      }
    } else if (event.type === 'end') {
      popElement(stack, event.name, document);
    } else if (event.type === 'doctype') {
      throw doctypeError(document);
    }
  }
  if (!rootSeen || stack.length > 0) throw dwfErrors.invalidXps(document, `${expectedRoot} XML is incomplete`);
  return sources;
}

function contentTypeFor(part: string, values: OpcContentType[]): string | null {
  const byPart = values.find((value) => value.partName === part);
  if (byPart) return byPart.contentType;
  const dot = part.lastIndexOf('.');
  if (dot < 0) return null;
  const extension = part.slice(dot + 1).toLowerCase();
  return values.find((value) => value.extension === extension)?.contentType ?? null;
}

async function readPartRelationships(archive: PackageArchive, source: string, options: ParseOptions, all: OpcRelationship[]): Promise<OpcRelationship[]> {
  const relationshipPart = relationshipPartName(source);
  if (!archive.contains(relationshipPart)) return [];
  const xml = await archive.readEntry(relationshipPart, options.maxXmlSize);
  const relationships = parseRelationships(xml, relationshipPart, source, options);
  all.push(...relationships);
  return relationships;
}

function relationshipPartName(source: string): string {
  const slash = source.lastIndexOf('/');
  const directory = slash < 0 ? '' : source.slice(0, slash);
  const filename = slash < 0 ? source : source.slice(slash + 1);
  if (filename === '') throw invalidOpc(source, 'source part has no file name');
  return directory === '' ? `_rels/${filename}.rels` : `${directory}/_rels/${filename}.rels`;
}

export function resolveInternalTarget(source: string | null, target: string): string {
  const where = source ?? '/';
  if (target === '') throw invalidOpc(where, 'relationship target is empty');
  if (target.includes('\0') || target.includes('\\')) throw invalidOpc(where, 'relationship target contains NUL or backslash');
  const hash = target.indexOf('#');
  const path = hash < 0 ? target : target.slice(0, hash);
  if (path.includes('?')) throw invalidOpc(where, 'internal relationship target contains a query component');
  if (path.split('/')[0].includes(':')) throw invalidOpc(where, 'internal relationship target is an absolute URI');
  const parts: string[] = [];
  if (!path.startsWith('/') && source !== null) {
    const slash = source.lastIndexOf('/');
    if (slash >= 0) parts.push(...source.slice(0, slash).split('/').filter((part) => part !== ''));
  }
  for (const part of path.replace(/^\/+/, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.pop() === undefined) throw invalidOpc(where, `target ${JSON.stringify(path)} escapes the package root`);
    } else {
      parts.push(part);
    }
  }
  if (parts.length === 0) throw invalidOpc(where, 'relationship target resolves to the package root');
  return parts.join('/');
}

function normalizeAbsolutePartName(value: string): string {
  if (!value.startsWith('/')) throw invalidOpc(CONTENT_TYPES_PART, `Override PartName must start with '/': ${JSON.stringify(value)}`);
  return resolveInternalTarget(null, value);
}

function requirePart(archive: PackageArchive, source: string, target: string, normalized: string): void {
  if (!archive.contains(normalized)) throw dwfErrors.missingOpcPart(source, target, normalized);
}

function warnIfUnrelated(diagnostics: Diagnostic[], source: string, target: string, relationships: OpcRelationship[], kind: string): void {
  if (
    relationships.some(
      (relationship) =>
        relationship.targetMode.toLowerCase() === 'internal' &&
        relationship.relationshipType.toLowerCase().endsWith(REQUIRED_RESOURCE_RELATIONSHIP_SUFFIX) &&
        relationship.normalizedTarget === target
    )
  ) {
    return;
  }
  diagnostics.push({
    code: 'missing_xps_relationship',
    severity: 'warning',
    message: `${kind} part ${JSON.stringify(target)} is referenced by markup but not by a relationship`,
    action: 'parsed_direct_reference',
    section: null,
    resource: source,
    offset: null,
    details: new Map(),
  });
}

function invalidOpc(part: string, context: string): DwfError {
  return dwfErrors.invalidOpc(part, context);
}

function doctypeError(document: string): DwfError {
  return dwfErrors.invalidXml(document, 'DOCTYPE declarations are not allowed');
}

// --- values ---

const NUMBER_SPLIT = /[ \t\n\f\r,]+/;

function parseNumbers(value: string, document: string, context: string): number[] {
  return value
    .split(NUMBER_SPLIT)
    .filter((part) => part !== '')
    .map((part) => {
      const parsed = parseF64(part);
      if (parsed === null) throw dwfErrors.invalidXps(document, `invalid ${context} number ${JSON.stringify(part)}: invalid float literal`);
      if (!Number.isFinite(parsed)) throw dwfErrors.invalidXps(document, `${context} contains a non-finite number`);
      return parsed;
    });
}

function parseMatrix(value: string, document: string, context: string): XpsMatrix {
  const values = parseNumbers(value, document, context);
  if (values.length !== 6) throw dwfErrors.invalidXps(document, `${context} requires 6 numbers, got ${values.length}`);
  return { m11: values[0], m12: values[1], m21: values[2], m22: values[3], offsetX: values[4], offsetY: values[5] };
}

function parsePoints(value: string, document: string, context: string): XpsPoint[] {
  const numbers = parseNumbers(value, document, context);
  if (numbers.length % 2 !== 0) throw dwfErrors.invalidXps(document, `${context} requires coordinate pairs, got ${numbers.length} numbers`);
  const points: XpsPoint[] = [];
  for (let index = 0; index < numbers.length; index += 2) points.push({ x: numbers[index], y: numbers[index + 1] });
  return points;
}

function parsePoint(value: string, document: string, context: string): XpsPoint {
  const values = parsePoints(value, document, context);
  if (values.length !== 1) throw dwfErrors.invalidXps(document, `${context} requires one point, got ${values.length}`);
  return values[0];
}

function parseF64Value(value: string, document: string, context: string): number {
  const parsed = parseF64(value);
  if (parsed === null) throw dwfErrors.invalidXps(document, `invalid ${context} number: invalid float literal`);
  if (!Number.isFinite(parsed)) throw dwfErrors.invalidXps(document, `${context} is not finite`);
  return parsed;
}

function parseRequiredF64(values: Attributes, key: string, document: string, element: string): number {
  return parseF64Value(requiredAttribute(values, key, document, element), document, `${element}.${key}`);
}

function parseOptionalF64(values: Attributes, key: string, document: string, element: string): number | null {
  const value = values.get(key);
  return value === undefined ? null : parseF64Value(value, document, `${element}.${key}`);
}

function parseOptionalUnsigned(values: Attributes, key: string, document: string, element: string): number | null {
  const value = values.get(key);
  if (value === undefined) return null;
  if (!/^\+?\d+$/.test(value)) throw dwfErrors.invalidXps(document, `invalid ${element}.${key} value ${JSON.stringify(value)}`);
  return Number(value);
}

function parseOptionalBool(values: Attributes, key: string, document: string, element: string): boolean | null {
  const value = values.get(key);
  if (value === undefined) return null;
  const lower = value.toLowerCase();
  if (lower === 'true' || value === '1') return true;
  if (lower === 'false' || value === '0') return false;
  throw dwfErrors.invalidXps(document, `invalid ${element}.${key} boolean ${JSON.stringify(value)}`);
}

function parseOptionalOpacity(values: Attributes, document: string, element: string): number | null {
  const value = parseOptionalF64(values, 'Opacity', document, element);
  if (value === null) return null;
  if (value < 0 || value > 1) throw dwfErrors.invalidXps(document, `${element}.Opacity must be between 0 and 1`);
  return value;
}

function parseBox(value: string, document: string, context: string): [number, number, number, number] {
  const numbers = parseNumbers(value, document, context);
  if (numbers.length !== 4) throw dwfErrors.invalidXps(document, `${context} requires 4 numbers, got ${numbers.length}`);
  return [numbers[0], numbers[1], numbers[2], numbers[3]];
}

function parseOptionalBox(values: Attributes, key: string, document: string, element: string): [number, number, number, number] | null {
  const value = values.get(key);
  return value === undefined ? null : parseBox(value, document, `${element}.${key}`);
}

function parseRequiredBox(values: Attributes, key: string, document: string, element: string): [number, number, number, number] {
  return parseBox(requiredAttribute(values, key, document, element), document, `${element}.${key}`);
}

function parseFillRule(value: string | undefined): string {
  switch (value ?? 'EvenOdd') {
    case 'EvenOdd':
    case 'evenodd':
    case 'even_odd':
      return 'even_odd';
    case 'NonZero':
    case 'nonzero':
      return 'nonzero';
    default:
      throw dwfErrors.invalidXps('<PathGeometry>', `invalid FillRule ${JSON.stringify(value)}`);
  }
}

function colorError(document: string, value: string): DwfError {
  return dwfErrors.invalidXps(document, `unsupported or invalid XPS color ${JSON.stringify(value)}`);
}

function expandHex(char: string): number {
  const digit = Number.parseInt(char, 16);
  if (Number.isNaN(digit)) throw colorError('<color>', 'hex');
  return digit * 17;
}

function hexByte(value: string): number {
  if (!/^[0-9a-fA-F]{2}$/.test(value)) throw colorError('<color>', value);
  return Number.parseInt(value, 16);
}

function scrgbChannelToSrgb(value: number): number {
  const clamped = Math.min(1, Math.max(0, value));
  const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return Math.min(255, Math.max(0, Math.round(encoded * 255)));
}

function parseScrgbColor(value: string, document: string): [number, number, number, number] {
  const channels = value
    .slice(3)
    .split(',')
    .map((channel) => channel.trim())
    .map((channel) => {
      if (channel === '' || /[eE]/.test(channel)) throw colorError(document, value);
      const parsed = parseF64(channel);
      if (parsed === null || !Number.isFinite(parsed)) throw colorError(document, value);
      return parsed;
    });
  let alpha: number;
  let rgb: number[];
  if (channels.length === 3) {
    alpha = 1;
    rgb = channels;
  } else if (channels.length === 4) {
    alpha = channels[0];
    rgb = channels.slice(1);
  } else {
    throw colorError(document, value);
  }
  return [scrgbChannelToSrgb(rgb[0]), scrgbChannelToSrgb(rgb[1]), scrgbChannelToSrgb(rgb[2]), Math.round(Math.min(1, Math.max(0, alpha)) * 255)];
}

const NAMED_COLORS: Record<string, [number, number, number, number]> = {
  black: [0, 0, 0, 255],
  white: [255, 255, 255, 255],
  red: [255, 0, 0, 255],
  green: [0, 128, 0, 255],
  blue: [0, 0, 255, 255],
  gray: [128, 128, 128, 255],
  grey: [128, 128, 128, 255],
  transparent: [255, 255, 255, 0],
};

function parseColor(raw: string, document: string): [number, number, number, number] {
  const value = raw.trim();
  if (value.startsWith('sc#')) return parseScrgbColor(value, document);
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    switch (hex.length) {
      case 3:
        return [expandHex(hex[0]), expandHex(hex[1]), expandHex(hex[2]), 255];
      case 4:
        return [expandHex(hex[1]), expandHex(hex[2]), expandHex(hex[3]), expandHex(hex[0])];
      case 6:
        return [hexByte(hex.slice(0, 2)), hexByte(hex.slice(2, 4)), hexByte(hex.slice(4, 6)), 255];
      case 8:
        return [hexByte(hex.slice(2, 4)), hexByte(hex.slice(4, 6)), hexByte(hex.slice(6, 8)), hexByte(hex.slice(0, 2))];
      default:
        throw colorError(document, value);
    }
  }
  const named = NAMED_COLORS[value.toLowerCase()];
  if (named === undefined) throw colorError(document, value);
  return [...named];
}

function staticResourceKey(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{StaticResource') || !trimmed.endsWith('}')) return null;
  const key = trimmed.slice('{StaticResource'.length, -1).trim();
  return key === '' ? null : key;
}

function imageSource(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('{ColorConvertedBitmap') && trimmed.endsWith('}')) {
    const body = trimmed.slice('{ColorConvertedBitmap'.length, -1);
    return body.trim().split(/\s+/)[0] ?? body;
  }
  return trimmed;
}

function pageName(part: string): string {
  const slash = part.lastIndexOf('/');
  const name = slash < 0 ? part : part.slice(slash + 1);
  return name.replace(/(\.fpage)+$/, '');
}

// --- resources ---

type ResourceValue =
  | { kind: 'brush'; brush: XpsBrush }
  | { kind: 'geometry'; geometry: XpsPathGeometry }
  | { kind: 'matrix'; matrix: XpsMatrix }
  | { kind: 'visual'; entities: XpsEntity[] };

type ResourceScope = Map<string, ResourceValue>;

function findResource(scopes: ResourceScope[], key: string): ResourceValue | undefined {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const found = scopes[index].get(key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function parseResourceMatrix(value: string | undefined, document: string, context: string, resources: ResourceScope[]): XpsMatrix {
  if (value === undefined) return XPS_IDENTITY;
  const key = staticResourceKey(value);
  if (key !== null) {
    const found = findResource(resources, key);
    if (found === undefined) throw dwfErrors.invalidXps(document, `unknown MatrixTransform resource ${JSON.stringify(key)}`);
    if (found.kind !== 'matrix') throw dwfErrors.invalidXps(document, `resource ${JSON.stringify(key)} is not a MatrixTransform`);
    return found.matrix;
  }
  return parseMatrix(value, document, `${context}.Transform`);
}

function absoluteUnits(values: Attributes, attribute: string, document: string, context: string): string {
  const value = values.get(attribute) ?? 'Absolute';
  if (value.toLowerCase() !== 'absolute') throw dwfErrors.invalidXps(document, `${context}.${attribute} must be Absolute, got ${JSON.stringify(value)}`);
  return 'Absolute';
}

function parseTileMode(values: Attributes, document: string, context: string): string | null {
  const value = values.get('TileMode');
  if (value === undefined) return null;
  if (!['none', 'tile', 'flipx', 'flipy', 'flipxy'].includes(value.toLowerCase())) {
    throw dwfErrors.invalidXps(document, `${context}.TileMode is invalid: ${JSON.stringify(value)}`);
  }
  return value;
}

function parseBrushValue(value: string, document: string, resources: ResourceScope[], context?: VisualParseContext): XpsBrush {
  const key = staticResourceKey(value);
  if (key !== null) {
    const found = findResource(resources, key);
    if (found === undefined) throw dwfErrors.invalidXps(document, `unknown brush resource ${JSON.stringify(key)}`);
    if (found.kind !== 'brush') throw dwfErrors.invalidXps(document, `resource ${JSON.stringify(key)} is not a brush`);
    if (found.brush.kind === 'visual' && context !== undefined) {
      const nestedDepth = visualBrushMaxDepth(found.brush);
      if (context.brushDepth + nestedDepth > MAX_XPS_VISUAL_BRUSH_DEPTH) {
        throw dwfErrors.xpsVisualLimitExceeded(context.document, context.options.maxXpsVisuals);
      }
      chargeVisualEntities(found.brush.visuals, context);
    }
    return structuredClone(found.brush);
  }
  if (value.trimStart().startsWith('ContextColor ')) return { kind: 'unsupported', brushType: 'ContextColor' };
  return { kind: 'solid', color: parseColor(value, document), opacity: 1 };
}

function parseSpreadMethod(values: Attributes, document: string, context: string): XpsSpreadMethod {
  const value = (values.get('SpreadMethod') ?? 'Pad').toLowerCase();
  if (value === 'pad' || value === 'reflect' || value === 'repeat') return value;
  throw dwfErrors.invalidXps(document, `${context}.SpreadMethod is invalid: ${JSON.stringify(values.get('SpreadMethod'))}`);
}

function parseMappingMode(values: Attributes, document: string, context: string): XpsMappingMode {
  const value = (values.get('MappingMode') ?? 'Absolute').toLowerCase();
  if (value === 'absolute') return 'absolute';
  if (value === 'relativetoboundingbox') return 'relative';
  throw dwfErrors.invalidXps(document, `${context}.MappingMode is invalid: ${JSON.stringify(values.get('MappingMode'))}`);
}

function parseColorInterpolationMode(values: Attributes, document: string, context: string): XpsColorInterpolationMode {
  const value = (values.get('ColorInterpolationMode') ?? 'SRgbLinearInterpolation').toLowerCase();
  if (value === 'srgblinearinterpolation') return 'srgb';
  if (value === 'scrgblinearinterpolation') return 'scrgb';
  throw dwfErrors.invalidXps(document, `${context}.ColorInterpolationMode is invalid: ${JSON.stringify(values.get('ColorInterpolationMode'))}`);
}

function parseBrushElement(name: string, values: Attributes, document: string, resources: ResourceScope[]): XpsBrush {
  const opacity = parseOptionalOpacity(values, document, name) ?? 1;
  switch (name) {
    case 'SolidColorBrush': {
      const value = requiredAttribute(values, 'Color', document, 'SolidColorBrush');
      if (value.trimStart().startsWith('ContextColor ')) return { kind: 'unsupported', brushType: 'SolidColorBrush.ContextColor' };
      return { kind: 'solid', color: parseColor(value, document), opacity };
    }
    case 'ImageBrush': {
      const transform = parseResourceMatrix(values.get('Transform'), document, name, resources);
      return {
        kind: 'image',
        source: imageSource(requiredAttribute(values, 'ImageSource', document, 'ImageBrush')),
        resourcePart: document,
        normalizedSource: null,
        contentType: null,
        data: new Uint8Array(0),
        imageMetadata: null,
        viewbox: parseRequiredBox(values, 'Viewbox', document, name),
        viewport: parseRequiredBox(values, 'Viewport', document, name),
        viewboxUnits: absoluteUnits(values, 'ViewboxUnits', document, name),
        viewportUnits: absoluteUnits(values, 'ViewportUnits', document, name),
        tileMode: parseTileMode(values, document, name),
        transform,
        opacity,
      };
    }
    case 'LinearGradientBrush': {
      const transform = parseResourceMatrix(values.get('Transform'), document, name, resources);
      return {
        kind: 'linear_gradient',
        startPoint: parsePoint(requiredAttribute(values, 'StartPoint', document, name), document, `${name}.StartPoint`),
        endPoint: parsePoint(requiredAttribute(values, 'EndPoint', document, name), document, `${name}.EndPoint`),
        stops: [],
        spreadMethod: parseSpreadMethod(values, document, name),
        mappingMode: parseMappingMode(values, document, name),
        colorInterpolationMode: parseColorInterpolationMode(values, document, name),
        transform,
        opacity,
      };
    }
    case 'RadialGradientBrush': {
      const transform = parseResourceMatrix(values.get('Transform'), document, name, resources);
      const radiusX = parseRequiredF64(values, 'RadiusX', document, name);
      const radiusY = parseRequiredF64(values, 'RadiusY', document, name);
      if (radiusX < 0 || radiusY < 0) throw dwfErrors.invalidXps(document, `${name} RadiusX and RadiusY must be non-negative`);
      return {
        kind: 'radial_gradient',
        center: parsePoint(requiredAttribute(values, 'Center', document, name), document, `${name}.Center`),
        gradientOrigin: parsePoint(requiredAttribute(values, 'GradientOrigin', document, name), document, `${name}.GradientOrigin`),
        radiusX,
        radiusY,
        stops: [],
        spreadMethod: parseSpreadMethod(values, document, name),
        mappingMode: parseMappingMode(values, document, name),
        colorInterpolationMode: parseColorInterpolationMode(values, document, name),
        transform,
        opacity,
      };
    }
    case 'VisualBrush': {
      const transform = parseResourceMatrix(values.get('Transform'), document, name, resources);
      return {
        kind: 'visual',
        visuals: [],
        viewbox: parseRequiredBox(values, 'Viewbox', document, name),
        viewport: parseRequiredBox(values, 'Viewport', document, name),
        viewboxUnits: absoluteUnits(values, 'ViewboxUnits', document, name),
        viewportUnits: absoluteUnits(values, 'ViewportUnits', document, name),
        tileMode: parseTileMode(values, document, name),
        transform,
        opacity,
      };
    }
    default:
      return { kind: 'unsupported', brushType: name };
  }
}

function parseExplicitSegments(name: string, values: Attributes, document: string): XpsPathSegment[] {
  const stroked = parseOptionalBool(values, 'IsStroked', document, name) ?? true;
  const smoothJoin = parseOptionalBool(values, 'IsSmoothJoin', document, name) ?? false;
  switch (name) {
    case 'PolyLineSegment':
      return parsePoints(requiredAttribute(values, 'Points', document, name), document, 'PolyLineSegment.Points').map((end) => ({
        kind: 'line' as const,
        end,
        stroked,
        smoothJoin,
      }));
    case 'PolyBezierSegment': {
      const points = parsePoints(requiredAttribute(values, 'Points', document, name), document, 'PolyBezierSegment.Points');
      if (points.length % 3 !== 0) throw dwfErrors.invalidXps(document, `PolyBezierSegment requires groups of 3 points, got ${points.length}`);
      const segments: XpsPathSegment[] = [];
      for (let index = 0; index < points.length; index += 3) {
        segments.push({ kind: 'cubic_bezier', control1: points[index], control2: points[index + 1], end: points[index + 2], stroked, smoothJoin });
      }
      return segments;
    }
    case 'PolyQuadraticBezierSegment': {
      const points = parsePoints(requiredAttribute(values, 'Points', document, name), document, 'PolyQuadraticBezierSegment.Points');
      if (points.length % 2 !== 0) throw dwfErrors.invalidXps(document, `PolyQuadraticBezierSegment requires groups of 2 points, got ${points.length}`);
      const segments: XpsPathSegment[] = [];
      for (let index = 0; index < points.length; index += 2) {
        segments.push({ kind: 'quadratic_bezier', control: points[index], end: points[index + 1], stroked, smoothJoin });
      }
      return segments;
    }
    default:
      return [
        {
          kind: 'arc',
          radius: parsePoint(requiredAttribute(values, 'Size', document, name), document, 'ArcSegment.Size'),
          rotationDegrees: parseOptionalF64(values, 'RotationAngle', document, name) ?? 0,
          largeArc: parseOptionalBool(values, 'IsLargeArc', document, name) ?? false,
          sweepClockwise: (values.get('SweepDirection') ?? '').toLowerCase() === 'clockwise',
          end: parsePoint(requiredAttribute(values, 'Point', document, name), document, 'ArcSegment.Point'),
          stroked,
          smoothJoin,
        },
      ];
  }
}

function parseExplicitFigure(values: Attributes, document: string): XpsPathFigure {
  return {
    start: parsePoint(requiredAttribute(values, 'StartPoint', document, 'PathFigure'), document, 'PathFigure.StartPoint'),
    segments: [],
    closed: parseOptionalBool(values, 'IsClosed', document, 'PathFigure') ?? false,
    filled: parseOptionalBool(values, 'IsFilled', document, 'PathFigure') ?? true,
  };
}

/** Builder of one explicit PathGeometry (the element with PathFigure children), shared by pages and resource dictionaries. */
class GeometryAccumulator {
  figure: XpsPathFigure | null = null;

  constructor(
    readonly geometry: XpsPathGeometry,
    private readonly document: string,
    private readonly budget: SegmentBudget,
    private readonly segmentLimit: number
  ) {}

  startFigure(values: Attributes): void {
    if (this.geometry.data !== null) throw dwfErrors.invalidXps(this.document, 'PathGeometry cannot combine Figures with child PathFigure elements');
    if (this.figure !== null) throw dwfErrors.invalidXps(this.document, 'nested PathFigure elements are not allowed');
    this.figure = parseExplicitFigure(values, this.document);
  }

  finishFigure(): void {
    if (this.figure === null) throw dwfErrors.invalidXps(this.document, 'PathFigure closed without matching start');
    this.geometry.figures.push(this.figure);
    this.figure = null;
  }

  segment(name: string, values: Attributes): void {
    const segments = parseExplicitSegments(name, values, this.document);
    if (segments.length > this.budget.remaining) throw dwfErrors.xpsPathSegmentLimitExceeded(this.document, this.segmentLimit);
    this.budget.remaining -= segments.length;
    if (this.figure === null) throw dwfErrors.invalidXps(this.document, `${name} appeared outside PathFigure`);
    this.figure.segments.push(...segments);
  }
}

function newGeometry(values: Attributes, document: string, budget: SegmentBudget, options: ParseOptions, resources: ResourceScope[]): XpsPathGeometry {
  const figures = values.get('Figures');
  const geometry: XpsPathGeometry =
    figures === undefined
      ? { fillRule: parseFillRule(values.get('FillRule')), figures: [], data: null, transform: XPS_IDENTITY }
      : parseAbbreviatedGeometry(figures, document, budget, options.maxXpsPathSegments, false);
  if (values.has('FillRule')) geometry.fillRule = parseFillRule(values.get('FillRule'));
  geometry.transform = parseResourceMatrix(values.get('Transform'), document, 'PathGeometry', resources);
  return geometry;
}

interface VisualParseContext {
  document: string;
  archive: PackageArchive;
  options: ParseOptions;
  budget: SegmentBudget;
  visualCount: { count: number };
  brushDepth: number;
  activeVisualKeys: Set<string>;
}

function entitySegmentCost(entity: XpsEntity): number {
  let segments = entity.geometry.kind === 'path' ? pathGeometrySegmentCount(entity.geometry.geometry) : 0;
  if (entity.clip !== null) segments += pathGeometrySegmentCount(entity.clip);
  for (const clip of entity.clipChain) segments += pathGeometrySegmentCount(clip.geometry);
  for (const brush of [entity.style.fill, entity.style.stroke]) {
    if (brush !== null && brush.kind === 'visual') {
      for (const child of brush.visuals) segments += entitySegmentCost(child);
    }
  }
  return segments;
}

function entityVisualCost(entity: XpsEntity): number {
  let count = 1;
  for (const brush of [entity.style.fill, entity.style.stroke]) {
    if (brush !== null && brush.kind === 'visual') {
      for (const child of brush.visuals) count += entityVisualCost(child);
    }
  }
  return count;
}

function visualBrushMaxDepth(brush: Extract<XpsBrush, { kind: 'visual' }>, seen = 1): number {
  if (seen > MAX_XPS_VISUAL_BRUSH_DEPTH) return seen;
  let maxDepth = 1;
  for (const entity of brush.visuals) {
    for (const childBrush of [entity.style.fill, entity.style.stroke]) {
      if (childBrush !== null && childBrush.kind === 'visual') {
        const sub = 1 + visualBrushMaxDepth(childBrush, seen + 1);
        if (sub > maxDepth) maxDepth = sub;
      }
    }
  }
  return maxDepth;
}

function chargeVisualEntities(entities: readonly XpsEntity[], context: VisualParseContext): void {
  let segmentCost = 0;
  let visualCost = 0;
  for (const entity of entities) {
    segmentCost += entitySegmentCost(entity);
    visualCost += entityVisualCost(entity);
  }
  if (segmentCost > context.budget.remaining) {
    throw dwfErrors.xpsPathSegmentLimitExceeded(context.document, context.options.maxXpsPathSegments);
  }
  if (context.visualCount.count + visualCost > context.options.maxXpsVisuals) {
    throw dwfErrors.xpsVisualLimitExceeded(context.document, context.options.maxXpsVisuals);
  }
  context.budget.remaining -= segmentCost;
  context.visualCount.count += visualCost;
}

class BrushAccumulator {
  contextColor = false;
  visualDepth = 0;
  visualEvents: XmlEvent[] | null = null;
  hasInlineVisual = false;

  constructor(
    readonly element: string,
    readonly target: BrushTarget,
    readonly brush: XpsBrush,
    readonly offset: number,
    private readonly visualRefAttr: string | undefined,
    private readonly scopes: ResourceScope[],
    private readonly context: VisualParseContext
  ) {}

  start(name: string, values: Attributes, parent: string | null, offset: number, empty: boolean): void {
    if (this.visualDepth > 0) {
      this.visualEvents?.push({ type: empty ? 'empty' : 'start', name, attributes: values, position: offset });
      if (!empty) this.visualDepth += 1;
      return;
    }
    if (name === 'MatrixTransform' && parent === `${this.element}.Transform`) {
      if (this.brush.kind === 'image' || this.brush.kind === 'linear_gradient' || this.brush.kind === 'radial_gradient' || this.brush.kind === 'visual') {
        this.brush.transform = parseMatrix(requiredAttribute(values, 'Matrix', this.context.document, 'MatrixTransform'), this.context.document, 'brush MatrixTransform.Matrix');
      }
      return;
    }
    if (name === 'GradientStop' && (this.brush.kind === 'linear_gradient' || this.brush.kind === 'radial_gradient')) {
      if (parent === `${this.element}.GradientStops` || parent === this.element) {
        const colorRaw = requiredAttribute(values, 'Color', this.context.document, 'GradientStop');
        const stopOffset = parseRequiredF64(values, 'Offset', this.context.document, 'GradientStop');
        if (colorRaw.trimStart().startsWith('ContextColor ')) this.contextColor = true;
        else this.brush.stops.push({ color: parseColor(colorRaw, this.context.document), offset: stopOffset });
      }
      return;
    }
    if (name === `${this.element}.Visual` && this.brush.kind === 'visual') {
      if (this.visualRefAttr !== undefined) throw dwfErrors.invalidXps(this.context.document, 'VisualBrush cannot combine Visual attribute with VisualBrush.Visual');
      if (this.hasInlineVisual) throw dwfErrors.invalidXps(this.context.document, 'VisualBrush specifies Visual more than once');
      this.hasInlineVisual = true;
      if (!empty) {
        this.visualDepth = 1;
        this.visualEvents = [];
      }
    }
  }

  end(name: string, offset: number): void {
    if (this.visualDepth > 0) {
      this.visualDepth -= 1;
      if (this.visualDepth > 0) {
        this.visualEvents?.push({ type: 'end', name, position: offset });
      }
    }
  }

  async finish(): Promise<{ brush: XpsBrush; diagnostics: Diagnostic[] }> {
    const diagnostics: Diagnostic[] = [];
    if (this.brush.kind === 'linear_gradient' || this.brush.kind === 'radial_gradient') {
      if (this.contextColor) return { brush: { kind: 'unsupported', brushType: `${this.element}.ContextColor` }, diagnostics };
      if (this.brush.stops.length === 0) throw dwfErrors.invalidXps(this.context.document, `${this.element} requires at least one GradientStop`);
      this.brush.stops.sort((a, b) => a.offset - b.offset);
      return { brush: this.brush, diagnostics };
    }
    if (this.brush.kind === 'visual') {
      if (this.context.brushDepth >= MAX_XPS_VISUAL_BRUSH_DEPTH) {
        throw dwfErrors.xpsVisualLimitExceeded(this.context.document, this.context.options.maxXpsVisuals);
      }
      if (this.visualRefAttr !== undefined) {
        const key = staticResourceKey(this.visualRefAttr);
        if (key === null) throw dwfErrors.invalidXps(this.context.document, `invalid VisualBrush.Visual ${JSON.stringify(this.visualRefAttr)}`);
        if (this.context.activeVisualKeys.has(key)) throw dwfErrors.invalidXps(this.context.document, `cyclic VisualBrush resource ${JSON.stringify(key)}`);
        const found = findResource(this.scopes, key);
        if (found === undefined) throw dwfErrors.invalidXps(this.context.document, `unknown visual resource ${JSON.stringify(key)}`);
        if (found.kind !== 'visual') throw dwfErrors.invalidXps(this.context.document, `resource ${JSON.stringify(key)} is not a visual`);
        let nestedDepth = 1;
        for (const entity of found.entities) {
          for (const childBrush of [entity.style.fill, entity.style.stroke]) {
            if (childBrush !== null && childBrush.kind === 'visual') {
              nestedDepth = Math.max(nestedDepth, 1 + visualBrushMaxDepth(childBrush));
            }
          }
        }
        if (this.context.brushDepth + nestedDepth > MAX_XPS_VISUAL_BRUSH_DEPTH) {
          throw dwfErrors.xpsVisualLimitExceeded(this.context.document, this.context.options.maxXpsVisuals);
        }
        chargeVisualEntities(found.entities, this.context);
        this.brush.visuals = structuredClone(found.entities);
        return { brush: this.brush, diagnostics };
      }
      if (this.visualEvents !== null && this.visualEvents.length > 0) {
        const parsed = await parseVisualSubtreeEvents(this.visualEvents, this.scopes, { ...this.context, brushDepth: this.context.brushDepth + 1 });
        this.brush.visuals = parsed.entities;
        diagnostics.push(...parsed.diagnostics);
        return { brush: this.brush, diagnostics };
      }
      throw dwfErrors.invalidXps(this.context.document, 'VisualBrush requires a Visual attribute or VisualBrush.Visual element');
    }
    return { brush: this.brush, diagnostics };
  }
}

/** Parses the entries of a ResourceDictionary document: keyed brushes, visuals, path geometries and matrix transforms. */
async function parseResourceDictionaryEntries(
  events: XmlEvent[],
  available: ResourceScope,
  context: VisualParseContext
): Promise<ResourceScope> {
  const { document, options, budget } = context;
  const stack: string[] = [];
  const output: ResourceScope = new Map();
  const insert = (key: string, value: ResourceValue): void => {
    if (output.has(key)) throw dwfErrors.invalidXps(document, `duplicate XPS resource key ${JSON.stringify(key)} in one scope`);
    output.set(key, value);
    available.set(key, value);
  };
  let geometryEntry: { key: string; accumulator: GeometryAccumulator; depth: number } | null = null;
  let brushEntry: { key: string; accumulator: BrushAccumulator; depth: number } | null = null;
  let visualEntry: { key: string; events: XmlEvent[]; depth: number } | null = null;

  for (const event of events) {
    if (event.type === 'start' || event.type === 'empty') {
      const { name, attributes: values } = event;
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      if (stack.length === 0) {
        if (name !== 'ResourceDictionary') throw dwfErrors.invalidXps(document, 'resource dictionary has an invalid root');
      } else if (stack.length === 1 && geometryEntry === null && brushEntry === null && visualEntry === null) {
        const key = values.get('Key');
        if (key !== undefined) {
          switch (name) {
            case 'SolidColorBrush':
            case 'ImageBrush':
            case 'LinearGradientBrush':
            case 'RadialGradientBrush':
            case 'VisualBrush': {
              const brush = parseBrushElement(name, values, document, [available]);
              const acc = new BrushAccumulator(name, 'ignored', brush, event.position, values.get('Visual'), [available], context);
              if (event.type === 'empty') {
                const finished = await acc.finish();
                insert(key, { kind: 'brush', brush: finished.brush });
              } else {
                brushEntry = { key, accumulator: acc, depth: stack.length };
              }
              break;
            }
            case 'Canvas':
            case 'Path':
            case 'Glyphs':
              if (event.type === 'empty') {
                const parsed = await parseVisualSubtreeEvents([event], [available], {
                  ...context,
                  activeVisualKeys: new Set([...context.activeVisualKeys, key]),
                });
                insert(key, { kind: 'visual', entities: parsed.entities });
              } else {
                visualEntry = { key, events: [event], depth: stack.length };
              }
              break;
            case 'PathGeometry': {
              const geometry = newGeometry(values, document, budget, options, [available]);
              if (event.type === 'empty') insert(key, { kind: 'geometry', geometry });
              else geometryEntry = { key, accumulator: new GeometryAccumulator(geometry, document, budget, options.maxXpsPathSegments), depth: stack.length };
              break;
            }
            case 'MatrixTransform':
              insert(key, { kind: 'matrix', matrix: parseMatrix(requiredAttribute(values, 'Matrix', document, 'MatrixTransform'), document, 'MatrixTransform.Matrix') });
              break;
            default:
              break;
          }
        }
      } else if (geometryEntry !== null) {
        if (name === 'PathFigure') geometryEntry.accumulator.startFigure(values);
        else if (['PolyLineSegment', 'PolyBezierSegment', 'PolyQuadraticBezierSegment', 'ArcSegment'].includes(name)) geometryEntry.accumulator.segment(name, values);
        else if (name === 'MatrixTransform' && parent === 'PathGeometry.Transform') {
          geometryEntry.accumulator.geometry.transform = parseMatrix(requiredAttribute(values, 'Matrix', document, 'MatrixTransform'), document, 'PathGeometry.Transform');
        }
        if (name === 'PathFigure' && event.type === 'empty') geometryEntry.accumulator.finishFigure();
      } else if (brushEntry !== null) {
        brushEntry.accumulator.start(name, values, parent, event.position, event.type === 'empty');
      } else if (visualEntry !== null) {
        visualEntry.events.push(event);
      }
      if (event.type === 'start') {
        stack.push(name);
        checkDepth(stack.length, document, options);
      }
    } else if (event.type === 'end') {
      if (geometryEntry !== null) {
        if (event.name === 'PathFigure') geometryEntry.accumulator.finishFigure();
        else if (event.name === 'PathGeometry' && stack.length === geometryEntry.depth + 1) {
          if (geometryEntry.accumulator.figure !== null) throw dwfErrors.invalidXps(document, 'PathGeometry resource ended inside PathFigure');
          insert(geometryEntry.key, { kind: 'geometry', geometry: geometryEntry.accumulator.geometry });
          geometryEntry = null;
        }
      } else if (brushEntry !== null) {
        if (stack.length === brushEntry.depth + 1 && event.name === brushEntry.accumulator.element) {
          const finished = await brushEntry.accumulator.finish();
          insert(brushEntry.key, { kind: 'brush', brush: finished.brush });
          brushEntry = null;
        } else {
          brushEntry.accumulator.end(event.name, event.position);
        }
      } else if (visualEntry !== null) {
        visualEntry.events.push(event);
        if (stack.length === visualEntry.depth + 1) {
          const key = visualEntry.key;
          const nextKeys = new Set(context.activeVisualKeys);
          nextKeys.add(key);
          const parsed = await parseVisualSubtreeEvents(visualEntry.events, [available], { ...context, activeVisualKeys: nextKeys });
          insert(key, { kind: 'visual', entities: parsed.entities });
          visualEntry = null;
        }
      }
      popElement(stack, event.name, document);
    } else if (event.type === 'doctype') {
      throw doctypeError(document);
    }
  }
  if (stack.length > 0) throw dwfErrors.invalidXps(document, 'ResourceDictionary XML is incomplete');
  return output;
}

// --- FixedPage ---

interface CanvasState {
  id: number;
  transform: XpsMatrix;
  opacity: number;
  groupName: string | null;
  name: string | null;
  clip: XpsPathGeometry | null;
  resourceScope: ResourceScope;
}

interface PathBuilder {
  startOffset: number;
  entity: Omit<XpsEntity, 'geometry'>;
  geometry: XpsPathGeometry | null;
  inheritedClips: XpsClip[];
}

interface GlyphBuilder {
  startOffset: number;
  entity: XpsEntity;
  inheritedClips: XpsClip[];
}

type GeometryTarget = 'canvas_clip' | 'path_clip' | 'path_data' | 'glyph_clip';
type BrushTarget = 'path_fill' | 'path_stroke' | 'glyph_fill' | 'ignored';

interface SubtreeParserOptions {
  inheritedScopes: ResourceScope[];
  budget: SegmentBudget;
  visualCount: { count: number };
  brushDepth: number;
  activeVisualKeys: Set<string>;
}

async function parseFixedPage(xml: Uint8Array, document: string, archive: PackageArchive, options: ParseOptions): Promise<XpsPage> {
  const events = xmlEventsOf(xml, document, options);
  const parser = new FixedPageParser(document, archive, options);
  await drivePageEvents(events, parser, document, options);
  return parser.finish();
}

async function parseVisualSubtreeEvents(
  events: XmlEvent[],
  inheritedScopes: ResourceScope[],
  context: VisualParseContext
): Promise<{ entities: XpsEntity[]; diagnostics: Diagnostic[] }> {
  const parser = new FixedPageParser(context.document, context.archive, context.options, {
    inheritedScopes,
    budget: context.budget,
    visualCount: context.visualCount,
    brushDepth: context.brushDepth,
    activeVisualKeys: context.activeVisualKeys,
  });
  await drivePageEvents(events, parser, context.document, context.options);
  return parser.finishVisualSubtree();
}

async function drivePageEvents(events: XmlEvent[], parser: FixedPageParser, document: string, options: ParseOptions): Promise<void> {
  const stack: string[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'start': {
        await parser.start(event.name, event.attributes, stack, event.position, false);
        stack.push(event.name);
        checkDepth(stack.length, document, options);
        break;
      }
      case 'empty': {
        await parser.start(event.name, event.attributes, stack, event.position, true);
        await parser.finishEmpty(event.name);
        break;
      }
      case 'end': {
        await parser.end(event.name, event.position);
        const open = stack.pop();
        if (open === undefined) throw dwfErrors.invalidXml(document, `unexpected closing element ${JSON.stringify(event.name)}`);
        if (open !== event.name) throw dwfErrors.invalidXml(document, `closing element ${JSON.stringify(event.name)} does not match ${JSON.stringify(open)}`);
        break;
      }
      case 'doctype':
        throw doctypeError(document);
      default:
        break;
    }
  }
  if (stack.length > 0) throw dwfErrors.invalidXps(document, 'physical EOF occurred before all elements closed');
}

class FixedPageParser {
  private readonly visualSubtree: boolean;
  private rootSeen: boolean;
  private page: XpsPage | null = null;
  private readonly subtreeEntities: XpsEntity[] = [];
  private readonly subDiagnostics: Diagnostic[] = [];
  private readonly canvas: CanvasState[] = [];
  private readonly inheritedScopes: ResourceScope[];
  private pageScope: ResourceScope = new Map();
  private path: PathBuilder | null = null;
  private glyph: GlyphBuilder | null = null;
  private explicitGeometry: { target: GeometryTarget; accumulator: GeometryAccumulator } | null = null;
  private brush: BrushAccumulator | null = null;
  private nextCanvasId = 0;
  private readonly budget: SegmentBudget;
  private readonly visualCount: { count: number };
  private readonly brushDepth: number;
  private readonly activeVisualKeys: Set<string>;
  private dictionaryDepth = 0;
  private dictionaryEvents: XmlEvent[] | null = null;
  private dictionaryStartScope: ResourceScope | null = null;
  private remoteParts: string[] = [];

  constructor(
    private readonly document: string,
    private readonly archive: PackageArchive,
    private readonly options: ParseOptions,
    subtree?: SubtreeParserOptions
  ) {
    this.visualSubtree = subtree !== undefined;
    this.rootSeen = this.visualSubtree;
    this.inheritedScopes = subtree?.inheritedScopes ?? [];
    this.budget = subtree?.budget ?? { remaining: options.maxXpsPathSegments };
    this.visualCount = subtree?.visualCount ?? { count: 0 };
    this.brushDepth = subtree?.brushDepth ?? 0;
    this.activeVisualKeys = subtree?.activeVisualKeys ?? new Set();
  }

  private scopes(): ResourceScope[] {
    return [...this.inheritedScopes, this.pageScope, ...this.canvas.map((canvas) => canvas.resourceScope)];
  }

  private visualContext(): VisualParseContext {
    return {
      document: this.document,
      archive: this.archive,
      options: this.options,
      budget: this.budget,
      visualCount: this.visualCount,
      brushDepth: this.brushDepth,
      activeVisualKeys: this.activeVisualKeys,
    };
  }

  private invalid(context: string): DwfError {
    return dwfErrors.invalidXps(this.document, context);
  }

  async start(name: string, values: Attributes, stack: string[], offset: number, empty: boolean): Promise<void> {
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    if (stack.length === 0) {
      if (!this.visualSubtree && name !== 'FixedPage') throw this.invalid(`element ${name} appeared outside FixedPage`);
      if (this.visualSubtree && name !== 'Canvas' && name !== 'Path' && name !== 'Glyphs') {
        throw this.invalid(`VisualBrush root must be Canvas, Path, or Glyphs, got ${name}`);
      }
    }
    if (name === 'FixedPage') {
      if (this.visualSubtree || this.rootSeen || stack.length > 0) throw this.invalid('FixedPage must be the unique root');
      this.rootSeen = true;
      const width = parseRequiredF64(values, 'Width', this.document, 'FixedPage');
      const height = parseRequiredF64(values, 'Height', this.document, 'FixedPage');
      if (width <= 0 || height <= 0) throw this.invalid('FixedPage Width and Height must be positive');
      this.page = {
        partName: this.document,
        name: values.get('Name') ?? pageName(this.document),
        language: values.get('lang') ?? null,
        width,
        height,
        contentBox: parseOptionalBox(values, 'ContentBox', this.document, name),
        bleedBox: parseOptionalBox(values, 'BleedBox', this.document, name),
        resourceDictionaries: [],
        relationships: [],
        entities: [],
        diagnostics: [],
      };
      return;
    }
    if (!this.rootSeen) throw this.invalid(`element ${name} appeared before FixedPage`);

    if (name === 'ResourceDictionary' && this.dictionaryDepth === 0) {
      if (parent !== 'FixedPage.Resources' && parent !== 'Canvas.Resources') {
        throw this.invalid('ResourceDictionary must be the value of FixedPage.Resources or Canvas.Resources');
      }
      if (this.visualSubtree && parent !== 'Canvas.Resources') {
        throw this.invalid('ResourceDictionary in VisualBrush must be the value of Canvas.Resources');
      }
      this.dictionaryStartScope = parent === 'Canvas.Resources' && this.canvas.length > 0 ? this.canvas[this.canvas.length - 1].resourceScope : this.pageScope;
      if (empty) {
        await this.finishDictionary([{ type: 'empty', name, attributes: values, position: offset }]);
      } else {
        this.dictionaryDepth = 1;
        this.dictionaryEvents = [{ type: 'start', name, attributes: values, position: offset }];
      }
      return;
    }
    if (this.dictionaryDepth > 0) {
      this.dictionaryEvents?.push({ type: empty ? 'empty' : 'start', name, attributes: values, position: offset });
      if (!empty) this.dictionaryDepth += 1;
      return;
    }

    if (this.brush !== null) {
      this.brush.start(name, values, parent, offset, empty);
      return;
    }

    switch (name) {
      case 'Canvas': {
        const parentState = this.currentCanvas();
        const localTransform = this.transformAttribute(values);
        const transform = composeXpsMatrix(parentState.transform, localTransform);
        const opacity = parseOptionalOpacity(values, this.document, 'Canvas') ?? 1;
        const clip = values.has('Clip') ? this.geometryValue(values.get('Clip') as string) : null;
        const groupName = values.get('Name') ?? values.get('AutomationProperties.Name') ?? null;
        const id = this.nextCanvasId;
        this.nextCanvasId += 1;
        this.canvas.push({ id, transform, opacity, groupName, name: groupName ?? parentState.name, clip, resourceScope: new Map() });
        break;
      }
      case 'Path':
        this.beginPath(values, offset);
        break;
      case 'Glyphs':
        this.beginGlyph(values, offset);
        break;
      case 'PathGeometry':
        if (this.path !== null || this.glyph !== null || this.canvas.length > 0) this.beginPathGeometry(values, parent, empty);
        break;
      case 'PathFigure':
        if (this.explicitGeometry !== null) this.explicitGeometry.accumulator.startFigure(values);
        break;
      case 'PolyLineSegment':
      case 'PolyBezierSegment':
      case 'PolyQuadraticBezierSegment':
      case 'ArcSegment':
        if (this.explicitGeometry !== null) this.explicitGeometry.accumulator.segment(name, values);
        break;
      case 'SolidColorBrush':
      case 'ImageBrush':
      case 'LinearGradientBrush':
      case 'RadialGradientBrush':
      case 'VisualBrush':
        this.visualBrush(name, values, parent, offset);
        break;
      case 'MatrixTransform':
        this.propertyTransform(values, parent);
        break;
      default:
        break;
    }
    if (empty && name === 'Canvas') this.canvas.pop();
  }

  private availableScopes(): ResourceScope {
    const available: ResourceScope = new Map();
    for (const active of this.scopes()) for (const [key, value] of active) available.set(key, value);
    return available;
  }

  private mergeDictionary(entries: ResourceScope): void {
    const scope = this.dictionaryStartScope ?? this.pageScope;
    for (const [key, value] of entries) {
      if (scope.has(key)) throw this.invalid(`duplicate XPS resource key ${JSON.stringify(key)} in one scope`);
      scope.set(key, value);
    }
    if (this.page !== null) this.page.resourceDictionaries = [...this.remoteParts];
    this.dictionaryEvents = null;
    this.dictionaryDepth = 0;
  }

  /** A dictionary written inside the page: it has no Source. */
  private async finishInlineDictionary(events: XmlEvent[]): Promise<void> {
    const first = events[0];
    if ((first.type === 'start' || first.type === 'empty') && first.attributes.has('Source')) {
      throw this.invalid('ResourceDictionary Source cannot be combined with child resources');
    }
    const entries = await parseResourceDictionaryEntries(events, this.availableScopes(), this.visualContext());
    this.mergeDictionary(entries);
  }

  /** An empty dictionary element: a remote part when it names a Source. */
  private async finishDictionary(events: XmlEvent[]): Promise<void> {
    const first = events[0];
    const source = first.type === 'empty' ? first.attributes.get('Source') : undefined;
    if (source === undefined) {
      await this.finishInlineDictionary(events);
      return;
    }
    const remotePart = resolveInternalTarget(this.document, source);
    requirePart(this.archive, this.document, source, remotePart);
    const remoteXml = await this.archive.readEntry(remotePart, this.options.maxXmlSize);
    const remoteEvents = xmlEventsOf(remoteXml, remotePart, this.options);
    const rootEvent = remoteEvents[0];
    if (rootEvent && (rootEvent.type === 'start' || rootEvent.type === 'empty') && rootEvent.attributes.has('Source')) {
      throw dwfErrors.invalidXps(remotePart, 'a remote ResourceDictionary cannot reference another remote dictionary');
    }
    const entries = await parseResourceDictionaryEntries(remoteEvents, new Map(), { ...this.visualContext(), document: remotePart });
    if (!this.remoteParts.includes(remotePart)) this.remoteParts.push(remotePart);
    this.mergeDictionary(entries);
  }

  async finishEmpty(name: string): Promise<void> {
    if (name === 'ResourceDictionary' || this.dictionaryDepth > 0) return;
    if (this.brush !== null) {
      if (this.brush.element === name && this.brush.visualDepth === 0) await this.finishBrush();
      return;
    }
    switch (name) {
      case 'Path':
        this.finishPath(0);
        break;
      case 'Glyphs':
        this.finishGlyph(0);
        break;
      case 'PathFigure':
        this.explicitGeometry?.accumulator.finishFigure();
        break;
      default:
        break;
    }
  }

  async end(name: string, endOffset: number): Promise<void> {
    if (this.dictionaryDepth > 0) {
      this.dictionaryEvents?.push({ type: 'end', name, position: endOffset });
      this.dictionaryDepth -= 1;
      if (this.dictionaryDepth === 0 && name === 'ResourceDictionary') {
        await this.finishInlineDictionary(this.dictionaryEvents as XmlEvent[]);
      }
      return;
    }
    if (this.brush !== null) {
      if (this.brush.element === name && this.brush.visualDepth === 0) {
        await this.finishBrush();
      } else {
        this.brush.end(name, endOffset);
      }
      return;
    }
    switch (name) {
      case 'Path':
        this.finishPath(endOffset);
        break;
      case 'Glyphs':
        this.finishGlyph(endOffset);
        break;
      case 'PathFigure':
        this.explicitGeometry?.accumulator.finishFigure();
        break;
      case 'PathGeometry':
        this.finishExplicitGeometry();
        break;
      case 'Canvas':
        if (this.canvas.pop() === undefined) throw this.invalid('Canvas closed without matching start');
        break;
      default:
        break;
    }
  }

  finish(): XpsPage {
    if (!this.rootSeen || this.page === null) throw this.invalid('FixedPage root is missing');
    if (this.path !== null || this.glyph !== null || this.explicitGeometry !== null || this.brush !== null || this.canvas.length > 0) {
      throw this.invalid('FixedPage ended with an incomplete visual');
    }
    return this.page;
  }

  finishVisualSubtree(): { entities: XpsEntity[]; diagnostics: Diagnostic[] } {
    if (this.path !== null || this.glyph !== null || this.explicitGeometry !== null || this.brush !== null || this.canvas.length > 0) {
      throw this.invalid('VisualBrush ended with an incomplete visual');
    }
    return { entities: this.subtreeEntities, diagnostics: this.subDiagnostics };
  }

  private currentCanvas(): CanvasState {
    return this.canvas[this.canvas.length - 1] ?? { id: -1, transform: XPS_IDENTITY, opacity: 1, groupName: null, name: null, clip: null, resourceScope: new Map() };
  }

  private canvasClipChain(): XpsClip[] {
    return this.canvas.filter((canvas) => canvas.clip !== null).map((canvas) => ({ geometry: canvas.clip as XpsPathGeometry, transform: canvas.transform }));
  }

  private canvasGroupChain(): XpsCanvasGroup[] {
    return this.canvas.map((canvas) => ({ id: canvas.id, name: canvas.groupName, opacity: canvas.opacity, transform: canvas.transform, clip: canvas.clip }));
  }

  private beginPath(values: Attributes, offset: number): void {
    if (this.path !== null || this.glyph !== null) throw this.invalid('nested Path/Glyphs visuals are not allowed');
    const canvas = this.currentCanvas();
    const inheritedClips = this.canvasClipChain();
    const canvasGroups = this.canvasGroupChain();
    const localTransform = this.transformAttribute(values);
    const style = parseStyle(values, this.document, this.scopes(), this.visualContext());
    this.warnUnsupportedBrushes(style, offset);
    const geometry = values.has('Data') ? this.geometryValue(values.get('Data') as string) : null;
    const clip = values.has('Clip') ? this.geometryValue(values.get('Clip') as string) : null;
    this.path = {
      startOffset: offset,
      inheritedClips,
      geometry,
      entity: {
        name: values.get('Name') ?? null,
        canvasName: canvas.name,
        navigateUri: values.get('NavigateUri') ?? null,
        transform: composeXpsMatrix(canvas.transform, localTransform),
        clip,
        clipChain: [],
        canvasGroups,
        style,
        source: { offset, length: 0, element: 'Path' },
        attributes: new Map(values),
      },
    };
  }

  private finishPath(endOffset: number): void {
    const builder = this.path;
    if (builder === null) throw this.invalid('Path closed without matching start');
    this.path = null;
    if (builder.geometry === null) throw this.invalid('Path has no Data geometry');
    const clipChain = [...builder.inheritedClips];
    if (builder.entity.clip !== null) clipChain.push({ geometry: builder.entity.clip, transform: builder.entity.transform });
    this.pushEntity({
      ...builder.entity,
      clipChain,
      geometry: { kind: 'path', geometry: builder.geometry },
      source: { offset: builder.startOffset, length: Math.max(0, endOffset - builder.startOffset), element: 'Path' },
    });
  }

  private beginGlyph(values: Attributes, offset: number): void {
    if (this.path !== null || this.glyph !== null) throw this.invalid('nested Path/Glyphs visuals are not allowed');
    const canvas = this.currentCanvas();
    const inheritedClips = this.canvasClipChain();
    const canvasGroups = this.canvasGroupChain();
    const localTransform = this.transformAttribute(values);
    const style = parseStyle(values, this.document, this.scopes(), this.visualContext());
    this.warnUnsupportedBrushes(style, offset);
    const rawString = values.get('UnicodeString');
    const unicodeString = rawString === undefined ? '' : rawString.startsWith('{}') ? rawString.slice(2) : rawString;
    const glyphs: XpsGlyphs = {
      unicodeString,
      origin: { x: parseRequiredF64(values, 'OriginX', this.document, 'Glyphs'), y: parseRequiredF64(values, 'OriginY', this.document, 'Glyphs') },
      fontUri: requiredAttribute(values, 'FontUri', this.document, 'Glyphs'),
      fontResourcePart: this.document,
      normalizedFontUri: null,
      fontRenderingEmSize: parseRequiredF64(values, 'FontRenderingEmSize', this.document, 'Glyphs'),
      indices: values.get('Indices') ?? null,
      styleSimulations: values.get('StyleSimulations') ?? null,
      bidiLevel: parseOptionalUnsigned(values, 'BidiLevel', this.document, 'Glyphs'),
      sideways: parseOptionalBool(values, 'IsSideways', this.document, 'Glyphs') ?? false,
      fontPart: null,
      fontContentType: null,
      fontObfuscated: false,
      outline: null,
    };
    if (glyphs.fontRenderingEmSize <= 0) throw this.invalid('Glyphs.FontRenderingEmSize must be positive');
    const specError = validateGlyphSpec(glyphs);
    if (specError !== null) throw this.invalid(specError);
    const clip = values.has('Clip') ? this.geometryValue(values.get('Clip') as string) : null;
    this.glyph = {
      startOffset: offset,
      inheritedClips,
      entity: {
        name: values.get('Name') ?? null,
        canvasName: canvas.name,
        navigateUri: values.get('NavigateUri') ?? null,
        transform: composeXpsMatrix(canvas.transform, localTransform),
        clip,
        clipChain: [],
        canvasGroups,
        style,
        geometry: { kind: 'glyphs', glyphs },
        source: { offset, length: 0, element: 'Glyphs' },
        attributes: new Map(values),
      },
    };
  }

  private finishGlyph(endOffset: number): void {
    const builder = this.glyph;
    if (builder === null) throw this.invalid('Glyphs closed without matching start');
    this.glyph = null;
    const clipChain = [...builder.inheritedClips];
    if (builder.entity.clip !== null) clipChain.push({ geometry: builder.entity.clip, transform: builder.entity.transform });
    builder.entity.clipChain = clipChain;
    builder.entity.source.length = Math.max(0, endOffset - builder.startOffset);
    this.pushEntity(builder.entity);
  }

  private beginPathGeometry(values: Attributes, parent: string | null, empty: boolean): void {
    if (this.explicitGeometry !== null) throw this.invalid('nested PathGeometry elements are not allowed');
    let target: GeometryTarget;
    if (parent === 'Canvas.Clip' && this.canvas.length > 0) target = 'canvas_clip';
    else if (parent === 'Path.Clip' && this.path !== null) target = 'path_clip';
    else if (parent === 'Glyphs.Clip' && this.glyph !== null) target = 'glyph_clip';
    else if (parent === 'Path.Data' && this.path !== null) target = 'path_data';
    else if (this.path !== null) target = 'path_data';
    else return;
    const geometry = newGeometry(values, this.document, this.budget, this.options, this.scopes());
    if (empty) this.applyGeometry(target, geometry);
    else this.explicitGeometry = { target, accumulator: new GeometryAccumulator(geometry, this.document, this.budget, this.options.maxXpsPathSegments) };
  }

  private finishExplicitGeometry(): void {
    const builder = this.explicitGeometry;
    if (builder === null) return;
    this.explicitGeometry = null;
    if (builder.accumulator.figure !== null) throw this.invalid('PathGeometry ended inside PathFigure');
    this.applyGeometry(builder.target, builder.accumulator.geometry);
  }

  private applyGeometry(target: GeometryTarget, geometry: XpsPathGeometry): void {
    switch (target) {
      case 'canvas_clip': {
        const canvas = this.canvas[this.canvas.length - 1];
        if (canvas === undefined) throw this.invalid('Canvas.Clip has no Canvas');
        if (canvas.clip !== null) throw this.invalid('Canvas specifies Clip more than once');
        canvas.clip = geometry;
        break;
      }
      case 'path_clip':
        if (this.path === null) throw this.invalid('Path.Clip has no Path');
        if (this.path.entity.clip !== null) throw this.invalid('Path specifies Clip more than once');
        this.path.entity.clip = geometry;
        break;
      case 'path_data':
        if (this.path === null) throw this.invalid('Path.Data has no Path');
        if (this.path.geometry !== null) throw this.invalid('Path specifies Data more than once');
        this.path.geometry = geometry;
        break;
      case 'glyph_clip':
        if (this.glyph === null) throw this.invalid('Glyphs.Clip has no Glyphs');
        if (this.glyph.entity.clip !== null) throw this.invalid('Glyphs specifies Clip more than once');
        this.glyph.entity.clip = geometry;
        break;
    }
  }

  private visualBrush(name: string, values: Attributes, parent: string | null, offset: number): void {
    let target: BrushTarget;
    switch (parent) {
      case 'Path.Fill':
        target = this.path !== null ? 'path_fill' : 'ignored';
        break;
      case 'Path.Stroke':
        target = this.path !== null ? 'path_stroke' : 'ignored';
        break;
      case 'Glyphs.Fill':
        target = this.glyph !== null ? 'glyph_fill' : 'ignored';
        break;
      default:
        target = 'ignored';
    }
    const scopes = this.scopes();
    const brush = parseBrushElement(name, values, this.document, scopes);
    this.brush = new BrushAccumulator(name, target, brush, offset, values.get('Visual'), scopes, this.visualContext());
  }

  private async finishBrush(): Promise<void> {
    const accumulator = this.brush;
    if (accumulator === null) return;
    this.brush = null;
    const finished = await accumulator.finish();
    for (const diagnostic of finished.diagnostics) this.pushDiagnostic(diagnostic);
    if (accumulator.target === 'ignored') return;
    const brush = finished.brush;
    if (brush.kind === 'unsupported') {
      this.warning('unsupported_xps_brush', `${brush.brushType} is retained in raw data but has no resolved solid preview`, accumulator.offset);
    }
    const style = accumulator.target === 'glyph_fill' ? (this.glyph as GlyphBuilder).entity.style : (this.path as PathBuilder).entity.style;
    if (accumulator.target === 'path_stroke') style.stroke = brush;
    else style.fill = brush;
  }

  private propertyTransform(values: Attributes, parent: string | null): void {
    if (parent === 'Path.RenderTransform' && this.path !== null) {
      const local = parseMatrix(requiredAttribute(values, 'Matrix', this.document, 'MatrixTransform'), this.document, 'Path.RenderTransform');
      this.path.entity.transform = composeXpsMatrix(this.currentCanvas().transform, local);
    } else if (parent === 'Glyphs.RenderTransform' && this.glyph !== null) {
      const local = parseMatrix(requiredAttribute(values, 'Matrix', this.document, 'MatrixTransform'), this.document, 'Glyphs.RenderTransform');
      this.glyph.entity.transform = composeXpsMatrix(this.currentCanvas().transform, local);
    } else if (parent === 'Canvas.RenderTransform' && this.canvas.length > 0) {
      const canvas = this.canvas[this.canvas.length - 1];
      const local = parseMatrix(requiredAttribute(values, 'Matrix', this.document, 'MatrixTransform'), this.document, 'Canvas.RenderTransform');
      const parentTransform = this.canvas.length > 1 ? this.canvas[this.canvas.length - 2].transform : XPS_IDENTITY;
      canvas.transform = composeXpsMatrix(parentTransform, local);
    }
  }

  private transformAttribute(values: Attributes): XpsMatrix {
    const value = values.get('RenderTransform');
    if (value === undefined) return XPS_IDENTITY;
    const key = staticResourceKey(value);
    if (key !== null) {
      const found = findResource(this.scopes(), key);
      if (found === undefined) throw this.invalid(`unknown MatrixTransform resource ${JSON.stringify(key)}`);
      if (found.kind !== 'matrix') throw this.invalid(`resource ${JSON.stringify(key)} is not a MatrixTransform`);
      return found.matrix;
    }
    return parseMatrix(value, this.document, 'RenderTransform');
  }

  private geometryValue(value: string): XpsPathGeometry {
    const key = staticResourceKey(value);
    if (key !== null) {
      const found = findResource(this.scopes(), key);
      if (found === undefined) throw this.invalid(`unknown PathGeometry resource ${JSON.stringify(key)}`);
      if (found.kind !== 'geometry') throw this.invalid(`resource ${JSON.stringify(key)} is not PathGeometry`);
      this.chargeSegments(pathGeometrySegmentCount(found.geometry));
      return structuredClone(found.geometry);
    }
    return parseAbbreviatedGeometry(value, this.document, this.budget, this.options.maxXpsPathSegments, true);
  }

  private chargeSegments(count: number): void {
    if (count > this.budget.remaining) throw dwfErrors.xpsPathSegmentLimitExceeded(this.document, this.options.maxXpsPathSegments);
    this.budget.remaining -= count;
  }

  private warnUnsupportedBrushes(style: XpsStyle, offset: number): void {
    for (const brush of [style.fill, style.stroke]) {
      if (brush !== null && brush.kind === 'unsupported') {
        this.warning('unsupported_xps_brush', `${brush.brushType} is retained in raw data but has no resolved solid preview`, offset);
      }
    }
  }

  private pushEntity(entity: XpsEntity): void {
    if (this.visualCount.count >= this.options.maxXpsVisuals) throw dwfErrors.xpsVisualLimitExceeded(this.document, this.options.maxXpsVisuals);
    this.visualCount.count += 1;
    if (this.page !== null) this.page.entities.push(entity);
    else this.subtreeEntities.push(entity);
  }

  private pushDiagnostic(diagnostic: Diagnostic): void {
    if (this.page !== null) this.page.diagnostics.push(diagnostic);
    else this.subDiagnostics.push(diagnostic);
  }

  private warning(code: string, message: string, offset: number): void {
    const sectionName = this.page?.name ?? pageName(this.document);
    this.pushDiagnostic({
      code,
      severity: 'warning',
      message,
      action: 'preserved_raw',
      section: sectionName,
      resource: this.document,
      offset,
      details: new Map(),
    });
  }
}

function parseStyle(values: Attributes, document: string, resources: ResourceScope[], context?: VisualParseContext): XpsStyle {
  const strokeThickness = parseOptionalF64(values, 'StrokeThickness', document, 'Path') ?? 1;
  if (strokeThickness < 0) throw dwfErrors.invalidXps(document, 'Path.StrokeThickness must be non-negative');
  const dashValue = values.get('StrokeDashArray');
  const strokeDashArray = dashValue === undefined ? [] : parseNumbers(dashValue, document, 'Path.StrokeDashArray');
  if (strokeDashArray.some((value) => value < 0)) throw dwfErrors.invalidXps(document, 'Path.StrokeDashArray values must be non-negative');
  const style = defaultXpsStyle();
  return {
    ...style,
    fill: values.has('Fill') ? parseBrushValue(values.get('Fill') as string, document, resources, context) : null,
    stroke: values.has('Stroke') ? parseBrushValue(values.get('Stroke') as string, document, resources, context) : null,
    strokeThickness,
    strokeDashArray,
    strokeDashOffset: parseOptionalF64(values, 'StrokeDashOffset', document, 'Path') ?? 0,
    strokeStartLineCap: values.get('StrokeStartLineCap') ?? null,
    strokeEndLineCap: values.get('StrokeEndLineCap') ?? null,
    strokeDashCap: values.get('StrokeDashCap') ?? null,
    strokeLineJoin: values.get('StrokeLineJoin') ?? null,
    strokeMiterLimit: parseOptionalF64(values, 'StrokeMiterLimit', document, 'Path'),
    opacity: parseOptionalOpacity(values, document, 'visual') ?? 1,
  };
}

// --- hydration (fonts and images) ---

interface PreparedFontResource {
  data: Buffer | string;
  contentType: string | null;
  obfuscated: boolean;
}

async function hydratePageResources(
  page: XpsPage,
  archive: PackageArchive,
  contentTypes: OpcContentType[],
  options: ParseOptions,
  diagnostics: Diagnostic[],
  fontCache: Map<string, PreparedFontResource>,
  resolveGlyphOutlines: boolean
): Promise<void> {
  const pagePart = page.partName;
  for (const dictionary of page.resourceDictionaries) warnIfUnrelated(diagnostics, pagePart, dictionary, page.relationships, 'remote resource dictionary');
  const outlineBudget: SegmentBudget = { remaining: options.maxXpsPathSegments };
  await hydrateEntityList(page.entities, page, archive, contentTypes, options, diagnostics, fontCache, resolveGlyphOutlines, outlineBudget, 0);
}

async function hydrateEntityList(
  entities: XpsEntity[],
  page: XpsPage,
  archive: PackageArchive,
  contentTypes: OpcContentType[],
  options: ParseOptions,
  diagnostics: Diagnostic[],
  fontCache: Map<string, PreparedFontResource>,
  resolveGlyphOutlines: boolean,
  outlineBudget: SegmentBudget,
  depth: number
): Promise<void> {
  if (depth > MAX_XPS_VISUAL_BRUSH_DEPTH) throw dwfErrors.xpsVisualLimitExceeded(page.partName, options.maxXpsVisuals);
  const pagePart = page.partName;
  for (const entity of entities) {
    if (entity.geometry.kind === 'glyphs') {
      const glyphs = entity.geometry.glyphs;
      const normalized = resolveInternalTarget(glyphs.fontResourcePart, glyphs.fontUri);
      if (archive.contains(normalized)) {
        warnIfUnrelated(diagnostics, pagePart, normalized, page.relationships, 'font');
        const contentType = contentTypeFor(normalized, contentTypes);
        glyphs.fontPart = normalized;
        glyphs.fontContentType = contentType;
        glyphs.fontObfuscated = isObfuscatedFont(contentType);
        if (resolveGlyphOutlines) {
          if (!fontCache.has(normalized)) {
            const bytes = await archive.readEntry(normalized, options.maxEntrySize);
            let data: Buffer | string;
            try {
              data = prepareFontData(bytes, normalized, contentType);
            } catch (error) {
              if (!(error instanceof GlyphOutlineError)) throw error;
              data = error.message;
            }
            fontCache.set(normalized, { data, contentType, obfuscated: isObfuscatedFont(contentType) });
          }
          const font = fontCache.get(normalized) as PreparedFontResource;
          glyphs.fontContentType = font.contentType;
          glyphs.fontObfuscated = font.obfuscated;
          if (typeof font.data === 'string') {
            pushGlyphOutlineWarning(diagnostics, page, entity, normalized, font.data);
          } else {
            try {
              const outline = buildGlyphOutline(glyphs, font.data);
              const segmentCount = pathGeometrySegmentCount(outline);
              if (segmentCount > outlineBudget.remaining) throw dwfErrors.xpsPathSegmentLimitExceeded(pagePart, options.maxXpsPathSegments);
              outlineBudget.remaining -= segmentCount;
              glyphs.outline = outline;
            } catch (error) {
              if (!(error instanceof GlyphOutlineError)) throw error;
              pushGlyphOutlineWarning(diagnostics, page, entity, normalized, error.message);
            }
          }
        }
        glyphs.normalizedFontUri = normalized;
      } else {
        diagnostics.push(resourceWarning(pagePart, page.name, entity, 'missing_xps_font', `font part ${JSON.stringify(glyphs.fontUri)} is missing`));
      }
    }
    for (const brush of [entity.style.fill, entity.style.stroke]) {
      if (brush === null) continue;
      if (brush.kind === 'image') await hydrateImageBrush(brush, archive, contentTypes, options, diagnostics, page);
      else if (brush.kind === 'visual') {
        await hydrateEntityList(brush.visuals, page, archive, contentTypes, options, diagnostics, fontCache, resolveGlyphOutlines, outlineBudget, depth + 1);
      }
    }
  }
}

async function hydrateImageBrush(
  brush: Extract<XpsBrush, { kind: 'image' }>,
  archive: PackageArchive,
  contentTypes: OpcContentType[],
  options: ParseOptions,
  diagnostics: Diagnostic[],
  page: XpsPage
): Promise<void> {
  const normalized = resolveInternalTarget(brush.resourcePart, brush.source);
  requirePart(archive, brush.resourcePart, brush.source, normalized);
  const bytes = await archive.readEntry(normalized, options.maxEntrySize);
  brush.imageMetadata = await imageMetadata(bytes);
  brush.contentType = contentTypeFor(normalized, contentTypes);
  brush.normalizedSource = normalized;
  brush.data = bytes;
  warnIfUnrelated(diagnostics, page.partName, normalized, page.relationships, 'image');
}

/** The pixel size and density of a PNG, JPEG or other picture the image library reads; null when it reads none. */
async function imageMetadata(bytes: Uint8Array): Promise<{ pixelWidth: number; pixelHeight: number; dpiX: number; dpiY: number } | null> {
  try {
    const meta = await sharp(Buffer.from(bytes), { limitInputPixels: 268_402_689 }).metadata();
    if (!meta.width || !meta.height) return null;
    const density = meta.density && meta.density > 0 ? meta.density : 96;
    return { pixelWidth: meta.width, pixelHeight: meta.height, dpiX: density, dpiY: density };
  } catch {
    return null;
  }
}

function pushGlyphOutlineWarning(diagnostics: Diagnostic[], page: XpsPage, entity: XpsEntity, fontPart: string, error: string): void {
  const message = `packaged font ${JSON.stringify(fontPart)} could not produce glyph outlines: ${error}`;
  if (diagnostics.some((diagnostic) => diagnostic.code === 'xps_glyph_outline_failed' && diagnostic.resource === page.partName && diagnostic.message === message)) {
    return;
  }
  const diagnostic = resourceWarning(page.partName, page.name, entity, 'xps_glyph_outline_failed', message);
  diagnostic.action = 'rendered_unicode_fallback';
  diagnostics.push(diagnostic);
}

function resourceWarning(pagePart: string, pageName: string, entity: XpsEntity, code: string, message: string): Diagnostic {
  return { code, severity: 'warning', message, action: 'preserved_reference', section: pageName, resource: pagePart, offset: entity.source.offset, details: new Map() };
}
