import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFStream,
  type PDFDocument,
  type PDFObject,
} from 'pdf-lib';
import { pdfFromHeader } from '../format-signatures';
import { createLogger } from '../logger';
import {
  rethrowSandboxUnavailable,
  SandboxedBufferLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
} from '../security/process-sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { readSandboxOutput } from '../security/sandbox-output';
import {
  EngineUnavailableError,
  PdfPostprocessError,
  type ConversionResult,
} from '../types';
import { ARCHIVE_SECURITY_LIMITS } from './archive';
import {
  applyPdfADirectEnvelopeToDoc,
  directPdfAConformanceForOcr,
  type DirectPdfAConformance,
} from './ocr-pdf-combiner';
import { planJpegPassthrough } from './pdf-jpeg-passthrough';
import { getGhostscriptBinaryPath } from './pdf-postprocess/gs-path';
import { formatPdfDate, formatXmpDate, fromUtcDate } from './pdf-postprocess/pdfa-dates';
import {
  getPdfASrgbIccProfile,
  PDFA_SRGB_OUTPUT_CONDITION,
  PDFA_SRGB_REGISTRY_NAME,
} from './pdfa-srgb-icc';

export { directPdfAConformanceForOcr, type DirectPdfAConformance };

const log = createLogger('conversions/pdfa-direct-envelope');

const PDF_A_DIRECT_EXPORTED = Symbol('easyconvert.pdfaDirectExported');
const GS_PDFA_TIMEOUT_MS = 120_000;
const GS_PDFA_MEMORY_LIMIT_MB = 1536;
const GS_PDFA_MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
const PDF_HEADER_SIGNATURE = Buffer.from('%PDF-', 'latin1');
const PDF_EOF_MARKER = '%%EOF';
const EOF_SEARCH_BYTES = 1024;
const FORBIDDEN_FILTERS = new Set(['/LZWDecode', '/Crypt']);
const FORBIDDEN_CATALOG_KEYS = ['OpenAction', 'AA', 'JavaScript', 'AcroForm', 'NeedsRendering', 'Collection'];
const JPEG_SOI_0 = 0xff;
const JPEG_SOI_1 = 0xd8;
const JPEG_CMYK_COMPONENTS = 4;

export interface PdfADirectEnvelopeOptions {
  conformance: DirectPdfAConformance;
  title?: string;
  creator?: string;
  producer?: string;
  hasTransparency?: boolean;
  now?: Date;
}

export interface GhostscriptPdfAOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

type TaggedConversionResult = ConversionResult & { [PDF_A_DIRECT_EXPORTED]?: DirectPdfAConformance };

/** Marks a `ConversionResult` as already carrying a direct PDF/A-2b/3b envelope (non-enumerable symbol). */
export function markPdfADirectExported(result: ConversionResult, conformance: DirectPdfAConformance): void {
  Object.defineProperty(result, PDF_A_DIRECT_EXPORTED, {
    value: conformance,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

/** Reads the direct PDF/A conformance tag from a `ConversionResult`, or null when absent. */
export function getPdfADirectExported(result: ConversionResult): DirectPdfAConformance | null {
  const tagged = (result as TaggedConversionResult)[PDF_A_DIRECT_EXPORTED];
  return tagged === 'pdfa-2b' || tagged === 'pdfa-3b' ? tagged : null;
}

/**
 * Attaches a full ISO 19005-2/3 PDF/A-2b/3b envelope to `doc`: `/OutputIntents` (GTS_PDFA1 with
 * bundled sRGB v2 ICC profile, `N: 3`), uncompressed XMP `/Metadata` with `pdfaid:part` 2 or 3 and
 * `pdfaid:conformance` B, `/Info` synchronized via `pdfa-dates.ts`, trailer `/ID`, and page
 * transparency `/Group` when `hasTransparency` is true.
 */
export function applyPdfADirectEnvelope(doc: PDFDocument, options: PdfADirectEnvelopeOptions): void {
  const instant = fromUtcDate(options.now ?? new Date());
  applyPdfADirectEnvelopeToDoc(doc, {
    conformance: options.conformance,
    title: options.title,
    creator: options.creator,
    producer: options.producer,
    hasTransparency: options.hasTransparency,
    pdfDate: formatPdfDate(instant),
    xmpDate: formatXmpDate(instant),
  });
}

/**
 * Returns `false` when `imageBytes` (or its prechecked Sharp header) is a 4-component CMYK JPEG.
 * `pdf-lib`'s `embedJpg` strips ICC profiles and emits `/DeviceCMYK`, which ISO 19005-2 §6.2.4.3
 * forbids under an sRGB OutputIntent, so CMYK JPEGs must fall back to post-processing.
 */
export function isImageEligibleForDirectPdfA(
  imageBytes: Buffer,
  header?: { space?: string }
): boolean {
  if (header?.space === 'cmyk') return false;
  if (imageBytes.length >= 4 && imageBytes[0] === JPEG_SOI_0 && imageBytes[1] === JPEG_SOI_1 && imageBytes[2] === JPEG_SOI_0) {
    const jpegPlan = planJpegPassthrough(imageBytes);
    if (jpegPlan !== null) {
      return jpegPlan.components !== JPEG_CMYK_COMPONENTS;
    }
    return !hasRawJpegFourComponents(imageBytes);
  }
  return true;
}

/** Lightweight SOF component-count probe for JPEGs declined by `planJpegPassthrough`. */
function hasRawJpegFourComponents(data: Buffer): boolean {
  let pos = 2;
  while (pos + 4 <= data.length) {
    if (data[pos] !== JPEG_SOI_0) return false;
    let marker = data[pos + 1];
    pos += 2;
    while (marker === JPEG_SOI_0 && pos < data.length) marker = data[pos++];
    if (marker === 0xd9 || marker === 0xda) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > data.length) return false;
    const len = data.readUInt16BE(pos);
    if (len < 2 || pos + len > data.length) return false;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && len >= 8) {
      return data[pos + 7] === JPEG_CMYK_COMPONENTS;
    }
    pos += len;
  }
  return false;
}

function hasDeviceCmykColorSpace(doc: PDFDocument, rawCs: PDFObject | undefined, depth = 0): boolean {
  if (!rawCs || depth > 4) return false;
  const cs = doc.context.lookup(rawCs);
  if (cs instanceof PDFName) {
    return cs.asString() === '/DeviceCMYK';
  }
  if (cs instanceof PDFArray && cs.size() > 0) {
    const first = cs.lookup(0);
    if (!(first instanceof PDFName)) return false;
    const kind = first.asString();
    if (kind === '/Indexed' && cs.size() >= 2) {
      return hasDeviceCmykColorSpace(doc, cs.get(1), depth + 1);
    }
    if ((kind === '/Separation' || kind === '/DeviceN') && cs.size() >= 3) {
      return hasDeviceCmykColorSpace(doc, cs.get(2), depth + 1);
    }
  }
  return false;
}

function hasForbiddenFilter(doc: PDFDocument, dict: PDFDict): boolean {
  const filter = dict.lookup(PDFName.of('Filter'));
  if (filter instanceof PDFName) {
    return FORBIDDEN_FILTERS.has(filter.asString());
  }
  if (filter instanceof PDFArray) {
    for (let i = 0; i < filter.size(); i += 1) {
      const entry = filter.lookup(i);
      if (entry instanceof PDFName && FORBIDDEN_FILTERS.has(entry.asString())) return true;
    }
  }
  return false;
}

function isFontEmbedded(doc: PDFDocument, fontDict: PDFDict): boolean {
  const subtype = fontDict.lookup(PDFName.of('Subtype'));
  if (!(subtype instanceof PDFName)) return false;
  const name = subtype.asString();
  if (name === '/Type3') return true;
  if (name === '/Type0') {
    const descendants = fontDict.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray);
    if (!descendants || descendants.size() === 0) return false;
    for (let i = 0; i < descendants.size(); i += 1) {
      const descendant = descendants.lookup(i);
      if (!(descendant instanceof PDFDict) || !isFontEmbedded(doc, descendant)) return false;
    }
    return true;
  }
  const descriptor = fontDict.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
  if (!descriptor) return false;
  return (
    descriptor.has(PDFName.of('FontFile')) ||
    descriptor.has(PDFName.of('FontFile2')) ||
    descriptor.has(PDFName.of('FontFile3'))
  );
}

function hasCmykPdfAOutputIntent(doc: PDFDocument): boolean {
  const intents = doc.catalog.lookupMaybe(PDFName.of('OutputIntents'), PDFArray);
  if (!intents) return false;
  for (let i = 0; i < intents.size(); i += 1) {
    const intent = intents.lookup(i);
    if (!(intent instanceof PDFDict)) continue;
    const s = intent.lookup(PDFName.of('S'));
    if (!(s instanceof PDFName) || s.asString() !== '/GTS_PDFA1') continue;
    const profile = intent.lookup(PDFName.of('DestOutputProfile'));
    if (profile instanceof PDFStream) {
      const n = profile.dict.lookup(PDFName.of('N'));
      if (n instanceof PDFNumber && n.asNumber() === JPEG_CMYK_COMPONENTS) return true;
    }
  }
  return false;
}

function catalogBlocksSpeculativePdfA(doc: PDFDocument): boolean {
  for (const key of FORBIDDEN_CATALOG_KEYS) {
    if (doc.catalog.has(PDFName.of(key))) return true;
  }
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (names && (names.has(PDFName.of('JavaScript')) || names.has(PDFName.of('EmbeddedFiles')))) {
    return true;
  }
  return false;
}

function pagesBlockSpeculativePdfA(doc: PDFDocument): boolean {
  for (const page of doc.getPages()) {
    if (page.node.has(PDFName.of('AA'))) return true;
    const rawAnnots = page.node.get(PDFName.of('Annots'));
    if (rawAnnots !== undefined) {
      const annots = doc.context.lookup(rawAnnots);
      if (!(annots instanceof PDFArray) || annots.size() > 0) {
        return true;
      }
    }
  }
  return false;
}

function dictBlocksSpeculativePdfA(doc: PDFDocument, dict: PDFDict, hasCmykIntent: boolean): boolean {
  if (hasForbiddenFilter(doc, dict)) return true;
  const interpolate = dict.lookup(PDFName.of('Interpolate'));
  if (interpolate instanceof PDFBool && interpolate.asBoolean()) return true;
  if (!hasCmykIntent && hasDeviceCmykColorSpace(doc, dict.get(PDFName.of('ColorSpace')))) return true;
  const type = dict.lookup(PDFName.of('Type'));
  if (type instanceof PDFName && type.asString() === '/Font' && !isFontEmbedded(doc, dict)) return true;
  return false;
}

/**
 * Structural pre-check for Phase 2 (`pdf -> pdf` OCR + PDF/A-2b/3b). Returns `true` only when the
 * loaded PDF is clean enough for the speculative zero-rasterization `pdf-lib` envelope: no
 * encryption, no JS/Actions/AcroForm/Annots, no LZW/Crypt/Interpolate, no unprofiled `DeviceCMYK`,
 * and every font embedded.
 */
export function canSpeculativePdfADirect(doc: PDFDocument): boolean {
  if (doc.isEncrypted || doc.context.trailerInfo.Encrypt !== undefined) return false;
  if (catalogBlocksSpeculativePdfA(doc) || pagesBlockSpeculativePdfA(doc)) return false;

  const hasCmykIntent = hasCmykPdfAOutputIntent(doc);
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    let dict: PDFDict | null = null;
    if (obj instanceof PDFDict) dict = obj;
    else if (obj instanceof PDFStream) dict = obj.dict;
    if (dict !== null && dictBlocksSpeculativePdfA(doc, dict, hasCmykIntent)) return false;
  }
  return true;
}

/** Detects whether any indirect image XObject or ExtGState in `doc` uses transparency. */
export function docHasTransparency(doc: PDFDocument): boolean {
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream && obj.dict.has(PDFName.of('SMask'))) {
      return true;
    }
    if (obj instanceof PDFDict) {
      const ca = obj.lookup(PDFName.of('ca'));
      const CA = obj.lookup(PDFName.of('CA'));
      if ((ca instanceof PDFNumber && ca.asNumber() < 1) || (CA instanceof PDFNumber && CA.asNumber() < 1)) {
        return true;
      }
    }
  }
  return false;
}

function escapePostScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildGhostscriptPdfADef(iccPath: string): string {
  const escapedPath = escapePostScriptString(iccPath);
  const condition = escapePostScriptString(PDFA_SRGB_OUTPUT_CONDITION);
  const registry = escapePostScriptString(PDFA_SRGB_REGISTRY_NAME);
  return [
    '%!',
    `/ICCProfile (${escapedPath}) def`,
    '[/_objdef {icc_PDFA} /type /stream /OBJ pdfmark',
    '[{icc_PDFA} <</N 3>> /PUT pdfmark',
    '[{icc_PDFA} ICCProfile (r) file /PUT pdfmark',
    '[/_objdef {OutputIntent_PDFA} /type /dict /OBJ pdfmark',
    `[{OutputIntent_PDFA} << /Type /OutputIntent /S /GTS_PDFA1 /DestOutputProfile {icc_PDFA} /OutputConditionIdentifier (${condition}) /RegistryName (${registry}) /Info (${condition}) >> /PUT pdfmark`,
    '[{Catalog} <</OutputIntents [ {OutputIntent_PDFA} ]>> /PUT pdfmark',
    '',
  ].join('\n');
}

function mapGhostscriptPdfAError(error: unknown): unknown {
  rethrowSandboxUnavailable(error);
  if (error instanceof SandboxedBufferLimitError) {
    return new PdfPostprocessError('PDF/A conversion failed: Ghostscript output exceeded the allowed size.');
  }
  if (error instanceof SandboxedTimeoutError) {
    return new PdfPostprocessError('PDF/A conversion failed: Ghostscript timed out while converting the document.');
  }
  if (error instanceof SandboxedProcessError) {
    log.error('[pdfa-gs] Ghostscript pdfwrite -dPDFA failed:', {
      error: `${error.stderr}${error.stdout}`.slice(0, 500),
    });
    return new PdfPostprocessError('PDF/A conversion failed: Ghostscript could not convert the document.');
  }
  return error;
}

/**
 * Phase 2 Ghostscript fallback for `pdf -> pdf` OCR + PDF/A-2b/3b when the speculative direct
 * envelope cannot be used or fails veraPDF validation. Preserves `3 Tr` invisible OCR text streams
 * and passthrough JPEGs cleanly unlike LibreOffice Draw.
 */
export async function convertOcrPdfToPdfAWithGhostscript(
  pdfBuffer: Buffer,
  conformance: DirectPdfAConformance,
  options: GhostscriptPdfAOptions = {}
): Promise<Buffer> {
  if (!pdfBuffer || pdfBuffer.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  const gs = getGhostscriptBinaryPath();
  if (!gs) {
    throw new EngineUnavailableError('ghostscript', 'Ghostscript (gs) is not installed or not in PATH');
  }

  const part = conformance === 'pdfa-3b' ? '3' : '2';
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert_gs_pdfa_'));
  const iccPath = path.join(workDir, 'srgb.icc');
  const defPath = path.join(workDir, 'PDFA_def.ps');
  const inputPath = path.join(workDir, 'input.pdf');
  const outputPath = path.join(workDir, 'output.pdf');
  try {
    fs.writeFileSync(iccPath, getPdfASrgbIccProfile(), { mode: 0o600 });
    fs.writeFileSync(defPath, buildGhostscriptPdfADef(iccPath), { mode: 0o600 });
    fs.writeFileSync(inputPath, pdfFromHeader(pdfBuffer), { mode: 0o600 });

    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(GS_PDFA_TIMEOUT_MS, options.timeoutMs)
        : GS_PDFA_TIMEOUT_MS;

    const args = [
      '-P-',
      '-q',
      '-dNOPAUSE',
      '-dBATCH',
      '-dSAFER',
      `--permit-file-read=${iccPath}`,
      '-sDEVICE=pdfwrite',
      `-dPDFA=${part}`,
      '-dPDFACompatibilityPolicy=1',
      '-sColorConversionStrategy=RGB',
      '-dPassThroughJPEGImages=true',
      `-sOutputFile=${outputPath}`,
      defPath,
      inputPath,
    ];

    try {
      await launchSandboxedBinary(gs, args, {
        cwd: workDir,
        workDir,
        timeoutMs,
        maxBuffer: GS_PDFA_MAX_DIAGNOSTIC_BYTES,
        maxFileSize: ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE,
        memoryLimitMb: GS_PDFA_MEMORY_LIMIT_MB,
        networkIsolated: true,
        signal: options.signal,
        expectedOutputBytes: 0,
      });
    } catch (error: unknown) {
      throw mapGhostscriptPdfAError(error);
    }

    const output = readSandboxOutput(outputPath);
    const tail = output.subarray(Math.max(0, output.length - EOF_SEARCH_BYTES)).toString('latin1');
    if (!output.subarray(0, PDF_HEADER_SIGNATURE.length).equals(PDF_HEADER_SIGNATURE) || !tail.includes(PDF_EOF_MARKER)) {
      throw new PdfPostprocessError('PDF/A conversion failed: Ghostscript wrote an incomplete document.');
    }
    return output;
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort temporary workspace cleanup.
    }
  }
}
