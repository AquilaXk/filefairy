import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigVar } from '../config';
import { currentEnv } from '../config/env-parse';
import {
  ArchiveCollisionPolicy,
  ArchiveEntryCollisionError,
  ArchivePasswordRequiredError,
  ConversionFailedError,
  DecompressionLimitError,
  EngineUnavailableError,
} from '../types';
import {
  type ArchiveExtractionLimits,
  NativeRenameUnsupportedError,
  cleanupDirectoryTree,
  extractArchiveContained,
} from './archive-extraction-safety';
import { gunzipWithLimits } from './archive-gunzip';
import { assertArchivePasswordSafe } from './archive-password';
import { matchArchiveGlob } from './archive-glob';
import { readSandboxOutput } from '../security/sandbox-output';
import { forEachZipFile, readZipDirectory, readZipFiles, zipDirectoryHasEncryptedEntry, type ZipDirectory } from './archive-zip-reader';
import type { ZipEntryInput } from './zip-writer';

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


/**
 * Entries for the ZIP writer: every file, preceded the first time a folder is met by an entry for that folder, so that
 * extractors list the directory structure the way they did when the archive was assembled by JSZip.
 */
export function* zipEntriesWithFolders(
  files: readonly { filename: string; buffer: Buffer }[],
  level: number
): Generator<ZipEntryInput> {
  const mtime = new Date();
  const emittedFolders = new Set<string>();
  for (const f of files) {
    const parts = f.filename.split('/');
    let folder = '';
    for (let i = 0; i < parts.length - 1; i++) {
      folder += `${parts[i]}/`;
      if (parts[i] !== '' && !emittedFolders.has(folder)) {
        emittedFolders.add(folder);
        yield { name: folder, mtime };
      }
    }
    if (f.filename.endsWith('/')) {
      if (!emittedFolders.has(f.filename)) {
        emittedFolders.add(f.filename);
        yield { name: f.filename, mtime };
      }
    } else {
      yield { name: f.filename, data: f.buffer, level, mtime };
    }
  }
}

/** The caps a caller passes, else the defaults of the job graph and the API. */
export const limitsOrDefault = (limits?: ArchiveExtractionLimits): ArchiveExtractionLimits => limits ?? ARCHIVE_SECURITY_LIMITS;

export const ARCHIVE_SECURITY_LIMITS = {
  MAX_FILES: 50_000,
  MAX_UNCOMPRESSED_SIZE: 500 * 1024 * 1024, // 500MB limit
  MAX_RATIO: 100, // 100:1 compression ratio
};

/**
 * Inspects PKZIP local file headers and central directory records for bit 0 or bit 6 encryption flags.
 */
export function isZipBufferEncrypted(buffer: Buffer): boolean {
  if (buffer.length < 30) return false;
  let pos = 0;
  while (pos + 30 <= buffer.length) {
    if (buffer[pos] === 0x50 && buffer[pos + 1] === 0x4b && buffer[pos + 2] === 0x03 && buffer[pos + 3] === 0x04) {
      const flags = buffer.readUInt16LE(pos + 6);
      if ((flags & 0x0041) !== 0) return true;
      const compSize = buffer.readUInt32LE(pos + 18);
      const fnLen = buffer.readUInt16LE(pos + 26);
      const extraLen = buffer.readUInt16LE(pos + 28);
      pos += 30 + fnLen + extraLen + compSize;
    } else {
      break;
    }
  }
  let cdPos = 0;
  while (cdPos + 46 <= buffer.length) {
    const nextCd = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), cdPos);
    if (nextCd === -1) break;
    const flags = buffer.readUInt16LE(nextCd + 8);
    if ((flags & 0x0041) !== 0) return true;
    const fnLen = buffer.readUInt16LE(nextCd + 28);
    const extraLen = buffer.readUInt16LE(nextCd + 30);
    const commentLen = buffer.readUInt16LE(nextCd + 32);
    cdPos = nextCd + 46 + fnLen + extraLen + commentLen;
  }
  return false;
}

export async function extractZipArchive(
  zipBuffer: Buffer,
  options: {
    password?: string;
    entries?: string[];
    /** Encrypted archives only: leave link entries out and report them through `onSkippedLinks`. */
    skipLinks?: boolean;
    onSkippedLinks?: (names: string[]) => void;
    collisionPolicy?: ArchiveCollisionPolicy;
    /** The caps of this extraction; a caller that holds the files in memory for an answer sets tighter ones than the defaults. */
    limits?: ArchiveExtractionLimits;
  } = {}
): Promise<{ filename: string; buffer: Buffer }[]> {
  assertArchivePasswordSafe(options.password);
  const limits = limitsOrDefault(options.limits);

  // An archive with an encrypted central directory cannot be parsed here, so the header scan decides first; an entry
  // flagged encrypted only in the central directory (the authority) still sends the archive to the password path.
  let directory: ZipDirectory | undefined;
  let isEncrypted = isZipBufferEncrypted(zipBuffer);
  if (!isEncrypted) {
    directory = readZipDirectory(zipBuffer, limits);
    isEncrypted = zipDirectoryHasEncryptedEntry(directory);
  }
  if (isEncrypted) {
    if (!options.password) {
      throw new ArchivePasswordRequiredError('ZIP archive is password protected. A password is required to extract.');
    }
    const p7z = get7zBinaryPath();
    if (p7z) {
      const tmpDir = os.tmpdir();
      const token = crypto.randomBytes(8).toString('hex');
      const workDir = path.join(tmpDir, `easyconvert_pw_${Date.now()}_${token}`);
      fs.mkdirSync(workDir, { recursive: true });
      try {
        const zipPath = path.join(workDir, 'archive.zip');
        fs.writeFileSync(zipPath, zipBuffer);
        const extractDir = path.join(workDir, 'out');
        fs.mkdirSync(extractDir, { recursive: true });

        // List, vet, extract and re-verify: traversal, link, entry-count, size and ratio violations
        // are rejected before or right after extraction, never silently followed.
        const tree = await extractArchiveContained({
          p7zBin: p7z,
          archivePath: zipPath,
          extractDir,
          cwd: workDir,
          timeoutMs: 60000,
          maxBuffer: limits.MAX_UNCOMPRESSED_SIZE,
          limits,
          label: 'ZIP archive',
          password: options.password,
          skipLinks: options.skipLinks,
          collisionPolicy: options.collisionPolicy,
        }).catch((err: unknown) => {
          // Decryption has no other engine to hand duplicate entries to, so 'rename' cannot be honoured here.
          if (err instanceof NativeRenameUnsupportedError) {
            throw new ArchiveEntryCollisionError(
              err.reason,
              `${err.message}; use collisionPolicy 'overwrite' or 'error' for password-protected ZIP archives.`
            );
          }
          throw err;
        });
        options.onSkippedLinks?.(tree.skippedLinks);

        return tree.files
          .filter((file) => matchArchiveGlob(file.relPath, options.entries))
          .map((file) => ({ filename: file.relPath, buffer: readSandboxOutput(file.absPath) }));
      } finally {
        cleanupDirectoryTree(workDir);
      }
    } else {
      throw new ConversionFailedError('Cannot extract encrypted ZIP archive: 7-Zip binary not available.');
    }
  }

  const files = await readZipFiles(zipBuffer, directory ?? readZipDirectory(zipBuffer, limits), {
    limits,
    select: (name) => matchArchiveGlob(name, options.entries),
    skipLinks: options.skipLinks,
    onSkippedLinks: options.onSkippedLinks,
  });
  return resolveArchiveEntryCollisions(files, options.collisionPolicy || 'rename');
}

/**
 * Streams unencrypted ZIP archive entries one at a time into `onEntry` without holding every extracted file in RAM.
 * Returns `false` when the archive is encrypted (the caller should delegate to `extractZipArchive`).
 */
export async function streamZipArchiveEntries(
  zipBuffer: Buffer,
  options: {
    password?: string;
    entries?: string[];
    skipLinks?: boolean;
    onSkippedLinks?: (names: string[]) => void;
    collisionPolicy?: ArchiveCollisionPolicy;
    limits?: ArchiveExtractionLimits;
    signal?: AbortSignal;
  },
  onEntry: (entry: { filename: string; buffer: Buffer }) => Promise<void> | void
): Promise<boolean> {
  assertArchivePasswordSafe(options.password);
  const limits = limitsOrDefault(options.limits);
  if (isZipBufferEncrypted(zipBuffer)) return false;
  const directory = readZipDirectory(zipBuffer, limits);
  if (zipDirectoryHasEncryptedEntry(directory)) return false;
  const collisionPolicy = options.collisionPolicy || 'rename';
  await forEachZipFile(
    zipBuffer,
    directory,
    {
      limits,
      select: (name) => matchArchiveGlob(name, options.entries),
      skipLinks: options.skipLinks,
      onSkippedLinks: options.onSkippedLinks,
      signal: options.signal,
      resolveOrder: (items) => resolveArchiveEntryCollisions(items, collisionPolicy),
    },
    onEntry
  );
  return true;
}



export function assertArchiveFileCount(count: number, maxFiles: number): void {
  if (count >= maxFiles) {
    throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${maxFiles}`);
  }
}


/**
 * 7-Zip executables in preference order: `7zz` is preferred because the worker image ships only
 * the pinned upstream build, and a modern `7zz` also wins over a legacy `7z` on the same host.
 */
export const SEVEN_ZIP_BINARY_NAMES = ['7zz', '7z', '7za', '7zr'] as const;
/**
 * Debian and Ubuntu install the executables of the `7zip` package under `/usr/lib/7zip` and put a two-line shell script
 * of the same name in `/usr/bin` that only runs them; the executable is tried first, so a conversion does not start a
 * shell to start 7-Zip.
 */
const SEVEN_ZIP_BINARY_DIRECTORIES = ['/usr/lib/7zip', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'] as const;

/** Fixed install locations of every 7-Zip name, best name first. */
export const SEVEN_ZIP_BINARY_CANDIDATES: readonly string[] = SEVEN_ZIP_BINARY_NAMES.flatMap((name) =>
  SEVEN_ZIP_BINARY_DIRECTORIES.map((directory) => `${directory}/${name}`)
);

/** First 7-Zip executable among SEVEN_ZIP_BINARY_CANDIDATES, or null. */
export function findSevenZipBinary(exists: (candidate: string) => boolean = fs.existsSync): string | null {
  return SEVEN_ZIP_BINARY_CANDIDATES.find((candidate) => exists(candidate)) ?? null;
}

let resolved7zPath: string | null = null;
export function get7zBinaryPath(): string | null {
  const env = currentEnv();
  if (env.P7ZIP_PATH !== undefined) {
    const envOverride = readConfigVar('P7ZIP_PATH');
    return envOverride && path.isAbsolute(envOverride) && fs.existsSync(envOverride) ? envOverride : null;
  }
  if (env.P7Z_PATH !== undefined) {
    const envOverride = readConfigVar('P7Z_PATH');
    return envOverride && path.isAbsolute(envOverride) && fs.existsSync(envOverride) ? envOverride : null;
  }
  if (resolved7zPath !== null) return resolved7zPath || null;
  const fixedLocation = findSevenZipBinary();
  if (fixedLocation) {
    resolved7zPath = fixedLocation;
    return fixedLocation;
  }
  const whichBins = ['/usr/bin/which', '/bin/which'];
  for (const whichBin of whichBins) {
    if (fs.existsSync(whichBin)) {
      for (const cmd of SEVEN_ZIP_BINARY_NAMES) {
        try {
          const out = execFileSync(whichBin, [cmd], { stdio: 'pipe' }).toString().trim();
          if (out && fs.existsSync(out)) {
            resolved7zPath = out;
            return out;
          }
        } catch {}
      }
    }
  }
  resolved7zPath = '';
  return null;
}


/** Gunzips under real-time caps on the bytes produced and the ratio (`archive-gunzip.ts`); the caps default to the archive security limits. */
export const gunzipStreamingWithLimits = (inputBuffer: Buffer, limits: ArchiveExtractionLimits = ARCHIVE_SECURITY_LIMITS): Promise<Buffer> =>
  gunzipWithLimits(inputBuffer, limits);

let resolvedZipPath: string | null = null;

/** Archive sources that are ZIP packages with another name: read with the ZIP reader. */
export const ZIP_PACKAGE_SOURCES: ReadonlySet<string> = new Set(['jar', 'war', 'ear']);
/** Archive sources only the native 7-Zip engine reads. */
const NATIVE_SEVEN_ZIP_SOURCES: ReadonlySet<string> = new Set([
  'arj', 'cab', 'cpio', 'deb', 'dmg', 'img', 'iso', 'lha', 'lzh', 'lzma', 'rpm', 'tar.z', 'taz', 'tlz', 'tz', 'z',
]);

export function unreadableArchiveSource(src: string): ConversionFailedError {
  if (NATIVE_SEVEN_ZIP_SOURCES.has(src)) {
    // A worker pool can be mixed: the queue retries an engine error on a worker that has 7-Zip.
    return new EngineUnavailableError('7-Zip', `reading .${src} archives needs the native 7-Zip engine`);
  }
  return new ConversionFailedError(`Cannot read .${src} archives: no engine reads this format.`);
}

