/**
 * True permanent PDF content-redaction engine (`pdf.redact`).
 * Physically excises intersecting text operators/glyphs from page streams (or rasterizes pages
 * cleanly with Poppler `pdftoppm` and `sharp`), strips intersecting annotations and document
 * metadata, rewrites the document structure with `qpdf`, and fails closed if post-redaction
 * re-extraction detects any surviving sensitive text.
 *
 * Refusal Contract & Hard Bounds (fail-closed):
 * | Condition                                              | Refusal Type           | Limit / Rule                              |
 * | ------------------------------------------------------ | ---------------------- | ----------------------------------------- |
 * | Missing targets (`regions`, `patterns`, `preset`)      | UnsupportedOptionError | >= 1 of regions, patterns, preset         |
 * | `regions` / `patterns` count or length exceeded        | UnsupportedOptionError | max 500 regions; 100 patterns x 256 chars |
 * | Invalid region coords, page, color, dpi, overlayText   | UnsupportedOptionError | dpi 150..300; overlayText <= 64, 1-line   |
 * | Invalid `pages` range or page outside document count   | InvalidPageRangeError  | 1 <= page <= N; parsePageRanges syntax    |
 * | Intersecting image/Form/Type3 in `stream` mode         | PdfPostprocessError    | auto escalates page; stream fails closed  |
 * | `pdftoppm` or `qpdf` binary missing when needed        | EngineUnavailableError | launchSandboxedBinary bounded run         |
 * | Post-redaction text re-extraction still leaks target   | PdfPostprocessError    | auto escalates once; else fail closed     |
 * | Raster pixel count over input pixel ceiling            | InputPixelLimitError   | MAX_RASTER_PAGE_PIXELS / assertInputPixels|
 */
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { isPlainRecord } from '../../type-guards';
import { escapeHtmlQuoted } from '../../text/escape';
import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  type PDFDocument,
} from 'pdf-lib';
import {
  EngineUnavailableError,
  InvalidPageRangeError,
  PdfPostprocessError,
  UnsupportedOptionError,
  type PdfRedactMode,
  type PdfRedactOptions,
  type PdfRedactPreset,
  type PdfRedactRegion,
} from '../../types';
import {
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  rethrowSandboxUnavailable,
} from '../../security/process-sandbox';
import { launchSandboxedBinary } from '../../security/sandbox-launcher';
import { cleanupWorkerSandboxDir, createWorkerSandboxDir } from '../../../worker/sandbox';
import { POPPLER_MEMORY_LIMIT_MB, PPM_PAGE_MAX_BYTES, parsePpmHeader } from '../../../worker/poppler-ppm';
import { assertInputPixels } from '../image-input-limits';
import { InflateBudget } from '../bounded-inflate';
import { parsePageRanges } from '../page-range';
import { checkOpenedPdfRasterPageBudget, loadPdfDocument, openPdfForEditing, type PdfAccess } from '../pdf-access';
import { readPdfPageFrames } from '../pdf-page-frames';
import {
  assertPdfRasterPageBudget,
  displayedSizePoints,
  pxToPdfUserSpace,
  renderedSizePixels,
  type PdfPageFrame,
} from '../pdf-page-geometry';
import { PdfStructureError } from '../pdf-document';
import { runPdfTextJob } from '../pdf-text-geometry';
import { parsePdfColor, type ParsedPdfColor } from './color';
import { QPDF_COMPACT_OUTPUT_ARGS, runQpdfToBuffer, withQpdfDocument } from './qpdf-run';
import {
  MAX_REDACT_PATTERN_CHARS,
  MAX_REDACT_PATTERNS,
  buildPageLineBlocksText,
  collectPatternRedactionRects,
  findPatternMatchesInText,
  type PageWordSpan,
  type PdfRedactionRect,
  type TextMatchSpan,
} from './redact-patterns';
import { boxMeetsOverlapFraction, rectIntersectsAny, redactPageContentStream } from './redact-stream';
import { resolveBinaryPath } from './utils';

export const MAX_REDACT_REGIONS = 500;
export const MAX_OVERLAY_TEXT_CHARS = 64;
export const MIN_REDACT_DPI = 150;
export const MAX_REDACT_DPI = 300;
export const DEFAULT_REDACT_DPI = 200;
const MAX_REGION_COORDINATE = 100_000;
const MAX_ANNOTATIONS_SCAN = 10_000;
const MAX_ACROFORM_DEPTH = 32;
const MAX_ACROFORM_NODES = 10_000;
const VERIFY_OVERLAP_FRACTION = 0.25;
const PATTERN_COVER_FRACTION = 0.5;
const RENDER_TIMEOUT_MS = 60_000;
const RENDER_DIAGNOSTIC_BUFFER = 1024 * 1024;
/** Maximum contiguous pages rendered in one `pdftoppm` invocation to amortize Poppler startup while bounding per-call runtime. */
const MAX_PDFTOPPM_BATCH_PAGES = 16;
const RASTER_RGB_CHANNELS = 3;
const RASTER_BITS_PER_COMPONENT = 8;
const RASTER_FLATE_LEVEL = 6;
const PDFTOPPM_CANDIDATES = ['/usr/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm'];
const deflateAsync = promisify(zlib.deflate);

const ALLOWED_REDACT_KEYS = new Set([
  'regions',
  'patterns',
  'caseSensitive',
  'preset',
  'pages',
  'color',
  'overlayText',
  'mode',
  'stripMetadata',
  'dpi',
]);

const ALLOWED_REGION_KEYS = new Set(['page', 'x', 'y', 'width', 'height']);
const ALLOWED_MODES: ReadonlySet<PdfRedactMode> = new Set(['auto', 'stream', 'rasterize']);
const ALLOWED_PRESETS: ReadonlySet<PdfRedactPreset> = new Set(['pii', 'strict']);
const LINE_BREAK_PATTERN = /[\r\n\u2028\u2029]/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const DEFAULT_FILL_COLOR: ParsedPdfColor = { r: 0, g: 0, b: 0, byteR: 0, byteG: 0, byteB: 0 };

export interface PdfRedactRun {
  signal?: AbortSignal;
}

export interface ValidatedPdfRedactOptions {
  regions: PdfRedactRegion[];
  patterns: string[];
  caseSensitive: boolean;
  preset?: PdfRedactPreset;
  pages?: string;
  color: ParsedPdfColor;
  overlayText?: string;
  mode: PdfRedactMode;
  stripMetadata: boolean;
  dpi: number;
}

function validateRegionEntry(raw: unknown, index: number): PdfRedactRegion {
  if (!isPlainRecord(raw)) {
    throw new UnsupportedOptionError(`Option "regions[${index}]" must be an object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_REGION_KEYS.has(key)) {
      throw new UnsupportedOptionError(`Unsupported property "${key}" in regions[${index}].`);
    }
  }
  const { page, x, y, width, height } = raw;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > MAX_REGION_COORDINATE) {
    throw new UnsupportedOptionError(`Option "regions[${index}].page" must be a positive integer.`);
  }
  for (const [name, val, minVal] of [
    ['x', x, 0],
    ['y', y, 0],
    ['width', width, Number.MIN_VALUE],
    ['height', height, Number.MIN_VALUE],
  ] as const) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < minVal || val > MAX_REGION_COORDINATE) {
      throw new UnsupportedOptionError(`Option "regions[${index}].${name}" must be a finite valid coordinate.`);
    }
  }
  return {
    page,
    x: x as number,
    y: y as number,
    width: width as number,
    height: height as number,
  };
}

function validateRedactPatterns(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new UnsupportedOptionError('Option "patterns" must be an array of strings.');
  }
  if (raw.length > MAX_REDACT_PATTERNS) {
    throw new UnsupportedOptionError(`Option "patterns" exceeds maximum of ${MAX_REDACT_PATTERNS} entries.`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const pat = raw[i];
    if (typeof pat !== 'string' || pat.length === 0) {
      throw new UnsupportedOptionError(`Option "patterns[${i}]" must be a non-empty string.`);
    }
    if (pat.length > MAX_REDACT_PATTERN_CHARS) {
      throw new UnsupportedOptionError(`Option "patterns[${i}]" exceeds ${MAX_REDACT_PATTERN_CHARS} characters.`);
    }
    if (pat.includes('\0')) {
      throw new UnsupportedOptionError(`Option "patterns[${i}]" contains NUL bytes.`);
    }
    out.push(pat);
  }
  return out;
}

function validateOptionalStringFlag(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new UnsupportedOptionError(`Option "${field}" must be a non-empty page range string.`);
  }
  return value.trim();
}

function validateOverlayTextOption(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new UnsupportedOptionError('Option "overlayText" must be a string.');
  }
  if (value.length > MAX_OVERLAY_TEXT_CHARS) {
    throw new UnsupportedOptionError(`Option "overlayText" exceeds ${MAX_OVERLAY_TEXT_CHARS} characters.`);
  }
  if (LINE_BREAK_PATTERN.test(value) || CONTROL_CHAR_PATTERN.test(value)) {
    throw new UnsupportedOptionError('Option "overlayText" must be a single line without control characters.');
  }
  return value;
}

function validateRedactDpi(raw: unknown): number {
  const dpi = raw ?? DEFAULT_REDACT_DPI;
  if (typeof dpi !== 'number' || !Number.isInteger(dpi) || dpi < MIN_REDACT_DPI || dpi > MAX_REDACT_DPI) {
    throw new UnsupportedOptionError(`Option "dpi" must be an integer between ${MIN_REDACT_DPI} and ${MAX_REDACT_DPI}.`);
  }
  return dpi;
}

function validateRedactColor(raw: unknown): ParsedPdfColor {
  if (raw === undefined) return DEFAULT_FILL_COLOR;
  if (typeof raw !== 'string') {
    throw new UnsupportedOptionError('Option "color" must be a color string.');
  }
  return parsePdfColor(raw, 'color');
}

function validateRedactRegionsList(raw: unknown): PdfRedactRegion[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new UnsupportedOptionError('Option "regions" must be an array.');
  }
  if (raw.length > MAX_REDACT_REGIONS) {
    throw new UnsupportedOptionError(`Option "regions" exceeds maximum of ${MAX_REDACT_REGIONS} items.`);
  }
  return raw.map((item, idx) => validateRegionEntry(item, idx));
}

/** Validates and normalizes `PdfRedactOptions`, rejecting empty or unbounded requests fail-closed. */
export function validatePdfRedactOptions(options: unknown): ValidatedPdfRedactOptions {
  if (!isPlainRecord(options)) {
    throw new UnsupportedOptionError('PDF redaction options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_REDACT_KEYS.has(key)) {
      throw new UnsupportedOptionError(`Unsupported property "${key}" in pdf.redact options.`);
    }
  }

  const regions = validateRedactRegionsList(options.regions);
  const patterns = validateRedactPatterns(options.patterns);
  let preset: PdfRedactPreset | undefined;
  if (options.preset !== undefined) {
    if (typeof options.preset !== 'string' || !ALLOWED_PRESETS.has(options.preset as PdfRedactPreset)) {
      throw new UnsupportedOptionError(`Unsupported preset "${String(options.preset)}".`);
    }
    preset = options.preset as PdfRedactPreset;
  }
  if (regions.length === 0 && patterns.length === 0 && preset === undefined) {
    throw new UnsupportedOptionError('PDF redaction requires at least one of "regions", "patterns", or "preset".');
  }

  const caseSensitive = options.caseSensitive ?? false;
  if (typeof caseSensitive !== 'boolean') {
    throw new UnsupportedOptionError('Option "caseSensitive" must be a boolean.');
  }
  const modeRaw = options.mode ?? 'auto';
  if (typeof modeRaw !== 'string' || !ALLOWED_MODES.has(modeRaw as PdfRedactMode)) {
    throw new UnsupportedOptionError(`Unsupported redaction mode "${String(modeRaw)}".`);
  }
  const stripMetadata = options.stripMetadata ?? true;
  if (typeof stripMetadata !== 'boolean') {
    throw new UnsupportedOptionError('Option "stripMetadata" must be a boolean.');
  }

  return {
    regions,
    patterns,
    caseSensitive,
    preset,
    pages: validateOptionalStringFlag(options.pages, 'pages'),
    color: validateRedactColor(options.color),
    overlayText: validateOverlayTextOption(options.overlayText),
    mode: modeRaw as PdfRedactMode,
    stripMetadata,
    dpi: validateRedactDpi(options.dpi),
  };
}

function rectOfDict(pdfDoc: PDFDocument, dict: PDFDict): { x0: number; y0: number; x1: number; y1: number } | null {
  const rectArr = pdfDoc.context.lookupMaybe(dict.get(PDFName.of('Rect')), PDFArray);
  if (!rectArr || rectArr.size() < 4) return null;
  const nums: number[] = [];
  for (let idx = 0; idx < 4; idx++) {
    const num = pdfDoc.context.lookupMaybe(rectArr.get(idx), PDFNumber);
    if (!num || !Number.isFinite(num.asNumber())) return null;
    nums.push(num.asNumber());
  }
  const box = {
    x0: Math.min(nums[0], nums[2]),
    y0: Math.min(nums[1], nums[3]),
    x1: Math.max(nums[0], nums[2]),
    y1: Math.max(nums[1], nums[3]),
  };
  return box.x1 > box.x0 && box.y1 > box.y0 ? box : null;
}

function extractPdfStringValues(pdfDoc: PDFDocument, raw: unknown, depth = 0): string[] {
  if (depth > 4 || raw === undefined) return [];
  const val = pdfDoc.context.lookup(raw as never);
  if (val instanceof PDFString || val instanceof PDFHexString) {
    const text = val.decodeText();
    return text.length > 0 ? [text] : [];
  }
  if (val instanceof PDFArray) {
    const out: string[] = [];
    const limit = Math.min(val.size(), MAX_ANNOTATIONS_SCAN);
    for (let i = 0; i < limit; i++) {
      out.push(...extractPdfStringValues(pdfDoc, val.get(i), depth + 1));
    }
    return out;
  }
  return [];
}

function collectAnnotRefsFromPage(
  pdfDoc: PDFDocument,
  pageNode: PDFDict,
  outRefs: Set<string>,
  outDicts: Set<PDFDict>
): void {
  const annotsArr = pdfDoc.context.lookupMaybe(pageNode.get(PDFName.of('Annots')), PDFArray);
  if (!annotsArr) return;
  if (annotsArr.size() > MAX_ANNOTATIONS_SCAN) {
    throw new PdfPostprocessError(`PDF redaction failed: annotation count (${annotsArr.size()}) exceeds scan limit.`);
  }
  for (let i = 0; i < annotsArr.size(); i++) {
    const raw = annotsArr.get(i);
    if (raw instanceof PDFRef) outRefs.add(raw.toString());
    const dict = pdfDoc.context.lookupMaybe(raw, PDFDict);
    if (dict) outDicts.add(dict);
  }
}

function stripIntersectingAnnotations(params: {
  pdfDoc: PDFDocument;
  pageNode: PDFDict;
  pageRects: readonly PdfRedactionRect[];
  removedWidgetRefs: Set<string>;
  removedWidgetDicts: Set<PDFDict>;
}): void {
  const { pdfDoc, pageNode, pageRects, removedWidgetRefs, removedWidgetDicts } = params;
  const annotsArr = pdfDoc.context.lookupMaybe(pageNode.get(PDFName.of('Annots')), PDFArray);
  if (!annotsArr) return;
  if (annotsArr.size() > MAX_ANNOTATIONS_SCAN) {
    throw new PdfPostprocessError(`PDF redaction failed: annotation count (${annotsArr.size()}) exceeds scan limit.`);
  }

  const localRemovedRefs = new Set<string>();
  const kept: unknown[] = [];

  for (let i = 0; i < annotsArr.size(); i++) {
    const raw = annotsArr.get(i);
    const dict = pdfDoc.context.lookupMaybe(raw, PDFDict);
    const box = dict ? rectOfDict(pdfDoc, dict) : null;
    const shouldDrop = box !== null && rectIntersectsAny(box, pageRects);
    if (shouldDrop) {
      if (raw instanceof PDFRef) {
        const key = raw.toString();
        localRemovedRefs.add(key);
        removedWidgetRefs.add(key);
      }
      if (dict) removedWidgetDicts.add(dict);
    } else {
      kept.push(raw);
    }
  }

  if (localRemovedRefs.size === 0 && kept.length === annotsArr.size()) return;

  // Purge orphan Popups referencing a dropped annotation via /Parent or /IRT
  const finalKept = kept.filter((raw) => {
    const dict = pdfDoc.context.lookupMaybe(raw as never, PDFDict);
    if (!dict) return true;
    const parent = dict.get(PDFName.of('Parent'));
    const irt = dict.get(PDFName.of('IRT'));
    const dropPopup =
      (parent instanceof PDFRef && localRemovedRefs.has(parent.toString())) ||
      (irt instanceof PDFRef && localRemovedRefs.has(irt.toString()));
    if (dropPopup) {
      if (raw instanceof PDFRef) removedWidgetRefs.add(raw.toString());
      removedWidgetDicts.add(dict);
      return false;
    }
    return true;
  });

  if (finalKept.length === 0) {
    pageNode.delete(PDFName.of('Annots'));
  } else {
    pageNode.set(PDFName.of('Annots'), pdfDoc.context.obj(finalKept as never[]));
  }
}

interface AcroPruneState {
  removedWidgetRefs: ReadonlySet<string>;
  removedWidgetDicts: ReadonlySet<PDFDict>;
  removedPageRefs: ReadonlySet<string>;
  streamPageRectsByRef: ReadonlyMap<string, readonly PdfRedactionRect[]>;
  visitedRefs: Set<string>;
  visitedDicts: Set<PDFDict>;
  prunedRefs: Set<string>;
  visitedCount: number;
  anyPruned: boolean;
}

function clearFieldValues(dict: PDFDict): void {
  dict.delete(PDFName.of('V'));
  dict.delete(PDFName.of('DV'));
  dict.delete(PDFName.of('AP'));
  dict.delete(PDFName.of('AS'));
}

function pruneFieldNode(
  pdfDoc: PDFDocument,
  fieldObj: unknown,
  depth: number,
  state: AcroPruneState
): { keep: boolean; ownedRemoved: boolean } {
  if (depth > MAX_ACROFORM_DEPTH || state.visitedCount >= MAX_ACROFORM_NODES) {
    throw new PdfPostprocessError('PDF redaction failed: AcroForm hierarchy exceeds safe traversal bounds.');
  }

  const refKey = fieldObj instanceof PDFRef ? fieldObj.toString() : null;
  if (refKey) {
    if (state.removedWidgetRefs.has(refKey)) {
      const removedDict = pdfDoc.context.lookupMaybe(fieldObj as never, PDFDict);
      if (removedDict) clearFieldValues(removedDict);
      state.prunedRefs.add(refKey);
      state.anyPruned = true;
      return { keep: false, ownedRemoved: true };
    }
    if (state.visitedRefs.has(refKey)) {
      throw new PdfPostprocessError('PDF redaction failed: cyclic AcroForm field reference.');
    }
    state.visitedRefs.add(refKey);
    state.visitedCount++;
  }

  const dict = pdfDoc.context.lookupMaybe(fieldObj as never, PDFDict);
  if (!dict) return { keep: true, ownedRemoved: false };

  if (state.visitedDicts.has(dict)) {
    throw new PdfPostprocessError('PDF redaction failed: cyclic AcroForm field dictionary.');
  }
  state.visitedDicts.add(dict);

  if (state.removedWidgetDicts.has(dict)) {
    clearFieldValues(dict);
    if (refKey) state.prunedRefs.add(refKey);
    state.anyPruned = true;
    return { keep: false, ownedRemoved: true };
  }

  const pRef = dict.get(PDFName.of('P'));
  if (pRef instanceof PDFRef) {
    const pKey = pRef.toString();
    if (state.removedPageRefs.has(pKey)) {
      clearFieldValues(dict);
      if (refKey) state.prunedRefs.add(refKey);
      state.anyPruned = true;
      return { keep: false, ownedRemoved: true };
    }
    const pageRects = state.streamPageRectsByRef.get(pKey);
    const widgetBox = pageRects ? rectOfDict(pdfDoc, dict) : null;
    if (pageRects && widgetBox && rectIntersectsAny(widgetBox, pageRects)) {
      clearFieldValues(dict);
      if (refKey) state.prunedRefs.add(refKey);
      state.anyPruned = true;
      return { keep: false, ownedRemoved: true };
    }
  }

  const kids = pdfDoc.context.lookupMaybe(dict.get(PDFName.of('Kids')), PDFArray);
  if (!kids) return { keep: true, ownedRemoved: false };
  if (kids.size() > MAX_ANNOTATIONS_SCAN) {
    throw new PdfPostprocessError('PDF redaction failed: AcroForm /Kids count exceeds limit.');
  }

  const survivingKids: unknown[] = [];
  let anyChildRemoved = false;
  for (let i = 0; i < kids.size(); i++) {
    const child = kids.get(i);
    const childRes = pruneFieldNode(pdfDoc, child, depth + 1, state);
    if (childRes.ownedRemoved) anyChildRemoved = true;
    if (childRes.keep) survivingKids.push(child);
  }

  if (anyChildRemoved) {
    clearFieldValues(dict);
    state.anyPruned = true;
    if (survivingKids.length === 0) {
      if (refKey) state.prunedRefs.add(refKey);
      return { keep: false, ownedRemoved: true };
    }
    dict.set(PDFName.of('Kids'), pdfDoc.context.obj(survivingKids as never[]));
    return { keep: true, ownedRemoved: true };
  }
  return { keep: true, ownedRemoved: false };
}

function pruneAcroFormTree(params: {
  pdfDoc: PDFDocument;
  removedWidgetRefs: ReadonlySet<string>;
  removedWidgetDicts: ReadonlySet<PDFDict>;
  removedPageRefs: ReadonlySet<string>;
  streamPageRectsByRef: ReadonlyMap<string, readonly PdfRedactionRect[]>;
}): void {
  const { pdfDoc, removedWidgetRefs, removedWidgetDicts, removedPageRefs, streamPageRectsByRef } = params;
  const acroForm = pdfDoc.context.lookupMaybe(pdfDoc.catalog.get(PDFName.of('AcroForm')), PDFDict);
  if (!acroForm) return;
  const fields = pdfDoc.context.lookupMaybe(acroForm.get(PDFName.of('Fields')), PDFArray);
  if (!fields) return;
  if (fields.size() > MAX_ANNOTATIONS_SCAN) {
    throw new PdfPostprocessError('PDF redaction failed: AcroForm /Fields count exceeds limit.');
  }

  const state: AcroPruneState = {
    removedWidgetRefs,
    removedWidgetDicts,
    removedPageRefs,
    streamPageRectsByRef,
    visitedRefs: new Set(),
    visitedDicts: new Set(),
    prunedRefs: new Set(),
    visitedCount: 0,
    anyPruned: false,
  };

  const survivingFields: unknown[] = [];
  for (let i = 0; i < fields.size(); i++) {
    const field = fields.get(i);
    const res = pruneFieldNode(pdfDoc, field, 0, state);
    if (res.keep) survivingFields.push(field);
  }

  if (!state.anyPruned) return;

  acroForm.set(PDFName.of('Fields'), pdfDoc.context.obj(survivingFields as never[]));
  const coArr = pdfDoc.context.lookupMaybe(acroForm.get(PDFName.of('CO')), PDFArray);
  if (coArr) {
    const keptCo: unknown[] = [];
    for (let i = 0; i < Math.min(coArr.size(), MAX_ANNOTATIONS_SCAN); i++) {
      const item = coArr.get(i);
      if (!(item instanceof PDFRef && (removedWidgetRefs.has(item.toString()) || state.prunedRefs.has(item.toString())))) {
        keptCo.push(item);
      }
    }
    acroForm.set(PDFName.of('CO'), pdfDoc.context.obj(keptCo as never[]));
  }
  acroForm.delete(PDFName.of('XFA'));
}

interface AcroFormFieldRecord {
  values: string[];
  pages: Set<number>;
  rectsByPage: Map<number, Array<{ x0: number; y0: number; x1: number; y1: number }>>;
}

function buildPageAnnotIndex(pdfDoc: PDFDocument): {
  annotPagesByRef: Map<string, Set<number>>;
  annotPagesByDict: Map<PDFDict, Set<number>>;
  pageRefToNumber: Map<string, number>;
} {
  const annotPagesByRef = new Map<string, Set<number>>();
  const annotPagesByDict = new Map<PDFDict, Set<number>>();
  const pageRefToNumber = new Map<string, number>();

  const pages = pdfDoc.getPages();
  for (let idx = 0; idx < pages.length; idx++) {
    const pageNumber = idx + 1;
    const page = pages[idx];
    pageRefToNumber.set(page.ref.toString(), pageNumber);
    const annotsArr = pdfDoc.context.lookupMaybe(page.node.get(PDFName.of('Annots')), PDFArray);
    if (!annotsArr) continue;
    for (let i = 0; i < Math.min(annotsArr.size(), MAX_ANNOTATIONS_SCAN); i++) {
      const raw = annotsArr.get(i);
      if (raw instanceof PDFRef) {
        const key = raw.toString();
        const set = annotPagesByRef.get(key) ?? new Set<number>();
        set.add(pageNumber);
        annotPagesByRef.set(key, set);
      }
      const dict = pdfDoc.context.lookupMaybe(raw, PDFDict);
      if (dict) {
        const set = annotPagesByDict.get(dict) ?? new Set<number>();
        set.add(pageNumber);
        annotPagesByDict.set(dict, set);
      }
    }
  }
  return { annotPagesByRef, annotPagesByDict, pageRefToNumber };
}

interface AcroWalkContext {
  pdfDoc: PDFDocument;
  index: ReturnType<typeof buildPageAnnotIndex>;
  visited: { refs: Set<string>; dicts: Set<PDFDict>; count: number };
  out: AcroFormFieldRecord[];
}

function walkAcroFormFields(
  ctx: AcroWalkContext,
  fieldObj: unknown,
  ancestorValues: readonly string[],
  depth: number
): Set<number> {
  const { pdfDoc, index, visited, out } = ctx;
  if (depth > MAX_ACROFORM_DEPTH || visited.count >= MAX_ACROFORM_NODES) {
    throw new PdfPostprocessError('PDF redaction failed: AcroForm hierarchy exceeds safe inspection bounds.');
  }
  const refKey = fieldObj instanceof PDFRef ? fieldObj.toString() : null;
  if (refKey) {
    if (visited.refs.has(refKey)) throw new PdfPostprocessError('PDF redaction failed: cyclic AcroForm reference.');
    visited.refs.add(refKey);
    visited.count++;
  }
  const dict = pdfDoc.context.lookupMaybe(fieldObj as never, PDFDict);
  if (!dict) return new Set();
  if (visited.dicts.has(dict)) throw new PdfPostprocessError('PDF redaction failed: cyclic AcroForm dictionary.');
  visited.dicts.add(dict);

  const pages = new Set<number>();
  if (refKey) {
    for (const p of index.annotPagesByRef.get(refKey) ?? []) pages.add(p);
  }
  for (const p of index.annotPagesByDict.get(dict) ?? []) pages.add(p);
  const pRef = dict.get(PDFName.of('P'));
  if (pRef instanceof PDFRef) {
    const pNum = index.pageRefToNumber.get(pRef.toString());
    if (pNum !== undefined) pages.add(pNum);
  }

  const ownValues = [
    ...extractPdfStringValues(pdfDoc, dict.get(PDFName.of('V'))),
    ...extractPdfStringValues(pdfDoc, dict.get(PDFName.of('DV'))),
  ];
  const combinedValues = ownValues.length > 0 ? [...ancestorValues, ...ownValues] : [...ancestorValues];

  const box = rectOfDict(pdfDoc, dict);
  const kids = pdfDoc.context.lookupMaybe(dict.get(PDFName.of('Kids')), PDFArray);
  if (kids) {
    for (let i = 0; i < Math.min(kids.size(), MAX_ANNOTATIONS_SCAN); i++) {
      const childPages = walkAcroFormFields(ctx, kids.get(i), combinedValues, depth + 1);
      for (const cp of childPages) pages.add(cp);
    }
  }

  if (ownValues.length > 0 || (combinedValues.length > 0 && box !== null)) {
    const rectsByPage = new Map<number, Array<{ x0: number; y0: number; x1: number; y1: number }>>();
    if (box) {
      for (const p of pages) {
        const list = rectsByPage.get(p) ?? [];
        list.push(box);
        rectsByPage.set(p, list);
      }
    }
    out.push({ values: combinedValues, pages: new Set(pages), rectsByPage });
  }
  return pages;
}

function collectAcroFormRecords(pdfDoc: PDFDocument): AcroFormFieldRecord[] {
  const acroForm = pdfDoc.context.lookupMaybe(pdfDoc.catalog.get(PDFName.of('AcroForm')), PDFDict);
  const fields = acroForm ? pdfDoc.context.lookupMaybe(acroForm.get(PDFName.of('Fields')), PDFArray) : undefined;
  if (!fields) return [];
  const ctx: AcroWalkContext = {
    pdfDoc,
    index: buildPageAnnotIndex(pdfDoc),
    visited: { refs: new Set<string>(), dicts: new Set<PDFDict>(), count: 0 },
    out: [],
  };
  for (let i = 0; i < Math.min(fields.size(), MAX_ANNOTATIONS_SCAN); i++) {
    walkAcroFormFields(ctx, fields.get(i), [], 0);
  }
  return ctx.out;
}

function collectAcroFormPatternRects(
  pdfDoc: PDFDocument,
  targetPages: readonly number[],
  opts: ValidatedPdfRedactOptions
): Map<number, PdfRedactionRect[]> {
  const result = new Map<number, PdfRedactionRect[]>();
  if (opts.patterns.length === 0 && opts.preset === undefined) return result;
  const targetSet = new Set(targetPages);
  const records = collectAcroFormRecords(pdfDoc);
  for (const rec of records) {
    const matched = rec.values.some(
      (val) => findPatternMatchesInText(val, opts.patterns, opts.preset, opts.caseSensitive).length > 0
    );
    if (!matched) continue;
    for (const [pageNum, boxes] of rec.rectsByPage.entries()) {
      if (!targetSet.has(pageNum)) continue;
      const list = result.get(pageNum) ?? [];
      for (const b of boxes) {
        list.push({ x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0, fromPattern: true });
      }
      result.set(pageNum, list);
    }
  }
  return result;
}

function stripDocumentMetadata(pdfDoc: PDFDocument): void {
  delete pdfDoc.context.trailerInfo.Info;
  for (const key of [
    'Metadata',
    'Outlines',
    'StructTreeRoot',
    'MarkInfo',
    'PieceInfo',
    'Names',
    'AF',
    'OCProperties',
    'PageLabels',
  ]) {
    pdfDoc.catalog.delete(PDFName.of(key));
  }
  for (const page of pdfDoc.getPages()) {
    page.node.delete(PDFName.of('Metadata'));
    page.node.delete(PDFName.of('PieceInfo'));
    page.node.delete(PDFName.of('AF'));
  }
}

function userPointToDisplayedPixels(
  ux: number,
  uy: number,
  frame: PdfPageFrame,
  imgW: number,
  imgH: number
): [number, number] {
  const sideways = frame.rotation === 90 || frame.rotation === 270;
  const sourceW = sideways ? imgH : imgW;
  const sourceH = sideways ? imgW : imgH;
  const boxW = frame.cropBox.x1 - frame.cropBox.x0;
  const boxH = frame.cropBox.y1 - frame.cropBox.y0;
  const sx = ((ux - frame.cropBox.x0) / boxW) * sourceW;
  const sy = ((frame.cropBox.y1 - uy) / boxH) * sourceH;
  switch (frame.rotation) {
    case 90:
      return [sourceH - sy, sx];
    case 180:
      return [sourceW - sx, sourceH - sy];
    case 270:
      return [sy, sourceW - sx];
    default:
      return [sx, sy];
  }
}

function userRectToPixelBox(
  rect: PdfRedactionRect,
  frame: PdfPageFrame,
  imgW: number,
  imgH: number
): { px0: number; py0: number; px1: number; py1: number } {
  const corners = [
    userPointToDisplayedPixels(rect.x, rect.y, frame, imgW, imgH),
    userPointToDisplayedPixels(rect.x + rect.width, rect.y, frame, imgW, imgH),
    userPointToDisplayedPixels(rect.x, rect.y + rect.height, frame, imgW, imgH),
    userPointToDisplayedPixels(rect.x + rect.width, rect.y + rect.height, frame, imgW, imgH),
  ];
  const minX = Math.min(...corners.map((c) => c[0]));
  const maxX = Math.max(...corners.map((c) => c[0]));
  const minY = Math.min(...corners.map((c) => c[1]));
  const maxY = Math.max(...corners.map((c) => c[1]));
  return {
    px0: Math.max(0, Math.floor(minX)),
    py0: Math.max(0, Math.floor(minY)),
    px1: Math.min(imgW, Math.ceil(maxX)),
    py1: Math.min(imgH, Math.ceil(maxY)),
  };
}

function paintRgbRects(
  rgbPixels: Buffer,
  width: number,
  height: number,
  pixelBoxes: ReadonlyArray<{ px0: number; py0: number; px1: number; py1: number }>,
  color: ParsedPdfColor
): void {
  for (const box of pixelBoxes) {
    for (let y = box.py0; y < box.py1; y++) {
      let idx = (y * width + box.px0) * 3;
      for (let x = box.px0; x < box.px1; x++) {
        rgbPixels[idx] = color.byteR;
        rgbPixels[idx + 1] = color.byteG;
        rgbPixels[idx + 2] = color.byteB;
        idx += 3;
      }
    }
  }
}

async function prepareRasterRedactedRgb(params: {
  rgbPixels: Buffer;
  width: number;
  height: number;
  pixelBoxes: ReadonlyArray<{ px0: number; py0: number; px1: number; py1: number }>;
  color: ParsedPdfColor;
  overlayText?: string;
}): Promise<Buffer> {
  const { rgbPixels, width, height, pixelBoxes, color, overlayText } = params;
  paintRgbRects(rgbPixels, width, height, pixelBoxes, color);
  if (!overlayText || overlayText.length === 0 || pixelBoxes.length === 0) {
    return rgbPixels;
  }
  const luminance = 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
  const textFill = luminance < 0.5 ? '#FFFFFF' : '#000000';
  const escaped = escapeHtmlQuoted(overlayText);
  const labelNodes = pixelBoxes
    .map((box, index) => {
      const bw = Math.max(1, box.px1 - box.px0);
      const bh = Math.max(1, box.py1 - box.py0);
      const fontPx = Math.max(6, Math.min(Math.round(bh * 0.65), 36));
      const cx = box.px0 + bw / 2;
      const cy = box.py0 + bh / 2 + fontPx * 0.35;
      return (
        `<clipPath id="r${index}"><rect x="${box.px0}" y="${box.py0}" width="${bw}" height="${bh}"/></clipPath>` +
        `<text x="${cx}" y="${cy}" clip-path="url(#r${index})" font-family="sans-serif" font-size="${fontPx}" ` +
        `fill="${textFill}" text-anchor="middle">${escaped}</text>`
      );
    })
    .join('');
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${labelNodes}</svg>`);
  return sharp(rgbPixels, { raw: { width, height, channels: RASTER_RGB_CHANNELS } })
    .composite([{ input: svg }])
    .removeAlpha()
    .raw()
    .toBuffer();
}

interface PageRangeBatch {
  first: number;
  last: number;
}

/** Groups sorted 1-based page numbers into contiguous `pdftoppm` batches capped at `MAX_PDFTOPPM_BATCH_PAGES`. */
function groupContiguousPageBatches(pages: readonly number[]): PageRangeBatch[] {
  const batches: PageRangeBatch[] = [];
  for (const page of pages) {
    const current = batches[batches.length - 1];
    if (current && page === current.last + 1 && current.last - current.first + 1 < MAX_PDFTOPPM_BATCH_PAGES) {
      current.last = page;
    } else {
      batches.push({ first: page, last: page });
    }
  }
  return batches;
}

function resolveBatchPpmPath(prefix: string, pageNumber: number, singleFile: boolean, pageDigits: number): string {
  if (singleFile) return `${prefix}.ppm`;
  const padded = `${prefix}-${String(pageNumber).padStart(pageDigits, '0')}.ppm`;
  if (fs.existsSync(padded)) return padded;
  return `${prefix}-${pageNumber}.ppm`;
}

async function runPdftoppmBatch(params: {
  pdftoppmBin: string;
  inputPath: string;
  sandboxDir: string;
  prefix: string;
  batch: PageRangeBatch;
  dpi: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { pdftoppmBin, inputPath, sandboxDir, prefix, batch, dpi, signal } = params;
  const singleFile = batch.first === batch.last;
  const args = [
    '-r', String(dpi),
    '-f', String(batch.first),
    '-l', String(batch.last),
    '-cropbox',
    ...(singleFile ? ['-singlefile'] : []),
    inputPath,
    prefix,
  ];
  try {
    await launchSandboxedBinary(pdftoppmBin, args, {
      cwd: sandboxDir,
      workDir: sandboxDir,
      readDirs: [sandboxDir],
      writeDirs: [sandboxDir],
      timeoutMs: RENDER_TIMEOUT_MS,
      maxBuffer: RENDER_DIAGNOSTIC_BUFFER,
      maxFileSize: PPM_PAGE_MAX_BYTES,
      memoryLimitMb: POPPLER_MEMORY_LIMIT_MB,
      networkIsolated: true,
      expectedOutputBytes: 0,
      autoStart: false,
      signal,
    });
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (signal?.aborted) throw signal.reason ?? err;
    if (err instanceof SandboxedTimeoutError) throw new PdfPostprocessError('PDF redaction failed: rasterizer timed out.');
    if (err instanceof SandboxedMemoryLimitError) throw new PdfPostprocessError('PDF redaction failed: rasterizer exceeded memory limit.');
    if (err instanceof SandboxedBufferLimitError) throw new PdfPostprocessError('PDF redaction failed: rasterizer exceeded output limit.');
    if (err instanceof SandboxedProcessError) throw new PdfPostprocessError(`PDF redaction failed: rasterizer exited ${err.exitCode}.`);
    throw err;
  }
}

/**
 * Replaces `pageNumber` with a lossless DeviceRGB FlateDecode Image XObject compressed with native zlib,
 * avoiding `pdf-lib`'s pure-JS PNG decode and pako re-deflate overhead.
 */
async function replacePageWithRasterRgb(params: {
  pdfDoc: PDFDocument;
  pageNumber: number;
  frame: PdfPageFrame;
  rgbPixels: Buffer;
  width: number;
  height: number;
  removedWidgetRefs: Set<string>;
  removedWidgetDicts: Set<PDFDict>;
  removedPageRefs: Set<string>;
}): Promise<void> {
  const { pdfDoc, pageNumber, frame, rgbPixels, width, height, removedWidgetRefs, removedWidgetDicts, removedPageRefs } = params;
  const compressed = await deflateAsync(rgbPixels, { level: RASTER_FLATE_LEVEL });
  const imageStream = pdfDoc.context.stream(compressed, {
    Type: 'XObject',
    Subtype: 'Image',
    Width: width,
    Height: height,
    ColorSpace: 'DeviceRGB',
    BitsPerComponent: RASTER_BITS_PER_COMPONENT,
    Filter: 'FlateDecode',
  });
  const imageRef = pdfDoc.context.register(imageStream);

  const oldPage = pdfDoc.getPage(pageNumber - 1);
  removedPageRefs.add(oldPage.ref.toString());
  collectAnnotRefsFromPage(pdfDoc, oldPage.node, removedWidgetRefs, removedWidgetDicts);

  const disp = displayedSizePoints(frame);
  pdfDoc.removePage(pageNumber - 1);
  const cleanPage = pdfDoc.insertPage(pageNumber - 1, [disp.width, disp.height]);
  const xObjKey = cleanPage.node.newXObject('Im', imageRef);
  const contentStream = pdfDoc.context.flateStream(`q ${disp.width} 0 0 ${disp.height} 0 0 cm ${xObjKey.toString()} Do Q`);
  cleanPage.node.set(PDFName.of('Contents'), pdfDoc.context.register(contentStream));
}

async function rasterizePagesIntoDoc(params: {
  sourcePdf: Buffer;
  pdfDoc: PDFDocument;
  rasterPages: readonly number[];
  rectsByPage: ReadonlyMap<number, readonly PdfRedactionRect[]>;
  frames: readonly PdfPageFrame[];
  opts: ValidatedPdfRedactOptions;
  signal?: AbortSignal;
  removedWidgetRefs: Set<string>;
  removedWidgetDicts: Set<PDFDict>;
  removedPageRefs: Set<string>;
}): Promise<void> {
  const {
    sourcePdf,
    pdfDoc,
    rasterPages,
    rectsByPage,
    frames,
    opts,
    signal,
    removedWidgetRefs,
    removedWidgetDicts,
    removedPageRefs,
  } = params;
  if (rasterPages.length === 0) return;

  const pdftoppmBin = resolveBinaryPath('PDFTOPPM_PATH', PDFTOPPM_CANDIDATES, 'pdftoppm');
  if (!pdftoppmBin) {
    throw new EngineUnavailableError('pdftoppm', 'Poppler pdftoppm binary is not installed or not found on PATH.');
  }

  assertPdfRasterPageBudget(frames, rasterPages, opts.dpi);
  await checkOpenedPdfRasterPageBudget(sourcePdf, () => rasterPages, opts.dpi);

  for (const pageNumber of rasterPages) {
    const frame = frames[pageNumber - 1];
    if (!frame) continue;
    const expectedPx = renderedSizePixels(frame, opts.dpi);
    assertInputPixels(expectedPx.width, expectedPx.height);
  }

  const pageDigits = String(frames.length).length;
  const batches = groupContiguousPageBatches(rasterPages);
  const sandboxDir = createWorkerSandboxDir('ec-pdf-redact-');
  try {
    const inputPath = path.join(sandboxDir, 'input.pdf');
    fs.writeFileSync(inputPath, sourcePdf, { mode: 0o600 });

    for (const batch of batches) {
      const singleFile = batch.first === batch.last;
      const prefix = path.join(sandboxDir, `batch-${batch.first}-${batch.last}`);
      await runPdftoppmBatch({ pdftoppmBin, inputPath, sandboxDir, prefix, batch, dpi: opts.dpi, signal });

      for (let pageNumber = batch.first; pageNumber <= batch.last; pageNumber++) {
        const frame = frames[pageNumber - 1];
        if (!frame) continue;
        const ppmPath = resolveBatchPpmPath(prefix, pageNumber, singleFile, pageDigits);
        let ppmBytes: Buffer;
        try {
          ppmBytes = await fs.promises.readFile(ppmPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new PdfPostprocessError(`PDF redaction failed: rasterizer produced no output for page ${pageNumber}.`);
          }
          throw err;
        } finally {
          await fs.promises.unlink(ppmPath).catch(() => undefined);
        }
        const header = parsePpmHeader(ppmBytes);
        if (!header) {
          throw new PdfPostprocessError(`PDF redaction failed: unreadable raster output for page ${pageNumber}.`);
        }
        assertInputPixels(header.width, header.height);

        const rawRgb = Buffer.from(
          ppmBytes.buffer,
          ppmBytes.byteOffset + header.dataOffset,
          header.width * header.height * RASTER_RGB_CHANNELS
        );
        const pixelBoxes = (rectsByPage.get(pageNumber) ?? []).map((r) => userRectToPixelBox(r, frame, header.width, header.height));
        const rgbPixels = await prepareRasterRedactedRgb({
          rgbPixels: rawRgb,
          width: header.width,
          height: header.height,
          pixelBoxes,
          color: opts.color,
          overlayText: opts.overlayText,
        });
        await replacePageWithRasterRgb({
          pdfDoc,
          pageNumber,
          frame,
          rgbPixels,
          width: header.width,
          height: header.height,
          removedWidgetRefs,
          removedWidgetDicts,
          removedPageRefs,
        });
      }
    }
  } finally {
    cleanupWorkerSandboxDir(sandboxDir);
  }
}

async function rewriteViaQpdf(pdfBytes: Buffer, signal?: AbortSignal): Promise<Buffer> {
  return withQpdfDocument(pdfBytes, (workspace) =>
    runQpdfToBuffer(workspace, {
      args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, output],
      action: 'Redaction',
      signal,
    })
  );
}

function isAllowedOverlayWord(wordText: string, overlayText: string | undefined): boolean {
  if (!overlayText) return false;
  const trimmedOverlay = overlayText.trim();
  const trimmedWord = wordText.trim();
  if (trimmedOverlay.length === 0 || trimmedWord.length === 0) return false;
  return trimmedOverlay.split(/\s+/).includes(trimmedWord);
}

function areMatchesCoveredByRects(params: {
  spans: readonly PageWordSpan[];
  matches: readonly TextMatchSpan[];
  frame: PdfPageFrame | undefined;
  geo: { imageWidth?: number; imageHeight?: number } | undefined;
  rects: readonly PdfRedactionRect[];
}): boolean {
  const { spans, matches, frame, geo, rects } = params;
  if (!frame || !geo || rects.length === 0) return false;
  const fallbackSize = displayedSizePoints(frame);
  const pageMetric = {
    frame,
    dpi: 72,
    widthPx: geo.imageWidth ?? fallbackSize.width,
    heightPx: geo.imageHeight ?? fallbackSize.height,
  };

  let spanCursor = 0;
  for (const match of matches) {
    while (spanCursor < spans.length && spans[spanCursor].end <= match.start) spanCursor++;
    for (let idx = spanCursor; idx < spans.length && spans[idx].start < match.end; idx++) {
      if (spans[idx].word.text.length === 0) continue;
      const user = pxToPdfUserSpace(spans[idx].word.bbox, pageMetric);
      const wordArea = Math.max(0.01, (user.x1 - user.x0) * (user.y1 - user.y0));
      const covered = boxMeetsOverlapFraction(user, wordArea, rects, PATTERN_COVER_FRACTION);
      if (!covered) return false;
    }
  }
  return true;
}

function recordMatchedAcroPages(params: {
  rec: AcroFormFieldRecord;
  targetSet: ReadonlySet<number>;
  fallbackPage: number;
  opts: ValidatedPdfRedactOptions;
  leaking: Set<number>;
  uncoveredPages: Set<number>;
}): void {
  const { rec, targetSet, fallbackPage, opts, leaking, uncoveredPages } = params;
  const hasMatch = rec.values.some(
    (v) => findPatternMatchesInText(v, opts.patterns, opts.preset, opts.caseSensitive).length > 0
  );
  if (!hasMatch) return;
  if (rec.pages.size === 0) {
    leaking.add(fallbackPage);
    uncoveredPages.add(fallbackPage);
    return;
  }
  for (const p of rec.pages) {
    if (!targetSet.has(p)) continue;
    leaking.add(p);
    uncoveredPages.add(p);
  }
}

function checkAcroFormLeaks(params: {
  rewrittenDoc: PDFDocument;
  affectedPages: readonly number[];
  targetPages: readonly number[];
  explicitRectsByPage: ReadonlyMap<number, readonly PdfRedactionRect[]>;
  opts: ValidatedPdfRedactOptions;
  leaking: Set<number>;
  uncoveredPages: Set<number>;
}): void {
  const { rewrittenDoc, affectedPages, targetPages, explicitRectsByPage, opts, leaking, uncoveredPages } = params;
  const records = collectAcroFormRecords(rewrittenDoc);
  if (records.length === 0) return;

  const targetSet = new Set(targetPages);
  const checkPatterns = opts.patterns.length > 0 || opts.preset !== undefined;
  const fallbackPage = affectedPages[0] ?? targetPages[0] ?? 1;

  for (const rec of records) {
    if (checkPatterns) {
      recordMatchedAcroPages({ rec, targetSet, fallbackPage, opts, leaking, uncoveredPages });
    }
    for (const [p, boxes] of rec.rectsByPage.entries()) {
      const regionRects = explicitRectsByPage.get(p) ?? [];
      if (regionRects.length > 0 && boxes.some((b) => rectIntersectsAny(b, regionRects))) {
        leaking.add(p);
        uncoveredPages.add(p);
      }
    }
  }
}

interface PageLeakReport {
  leakingPages: number[];
  uncoveredPages: Set<number>;
}

async function findLeakingPages(params: {
  rewrittenPdf: Buffer;
  affectedPages: readonly number[];
  targetPages: readonly number[];
  explicitRectsByPage: ReadonlyMap<number, readonly PdfRedactionRect[]>;
  rectsByPage: ReadonlyMap<number, readonly PdfRedactionRect[]>;
  opts: ValidatedPdfRedactOptions;
  signal?: AbortSignal;
}): Promise<PageLeakReport> {
  const { rewrittenPdf, affectedPages, targetPages, explicitRectsByPage, rectsByPage, opts, signal } = params;
  const leaking = new Set<number>();
  const uncoveredPages = new Set<number>();

  const rewrittenDoc = await loadPdfDocument(rewrittenPdf);
  checkAcroFormLeaks({
    rewrittenDoc,
    affectedPages,
    targetPages,
    explicitRectsByPage,
    opts,
    leaking,
    uncoveredPages,
  });

  if (affectedPages.length === 0) {
    return { leakingPages: [...leaking].sort((a, b) => a - b), uncoveredPages };
  }

  const postFrames = await readPdfPageFrames(rewrittenPdf);
  const textJob = await runPdfTextJob(
    rewrittenPdf,
    {
      geometry: affectedPages,
      densityThreshold: 1,
    },
    signal
  );

  const analysisByPage = new Map(textJob.analyses.map((a) => [a.pageNumber, a.text]));
  const checkPatterns = opts.patterns.length > 0 || opts.preset !== undefined;

  for (const pageNumber of affectedPages) {
    const geo = textJob.geometry.get(pageNumber);
    const frame = postFrames[pageNumber - 1];
    const pageRects = rectsByPage.get(pageNumber) ?? [];

    if (checkPatterns) {
      const geoView = geo?.lineBlocks ? buildPageLineBlocksText(geo.lineBlocks) : null;
      const geoMatches = geoView
        ? findPatternMatchesInText(geoView.text, opts.patterns, opts.preset, opts.caseSensitive)
        : [];
      const geoCovered =
        geoMatches.length > 0 &&
        geoView !== null &&
        areMatchesCoveredByRects({ spans: geoView.spans, matches: geoMatches, frame, geo, rects: pageRects });

      if (geoMatches.length > 0) {
        leaking.add(pageNumber);
        if (!geoCovered) uncoveredPages.add(pageNumber);
      }

      const pageText = analysisByPage.get(pageNumber) ?? '';
      const analysisMatches = findPatternMatchesInText(pageText, opts.patterns, opts.preset, opts.caseSensitive);
      if (analysisMatches.length > 0) {
        leaking.add(pageNumber);
        if (!geoCovered) uncoveredPages.add(pageNumber);
      }
      if (leaking.has(pageNumber)) continue;
    }

    const regionRects = explicitRectsByPage.get(pageNumber) ?? [];
    if (regionRects.length > 0 && geo?.lineBlocks && frame) {
      const fallbackSize = displayedSizePoints(frame);
      const pageMetric = {
        frame,
        dpi: 72,
        widthPx: geo.imageWidth ?? fallbackSize.width,
        heightPx: geo.imageHeight ?? fallbackSize.height,
      };
      for (const block of geo.lineBlocks) {
        for (const word of block.words) {
          if (isAllowedOverlayWord(word.text, opts.overlayText)) continue;
          const user = pxToPdfUserSpace(word.bbox, pageMetric);
          const wordArea = Math.max(0.01, (user.x1 - user.x0) * (user.y1 - user.y0));
          const hits = boxMeetsOverlapFraction(user, wordArea, regionRects, VERIFY_OVERLAP_FRACTION);
          if (hits) {
            leaking.add(pageNumber);
            break;
          }
        }
        if (leaking.has(pageNumber)) break;
      }
    }
  }
  return { leakingPages: [...leaking].sort((a, b) => a - b), uncoveredPages };
}

function buildPageRectMaps(
  totalPages: number,
  regions: readonly PdfRedactRegion[],
  patternRects: ReadonlyMap<number, readonly PdfRedactionRect[]>,
  acroFormRects: ReadonlyMap<number, readonly PdfRedactionRect[]>
): { explicitRectsByPage: Map<number, PdfRedactionRect[]>; rectsByPage: Map<number, PdfRedactionRect[]> } {
  const explicitRectsByPage = new Map<number, PdfRedactionRect[]>();
  const rectsByPage = new Map<number, PdfRedactionRect[]>();

  for (const r of regions) {
    const list = explicitRectsByPage.get(r.page) ?? [];
    list.push({ x: r.x, y: r.y, width: r.width, height: r.height });
    explicitRectsByPage.set(r.page, list);
  }
  for (let p = 1; p <= totalPages; p++) {
    const combined = [
      ...(explicitRectsByPage.get(p) ?? []),
      ...(patternRects.get(p) ?? []),
      ...(acroFormRects.get(p) ?? []),
    ];
    if (combined.length > 0) rectsByPage.set(p, combined);
  }
  return { explicitRectsByPage, rectsByPage };
}

async function escalateAutoLeaks(params: {
  leakReport: PageLeakReport;
  plain: Buffer;
  finalPdf: Buffer;
  rasterPages: readonly number[];
  affectedPages: readonly number[];
  targetPages: readonly number[];
  explicitRectsByPage: ReadonlyMap<number, readonly PdfRedactionRect[]>;
  rectsByPage: ReadonlyMap<number, readonly PdfRedactionRect[]>;
  frames: readonly PdfPageFrame[];
  opts: ValidatedPdfRedactOptions;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const { leakReport, plain, finalPdf, rasterPages, affectedPages, targetPages, explicitRectsByPage, rectsByPage, frames, opts, signal } = params;
  if (opts.mode !== 'auto') {
    throw new PdfPostprocessError(
      `PDF redaction verification failed on page(s) ${leakReport.leakingPages.join(', ')}: sensitive text remained after redaction.`
    );
  }
  if (leakReport.uncoveredPages.size > 0) {
    const pagesList = [...leakReport.uncoveredPages].sort((a, b) => a - b).join(', ');
    throw new PdfPostprocessError(
      `PDF redaction verification failed on page(s) ${pagesList}: sensitive content had no covering redaction region.`
    );
  }
  const alreadyRaster = new Set(rasterPages);
  const escalatePages = leakReport.leakingPages.filter((p) => !alreadyRaster.has(p));
  if (escalatePages.length === 0) {
    throw new PdfPostprocessError(
      `PDF redaction verification failed on page(s) ${leakReport.leakingPages.join(', ')}: sensitive text remained after rasterization.`
    );
  }

  const retryDoc = await loadPdfDocument(finalPdf);
  const retryRemovedRefs = new Set<string>();
  const retryRemovedDicts = new Set<PDFDict>();
  const retryRemovedPages = new Set<string>();
  await rasterizePagesIntoDoc({
    sourcePdf: plain,
    pdfDoc: retryDoc,
    rasterPages: escalatePages,
    rectsByPage,
    frames,
    opts,
    signal,
    removedWidgetRefs: retryRemovedRefs,
    removedWidgetDicts: retryRemovedDicts,
    removedPageRefs: retryRemovedPages,
  });
  pruneAcroFormTree({
    pdfDoc: retryDoc,
    removedWidgetRefs: retryRemovedRefs,
    removedWidgetDicts: retryRemovedDicts,
    removedPageRefs: retryRemovedPages,
    streamPageRectsByRef: new Map(),
  });
  if (opts.stripMetadata) {
    stripDocumentMetadata(retryDoc);
  }
  const resaved = Buffer.from(await retryDoc.save({ useObjectStreams: false }));
  const retriedPdf = await rewriteViaQpdf(resaved, signal);

  const postReport = await findLeakingPages({
    rewrittenPdf: retriedPdf,
    affectedPages,
    targetPages,
    explicitRectsByPage,
    rectsByPage,
    opts,
    signal,
  });
  if (postReport.leakingPages.length > 0) {
    throw new PdfPostprocessError(
      `PDF redaction verification failed on page(s) ${postReport.leakingPages.join(', ')}: sensitive text remained.`
    );
  }
  return retriedPdf;
}

/**
 * Permanently redacts sensitive regions, patterns, and/or PII categories from `pdfBuffer`,
 * returning a freshly rewritten PDF guaranteed to hold no surviving sensitive text.
 */
export async function redactPdf(
  pdfBuffer: Buffer,
  options: PdfRedactOptions,
  access?: PdfAccess,
  run?: PdfRedactRun
): Promise<Buffer> {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  const opts = validatePdfRedactOptions(options);
  const plain = await openPdfForEditing(pdfBuffer, 'redact', access);
  const frames = await readPdfPageFrames(plain);
  const totalPages = frames.length;
  if (totalPages === 0) {
    throw new PdfPostprocessError('PDF redaction failed: document contains 0 pages.');
  }

  for (const r of opts.regions) {
    if (r.page > totalPages) {
      throw new UnsupportedOptionError(`Redaction region page ${r.page} exceeds document page count (${totalPages}).`);
    }
  }

  const targetPages = opts.pages
    ? parsePageRanges(opts.pages, totalPages)
    : Array.from({ length: totalPages }, (_, idx) => idx + 1);
  if (opts.pages && targetPages.length === 0) {
    throw new InvalidPageRangeError(`Page specification "${opts.pages}" selected no pages.`);
  }

  let pdfDoc: PDFDocument;
  try {
    pdfDoc = await loadPdfDocument(plain);
  } catch (err) {
    if (err instanceof PdfPostprocessError) throw err;
    if (err instanceof PdfStructureError) throw new PdfPostprocessError(`PDF redaction failed: ${err.message}`);
    throw err;
  }

  const patternRects = await collectPatternRedactionRects({
    plainPdf: plain,
    patterns: opts.patterns,
    preset: opts.preset,
    caseSensitive: opts.caseSensitive,
    pageFrames: frames,
    targetPages,
    signal: run?.signal,
  });
  const acroFormRects = collectAcroFormPatternRects(pdfDoc, targetPages, opts);
  const { explicitRectsByPage, rectsByPage } = buildPageRectMaps(totalPages, opts.regions, patternRects, acroFormRects);

  const affectedPages = [...rectsByPage.keys()].sort((a, b) => a - b);
  const rasterPages: number[] = [];
  const budget = new InflateBudget();
  const removedWidgetRefs = new Set<string>();
  const removedWidgetDicts = new Set<PDFDict>();
  const removedPageRefs = new Set<string>();
  const streamPageRectsByRef = new Map<string, readonly PdfRedactionRect[]>();

  for (const pageNumber of affectedPages) {
    const pageRects = rectsByPage.get(pageNumber)!;
    if (opts.mode === 'rasterize') {
      rasterPages.push(pageNumber);
      continue;
    }

    const pdfPage = pdfDoc.getPages()[pageNumber - 1];
    const outcome = redactPageContentStream({
      pdfDoc,
      pageNode: pdfPage.node,
      pageRects,
      fillColor: opts.color,
      overlayText: opts.overlayText,
      budget,
    });
    if (outcome.outcome === 'escalate') {
      if (opts.mode === 'stream') {
        throw new PdfPostprocessError(`PDF redaction failed in stream mode on page ${pageNumber}: ${outcome.reason}`);
      }
      rasterPages.push(pageNumber);
      continue;
    }

    stripIntersectingAnnotations({ pdfDoc, pageNode: pdfPage.node, pageRects, removedWidgetRefs, removedWidgetDicts });
    streamPageRectsByRef.set(pdfPage.ref.toString(), pageRects);
    const compressed = pdfDoc.context.flateStream(outcome.streamBytes);
    const streamRef = pdfDoc.context.register(compressed);
    pdfPage.node.set(PDFName.of('Contents'), streamRef);
  }

  if (rasterPages.length > 0) {
    await rasterizePagesIntoDoc({
      sourcePdf: plain,
      pdfDoc,
      rasterPages,
      rectsByPage,
      frames,
      opts,
      signal: run?.signal,
      removedWidgetRefs,
      removedWidgetDicts,
      removedPageRefs,
    });
  }
  pruneAcroFormTree({
    pdfDoc,
    removedWidgetRefs,
    removedWidgetDicts,
    removedPageRefs,
    streamPageRectsByRef,
  });
  if (opts.stripMetadata) {
    stripDocumentMetadata(pdfDoc);
  }

  const saved = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  const finalPdf = await rewriteViaQpdf(saved, run?.signal);
  const leakReport = await findLeakingPages({
    rewrittenPdf: finalPdf,
    affectedPages,
    targetPages,
    explicitRectsByPage,
    rectsByPage,
    opts,
    signal: run?.signal,
  });

  if (leakReport.leakingPages.length === 0) return finalPdf;

  return escalateAutoLeaks({
    leakReport,
    plain,
    finalPdf,
    rasterPages,
    affectedPages,
    targetPages,
    explicitRectsByPage,
    rectsByPage,
    frames,
    opts,
    signal: run?.signal,
  });
}
