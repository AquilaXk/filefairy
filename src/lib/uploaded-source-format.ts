import { detectFormatFromFilename, FORMAT_REGISTRY, getFormatByExtension } from './registry';

const COMPOUND_FORMAT_EXTENSIONS: readonly string[] = Object.keys(FORMAT_REGISTRY)
  .filter((key) => key.includes('.'))
  .sort((a, b) => b.length - a.length);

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

/**
 * Resolves uploaded/remote input source format definition, supporting both explicit format overrides
 * and compound tarball suffixes like `.tar.bz2` without altering `detectFormatFromFilename` compatibility.
 */
export function detectUploadedSourceFormat(
  filename: string,
  explicitSource?: string
): ReturnType<typeof getFormatByExtension> {
  const named = explicitSource ? getFormatByExtension(explicitSource) : undefined;
  if (named) return named;
  const compound = compoundFormatExtensionOf(filename);
  if (compound) return FORMAT_REGISTRY[compound];
  return detectFormatFromFilename(filename);
}
