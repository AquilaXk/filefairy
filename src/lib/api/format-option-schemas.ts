import { ConversionOptionsSchema } from './contracts/schemas';
import { getFormatByExtension } from '../registry';
import { isVectorizePair } from '../conversions/raster-vectorize-options';
import type { EngineId } from '../conversions/engine-ids';
import type { FormatCategory, FormatDefinition } from '../types';

/** The JSON Schema a conversion pair, or one of its engines, publishes in `GET /api/formats`. */
export interface ConversionOptionJsonSchema {
  type: 'object';
  description: string;
  additionalProperties: boolean;
  properties: Record<string, unknown>;
}

const CUSTOM_KEYWORD_PREFIXES = ['x-filefairy-', 'x-easyconvert-'] as const;

function stripCustomKeywords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCustomKeywords);
  if (value === null || typeof value !== 'object') return value;
  const clean: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (CUSTOM_KEYWORD_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    clean[key] = stripCustomKeywords(child);
  }
  return clean;
}

const BASE_PROPERTIES = stripCustomKeywords(ConversionOptionsSchema.properties) as Record<string, unknown>;
const OPTION_KEYS: ReadonlySet<string> = new Set(Object.keys(BASE_PROPERTIES));
const ENGINE_OPTIONS = ['engine', 'engineVersion'] as const;
const LIBREOFFICE_ONLY_OPTIONS = new Set(['libreOfficeFilter', 'imageDpi', 'jpegQuality', 'losslessImageCompression']);

const IMAGE_OPTIONS = [
  'quality', 'optimizePng', 'width', 'height', 'fit', 'kernel', 'stripMetadata', 'background', 'dpi',
  'colorDepth', 'colors', 'palette', 'dither', 'quantizer', 'ditherMethod', 'allowEmbeddedPreview',
  'outputDepth', 'gainMap', 'tiffCompression', 'toneMap',
];
const AUDIO_OPTIONS = ['audio', 'audioBitrate', 'audioChannels', 'audioSampleRate', 'audioVolume'];
const VIDEO_OPTIONS = [
  'video', 'videoResolution', 'videoFps', 'videoCodec', 'videoBitrate', 'fastStart', 'aspectRatio',
  'disableHwaccel', 'trim', 'duration', 'subtitles', 'thumbnail', 'packaging', 'toneMap',
];
const ARCHIVE_OPTIONS = [
  'compressionLevel', 'archiveCoder', 'splitVolumeBytes', 'zstdDict', 'useNative7z', 'solid',
  'password', 'collisionPolicy', 'entries', 'skipLinks', 'repair',
];
const DATA_OPTIONS = [
  'delimiter', 'encoding', 'bom', 'escapeFormulas', 'hasHeaders', 'sheetMode', 'sheetIndex',
  'range', 'lineEnding', 'recalculate', 'preserveTables', 'language',
];
const DOCUMENT_OPTIONS = [
  'page', 'pages', 'multiPageOutput', 'pageCount', 'password', 'confirmEditRights', 'orientation',
  'preserveTables', 'language', 'layout', 'ocrEnabled', 'ocrLanguage', 'ocrMode', 'ocrDetectOrientation',
  'ocrDeskew', 'ocrEngineMarkup', 'ocrDensityThreshold', 'pdfStandard', 'pdfVersion', 'pdfa',
];
const PDF_TARGET_OPTIONS = [
  ...DOCUMENT_OPTIONS, 'watermark', 'protect', 'sign', 'redact', 'optimize', 'losslessImageCompression',
  'imageDpi', 'jpegQuality', 'libreOfficeFilter',
];
const OCR_OPTIONS = [
  'ocrEnabled', 'ocrLanguage', 'ocrMode', 'ocrDetectOrientation', 'ocrDeskew', 'ocrEngineMarkup',
  'ocrDensityThreshold',
];
const OCR_TARGETS: ReadonlySet<string> = new Set(['pdf', 'hocr', 'alto', 'txt', 'md', 'docx', 'rtf', 'html']);
const OFFICE_SOURCE_CATEGORIES: ReadonlySet<FormatCategory> = new Set([
  'document', 'presentation', 'spreadsheet', 'ebook',
]);

const CATEGORY_OPTIONS: Record<FormatCategory, readonly string[]> = {
  image: [...IMAGE_OPTIONS, 'page', 'multiPageOutput', 'ocrEnabled', 'ocrLanguage', 'ocrMode'],
  vector: [...IMAGE_OPTIONS, 'page', 'pages', 'multiPageOutput'],
  cad: ['outputUnit', 'autocadVersion', 'allLayouts', ...IMAGE_OPTIONS],
  audio: [...AUDIO_OPTIONS, 'trim', 'duration'],
  video: [...VIDEO_OPTIONS, ...AUDIO_OPTIONS],
  subtitle: ['language', 'encoding', 'lineEnding'],
  document: DOCUMENT_OPTIONS,
  ebook: DOCUMENT_OPTIONS,
  spreadsheet: [...DATA_OPTIONS, 'pages', 'page', 'sheetMode', 'sheetIndex', 'range', 'recalculate'],
  presentation: ['orientation', 'preserveTables', 'language', 'pdfStandard', 'pdfVersion', 'pdfa'],
  data: DATA_OPTIONS,
  archive: ARCHIVE_OPTIONS,
  font: [],
};

function addKnown(target: Set<string>, keys: readonly string[]): void {
  for (const key of keys) {
    if (OPTION_KEYS.has(key)) target.add(key);
  }
}

function addDeclaredOptions(target: Set<string>, format: FormatDefinition | undefined): void {
  if (!format) return;
  if (format.optionsSchema === undefined) {
    addKnown(target, CATEGORY_OPTIONS[format.category] ?? []);
    return;
  }
  for (const [key, enabled] of Object.entries(format.optionsSchema)) {
    if (enabled && OPTION_KEYS.has(key)) target.add(key);
  }
}

function collectPairOptionKeys(source: string, target: string): Set<string> {
  const sourceDef = getFormatByExtension(source);
  const targetDef = getFormatByExtension(target);
  const keys = new Set<string>(ENGINE_OPTIONS);
  addDeclaredOptions(keys, targetDef);
  if (targetDef) addKnown(keys, CATEGORY_OPTIONS[targetDef.category] ?? []);

  if (isVectorizePair(source, target)) addKnown(keys, ['vectorize']);
  if (target === 'pdf') addKnown(keys, PDF_TARGET_OPTIONS);
  if (OCR_TARGETS.has(target)) addKnown(keys, OCR_OPTIONS);
  if (source === 'pdf' || source === 'pdfa') {
    addKnown(keys, ['page', 'pages', 'multiPageOutput', 'pageCount', 'password', 'confirmEditRights']);
    if (target === 'json') addKnown(keys, OCR_OPTIONS);
  }
  if ((source === 'pdf' || source === 'pdfa') && (target === 'zip' || target === '7z')) {
    addKnown(keys, ['password']);
  }
  if (sourceDef && OFFICE_SOURCE_CATEGORIES.has(sourceDef.category)) {
    addKnown(keys, ['orientation', 'imageDpi', 'jpegQuality', 'pdfStandard', 'pdfVersion', 'pdfa', 'watermark', 'protect', 'losslessImageCompression', 'libreOfficeFilter']);
  }
  if (sourceDef?.category === 'image') addKnown(keys, ['page', 'ocrEnabled', 'ocrLanguage', 'ocrMode']);
  return keys;
}

function buildSchema(
  source: string,
  target: string,
  keys: ReadonlySet<string>,
  label: string,
  engineId: EngineId | undefined,
  pairEngineIds: readonly EngineId[]
): ConversionOptionJsonSchema {
  const properties: Record<string, unknown> = {};
  for (const key of [...keys].sort((first, second) => first.localeCompare(second))) {
    const definition = BASE_PROPERTIES[key];
    if (definition !== undefined) properties[key] = definition;
  }
  const baseEngine = properties.engine as Record<string, unknown> | undefined;
  if (baseEngine) {
    properties.engine = engineId === undefined
      ? { ...baseEngine, enum: [...pairEngineIds] }
      : { ...baseEngine, const: engineId };
  }
  return {
    type: 'object',
    description: `Options for converting ${source} to ${target}${label}.`,
    additionalProperties: true,
    properties,
  };
}

/** Options schema of a conversion pair; `engine` accepts the pair's engines (the default first). */
export function buildPairOptionsSchema(
  source: string,
  target: string,
  engineIds: readonly EngineId[]
): ConversionOptionJsonSchema {
  const keys = collectPairOptionKeys(source, target);
  return buildSchema(
    source,
    target,
    keys,
    engineIds.length > 0 ? ` (${engineIds.join(', ')})` : '',
    undefined,
    engineIds
  );
}

/** Options schema of one engine of a conversion pair: pair options with `engine` fixed to that engine. */
export function buildEngineOptionsSchema(
  source: string,
  target: string,
  engineId: EngineId
): ConversionOptionJsonSchema {
  const keys = collectPairOptionKeys(source, target);
  if (engineId !== 'libreoffice') {
    for (const key of LIBREOFFICE_ONLY_OPTIONS) keys.delete(key);
  }
  if (engineId === 'chrome' && target === 'pdf') {
    addKnown(keys, ['capture']);
  }
  return buildSchema(source, target, keys, ` with engine ${engineId}`, engineId, [engineId]);
}
