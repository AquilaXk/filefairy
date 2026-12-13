import fs from 'node:fs';
import path from 'node:path';
import {
  ArchiveEntryCollisionError,
  ArchivePasswordRequiredError,
  ConversionFailedError,
  EngineUnavailableError,
  InvalidArchivePasswordError,
  UnsupportedArchiveMethodError,
  type ArchiveCollisionPolicy,
} from '../types';
import type { ConversionRefusalCode } from '../refusal-codes';
import {
  execFileSyncConfined,
  getSanitizedEnvironment,
  resolveSandboxedCommand,
  SandboxedBufferLimitError,
  SandboxedProcessError,
} from '../security/process-sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { LIST_ALTERNATE_STREAMS, SKIP_ALTERNATE_STREAMS, separateAlternateStreams, type ArchiveListing } from './archive-alternate-streams';
import { damagedEntryMessage, diskImageMessage, multiVolumeMessage, nextVolumeName, unsupportedMethodMessage } from './archive-refusal-reasons';
import {
  archiveFailureStderr,
  assertArchivePasswordSafe,
  execFileSyncWithPasswordStdin,
  isArchivePasswordFailure,
  sevenZipReadPasswordInput,
} from './archive-password';

export { assertArchivePasswordSafe };
export { hasTarHeaderChecksum, hasTarMagic, hasTarMagicBlock, isTarHeaderBlock, readFirstTarBlock } from './archive-tar-detect';

import {
  UnsafeArchiveError,
  UnreadableArchiveError,
  UnopenableArchiveError,
  PASSWORD_PROMPT_ABORT_PATTERN,
  stripSevenZipPasswordPrompt,
  MAX_ENTRY_FILTER_PATTERNS,
  MAX_ENTRY_FILTER_TOTAL_BYTES,
  ENTRY_FILTER_FORBIDDEN_CHARACTERS,
  WRAPPER_EXTENSION_SUFFIXES,
  listingBufferLimit,
  entryCountError,
  sizeError,
  assertWithinSizeAndRatio,
  parse7zTechnicalListing,
  acceptInternalHardLinks,
  archiveEntryNameError,
  assertSafeArchiveListing,
  normalizeEntryKey,
  assertCollisionPolicy,
  assertExclusionExact,
  assertExtractionContained,
  type ArchiveExtractionLimits,
  type ListedArchiveEntry,
  type ContainedTree,
  type ListingVerdict,
} from './archive-extraction-policy';

export * from './archive-extraction-policy';


export interface ContainedExtractionRequest {
  p7zBin: string;
  archivePath: string;
  extractDir: string;
  /** Working directory for the 7z processes. */
  cwd: string;
  timeoutMs: number;
  /** Bound on 7z stdout/stderr for the extraction step (the listing has its own bound). */
  maxBuffer: number;
  limits: ArchiveExtractionLimits;
  /** Names the archive in error messages, e.g. `ZIP archive`. */
  label: string;
  /** The name the caller gave the archive, when known; a message names the next volume of a set by it. */
  archiveName?: string;
  password?: string;
  /** A 7z `-t<type>` switch for archives whose type cannot be detected from the file. */
  typeFlag?: string;
  /** Selective extraction patterns, passed to both the listing and the extraction as `-i!`. */
  includePatterns?: string[];
  /**
   * Divisor for the compression-ratio cap when the archive is a layer inside a larger input, such as
   * the tar inside a .tar.gz: the ratio is then measured against the original upload.
   */
  ratioBaseBytes?: number;
  /** Opt in to leaving link entries out of the extraction (reported in `skippedLinks`) instead of rejecting. */
  skipLinks?: boolean;
  /**
   * Accept files that share an inode when every name of that inode is inside the extraction root. A cpio writes the
   * hard links of a package that way and 7-Zip recreates them; one with a name outside the root is still refused.
   */
  allowInternalHardLinks?: boolean;
  /** What to do when two entries share a path. Defaults to 'rename', which native extraction hands to another engine. */
  collisionPolicy?: ArchiveCollisionPolicy;
  signal?: AbortSignal;
}

/** The password travels on 7z's stdin (never argv); `assertArchivePasswordSafe` refuses anything that could answer a further prompt. */
function passwordArgs(request: ContainedExtractionRequest): { args: string[]; stdin: Buffer | undefined } {
  assertArchivePasswordSafe(request.password);
  if (!request.password) {
    return { args: [], stdin: undefined };
  }
  // No switch on reads: 7-Zip prompts on its own when an entry or header is encrypted and reads the answer here.
  return { args: [], stdin: sevenZipReadPasswordInput(request.password) };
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

function includeArgs(request: ContainedExtractionRequest): string[] {
  return (request.includePatterns ?? []).map((pattern) => `-i!${pattern}`);
}

/**
 * The name 7-Zip gives the payload of a single-stream wrapper, from the name of the file on disk: the last extension is
 * dropped (`input.bz2` unpacks to `input`, `abc.bin` to `abc`), `.tar` is added for the tarball extensions (`tgz`), and a
 * file with no extension gets a `~` (`noext` unpacks to `noext~`). A file the job store names (`<digest>.bin`) takes the
 * same rule, so the name does not depend on the extension of the upload.
 */
function wrapperPayloadName(archivePath: string): string {
  const base = path.basename(archivePath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return `${base}~`;
  return `${base.slice(0, dot)}${WRAPPER_EXTENSION_SUFFIXES.get(base.slice(dot + 1).toLowerCase()) ?? ''}`;
}

function typeArgs(request: ContainedExtractionRequest): string[] {
  return request.typeFlag ? [request.typeFlag] : [];
}

interface RunFailure {
  kind: 'buffer' | 'process';
  exitCode: number | null;
  text: string;
}

interface SpawnSyncFailure extends Error {
  code?: string;
  status?: number | null;
  signal?: string | null;
  stderr?: Buffer | string;
  stdout?: Buffer | string;
}

/** Normalizes the failure shapes of the async sandbox executor and of execFileSync. */
function classifyRunFailure(err: unknown): RunFailure | null {
  if (err instanceof SandboxedBufferLimitError) {
    return { kind: 'buffer', exitCode: null, text: '' };
  }
  if (err instanceof SandboxedProcessError) {
    return { kind: 'process', exitCode: err.exitCode, text: `${err.message}\n${err.stderr}` };
  }
  if (err instanceof Error) {
    const failure = err as SpawnSyncFailure;
    if (failure.code === 'ENOBUFS' || failure.signal === 'SIGXFSZ') {
      return { kind: 'buffer', exitCode: null, text: '' };
    }
    if (typeof failure.status === 'number') {
      return {
        kind: 'process',
        exitCode: failure.status,
        text: `${failure.message}\n${failure.stderr?.toString() ?? ''}\n${failure.stdout?.toString() ?? ''}`,
      };
    }
  }
  return null;
}

/** What the messages of a refusal can say about the archive beyond the tool's own output. */
export interface ArchiveFailureContext {
  archivePath: string;
  /** The name the caller gave the archive. */
  archiveName?: string;
  /** The vetted listing, for the entry an extraction failed on. */
  listing?: ListedArchiveEntry[];
}

/**
 * Maps a failed 7z run to a typed error. Policy errors pass through; infrastructure failures
 * (timeouts, aborts, memory limits) keep their own types so callers can tell them apart.
 */
export function toArchiveFailure(
  err: unknown,
  label: string,
  phase: 'list' | 'extract',
  limits: ArchiveExtractionLimits,
  hasPassword: boolean,
  context?: ArchiveFailureContext
): unknown {
  // The collision error carries a numeric `status` like a child-process failure, so match it explicitly.
  if (err instanceof ConversionFailedError || err instanceof ArchiveEntryCollisionError) {
    return err;
  }
  const failure = classifyRunFailure(err);
  if (failure === null) {
    return err;
  }
  if (failure.kind === 'buffer') {
    return phase === 'list' ? entryCountError(null, limits) : sizeError(limits);
  }
  // Only the tool's own stderr lines decide: an entry name or the command line may contain the same words.
  const stderr = archiveFailureStderr(err);
  const passwordFailure = isArchivePasswordFailure(stderr) || (!hasPassword && PASSWORD_PROMPT_ABORT_PATTERN.test(stderr));
  if (passwordFailure) {
    return hasPassword
      ? new InvalidArchivePasswordError(`Invalid password for encrypted ${label}.`)
      : new ArchivePasswordRequiredError(`The ${label} is password protected. A password is required to extract.`);
  }
  const missingVolume = phase === 'list' ? multiVolumeRefusal(err, context) : null;
  if (missingVolume !== null) return missingVolume;
  const damaged = damagedEntryMessage(stderr);
  if (damaged !== null) return new UnreadableArchiveError(damaged);
  const unsupported = unsupportedMethodMessage(stderr, context?.listing ?? []);
  if (unsupported !== null) return new UnsupportedArchiveMethodError(unsupported);
  return new UnopenableArchiveError(
    `Could not read the archive: 7-Zip rejected the ${label} as malformed or unsupported (exit code ${failure.exitCode ?? 'unknown'}).`
  );
}


interface ListTarget {
  archivePath: string;
  typeFlag?: string;
  includePatterns?: string[];
  password?: string;
}

function listArgs(request: ContainedExtractionRequest, target: ListTarget, exclude: string[]): { args: string[]; stdin: Buffer | undefined } {
  const pw = passwordArgs({ ...request, password: target.password });
  const include = (target.includePatterns ?? []).map((pattern) => `-i!${pattern}`);
  return {
    args: ['l', '-slt', '-ba', LIST_ALTERNATE_STREAMS, ...(target.typeFlag ? [target.typeFlag] : []), ...pw.args, ...include, ...exclude, target.archivePath],
    stdin: pw.stdin,
  };
}

function extractArgs(request: ContainedExtractionRequest, exclude: string[]): { args: string[]; stdin: Buffer | undefined } {
  const pw = passwordArgs(request);
  return {
    args: [
      'x',
      '-y',
      SKIP_ALTERNATE_STREAMS,
      ...typeArgs(request),
      ...pw.args,
      `-o${request.extractDir}`,
      request.archivePath,
      ...includeArgs(request),
      ...exclude,
    ],
    stdin: pw.stdin,
  };
}

/**
 * The files a 7-Zip run of this request may touch: the directory it works in, the directory it extracts into (which is below it unless the
 * caller put it elsewhere) and the archive it reads, a single file that may be stored outside the working directory.
 */
function confinementOf(request: ContainedExtractionRequest): { workDir: string; writeDirs: string[]; readDirs: string[] } {
  return { workDir: request.cwd, writeDirs: [request.extractDir], readDirs: [request.archivePath] };
}

function requestTarget(request: ContainedExtractionRequest): ListTarget {
  return {
    archivePath: request.archivePath,
    typeFlag: request.typeFlag,
    includePatterns: request.includePatterns,
    password: request.password,
  };
}

async function listArchive(request: ContainedExtractionRequest, target: ListTarget, exclude: string[]): Promise<ArchiveListing> {
  const { args, stdin } = listArgs(request, target, exclude);
  const result = await launchSandboxedBinary(request.p7zBin, args, {
    cwd: request.cwd,
    ...confinementOf(request),
    timeoutMs: request.timeoutMs,
    maxBuffer: listingBufferLimit(request.limits),
    networkIsolated: true,
    stdin,
    signal: request.signal,
    expectedOutputBytes: 4096,
    autoStart: false,
  });
  return readListing(request, result.stdout.toString('utf-8'), target.archivePath);
}

/** Parses a listing; with `allowInternalHardLinks` the hard links between entries of the archive count as the files they are. */
function readListing(request: ContainedExtractionRequest, stdout: string, archivePath: string): ArchiveListing {
  const listing = separateAlternateStreams(parse7zTechnicalListing(stripSevenZipPasswordPrompt(stdout), { payloadName: wrapperPayloadName(archivePath) }));
  return request.allowInternalHardLinks ? { ...listing, entries: acceptInternalHardLinks(listing.entries) } : listing;
}

/**
 * Runs a synchronous 7-Zip step. With a password answer, the run goes through `execFileSyncWithPasswordStdin`:
 * detached (setsid), so p7zip's prompt reads the pipe rather than a controlling terminal, and tolerant of the
 * EPIPE Node reports when 7-Zip exits successfully without reading stdin (nothing encrypted at that step).
 */
function runSevenZipSync(
  binary: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; input: Buffer | undefined }
): Buffer {
  const { input, ...rest } = options;
  if (input) return execFileSyncWithPasswordStdin(binary, args, { ...rest, input });
  return execFileSyncConfined(binary, args, { ...rest, stdio: ['pipe', 'pipe', 'pipe'] });
}

function listArchiveSync(request: ContainedExtractionRequest, target: ListTarget, exclude: string[]): ArchiveListing {
  const { args, stdin } = listArgs(request, target, exclude);
  const resolved = resolveSandboxedCommand(request.p7zBin, args, { networkIsolated: true, ...confinementOf(request) });
  const stdout = runSevenZipSync(resolved.binary, resolved.args, {
    cwd: request.cwd,
    env: getSanitizedEnvironment({}, true, request.cwd),
    timeout: request.timeoutMs,
    maxBuffer: listingBufferLimit(request.limits),
    input: stdin,
  });
  return readListing(request, stdout.toString('utf-8'), target.archivePath);
}

function excludeArgsFor(skippedLinks: string[]): string[] {
  return skippedLinks.map((linkPath) => `-x!${linkPath}`);
}

/**
 * 7-Zip exits non-zero when the next volume of a set is missing, but it prints the listing first. That listing, read as any
 * other, tells which part of the set this is; one that cannot be read (forged lines, for instance) leaves the generic answer.
 */
function multiVolumeRefusal(err: unknown, context: ArchiveFailureContext | undefined): UnreadableArchiveError | null {
  const printed = (err as { stdout?: unknown } | null)?.stdout;
  if (typeof printed !== 'string' && !Buffer.isBuffer(printed)) return null;
  try {
    const message = multiVolumeMessage(parse7zTechnicalListing(stripSevenZipPasswordPrompt(printed.toString())), () =>
      context === undefined ? null : nextVolumeName(context.archivePath, context.archiveName)
    );
    return message === null ? null : new UnreadableArchiveError(message);
  } catch {
    return null;
  }
}

/** A listing 7-Zip could not produce for a disk image is named for what the image is, not left as a generic refusal. */
function refineListFailure(failure: unknown, request: ContainedExtractionRequest): unknown {
  if (!(failure instanceof UnopenableArchiveError) || request.typeFlag !== undefined) return failure;
  const message = diskImageMessage(request.archivePath);
  return message === null ? failure : new UnreadableArchiveError(message);
}

/** Vets a listing and, when links are being skipped, returns the exclusion patterns plus the verdict. */
function vetListing(
  request: ContainedExtractionRequest,
  listing: ListedArchiveEntry[],
  ratioBytes: number
): ListingVerdict {
  const incomplete = multiVolumeMessage(listing, () => nextVolumeName(request.archivePath, request.archiveName));
  if (incomplete !== null) throw new UnreadableArchiveError(incomplete);
  return assertSafeArchiveListing(listing, ratioBytes, request.limits, { skipLinks: request.skipLinks });
}

function failureContext(request: ContainedExtractionRequest, listing?: ListedArchiveEntry[]): ArchiveFailureContext {
  return { archivePath: request.archivePath, archiveName: request.archiveName, listing };
}

function withListingFindings(tree: ContainedTree, findings: Pick<ContainedTree, 'skippedLinks' | 'alternateStreams'>): ContainedTree {
  return { ...tree, ...findings };
}

/**
 * Lists, vets, extracts and re-verifies an archive. Resolves with the contained output tree, or
 * rejects with a typed error; nothing is written before the listing has passed the policy.
 */
export async function extractArchiveContained(request: ContainedExtractionRequest): Promise<ContainedTree> {
  assertEntryFilterSafe(request.includePatterns);
  // stat, not lstat: the input archive is trusted storage, and its real size is the ratio's divisor.
  const archiveBytes = fs.statSync(request.archivePath).size;
  const ratioBytes = request.ratioBaseBytes ?? archiveBytes;
  let skippedLinks: string[] = [];
  let alternateStreams = 0;
  let listing: ListedArchiveEntry[] = [];
  let exclude: string[] = [];

  try {
    const listed = await listArchive(request, requestTarget(request), []);
    listing = listed.entries;
    alternateStreams = listed.alternateStreams;
    skippedLinks = vetListing(request, listing, ratioBytes).skippedLinks;
    if (skippedLinks.length > 0) {
      exclude = excludeArgsFor(skippedLinks);
      assertExclusionExact(listing, (await listArchive(request, requestTarget(request), exclude)).entries);
    }
    assertCollisionPolicy(listing, request.collisionPolicy);
  } catch (err) {
    throw refineListFailure(toArchiveFailure(err, request.label, 'list', request.limits, Boolean(request.password), failureContext(request)), request);
  }

  try {
    const { args, stdin } = extractArgs(request, exclude);
    await launchSandboxedBinary(request.p7zBin, args, {
      cwd: request.cwd,
      ...confinementOf(request),
      timeoutMs: request.timeoutMs,
      maxBuffer: request.maxBuffer,
      // Second bound for archives whose headers understate a file: no single file may pass the total cap.
      maxFileSize: request.limits.MAX_UNCOMPRESSED_SIZE,
      networkIsolated: true,
      stdin,
      signal: request.signal,
      expectedOutputBytes: 0,
      autoStart: false,
    });
  } catch (err) {
    throw toArchiveFailure(err, request.label, 'extract', request.limits, Boolean(request.password), failureContext(request, listing));
  }

  return withListingFindings(
    assertExtractionContained(request.extractDir, ratioBytes, request.limits, { allowInternalHardLinks: request.allowInternalHardLinks }),
    { skippedLinks, alternateStreams }
  );
}

/** Synchronous twin of {@link extractArchiveContained} for the library's synchronous conversion path. */
export function extractArchiveContainedSync(request: ContainedExtractionRequest): ContainedTree {
  assertEntryFilterSafe(request.includePatterns);
  const archiveBytes = fs.statSync(request.archivePath).size;
  const ratioBytes = request.ratioBaseBytes ?? archiveBytes;
  let skippedLinks: string[] = [];
  let alternateStreams = 0;
  let listing: ListedArchiveEntry[] = [];
  let exclude: string[] = [];

  try {
    const listed = listArchiveSync(request, requestTarget(request), []);
    listing = listed.entries;
    alternateStreams = listed.alternateStreams;
    skippedLinks = vetListing(request, listing, ratioBytes).skippedLinks;
    if (skippedLinks.length > 0) {
      exclude = excludeArgsFor(skippedLinks);
      assertExclusionExact(listing, listArchiveSync(request, requestTarget(request), exclude).entries);
    }
    assertCollisionPolicy(listing, request.collisionPolicy);
  } catch (err) {
    throw refineListFailure(toArchiveFailure(err, request.label, 'list', request.limits, Boolean(request.password), failureContext(request)), request);
  }

  try {
    const { args, stdin } = extractArgs(request, exclude);
    const resolved = resolveSandboxedCommand(request.p7zBin, args, {
      networkIsolated: true,
      maxFileSize: request.limits.MAX_UNCOMPRESSED_SIZE,
      ...confinementOf(request),
    });
    runSevenZipSync(resolved.binary, resolved.args, {
      cwd: request.cwd,
      env: getSanitizedEnvironment({}, true, request.cwd),
      timeout: request.timeoutMs,
      maxBuffer: request.maxBuffer,
      input: stdin,
    });
  } catch (err) {
    throw toArchiveFailure(err, request.label, 'extract', request.limits, Boolean(request.password), failureContext(request, listing));
  }

  return withListingFindings(
    assertExtractionContained(request.extractDir, ratioBytes, request.limits, { allowInternalHardLinks: request.allowInternalHardLinks }),
    { skippedLinks, alternateStreams }
  );
}

/**
 * Resource caps only (entry count, declared total size, ratio): the checks that protect the server
 * itself. Inspection enforces these and reports everything else; entries without a size are skipped.
 */
export function assertListingResourceCaps(
  entries: ListedArchiveEntry[],
  archiveBytes: number,
  limits: ArchiveExtractionLimits
): void {
  if (entries.length > limits.MAX_FILES) {
    throw entryCountError(entries.length, limits);
  }
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.linkKind === null && entry.sizeBytes !== null && Number.isSafeInteger(entry.sizeBytes)) {
      totalBytes += entry.sizeBytes;
      if (totalBytes > limits.MAX_UNCOMPRESSED_SIZE) {
        throw sizeError(limits);
      }
    }
  }
  assertWithinSizeAndRatio(totalBytes, archiveBytes, limits);
}

export type InspectedEntryKind = 'symlink' | 'hardlink' | 'special';

/** The inspection kind of a listed entry: a link, a device/FIFO/socket, or undefined for files and directories. */
export function inspectedKindOf(entry: ListedArchiveEntry): InspectedEntryKind | undefined {
  if (entry.linkKind !== null) return entry.linkKind;
  return entry.isSpecial ? 'special' : undefined;
}

export interface InspectionEntryInput {
  name: string;
  isDirectory: boolean;
  kind?: InspectedEntryKind;
}

export interface InspectionEntryFlags {
  kind?: InspectedEntryKind;
  unsafePath?: true;
  duplicate?: true;
}

export interface InspectionSafety {
  extractable: boolean;
  /** One line per category that blocks extraction, with a count and the first offending name. */
  unextractableReasons: string[];
  /** Per-entry flags, in the order of the input entries. */
  flags: InspectionEntryFlags[];
}

/**
 * Classifies the entries of an inspected archive for reporting. Nothing here follows or resolves a name:
 * names are only compared and pattern-checked. Linear in the number of entries.
 */
export function summarizeInspectionSafety(entries: InspectionEntryInput[]): InspectionSafety {
  const groups = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    const key = normalizeEntryKey(entry.name);
    const group = groups.get(key);
    if (group) {
      group.push(index);
    } else {
      groups.set(key, [index]);
    }
  });

  const flags: InspectionEntryFlags[] = entries.map((entry) => {
    const flag: InspectionEntryFlags = {};
    if (entry.kind !== undefined) flag.kind = entry.kind;
    if (archiveEntryNameError(entry.name) !== null) flag.unsafePath = true;
    return flag;
  });

  const duplicatePaths: string[] = [];
  for (const [key, indexes] of groups) {
    if (indexes.length > 1 && indexes.some((index) => !entries[index].isDirectory)) {
      duplicatePaths.push(key);
      for (const index of indexes) flags[index].duplicate = true;
    }
  }

  const reasons: string[] = [];
  const describe = (label: string, matching: number[]): void => {
    if (matching.length > 0) {
      reasons.push(`${label}: ${matching.length} (first: '${entries[matching[0]].name}')`);
    }
  };
  const indexesWhere = (predicate: (flag: InspectionEntryFlags) => boolean): number[] =>
    flags.flatMap((flag, index) => (predicate(flag) ? [index] : []));

  describe('symbolic or hard link entries', indexesWhere((flag) => flag.kind === 'symlink' || flag.kind === 'hardlink'));
  describe('device, FIFO or socket entries', indexesWhere((flag) => flag.kind === 'special'));
  describe('entries with an absolute, traversal or invalid path', indexesWhere((flag) => flag.unsafePath === true));
  if (duplicatePaths.length > 0) {
    reasons.push(`duplicated paths: ${duplicatePaths.length} (first: '${duplicatePaths[0]}')`);
  }

  return { extractable: reasons.length === 0, unextractableReasons: reasons, flags };
}
