import { isPricingEnabled } from '@/lib/billing/config';
import { CAPTURE_OUTPUT_FORMATS, websiteCaptureEnabled } from '@/lib/capture/capture-enabled';
import { ConversionOptionsSchema } from '@/lib/api/contracts/schemas';
import { buildEngineOptionsSchema, buildPairOptionsSchema, type ConversionOptionJsonSchema } from '@/lib/api/format-option-schemas';
import { BUILT_IN_ENGINE, ENGINE_IDS, ENGINE_NAMES, type EngineId } from '@/lib/conversions/engine-ids';
import {
  ARCHIVE_CREATE_FORMATS,
  chargeSpecOf,
  EXPORT_OPERATIONS,
  GRAPH_OPERATIONS,
  IMPORT_OPERATIONS,
  MEDIA_PACKAGE_OUTPUT_FORMAT,
  MERGE_FORMATS,
  METADATA_WRITE_FORMATS,
  PDF_SPLIT_OUTPUT_FORMAT,
  TARGET_FORMAT_REQUIRED_OPERATIONS,
  THUMBNAIL_FORMATS,
  type ChargeSpec,
  type GraphOperation,
} from '@/lib/jobs/graph-operations';
import { publicOperationName } from '@/lib/jobs/named-tasks';
import { getLiveWorkerEngines, isQueueOnlyWebMode } from '@/lib/queue/worker-presence';
import { getAllFormats, getFormatByExtension, getFormatsByCategory } from '@/lib/registry';
import { UNAVAILABLE_STORAGE_PROVIDERS } from '@/lib/storage/adapters/adapter-interface';
import type { FormatDefinition } from '@/lib/types';
import {
  buildEngineVersions,
  describeEngines,
  enginesForPair,
  installedEngineVersion,
  type EngineDescription,
  type EngineVersionInfo,
} from '@/worker/engine-registry';

export const FORMATS_CACHE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
};
export const FORMATS_NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
};

export type OperationCategory = 'import' | 'process' | 'export';

export type OperationsIncludeOption = 'options_schema' | 'engine_versions';

export const ALLOWED_OPERATIONS_INCLUDES: readonly OperationsIncludeOption[] = [
  'options_schema',
  'engine_versions',
];

export interface PairEngineEntry {
  id: EngineId;
  name: string;
  version?: string;
  versions: EngineVersionInfo[];
  default: boolean;
  available: boolean;
  optionsSchema: ConversionOptionJsonSchema;
}

export interface PairCatalogEntry {
  source: string;
  target: string;
  optionsSchema: ConversionOptionJsonSchema;
  engines: PairEngineEntry[];
}

export interface OperationEngineEntry {
  id: EngineId;
  name: string;
  available: boolean;
  version?: string;
  versions?: EngineVersionInfo[];
}

export interface OperationOptionsSchema {
  type: 'object';
  description: string;
  additionalProperties: boolean;
  properties: Record<string, unknown>;
}

export interface OperationCatalogEntry {
  id: GraphOperation;
  operation: string;
  category: OperationCategory;
  available: boolean;
  billing: ChargeSpec;
  targetFormatRequired: boolean;
  inputFormats: readonly string[] | 'any';
  outputFormats: readonly string[] | 'any';
  engines: OperationEngineEntry[];
  optionsSchema?: OperationOptionsSchema;
}

interface OperationSpec {
  readonly engines: readonly EngineId[];
  readonly inputFormats: readonly string[] | 'any';
  readonly outputFormats: readonly string[] | 'any';
  readonly optionKeys: readonly string[];
  readonly storageProvider?: string;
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

const CLEAN_CONVERSION_OPTION_PROPS = stripCustomKeywords(
  ConversionOptionsSchema.properties
) as Record<string, unknown>;

/**
 * Resolves the engines offered by this deployment. In `WEB_EXECUTION_MODE=queue-only` (`webslim`),
 * reads the native engine inventory published by live worker replicas over Redis so stateless web
 * containers report accurate worker availability and versions instead of local binary absence.
 */
export async function resolveDeploymentEngines(): Promise<{ engines: EngineDescription[]; cacheable: boolean }> {
  if (isQueueOnlyWebMode()) {
    const fleet = await getLiveWorkerEngines();
    if (fleet !== null) {
      const builtInVersion = await installedEngineVersion(BUILT_IN_ENGINE);
      return {
        cacheable: true,
        engines: ENGINE_IDS.map((id) => {
          if (id === BUILT_IN_ENGINE) {
            return {
              id,
              name: ENGINE_NAMES[id],
              installed: true,
              ...(builtInVersion === undefined ? {} : { version: builtInVersion }),
              versions: buildEngineVersions(builtInVersion),
            };
          }
          const entry = fleet.get(id);
          return {
            id,
            name: ENGINE_NAMES[id],
            installed: entry?.installed ?? false,
            ...(entry?.version === undefined ? {} : { version: entry.version }),
            versions: buildEngineVersions(entry?.versions ?? buildEngineVersions(entry?.version)),
          };
        }),
      };
    }
    return { engines: await describeEngines(), cacheable: false };
  }
  return { engines: await describeEngines(), cacheable: true };
}

/** The engines of one pair, each with its installed version and whether its program is installed on the serving tier. */
export function pairEntry(
  source: string,
  target: string,
  engineById: ReadonlyMap<EngineId, EngineDescription>
): PairCatalogEntry {
  const formatAvailable =
    getFormatByExtension(source)?.available !== false &&
    getFormatByExtension(target)?.available !== false;
  const pairEngines = enginesForPair(source, target);
  const engines = pairEngines.map(({ id, default: isDefault }) => {
    const info = engineById.get(id);
    return {
      id,
      name: ENGINE_NAMES[id],
      ...(info?.version === undefined ? {} : { version: info.version }),
      versions: info?.versions ?? [],
      default: isDefault,
      available: formatAvailable && (info?.installed ?? false),
      optionsSchema: buildEngineOptionsSchema(source, target, id),
    };
  });
  const optionsSchema = buildPairOptionsSchema(
    source,
    target,
    pairEngines.map((entry) => entry.id)
  );
  return { source, target, optionsSchema, engines };
}

/** Builds pair engine entries filtered by optional source, target, and engine criteria. */
export function buildFormatPairs(options: {
  source?: FormatDefinition;
  target?: FormatDefinition;
  displayedFormats: readonly FormatDefinition[];
  engineFilter?: EngineId;
  engineById: ReadonlyMap<EngineId, EngineDescription>;
}): PairCatalogEntry[] {
  const pairs: PairCatalogEntry[] = [];
  for (const def of options.source ? [options.source] : options.displayedFormats) {
    for (const targetId of def.targetFormats) {
      if (options.target && targetId !== options.target.id) continue;
      const entry = pairEntry(def.id, targetId, options.engineById);
      if (options.engineFilter === undefined || entry.engines.some((e) => e.id === options.engineFilter)) {
        pairs.push(entry);
      }
    }
  }
  return pairs;
}

const OCR_INPUT_FORMATS: readonly string[] = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'tif', 'tiff', 'bmp', 'gif'];
const OPTIMIZE_FORMATS: readonly string[] = [
  'pdf', 'png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg', 'mp4', 'webm', 'mov', 'mp3', 'wav', 'flac', 'ogg',
];
const WATERMARK_FORMATS: readonly string[] = [
  'pdf', 'png', 'jpg', 'jpeg', 'webp', 'avif', 'tif', 'tiff', 'mp4', 'webm', 'mov',
];
const PDF_ONLY: readonly string[] = ['pdf'];
const MEDIA_PACKAGE_INPUT_FORMATS: readonly string[] = [
  ...getFormatsByCategory('video').map((f) => f.id),
  ...getFormatsByCategory('audio').map((f) => f.id),
];
const ARCHIVE_INPUT_FORMATS: readonly string[] = getFormatsByCategory('archive').map((f) => f.id);
const ALL_CONVERTIBLE_SOURCES: readonly string[] = getAllFormats()
  .filter((f) => f.targetFormats.length > 0)
  .map((f) => f.id);
const ALL_CONVERTIBLE_TARGETS: readonly string[] = [
  ...new Set(getAllFormats().flatMap((f) => f.targetFormats)),
];

const OCR_OPTION_KEYS = [
  'ocrEnabled',
  'ocrLanguage',
  'ocrMode',
  'ocrDetectOrientation',
  'ocrDeskew',
  'ocrEngineMarkup',
  'ocrDensityThreshold',
] as const;

function buildOperationSpecs(): Readonly<Record<GraphOperation, OperationSpec>> {
  const storageImport = (provider: string): OperationSpec => ({
    engines: [BUILT_IN_ENGINE],
    inputFormats: [],
    outputFormats: 'any',
    optionKeys: [],
    storageProvider: provider,
  });
  const storageExport = (provider: string): OperationSpec => ({
    engines: [BUILT_IN_ENGINE],
    inputFormats: 'any',
    outputFormats: [],
    optionKeys: [],
    storageProvider: provider,
  });
  const pdfOp = (optionKeys: readonly string[], outputFormats: readonly string[] = PDF_ONLY): OperationSpec => ({
    engines: [BUILT_IN_ENGINE],
    inputFormats: PDF_ONLY,
    outputFormats,
    optionKeys,
  });

  return {
    'import.upload': { engines: [BUILT_IN_ENGINE], inputFormats: [], outputFormats: 'any', optionKeys: [] },
    'import.url': { engines: [BUILT_IN_ENGINE], inputFormats: [], outputFormats: 'any', optionKeys: [] },
    'import.base64': { engines: [BUILT_IN_ENGINE], inputFormats: [], outputFormats: 'any', optionKeys: [] },
    'import.raw': { engines: [BUILT_IN_ENGINE], inputFormats: [], outputFormats: 'any', optionKeys: [] },
    'import.s3': storageImport('s3'),
    'import.gcs': storageImport('gcs'),
    'import.azure-blob': storageImport('azure-blob'),
    'import.sftp': storageImport('sftp'),
    'import.webdav': storageImport('webdav'),
    'import.swift': storageImport('swift'),
    convert: {
      engines: ENGINE_IDS,
      inputFormats: ALL_CONVERTIBLE_SOURCES,
      outputFormats: ALL_CONVERTIBLE_TARGETS,
      optionKeys: Object.keys(CLEAN_CONVERSION_OPTION_PROPS),
    },
    ocr: {
      engines: [BUILT_IN_ENGINE, 'poppler'],
      inputFormats: OCR_INPUT_FORMATS,
      outputFormats: PDF_ONLY,
      optionKeys: OCR_OPTION_KEYS,
    },
    optimize: {
      engines: [BUILT_IN_ENGINE, 'ghostscript', 'ffmpeg'],
      inputFormats: OPTIMIZE_FORMATS,
      outputFormats: OPTIMIZE_FORMATS,
      optionKeys: ['optimize', 'quality', 'optimizePng', 'stripMetadata', 'imageDpi', 'jpegQuality'],
    },
    thumbnail: {
      engines: [BUILT_IN_ENGINE, 'ffmpeg', 'poppler'],
      inputFormats: 'any',
      outputFormats: [...THUMBNAIL_FORMATS],
      optionKeys: ['thumbnail', 'width', 'height', 'fit', 'quality', 'page'],
    },
    'media.package': {
      engines: ['ffmpeg'],
      inputFormats: MEDIA_PACKAGE_INPUT_FORMATS,
      outputFormats: [MEDIA_PACKAGE_OUTPUT_FORMAT],
      optionKeys: ['packaging', 'video', 'audio', 'subtitles'],
    },
    watermark: {
      engines: [BUILT_IN_ENGINE, 'ffmpeg'],
      inputFormats: WATERMARK_FORMATS,
      outputFormats: WATERMARK_FORMATS,
      optionKeys: ['watermark'],
    },
    'pdf.watermark': pdfOp(['watermark']),
    'pdf.protect': pdfOp(['protect']),
    'pdf.unlock': pdfOp(['password']),
    'pdf.split-pages': pdfOp(['pages', 'page'], [PDF_SPLIT_OUTPUT_FORMAT]),
    'pdf.extract-pages': pdfOp(['pages', 'page']),
    'pdf.delete-pages': pdfOp(['pages', 'page']),
    'pdf.reorder-pages': pdfOp(['pages']),
    'pdf.rotate-pages': pdfOp(['pages', 'orientation']),
    'pdf.sign': pdfOp(['sign']),
    'pdf.redact': pdfOp(['redact']),
    merge: {
      engines: [BUILT_IN_ENGINE, 'libreoffice', 'poppler'],
      inputFormats: 'any',
      outputFormats: [...MERGE_FORMATS],
      optionKeys: ['orientation', 'pdfStandard', 'pdfa'],
    },
    metadata: {
      engines: [BUILT_IN_ENGINE, 'ffmpeg'],
      inputFormats: 'any',
      outputFormats: ['json'],
      optionKeys: [],
    },
    'metadata.write': {
      engines: [BUILT_IN_ENGINE, 'ffmpeg'],
      inputFormats: METADATA_WRITE_FORMATS,
      outputFormats: METADATA_WRITE_FORMATS,
      optionKeys: ['stripMetadata'],
    },
    'capture.website': {
      engines: [BUILT_IN_ENGINE],
      inputFormats: [],
      outputFormats: [...CAPTURE_OUTPUT_FORMATS],
      optionKeys: ['width', 'height', 'orientation', 'quality'],
    },
    'archive.create': {
      engines: [BUILT_IN_ENGINE, '7zip'],
      inputFormats: 'any',
      outputFormats: [...ARCHIVE_CREATE_FORMATS],
      optionKeys: ['compressionLevel', 'archiveCoder', 'password', 'solid', 'useNative7z'],
    },
    'archive.extract': {
      engines: [BUILT_IN_ENGINE, '7zip'],
      inputFormats: ARCHIVE_INPUT_FORMATS,
      outputFormats: 'any',
      optionKeys: ['password', 'collisionPolicy', 'entries', 'skipLinks', 'repair'],
    },
    'export.url': { engines: [BUILT_IN_ENGINE], inputFormats: 'any', outputFormats: [], optionKeys: [] },
    'export.s3': storageExport('s3'),
    'export.gcs': storageExport('gcs'),
    'export.azure-blob': storageExport('azure-blob'),
    'export.sftp': storageExport('sftp'),
    'export.webdav': storageExport('webdav'),
    'export.swift': storageExport('swift'),
    'export.internal': { engines: [BUILT_IN_ENGINE], inputFormats: 'any', outputFormats: [], optionKeys: [] },
  };
}

const OPERATION_SPECS: Readonly<Record<GraphOperation, OperationSpec>> = buildOperationSpecs();

export function categoryOfOperation(op: GraphOperation): OperationCategory {
  if (IMPORT_OPERATIONS.has(op)) return 'import';
  if (EXPORT_OPERATIONS.has(op)) return 'export';
  return 'process';
}

/** Resolves all canonical operations matching a canonical (`capture.website`) or public (`capture/website`) name. */
export function matchOperationsByName(query: string): GraphOperation[] {
  const normalized = query.trim().toLowerCase();
  return GRAPH_OPERATIONS.filter(
    (op) => op === normalized || publicOperationName(op).toLowerCase() === normalized
  );
}

function buildOperationOptionsSchema(
  op: GraphOperation,
  optionKeys: readonly string[]
): OperationOptionsSchema {
  const properties: Record<string, unknown> = {};
  for (const key of [...optionKeys].sort((a, b) => a.localeCompare(b))) {
    const prop = CLEAN_CONVERSION_OPTION_PROPS[key];
    if (prop !== undefined) properties[key] = prop;
  }
  return {
    type: 'object',
    description: `Options accepted by the "${publicOperationName(op)}" operation.`,
    additionalProperties: true,
    properties,
  };
}

function resolveOperationAvailability(
  op: GraphOperation,
  spec: OperationSpec,
  engines: readonly OperationEngineEntry[],
  convertPairs?: readonly PairCatalogEntry[]
): boolean {
  if (op === 'capture.website') {
    return websiteCaptureEnabled();
  }
  if (spec.storageProvider !== undefined) {
    return !UNAVAILABLE_STORAGE_PROVIDERS.has(spec.storageProvider);
  }
  if (op === 'convert' && convertPairs !== undefined) {
    return convertPairs.some((pair) => pair.engines.some((e) => e.available));
  }
  return engines.some((e) => e.available);
}

function matchesFormatSpec(specFormats: readonly string[] | 'any', formatId: string): boolean {
  return specFormats === 'any' || specFormats.includes(formatId);
}

export interface OperationsCatalogFilter {
  readonly operation?: string;
  readonly inputFormat?: FormatDefinition;
  readonly outputFormat?: FormatDefinition;
  readonly engine?: EngineId;
  readonly includeOptionsSchema?: boolean;
  readonly includeEngineVersions?: boolean;
}

export interface OperationsCatalogResult {
  readonly operations: OperationCatalogEntry[];
  readonly engines: EngineDescription[];
  readonly cacheable: boolean;
  readonly pairs?: PairCatalogEntry[];
}

/**
 * Builds the filtered operations catalog across all 40 `GRAPH_OPERATIONS` using live deployment
 * engine inventory (`getLiveWorkerEngines` in `queue-only` mode) and runtime capture flags.
 */
const FREE_OPERATION_BILLING: ChargeSpec = { rule: 'free', baseWeight: 0, surchargeEligible: false };

export async function buildOperationsCatalog(
  filter: OperationsCatalogFilter = {}
): Promise<OperationsCatalogResult> {
  const { engines, cacheable } = await resolveDeploymentEngines();
  const engineById = new Map<EngineId, EngineDescription>(engines.map((entry) => [entry.id, entry]));

  const hasPairFilter =
    filter.inputFormat !== undefined || filter.outputFormat !== undefined || filter.engine !== undefined;
  const pairs = hasPairFilter
    ? buildFormatPairs({
        source: filter.inputFormat,
        target: filter.outputFormat,
        displayedFormats: getAllFormats(),
        engineFilter: filter.engine,
        engineById,
      })
    : undefined;

  const candidateOps: readonly GraphOperation[] =
    filter.operation !== undefined ? matchOperationsByName(filter.operation) : GRAPH_OPERATIONS;

  const operations: OperationCatalogEntry[] = [];
  for (const op of candidateOps) {
    const spec = OPERATION_SPECS[op];
    if (filter.engine !== undefined && !spec.engines.includes(filter.engine)) {
      continue;
    }
    if (op === 'convert' && hasPairFilter && (!pairs || pairs.length === 0)) {
      continue;
    }
    if (op !== 'convert') {
      if (filter.inputFormat !== undefined && !matchesFormatSpec(spec.inputFormats, filter.inputFormat.id)) {
        continue;
      }
      if (filter.outputFormat !== undefined && !matchesFormatSpec(spec.outputFormats, filter.outputFormat.id)) {
        continue;
      }
    }

    const opEngines: OperationEngineEntry[] = spec.engines
      .filter((id) => filter.engine === undefined || id === filter.engine)
      .map((id) => {
        const info = engineById.get(id);
        return {
          id,
          name: ENGINE_NAMES[id],
          available: info?.installed ?? false,
          ...(filter.includeEngineVersions && info?.version !== undefined ? { version: info.version } : {}),
          ...(filter.includeEngineVersions ? { versions: info?.versions ?? [] } : {}),
        };
      });

    operations.push({
      id: op,
      operation: publicOperationName(op),
      category: categoryOfOperation(op),
      available: resolveOperationAvailability(op, spec, opEngines, op === 'convert' ? pairs : undefined),
      billing: isPricingEnabled() ? chargeSpecOf(op) : FREE_OPERATION_BILLING,
      targetFormatRequired: TARGET_FORMAT_REQUIRED_OPERATIONS.has(op),
      inputFormats: spec.inputFormats,
      outputFormats: spec.outputFormats,
      engines: opEngines,
      ...(filter.includeOptionsSchema ? { optionsSchema: buildOperationOptionsSchema(op, spec.optionKeys) } : {}),
    });
  }

  return {
    operations,
    engines,
    cacheable,
    ...(pairs !== undefined ? { pairs } : {}),
  };
}
