import type { ConversionOptions, FormatCategory, ResourceClass } from '../types';
import { isPricingEnabled } from '../billing/config';
import { getFormatByExtension } from '../registry';
import { isEngineId, type EngineId } from '../conversions/engine-ids';
import { RAW_CAMERA_FORMATS } from '../conversions/raw-formats';
import { isVectorizePair } from '../conversions/raster-vectorize-options';

export type { ResourceClass };
export const RESOURCE_CLASSES: readonly ResourceClass[] = ['light', 'cpu', 'memory', 'gpu'] as const;
export const VERSIONED_ENGINE_QUEUE_PREFIX = 'easyconvert-jobs:engine:';
const VERSIONED_ENGINE_TOKEN_PREFIX = 'engine:';
const VERSIONED_ENGINE_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,48}$/;
const MAX_VERSIONED_ENGINE_QUEUE_NAME_LENGTH = 64;

export interface VersionedEngineQueueSpec {
  readonly engine: EngineId;
  readonly version: string;
  readonly queueName: string;
}

const RESOURCE_CLASS_RANK: Readonly<Record<ResourceClass, number>> = {
  light: 0,
  cpu: 1,
  memory: 2,
  gpu: 3,
};

/** Formats whose CAD/3D geometry kernels require the high-memory lane (supplements `category === 'cad'`). */
const CAD_FORMATS: ReadonlySet<string> = new Set([
  'step',
  'stp',
  'iges',
  'igs',
  'dxf',
  'dwg',
  'dgn',
  'dwf',
  'dwfx',
  'dws',
  'dwt',
  'brep',
  'stl',
  'obj',
  'ply',
  'gltf',
  'glb',
  'fbx',
  '3ds',
]);

/** Categories whose native engines (FFmpeg, LibreOffice, Calibre, 7-Zip) require the CPU lane by default. */
const CPU_CATEGORIES: ReadonlySet<FormatCategory> = new Set([
  'video',
  'audio',
  'presentation',
  'spreadsheet',
  'ebook',
  'archive',
]);

/** Pure text and lightweight markup document formats that run safely in the light lane when small. */
const LIGHT_DOCUMENT_FORMATS: ReadonlySet<string> = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'html',
  'htm',
  'xhtml',
  'rst',
  'log',
  'man',
  'hocr',
  'alto',
]);

/** Lightweight vector formats that render in-process without LibreOffice/Ghostscript/Inkscape. */
const LIGHT_VECTOR_FORMATS: ReadonlySet<string> = new Set(['svg', 'svgz']);

/** Native layered/print/HDR image formats that decode through heavy external engines. */
const HEAVY_IMAGE_FORMATS: ReadonlySet<string> = new Set(['psd', 'psb', 'xcf', 'ai', 'eps', 'exr']);

/** Fallback format sets for extensions not registered in FORMAT_REGISTRY. */
const FALLBACK_CPU_FORMATS: ReadonlySet<string> = new Set([
  'mp4',
  'webm',
  'mkv',
  'avi',
  'mov',
  'wmv',
  'flv',
  'm4v',
  '3gp',
  'ts',
  'm2ts',
  'vob',
  'ogv',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'rtf',
  'pdf',
  'hwp',
  'hwpx',
  'epub',
  'zip',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'rar',
  'zst',
  'zstd',
  'mp3',
  'wav',
  'aac',
  'ogg',
  'flac',
  'm4a',
  'wma',
  'opus',
  'aiff',
]);

const MEMORY_SIZE_THRESHOLD_BYTES = 50 * 1024 * 1024; // 50 MiB
const CPU_SIZE_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MiB

const COMPOUND_ARCHIVE_EXT_PATTERN = /\.(tar\.(?:gz|bz2|bz|xz|zst|7z|lz|lzma|lzo|z))$/i;

export type ResourceConversionOptions = ConversionOptions & {
  hwaccel?: unknown;
  redact?: { dpi?: number };
  thumbnail?: { format?: string };
};

export function heaviestResourceClass(a: ResourceClass, b: ResourceClass): ResourceClass {
  return RESOURCE_CLASS_RANK[a] >= RESOURCE_CLASS_RANK[b] ? a : b;
}

function normalizeFormatToken(format: string | undefined): string {
  return (format || '').trim().toLowerCase().replace(/^\./, '');
}

/** Extracts a format token from a filename or storage key, preserving compound tar extensions. */
export function extractFormatFromFilename(filename: string | undefined): string | undefined {
  if (!filename) return undefined;
  const clean = filename.split('?')[0].split('#')[0];
  const base = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1).trim();
  if (!base) return undefined;
  const compound = COMPOUND_ARCHIVE_EXT_PATTERN.exec(base);
  if (compound) return compound[1].toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

function hasExplicitGpuOption(options?: ResourceConversionOptions): boolean {
  return Boolean(options?.useWebGpu || options?.gpuAcceleration || options?.hwaccel);
}

function hasHighDpiOption(options?: ResourceConversionOptions): boolean {
  const topDpi = options?.dpi;
  if (typeof topDpi === 'number' && topDpi >= 300) return true;
  const redactDpi = options?.redact?.dpi;
  return typeof redactDpi === 'number' && redactDpi >= 300;
}

function isMemoryFormat(ext: string, category: FormatCategory | undefined, isSource: boolean): boolean {
  if (CAD_FORMATS.has(ext) || category === 'cad') return true;
  if (isSource && RAW_CAMERA_FORMATS.has(ext)) return true;
  return false;
}

function isCpuFormat(ext: string, category: FormatCategory | undefined): boolean {
  if (!ext || ext === 'bin') return false;
  if (category !== undefined) {
    if (CPU_CATEGORIES.has(category)) return true;
    if (category === 'document') return !LIGHT_DOCUMENT_FORMATS.has(ext);
    if (category === 'vector') return !LIGHT_VECTOR_FORMATS.has(ext);
    if (category === 'image') return HEAVY_IMAGE_FORMATS.has(ext);
    return false;
  }
  return HEAVY_IMAGE_FORMATS.has(ext) || FALLBACK_CPU_FORMATS.has(ext);
}

/**
 * Resolves the target resource class ('light' | 'cpu' | 'memory' | 'gpu') for a conversion job
 * based on input/target formats, registry categories, payload size, and conversion options.
 *
 * Software video transcoding routes to `'cpu'` so deployments running `--profile split` without a GPU
 * host never enqueue into an unsubscribed `'gpu'` queue. Only explicit GPU acceleration options route
 * to `'gpu'`.
 */
export function resolveResourceClass(
  sourceFormat: string,
  targetFormat: string,
  sizeBytes?: number,
  options?: ResourceConversionOptions
): ResourceClass {
  const src = normalizeFormatToken(sourceFormat);
  const tgt = normalizeFormatToken(targetFormat);
  const srcDef = src ? getFormatByExtension(src) : undefined;
  const tgtDef = tgt ? getFormatByExtension(tgt) : undefined;

  // 1. Explicit GPU acceleration requests
  if (hasExplicitGpuOption(options)) {
    return 'gpu';
  }

  // 2. High-Memory Operations (OCR, high-DPI rasterization/redaction, CAD/B-Rep, RAW Camera Sensors)
  if (
    options?.ocrEnabled ||
    hasHighDpiOption(options) ||
    isMemoryFormat(src, srcDef?.category, true) ||
    isMemoryFormat(tgt, tgtDef?.category, false)
  ) {
    return 'memory';
  }

  // 3. Raster to SVG: the tracer may run for 120 s in 2 GB whatever the file size (CPU lane has 10 GB / 3 slots).
  if (isVectorizePair(src, tgt)) {
    return 'cpu';
  }

  if (sizeBytes !== undefined && sizeBytes > MEMORY_SIZE_THRESHOLD_BYTES) {
    return 'memory';
  }

  // 4. CPU-Bound Heavy Processing (Video, Audio, Office/Non-Text Docs, Ebooks, Archives, Heavy Vector/Image, or > 10 MiB)
  if (isCpuFormat(src, srcDef?.category) || isCpuFormat(tgt, tgtDef?.category)) {
    return 'cpu';
  }
  if (sizeBytes !== undefined && sizeBytes > CPU_SIZE_THRESHOLD_BYTES) {
    return 'cpu';
  }

  // 5. Registry-level explicit resourceClass override
  if (tgtDef?.resourceClass) {
    return tgtDef.resourceClass;
  }
  if (srcDef?.resourceClass) {
    return srcDef.resourceClass;
  }

  // 6. Default lightweight conversion (plain text, markup, data, fonts, small web images, subtitles)
  return 'light';
}

/**
 * Returns canonical queue name for a given resource class.
 */
export function resolveQueueName(resourceClass: ResourceClass): string {
  return `easyconvert-jobs:${resourceClass}`;
}

/** Returns true when `queueName` identifies a dedicated versioned engine lane (`easyconvert-jobs:engine:<id>@<ver>`). */
export function isVersionedEngineQueueName(queueName: string): boolean {
  return queueName.startsWith(VERSIONED_ENGINE_QUEUE_PREFIX);
}

/**
 * Returns canonical queue name for a pinned engine + version pair (`easyconvert-jobs:engine:<id>@<ver>`),
 * or null if either value is missing or contains unsafe characters.
 */
export function resolveVersionedEngineQueueName(
  engine: string | undefined,
  engineVersion: string | undefined
): string | null {
  if (typeof engine !== 'string' || typeof engineVersion !== 'string') return null;
  const normalizedEngine = engine.trim().toLowerCase();
  const trimmedVersion = engineVersion.trim();
  if (!isEngineId(normalizedEngine) || !VERSIONED_ENGINE_VERSION_PATTERN.test(trimmedVersion)) {
    return null;
  }
  const queueName = `${VERSIONED_ENGINE_QUEUE_PREFIX}${normalizedEngine}@${trimmedVersion}`;
  return queueName.length <= MAX_VERSIONED_ENGINE_QUEUE_NAME_LENGTH ? queueName : null;
}

/**
 * Parses an optional `WORKER_QUEUES` token or canonical queue name (`engine:<id>@<ver>` or
 * `easyconvert-jobs:engine:<id>@<ver>`) into its validated engine, version, and canonical queue name.
 */
export function parseVersionedEngineQueueToken(rawToken: string): VersionedEngineQueueSpec | null {
  const trimmed = rawToken.trim();
  const lower = trimmed.toLowerCase();
  let specBody: string;
  if (lower.startsWith(VERSIONED_ENGINE_QUEUE_PREFIX)) {
    specBody = trimmed.slice(VERSIONED_ENGINE_QUEUE_PREFIX.length);
  } else if (lower.startsWith(VERSIONED_ENGINE_TOKEN_PREFIX)) {
    specBody = trimmed.slice(VERSIONED_ENGINE_TOKEN_PREFIX.length);
  } else {
    return null;
  }
  const atIndex = specBody.indexOf('@');
  if (atIndex <= 0 || specBody.indexOf('@', atIndex + 1) !== -1) return null;
  const engine = specBody.slice(0, atIndex).trim().toLowerCase();
  const version = specBody.slice(atIndex + 1).trim();
  const queueName = resolveVersionedEngineQueueName(engine, version);
  if (!queueName || !isEngineId(engine)) return null;
  return { engine, version, queueName };
}

/**
 * Maps account tier ('paid' | 'free') to scheduling priority. When pricing is suspended (`PRICING_ENABLED=false`,
 * docs/policy-decisions.md, entry 660), all callers share uniform priority 1. When pricing is enabled, a paid account
 * is served first (entry 285). BullMQ priority: 1 (highest) to 3 (lowest).
 */
export function tierToPriority(tier?: string): number {
  if (!isPricingEnabled()) return 1;
  return (tier || '').toLowerCase().trim() === 'paid' ? 1 : 3;
}

const PURE_IO_NODE_OPS: ReadonlySet<string> = new Set([
  'import.upload',
  'import.url',
  'import.base64',
  'import.raw',
  'import.s3',
  'import.gcs',
  'import.azure-blob',
  'import.sftp',
  'import.webdav',
  'import.swift',
  'export.url',
  'export.s3',
  'export.gcs',
  'export.azure-blob',
  'export.sftp',
  'export.webdav',
  'export.swift',
  'export.internal',
]);

/** Returns true when a graph node op always routes statically to `'light'` regardless of input size or format. */
export function isStaticLightNodeOp(op: string | undefined): boolean {
  return Boolean(op && PURE_IO_NODE_OPS.has(op));
}

const MEMORY_NODE_OPS: ReadonlySet<string> = new Set(['ocr', 'capture.website']);
const CPU_NODE_OPS: ReadonlySet<string> = new Set(['archive.create', 'archive.extract', 'media.package']);
const PDF_CPU_NODE_OPS: ReadonlySet<string> = new Set([
  'pdf.redact',
  'pdf.watermark',
  'pdf.protect',
  'pdf.unlock',
  'pdf.split-pages',
  'pdf.extract-pages',
  'pdf.delete-pages',
  'pdf.reorder-pages',
  'pdf.rotate-pages',
]);

export interface NodeResourceContext {
  /** Known formats (extensions or format ids) of upstream input artifacts. */
  inputFormats?: readonly string[];
  /** Total input payload size in bytes, when known. */
  sizeBytes?: number;
}

export interface NodeResourceSpec {
  op?: string;
  input?: unknown;
  inputFormat?: string;
  targetFormat?: string;
  filename?: string;
  storageKey?: string;
  key?: string;
  path?: string;
  url?: string;
  options?: ResourceConversionOptions;
}

function resolveAcrossInputs(
  inputs: readonly string[],
  targetFor: (src: string) => string,
  sizeBytes: number | undefined,
  options: ResourceConversionOptions | undefined
): ResourceClass {
  let cls: ResourceClass = 'light';
  for (const src of inputs) {
    cls = heaviestResourceClass(cls, resolveResourceClass(src, targetFor(src), sizeBytes, options));
  }
  return cls;
}

function collectInputFormats(node: NodeResourceSpec, context?: NodeResourceContext): string[] {
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    const clean = normalizeFormatToken(raw);
    if (clean && clean !== 'bin' && !out.includes(clean)) out.push(clean);
  };
  push(node.inputFormat);
  if (context?.inputFormats) {
    for (const fmt of context.inputFormats) push(fmt);
  }
  return out;
}

function resolveSignNodeClass(
  sizeBytes: number | undefined,
  options: ResourceConversionOptions | undefined
): ResourceClass {
  if (hasExplicitGpuOption(options)) return 'gpu';
  if (sizeBytes !== undefined && sizeBytes > MEMORY_SIZE_THRESHOLD_BYTES) return 'memory';
  if (sizeBytes !== undefined && sizeBytes > CPU_SIZE_THRESHOLD_BYTES) return 'cpu';
  return 'light';
}

function resolveWithInputsOrFallback(
  inputs: readonly string[],
  fallbackSource: string,
  targetFor: (src: string) => string,
  sizeBytes: number | undefined,
  options: ResourceConversionOptions | undefined
): ResourceClass {
  if (inputs.length > 0) {
    return resolveAcrossInputs(inputs, targetFor, sizeBytes, options);
  }
  return resolveResourceClass(fallbackSource, targetFor(fallbackSource), sizeBytes, options);
}

function resolveTransformNodeClass(
  op: string,
  node: NodeResourceSpec,
  inputs: readonly string[],
  sizeBytes: number | undefined,
  options: ResourceConversionOptions | undefined
): ResourceClass {
  if (op === 'convert') {
    const tgt = node.targetFormat || 'bin';
    return resolveWithInputsOrFallback(inputs, 'bin', () => tgt, sizeBytes, options);
  }
  if (op === 'optimize' || op === 'metadata' || op === 'metadata.write') {
    return resolveWithInputsOrFallback(inputs, 'bin', (src) => src, sizeBytes, options);
  }
  if (op === 'watermark') {
    return resolveWithInputsOrFallback(inputs, 'pdf', (src) => src, sizeBytes, options);
  }
  if (op === 'merge') {
    const tgt = node.targetFormat || 'pdf';
    return resolveWithInputsOrFallback(inputs, tgt, () => tgt, sizeBytes, options);
  }
  if (op === 'thumbnail') {
    const tgt = node.targetFormat || options?.thumbnail?.format || 'png';
    return resolveWithInputsOrFallback(inputs, 'bin', () => tgt, sizeBytes, options);
  }
  return resolveResourceClass('bin', 'bin', sizeBytes, options);
}

/**
 * Resolves the resource class for a graph node ('light' | 'cpu' | 'memory' | 'gpu'), using known
 * input artifact formats and byte sizes when supplied so heavy inputs are never routed to `'light'`.
 */
export function resolveNodeResourceClass(
  node: NodeResourceSpec | null | undefined,
  context?: NodeResourceContext
): ResourceClass {
  const op = node?.op;
  if (!op || PURE_IO_NODE_OPS.has(op)) return 'light';

  const sizeBytes = context?.sizeBytes;
  const options = node.options;
  const inputs = collectInputFormats(node, context);

  if (op === 'pdf.sign') return resolveSignNodeClass(sizeBytes, options);
  if (MEMORY_NODE_OPS.has(op)) return hasExplicitGpuOption(options) ? 'gpu' : 'memory';
  if (CPU_NODE_OPS.has(op)) {
    const tgt = node.targetFormat || (op === 'media.package' ? 'zip' : 'bin');
    const resolved = resolveWithInputsOrFallback(inputs, 'bin', () => tgt, sizeBytes, options);
    return heaviestResourceClass('cpu', resolved);
  }
  if (PDF_CPU_NODE_OPS.has(op)) return resolveResourceClass('pdf', 'pdf', sizeBytes, options);
  return resolveTransformNodeClass(op, node, inputs, sizeBytes, options);
}

function firstNodeInputId(rawInput: unknown): string | undefined {
  if (Array.isArray(rawInput)) {
    return typeof rawInput[0] === 'string' ? rawInput[0] : undefined;
  }
  return typeof rawInput === 'string' ? rawInput : undefined;
}

function allNodeInputIds(rawInput: unknown): string[] {
  if (Array.isArray(rawInput)) {
    return rawInput.filter((id): id is string => typeof id === 'string');
  }
  return typeof rawInput === 'string' ? [rawInput] : [];
}

/** Best-effort static inference of a node's output format from its graph declaration. */
function inferStaticOutputFormat(
  nodes: Readonly<Record<string, NodeResourceSpec>>,
  nodeId: string,
  visited: Set<string> = new Set()
): string | undefined {
  if (visited.has(nodeId)) return undefined;
  visited.add(nodeId);
  const node = nodes[nodeId];
  if (!node) return undefined;
  const op = node.op;
  if (typeof node.targetFormat === 'string' && node.targetFormat) return normalizeFormatToken(node.targetFormat);
  if (op === 'ocr' || op?.startsWith('pdf.')) {
    return op === 'pdf.split-pages' ? 'zip' : 'pdf';
  }
  if (op === 'metadata') return 'json';
  if (op === 'archive.create' || op === 'media.package') return 'zip';
  if (op === 'thumbnail') return normalizeFormatToken(node.options?.thumbnail?.format) || 'png';
  if (typeof node.inputFormat === 'string' && node.inputFormat) return normalizeFormatToken(node.inputFormat);

  const nameCandidate = node.filename || node.storageKey || node.key || node.path || node.url;
  const fromName = extractFormatFromFilename(nameCandidate);
  if (fromName) return fromName;

  if (op === 'optimize' || op === 'watermark' || op === 'metadata.write') {
    const firstInput = firstNodeInputId(node.input);
    if (firstInput) return inferStaticOutputFormat(nodes, firstInput, visited);
  }
  return undefined;
}

/**
 * Resolves a graph node's resource class using static upstream format inference from the graph
 * definition (for pre-execution queue selection, telemetry subscriptions, and cancel fallback).
 */
export function resolveGraphNodeResourceClass(
  nodes: Readonly<Record<string, NodeResourceSpec>>,
  nodeId: string,
  context?: NodeResourceContext
): ResourceClass {
  const node = nodes[nodeId];
  if (!node) return 'light';
  if (context?.inputFormats && context.inputFormats.length > 0) {
    return resolveNodeResourceClass(node, context);
  }
  const depIds = allNodeInputIds(node.input);
  const inferred: string[] = [];
  for (const depId of depIds) {
    const fmt = inferStaticOutputFormat(nodes, depId);
    if (fmt && !inferred.includes(fmt)) inferred.push(fmt);
  }
  return resolveNodeResourceClass(node, {
    ...context,
    ...(inferred.length > 0 ? { inputFormats: inferred } : {}),
  });
}
