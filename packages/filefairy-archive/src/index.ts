import {
  extractAceArchive as _extractAceArchive,
  isAceArchive as _isAceArchive,
  readAceArchive as _readAceArchive,
} from '../../../src/lib/conversions/archive-ace-reader';
import {
  extractAlzArchive as _extractAlzArchive,
  isAlzArchive as _isAlzArchive,
  readAlzArchive as _readAlzArchive,
} from '../../../src/lib/conversions/archive-alz-reader';
import {
  extractArcArchive as _extractArcArchive,
  isArcArchive as _isArcArchive,
  readArcArchive as _readArcArchive,
} from '../../../src/lib/conversions/archive-arc-reader';
import {
  extractClassicHfsArchive as _extractClassicHfsArchive,
  extractClassicHfsToDir as _extractClassicHfsToDir,
  isClassicHfsBuffer as _isClassicHfsBuffer,
  isClassicHfsFile as _isClassicHfsFile,
  readClassicHfsVolume as _readClassicHfsVolume,
} from '../../../src/lib/conversions/archive-hfs-reader';
import { decompressRz as _decompressRz } from '../../../src/lib/conversions/rz';
import {
  hasRar4Marker as _hasRar4Marker,
  readStoredRar4 as _readStoredRar4,
} from '../../../src/lib/conversions/archive-rar-stored';
import {
  ARCHIVE_SECURITY_LIMITS as _ARCHIVE_SECURITY_LIMITS,
  resolveArchiveEntryCollisions as _resolveArchiveEntryCollisions,
} from '../../../src/lib/conversions/archive-entry-collisions';
import {
  canonicalArchivePath as _canonicalArchivePath,
  canonicalEntryPath as _canonicalEntryPath,
  safeCanonicalArchivePath as _safeCanonicalArchivePath,
  validateEntryPath as _validateEntryPath,
} from '../../../src/lib/conversions/archive-entry-path';
import {
  UnreadableArchiveError as _UnreadableArchiveError,
  UnsafeArchiveError as _UnsafeArchiveError,
  assertSafeArchiveEntryName as _assertSafeArchiveEntryName,
} from '../../../src/lib/conversions/archive-extraction-policy';
import { matchArchiveGlob as _matchArchiveGlob } from '../../../src/lib/conversions/archive-glob';
import { assertArchivePasswordSafe as _assertArchivePasswordSafe } from '../../../src/lib/conversions/archive-password-validation';
import {
  ArchiveEntryCollisionError as _ArchiveEntryCollisionError,
  ArchiveInputUnprocessableError as _ArchiveInputUnprocessableError,
  ArchivePasswordRequiredError as _ArchivePasswordRequiredError,
  ConversionFailedError as _ConversionFailedError,
  CorruptStreamError as _CorruptStreamError,
  DecompressionLimitError as _DecompressionLimitError,
  InvalidArchivePasswordError as _InvalidArchivePasswordError,
  MissingVolumeError as _MissingVolumeError,
  UnsupportedArchiveMethodError as _UnsupportedArchiveMethodError,
} from '../../../src/lib/conversion-errors';

// ---------------------------------------------------------------------------------------------
// Shared archive safety types & collision policy
// ---------------------------------------------------------------------------------------------

export type ArchiveCollisionPolicy = 'rename' | 'overwrite' | 'error';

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

export interface ArchiveExtractionLimits {
  MAX_FILES: number;
  MAX_UNCOMPRESSED_SIZE: number;
  MAX_RATIO: number;
}

export interface ExtractedArchiveFile {
  filename: string;
  buffer: Buffer;
}

export interface ValidatedEntryPath {
  path: string | null;
  error: UnsafeArchiveError | null;
}

// ---------------------------------------------------------------------------------------------
// Typed archive errors
// ---------------------------------------------------------------------------------------------

export interface ConversionFailedError extends Error {
  readonly refusalCode: string;
  readonly retryable: boolean;
}
export interface ConversionFailedErrorConstructor {
  new (message: string, options?: ErrorOptions): ConversionFailedError;
  readonly prototype: ConversionFailedError;
}
export const ConversionFailedError: ConversionFailedErrorConstructor = _ConversionFailedError;

export interface UnsafeArchiveError extends ConversionFailedError {
  readonly reason: UnsafeArchiveReason;
}
export interface UnsafeArchiveErrorConstructor {
  new (reason: UnsafeArchiveReason, message: string): UnsafeArchiveError;
  readonly prototype: UnsafeArchiveError;
}
export const UnsafeArchiveError: UnsafeArchiveErrorConstructor = _UnsafeArchiveError;

export interface UnreadableArchiveError extends ConversionFailedError {}
export interface UnreadableArchiveErrorConstructor {
  new (message: string): UnreadableArchiveError;
  readonly prototype: UnreadableArchiveError;
}
export const UnreadableArchiveError: UnreadableArchiveErrorConstructor = _UnreadableArchiveError;

export interface ArchiveInputUnprocessableError extends ConversionFailedError {
  readonly status: number;
}
export interface ArchiveInputUnprocessableErrorConstructor {
  new (message: string): ArchiveInputUnprocessableError;
  readonly prototype: ArchiveInputUnprocessableError;
}
export const ArchiveInputUnprocessableError: ArchiveInputUnprocessableErrorConstructor = _ArchiveInputUnprocessableError;

export interface ArchivePasswordRequiredError extends ArchiveInputUnprocessableError {}
export interface ArchivePasswordRequiredErrorConstructor {
  new (message: string): ArchivePasswordRequiredError;
  readonly prototype: ArchivePasswordRequiredError;
}
export const ArchivePasswordRequiredError: ArchivePasswordRequiredErrorConstructor = _ArchivePasswordRequiredError;

export interface InvalidArchivePasswordError extends ArchiveInputUnprocessableError {}
export interface InvalidArchivePasswordErrorConstructor {
  new (message: string): InvalidArchivePasswordError;
  readonly prototype: InvalidArchivePasswordError;
}
export const InvalidArchivePasswordError: InvalidArchivePasswordErrorConstructor = _InvalidArchivePasswordError;

export interface UnsupportedArchiveMethodError extends ArchiveInputUnprocessableError {}
export interface UnsupportedArchiveMethodErrorConstructor {
  new (message: string): UnsupportedArchiveMethodError;
  readonly prototype: UnsupportedArchiveMethodError;
}
export const UnsupportedArchiveMethodError: UnsupportedArchiveMethodErrorConstructor = _UnsupportedArchiveMethodError;

export interface MissingVolumeError extends ArchiveInputUnprocessableError {}
export interface MissingVolumeErrorConstructor {
  new (missingVolume: string, message?: string): MissingVolumeError;
  readonly prototype: MissingVolumeError;
}
export const MissingVolumeError: MissingVolumeErrorConstructor = _MissingVolumeError;

export interface ArchiveEntryCollisionError extends ConversionFailedError {
  readonly status: number;
  readonly entryName: string;
}
export interface ArchiveEntryCollisionErrorConstructor {
  new (entryName: string, message?: string): ArchiveEntryCollisionError;
  readonly prototype: ArchiveEntryCollisionError;
}
export const ArchiveEntryCollisionError: ArchiveEntryCollisionErrorConstructor = _ArchiveEntryCollisionError;

export interface CorruptStreamError extends ConversionFailedError {
  readonly status: number;
}
export interface CorruptStreamErrorConstructor {
  new (message: string): CorruptStreamError;
  readonly prototype: CorruptStreamError;
}
export const CorruptStreamError: CorruptStreamErrorConstructor = _CorruptStreamError;

export interface DecompressionLimitError extends ConversionFailedError {
  readonly status: number;
}
export interface DecompressionLimitErrorConstructor {
  new (message: string): DecompressionLimitError;
  readonly prototype: DecompressionLimitError;
}
export const DecompressionLimitError: DecompressionLimitErrorConstructor = _DecompressionLimitError;

// ---------------------------------------------------------------------------------------------
// ACE (.ace) archive reader
// ---------------------------------------------------------------------------------------------

export interface AceEntry {
  name: string;
  attribute: number;
  dosDateTime: number;
  isEncrypted: boolean;
  isDirectory: boolean;
  method: number;
  quality: number;
  params: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  dictionarySize: number;
  dataStart: number;
}

export interface AceArchive {
  entries: AceEntry[];
  isEncrypted: boolean;
  isSolid: boolean;
  volume: number;
}

export interface AceExtractOptions {
  password?: string;
  entries?: string[];
  collisionPolicy?: ArchiveCollisionPolicy;
  limits?: ArchiveExtractionLimits;
  onSkippedLinks?: (names: string[]) => void;
  signal?: AbortSignal;
}

export const isAceArchive: (buffer: Buffer) => boolean = _isAceArchive;
export const readAceArchive: (buffer: Buffer, limits?: Pick<ArchiveExtractionLimits, 'MAX_FILES'>) => AceArchive =
  _readAceArchive;
export const extractAceArchive: (buffer: Buffer, options?: AceExtractOptions) => Promise<ExtractedArchiveFile[]> =
  _extractAceArchive;

// ---------------------------------------------------------------------------------------------
// ALZ (.alz) archive reader
// ---------------------------------------------------------------------------------------------

export interface AlzEntry {
  name: string;
  attribute: number;
  dosDateTime: number;
  descriptor: number;
  isEncrypted: boolean;
  isDirectory: boolean;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  dataStart: number;
  encCheck?: Buffer;
}

export interface AlzArchive {
  entries: AlzEntry[];
  isEncrypted: boolean;
}

export interface AlzExtractOptions {
  password?: string;
  entries?: string[];
  collisionPolicy?: ArchiveCollisionPolicy;
  limits?: ArchiveExtractionLimits;
  onSkippedLinks?: (names: string[]) => void;
  signal?: AbortSignal;
}

export const isAlzArchive: (buffer: Buffer) => boolean = _isAlzArchive;
export const readAlzArchive: (buffer: Buffer, limits?: Pick<ArchiveExtractionLimits, 'MAX_FILES'>) => AlzArchive =
  _readAlzArchive;
export const extractAlzArchive: (buffer: Buffer, options?: AlzExtractOptions) => Promise<ExtractedArchiveFile[]> =
  _extractAlzArchive;

// ---------------------------------------------------------------------------------------------
// SEA ARC (.arc) archive reader
// ---------------------------------------------------------------------------------------------

export interface ArcEntry {
  name: string;
  method: number;
  compressionMethod: number;
  isArchimedes: boolean;
  isDirectory: boolean;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  dosDateTime: number;
  dataStart: number;
  loadAddress?: number;
  execAddress?: number;
  fileAttributes?: number;
}

export interface ArcArchive {
  entries: ArcEntry[];
  isEncrypted: boolean;
}

export interface ArcExtractOptions {
  password?: string;
  entries?: string[];
  collisionPolicy?: ArchiveCollisionPolicy;
  limits?: ArchiveExtractionLimits;
  onSkippedLinks?: (names: string[]) => void;
  signal?: AbortSignal;
}

export const isArcArchive: (buffer: Buffer) => boolean = _isArcArchive;
export const readArcArchive: (buffer: Buffer, limits?: Pick<ArchiveExtractionLimits, 'MAX_FILES'>) => ArcArchive =
  _readArcArchive;
export const extractArcArchive: (buffer: Buffer, options?: ArcExtractOptions) => Promise<ExtractedArchiveFile[]> =
  _extractArcArchive;

// ---------------------------------------------------------------------------------------------
// Classic HFS (.hfs / .img / .dmg) volume reader
// ---------------------------------------------------------------------------------------------

export interface HfsExtentDescriptor {
  startBlock: number;
  blockCount: number;
}

export interface ClassicHfsMdb {
  volumeName: string;
  totalAllocBlocks: number;
  allocBlockSize: number;
  firstAllocSector: number;
  extentsFileSize: number;
  extentsFileExtents: HfsExtentDescriptor[];
  catalogFileSize: number;
  catalogFileExtents: HfsExtentDescriptor[];
}

export interface ClassicHfsEntry {
  name: string;
  cnid: number;
  size: number;
  resourceForkSize: number;
  mtimeMs: number;
  extents: HfsExtentDescriptor[];
}

export interface ClassicHfsVolume {
  volumeName: string;
  entries: ClassicHfsEntry[];
  alternateStreams: number;
  overflowExtents: Map<string, HfsExtentDescriptor[]>;
  mdb: ClassicHfsMdb;
}

export interface ClassicHfsExtractOptions {
  limits?: ArchiveExtractionLimits;
  entries?: string[];
  collisionPolicy?: ArchiveCollisionPolicy;
}

export const isClassicHfsBuffer: (buffer: Buffer) => boolean = _isClassicHfsBuffer;
export const isClassicHfsFile: (filePath: string) => boolean = _isClassicHfsFile;
export const readClassicHfsVolume: (buffer: Buffer, limits?: ArchiveExtractionLimits) => ClassicHfsVolume =
  _readClassicHfsVolume;
export const extractClassicHfsArchive: (
  buffer: Buffer,
  options?: ClassicHfsExtractOptions
) => { files: ExtractedArchiveFile[]; alternateStreams: number } = _extractClassicHfsArchive;
export const extractClassicHfsToDir: (
  imagePath: string,
  extractDir: string,
  options?: ClassicHfsExtractOptions
) => { entryCount: number; skippedLinks: string[]; alternateStreams: number } = _extractClassicHfsToDir;

// ---------------------------------------------------------------------------------------------
// RZIP (.rz) & Stored RAR 4.x (.rar) readers
// ---------------------------------------------------------------------------------------------

export const decompressRz: (input: Buffer, maxOutputBytes: number) => Buffer = _decompressRz;

export interface StoredRarEntry {
  name: string;
  isDirectory: boolean;
  isSymlink: boolean;
  data: Buffer;
  mode?: number;
  dosDateTime: number;
}

export const hasRar4Marker: (buffer: Uint8Array) => boolean = _hasRar4Marker;
export const readStoredRar4: (buffer: Buffer, maxEntries: number) => StoredRarEntry[] | null = _readStoredRar4;

// ---------------------------------------------------------------------------------------------
// Safety, path canonicalization, globbing & collision helpers
// ---------------------------------------------------------------------------------------------

export const ARCHIVE_SECURITY_LIMITS: ArchiveExtractionLimits = _ARCHIVE_SECURITY_LIMITS;
export const resolveArchiveEntryCollisions: <T extends { filename: string }>(
  files: T[],
  policy?: ArchiveCollisionPolicy
) => T[] = _resolveArchiveEntryCollisions;
export const matchArchiveGlob: (filePath: string, patterns?: string[]) => boolean = _matchArchiveGlob;
export const canonicalArchivePath: (filename: string) => string | null = _canonicalArchivePath;
export const canonicalEntryPath: (filename: string) => string | null = _canonicalEntryPath;
export const safeCanonicalArchivePath: (filename: string) => string | null = _safeCanonicalArchivePath;
export const validateEntryPath: (filename: string) => ValidatedEntryPath = _validateEntryPath;
export const assertSafeArchiveEntryName: (entryPath: string) => void = _assertSafeArchiveEntryName;
export const assertArchivePasswordSafe: (password: unknown) => void = _assertArchivePasswordSafe;
