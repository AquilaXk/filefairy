/**
 * Classic HFS (Mac OS Standard, MFS successor) disk image reader, implemented cleanroom from Apple's
 * Inside Macintosh: Files (1992, Chapter 2 "Data Organization on Volumes").
 *
 * Parses the Master Directory Block (MDB at offset 1024, signature 0x4244 "BD"), the Catalog B-tree,
 * and the Extents Overflow B-tree to list and extract files safely with strict bounds, cycle checks,
 * Mac OS Roman filename decoding, and archive security limits.
 *
 * HFS+ wrapped volumes (embedded signature 0x482B "H+" or 0x4858 "HX" at MDB offset 124) are left to
 * 7-Zip, which natively reads HFS+.
 */
import fs from 'node:fs';
import path from 'node:path';
import iconv from 'iconv-lite';
import type { ArchiveCollisionPolicy } from '../conversion-errors';
import {
  UnreadableArchiveError,
  assertEntryFilterSafe,
  assertNoFileDirectoryConflict,
  assertSafeArchiveEntryName,
  assertSafeArchiveListing,
  exceedsArchiveRatio,
  type ArchiveExtractionLimits,
  type ListedArchiveEntry,
} from './archive-extraction-policy';
import { ARCHIVE_SECURITY_LIMITS, resolveArchiveEntryCollisions } from './archive-entry-collisions';
import { matchArchiveGlob } from './archive-glob';

const MDB_OFFSET = 1024;
const MDB_BYTES = 162;
const HFS_SIGNATURE = 0x4244; // "BD"
const HFS_PLUS_EMBED_SIG = 0x482b; // "H+"
const HFS_X_EMBED_SIG = 0x4858; // "HX"
const SECTOR_BYTES = 512;
const BTREE_NODE_BYTES = 512;
const BTREE_NODE_DESC_BYTES = 14;
const BTREE_HEADER_MIN_BYTES = 38;
const NODE_TYPE_HEADER = 1;
const NODE_TYPE_LEAF = -1; // 0xFF signed
const CDR_DIR_REC = 1;
const CDR_FIL_REC = 2;
const ROOT_PARENT_CNID = 1;
const ROOT_DIR_CNID = 2;
const FORK_DATA = 0x00;
const EXTENT_DESCRIPTORS_PER_REC = 3;
/** Seconds between 1904-01-01 (HFS epoch) and 1970-01-01 (Unix epoch). */
const HFS_TO_UNIX_EPOCH_SECONDS = 2_082_844_800;

const MAX_ALLOC_BLOCK_BYTES = 64 * 1024 * 1024;
const MAX_BTREE_BYTES = 64 * 1024 * 1024;
const MAX_BTREE_NODES = 65_536;
const MAX_DIR_DEPTH = 64;
const MAX_FILE_EXTENTS = 4096;
const MAX_VOLUME_NAME_LEN = 27;

interface ExtentDescriptor {
  startBlock: number;
  blockCount: number;
}

interface HfsMdb {
  volumeName: string;
  totalAllocBlocks: number;
  allocBlockSize: number;
  firstAllocSector: number;
  extentsFileSize: number;
  extentsFileExtents: ExtentDescriptor[];
  catalogFileSize: number;
  catalogFileExtents: ExtentDescriptor[];
}

export interface ClassicHfsEntry {
  /** Normalized POSIX relative path inside the volume. */
  name: string;
  /** File CNID from the catalog record. */
  cnid: number;
  /** Logical byte length of the data fork. */
  size: number;
  /** Logical byte length of the resource fork (reported as alternate stream when > 0). */
  resourceForkSize: number;
  /** Modification time as Unix epoch milliseconds, or 0 if unset. */
  mtimeMs: number;
  /** Initial 3 extent descriptors for the data fork. */
  extents: ExtentDescriptor[];
}

export interface ClassicHfsVolume {
  volumeName: string;
  entries: ClassicHfsEntry[];
  /** Number of files carrying a non-empty resource fork (treated as alternate data streams). */
  alternateStreams: number;
  /** Extents overflow map keyed by `${cnid}:${startFabn}` for files spanning > 3 extents. */
  overflowExtents: Map<string, ExtentDescriptor[]>;
  mdb: HfsMdb;
}

export interface ClassicHfsExtractOptions {
  limits?: ArchiveExtractionLimits;
  entries?: string[];
  collisionPolicy?: ArchiveCollisionPolicy;
}

function unreadable(detail: string): UnreadableArchiveError {
  return new UnreadableArchiveError(`Could not read the archive: ${detail}`);
}

/** True when `buffer` starts with a Classic HFS Master Directory Block ("BD" at offset 1024) and is not an HFS+ wrapper. */
export function isClassicHfsBuffer(buffer: Buffer): boolean {
  if (buffer.length < MDB_OFFSET + MDB_BYTES) return false;
  if (buffer.readUInt16BE(MDB_OFFSET) !== HFS_SIGNATURE) return false;
  const embedSig = buffer.readUInt16BE(MDB_OFFSET + 124);
  if (embedSig === HFS_PLUS_EMBED_SIG || embedSig === HFS_X_EMBED_SIG) return false;
  return true;
}

/** True when the file on disk has a Classic HFS Master Directory Block (not an HFS+ wrapper). */
export function isClassicHfsFile(filePath: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const probe = Buffer.alloc(MDB_BYTES);
    const read = fs.readSync(fd, probe, 0, MDB_BYTES, MDB_OFFSET);
    if (read < MDB_BYTES) return false;
    if (probe.readUInt16BE(0) !== HFS_SIGNATURE) return false;
    const embedSig = probe.readUInt16BE(124);
    return embedSig !== HFS_PLUS_EMBED_SIG && embedSig !== HFS_X_EMBED_SIG;
  } finally {
    fs.closeSync(fd);
  }
}

function readExtentsRecord(buf: Buffer, offset: number): ExtentDescriptor[] {
  const extents: ExtentDescriptor[] = [];
  for (let i = 0; i < EXTENT_DESCRIPTORS_PER_REC; i++) {
    const startBlock = buf.readUInt16BE(offset + i * 4);
    const blockCount = buf.readUInt16BE(offset + i * 4 + 2);
    if (blockCount > 0) extents.push({ startBlock, blockCount });
  }
  return extents;
}

function parseMdb(buffer: Buffer): HfsMdb {
  if (!isClassicHfsBuffer(buffer)) {
    throw unreadable('it is not a classic HFS volume.');
  }
  const mdb = buffer.subarray(MDB_OFFSET, MDB_OFFSET + MDB_BYTES);
  const totalAllocBlocks = mdb.readUInt16BE(18);
  const allocBlockSize = mdb.readUInt32BE(20);
  const firstAllocSector = mdb.readUInt16BE(28);
  const vnLen = mdb[36];
  const extentsFileSize = mdb.readUInt32BE(130);
  const catalogFileSize = mdb.readUInt32BE(146);

  if (
    totalAllocBlocks === 0 ||
    allocBlockSize === 0 ||
    allocBlockSize % SECTOR_BYTES !== 0 ||
    allocBlockSize > MAX_ALLOC_BLOCK_BYTES ||
    vnLen > MAX_VOLUME_NAME_LEN
  ) {
    throw unreadable('the classic HFS volume header is damaged or incomplete.');
  }
  const allocStartByte = firstAllocSector * SECTOR_BYTES;
  if (allocStartByte >= buffer.length) {
    throw unreadable('the classic HFS allocation block area lies outside the image.');
  }
  if (catalogFileSize < BTREE_NODE_BYTES || catalogFileSize % BTREE_NODE_BYTES !== 0 || catalogFileSize > MAX_BTREE_BYTES) {
    throw unreadable('the classic HFS catalog file size is invalid.');
  }
  if (extentsFileSize > MAX_BTREE_BYTES || extentsFileSize % BTREE_NODE_BYTES !== 0) {
    throw unreadable('the classic HFS extents file size is invalid.');
  }

  return {
    volumeName: decodeMacRomanComponent(mdb.subarray(37, 37 + vnLen)),
    totalAllocBlocks,
    allocBlockSize,
    firstAllocSector,
    extentsFileSize,
    extentsFileExtents: readExtentsRecord(mdb, 134),
    catalogFileSize,
    catalogFileExtents: readExtentsRecord(mdb, 150),
  };
}

function decodeMacRomanComponent(bytes: Buffer): string {
  const decoded = iconv.decode(bytes, 'macroman');
  // Classic Mac filenames allow '/' as a literal character (':' was the path separator); replace '/' and '\' so a name never injects path segments.
  return decoded.replace(/[\\/]/g, '_');
}

function readExtentSlices(
  image: Buffer,
  mdb: HfsMdb,
  extents: readonly ExtentDescriptor[],
  logicalSize: number,
  label: string
): Buffer {
  if (logicalSize === 0) return Buffer.alloc(0);
  const allocStartByte = mdb.firstAllocSector * SECTOR_BYTES;
  const out = Buffer.alloc(logicalSize);
  let written = 0;
  for (const ext of extents) {
    if (written >= logicalSize) break;
    if (ext.startBlock + ext.blockCount > mdb.totalAllocBlocks) {
      throw unreadable(`the classic HFS ${label} references blocks past the end of the volume.`);
    }
    const byteStart = allocStartByte + ext.startBlock * mdb.allocBlockSize;
    const byteLen = ext.blockCount * mdb.allocBlockSize;
    if (byteStart < 0 || byteStart + byteLen > image.length) {
      throw unreadable(`the classic HFS ${label} extends past the end of the image.`);
    }
    const toCopy = Math.min(byteLen, logicalSize - written);
    image.copy(out, written, byteStart, byteStart + toCopy);
    written += toCopy;
  }
  if (written < logicalSize) {
    throw unreadable(`the classic HFS ${label} is truncated (expected ${logicalSize} bytes, found ${written}).`);
  }
  return out;
}

function walkBtreeLeaves(
  btree: Buffer,
  label: string,
  onRecord: (record: Buffer) => void
): void {
  if (btree.length < BTREE_NODE_BYTES) {
    throw unreadable(`the classic HFS ${label} B-tree is truncated.`);
  }
  const headerNode = btree.subarray(0, BTREE_NODE_BYTES);
  const ndType0 = headerNode.readInt8(8);
  if (ndType0 !== NODE_TYPE_HEADER) {
    throw unreadable(`the classic HFS ${label} B-tree header node is invalid.`);
  }
  const bthFNode = headerNode.readUInt32BE(24);
  const bthNodeSize = headerNode.readUInt16BE(32);
  const bthNNodes = headerNode.readUInt32BE(36);
  if (bthNodeSize !== BTREE_NODE_BYTES) {
    throw unreadable(`the classic HFS ${label} B-tree uses an unsupported node size (${bthNodeSize}).`);
  }
  const availableNodes = Math.floor(btree.length / BTREE_NODE_BYTES);
  const nodeLimit = Math.min(bthNNodes > 0 ? bthNNodes : availableNodes, availableNodes, MAX_BTREE_NODES);
  if (bthFNode === 0) return;

  const visited = new Set<number>();
  let nodeNum = bthFNode;
  while (nodeNum !== 0) {
    if (visited.has(nodeNum)) {
      throw unreadable(`the classic HFS ${label} B-tree contains a cycle at node ${nodeNum}.`);
    }
    if (visited.size >= nodeLimit || nodeNum >= availableNodes) {
      throw unreadable(`the classic HFS ${label} B-tree references an out-of-range node (${nodeNum}).`);
    }
    visited.add(nodeNum);
    const node = btree.subarray(nodeNum * BTREE_NODE_BYTES, (nodeNum + 1) * BTREE_NODE_BYTES);
    const fLink = node.readUInt32BE(0);
    const ndType = node.readInt8(8);
    const nRecs = node.readUInt16BE(10);
    if (ndType !== NODE_TYPE_LEAF) {
      throw unreadable(`the classic HFS ${label} B-tree leaf chain hit non-leaf node ${nodeNum}.`);
    }
    const maxRecs = Math.floor((BTREE_NODE_BYTES - BTREE_NODE_DESC_BYTES) / 2);
    if (nRecs > maxRecs) {
      throw unreadable(`the classic HFS ${label} B-tree node ${nodeNum} declares too many records (${nRecs}).`);
    }
    const offsetTableStart = BTREE_NODE_BYTES - 2 * (nRecs + 1);
    if (offsetTableStart < BTREE_NODE_DESC_BYTES) {
      throw unreadable(`the classic HFS ${label} B-tree node ${nodeNum} record offset table overlaps header.`);
    }
    for (let i = 0; i < nRecs; i++) {
      const recStart = node.readUInt16BE(BTREE_NODE_BYTES - 2 * (i + 1));
      const recEnd = node.readUInt16BE(BTREE_NODE_BYTES - 2 * (i + 2));
      if (recStart < BTREE_NODE_DESC_BYTES || recEnd < recStart || recEnd > offsetTableStart) {
        throw unreadable(`the classic HFS ${label} B-tree node ${nodeNum} has invalid record bounds.`);
      }
      onRecord(node.subarray(recStart, recEnd));
    }
    nodeNum = fLink;
  }
}

function parseExtentsOverflow(image: Buffer, mdb: HfsMdb): Map<string, ExtentDescriptor[]> {
  const map = new Map<string, ExtentDescriptor[]>();
  if (mdb.extentsFileSize < BTREE_NODE_BYTES || mdb.extentsFileExtents.length === 0) return map;
  const btree = readExtentSlices(image, mdb, mdb.extentsFileExtents, mdb.extentsFileSize, 'extents file');
  walkBtreeLeaves(btree, 'extents', (record) => {
    if (record.length < 20) return;
    const keyLen = record[0];
    if (keyLen !== 7) return;
    const forkType = record[1];
    if (forkType !== FORK_DATA) return;
    const cnid = record.readUInt32BE(2);
    const startFabn = record.readUInt16BE(6);
    const extents = readExtentsRecord(record, 8);
    if (extents.length > 0) map.set(`${cnid}:${startFabn}`, extents);
  });
  return map;
}

function resolveFullExtents(
  initial: readonly ExtentDescriptor[],
  cnid: number,
  logicalSize: number,
  allocBlockSize: number,
  overflow: ReadonlyMap<string, ExtentDescriptor[]>
): ExtentDescriptor[] {
  const neededBlocks = Math.ceil(logicalSize / allocBlockSize);
  const all = [...initial];
  let covered = all.reduce((sum, ext) => sum + ext.blockCount, 0);
  while (covered < neededBlocks) {
    if (all.length >= MAX_FILE_EXTENTS) {
      throw unreadable(`classic HFS file #${cnid} exceeds the ${MAX_FILE_EXTENTS}-extent limit.`);
    }
    const next = overflow.get(`${cnid}:${covered}`);
    if (!next || next.length === 0) {
      throw unreadable(`classic HFS file #${cnid} is missing overflow extents at block ${covered}.`);
    }
    let added = 0;
    for (const ext of next) {
      all.push(ext);
      added += ext.blockCount;
    }
    if (added === 0) break;
    covered += added;
  }
  return all;
}

interface RawDir {
  parentId: number;
  name: string;
}

interface RawFile {
  parentId: number;
  name: string;
  cnid: number;
  size: number;
  resourceForkSize: number;
  mtimeMs: number;
  extents: ExtentDescriptor[];
}

function resolveDirectoryPath(parentId: number, dirs: ReadonlyMap<number, RawDir>): string[] {
  const parts: string[] = [];
  const visited = new Set<number>();
  let cur = parentId;
  while (cur !== ROOT_DIR_CNID && cur !== ROOT_PARENT_CNID) {
    if (visited.has(cur) || parts.length >= MAX_DIR_DEPTH) {
      throw unreadable('the classic HFS directory hierarchy is cyclic or exceeds maximum nesting depth.');
    }
    visited.add(cur);
    const dir = dirs.get(cur);
    if (!dir) {
      throw unreadable(`the classic HFS catalog references missing parent directory ${cur}.`);
    }
    if (dir.name.length > 0) parts.push(dir.name);
    cur = dir.parentId;
  }
  parts.reverse();
  return parts;
}

function hfsTimestampToUnixMs(hfsSeconds: number): number {
  if (hfsSeconds === 0) return 0;
  const unixSec = hfsSeconds - HFS_TO_UNIX_EPOCH_SECONDS;
  return unixSec > 0 ? unixSec * 1000 : 0;
}

/** Parses a Classic HFS disk image and returns its validated directory and file catalog. */
export function readClassicHfsVolume(
  buffer: Buffer,
  limits: ArchiveExtractionLimits = ARCHIVE_SECURITY_LIMITS
): ClassicHfsVolume {
  const mdb = parseMdb(buffer);
  const overflowExtents = parseExtentsOverflow(buffer, mdb);
  const catalogExtents = resolveFullExtents(mdb.catalogFileExtents, 4, mdb.catalogFileSize, mdb.allocBlockSize, overflowExtents);
  const catalog = readExtentSlices(buffer, mdb, catalogExtents, mdb.catalogFileSize, 'catalog file');

  const dirs = new Map<number, RawDir>();
  const rawFiles: RawFile[] = [];

  walkBtreeLeaves(catalog, 'catalog', (record) => {
    if (record.length < 8) return;
    const keyLen = record[0];
    if (keyLen < 6 || 1 + keyLen > record.length) return;
    const parentId = record.readUInt32BE(2);
    const nameLen = record[6];
    if (7 + nameLen > 1 + keyLen) {
      throw unreadable('a classic HFS catalog key name extends past its key length.');
    }
    const name = decodeMacRomanComponent(record.subarray(7, 7 + nameLen));
    let dataOff = 1 + keyLen;
    if ((dataOff & 1) !== 0) dataOff += 1;
    if (dataOff >= record.length) return;
    const cdrType = record[dataOff];

    if (cdrType === CDR_DIR_REC) {
      if (dataOff + 10 > record.length) return;
      const dirId = record.readUInt32BE(dataOff + 6);
      dirs.set(dirId, { parentId, name });
    } else if (cdrType === CDR_FIL_REC) {
      if (dataOff + 98 > record.length) {
        throw unreadable('a classic HFS file record is truncated.');
      }
      if (rawFiles.length >= limits.MAX_FILES) {
        throw unreadable(`classic HFS volume exceeds the ${limits.MAX_FILES}-file limit.`);
      }
      const cnid = record.readUInt32BE(dataOff + 20);
      const size = record.readUInt32BE(dataOff + 26);
      const resourceForkSize = record.readUInt32BE(dataOff + 36);
      const mtimeMs = hfsTimestampToUnixMs(record.readUInt32BE(dataOff + 48));
      const extents = readExtentsRecord(record, dataOff + 74);
      rawFiles.push({ parentId, name, cnid, size, resourceForkSize, mtimeMs, extents });
    }
  });

  let alternateStreams = 0;
  let totalBytes = 0;
  const entries: ClassicHfsEntry[] = [];
  const listing: ListedArchiveEntry[] = [];

  for (const file of rawFiles) {
    if (file.resourceForkSize > 0) alternateStreams += 1;
    if (file.name.length === 0) continue;
    const dirParts = resolveDirectoryPath(file.parentId, dirs);
    const fullPath = [...dirParts, file.name].join('/');
    assertSafeArchiveEntryName(fullPath);
    totalBytes += file.size;
    if (totalBytes > limits.MAX_UNCOMPRESSED_SIZE) {
      throw unreadable(`classic HFS extracted size exceeds the ${limits.MAX_UNCOMPRESSED_SIZE}-byte limit.`);
    }
    if (exceedsArchiveRatio(totalBytes, buffer.length, limits.MAX_RATIO)) {
      throw unreadable('classic HFS volume exceeds the safe extraction ratio limit.');
    }
    entries.push({
      name: fullPath,
      cnid: file.cnid,
      size: file.size,
      resourceForkSize: file.resourceForkSize,
      mtimeMs: file.mtimeMs,
      extents: file.extents,
    });
    listing.push({ path: fullPath, sizeBytes: file.size, isDirectory: false, linkKind: null, isSpecial: false });
  }

  if (listing.length > 0) {
    assertSafeArchiveListing(listing, buffer.length, limits);
    assertNoFileDirectoryConflict(listing);
  }

  return { volumeName: mdb.volumeName, entries, alternateStreams, overflowExtents, mdb };
}

/** Extracts regular files (data forks) from a Classic HFS image buffer into memory. */
export function extractClassicHfsArchive(
  buffer: Buffer,
  options: ClassicHfsExtractOptions = {}
): { files: { filename: string; buffer: Buffer }[]; alternateStreams: number } {
  assertEntryFilterSafe(options.entries);
  const limits = options.limits ?? ARCHIVE_SECURITY_LIMITS;
  const volume = readClassicHfsVolume(buffer, limits);
  const selected =
    options.entries && options.entries.length > 0
      ? volume.entries.filter((entry) => matchArchiveGlob(entry.name, options.entries))
      : volume.entries;

  const rawFiles: { filename: string; buffer: Buffer }[] = [];
  for (const entry of selected) {
    const fullExtents = resolveFullExtents(entry.extents, entry.cnid, entry.size, volume.mdb.allocBlockSize, volume.overflowExtents);
    const data = readExtentSlices(buffer, volume.mdb, fullExtents, entry.size, `file '${entry.name}'`);
    rawFiles.push({ filename: entry.name, buffer: data });
  }
  const files = resolveArchiveEntryCollisions(rawFiles, options.collisionPolicy);
  return { files, alternateStreams: volume.alternateStreams };
}

/** Extracts a Classic HFS disk image file on disk into `extractDir`, applying safety and collision checks. */
export function extractClassicHfsToDir(
  imagePath: string,
  extractDir: string,
  options: ClassicHfsExtractOptions = {}
): { entryCount: number; skippedLinks: string[]; alternateStreams: number } {
  const limits = options.limits ?? ARCHIVE_SECURITY_LIMITS;
  const image = fs.readFileSync(imagePath);
  const { files, alternateStreams } = extractClassicHfsArchive(image, { ...options, limits });
  const rootAbs = path.resolve(extractDir);
  for (const file of files) {
    assertSafeArchiveEntryName(file.filename);
    const dest = path.resolve(rootAbs, file.filename);
    if (!dest.startsWith(`${rootAbs}${path.sep}`)) {
      throw unreadable(`entry '${file.filename}' resolves outside the extraction directory.`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.buffer);
  }
  return { entryCount: files.length, skippedLinks: [], alternateStreams };
}
