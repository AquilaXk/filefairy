/*
 * Port of crates/ezdwf-core/src/package/{mod,manifest,eplot}.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 */
import { normalizeEntryName, PackageArchive } from './dwf-archive';
import { dwfErrors } from './dwf-error';
import { detectFormat } from './dwf-format';
import {
  formatPackagePrefixLen,
  formatVersion,
  sectionIsEPlotSheet,
  versionToString,
  type DwfInterface,
  type DwfManifest,
  type DwfPackage,
  type DwfProperty,
  type DwfResource,
  type DwfSection,
  type EPlotPage,
  type EPlotPaper,
  type EPlotResource,
} from './dwf-model';
import type { ParseOptions } from './dwf-options';
import { normalizeXmlEncoding, readXmlEvents, requiredAttribute } from './dwf-xml';
import { decodeW2d } from './w2d-decoder';

type Attributes = Map<string, string>;

// --- manifest.rs ---

interface ManifestState {
  rootSeen: boolean;
  version: string | null;
  objectId: string | null;
  properties: DwfProperty[];
  interfaces: DwfInterface[];
  currentSection: DwfSection | null;
}

export function parseManifest(xml: Uint8Array, document: string, options: ParseOptions): DwfManifest {
  const normalized = normalizeXmlEncoding(xml, document, options.maxXmlSize);
  const stack: string[] = [];
  const sections: DwfSection[] = [];
  const state: ManifestState = { rootSeen: false, version: null, objectId: null, properties: [], interfaces: [], currentSection: null };

  for (const event of readXmlEvents(normalized, document)) {
    switch (event.type) {
      case 'start': {
        manifestElement(event.name, stack.length > 0 ? stack[stack.length - 1] : null, event.attributes, document, state);
        stack.push(event.name);
        if (stack.length > options.maxXmlDepth) throw dwfErrors.xmlDepthLimitExceeded(document, options.maxXmlDepth);
        break;
      }
      case 'empty': {
        manifestElement(event.name, stack.length > 0 ? stack[stack.length - 1] : null, event.attributes, document, state);
        if (event.name === 'Section') finishSection(state, sections);
        break;
      }
      case 'end': {
        const open = stack.pop();
        if (open === undefined) throw dwfErrors.invalidXml(document, `unexpected closing element ${JSON.stringify(event.name)}`);
        if (open !== event.name) {
          throw dwfErrors.invalidXml(document, `closing element ${JSON.stringify(event.name)} does not match ${JSON.stringify(open)}`);
        }
        if (event.name === 'Section') finishSection(state, sections);
        break;
      }
      case 'doctype':
        throw dwfErrors.invalidXml(document, 'DOCTYPE declarations are not allowed');
      default:
        break;
    }
  }

  if (stack.length > 0) throw dwfErrors.invalidXml(document, 'physical EOF occurred before all elements closed');
  if (state.currentSection !== null) throw dwfErrors.invalidManifest('physical EOF occurred inside a Section');
  if (!state.rootSeen) throw dwfErrors.invalidManifest('Manifest root element is missing');
  if (sections.length === 0) throw dwfErrors.invalidManifest('manifest contains no Section elements');

  return { version: state.version ?? '', objectId: state.objectId, properties: state.properties, interfaces: state.interfaces, sections };
}

function manifestElement(name: string, parent: string | null, values: Attributes, document: string, state: ManifestState): void {
  switch (name) {
    case 'Manifest':
      if (state.rootSeen || parent !== null) throw dwfErrors.invalidManifest('Manifest must be the unique document root');
      state.rootSeen = true;
      // Some publishers leave the version out. It only labels the package, so it must not reject the sheets; inspectPackage falls back to the package header.
      state.version = values.get('version') ?? null;
      state.objectId = values.get('objectId') ?? null;
      return;
    case 'Interface':
      if (parent !== 'Interfaces') return;
      state.interfaces.push({
        objectId: values.get('objectId') ?? null,
        name: requiredAttribute(values, 'name', document, 'Interface'),
        href: values.get('href') ?? null,
      });
      return;
    case 'Property':
      if (parent !== 'Properties' || state.currentSection !== null) return;
      state.properties.push({
        name: requiredAttribute(values, 'name', document, 'Property'),
        category: values.get('category') ?? null,
        value: requiredAttribute(values, 'value', document, 'Property'),
        valueType: values.get('type') ?? null,
      });
      return;
    case 'Section':
      if (state.currentSection !== null) throw dwfErrors.invalidManifest('nested Section elements are not allowed');
      state.currentSection = {
        sectionType: requiredAttribute(values, 'type', document, 'Section'),
        name: requiredAttribute(values, 'name', document, 'Section'),
        title: values.get('title') ?? null,
        source: null,
        resources: [],
        page: null,
        w2dStreams: [],
      };
      return;
    case 'Source':
      if (state.currentSection !== null) {
        state.currentSection.source = { provider: values.get('provider') ?? null, href: values.get('href') ?? null };
      }
      return;
    case 'Resource': {
      if (state.currentSection === null) return;
      const href = requiredAttribute(values, 'href', document, 'Resource');
      const normalizedHref = normalizeEntryName(href);
      const resource: DwfResource = {
        role: requiredAttribute(values, 'role', document, 'Resource'),
        mime: requiredAttribute(values, 'mime', document, 'Resource'),
        href,
        normalizedHref,
      };
      state.currentSection.resources.push(resource);
      return;
    }
    default:
      return;
  }
}

function finishSection(state: ManifestState, sections: DwfSection[]): void {
  const section = state.currentSection;
  state.currentSection = null;
  if (section === null) throw dwfErrors.invalidManifest('Section closed without a matching open element');
  if (section.resources.length === 0) throw dwfErrors.invalidManifest(`section ${JSON.stringify(section.name)} has no resources`);
  sections.push(section);
}

// --- eplot.rs ---

export function parseEPlot(xml: Uint8Array, document: string, section: string, options: ParseOptions): EPlotPage {
  const normalized = normalizeXmlEncoding(xml, document, options.maxXmlSize);
  const stack: string[] = [];
  const holder: { page: EPlotPage | null } = { page: null };

  for (const event of readXmlEvents(normalized, document)) {
    switch (event.type) {
      case 'start':
        eplotElement(event.name, event.attributes, document, section, holder);
        stack.push(event.name);
        if (stack.length > options.maxXmlDepth) throw dwfErrors.xmlDepthLimitExceeded(document, options.maxXmlDepth);
        break;
      case 'empty':
        eplotElement(event.name, event.attributes, document, section, holder);
        break;
      case 'end': {
        const open = stack.pop();
        if (open === undefined) throw dwfErrors.invalidXml(document, `unexpected closing element ${JSON.stringify(event.name)}`);
        if (open !== event.name) {
          throw dwfErrors.invalidXml(document, `closing element ${JSON.stringify(event.name)} does not match ${JSON.stringify(open)}`);
        }
        break;
      }
      case 'doctype':
        throw dwfErrors.invalidXml(document, 'DOCTYPE declarations are not allowed');
      default:
        break;
    }
  }
  if (stack.length > 0) throw dwfErrors.invalidXml(document, 'physical EOF occurred before all elements closed');
  if (holder.page === null) throw dwfErrors.invalidEPlot(section, 'Page root element is missing');
  return holder.page;
}

function eplotElement(name: string, values: Attributes, document: string, section: string, holder: { page: EPlotPage | null }): void {
  if (name === 'Page') {
    if (holder.page !== null) throw dwfErrors.invalidEPlot(section, 'Page must be the unique descriptor root');
    holder.page = {
      version: values.get('version') ?? '',
      name: values.get('name') ?? '',
      objectId: values.get('objectId') ?? null,
      plotOrder: parseOptionalInt(values, 'plotOrder', document, 'Page'),
      color: parseOptionalColor(values, 'color', document, 'Page'),
      paper: null,
      properties: [],
      resources: [],
    };
  } else if (name === 'Property') {
    const page = requirePage(holder.page, section);
    page.properties.push({
      name: requiredAttribute(values, 'name', document, 'Property'),
      category: values.get('category') ?? null,
      value: values.get('value') ?? '',
      valueType: values.get('type') ?? null,
    });
  } else if (name === 'Paper') {
    const parsed: EPlotPaper = {
      show: parseOptionalBool(values, 'show', document, 'Paper'),
      units: values.get('units') ?? null,
      width: parseOptionalFloat(values, 'width', document, 'Paper'),
      height: parseOptionalFloat(values, 'height', document, 'Paper'),
      clip: parseOptionalNumbers(values, 'clip', 4, document, 'Paper'),
      color: parseOptionalColor(values, 'color', document, 'Paper'),
    };
    const page = requirePage(holder.page, section);
    const had = page.paper !== null;
    page.paper = parsed;
    if (had) throw dwfErrors.invalidEPlot(section, 'Page contains more than one Paper element');
  } else if (name.endsWith('Resource')) {
    const href = requiredAttribute(values, 'href', document, name);
    const normalizedHref = normalizeEntryName(href);
    const resource: EPlotResource = {
      kind: name,
      role: requiredAttribute(values, 'role', document, name),
      mime: requiredAttribute(values, 'mime', document, name),
      href,
      normalizedHref,
      title: values.get('title') ?? null,
      size: parseOptionalUnsigned(values, 'size', document, name),
      objectId: values.get('objectId') ?? null,
      parentObjectId: values.get('parentObjectId') ?? null,
      transform: parseOptionalNumbers(values, 'transform', 16, document, name),
      clip: parseOptionalNumbers(values, 'clip', 4, document, name),
      extents: parseOptionalNumbers(values, 'extents', 4, document, name),
      attributes: new Map(values),
    };
    requirePage(holder.page, section).resources.push(resource);
  }
}

function requirePage(page: EPlotPage | null, section: string): EPlotPage {
  if (page === null) throw dwfErrors.invalidEPlot(section, 'descriptor content appeared before the Page root');
  return page;
}

const INTEGER = /^[+-]?\d+$/;
const FLOAT = /^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)$/i;

function invalidValue(document: string, element: string, key: string, value: string, what: string) {
  return dwfErrors.invalidXml(document, `invalid ${element}.${key} ${what} ${JSON.stringify(value)}`);
}

function parseOptionalInt(values: Attributes, key: string, document: string, element: string): number | null {
  const value = values.get(key);
  if (value === undefined) return null;
  if (!INTEGER.test(value) || !Number.isSafeInteger(Number(value))) throw invalidValue(document, element, key, value, 'value');
  return Number(value);
}

function parseOptionalUnsigned(values: Attributes, key: string, document: string, element: string): number | null {
  const value = values.get(key);
  if (value === undefined) return null;
  if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalidValue(document, element, key, value, 'value');
  return Number(value);
}

function parseOptionalFloat(values: Attributes, key: string, document: string, element: string): number | null {
  const value = values.get(key);
  if (value === undefined) return null;
  if (!FLOAT.test(value)) throw invalidValue(document, element, key, value, 'value');
  return Number(value);
}

function parseOptionalBool(values: Attributes, key: string, document: string, element: string): boolean | null {
  const value = values.get(key);
  if (value === undefined) return null;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw invalidValue(document, element, key, value, 'boolean');
}

function parseOptionalNumbers(values: Attributes, key: string, expected: number, document: string, element: string): number[] | null {
  const value = values.get(key);
  if (value === undefined) return null;
  const numbers = value
    .split(/[ \t\n\f\r]+/)
    .filter((part) => part !== '')
    .map((part) => {
      if (!FLOAT.test(part)) throw invalidValue(document, element, key, part, 'number');
      return Number(part);
    });
  if (numbers.length !== expected) throw dwfErrors.invalidXml(document, `${element}.${key} requires ${expected} numbers, got ${numbers.length}`);
  return numbers;
}

function parseOptionalColor(values: Attributes, key: string, document: string, element: string): [number, number, number] | null {
  const value = values.get(key);
  if (value === undefined) return null;
  const channels = value
    .split(/[ \t\n\f\r]+/)
    .filter((part) => part !== '')
    .map((part) => {
      if (!/^\+?\d+$/.test(part) || Number(part) > 255) throw invalidValue(document, element, key, part, 'channel');
      return Number(part);
    });
  if (channels.length !== 3) throw dwfErrors.invalidXml(document, `${element}.${key} requires 3 channels, got ${channels.length}`);
  return [channels[0], channels[1], channels[2]];
}

// --- mod.rs ---

export interface OpenDwfPackage {
  format: DwfPackage['format'];
  archive: PackageArchive;
  manifest: DwfManifest;
  /** The ePlot sections selected for decoding, in plot order. */
  selectedSections: Array<{ section: DwfSection; sectionIndex: number }>;
  /** Total number of ePlot sheets in the manifest (even when `maxSheets` limits decoding). */
  sheetCount: number;
}

/**
 * Opens a DWF 6 package, parses its manifest and ePlot descriptors (needed for plot order and validation), and selects up to `maxSheets` sections in plot order
 * without inflating or decoding any W2D stream yet.
 */
export async function openDwfPackage(data: Buffer, options: ParseOptions, maxSheets = Number.POSITIVE_INFINITY): Promise<OpenDwfPackage> {
  const format = await detectFormat(data, options);
  if (format.kind !== 'dwf_package') throw dwfErrors.unsupportedFormat(formatToDisplay(format));
  const prefixLen = formatPackagePrefixLen(format);

  const archive = PackageArchive.open(data, prefixLen, options);
  const manifestXml = await archive.readEntry('manifest.xml', options.maxXmlSize);
  const manifest = parseManifest(manifestXml, 'manifest.xml', options);
  if (manifest.version === '') {
    const version = formatVersion(format);
    if (version !== null) manifest.version = versionToString(version);
  }

  let sheetCount = 0;
  for (const section of manifest.sections) {
    for (const resource of section.resources) {
      if (!archive.contains(resource.normalizedHref)) throw dwfErrors.missingResource(section.name, resource.href, resource.normalizedHref);
    }

    if (!sectionIsEPlotSheet(section)) continue;
    const descriptor = section.resources.find((resource) => resource.role.toLowerCase() === 'descriptor');
    if (descriptor === undefined) throw dwfErrors.invalidManifest(`ePlot section ${JSON.stringify(section.name)} has no descriptor resource`);
    const descriptorXml = await archive.readEntry(descriptor.normalizedHref, options.maxXmlSize);
    const page = parseEPlot(descriptorXml, descriptor.normalizedHref, section.name, options);
    if (page.name === '') page.name = section.title ?? section.name;
    for (const resource of page.resources) {
      if (!archive.contains(resource.normalizedHref)) throw dwfErrors.missingResource(section.name, resource.href, resource.normalizedHref);
    }
    section.page = page;
    sheetCount += 1;
  }

  return { format, archive, manifest, selectedSections: sheetsToDecode(manifest.sections, maxSheets), sheetCount };
}

/** Inflates and decodes the W2D streams of one ePlot section, returning its diagnostics. */
export async function decodeSectionStreams(
  section: DwfSection,
  archive: PackageArchive,
  options: ParseOptions
): Promise<DwfPackage['diagnostics']> {
  const sectionDiagnostics: DwfPackage['diagnostics'] = [];
  const w2dResources = section.resources.filter((resource) => resource.mime.toLowerCase() === 'application/x-w2d');
  for (const resource of w2dResources) {
    const bytes = await archive.readEntry(resource.normalizedHref, options.maxEntrySize);
    const stream = decodeW2d(bytes, resource.normalizedHref, options);
    stream.href = resource.href;
    stream.role = resource.role;
    stream.mime = resource.mime;
    const pageResource = section.page?.resources.find((candidate) => candidate.normalizedHref === resource.normalizedHref);
    if (pageResource !== undefined) {
      stream.transform = pageResource.transform;
      stream.clip = pageResource.clip;
    }
    for (const diagnostic of stream.diagnostics) diagnostic.section = section.name;
    sectionDiagnostics.push(...stream.diagnostics);
    section.w2dStreams.push(stream);
  }
  return sectionDiagnostics;
}

/**
 * Inspect a DWF 6 package and resolve its manifest and ePlot descriptors. `maxSheets` limits how many sheets have their W2D streams decoded: the first ones in
 * plot order (a sheet without `plotOrder` after those with one, the order of the manifest between equals); the other sheets keep their descriptor and have no
 * streams. The default decodes every sheet, as the source does.
 */
export async function inspectPackage(data: Buffer, options: ParseOptions, maxSheets = Number.POSITIVE_INFINITY): Promise<DwfPackage> {
  const opened = await openDwfPackage(data, options, maxSheets);
  const diagnostics: DwfPackage['diagnostics'] = [];
  for (const { section } of opened.selectedSections) {
    diagnostics.push(...(await decodeSectionStreams(section, opened.archive, options)));
  }
  return { format: opened.format, entries: [...opened.archive.entries()], manifest: opened.manifest, diagnostics };
}

/** The ePlot sections whose streams are decoded: all of them, or the first `maxSheets` in plot order. */
function sheetsToDecode(sections: DwfSection[], maxSheets: number): Array<{ section: DwfSection; sectionIndex: number }> {
  const sheets: Array<{ section: DwfSection; sectionIndex: number }> = [];
  sections.forEach((section, sectionIndex) => {
    if (section.page !== null) sheets.push({ section, sectionIndex });
  });
  const order = (entry: { section: DwfSection }): number => entry.section.page?.plotOrder ?? Number.MAX_SAFE_INTEGER;
  const sorted = [...sheets].sort((a, b) => order(a) - order(b) || a.sectionIndex - b.sectionIndex);
  return maxSheets < sorted.length ? sorted.slice(0, maxSheets) : sorted;
}

function formatToDisplay(format: DwfPackage['format']): string {
  switch (format.kind) {
    case 'legacy_dwf':
      return `legacy DWF ${versionToString(format.version)}`;
    case 'dwfx':
      return 'DWFx OPC/XPS package';
    case 'w2d_stream':
      return `bare W2D stream ${versionToString(format.version)}`;
    case 'dwf_package':
      return `DWF package ${versionToString(format.version)}`;
  }
}
