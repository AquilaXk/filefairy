// First import on purpose: the flag must be set before any WebAssembly instance exists (docs/policy-decisions.md, entry 115).
import './wasm-import-wrappers';
import {
  ConversionOptions,
  ConversionResult,
  ConversionFailedError,
  EngineUnavailableError,
  PayloadLimitError,
  PdfAValidationError,
  UnsupportedOptionError,
  UnsupportedTargetError,
  type FormatDefinition,
} from '../types';
import { assertNotSubtitlePair } from './subtitle';
import { isArchiveRoutePair, isMediaRoutePair, isTaskDrivenMediaTarget } from './route-formats';
import { engineSourceFormat } from '../format-aliases';
import { normalizeFormat } from '../type-guards';
import { FORMAT_REGISTRY, sniffMimeTypeFromMagicBytes, isFormatCompatibleWithMagicBytes } from '../registry';
import { assertNotSpoofedFile } from '../security/file-guard';
import {
  convertImage,
  demosaicBayerCfa,
  decodeRawBayerSensor,
  type BayerPattern,
  type BayerSensorData,
} from './image';
import { convertImageSource } from './image-external-source';
import { convertDocument, extractTextFromPdf } from './document';
import { STRUCTURED_SHEET_SOURCES, convertData } from './data';
import {
  convertMedia,
  packageHlsDashMedia,
  resampleAudioSinc,
  encodeWebmContainer,
  encodeOpusContainer,
  packageAuthenticOpusPages,
  encodeOggContainer,
  LOSSY_PSYCHOACOUSTIC_FORMATS,
  detectFfmpegEnvironment,
  type FfmpegEnvironmentInfo,
  checkFfmpeg,
} from './media';
import { assertPdfExportOptions, pdfaMetadata, resolvePdfAConformance } from './pdf-export-options';
import { assertConversionOptionsObject } from './options-guard';
import { assertReadableInProcess, isPlainOfficeVariant } from './office/office-suite-sources';
import { convertOffice, formatSpreadsheetCellValue, parseBiff8Workbook, decodeRk } from './office';
import { buildOpenXpsPackage } from './openxps';
import {
  convertFont,
  convertFontToTrueType,
  convertFontToOpenTypeCff,
  cubicToQuadraticBezier,
  quadraticToCubicBezier,
} from './font';
import { convertVectorCad, svgToDxf, parseSvgPathToBezierPoints } from './vector-cad';
import {
  convertHwp,
  parseHwpDocument,
  buildHwpCompoundFile,
  parseHwpRecords,
  buildHwpRecord,
  decodeHwpText,
  decompressHwpStream,
  HWP_TAGS,
  convertHwpDocument,
} from './hwp';
import { isCfbfContainer, parseCfbf } from './cfbf-reader';
import {
  applyPdfWatermark,
  compressPdf,
  convertToPdfA,
  extractPdfPages,
  PDF_OPTIMIZE_PROFILES,
  protectPdf,
  verifyPdfA,
} from './pdf-postprocess';
import { requireVerapdf } from './pdf-postprocess/pdfa';
import { loadPdfLibDocument } from './pdf-lib-load';
import { rethrowSandboxUnavailable } from '../security/process-sandbox';
import {
  applyPdfADirectEnvelope,
  canSpeculativePdfADirect,
  convertOcrPdfToPdfAWithGhostscript,
  docHasTransparency,
  getPdfADirectExported,
  type DirectPdfAConformance,
} from './pdfa-direct-envelope';
import { pageSelectionSpec } from './page-range';
import { validatePdfProtectOptions } from './pdf-postprocess/protect';
import { remainingJobMs } from './job-time';
import {
  convertHwpx,
  parseHwpxDocument,
  buildHwpxContainer,
  isHwpxContainer,
  hwpxToHwp,
  hwpToHwpx,
  hwpxToMarkdown,
  markdownToHwpx,
  hwpxToPlainText,
} from './hwpx';
import {
  evaluateBSplineCurve,
  evaluateCubicBezier,
  evaluateCubicBezierDerivative,
  adaptiveTessellateCubicBezier,
  evaluateQuadraticBezier,
  cubicBezierToBSpline,
  tessellateSvgArc,
  coxDeBoorBasis,
  coxDeBoorBasisDerivative,
  evaluateAllBasis,
  evaluateAllBasisDerivatives,
} from './cad-nurbs';
import {
  encodeFlacStream,
  BitWriter,
} from './media-encoder';
import {
  decodeAudioBuffer,
  decodeWav,
  decodeFlac,
  type DecodedAudio,
  BitReader,
} from './media-decoder';
import {
  convertArchive,
  convertToArchive,
  createZipArchive,
  createTarArchive,
  extractTarArchive,
  extractZipArchive,
  createRarArchive,
  extractRarArchive,
  create7zArchive,
  create7zArchiveAsync,
  extract7zArchive,
  decompressLzma,
  decompressLzma2,
  compressLzma,
  compressLzma2,
  type LzmaCompressOptions,
  type LzmaCompressResult,
  isSplitArchive,
  parseSplitArchivePart,
  stitchMultiVolumeArchive,
  splitArchive,
  type SplitArchivePartInfo,
  type StitchedArchiveResult,
  createVirtualSpannedStream,
  stitchMultiVolumeToDisk,
  VirtualSpannedStream,
  MultiVolumeBufferOverflowError,
  MAX_STITCH_BUFFER_SIZE,
  validateAndSortSplitParts,
  extractWithSpannedStream7z,
  type VirtualSpannedPartSource,
  type VirtualSpannedStreamOptions,
  type SpannedArchiveMetadata,
  compressWithZstdDict,
  decompressWithZstdDict,
  getPretrainedDictionary,
  DATA_DICTIONARY_JSON_CSV,
  OFFICE_XML_DICTIONARY,
  ZSTD_DICT_MAGIC,
  ZSTD_OFFICE_DICT_MAGIC,
  type ZstdDictOptions,
  ZstdDictionaryStreamCompressor,
  createZstdDictionaryTransformStream,
  type ZstdDictionaryStreamOptions,
  getUnrarBinaryPath,
  ARCHIVE_SECURITY_LIMITS,
  canonicalEntryPath,
  write7zVarint,
  read7zVarint,
  compressXz,
  decompressXz,
  packXz,
  unpackXz,
  convertWithNative7z,
  get7zBinaryPath,
  inspectArchive,
  repairZipArchive,
  resolveArchiveEntryCollisions,
  matchArchiveGlob,
  validateMultiVolumeSequence,
} from './archive';
import { getXzBinaryPath } from './xz-native';

import { withConversionWarnings } from './conversion-warnings';
import { assertNotPandocPair } from './pandoc-pairs';
import { encodeBmp8 } from './bmp';
import {
  performOcr,
  generateSearchablePdf,
  exportHocr,
  exportAlto,
  parseHocr,
  parseAlto,
  inspectPdfPagesTextDensity,
  performSmartMultiPagePdfOcr,
  createLosslessSandwichPdfFromPdf,
} from './ocr';
import {
  generateFb2FromText,
  generateHwpFromText,
  SpreadsheetFormulaEvaluator,
  SpreadsheetDagEngine,
  renderDrawingMlToSvg,
  parseDrawingMlShapes,
} from './office';

export {
  createZipArchive,
  createTarArchive,
  extractTarArchive,
  extractZipArchive,
  createRarArchive,
  extractRarArchive,
  create7zArchive,
  create7zArchiveAsync,
  extract7zArchive,
  convertArchive,
  convertToArchive,
  convertMedia,
  packageHlsDashMedia,
  convertOffice,
  parseBiff8Workbook,
  decodeRk,
  buildOpenXpsPackage,
  convertDocument,
  extractTextFromPdf,
  convertImage,
  convertData,
  convertFont,
  convertVectorCad,
  svgToDxf,
  convertHwp,
  convertHwpDocument,
  convertHwpx,
  parseHwpxDocument,
  buildHwpxContainer,
  isHwpxContainer,
  hwpxToHwp,
  hwpToHwpx,
  hwpxToMarkdown,
  markdownToHwpx,
  hwpxToPlainText,
  parseHwpDocument,
  buildHwpCompoundFile,
  buildHwpRecord,
  isCfbfContainer,
  parseCfbf,
  parseHwpRecords,
  decodeHwpText,
  decompressHwpStream,
  HWP_TAGS,
  evaluateBSplineCurve,
  evaluateCubicBezier,
  evaluateCubicBezierDerivative,
  adaptiveTessellateCubicBezier,
  evaluateQuadraticBezier,
  cubicBezierToBSpline,
  tessellateSvgArc,
  coxDeBoorBasis,
  coxDeBoorBasisDerivative,
  evaluateAllBasis,
  evaluateAllBasisDerivatives,
  encodeFlacStream,
  BitWriter,
  parseSvgPathToBezierPoints,
  encodeBmp8,
  performOcr,
  generateSearchablePdf,
  exportHocr,
  exportAlto,
  parseHocr,
  parseAlto,
  inspectPdfPagesTextDensity,
  performSmartMultiPagePdfOcr,
  createLosslessSandwichPdfFromPdf,
  generateFb2FromText,
  generateHwpFromText,
  SpreadsheetFormulaEvaluator,
  SpreadsheetDagEngine,
  renderDrawingMlToSvg,
  parseDrawingMlShapes,
  decodeAudioBuffer,
  decodeWav,
  decodeFlac,
  decompressLzma,
  decompressLzma2,
  compressLzma,
  compressLzma2,
  type LzmaCompressOptions,
  type LzmaCompressResult,
  isSplitArchive,
  parseSplitArchivePart,
  stitchMultiVolumeArchive,
  splitArchive,
  type SplitArchivePartInfo,
  type StitchedArchiveResult,
  createVirtualSpannedStream,
  stitchMultiVolumeToDisk,
  VirtualSpannedStream,
  MultiVolumeBufferOverflowError,
  MAX_STITCH_BUFFER_SIZE,
  validateAndSortSplitParts,
  extractWithSpannedStream7z,
  type VirtualSpannedPartSource,
  type VirtualSpannedStreamOptions,
  type SpannedArchiveMetadata,
  compressWithZstdDict,
  decompressWithZstdDict,
  getPretrainedDictionary,
  DATA_DICTIONARY_JSON_CSV,
  OFFICE_XML_DICTIONARY,
  ZSTD_DICT_MAGIC,
  ZSTD_OFFICE_DICT_MAGIC,
  type ZstdDictOptions,
  ZstdDictionaryStreamCompressor,
  createZstdDictionaryTransformStream,
  type ZstdDictionaryStreamOptions,
  getUnrarBinaryPath,
  ARCHIVE_SECURITY_LIMITS,
  canonicalEntryPath,
  write7zVarint,
  read7zVarint,
  compressXz,
  decompressXz,
  packXz,
  unpackXz,
  convertWithNative7z,
  getXzBinaryPath,
  get7zBinaryPath,
  inspectArchive,
  repairZipArchive,
  resolveArchiveEntryCollisions,
  matchArchiveGlob,
  validateMultiVolumeSequence,
  detectFfmpegEnvironment,
  type FfmpegEnvironmentInfo,
  BitReader,
  demosaicBayerCfa,
  decodeRawBayerSensor,
  type BayerPattern,
  type BayerSensorData,
  convertFontToTrueType,
  convertFontToOpenTypeCff,
  cubicToQuadraticBezier,
  quadraticToCubicBezier,
  resampleAudioSinc,
  encodeWebmContainer,
  encodeOpusContainer,
  packageAuthenticOpusPages,
  encodeOggContainer,
  LOSSY_PSYCHOACOUSTIC_FORMATS,
  ConversionFailedError,
  checkFfmpeg,
  formatSpreadsheetCellValue,
  sniffMimeTypeFromMagicBytes,
  isFormatCompatibleWithMagicBytes,
  assertNotSpoofedFile,
};

export * from './color-quantizer';
export * from './dla-engine';
export {
  verifyWatertightManifoldMesh,
  HalfEdgeMesh,
  type HalfEdge,
  type MeshTopologyReport,
} from './cad-nurbs';

export {
  demosaicAmazeBayerCfa,
  demosaicAhdBayerCfa,
  applyIec61966SrgbGamma,
  inverseIec61966SrgbGamma,
  DEFAULT_D65_COLOR_MATRIX,
  STANDARD_ILLUMINANT_A_COLOR_MATRIX,
  STANDARD_ILLUMINANT_A_CCT,
  STANDARD_ILLUMINANT_D65_CCT,
  interpolateDualIlluminantColorMatrix,
  estimateCctFromWhiteBalance,
} from './image';

export async function convertFile(
  inputBuffer: Buffer,
  sourceFormat: string,
  targetFormat: string,
  options: ConversionOptions = {},
  originalFilename: string
): Promise<ConversionResult> {
  assertNotSubtitlePair(sourceFormat, targetFormat);
  assertNotPandocPair(engineSourceFormat(normalizeFormat(sourceFormat)), targetFormat);
  return await withConversionWarnings(() => convertFileInScope(inputBuffer, sourceFormat, targetFormat, options, originalFilename));
}

/**
 * Whether the office engine writes the spreadsheet target of a data source: it reads delimited text and JSON as sheets, while
 * Parquet, JSON Lines, YAML and XML are records that the data engine reads with the readers of its other table targets.
 */
function officeEngineWritesSheet(src: string, tgt: string): boolean {
  return !STRUCTURED_SHEET_SOURCES.has(src) && ['ods', 'xlsx', 'xls'].includes(tgt);
}

const VECTOR_CAD_DIRECT_SOURCES: ReadonlySet<string> = new Set([
  'eps', 'ps', 'dxf', 'dwg', 'dgn', 'step', 'stp', 'iges', 'igs', 'stl', 'obj',
  'cgm', 'cdr', 'dwf', 'dwfx', 'dws', 'dwt', 'emf', 'sk', 'sk1', 'svgz', 'vsd', 'wmf',
]);
const VECTOR_CAD_DIRECT_TARGETS: ReadonlySet<string> = new Set([
  'dxf', 'dwg', 'dwf', 'dwfx', 'step', 'stp', 'iges', 'igs', 'stl', 'obj', 'cgm', 'emf', 'wmf', 'svg',
]);

function isPdfInputFormat(src: string): boolean {
  return src === 'pdf' || src === 'pdfa';
}

function isVectorOrCadDirectSource(srcDef: FormatDefinition, src: string, tgt: string): boolean {
  if (isPdfInputFormat(src)) return false;
  return (
    srcDef.category === 'vector' ||
    srcDef.category === 'cad' ||
    VECTOR_CAD_DIRECT_SOURCES.has(src) ||
    VECTOR_CAD_DIRECT_TARGETS.has(tgt)
  );
}

function isDirectPdfPostProcessOnly(src: string, tgt: string, options: ConversionOptions): boolean {
  if (!isPdfInputFormat(src) || tgt !== 'pdf' || options.ocrEnabled) return false;
  return Boolean(
    options.optimize !== undefined ||
      options.watermark !== undefined ||
      resolvePdfAConformance(options) !== null ||
      options.protect !== undefined
  );
}

/**
 * The pages a PDF to PDF request keeps, as a page specification (policy entry 392), or undefined when it names none. `page`
 * is the one page of the `pages` grammar; both options must name the same text. The syntax is checked before any work.
 */
function pdfToPdfPagesSpec(src: string, tgt: string, options: ConversionOptions): string | undefined {
  if (!isPdfInputFormat(src) || tgt !== 'pdf') return undefined;
  return pageSelectionSpec(options);
}

/** Cuts the PDF result to the pages of `spec` (the edit of `pdfToPdfPagesSpec`); a request without a selection leaves it as it is. */
async function keepPdfPages(result: ConversionResult, spec: string | undefined, options: ConversionOptions): Promise<void> {
  if (spec === undefined) return;
  result.buffer = await extractPdfPages(result.buffer, spec, { password: options.password, confirmEditRights: options.confirmEditRights });
  result.size = result.buffer.length;
}

async function convertDocumentOrDirectPdf(
  inputBuffer: Buffer,
  src: string,
  tgt: string,
  options: ConversionOptions,
  originalFilename: string
): Promise<ConversionResult> {
  if (isDirectPdfPostProcessOnly(src, tgt, options)) {
    const baseName = originalFilename.replace(/\.[^/.]+$/, '') || 'document';
    return {
      buffer: inputBuffer,
      mimeType: 'application/pdf',
      filename: `${baseName}.pdf`,
      size: inputBuffer.length,
    };
  }
  return convertDocument(inputBuffer, src, tgt, options, originalFilename);
}

function shouldRouteToMedia(declaredSrc: string, category: string, tgt: string, options: ConversionOptions): boolean {
  return isMediaRoutePair(category, tgt) || isTaskDrivenMediaTarget(declaredSrc, tgt, options);
}

async function convertFileInScope(
  inputBuffer: Buffer,
  sourceFormat: string,
  targetFormat: string,
  options: ConversionOptions,
  originalFilename: string
): Promise<ConversionResult> {
  const declaredSrc = sourceFormat.toLowerCase().replace(/^\./, '').trim();
  // The pair is checked under the name the request gave; the converters below read the format that name stands for.
  const src = engineSourceFormat(declaredSrc);
  const tgt = targetFormat.toLowerCase().replace(/^\./, '').trim();
  assertConversionOptionsObject(options, tgt);

  if (!inputBuffer || inputBuffer.length === 0) {
    throw new ConversionFailedError('Conversion payload is empty. File buffer has 0 bytes.');
  }

  const srcDef = FORMAT_REGISTRY[declaredSrc];
  if (!srcDef) {
    throw new UnsupportedTargetError(`Unsupported source format: "${sourceFormat}". Please check available formats.`);
  }

  // Verify that the requested conversion is allowed in registry or is an option-driven media target
  const taskDrivenMedia = isTaskDrivenMediaTarget(declaredSrc, tgt, options);
  if (!srcDef.targetFormats.includes(tgt) && !taskDrivenMedia) {
    throw new UnsupportedTargetError(
      `Cannot convert from ${srcDef.name} (.${declaredSrc}) to target format .${tgt}. Available targets: ${srcDef.targetFormats.join(
        ', '
      )}`
    );
  }

  const pdfPagesSpec = pdfToPdfPagesSpec(src, tgt, options);

  // Fail-closed verification against spoofed file extensions using initial-byte MIME magic sniffing
  if (options.validateMagicBytes) {
    assertNotSpoofedFile(inputBuffer, src, originalFilename);
  }

  // 1. Archive routing (including archive sources or archive targets)
  if (isArchiveRoutePair(srcDef.category, src, tgt)) {
    return convertArchive(inputBuffer, src, tgt, options, originalFilename);
  }

  // 1b. Formats only the office suite imports (Works, WordPerfect, OpenOffice.org 1.x, Numbers, Publisher, e-books): the
  // in-process engine has no reader, and the bytes are never taken for text.
  assertReadableInProcess(src, inputBuffer);

  // 2. Media (Audio & Video) routing
  if (shouldRouteToMedia(declaredSrc, srcDef.category, tgt, options)) {
    return convertMedia(inputBuffer, src, tgt, options, originalFilename);
  }

  // 3. Font routing
  if (srcDef.category === 'font' || ['woff', 'woff2', 'ttf', 'otf', 'eot', 'svgfont'].includes(tgt)) {
    return convertFont(inputBuffer, src, tgt, options, originalFilename);
  }

  // 4. Vector & CAD routing (including EPS and PS)
  if (isVectorOrCadDirectSource(srcDef, src, tgt)) {
    return convertVectorCad(inputBuffer, src, tgt, options, originalFilename);
  }

  // 5. Data category routing (CSV, TSV, TAB, JSON, NDJSON, JSONL, YAML, XML)
  if (srcDef.category === 'data' || ['csv', 'tsv', 'tab', 'ndjson', 'jsonl', 'json', 'yaml', 'yml', 'xml'].includes(src)) {
    if (officeEngineWritesSheet(src, tgt)) {
      return convertOffice(inputBuffer, src, tgt, options, originalFilename);
    }
    return convertData(inputBuffer, src, tgt, options, originalFilename);
  }

  // 6. Office, Ebook, Presentation, and Spreadsheet container routing
  let res: ConversionResult;
  if (
    srcDef.category === 'ebook' ||
    srcDef.category === 'presentation' ||
    srcDef.category === 'spreadsheet' ||
    isPlainOfficeVariant(src) ||
    [
      'docx',
      'xlsx',
      'pptx',
      'epub',
      'mobi',
      'odp',
      'ods',
      'odt',
      'fodt',
      'xls',
      'fb2',
      'cbz',
      'et',
      'hwp',
      'hwpx',
      'lwp',
      'pub',
      'xps',
      'oxps',
      'odg',
      'odd',
      'htmlz',
      'txtz',
      'azw4',
      'cbc',
      'pml',
      'oeb',
      'pot',
      'potx',
      'pps',
      'ppsx',
      'ppt',
      'pptm',
      'dps',
      'key',
      'numbers',
      'pages',
    ].includes(src) ||
    ['docx', 'xlsx', 'epub', 'pptx', 'odp', 'ods', 'odt', 'xls', 'key', 'numbers', 'pages', 'azw3', 'lrf', 'mobi', 'oeb', 'pdb', 'hwp', 'hwpx'].includes(tgt)
  ) {
    res = await convertOffice(inputBuffer, src, tgt, options, originalFilename);
  } else {
    // 7. Routing by source category
    switch (srcDef.category) {
      case 'image':
        res = await convertImageSource(inputBuffer, tgt, options, originalFilename, src);
        break;

      case 'document':
      default:
        res = await convertDocumentOrDirectPdf(inputBuffer, src, tgt, options, originalFilename);
        break;
    }
  }

  await keepPdfPages(res, pdfPagesSpec, options);

  // 8. PDF Post-Processing: Watermark, Compression, PDF/A, and Protection
  if (tgt === 'pdf' || res.filename?.endsWith('.pdf')) {
    await applyPdfPostProcessing(res, options, { ocrPdfSource: isPdfInputFormat(src) && Boolean(options.ocrEnabled) });
  }

  return res;
}

/**
 * Rejects PDF output option combinations that cannot be honoured together. Callers run it before
 * converting so an incompatible request fails without spending conversion work.
 */
export function assertPdfPostProcessOptions(options: ConversionOptions): void {
  assertPdfExportOptions(options);
  if (options.optimize?.profile !== undefined && !PDF_OPTIMIZE_PROFILES.includes(options.optimize.profile)) {
    throw new UnsupportedOptionError(
      `The PDF optimize profile must be one of ${PDF_OPTIMIZE_PROFILES.join(', ')}; got ${JSON.stringify(options.optimize.profile)}.`
    );
  }
  if (options.protect !== undefined) {
    validatePdfProtectOptions(options.protect);
  }
  if (resolvePdfAConformance(options) && options.protect) {
    // ISO 19005 forbids encryption in PDF/A files.
    throw new UnsupportedOptionError('PDF/A output cannot be encrypted; remove either the pdfa or the protect option.');
  }
}

async function trySpeculativePdfADirect(
  pdf: Buffer,
  conformance: DirectPdfAConformance
): Promise<{ buffer: Buffer; pdfaValidated: true; conformanceLevel: DirectPdfAConformance } | null> {
  try {
    const doc = await loadPdfLibDocument(pdf, { updateMetadata: false });
    if (!canSpeculativePdfADirect(doc)) return null;
    applyPdfADirectEnvelope(doc, { conformance, hasTransparency: docHasTransparency(doc) });
    const candidate = Buffer.from(await doc.save({ useObjectStreams: false }));
    const verdict = await verifyPdfA(candidate, conformance);
    return { buffer: candidate, pdfaValidated: verdict.pdfaValidated, conformanceLevel: conformance };
  } catch (err: unknown) {
    rethrowSandboxUnavailable(err);
    if (err instanceof EngineUnavailableError || err instanceof PayloadLimitError) throw err;
    if (err instanceof PdfAValidationError) return null;
    return null;
  }
}

async function applyOcrPdfToPdfA(
  pdf: Buffer,
  conformance: DirectPdfAConformance,
  options: ConversionOptions
): Promise<{ buffer: Buffer; pdfaValidated: boolean; conformanceLevel: string }> {
  // Policy #151: fail closed before doing conversion work if veraPDF is unavailable.
  requireVerapdf();
  const speculative = await trySpeculativePdfADirect(pdf, conformance);
  if (speculative !== null) return speculative;

  try {
    const gsPdf = await convertOcrPdfToPdfAWithGhostscript(pdf, conformance, {
      signal: options.signal,
      timeoutMs: remainingJobMs(options),
    });
    const verdict = await verifyPdfA(gsPdf, conformance);
    return { buffer: gsPdf, pdfaValidated: verdict.pdfaValidated, conformanceLevel: verdict.conformanceLevel };
  } catch (err: unknown) {
    if (err instanceof EngineUnavailableError && err.engineName === 'ghostscript') {
      return convertToPdfA(pdf, { ...options.pdfa, conformance });
    }
    throw err;
  }
}

/**
 * PDF post-processing shared by every conversion route: watermark, compression, PDF/A, then protection.
 * Updates `result.buffer` and `result.size` in place; a result without a buffer is left untouched.
 */
export async function applyPdfPostProcessing(
  result: ConversionResult,
  options: ConversionOptions,
  /**
   * `pdfaExported`: the PDF is already a PDF/A export of the requested level, so it is not converted again.
   * `ocrPdfSource`: the PDF originated from `pdf -> pdf` OCR, enabling Phase 2 speculative/GS PDF/A-2b/3b.
   */
  state: { pdfaExported?: boolean; ocrPdfSource?: boolean } = {}
): Promise<void> {
  if (!Buffer.isBuffer(result.buffer)) return;
  assertPdfPostProcessOptions(options);
  const pdfaLevel = state.pdfaExported ? null : resolvePdfAConformance(options);
  if (!options.watermark && options.optimize === undefined && !pdfaLevel && !options.protect) return;
  let pdf = result.buffer;
  // The password and the rights confirmation of the request reach the edits, in case the PDF being edited is encrypted.
  const access = { password: options.password, confirmEditRights: options.confirmEditRights };
  let accessApplied = false;
  // Watermark and compression run before PDF/A: any edit after the PDF/A conversion would break conformance.
  if (options.watermark) {
    pdf = await applyPdfWatermark(pdf, options.watermark, access);
    accessApplied = true;
  }
  if (options.optimize !== undefined) {
    const compressed = await compressPdf(
      pdf,
      options.optimize,
      accessApplied ? {} : access,
      { signal: options.signal, remainingMs: remainingJobMs(options) }
    );
    pdf = compressed.buffer;
    result.metadata = { ...result.metadata, pdfOptimized: compressed.optimized };
    accessApplied = true;
  }
  if (pdfaLevel) {
    const directExported = getPdfADirectExported(result);
    const noPriorMutatingStep = !options.watermark && options.optimize === undefined;
    if (noPriorMutatingStep && directExported === pdfaLevel) {
      const verdict = await verifyPdfA(pdf, pdfaLevel);
      result.metadata = { ...result.metadata, ...pdfaMetadata(verdict.pdfaValidated, verdict.conformanceLevel) };
    } else if (
      noPriorMutatingStep &&
      state.ocrPdfSource === true &&
      (pdfaLevel === 'pdfa-2b' || pdfaLevel === 'pdfa-3b')
    ) {
      const pdfaRes = await applyOcrPdfToPdfA(pdf, pdfaLevel, options);
      pdf = pdfaRes.buffer;
      result.metadata = { ...result.metadata, ...pdfaMetadata(pdfaRes.pdfaValidated, pdfaRes.conformanceLevel) };
    } else {
      const pdfaRes = await convertToPdfA(pdf, { ...options.pdfa, conformance: pdfaLevel });
      pdf = pdfaRes.buffer;
      result.metadata = { ...result.metadata, ...pdfaMetadata(pdfaRes.pdfaValidated, pdfaRes.conformanceLevel) };
    }
  }
  if (options.protect) {
    pdf = await protectPdf(pdf, options.protect, accessApplied ? {} : access);
  }
  result.buffer = pdf;
  result.size = pdf.length;
}

export * from './page-range';
export * from './ctl';
export * from './pdf-postprocess';


