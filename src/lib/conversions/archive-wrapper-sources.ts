import { ConversionFailedError, CpuPoolOverloadedError, CpuTaskAbortedError, CpuTaskTimeoutError, DecompressionLimitError, PayloadLimitError } from '../types';
import {
  unpackedBytesCap,
  unpackedBytesCapError,
  type ArchiveExtractionLimits,
} from './archive-extraction-safety';
import { classifyUnpacked } from './archive-stream-route';
import { decompressBzip2 } from './bzip2';
import { decompressLzip } from './lzip';
import { decompressLzop } from './lzop';
import { decompressRz } from 'filefairy-archive';

/**
 * The single-stream sources the in-process engine decompresses itself: bzip2 (`bz2`, `bz` and the tarballs `tar.bz2`, `tbz2`,
 * `tbz`, `tar.bz`), lzip (`lz`), lzop (`lzo` and the tarballs `tar.lzo`, `tzo`; 7-Zip reads neither) and the long-distance
 * match stream (`rz`). Each unpacks to one payload, which is a tar to extract when the name says tarball or the payload looks
 * like one, and the single file otherwise.
 */
const BZIP2_TARBALL_SOURCES: ReadonlySet<string> = new Set(['tar.bz2', 'tbz2', 'tbz', 'tar.bz']);
const BZIP2_SOURCES: ReadonlySet<string> = new Set([...BZIP2_TARBALL_SOURCES, 'bz2', 'bz']);
const LZIP_SOURCES: ReadonlySet<string> = new Set(['lz']);
const LZOP_SOURCES: ReadonlySet<string> = new Set(['lzo', 'tar.lzo', 'tzo']);
const LZOP_TARBALL_SOURCES: ReadonlySet<string> = new Set(['tar.lzo', 'tzo']);
const RZ_SOURCES: ReadonlySet<string> = new Set(['rz']);


/** A payload read as a tar when its first block is a tar header: the `ustar` magic, or a valid header checksum (a v7 tar). */
function looksLikeTar(payload: Buffer): boolean {
  return classifyUnpacked(payload) !== 'plain';
}

export function isWrapperSource(src: string): boolean {
  return BZIP2_SOURCES.has(src) || LZIP_SOURCES.has(src) || LZOP_SOURCES.has(src) || RZ_SOURCES.has(src);
}

export interface UnpackedWrapper {
  payload: Buffer;
  /** The payload is a tar archive to extract rather than a file to pack as it is. */
  isTar: boolean;
  /** Names the compression in error messages. */
  label: string;
}

function bzip2Payload(src: string, archive: Buffer, limits: ArchiveExtractionLimits): UnpackedWrapper {
  const cap = unpackedBytesCap(archive.length, limits);
  let payload: Buffer;
  try {
    payload = decompressBzip2(archive, cap);
  } catch (err) {
    if (err instanceof DecompressionLimitError) {
      throw new DecompressionLimitError(unpackedBytesCapError(archive.length, limits).message);
    }
    throw err;
  }
  return { payload, isTar: BZIP2_TARBALL_SOURCES.has(src) || looksLikeTar(payload), label: 'BZIP2' };
}

/** lzip and lzop output is bounded by the archive size and ratio caps, as the other single-stream wrappers are. */
function lzPayload(src: string, archive: Buffer, limits: ArchiveExtractionLimits): UnpackedWrapper {
  const cap = unpackedBytesCap(archive.length, limits);
  const lzip = LZIP_SOURCES.has(src);
  let payload: Buffer;
  try {
    payload = lzip ? decompressLzip(archive, cap) : decompressLzop(archive, cap);
  } catch (err) {
    if (err instanceof DecompressionLimitError) throw unpackedBytesCapError(archive.length, limits);
    throw err;
  }
  return { payload, isTar: LZOP_TARBALL_SOURCES.has(src) || looksLikeTar(payload), label: lzip ? 'LZIP' : 'LZOP' };
}

/** The RZ payload is a tar to extract when the name says tarball or the payload looks like one; the header size is bounded before decoding. */
function rzPayload(archive: Buffer, limits: ArchiveExtractionLimits): UnpackedWrapper {
  const cap = unpackedBytesCap(archive.length, limits);
  let payload: Buffer;
  try {
    payload = decompressRz(archive, cap);
  } catch (err) {
    if (err instanceof DecompressionLimitError) throw unpackedBytesCapError(archive.length, limits);
    throw err;
  }
  return { payload, isTar: looksLikeTar(payload), label: 'RZ' };
}

/** Decompresses a bzip2, lzip, lzop or RZ source; failures are typed (bomb, corrupt stream). */
export function unpackWrapperSource(src: string, archive: Buffer, limits: ArchiveExtractionLimits): UnpackedWrapper {
  if (BZIP2_SOURCES.has(src)) return bzip2Payload(src, archive, limits);
  if (RZ_SOURCES.has(src)) return rzPayload(archive, limits);
  return lzPayload(src, archive, limits);
}

/**
 * The error a bzip2 listing answers for a failure of the decode or of the listing of its tar: the typed refusal of the ratio cap, the
 * failures of the pool thread as they are (cancelled, timed out, queue full, out of memory), and a plain failure for anything else.
 */
export function bzip2ListingFailure(err: unknown, archiveBytes: number, limits: ArchiveExtractionLimits): Error {
  if (err instanceof DecompressionLimitError) return unpackedBytesCapError(archiveBytes, limits);
  if (err instanceof CpuTaskAbortedError || err instanceof CpuTaskTimeoutError || err instanceof CpuPoolOverloadedError || err instanceof PayloadLimitError) return err;
  return new ConversionFailedError('Failed to decompress bzip2 archive.');
}
