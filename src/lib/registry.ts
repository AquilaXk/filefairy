import { FormatCategory, FormatDefinition } from './types';
import { CATEGORY_LABELS, CATEGORY_ORDER, CLIENT_FORMAT_REGISTRY } from './registry-client';
import type { ServerFormatMetadata } from './registry-server-types';
import { AV_DOC_FORMAT_METADATA } from './registry-formats-av-doc';
import { OFFICE_MEDIA_FORMAT_METADATA } from './registry-formats-office-media';
import { ARCHIVE_EXTENDED_FORMAT_METADATA } from './registry-formats-archive-extended';
import { LOTUS_RELEASE3_METADATA } from './registry-lotus';
import { SUBTITLE_DEFINITIONS } from 'filefairy-subtitles';

export { CATEGORY_LABELS, CATEGORY_ORDER };

const SERVER_FORMAT_METADATA: Record<string, ServerFormatMetadata> = Object.assign(
  Object.create(null) as Record<string, ServerFormatMetadata>,
  AV_DOC_FORMAT_METADATA,
  OFFICE_MEDIA_FORMAT_METADATA,
  ARCHIVE_EXTENDED_FORMAT_METADATA,
  LOTUS_RELEASE3_METADATA
);

function buildFormatRegistry(): Record<string, FormatDefinition> {
  const registry = Object.create(null) as Record<string, FormatDefinition>;
  const subtitleDefs: Record<string, FormatDefinition> = Object.fromEntries(
    Object.entries(SUBTITLE_DEFINITIONS).map(([id, def]) => [
      id,
      {
        id: def.id,
        name: def.name,
        extension: def.extension,
        mimeType: def.mimeType,
        category: def.category as FormatCategory,
        description: def.description,
        targetFormats: [...def.targetFormats],
      },
    ])
  );
  for (const summary of Object.values(CLIENT_FORMAT_REGISTRY)) {
    if (Object.hasOwn(subtitleDefs, summary.id)) {
      registry[summary.id] = subtitleDefs[summary.id];
      continue;
    }
    const meta = SERVER_FORMAT_METADATA[summary.id];
    if (!meta) {
      throw new Error(`Missing server format metadata for '${summary.id}'`);
    }
    const def: FormatDefinition = {
      id: summary.id,
      name: summary.name,
      extension: summary.extension,
      mimeType: meta.mimeType,
      category: summary.category,
      description: meta.description,
      targetFormats: [...summary.targetFormats],
    };
    if (meta.optionsSchema !== undefined) def.optionsSchema = meta.optionsSchema;
    if (meta.available !== undefined) def.available = meta.available;
    if (meta.resourceClass !== undefined) def.resourceClass = meta.resourceClass;
    registry[summary.id] = def;
  }
  for (const [id, def] of Object.entries(subtitleDefs)) {
    if (!Object.hasOwn(registry, id)) {
      registry[id] = def;
    }
  }
  return registry;
}

export const FORMAT_REGISTRY: Record<string, FormatDefinition> = buildFormatRegistry();

const categoryCounts = new Map<FormatCategory, number>();
for (const f of Object.values(FORMAT_REGISTRY)) categoryCounts.set(f.category, (categoryCounts.get(f.category) ?? 0) + 1);
export const CATEGORIES: { id: FormatCategory; label: string; count: number }[] = CATEGORY_ORDER.map((id) => ({ id, label: CATEGORY_LABELS[id], count: categoryCounts.get(id) ?? 0 }));

export function getFormatByExtension(ext: string): FormatDefinition | undefined {
  const cleanExt = ext.toLowerCase().replace(/^\./, '').trim();
  return Object.hasOwn(FORMAT_REGISTRY, cleanExt) ? FORMAT_REGISTRY[cleanExt] : undefined;
}

export function detectFormatFromFilename(filename: string): FormatDefinition | undefined {
  if (filename.toLowerCase().endsWith('.tar.bz2')) {
    return undefined; // Per format detector contract: tar.bz2 is unhandled by simple extension detector
  }
  const parts = filename.split('.');
  if (parts.length <= 1) return undefined;
  const ext = parts[parts.length - 1];
  return getFormatByExtension(ext);
}

const ALL_FORMATS_CACHE: readonly FormatDefinition[] = Object.freeze(Object.values(FORMAT_REGISTRY));
const FORMATS_BY_CATEGORY_CACHE = new Map<FormatCategory, readonly FormatDefinition[]>();
const AVAILABLE_TARGETS_CACHE = new Map<string, readonly FormatDefinition[]>();
const EMPTY_FORMAT_LIST: readonly FormatDefinition[] = Object.freeze([]);

export function getAllFormats(): readonly FormatDefinition[] {
  return ALL_FORMATS_CACHE;
}

export function getFormatsByCategory(category: FormatCategory): readonly FormatDefinition[] {
  let cached = FORMATS_BY_CATEGORY_CACHE.get(category);
  if (cached === undefined) {
    cached = Object.freeze(ALL_FORMATS_CACHE.filter((f) => f.category === category));
    FORMATS_BY_CATEGORY_CACHE.set(category, cached);
  }
  return cached;
}

export function getAvailableTargetFormats(sourceFormatId: string): readonly FormatDefinition[] {
  const source = getFormatByExtension(sourceFormatId);
  if (!source) return EMPTY_FORMAT_LIST;
  let cached = AVAILABLE_TARGETS_CACHE.get(source.id);
  if (cached === undefined) {
    cached = Object.freeze(
      source.targetFormats
        .map((targetId) => getFormatByExtension(targetId))
        .filter((def): def is FormatDefinition => def !== undefined && def.available !== false)
    );
    AVAILABLE_TARGETS_CACHE.set(source.id, cached);
  }
  return cached;
}

/**
 * Actionable hint appended to unsupported-pair refusals when the requested target corresponds to an
 * option or multi-step workflow (for example, PDF/A via `targetFormat: "pdf"` + `options.pdfStandard`,
 * or image OCR text via `targetFormat: "pdf"` with `options.ocrEnabled: true` / an `ocr` task).
 */
export function unsupportedPairGuidance(sourceDef: FormatDefinition, targetId: string): string {
  const cleanTarget = targetId.toLowerCase().replace(/^\./, '').trim();
  if (cleanTarget === 'pdfa' && sourceDef.targetFormats.includes('pdf')) {
    return ' To produce PDF/A, set targetFormat to "pdf" with options.pdfStandard (for example "pdfa-2b") or options.pdfa.';
  }
  if (cleanTarget === 'txt' && sourceDef.category === 'image' && sourceDef.targetFormats.includes('pdf')) {
    return ' For OCR text extraction from images, convert to "pdf" with options.ocrEnabled: true (or run an "ocr" task followed by "convert" to "txt").';
  }
  return '';
}

export {
  assertNotSpoofedFile,
  FileExtensionSpoofError,
  isFormatCompatibleWithMagicBytes,
  sniffMimeTypeFromMagicBytes,
} from 'filefairy-format-signatures';
