import { AudioCodec, ConversionOptions, FormatCategory } from '@/lib/types';
import { CLIENT_FORMAT_REGISTRY } from '@/lib/registry-client';
import { isVectorizePair, sanitizeVectorizeOptions } from '@/lib/conversions/raster-vectorize-options';
import {
  FFMPEG_VIDEO_CONTAINERS,
  resolveAudioCapabilities,
  resolveSelectableVideoCodecs,
  sanitizeVideoOptionsForTarget,
} from './media-capabilities';

export {
  FFMPEG_VIDEO_CONTAINERS,
  resolveAudioCapabilities,
  resolveSelectableVideoCodecs,
  sanitizeVideoOptionsForTarget,
};
export {
  isLosslessAudioTarget,
  resolveAllowedVideoCodecs,
  type AudioCapabilities,
  type SelectableVideoCodec,
} from './media-capabilities';

export type PasswordMode = 'archive-encrypt' | 'archive-reencrypt' | 'pdf-decrypt';

export const DEFAULT_OPTIONS: ConversionOptions = {};

const IMAGE_CATEGORIES: ReadonlyArray<FormatCategory> = ['image', 'vector', 'cad'];
const ENCRYPTABLE_ARCHIVES: ReadonlySet<string> = new Set(['zip', '7z']);
const DECRYPTABLE_ARCHIVES: ReadonlySet<string> = new Set(['zip', '7z', 'rar']);
const TIFF_SOURCES: ReadonlySet<string> = new Set(['tiff', 'tif']);
const TEXT_PDF_ORIENTATION_SOURCES: ReadonlySet<string> = new Set([
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'xhtml',
  'hwp',
]);
const HTML_CHROME_PDF_SOURCES: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml']);

const SHEET_WORKBOOK_TARGETS: ReadonlySet<string> = new Set(['xlsx', 'ods', 'xls']);
const XLSX_TABULAR_SOURCES: ReadonlySet<string> = new Set([
  'xlsx',
  'xlsm',
  'xltx',
  'xltm',
  'numbers',
  'sdc',
  'qpw',
]);
const SHEET_INDEX_TARGETS: ReadonlySet<string> = new Set(['csv', 'tsv', 'json', 'html', 'xps']);
const DELIMITER_CSV_OUTPUT_SOURCES: ReadonlySet<string> = new Set([
  'xlsx',
  'xlsm',
  'xltx',
  'xltm',
  'xls',
  'xlt',
  'ods',
  'ots',
  'et',
  'docx',
  'numbers',
  'sdc',
  'qpw',
]);

const ZIP_PRINTABLE_ASCII_PATTERN = /^[\x20-\x7E]+$/;
const MAX_ZIP_PASSWORD_LENGTH = 99;
const MAX_GENERAL_PASSWORD_LENGTH = 256;

export const OCR_TARGETS: ReadonlySet<string> = new Set([
  'pdf',
  'hocr',
  'alto',
  'txt',
  'md',
  'docx',
  'rtf',
  'html',
]);

function inCategories(
  category: FormatCategory | undefined,
  allowed: ReadonlyArray<FormatCategory>
): boolean {
  return Boolean(category && allowed.includes(category));
}

export function resolvePasswordMode(sourceFormat: string, targetFormat: string): PasswordMode | null {
  const src = sourceFormat.toLowerCase();
  const tgt = targetFormat.toLowerCase();
  if (ENCRYPTABLE_ARCHIVES.has(tgt)) {
    return DECRYPTABLE_ARCHIVES.has(src) ? 'archive-reencrypt' : 'archive-encrypt';
  }
  if (src === 'pdf' || src === 'pdfa') return 'pdf-decrypt';
  return null;
}

function isImageCapablePair(
  sourceCategory: FormatCategory | undefined,
  targetCategory: FormatCategory | undefined,
  tgt: string
): boolean {
  if (sourceCategory === 'video' || sourceCategory === 'audio') return false;
  if (inCategories(targetCategory, IMAGE_CATEGORIES)) return true;
  return inCategories(sourceCategory, IMAGE_CATEGORIES) && tgt === 'pdf';
}

function computeMediaCaps(
  sourceCategory: FormatCategory | undefined,
  targetCategory: FormatCategory | undefined,
  tgt: string,
  traced: boolean
) {
  const showVideo = FFMPEG_VIDEO_CONTAINERS.has(tgt);
  const showVideoCodec = resolveSelectableVideoCodecs(tgt).length > 0;
  // A traced picture takes only the tracer's options: an SVG has no pixel size or quality.
  const showImage = !showVideo && !traced && isImageCapablePair(sourceCategory, targetCategory, tgt);
  const hasAudioSource = sourceCategory === 'video' || sourceCategory === 'audio';
  const showAudio =
    (targetCategory === 'audio' && tgt !== 'dss') || (targetCategory === 'video' && hasAudioSource);
  return { showVideo, showVideoCodec, showImage, showAudio };
}

/**
 * The targets, besides the page-image targets and SVG, whose conversion of a PDF takes the `pages` of the request: the readers of the
 * document and e-book targets, the OCR markup writers, PostScript, DXF and the metafiles (EMF, WMF), and PDF itself (which keeps those pages).
 */
const PDF_PAGE_SELECTING_TARGETS: ReadonlySet<string> = new Set([
  'pdf', 'txt', 'html', 'md', 'docx', 'xlsx', 'xls', 'pptx', 'rtf', 'doc', 'ppt',
  'epub', 'azw3', 'mobi', 'lrf', 'oeb', 'pdb', 'hocr', 'alto', 'json', 'ps', 'dxf', 'odd', 'emf', 'wmf',
]);

function canSelectSourcePages(
  src: string,
  tgt: string,
  targetCategory: FormatCategory | undefined
): boolean {
  // The tracer reads the first page of a TIFF.
  if (TIFF_SOURCES.has(src)) return !isVectorizePair(src, tgt);
  return (src === 'pdf' || src === 'pdfa') && (targetCategory === 'image' || tgt === 'svg' || PDF_PAGE_SELECTING_TARGETS.has(tgt));
}

function canConfigurePdfOrientation(
  src: string,
  tgt: string,
  sourceCategory: FormatCategory | undefined
): boolean {
  if (tgt !== 'pdf' || src === 'pdf' || src === 'pdfa') return false;
  return sourceCategory === 'image' || TEXT_PDF_ORIENTATION_SOURCES.has(src);
}

function computeDocumentCaps({
  src,
  tgt,
  sourceCategory,
  targetCategory,
  operation,
  captureEnabled = true,
}: {
  src: string;
  tgt: string;
  sourceCategory: FormatCategory | undefined;
  targetCategory: FormatCategory | undefined;
  operation?: string;
  captureEnabled?: boolean;
}) {
  const canSelectPages = canSelectSourcePages(src, tgt, targetCategory);
  const canConfigureLayout = canConfigurePdfOrientation(src, tgt, sourceCategory);
  const canSelectHtmlPdfEngine = captureEnabled && tgt === 'pdf' && HTML_CHROME_PDF_SOURCES.has(src);
  const isPdfInput = src === 'pdf' || src === 'pdfa';
  const isPdfJson = isPdfInput && tgt === 'json';
  const canConfigureOcr = ((isPdfInput || sourceCategory === 'image') && OCR_TARGETS.has(tgt)) || isPdfJson;
  const ocrAlwaysEnabled = tgt === 'hocr' || tgt === 'alto' || isPdfJson;
  const canConfigureOcrPdfOptions = canConfigureOcr && tgt === 'pdf';
  const canConfigurePdfOptimize = (src === 'pdf' || src === 'pdfa') && tgt === 'pdf' && operation === 'compress';
  const canConfigurePdfa = tgt === 'pdf' && operation === 'pdfa';
  const showDocument =
    canSelectPages ||
    canConfigureLayout ||
    canSelectHtmlPdfEngine ||
    canConfigureOcr ||
    canConfigurePdfOptimize ||
    canConfigurePdfa;
  return {
    canSelectPages,
    canConfigureLayout,
    canSelectHtmlPdfEngine,
    canConfigureOcr,
    ocrAlwaysEnabled,
    canConfigureOcrPdfOptions,
    canConfigurePdfOptimize,
    canConfigurePdfa,
    showDocument,
  };
}

function canConfigureTableDelimiter(
  src: string,
  tgt: string,
  targetCategory: FormatCategory | undefined
): boolean {
  if (!tgt || targetCategory === 'archive') return false;
  if (src === 'csv') return true;
  if (src === 'tsv' || src === 'tab') return !SHEET_WORKBOOK_TARGETS.has(tgt);
  if (tgt === 'csv') return DELIMITER_CSV_OUTPUT_SOURCES.has(src);
  return false;
}

function computeDataCaps(
  src: string,
  tgt: string,
  targetCategory: FormatCategory | undefined
) {
  const canConfigureDelimiter = canConfigureTableDelimiter(src, tgt, targetCategory);
  const canConfigureSheetIndex = XLSX_TABULAR_SOURCES.has(src) && SHEET_INDEX_TARGETS.has(tgt);
  const showData = canConfigureDelimiter || canConfigureSheetIndex;
  return { canConfigureDelimiter, canConfigureSheetIndex, showData };
}

export function computeVisibleSections(
  sourceFormat: string,
  targetFormat: string,
  operation?: string,
  captureEnabled = true
) {
  const src = sourceFormat.toLowerCase();
  const tgt = targetFormat.toLowerCase();
  const sourceCategory = CLIENT_FORMAT_REGISTRY[src]?.category;
  const targetCategory = tgt ? CLIENT_FORMAT_REGISTRY[tgt]?.category : undefined;
  const showVectorize = isVectorizePair(src, tgt);
  const media = computeMediaCaps(sourceCategory, targetCategory, tgt, showVectorize);
  const doc = computeDocumentCaps({ src, tgt, sourceCategory, targetCategory, operation, captureEnabled });
  const data = computeDataCaps(src, tgt, targetCategory);
  const passwordMode = resolvePasswordMode(src, tgt);
  const showArchive = targetCategory === 'archive' && tgt !== 'tar';
  const hasAny = [
    showVectorize,
    media.showImage,
    doc.showDocument,
    passwordMode !== null,
    media.showVideo,
    media.showAudio,
    data.showData,
    showArchive,
  ].some(Boolean);
  return { src, tgt, targetCategory, showVectorize, ...media, ...doc, ...data, passwordMode, showArchive, hasAny };
}

export type VisibleOptionsSections = ReturnType<typeof computeVisibleSections>;

function applySanitizedImageOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (!visible.showImage) return;
  if (options.width !== undefined) next.width = options.width;
  if (options.height !== undefined) next.height = options.height;
  if (options.fit !== undefined) next.fit = options.fit;
  if (options.quality !== undefined) next.quality = options.quality;
  if (options.stripMetadata === true) next.stripMetadata = true;
}

function applySanitizedVectorizeOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (!visible.showVectorize) return;
  const vectorize = sanitizeVectorizeOptions(options.vectorize);
  if (vectorize) next.vectorize = vectorize;
}

const VALID_OCR_MODES: ReadonlySet<string> = new Set(['skip_text', 'skip-text', 'redo', 'force']);

function applySanitizedOcrOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (!visible.canConfigureOcr) return;
  if (visible.ocrAlwaysEnabled) {
    if (options.ocrLanguage?.trim()) next.ocrLanguage = options.ocrLanguage;
    if (typeof options.ocrDetectOrientation === 'boolean') {
      next.ocrDetectOrientation = options.ocrDetectOrientation;
    }
    if (options.ocrMode && VALID_OCR_MODES.has(options.ocrMode)) {
      next.ocrMode = options.ocrMode;
    }
    return;
  }
  if (options.ocrEnabled === true) {
    next.ocrEnabled = true;
    next.ocrLanguage = options.ocrLanguage || 'eng';
    if (options.ocrDeskew === true) next.ocrDeskew = true;
    if (typeof options.ocrDetectOrientation === 'boolean') {
      next.ocrDetectOrientation = options.ocrDetectOrientation;
    }
    if (options.ocrMode && VALID_OCR_MODES.has(options.ocrMode)) {
      next.ocrMode = options.ocrMode;
    }
  }
}

function applySanitizedPdfaOptions(next: ConversionOptions, options: ConversionOptions, visible: VisibleOptionsSections): void {
  if (options.pdfa && visible.tgt === 'pdf') next.pdfa = options.pdfa;
}

function applySanitizedPdfOptimizeOptions(next: ConversionOptions, options: ConversionOptions, visible: VisibleOptionsSections): void {
  if (options.optimize?.profile && (visible.src === 'pdf' || visible.src === 'pdfa') && visible.tgt === 'pdf') {
    next.optimize = { profile: options.optimize.profile };
  }
}

function applySanitizedDocumentOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (visible.canSelectPages && options.pages?.trim()) {
    next.pages = options.pages.trim();
  }
  if (
    visible.canConfigureLayout &&
    (options.orientation === 'portrait' || options.orientation === 'landscape')
  ) {
    next.orientation = options.orientation;
  }
  if (
    visible.canSelectHtmlPdfEngine &&
    (options.engine === 'libreoffice' || options.engine === 'chrome')
  ) {
    next.engine = options.engine;
  }
  applySanitizedOcrOptions(next, options, visible);
  applySanitizedPdfaOptions(next, options, visible);
  applySanitizedPdfOptimizeOptions(next, options, visible);
}

function hasForbiddenPasswordChars(value: string): boolean {
  if (value.includes('\r') || value.includes('\n') || value.includes('\0')) return true;
  let cursor = 0;
  while (cursor < value.length) {
    const code = value.codePointAt(cursor) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return true;
    cursor += code > 0xffff ? 2 : 1;
  }
  return false;
}

export function isValidPasswordForTarget(password: string, targetFormat: string): boolean {
  if (targetFormat.toLowerCase() === 'zip') {
    return (
      password.length > 0 &&
      password.length <= MAX_ZIP_PASSWORD_LENGTH &&
      ZIP_PRINTABLE_ASCII_PATTERN.test(password)
    );
  }
  return (
    password.length > 0 &&
    password.length <= MAX_GENERAL_PASSWORD_LENGTH &&
    !hasForbiddenPasswordChars(password)
  );
}

/** Why a password cannot be used for a pair; the options copy words each one (`options.password.errors.<problem>`). */
export type PasswordProblem = 'zipCharset' | 'forbiddenChars' | 'tooLong';

export function getPasswordValidationError(
  sourceFormat: string,
  targetFormat: string,
  password: string | undefined
): PasswordProblem | null {
  if (!password || resolvePasswordMode(sourceFormat, targetFormat) === null) return null;
  if (isValidPasswordForTarget(password, targetFormat)) return null;
  if (targetFormat.toLowerCase() === 'zip') return 'zipCharset';
  if (hasForbiddenPasswordChars(password)) return 'forbiddenChars';
  return 'tooLong';
}

function applySanitizedSecurityAndArchiveOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (visible.passwordMode !== null && options.password) {
    next.password = options.password;
  }
  if (visible.showArchive && options.compressionLevel !== undefined) {
    next.compressionLevel = options.compressionLevel;
  }
}

const AUDIO_CODEC_OMITTED_KEYS: ReadonlySet<string> = new Set(['codec']);

function copyDefinedFields(
  source: Record<string, unknown>,
  omittedKeys: ReadonlySet<string>
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(source)) {
    if (val !== undefined && !omittedKeys.has(key)) clean[key] = val;
  }
  return clean;
}

function applySanitizedVideoOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (!visible.showVideo) return;
  const sanitized = sanitizeVideoOptionsForTarget(options, visible.tgt);
  if (sanitized.videoCodec !== undefined) next.videoCodec = sanitized.videoCodec;
  if (sanitized.videoFps !== undefined) next.videoFps = sanitized.videoFps;
  if (sanitized.video !== undefined) next.video = sanitized.video;
}

function sanitizeAudioEncodingOptions(
  audio: ConversionOptions['audio'],
  allowedCodecs: ReadonlyArray<AudioCodec>
): ConversionOptions['audio'] {
  if (!audio) return undefined;
  const clean = copyDefinedFields(audio as Record<string, unknown>, AUDIO_CODEC_OMITTED_KEYS);
  if (audio.codec && allowedCodecs.includes(audio.codec)) {
    clean.codec = audio.codec;
  }
  return Object.keys(clean).length > 0 ? (clean as NonNullable<ConversionOptions['audio']>) : undefined;
}

function applySanitizedAudioOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (!visible.showAudio) return;
  const initialCaps = resolveAudioCapabilities(visible.tgt, options.audio?.codec);
  const cleanAudio = sanitizeAudioEncodingOptions(options.audio, initialCaps.allowedCodecs);
  if (cleanAudio) next.audio = cleanAudio;
  const effectiveCaps = resolveAudioCapabilities(visible.tgt, cleanAudio?.codec);
  if (effectiveCaps.canConfigureBitrate && options.audioBitrate) {
    next.audioBitrate = options.audioBitrate;
  }
  if (
    options.audioSampleRate !== undefined &&
    effectiveCaps.allowedSampleRates.includes(options.audioSampleRate)
  ) {
    next.audioSampleRate = options.audioSampleRate;
  }
  if (
    options.audioChannels !== undefined &&
    effectiveCaps.allowedChannels.includes(options.audioChannels)
  ) {
    next.audioChannels = options.audioChannels;
  }
  if (options.audioVolume !== undefined && options.audioVolume !== 100) {
    next.audioVolume = options.audioVolume;
  }
}

function trimBoundaryText(value: string | number | undefined): string | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  return value?.trim() || undefined;
}

function applySanitizedTrimOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (!visible.showVideo && !visible.showAudio) return;
  const start = trimBoundaryText(options.trim?.start);
  const end = trimBoundaryText(options.trim?.end);
  if (start === undefined && end === undefined) return;
  next.trim = {
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
  };
}

function applySanitizedDataOptions(
  next: ConversionOptions,
  options: ConversionOptions,
  visible: VisibleOptionsSections
): void {
  if (visible.canConfigureDelimiter && options.delimiter) {
    next.delimiter = options.delimiter;
  }
  if (
    visible.canConfigureSheetIndex &&
    options.sheetIndex !== undefined &&
    options.sheetIndex >= 0
  ) {
    next.sheetIndex = options.sheetIndex;
    next.sheetMode = 'index';
  }
}

/**
 * The options a file starts with on a page that does one operation with its files: text recognition for `/pdf-ocr` (an image
 * is read too, and a PDF is not just compressed), a PDF/A export for `/pdfa-converter`. A target the operation does not
 * apply to drops the option, as it does when the target changes; a file with no target yet keeps it until one is chosen.
 */
export function startingOptionsFor(operation: string | undefined, sourceFormat: string, targetFormat: string): ConversionOptions {
  let wanted: ConversionOptions = {};
  if (operation === 'ocr') wanted = { ocrEnabled: true };
  else if (operation === 'pdfa') wanted = { pdfa: {} };
  else if (operation === 'compress' && sourceFormat.toLowerCase() === 'pdf') wanted = { optimize: { profile: 'web' } };
  if (!targetFormat) return { ...DEFAULT_OPTIONS, ...wanted };
  return sanitizeOptionsForPair({ ...DEFAULT_OPTIONS, ...wanted }, sourceFormat, targetFormat);
}

export function sanitizeOptionsForPair(
  options: ConversionOptions,
  sourceFormat: string,
  targetFormat: string,
  captureEnabled = true
): ConversionOptions {
  if (!targetFormat.trim()) return {};
  const visible = computeVisibleSections(sourceFormat, targetFormat, undefined, captureEnabled);
  const next: ConversionOptions = {};
  applySanitizedVectorizeOptions(next, options, visible);
  applySanitizedImageOptions(next, options, visible);
  applySanitizedDocumentOptions(next, options, visible);
  applySanitizedSecurityAndArchiveOptions(next, options, visible);
  applySanitizedVideoOptions(next, options, visible);
  applySanitizedAudioOptions(next, options, visible);
  applySanitizedTrimOptions(next, options, visible);
  applySanitizedDataOptions(next, options, visible);
  return next;
}
