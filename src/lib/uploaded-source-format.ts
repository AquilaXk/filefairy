import { detectFormatFromFilename, FORMAT_REGISTRY, getFormatByExtension } from './registry';
import { compoundFormatExtensionOf } from './registry-client';

export { compoundFormatExtensionOf };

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
