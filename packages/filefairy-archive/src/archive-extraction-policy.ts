import fs from 'node:fs';
import path from 'node:path';
import {
  ArchiveEntryCollisionError,
  ConversionFailedError,
  EngineUnavailableError,
  type ArchiveCollisionPolicy,
} from 'filefairy-internal';
import type { ConversionRefusalCode } from 'filefairy-internal';

/**
 * Contained extraction of untrusted archives through the 7-Zip CLI.
 *
 * 7-Zip recreates stored symbolic links on extraction (the `-snl` switch only affects archive
 * creation) and, depending on the build, either neutralizes or honours `..` and absolute entry
 * names. None of that is safe to depend on, so every extraction follows the same contract:
 *
 *  1. List the archive first (`7z l -slt -ba`) and reject traversal, absolute, link and special
 *     entries, plus anything over the entry-count, uncompressed-size or compression-ratio caps.
 *     With `skipLinks`, link entries are instead excluded from extraction and reported; they are
 *     never skipped silently.
 *  2. Extract only archives that passed, with a per-file size rlimit as a second bound.
 *  3. Walk the output with `lstat`, `realpath`-check every entry against the extraction root,
 *     reject any link, and re-enforce the caps on what was actually written.
 */

export type UnsafeArchiveReason =
  | 'path-traversal'
  | 'absolute-path'
  | 'invalid-entry-name'
  | 'link-entry'
  | 'special-entry'
  | 'escaped-root'
  | 'entry-count'
  | 'uncompressed-size'
  | 'compression-ratio'
  | 'malformed-listing'
  | 'unsafe-filename'
  | 'path-depth'
  | 'invalid-entry-filter';

/** An archive or filename that violates the extraction policy. Surfaces as HTTP 400 at the API. */
export class UnsafeArchiveError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'unsafe_archive';
  readonly reason: UnsafeArchiveReason;

  constructor(reason: UnsafeArchiveReason, message: string) {
    super(message);
    this.name = 'UnsafeArchiveError';
    this.reason = reason;
  }
}

/** Structurally identical to ARCHIVE_SECURITY_LIMITS so callers pass that constant directly. */
export interface ArchiveExtractionLimits {
  MAX_FILES: number;
  MAX_UNCOMPRESSED_SIZE: number;
  MAX_RATIO: number;
}

export interface ListedArchiveEntry {
  path: string;
  isDirectory: boolean;
  /** Declared uncompressed size, or null when the listing carries none. */
  sizeBytes: number | null;
  linkKind: 'symlink' | 'hardlink' | null;
  /** What a link entry points at, as the listing prints it; absent for other entries and for links the listing gives no target for. */
  linkTarget?: string;
  /** A device, FIFO or socket entry. */
  isSpecial: boolean;
  /** The entry continues in the next volume of a multi-volume archive (the listing's `Split After`). */
  splitAfter?: boolean;
  /** The entry began in the previous volume (the listing's `Split Before`). */
  splitBefore?: boolean;
  /** The single stream of a wrapper format (gz, bz2, xz, ...), whose size 7-Zip may not state. */
  wrapperPayload?: boolean;
  /** How 7-Zip names the compression of the entry (the listing's `Method`), for messages only. */
  method?: string;
  /**
   * An alternate data stream of a file (an HFS+ attribute or resource fork, an NTFS stream), which 7-Zip lists as an item of
   * its own named `<file>:<stream>` (the listing's `Alternate Stream`).
   */
  alternateStream?: boolean;
}

export interface ExtractedFile {
  /** Forward-slash path relative to the extraction root. */
  relPath: string;
  absPath: string;
  sizeBytes: number;
}

export interface ContainedTree {
  files: ExtractedFile[];
  /** Files plus directories found below the root. */
  entryCount: number;
  totalBytes: number;
  /** Link entries left out of the extraction because the caller opted in with `skipLinks`. */
  skippedLinks: string[];
  /** Alternate data streams the listing held; they are never extracted (see {@link separateAlternateStreams}). */
  alternateStreams: number;
}

/** The archive is damaged or in a format 7-Zip cannot read (as opposed to a policy violation). */
export class UnreadableArchiveError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableArchiveError';
  }
}

/** 7-Zip gave no reason it could print for refusing the archive (as opposed to a damaged entry or a missing volume). */
export class UnopenableArchiveError extends UnreadableArchiveError {
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableArchiveError';
  }
}

/**
 * 7-Zip extraction cannot keep two entries that share a path, so the 'rename' policy (the default)
 * is not honourable natively. Callers with another engine (the in-process readers) fall back to it.
 */
export class NativeRenameUnsupportedError extends EngineUnavailableError {
  constructor(entryPath: string) {
    super('7z', `entry '${entryPath}' appears more than once and 7-Zip extraction cannot rename duplicate entries`);
    this.name = 'NativeRenameUnsupportedError';
  }
}

export interface ListingVerdict {
  entryCount: number;
  totalBytes: number;
  /** Paths of link entries that `skipLinks` allowed past the policy; empty otherwise. */
  skippedLinks: string[];
}

const BYTES_PER_MB = 1024 * 1024;
/** `7z l -slt` prints roughly 300 bytes of fields per entry; this budget leaves room for long names. */
const LISTING_BYTES_PER_ENTRY = 1024;
const LISTING_BUFFER_SLACK_BYTES = BYTES_PER_MB;
/** 7-Zip wildcard characters; a link name containing one cannot be excluded with an exact `-x!` pattern. */
const EXCLUDE_WILDCARD_PATTERN = /[*?]/;
const MAX_LEAF_FILENAME_BYTES = 255;
const UNIX_MODE_SHIFT = 16;

/** `[^\n]` rather than `.`: CR, U+2028 and U+2029 are legal in names and `.` would not match them. */
const LISTING_FIELD_PATTERN = /^([^\n]+?) =(?: ([^\n]*))?$/;
const DECIMAL_PATTERN = /^\d+$/;
const UNIX_SYMLINK_MODE = /^l[-rwxsStT]{9}$/;
const UNIX_DIRECTORY_MODE = /^d[-rwxsStT]{9}$/;
const UNIX_SPECIAL_MODE = /^[cbps][-rwxsStT]{9}$/;
/** 7-Zip prints Windows attribute bits as these letters; `L` is FILE_ATTRIBUTE_REPARSE_POINT. */
const WINDOWS_ATTRIBUTE_LETTERS = /^[RHS8DAdNTsLCOIEV]+$/;
/** Unix mode in the high 16 bits, printed as hex when 7-Zip cannot render it as `rwx`. */
const HEX_ATTRIBUTE = /^[0-9A-F]{8}$/;
/** A Windows drive: a letter and a colon that end the first component (`C:\x`, `C:/x`, `C:`). `a:b.txt` is an ordinary name. */
const DRIVE_LETTER_PREFIX = /^[A-Za-z]:(?:[\\/]|$)/;
/** With no password supplied, 7-Zip prompts for one and aborts when stdin is closed ("Break signaled", exit 255). */
export const PASSWORD_PROMPT_ABORT_PATTERN = /^(?:Break signaled|Enter password.*)$/m;
/**
 * The prompt 7-Zip prints on stdout before reading a password from stdin; it is not part of a listing.
 * p7zip and 7-Zip up to 23.01 print "Enter password (will not be echoed):", 7-Zip 26.01 "Enter password:".
 */
const SEVEN_ZIP_PASSWORD_PROMPT = /^Enter password(?: \(will not be echoed\))?:/gm;

/** Removes 7-Zip's password prompt from a listing, which it prints whenever it reads the answer from stdin. */
export function stripSevenZipPasswordPrompt(stdout: string): string {
  return stdout.replace(SEVEN_ZIP_PASSWORD_PROMPT, '');
}

/**
 * Every `-slt` key 7-Zip 16.02, 21.07, 22.01 and 23.01 print for the archives in the test corpus and for the
 * real source containers in tests/fixtures/archive-sources (ISO, UDF, CAB, ARJ, LZH, RPM, DEB, CPIO, WIM, DMG,
 * HFS+, ext4, FAT, VHD, CHM, SquashFS, MSI, NSIS, Z, LZMA; 'Metadata Changed' comes from UDF and HFS+, 'Copy Link' from RAR5), plus
 * the remaining per-item property names 7-Zip defines. A key outside this set can only come from a forged value
 * (p7zip 16.02 prints raw line breaks), so the listing is rejected.
 */
const KNOWN_LISTING_KEYS = new Set([
  'Path', 'Name', 'Extension', 'Folder', 'Size', 'Packed Size', 'Modified', 'Created', 'Accessed', 'Attributes',
  'Encrypted', 'Comment', 'CRC', 'Method', 'Block', 'Solid', 'Anti', 'Characteristics', 'Host OS', 'Version',
  'Volume Index', 'Offset', 'Position', 'Split Before', 'Split After', 'Dictionary Size', 'File System',
  'Link', 'Hard Link', 'Symbolic Link', 'Copy Link', 'Links', 'iNode', 'Mode', 'User', 'Group', 'User ID', 'Group ID',
  'Device Major', 'Device Minor', 'Dev Major', 'Dev Minor', 'Short Name', 'Alternate Stream', 'Alternate Streams',
  'NT Security', 'Stream ID', 'Checksum', 'SHA-1', 'SHA-256', 'BLAKE2sp', 'MD5', 'XXH64', 'Commented', 'Deleted',
  'Path Prefix', 'Local Name', 'Provider', 'Aux', 'Tree', 'Type', 'Metadata Changed',
]);

/** Deepest entry path (in segments) an archive may contain or an extraction may produce. */
export const MAX_ENTRY_PATH_DEPTH = 256;

/**
 * Decoded output up to which the compression ratio is not judged (32 MiB). Legitimate data compresses past 100:1 at
 * sizes far above a few kilobytes (a sparse disk image, repeated log lines, a file of one repeated pattern), and the
 * absolute size cap already bounds what any output can cost, so a ratio verdict on a small output only refuses real
 * files. Every archive path (the native 7-Zip pipeline, the gzip, ZIP and 7z readers, the single-stream wrappers, the
 * package layers and Zstandard) shares this one floor; the ratio itself and the size cap are unchanged.
 */
export const ARCHIVE_RATIO_FLOOR_BYTES = 32 * 1024 * 1024;

/** True when `decodedBytes` from `archiveBytes` is past the floor and beyond the maximum compression ratio. */
export function exceedsArchiveRatio(decodedBytes: number, archiveBytes: number, maxRatio: number): boolean {
  return decodedBytes > ARCHIVE_RATIO_FLOOR_BYTES && archiveBytes > 0 && decodedBytes / archiveBytes > maxRatio;
}
export const MAX_ENTRY_FILTER_PATTERNS = 1_000;
export const MAX_ENTRY_FILTER_TOTAL_BYTES = 64 * 1024;
export const ENTRY_FILTER_FORBIDDEN_CHARACTERS = /[\0\r\n]/;
/** C0 and C1 controls and the line and paragraph separators, which would break or forge a line of a log or a listing. */
const CONTROL_CHARACTER_SOURCE = '[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]';
const ENTRY_NAME_FORBIDDEN_CHARACTERS = new RegExp(CONTROL_CHARACTER_SOURCE);
/** Extensions whose payload 7-Zip names with a suffix ("tgz" unpacks to "<name>.tar"); every other extension is only dropped. */
export const WRAPPER_EXTENSION_SUFFIXES = new Map<string, string>([
  ['tgz', '.tar'],
  ['tbz2', '.tar'],
  ['tbz', '.tar'],
  ['txz', '.tar'],
]);

/** Output bound for a listing that may hold at most `limits.MAX_FILES` entries. */
export function listingBufferLimit(limits: ArchiveExtractionLimits): number {
  return (limits.MAX_FILES + 1) * LISTING_BYTES_PER_ENTRY + LISTING_BUFFER_SLACK_BYTES;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const SPECIAL_FILE_TYPES = new Set([0o020000, 0o060000, 0o010000, 0o140000]);

function describeLimitMb(limits: ArchiveExtractionLimits): string {
  return `${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / BYTES_PER_MB)}MB)`;
}

/** `count` is null when only the cap, not the exact count, is known (the listing overflowed its buffer). */
export function entryCountError(count: number | null, limits: ArchiveExtractionLimits): UnsafeArchiveError {
  const observed = count === null ? '' : ` (${count})`;
  return new UnsafeArchiveError(
    'entry-count',
    `Archive bomb detected: file count${observed} exceeds limit of ${limits.MAX_FILES}`
  );
}

export function sizeError(limits: ArchiveExtractionLimits): UnsafeArchiveError {
  return new UnsafeArchiveError(
    'uncompressed-size',
    `Archive bomb detected: uncompressed size exceeds limit of ${describeLimitMb(limits)}`
  );
}

export function ratioError(totalBytes: number, archiveBytes: number, limits: ArchiveExtractionLimits): UnsafeArchiveError {
  return new UnsafeArchiveError(
    'compression-ratio',
    `Archive bomb detected: compression ratio (${(totalBytes / archiveBytes).toFixed(1)}:1) exceeds ${limits.MAX_RATIO}:1 limit`
  );
}

export function assertWithinSizeAndRatio(totalBytes: number, archiveBytes: number, limits: ArchiveExtractionLimits): void {
  if (totalBytes > limits.MAX_UNCOMPRESSED_SIZE) {
    throw sizeError(limits);
  }
  if (exceedsArchiveRatio(totalBytes, archiveBytes, limits.MAX_RATIO)) {
    throw ratioError(totalBytes, archiveBytes, limits);
  }
}

/**
 * The bound on what one archive may unpack to when only its size is known: the size cap, or the larger of the ratio
 * floor and the ratio cap times the archive's own size when that is smaller. A stream that passes it is within both
 * caps; one that does not is a bomb.
 */
export function unpackedBytesCap(archiveBytes: number, limits: ArchiveExtractionLimits): number {
  return Math.min(limits.MAX_UNCOMPRESSED_SIZE, Math.max(ARCHIVE_RATIO_FLOOR_BYTES, Math.floor(archiveBytes * limits.MAX_RATIO)));
}

/** The typed error for output that outgrew {@link unpackedBytesCap}: the ratio cap when it was the binding one, else the size cap. */
export function unpackedBytesCapError(archiveBytes: number, limits: ArchiveExtractionLimits): UnsafeArchiveError {
  if (Math.max(ARCHIVE_RATIO_FLOOR_BYTES, Math.floor(archiveBytes * limits.MAX_RATIO)) < limits.MAX_UNCOMPRESSED_SIZE) {
    return new UnsafeArchiveError(
      'compression-ratio',
      `Archive bomb detected: compression ratio exceeds ${limits.MAX_RATIO}:1 limit`
    );
  }
  return sizeError(limits);
}

interface AttributeClassification {
  isDirectory: boolean;
  isSymlink: boolean;
  isSpecial: boolean;
}

function classifyAttributeToken(token: string, into: AttributeClassification): void {
  if (UNIX_SYMLINK_MODE.test(token)) {
    into.isSymlink = true;
  } else if (UNIX_DIRECTORY_MODE.test(token)) {
    into.isDirectory = true;
  } else if (UNIX_SPECIAL_MODE.test(token)) {
    into.isSpecial = true;
  } else if (HEX_ATTRIBUTE.test(token)) {
    const fileType = (Number.parseInt(token, 16) >>> UNIX_MODE_SHIFT) & S_IFMT;
    if (fileType === S_IFLNK) {
      into.isSymlink = true;
    } else if (fileType === S_IFDIR) {
      into.isDirectory = true;
    } else if (SPECIAL_FILE_TYPES.has(fileType)) {
      into.isSpecial = true;
    }
  } else if (WINDOWS_ATTRIBUTE_LETTERS.test(token)) {
    if (token.includes('D')) into.isDirectory = true;
    if (token.includes('L')) into.isSymlink = true;
  }
}

function buildListedEntry(fields: Map<string, string>, payloadName?: string): ListedArchiveEntry {
  const entryPath = fields.get('Path') ?? payloadName;
  if (entryPath === undefined) {
    throw new UnsafeArchiveError('malformed-listing', 'Archive listing contains an entry without a path.');
  }
  const classification: AttributeClassification = {
    isDirectory: fields.get('Folder') === '+',
    isSymlink: false,
    isSpecial: false,
  };
  for (const key of ['Attributes', 'Mode']) {
    for (const token of (fields.get(key) ?? '').split(/\s+/)) {
      if (token) classifyAttributeToken(token, classification);
    }
  }

  const symbolicTarget = fields.get('Symbolic Link') ?? '';
  const hardTarget = fields.get('Hard Link') ?? '';
  let linkKind: ListedArchiveEntry['linkKind'] = null;
  if (classification.isSymlink || symbolicTarget !== '') {
    linkKind = 'symlink';
  } else if (hardTarget !== '') {
    linkKind = 'hardlink';
  }

  const linkTarget = linkKind === 'symlink' ? symbolicTarget : hardTarget;
  const rawSize = fields.get('Size') ?? '';
  const method = fields.get('Method') ?? '';
  return {
    path: entryPath,
    isDirectory: classification.isDirectory,
    sizeBytes: DECIMAL_PATTERN.test(rawSize) ? Number(rawSize) : null,
    linkKind,
    ...(linkTarget !== '' ? { linkTarget } : {}),
    isSpecial: classification.isSpecial,
    ...(fields.get('Split After') === '+' ? { splitAfter: true } : {}),
    ...(fields.get('Split Before') === '+' ? { splitBefore: true } : {}),
    ...(fields.get('Alternate Stream') === '+' ? { alternateStream: true } : {}),
    ...(method === '' ? {} : { method }),
    ...(fields.has('Path') ? {} : { wrapperPayload: true }),
  };
}

export interface ListingParseOptions {
  /**
   * Single-stream wrapper formats (gz, bz2, xz, ...) list their one payload without a `Path`. When the
   * listing is exactly one such block, it is that payload and takes this name. Otherwise a block
   * without a path is malformed.
   */
  payloadName?: string;
}

/**
 * Parses `7z l -slt -ba` output. Anything that is not `Key = Value` fails closed, and so does a block
 * that repeats a key. Some 7-Zip builds (p7zip 16.02) print raw line breaks from names, comments and
 * link targets, so a hostile value can carry fake `Key = Value` lines; the repeated key it forges (the
 * real field is always printed too) is what exposes it. Newer builds rewrite the line breaks.
 */
export function parse7zTechnicalListing(stdout: string, options: ListingParseOptions = {}): ListedArchiveEntry[] {
  const blocks: Array<Map<string, string>> = [];
  let fields = new Map<string, string>();
  const flush = (): void => {
    if (fields.size > 0) {
      blocks.push(fields);
      fields = new Map<string, string>();
    }
  };
  for (const line of stdout.split(/\r?\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    const match = LISTING_FIELD_PATTERN.exec(line);
    if (!match) {
      throw new UnsafeArchiveError('malformed-listing', 'Archive listing contains an unrecognized line.');
    }
    if (!KNOWN_LISTING_KEYS.has(match[1])) {
      throw new UnsafeArchiveError('malformed-listing', 'Archive listing contains an unknown field.');
    }
    if (fields.has(match[1])) {
      throw new UnsafeArchiveError('malformed-listing', 'Archive listing repeats a field within one entry.');
    }
    fields.set(match[1], match[2] ?? '');
  }
  flush();

  const isWrapperPayload = options.payloadName !== undefined && blocks.length === 1 && !blocks[0].has('Path');
  return blocks.map((block) => buildListedEntry(block, isWrapperPayload ? options.payloadName : undefined));
}

/**
 * Hard links whose target is a regular entry of the same archive are as safe as the entries they repeat: 7-Zip makes them
 * between names inside the extraction root, and the packer stores each name with its content. They come back as ordinary
 * entries. A hard link whose target is not such an entry (missing, a link itself, a directory, or a name that is not a
 * plain relative path) stays a link, for the policy to skip or refuse. The extracted tree is checked again afterwards
 * (see `allowInternalHardLinks`), so this reading of the listing is not the only guard.
 */
export function acceptInternalHardLinks(entries: ListedArchiveEntry[]): ListedArchiveEntry[] {
  const regularFiles = new Set<string>();
  for (const entry of entries) {
    if (entry.linkKind === null && !entry.isDirectory && !entry.isSpecial) regularFiles.add(normalizeEntryKey(entry.path));
  }
  return entries.map((entry) => {
    const target = entry.linkTarget;
    if (entry.linkKind !== 'hardlink' || target === undefined || entryPathProblem(target) !== null) return entry;
    if (!regularFiles.has(normalizeEntryKey(target))) return entry;
    const { linkTarget: _target, ...extracted } = entry;
    return { ...extracted, linkKind: null };
  });
}

const SLASH_CODE = 0x2f;
const BACKSLASH_CODE = 0x5c;
const DOT_CODE = 0x2e;

/** Whether a component of the path (split on either separator) is `..`; one pass, no array. */
function hasParentComponent(rawPath: string): boolean {
  let start = 0;
  for (let at = 0; at <= rawPath.length; at++) {
    const code = at === rawPath.length ? SLASH_CODE : rawPath.charCodeAt(at);
    if (code !== SLASH_CODE && code !== BACKSLASH_CODE) continue;
    if (at - start === 2 && rawPath.charCodeAt(start) === DOT_CODE && rawPath.charCodeAt(start + 1) === DOT_CODE) return true;
    start = at + 1;
  }
  return false;
}

/** Whether the name, after its leading empty and `.` components, starts with a drive: `./C:/x`, `.\\C:\\x` and `.//C:/x` canonicalise to `C:/x`. */
function canonicalFormIsDrivePath(rawPath: string): boolean {
  let start = 0;
  for (let at = 0; at < rawPath.length; at++) {
    const code = rawPath.charCodeAt(at);
    if (code === SLASH_CODE || code === BACKSLASH_CODE) {
      if (at - start > 1 || (at - start === 1 && rawPath.charCodeAt(start) !== DOT_CODE)) break;
      start = at + 1;
    }
  }
  return start > 0 && DRIVE_LETTER_PREFIX.test(rawPath.slice(start));
}

/** Why an entry name cannot be extracted under the root, or null when it is a plain relative path. */
function entryPathProblem(rawPath: string): 'path-traversal' | 'absolute-path' | 'invalid-entry-name' | null {
  if (rawPath === '' || ENTRY_NAME_FORBIDDEN_CHARACTERS.test(rawPath)) {
    return 'invalid-entry-name';
  }
  const first = rawPath.charCodeAt(0);
  if (first === SLASH_CODE || first === BACKSLASH_CODE || DRIVE_LETTER_PREFIX.test(rawPath) || canonicalFormIsDrivePath(rawPath)) {
    return 'absolute-path';
  }
  return hasParentComponent(rawPath) ? 'path-traversal' : null;
}

const PATH_SEPARATOR_PATTERN = /[\\/]/;

/** Number of path components, ignoring empty and `.` segments. */
function entryPathDepth(rawPath: string): number {
  let depth = 0;
  let start = 0;
  for (let at = 0; at <= rawPath.length; at++) {
    const code = at === rawPath.length ? SLASH_CODE : rawPath.charCodeAt(at);
    if (code !== SLASH_CODE && code !== BACKSLASH_CODE) continue;
    const length = at - start;
    if (length > 1 || (length === 1 && rawPath.charCodeAt(start) !== DOT_CODE)) depth++;
    start = at + 1;
  }
  return depth;
}

/**
 * Records the path an entry occupies and every ancestor directory it implies. Each recorded path already
 * has all its ancestors recorded, so climbing stops at the first one present: linear overall.
 */
function occupyPath(occupied: Set<string>, rawPath: string): void {
  const key = normalizeEntryKey(rawPath);
  if (key === '') return;
  occupied.add(key);
  for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) {
    const parent = key.slice(0, slash);
    if (occupied.has(parent)) break;
    occupied.add(parent);
  }
}

/** A name that ends this way names a directory in every writer; a file entry carrying it is a disguised directory header. */
const TRAILING_SEPARATOR_PATTERN = /[\\/]$/;

/** Longest stretch of an entry name a message quotes; the rest of a name made to fill a log is cut off. */
const QUOTED_NAME_MAX_CHARS = 200;
const CONTROL_CHARACTERS = new RegExp(CONTROL_CHARACTER_SOURCE, 'g');
const ASCII_ONLY = /^[\u0000-\u007f]*$/;
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

/** An entry name as a message quotes it: cut to {@link QUOTED_NAME_MAX_CHARS} (not inside a surrogate pair) and with control characters written out. */
export function quotedEntryName(rawPath: string): string {
  let shown = rawPath;
  if (rawPath.length > QUOTED_NAME_MAX_CHARS) {
    const last = rawPath.charCodeAt(QUOTED_NAME_MAX_CHARS - 1);
    const end = last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX ? QUOTED_NAME_MAX_CHARS - 1 : QUOTED_NAME_MAX_CHARS;
    shown = `${rawPath.slice(0, end)}...`;
  }
  return shown.replace(CONTROL_CHARACTERS, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function entryPathError(rawPath: string, storedName: string): UnsafeArchiveError | null {
  const problem = entryPathProblem(rawPath);
  if (problem === null && entryPathDepth(rawPath) <= MAX_ENTRY_PATH_DEPTH) return null;
  const quoted = quotedEntryName(storedName);
  if (problem === 'invalid-entry-name') {
    return new UnsafeArchiveError('invalid-entry-name', `Archive contains an entry with an empty name or one holding a control character ('${quoted}').`);
  }
  if (problem === 'absolute-path') {
    return new UnsafeArchiveError('absolute-path', `Archive contains an entry with an absolute path ('${quoted}').`);
  }
  if (problem === 'path-traversal') {
    return new UnsafeArchiveError('path-traversal', `Archive contains an entry that escapes the extraction directory ('${quoted}').`);
  }
  return new UnsafeArchiveError('path-depth', `Archive contains an entry nested deeper than ${MAX_ENTRY_PATH_DEPTH} levels ('${quoted}').`);
}

/**
 * The refusal an entry name earns, or null when it is a plain relative path: not empty, free of control characters,
 * not absolute, not a drive path, not climbing out with `..`, and not nested deeper than the cap. The name is also
 * checked after Unicode compatibility folding, because a fullwidth full stop or solidus becomes `.` or `/` in a layer
 * that normalises (a Windows code page, macOS, a search index). Plain ASCII is its own folding, so it is checked once.
 * The error names the entry as it is stored. A name is only ever accepted or refused here, never rewritten.
 */
export function archiveEntryNameError(rawPath: string): UnsafeArchiveError | null {
  const stored = entryPathError(rawPath, rawPath);
  if (stored !== null || ASCII_ONLY.test(rawPath)) return stored;
  const folded = rawPath.normalize('NFKC');
  return folded === rawPath ? null : entryPathError(folded, rawPath);
}

/** Throws the refusal {@link archiveEntryNameError} finds for an entry name. */
export function assertSafeArchiveEntryName(rawPath: string): void {
  const refusal = archiveEntryNameError(rawPath);
  if (refusal !== null) throw refusal;
}

/** Refuses a bare listing (one name per line, as `unrar lb` prints it) when it holds more names than the entry cap or a name that is not a plain relative path. */
export function assertListedNamesSafe(listing: string, limits: ArchiveExtractionLimits): void {
  const names = listing.split('\n');
  if (names.length > limits.MAX_FILES + 1) throw entryCountError(names.length, limits);
  for (const name of names) {
    if (name !== '') assertSafeArchiveEntryName(name);
  }
}

/** The running total with one entry's declared size added; a size that is not a safe integer, or a total over the cap, is refused. */
function addDeclaredBytes(total: number, entry: ListedArchiveEntry, limits: ArchiveExtractionLimits): number {
  if (entry.sizeBytes === null || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
    throw new UnsafeArchiveError('malformed-listing', 'Archive listing is missing a valid size for a file entry.');
  }
  const sum = total + entry.sizeBytes;
  if (sum > limits.MAX_UNCOMPRESSED_SIZE) throw sizeError(limits);
  return sum;
}

export interface ListingPolicyOptions {
  /** Let link entries pass (reported in `skippedLinks`) instead of rejecting the archive. */
  skipLinks?: boolean;
  /**
   * Count the declared size of a skipped link toward the size cap and the ratio. For a caller whose reader still
   * streams a link's data (`7z x -so` writes it out like any file's) even though the link itself is left out.
   */
  countLinkBytes?: boolean;
}

/**
 * Enforces the extraction policy on a listing before anything is written to disk.
 * Counts every listed entry (directories included) so empty-directory floods are bounded too.
 * One pass over the entries, so the cost is linear in the entry count.
 */
export function assertSafeArchiveListing(
  entries: ListedArchiveEntry[],
  archiveBytes: number,
  limits: ArchiveExtractionLimits,
  policy: ListingPolicyOptions = {}
): ListingVerdict {
  if (entries.length > limits.MAX_FILES) {
    throw entryCountError(entries.length, limits);
  }
  let totalBytes = 0;
  const skippedLinks: string[] = [];
  // Unique paths the extraction will create: listed entries plus the directories they imply. An entry
  // such as `N/d/d/.../f` is one listing line but creates a directory per level.
  const occupied = new Set<string>();
  for (const entry of entries) {
    assertSafeArchiveEntryName(entry.path);
    if (entry.linkKind !== null) {
      if (!policy.skipLinks) {
        throw new UnsafeArchiveError('link-entry', 'Archive contains a symbolic or hard link entry, which is not extracted.');
      }
      if (EXCLUDE_WILDCARD_PATTERN.test(entry.path)) {
        throw new UnsafeArchiveError('link-entry', 'A link entry name contains a wildcard and cannot be skipped safely.');
      }
      skippedLinks.push(entry.path);
      if (policy.countLinkBytes) totalBytes = addDeclaredBytes(totalBytes, entry, limits);
      continue;
    }
    if (entry.isSpecial) {
      throw new UnsafeArchiveError('special-entry', 'Archive contains a device, FIFO or socket entry.');
    }
    if (!entry.isDirectory && TRAILING_SEPARATOR_PATTERN.test(entry.path)) {
      throw new UnsafeArchiveError('invalid-entry-name', 'Archive contains a file entry whose name ends in a path separator.');
    }
    occupyPath(occupied, entry.path);
    if (occupied.size > limits.MAX_FILES) {
      throw entryCountError(occupied.size, limits);
    }
    if (entry.sizeBytes === null) {
      // A wrapper's stream size may be unstated; RLIMIT_FSIZE and the post-extraction walk bound it.
      if (entry.isDirectory || entry.wrapperPayload) continue;
      throw new UnsafeArchiveError('malformed-listing', 'Archive listing is missing a valid size for a file entry.');
    }
    // Every non-link entry counts, directories included: a patched header can make a "directory" carry data.
    totalBytes = addDeclaredBytes(totalBytes, entry, limits);
    if (entry.isDirectory && entry.sizeBytes > 0) {
      throw new UnsafeArchiveError('malformed-listing', 'Archive directory entry declares file data.');
    }
  }
  if (skippedLinks.length > 0) {
    // An exclusion pattern removes every entry with that path, so a regular entry sharing a link's path
    // would be dropped without being reported.
    const linkPaths = new Set(skippedLinks);
    const shared = entries.some((entry) => entry.linkKind === null && linkPaths.has(entry.path));
    if (shared) {
      throw new UnsafeArchiveError('link-entry', 'A link entry shares its path with another entry and cannot be skipped safely.');
    }
    // An entry below a skipped link was written through the link: an exclusion pattern drops it with the link, and a
    // route that reads the archive in process must refuse it the same way, so the verdict does not depend on the route.
    const linkKeys = new Set(skippedLinks.map(normalizeEntryKey));
    const below = entries.some((entry) => {
      if (entry.linkKind !== null) return false;
      const key = normalizeEntryKey(entry.path);
      for (let slash = key.indexOf('/'); slash > 0; slash = key.indexOf('/', slash + 1)) {
        if (linkKeys.has(key.slice(0, slash))) return true;
      }
      return false;
    });
    if (below) {
      throw new UnsafeArchiveError('link-entry', 'Skipping link entries would also drop regular entries, so the archive was rejected.');
    }
  }
  assertWithinSizeAndRatio(totalBytes, archiveBytes, limits);
  return { entryCount: entries.length, totalBytes, skippedLinks };
}

/**
 * Refuses a listing that uses one path both as a file and as a directory (a file `a` with an entry `a/b` below it, or
 * a directory entry `a/` next to a file `a`): no file tree can hold both. Linear in the entries.
 */
export function assertNoFileDirectoryConflict(entries: ListedArchiveEntry[]): void {
  const files = new Set<string>();
  const directories = new Set<string>();
  for (const entry of entries) {
    if (entry.linkKind !== null) continue;
    const key = normalizeEntryKey(entry.path);
    if (key === '') continue;
    (entry.isDirectory ? directories : files).add(key);
    for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) {
      const parent = key.slice(0, slash);
      if (directories.has(parent)) break; // every recorded directory already has its ancestors recorded
      directories.add(parent);
    }
  }
  for (const key of files) {
    if (directories.has(key)) {
      throw new UnsafeArchiveError('malformed-listing', 'Archive uses one path both as a file and as a directory.');
    }
  }
}

/**
 * The path an entry occupies once extracted: separators unified, and empty and `.` segments dropped,
 * so `a`, `./a`, `a/` and `d//b` / `d/./b` compare equal. Linear in the name length.
 */
export function normalizeEntryKey(name: string): string {
  const kept: string[] = [];
  for (const segment of name.split(PATH_SEPARATOR_PATTERN)) {
    if (segment !== '' && segment !== '.') kept.push(segment);
  }
  return kept.join('/');
}

/**
 * The first path two extracted entries would share, or null. A directory entry ('d/') and a file ('d')
 * name the same path; two directory entries for one path do not collide. One pass, linear in the entries.
 */
export function findEntryCollision(entries: ListedArchiveEntry[]): string | null {
  const seen = new Map<string, { count: number; hasNonDirectory: boolean }>();
  for (const entry of entries) {
    if (entry.linkKind !== null) continue;
    const normalized = normalizeEntryKey(entry.path);
    const state = seen.get(normalized);
    if (state) {
      state.count++;
      state.hasNonDirectory = state.hasNonDirectory || !entry.isDirectory;
    } else {
      seen.set(normalized, { count: 1, hasNonDirectory: !entry.isDirectory });
    }
  }
  for (const [normalized, state] of seen) {
    if (state.count > 1 && state.hasNonDirectory) return normalized;
  }
  return null;
}

/**
 * Applies the extraction collision policy to a vetted listing, before anything is written.
 * 'overwrite' keeps the last entry (what 7-Zip does); 'error' rejects; 'rename' hands the archive to an
 * engine that can rename.
 */
export function assertCollisionPolicy(entries: ListedArchiveEntry[], policy: ArchiveCollisionPolicy = 'rename'): void {
  if (policy === 'overwrite') return;
  const collision = findEntryCollision(entries);
  if (collision === null) return;
  if (policy === 'error') {
    throw new ArchiveEntryCollisionError(
      collision,
      `Archive entry collision detected for '${collision}' under collision policy 'error'.`
    );
  }
  throw new NativeRenameUnsupportedError(collision);
}

/**
 * After excluding link entries, the listing must lose exactly those entries and nothing else:
 * proof that the exclusion patterns did not silently drop regular files.
 */
export function assertExclusionExact(full: ListedArchiveEntry[], filtered: ListedArchiveEntry[]): void {
  const balance = new Map<string, number>();
  for (const entry of full) {
    if (entry.linkKind === null) {
      balance.set(entry.path, (balance.get(entry.path) ?? 0) + 1);
    }
  }
  for (const entry of filtered) {
    balance.set(entry.path, (balance.get(entry.path) ?? 0) - 1);
  }
  for (const remaining of balance.values()) {
    if (remaining !== 0) {
      throw new UnsafeArchiveError(
        'link-entry',
        'Skipping link entries would also drop regular entries, so the archive was rejected.'
      );
    }
  }
}

/**
 * 7-Zip applies the mode an archive stored. Two things about that are not safe to pass on. A mode may have no permission
 * bits at all (the packages of a distribution have such files), so the owner is given read access to files and full access
 * to directories, which packing, listing and deleting need. And a mode may carry setuid, setgid or sticky bits, which
 * have no place in a converted archive: the packer would store them, and whoever extracts that archive as a privileged
 * user would get a set-user-ID file. Only the nine permission bits are kept (plus the owner access).
 */
const OWNER_FILE_ACCESS = 0o600;
const OWNER_DIRECTORY_ACCESS = 0o700;
const PERMISSION_BITS = 0o777;
const MODE_BITS = 0o7777;

function normalizeExtractedMode(entry: string, mode: number, ownerAccess: number): void {
  const wanted = (mode & PERMISSION_BITS) | ownerAccess;
  if (wanted !== (mode & MODE_BITS)) fs.chmodSync(entry, wanted);
}

function isInside(realRoot: string, candidate: string): boolean {
  return candidate === realRoot || candidate.startsWith(realRoot + path.sep);
}

/**
 * Walks an extraction root with `lstat` (never following links), rejects any symlink, hard link or
 * special file, and enforces the caps and the depth limit on what was actually written (the listing
 * is only what the archive claimed). The root is resolved once; every entry is reached by joining
 * names onto it, and since `lstat` shows no link below it, nothing can lead outside. A per-entry
 * `realpath` would re-resolve the whole path each time and make the walk cubic in the nesting depth.
 */
export function assertExtractionContained(
  root: string,
  archiveBytes: number,
  limits: ArchiveExtractionLimits,
  options: { allowInternalHardLinks?: boolean } = {}
): ContainedTree {
  const realRoot = fs.realpathSync(root);
  const files: ExtractedFile[] = [];
  const sharedInodes = new Map<string, { names: number; links: number }>();
  const sharedFiles: Array<{ abs: string; mode: number }> = [];
  let entryCount = 0;
  let totalBytes = 0;
  const pending: Array<{ abs: string; rel: string; depth: number }> = [{ abs: realRoot, rel: '', depth: 0 }];

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const depth = next.depth + 1;
    if (depth > MAX_ENTRY_PATH_DEPTH) {
      throw new UnsafeArchiveError('path-depth', `Extraction produced a path nested deeper than ${MAX_ENTRY_PATH_DEPTH} levels.`);
    }
    for (const name of fs.readdirSync(next.abs)) {
      const abs = path.join(next.abs, name);
      const rel = next.rel === '' ? name : `${next.rel}/${name}`;
      const stat = fs.lstatSync(abs);

      if (stat.isSymbolicLink()) {
        throw new UnsafeArchiveError('link-entry', 'Extraction produced a symbolic link, which is not allowed.');
      }
      if (!isInside(realRoot, abs)) {
        throw new UnsafeArchiveError('escaped-root', 'Extraction produced an entry outside the extraction directory.');
      }

      entryCount++;
      if (entryCount > limits.MAX_FILES) {
        throw entryCountError(entryCount, limits);
      }

      if (stat.isDirectory()) {
        normalizeExtractedMode(abs, stat.mode, OWNER_DIRECTORY_ACCESS);
        pending.push({ abs, rel, depth });
      } else if (stat.isFile()) {
        if (stat.nlink > 1) {
          if (!options.allowInternalHardLinks) {
            throw new UnsafeArchiveError('link-entry', 'Extraction produced a hard link, which is not allowed.');
          }
          recordSharedInode(sharedInodes, abs, stat.nlink);
          sharedFiles.push({ abs, mode: stat.mode });
        } else {
          normalizeExtractedMode(abs, stat.mode, OWNER_FILE_ACCESS);
        }
        totalBytes += stat.size;
        if (totalBytes > limits.MAX_UNCOMPRESSED_SIZE) {
          throw sizeError(limits);
        }
        files.push({ relPath: rel, absPath: abs, sizeBytes: stat.size });
      } else {
        throw new UnsafeArchiveError('special-entry', 'Extraction produced a device, FIFO or socket entry.');
      }
    }
  }

  // A name outside the root would make the inode's link count larger than the names found inside it.
  for (const shared of sharedInodes.values()) {
    if (shared.names !== shared.links) {
      throw new UnsafeArchiveError('link-entry', 'Extraction produced a hard link to a file outside the extraction directory.');
    }
  }
  // Only now is every name of these inodes known to be inside the root, so changing a mode cannot reach a file outside it.
  for (const shared of sharedFiles) normalizeExtractedMode(shared.abs, shared.mode, OWNER_FILE_ACCESS);
  assertWithinSizeAndRatio(totalBytes, archiveBytes, limits);
  files.sort((x, y) => (x.relPath < y.relPath ? -1 : 1));
  return { files, entryCount, totalBytes, skippedLinks: [], alternateStreams: 0 };
}

/** Counts one more name for the inode of `file`; the key is read as a bigint so two inodes never share a key by rounding. */
function recordSharedInode(shared: Map<string, { names: number; links: number }>, file: string, links: number): void {
  const exact = fs.lstatSync(file, { bigint: true });
  const key = `${exact.dev}:${exact.ino}`;
  const seen = shared.get(key);
  if (seen) {
    seen.names++;
  } else {
    shared.set(key, { names: 1, links });
  }
}

/**
 * Deletes a directory tree without recursion: `fs.rmSync` recurses once per level and overflows the
 * stack on trees nested a few thousand levels deep. Links are removed, never followed. Throws when
 * something cannot be removed.
 */
export function removeDirectoryTree(root: string): void {
  if (fs.lstatSync(root).isSymbolicLink()) {
    throw new UnsafeArchiveError('link-entry', 'Refusing to remove a directory tree through a symbolic link.');
  }
  const directories: string[] = [];
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    directories.push(next);
    for (const entry of fs.readdirSync(next, { withFileTypes: true })) {
      const abs = path.join(next, entry.name);
      if (entry.isDirectory()) {
        pending.push(abs);
      } else {
        fs.unlinkSync(abs);
      }
    }
  }
  for (let i = directories.length - 1; i >= 0; i--) {
    fs.rmdirSync(directories[i]);
  }
}

/** Best-effort cleanup for `finally` blocks: never masks the real error, but a failure is logged, not swallowed. */
export function cleanupDirectoryTree(root: string): void {
  if (!fs.existsSync(root)) return;
  try {
    removeDirectoryTree(root);
  } catch (err) {
    console.error(`[archive] failed to remove temporary directory ${root}:`, err);
  }
}

/**
 * Reduces a caller-supplied filename to a single safe path component: directories and drive
 * prefixes (either separator style) are dropped. Names that cannot name a file (NUL, empty, `.`,
 * `..`, or longer than a filesystem component) fail closed.
 */
export function sanitizeLeafFilename(name: string): string {
  if (name.includes('\0')) {
    throw new UnsafeArchiveError('unsafe-filename', 'Filename contains a NUL byte.');
  }
  const leaf = path.posix.basename(name.replace(/\\/g, '/'));
  if (leaf === '' || leaf === '.' || leaf === '..') {
    throw new UnsafeArchiveError('unsafe-filename', 'Filename does not name a file.');
  }
  if (Buffer.byteLength(leaf) > MAX_LEAF_FILENAME_BYTES) {
    throw new UnsafeArchiveError('unsafe-filename', 'Filename is too long.');
  }
  return leaf;
}

/**
 * Selective-extraction patterns travel as command-line arguments, so they are bounded in count and total
 * size (the OS caps the argument block) and must not carry NUL or line breaks.
 */
export function assertEntryFilterSafe(patterns: string[] | undefined): void {
  if (patterns === undefined) return;
  if (patterns.length > MAX_ENTRY_FILTER_PATTERNS) {
    throw new UnsafeArchiveError('invalid-entry-filter', `At most ${MAX_ENTRY_FILTER_PATTERNS} entry patterns are accepted.`);
  }
  let totalBytes = 0;
  for (const pattern of patterns) {
    if (pattern === '' || ENTRY_FILTER_FORBIDDEN_CHARACTERS.test(pattern)) {
      throw new UnsafeArchiveError('invalid-entry-filter', 'Entry patterns must be non-empty and free of NUL and line breaks.');
    }
    totalBytes += Buffer.byteLength(pattern);
    if (totalBytes > MAX_ENTRY_FILTER_TOTAL_BYTES) {
      throw new UnsafeArchiveError('invalid-entry-filter', 'The entry patterns are too long.');
    }
  }
}
