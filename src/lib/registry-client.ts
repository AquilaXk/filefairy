import type { FormatCategory } from './types';
import { CLIENT_FORMAT_ROWS } from './registry-client-data';

/** Slim client-safe format summary excluding server-only descriptions, MIME types, and option schemas. */
export interface ClientFormatSummary {
  readonly id: string;
  readonly name: string;
  readonly extension: string;
  readonly category: FormatCategory;
  readonly targetFormats: readonly string[];
  readonly available?: boolean;
}

export interface ClientCategoryRegistryStat {
  id: FormatCategory;
  label: string;
  count: number;
  formats: ClientFormatSummary[];
}

export interface ClientRegistryStats {
  formatCount: number;
  categoryCount: number;
  pairCount: number;
  categories: ClientCategoryRegistryStat[];
}

export const CATEGORY_LABELS: Record<FormatCategory, string> = {
  image: 'Images',
  document: 'Documents',
  archive: 'Archives',
  video: 'Video',
  audio: 'Audio',
  subtitle: 'Subtitles',
  ebook: 'Ebooks',
  spreadsheet: 'Spreadsheets',
  presentation: 'Presentations',
  data: 'Data & Tables',
  vector: 'Vector',
  font: 'Fonts',
  cad: 'CAD & 3D',
};

export const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS) as FormatCategory[];

const clientRegistry: Record<string, ClientFormatSummary> = Object.create(null) as Record<
  string,
  ClientFormatSummary
>;
const allClientFormatsList: ClientFormatSummary[] = [];

for (const row of CLIENT_FORMAT_ROWS) {
  const [id, category, name, targets, extensionOverride] = row;
  const entry: ClientFormatSummary = {
    id,
    name,
    extension: extensionOverride ?? id,
    category,
    targetFormats: targets.length > 0 ? targets.split(' ') : [],
  };
  clientRegistry[id] = entry;
  allClientFormatsList.push(entry);
}

export const CLIENT_FORMAT_REGISTRY: Readonly<Record<string, ClientFormatSummary>> = clientRegistry;

const ALL_CLIENT_FORMATS_CACHE: readonly ClientFormatSummary[] = Object.freeze(allClientFormatsList);
const AVAILABLE_CLIENT_TARGETS_CACHE = new Map<string, readonly ClientFormatSummary[]>();
const EMPTY_CLIENT_FORMAT_LIST: readonly ClientFormatSummary[] = Object.freeze([]);

const COMPOUND_FORMAT_EXTENSIONS: readonly string[] = Object.keys(CLIENT_FORMAT_REGISTRY)
  .filter((key) => key.includes('.'))
  .sort((a, b) => b.length - a.length);

export function getClientFormatByExtension(ext: string): ClientFormatSummary | undefined {
  const cleanExt = ext.toLowerCase().replace(/^\./, '').trim();
  return Object.hasOwn(CLIENT_FORMAT_REGISTRY, cleanExt) ? CLIENT_FORMAT_REGISTRY[cleanExt] : undefined;
}

export function detectClientFormatFromFilename(filename: string): ClientFormatSummary | undefined {
  if (filename.toLowerCase().endsWith('.tar.bz2')) {
    return undefined;
  }
  const parts = filename.split('.');
  if (parts.length <= 1) return undefined;
  return getClientFormatByExtension(parts[parts.length - 1]);
}

/** Returns the longest registered compound format extension (e.g. `tar.gz`) when `filename` ends with it, else undefined. */
export function compoundFormatExtensionOf(filename: string): string | undefined {
  const leaf = filename.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  for (const compound of COMPOUND_FORMAT_EXTENSIONS) {
    if (leaf.length > compound.length + 1 && leaf.endsWith(`.${compound}`)) {
      return compound;
    }
  }
  return undefined;
}

/** Client-safe source format lookup supporting explicit overrides and compound tarball suffixes. */
export function detectClientUploadedSourceFormat(
  filename: string,
  explicitSource?: string
): ClientFormatSummary | undefined {
  const named = explicitSource ? getClientFormatByExtension(explicitSource) : undefined;
  if (named) return named;
  const compound = compoundFormatExtensionOf(filename);
  if (compound) return CLIENT_FORMAT_REGISTRY[compound];
  return detectClientFormatFromFilename(filename);
}

export function getAllClientFormats(): readonly ClientFormatSummary[] {
  return ALL_CLIENT_FORMATS_CACHE;
}

export function getAvailableClientTargetFormats(sourceFormatId: string): readonly ClientFormatSummary[] {
  const source = getClientFormatByExtension(sourceFormatId);
  if (!source) return EMPTY_CLIENT_FORMAT_LIST;
  let cached = AVAILABLE_CLIENT_TARGETS_CACHE.get(source.id);
  if (cached === undefined) {
    cached = Object.freeze(
      source.targetFormats
        .map((targetId) => getClientFormatByExtension(targetId))
        .filter((def): def is ClientFormatSummary => def !== undefined && def.available !== false)
    );
    AVAILABLE_CLIENT_TARGETS_CACHE.set(source.id, cached);
  }
  return cached;
}

function computeClientRegistryStats(): ClientRegistryStats {
  const byCategory = new Map<FormatCategory, ClientFormatSummary[]>();
  for (const cat of CATEGORY_ORDER) {
    byCategory.set(cat, []);
  }

  let pairCount = 0;
  for (const format of ALL_CLIENT_FORMATS_CACHE) {
    const list = byCategory.get(format.category);
    if (list) list.push(format);
    else byCategory.set(format.category, [format]);
    pairCount += getAvailableClientTargetFormats(format.id).length;
  }

  const categories: ClientCategoryRegistryStat[] = CATEGORY_ORDER.map((id) => {
    const formats = [...(byCategory.get(id) ?? [])].sort((a, b) => a.extension.localeCompare(b.extension));
    return { id, label: CATEGORY_LABELS[id], count: formats.length, formats };
  });

  return {
    formatCount: ALL_CLIENT_FORMATS_CACHE.length,
    categoryCount: categories.filter((c) => c.count > 0).length,
    pairCount,
    categories,
  };
}

let cachedClientStats: ClientRegistryStats | undefined;

function getClientRegistryStats(): ClientRegistryStats {
  cachedClientStats ??= computeClientRegistryStats();
  return cachedClientStats;
}

export const CLIENT_REGISTRY_STATS: ClientRegistryStats = {
  get formatCount() {
    return getClientRegistryStats().formatCount;
  },
  get categoryCount() {
    return getClientRegistryStats().categoryCount;
  },
  get pairCount() {
    return getClientRegistryStats().pairCount;
  },
  get categories() {
    return getClientRegistryStats().categories;
  },
};
