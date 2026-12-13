/** Which pairs a run converts: the daily set, every pair the production catalogue advertises, or a list given by hand. */
import { type ProbeMode } from './config';
import { dailyPairList } from './pairs';

export interface CatalogueFormat {
  id: string;
  category: string;
  targetFormats: string[];
  available: boolean;
}

export class CatalogueError extends Error {}

/** The formats of `GET /api/formats`, checked for the fields the probe reads. */
export function parseCatalogue(body: unknown): CatalogueFormat[] {
  const formats = (body as { formats?: unknown } | null)?.formats;
  if (!Array.isArray(formats) || formats.length === 0) throw new CatalogueError('the format catalogue has no formats');
  return formats.map((entry: Record<string, unknown>) => {
    const { id, category, targetFormats, available } = entry;
    if (typeof id !== 'string' || typeof category !== 'string' || !Array.isArray(targetFormats) || !targetFormats.every((target) => typeof target === 'string')) {
      throw new CatalogueError(`a format of the catalogue is malformed: ${JSON.stringify(entry).slice(0, 120)}`);
    }
    return { id, category, targetFormats: targetFormats as string[], available: available !== false };
  });
}

export const pairName = (source: string, target: string): string => `${source}->${target}`;

export function splitPair(pair: string): { source: string; target: string } {
  const at = pair.indexOf('->');
  if (at < 1 || at + 2 >= pair.length) throw new CatalogueError(`"${pair}" is not a pair: write source->target`);
  return { source: pair.slice(0, at), target: pair.slice(at + 2) };
}

/** Every pair the catalogue advertises whose two formats are available, sorted by source then target. */
export function advertisedPairs(catalogue: readonly CatalogueFormat[]): string[] {
  const usable = new Set(catalogue.filter((format) => format.available).map((format) => format.id));
  return catalogue
    .filter((format) => format.available)
    .flatMap((format) => format.targetFormats.filter((target) => usable.has(target)).map((target) => pairName(format.id, target)))
    .sort();
}

/** The family a pair belongs to for the baseline: the categories of its source and its target. */
export function familyOf(pair: string, catalogue: readonly CatalogueFormat[]): string {
  const { source, target } = splitPair(pair);
  const category = (id: string): string => catalogue.find((format) => format.id === id)?.category ?? 'unknown';
  return `${category(source)}>${category(target)}`;
}

export function parsePairList(text: string): string[] {
  const pairs = text.split(',').map((part) => part.trim()).filter((part) => part !== '');
  if (pairs.length === 0) throw new CatalogueError('--pairs needs at least one source->target pair');
  for (const pair of pairs) splitPair(pair);
  return [...new Set(pairs)];
}

export interface Selection {
  pairs: string[];
  /** Pairs the run was asked for that the catalogue does not advertise. */
  notAdvertised: string[];
}

export interface SelectionOptions {
  mode: ProbeMode;
  pairs?: string[];
  limit?: number;
}

export function selectPairs(catalogue: readonly CatalogueFormat[], options: SelectionOptions): Selection {
  const advertised = advertisedPairs(catalogue);
  const known = new Set(advertised);
  const wanted = options.pairs ?? (options.mode === 'weekly' ? advertised : dailyPairList());
  const pairs = wanted.filter((pair) => known.has(pair));
  const notAdvertised = wanted.filter((pair) => !known.has(pair));
  return { pairs: options.limit === undefined ? pairs : pairs.slice(0, options.limit), notAdvertised };
}
