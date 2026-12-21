import path from 'node:path';
import { ArchiveEntryCollisionError, type ArchiveCollisionPolicy } from '../conversion-errors';
import type { ArchiveExtractionLimits } from './archive-extraction-policy';

const PATH_SLASH_CHAR_CODE = 0x2f;

/** Strips trailing '/' characters in linear time (a regex would backtrack quadratically on slash runs). */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === PATH_SLASH_CHAR_CODE) end--;
  return value.slice(0, end);
}

/**
 * Resolves entry collisions for archive creation based on the chosen collision policy.
 * A directory entry ('d/') and a file ('d') collide because they name the same path.
 * - 'rename': appends a suffix (e.g., stem-1.ext, stem-2.ext) to conflicting files; directories keep
 *   their trailing slash ('d-1/').
 * - 'error': throws ArchiveEntryCollisionError on any duplicate relative path.
 * - 'overwrite': keeps the last occurrence of the conflicting entry.
 */
export function resolveArchiveEntryCollisions<T extends { filename: string }>(
  files: T[],
  policy: ArchiveCollisionPolicy = 'rename'
): T[] {
  if (files.length <= 1) return [...files];
  if (policy === 'overwrite') return keepLastArchiveEntries(files);
  if (policy === 'error') return rejectDuplicateArchiveEntries(files);
  return renameDuplicateArchiveEntries(files);
}

function keepLastArchiveEntries<T extends { filename: string }>(files: T[]): T[] {
  const map = new Map<string, T>();
  for (const f of files) {
    const norm = f.filename.replace(/\\/g, '/');
    map.set(trimTrailingSlashes(norm), { ...f, filename: norm });
  }
  return Array.from(map.values());
}

function rejectDuplicateArchiveEntries<T extends { filename: string }>(files: T[]): T[] {
  const seen = new Set<string>();
  for (const f of files) {
    const norm = f.filename.replace(/\\/g, '/');
    const key = trimTrailingSlashes(norm);
    if (seen.has(key)) {
      throw new ArchiveEntryCollisionError(
        norm,
        `Archive entry collision detected for '${norm}' under collision policy 'error'.`
      );
    }
    seen.add(key);
  }
  return [...files];
}

/** Finds the first free `stem-N.ext` sibling of `key` (directories keep no extension) not yet in `seen`. */
function nextFreeArchiveEntryName(key: string, isDirectory: boolean, seen: Set<string>, nextSuffix: Map<string, number>): string {
  const ext = isDirectory ? '' : path.extname(key);
  const dir = path.dirname(key);
  const baseStem = path.basename(key, ext);
  const build = (n: number): string =>
    dir === '.' || dir === '' ? `${baseStem}-${n}${ext}` : `${dir}/${baseStem}-${n}${ext}`;

  let counter = nextSuffix.get(key) ?? 1;
  while (seen.has(build(counter))) counter++;
  nextSuffix.set(key, counter + 1);
  return build(counter);
}

function renameDuplicateArchiveEntries<T extends { filename: string }>(files: T[]): T[] {
  const seen = new Set<string>();
  // Next number to try per original name, so n duplicates cost O(n) rather than O(n^2) probing.
  const nextSuffix = new Map<string, number>();
  const result: T[] = [];

  for (const f of files) {
    const norm = f.filename.replace(/\\/g, '/');
    const key = trimTrailingSlashes(norm);
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ ...f, filename: norm });
      continue;
    }

    const isDirectory = key !== norm;
    const candidate = nextFreeArchiveEntryName(key, isDirectory, seen, nextSuffix);
    seen.add(candidate);
    result.push({ ...f, filename: isDirectory ? `${candidate}/` : candidate });
  }

  return result;
}

/** The caps a caller passes, else the defaults of the job graph and the API. */
export const limitsOrDefault = (limits?: ArchiveExtractionLimits): ArchiveExtractionLimits => limits ?? ARCHIVE_SECURITY_LIMITS;

export const ARCHIVE_SECURITY_LIMITS = {
  MAX_FILES: 50_000,
  MAX_UNCOMPRESSED_SIZE: 500 * 1024 * 1024, // 500MB limit
  MAX_RATIO: 100, // 100:1 compression ratio
};
