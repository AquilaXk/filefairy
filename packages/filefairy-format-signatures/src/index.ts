import {
  CFBF_MAGIC as _CFBF_MAGIC,
  CGM_ENCODING_PROBE_BYTES as _CGM_ENCODING_PROBE_BYTES,
  COMPOUND_FILE_ONLY_EXTENSIONS as _COMPOUND_FILE_ONLY_EXTENSIONS,
  DGN_V7_MAGIC as _DGN_V7_MAGIC,
  GZIP_EXTENSIONS as _GZIP_EXTENSIONS,
  HEADER_WINDOW_BYTES as _HEADER_WINDOW_BYTES,
  ID3_MAGIC as _ID3_MAGIC,
  JXL_CODESTREAM_SIGNATURE as _JXL_CODESTREAM_SIGNATURE,
  JXL_CONTAINER_SIGNATURE as _JXL_CONTAINER_SIGNATURE,
  PRE_OLE2_WORD_SIGNATURES as _PRE_OLE2_WORD_SIGNATURES,
  gzippedXmlRootOf as _gzippedXmlRootOf,
  hasPdfHeader as _hasPdfHeader,
  id3v2Payload as _id3v2Payload,
  isAdtsFrameAt as _isAdtsFrameAt,
  isBiffStream as _isBiffStream,
  isClearTextCgm as _isClearTextCgm,
  isDgn as _isDgn,
  isDgnV7 as _isDgnV7,
  isDgnV8 as _isDgnV8,
  isGzipFamilyCompatible as _isGzipFamilyCompatible,
  isJxl as _isJxl,
  isLotusRelease3Bof as _isLotusRelease3Bof,
  isMachO as _isMachO,
  isMpegAudioSync as _isMpegAudioSync,
  isPostScriptCompatible as _isPostScriptCompatible,
  lacksOwnSignature as _lacksOwnSignature,
  ownSignatureVerdict as _ownSignatureVerdict,
  pdfFromHeader as _pdfFromHeader,
  refusedWithoutSignature as _refusedWithoutSignature,
  signatureFormatOf as _signatureFormatOf,
  sniffAacContainer as _sniffAacContainer,
  sniffFixedSignature as _sniffFixedSignature,
  sniffFlacContainer as _sniffFlacContainer,
  sniffZipPackage as _sniffZipPackage,
  startsWithBytes as _startsWithBytes,
  xmlRootElementName as _xmlRootElementName,
} from '../../../src/lib/format-signatures';
import {
  FileExtensionSpoofError as _FileExtensionSpoofError,
  assertNotSpoofedFile as _assertNotSpoofedFile,
  isFormatCompatibleWithMagicBytes as _isFormatCompatibleWithMagicBytes,
  sniffMimeTypeFromMagicBytes as _sniffMimeTypeFromMagicBytes,
} from '../../../src/lib/registry-sniff';
import {
  compoundFileVerdict as _compoundFileVerdict,
  compoundFileVerdictFrom as _compoundFileVerdictFrom,
  compoundFileVerdictFromAsync as _compoundFileVerdictFromAsync,
  isCompatibleWorksCompoundFile as _isCompatibleWorksCompoundFile,
  isNonOfficeCompoundFile as _isNonOfficeCompoundFile,
  readCompoundFileRoot as _readCompoundFileRoot,
  readCompoundFileRootFrom as _readCompoundFileRootFrom,
  readCompoundFileRootFromAsync as _readCompoundFileRootFromAsync,
} from '../../../src/lib/compound-file-kind';
import {
  isUtf16LeText as _isUtf16LeText,
  looksUcs16LittleEndian as _looksUcs16LittleEndian,
} from '../../../src/lib/utf16-text-signature';

/** Error thrown when an input buffer's magic bytes mismatch its declared extension or format ID. */
export interface FileExtensionSpoofError extends Error {
  readonly refusalCode: string;
  readonly retryable: boolean;
}

export interface FileExtensionSpoofErrorConstructor {
  new (message: string): FileExtensionSpoofError;
  readonly prototype: FileExtensionSpoofError;
}

export const FileExtensionSpoofError: FileExtensionSpoofErrorConstructor = _FileExtensionSpoofError;

/** Result of inspecting the root storage directory of an OLE2/CFBF compound file. */
export type CompoundFileRoot =
  | {
      status: 'read';
      classId: string | undefined;
      names: ReadonlySet<string>;
      streams: ReadonlyMap<string, { startSector: number; size: number }>;
      sectorBytes: number;
      complete: boolean;
    }
  | { status: 'unreadable'; directorySector?: number }
  | { status: 'malformed' };

export type CompoundFileVerdict = 'match' | 'mismatch' | 'unreadable';
export type ByteSource = (offset: number, length: number) => Uint8Array;
export type AsyncByteSource = (offset: number, length: number) => Promise<Uint8Array>;
export type Id3v2PayloadKind = 'adts' | 'flac' | 'flac-partial' | 'other' | 'beyond-window';

// Core MIME sniffing and fail-closed spoof detection
export const sniffMimeTypeFromMagicBytes: (buffer: Uint8Array) => string | undefined = _sniffMimeTypeFromMagicBytes;
export const isFormatCompatibleWithMagicBytes: (
  buffer: Uint8Array,
  declaredExtensionOrFormatId: string
) => boolean = _isFormatCompatibleWithMagicBytes;
export const assertNotSpoofedFile: (
  buffer: Uint8Array,
  declaredExtensionOrFormatId: string,
  filename?: string
) => void = _assertNotSpoofedFile;

// Format signature constants and rules
export const HEADER_WINDOW_BYTES: number = _HEADER_WINDOW_BYTES;
export const CFBF_MAGIC: readonly number[] = _CFBF_MAGIC;
export const ID3_MAGIC: readonly number[] = _ID3_MAGIC;
export const DGN_V7_MAGIC: readonly number[] = _DGN_V7_MAGIC;
export const JXL_CODESTREAM_SIGNATURE: readonly number[] = _JXL_CODESTREAM_SIGNATURE;
export const JXL_CONTAINER_SIGNATURE: readonly number[] = _JXL_CONTAINER_SIGNATURE;
export const PRE_OLE2_WORD_SIGNATURES: readonly (readonly number[])[] = _PRE_OLE2_WORD_SIGNATURES;
export const GZIP_EXTENSIONS: ReadonlySet<string> = _GZIP_EXTENSIONS;
export const COMPOUND_FILE_ONLY_EXTENSIONS: ReadonlySet<string> = _COMPOUND_FILE_ONLY_EXTENSIONS;
export const CGM_ENCODING_PROBE_BYTES: number = _CGM_ENCODING_PROBE_BYTES;

export const startsWithBytes: (buf: Uint8Array, prefix: readonly number[], offset?: number) => boolean = _startsWithBytes;
export const sniffFixedSignature: (buf: Uint8Array) => string | undefined = _sniffFixedSignature;
export const sniffZipPackage: (buf: Uint8Array) => string = _sniffZipPackage;
export const sniffAacContainer: (buf: Uint8Array) => 'audio/aac' | undefined = _sniffAacContainer;
export const sniffFlacContainer: (buf: Uint8Array) => 'audio/flac' | undefined = _sniffFlacContainer;
export const id3v2Payload: (buf: Uint8Array) => Id3v2PayloadKind | undefined = _id3v2Payload;
export const isAdtsFrameAt: (buf: Uint8Array, offset: number) => boolean = _isAdtsFrameAt;
export const isMpegAudioSync: (buf: Uint8Array) => boolean = _isMpegAudioSync;
export const hasPdfHeader: (buf: Uint8Array) => boolean = _hasPdfHeader;
export const pdfFromHeader: <T extends Uint8Array>(pdf: T) => T = _pdfFromHeader;
export const isJxl: (buf: Uint8Array) => boolean = _isJxl;
export const isDgn: (buf: Uint8Array) => boolean = _isDgn;
export const isDgnV7: (buf: Uint8Array) => boolean = _isDgnV7;
export const isDgnV8: (buf: Uint8Array) => boolean = _isDgnV8;
export const isBiffStream: (buf: Uint8Array) => boolean = _isBiffStream;
export const isClearTextCgm: (head: Uint8Array) => boolean = _isClearTextCgm;
export const isLotusRelease3Bof: (buf: Uint8Array) => boolean = _isLotusRelease3Bof;
export const isMachO: (buf: Uint8Array) => boolean = _isMachO;
export const xmlRootElementName: (head: Uint8Array) => string | undefined = _xmlRootElementName;
export const gzippedXmlRootOf: (ext: string) => string | undefined = _gzippedXmlRootOf;
export const isGzipFamilyCompatible: (ext: string, buf: Uint8Array) => boolean = _isGzipFamilyCompatible;
export const isPostScriptCompatible: (ext: string, buf: Uint8Array) => boolean = _isPostScriptCompatible;
export const ownSignatureVerdict: (ext: string, buf: Uint8Array, sniffed?: string) => boolean | undefined = _ownSignatureVerdict;
export const signatureFormatOf: (declaredExtensionOrFormatId: string) => string = _signatureFormatOf;
export const lacksOwnSignature: (ext: string, sniffed: string | undefined) => boolean = _lacksOwnSignature;
export const refusedWithoutSignature: (ext: string, buf: Uint8Array) => boolean = _refusedWithoutSignature;

// OLE2/CFBF compound-file inspection and UTF-16LE text heuristic
export const readCompoundFileRoot: (buf: Uint8Array) => CompoundFileRoot = _readCompoundFileRoot;
export const readCompoundFileRootFrom: (source: ByteSource) => CompoundFileRoot = _readCompoundFileRootFrom;
export const readCompoundFileRootFromAsync: (source: AsyncByteSource) => Promise<CompoundFileRoot> = _readCompoundFileRootFromAsync;
export const compoundFileVerdict: (ext: string, buf: Uint8Array) => CompoundFileVerdict = _compoundFileVerdict;
export const compoundFileVerdictFrom: (ext: string, source: ByteSource) => CompoundFileVerdict = _compoundFileVerdictFrom;
export const compoundFileVerdictFromAsync: (ext: string, source: AsyncByteSource) => Promise<CompoundFileVerdict> = _compoundFileVerdictFromAsync;
export const isNonOfficeCompoundFile: (buf: Uint8Array) => boolean = _isNonOfficeCompoundFile;
export const isCompatibleWorksCompoundFile: (buf: Uint8Array, headerWindowBytes: number) => boolean = _isCompatibleWorksCompoundFile;
export const looksUcs16LittleEndian: (bytes: Uint8Array) => boolean = _looksUcs16LittleEndian;
export const isUtf16LeText: (bytes: Uint8Array) => boolean = _isUtf16LeText;
