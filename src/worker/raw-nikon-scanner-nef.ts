import fs from 'node:fs';
import { pictureFileHead } from '../lib/conversions/picture-file';
import { readUInt16, readUInt32 } from '../lib/conversions/image-tiff-directories';
import { readSandboxOutput } from '../lib/security/sandbox-output';
import { RawDecodeError } from '../lib/types';
import { RAW_DECODE_MAX_OUTPUT_BYTES, assertWithinPixelCap } from './raw-decoded-tiff';

/**
 * Direct extractor for uncompressed 3-channel RGB TIFF-NEF film scans produced by Nikon COOLSCAN / LS-series scanners
 * (Nikon Scan).
 *
 * Unlike Bayer/LinearRaw camera NEFs (which hold a 1-channel CFA SubIFD), Nikon Scan writes a classic TIFF-EP container
 * whose IFD0 holds a reduced-resolution RGB thumbnail plus the scanner's embedded ICC profile (e.g. `Nikon sRGB 4.0.0.3002`)
 * and whose full-resolution SubIFD holds uncompressed chunky 3-channel RGB pixels (`PhotometricInterpretation = 2`,
 * `SamplesPerPixel = 3`, `Compression = 1`, `BitsPerSample = 8 8 8` or `16 16 16`).
 *
 * LibRaw's `nikon_coolscan_load_raw` (behaviour reference only) scales 8-bit samples through `gamma_curve(..., 255)` into
 * 16-bit values `0..65535` while leaving `imgdata.color.maximum = 255`; subsequent `scale_colors` multiplies by `65535 / 255`
 * and clips every non-zero sample to `65535` (binary whiteout). Even with `-S 65535`, `dcraw_emu -T -6 -w -o 1` applies a
 * second sRGB gamma curve and auto-brightening on top of already display-referred scanner RGB. Reading the validated
 * full-resolution SubIFD directly into a clean single-IFD TIFF preserves exact pixels, orientation, and the embedded ICC
 * profile while leaving every Bayer/LinearRaw camera RAW byte-for-byte on `dcraw_emu`.
 */

const TIFF_MAGIC = 42;
const TIFF_HEADER_BYTES = 8;
const IFD_COUNT_BYTES = 2;
const IFD_ENTRY_BYTES = 12;
const IFD_NEXT_BYTES = 4;
const INLINE_VALUE_BYTES = 4;

const MAX_IFD_ENTRIES = 512;
const MAX_IFDS = 16;
const MAX_SUBIFDS = 16;
const MAX_STRIPS = 65_536;
const MAX_TEXT_BYTES = 256;
const MAX_ICC_BYTES = 4 * 1024 * 1024;
const MAX_SIDE = 65_535;
const MAX_HEAD_BYTES = 1024 * 1024;
const COPY_CHUNK_BYTES = 64 * 1024;

const TAG_NEW_SUBFILE_TYPE = 254;
const TAG_IMAGE_WIDTH = 256;
const TAG_IMAGE_LENGTH = 257;
const TAG_BITS_PER_SAMPLE = 258;
const TAG_COMPRESSION = 259;
const TAG_PHOTOMETRIC = 262;
const TAG_MAKE = 271;
const TAG_MODEL = 272;
const TAG_STRIP_OFFSETS = 273;
const TAG_ORIENTATION = 274;
const TAG_SAMPLES_PER_PIXEL = 277;
const TAG_ROWS_PER_STRIP = 278;
const TAG_STRIP_BYTE_COUNTS = 279;
const TAG_PLANAR_CONFIG = 284;
const TAG_RESOLUTION_UNIT = 296;
const TAG_TILE_OFFSETS = 324;
const TAG_TILE_BYTE_COUNTS = 325;
const TAG_SUB_IFDS = 330;
const TAG_ICC_PROFILE = 34_675;
const TAG_DNG_VERSION = 50_706;

const TYPE_BYTE = 1;
const TYPE_ASCII = 2;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_UNDEFINED = 7;
const TYPE_IFD = 13;

const COMPRESSION_UNCOMPRESSED = 1;
const PHOTOMETRIC_RGB = 2;
const PHOTOMETRIC_CFA = 32_803;
const PHOTOMETRIC_LINEAR_RAW = 34_892;
const SAMPLES_PER_PIXEL_RGB = 3;
const PLANAR_CHUNKY = 1;
const RESOLUTION_UNIT_NONE = 1;
const MIN_ORIENTATION = 1;
const MAX_ORIENTATION = 8;

const NIKON_MAKE_PREFIX = 'NIKON';
const NIKON_SCANNER_MODEL_PATTERN = /\b(?:COOLSCAN|LS-\d)/i;
/** Targets whose encoders read source bytes directly rather than through sharp (`pictureFileHead`). */
const WHOLE_PICTURE_TARGETS: ReadonlySet<string> = new Set(['hocr', 'alto']);

interface TiffEntry {
  type: number;
  count: number;
  /** Raw 4-byte value/offset field inside the 12-byte IFD entry. */
  field: Buffer;
}

interface ParsedDirectory {
  entries: Map<number, TiffEntry>;
  next: number;
  isSubIfd: boolean;
}

interface StripRange {
  offset: number;
  byteCount: number;
}

interface ByteRange {
  offset: number;
  length: number;
}

export interface NikonScannerRgbNefLayout {
  little: boolean;
  width: number;
  height: number;
  bitsPerSample: 8 | 16;
  orientation: number;
  strips: StripRange[];
  pixelBytes: number;
  iccProfile: ByteRange | null;
}

export type NikonScannerRgbNefInspection =
  | { status: 'valid'; layout: NikonScannerRgbNefLayout }
  | { status: 'truncated'; detail: string }
  | null;

interface SafeReader {
  size: number;
  little: boolean;
  readAt(offset: number, length: number): Buffer | null;
}

function unitBytes(type: number): number | null {
  if (type === TYPE_BYTE || type === TYPE_ASCII || type === TYPE_UNDEFINED) return 1;
  if (type === TYPE_SHORT) return 2;
  if (type === TYPE_LONG || type === TYPE_IFD) return 4;
  return null;
}

function readSingleInt(entry: TiffEntry | undefined, little: boolean): number | null {
  if (entry === undefined || entry.count !== 1) return null;
  if (entry.type === TYPE_SHORT) return readUInt16(entry.field, 0, little);
  if (entry.type === TYPE_LONG || entry.type === TYPE_IFD) return readUInt32(entry.field, 0, little);
  return null;
}

function readEntryBytes(reader: SafeReader, entry: TiffEntry | undefined, maxBytes: number): Buffer | null {
  if (entry === undefined) return null;
  const unit = unitBytes(entry.type);
  if (unit === null || entry.count <= 0) return null;
  const totalBytes = entry.count * unit;
  if (!Number.isSafeInteger(totalBytes) || totalBytes > maxBytes) return null;
  if (totalBytes <= INLINE_VALUE_BYTES) return entry.field.subarray(0, totalBytes);
  const offset = readUInt32(entry.field, 0, reader.little);
  return reader.readAt(offset, totalBytes);
}

function readAsciiTag(reader: SafeReader, entry: TiffEntry | undefined): string | null {
  if (entry === undefined || entry.type !== TYPE_ASCII) return null;
  const raw = readEntryBytes(reader, entry, MAX_TEXT_BYTES);
  if (raw === null) return null;
  const nul = raw.indexOf(0);
  const text = (nul === -1 ? raw : raw.subarray(0, nul)).toString('latin1').trim();
  return text.length > 0 ? text : null;
}

function readIntArray(reader: SafeReader, entry: TiffEntry | undefined, maxCount: number): number[] | null {
  if (entry === undefined) return null;
  const isShort = entry.type === TYPE_SHORT;
  const isLong = entry.type === TYPE_LONG || entry.type === TYPE_IFD;
  if ((!isShort && !isLong) || entry.count <= 0 || entry.count > maxCount) return null;
  const width = isShort ? 2 : 4;
  const bytes = readEntryBytes(reader, entry, maxCount * width);
  if (bytes === null) return null;
  const read = isShort ? readUInt16 : readUInt32;
  const values: number[] = new Array<number>(entry.count);
  for (let i = 0; i < entry.count; i += 1) values[i] = read(bytes, i * width, reader.little);
  return values;
}

function readDirectory(reader: SafeReader, at: number, isSubIfd: boolean): ParsedDirectory | null {
  const countBuf = reader.readAt(at, IFD_COUNT_BYTES);
  if (countBuf === null) return null;
  const count = readUInt16(countBuf, 0, reader.little);
  if (count === 0 || count > MAX_IFD_ENTRIES) return null;
  const bodyBytes = count * IFD_ENTRY_BYTES + IFD_NEXT_BYTES;
  const body = reader.readAt(at + IFD_COUNT_BYTES, bodyBytes);
  if (body === null) return null;
  const entries = new Map<number, TiffEntry>();
  for (let i = 0; i < count; i += 1) {
    const base = i * IFD_ENTRY_BYTES;
    const tag = readUInt16(body, base, reader.little);
    const type = readUInt16(body, base + 2, reader.little);
    const valueCount = readUInt32(body, base + 4, reader.little);
    const field = body.subarray(base + 8, base + 12);
    entries.set(tag, { type, count: valueCount, field });
  }
  const next = readUInt32(body, count * IFD_ENTRY_BYTES, reader.little);
  return { entries, next, isSubIfd };
}

function collectDirectories(reader: SafeReader, firstOffset: number): ParsedDirectory[] | null {
  const directories: ParsedDirectory[] = [];
  const visited = new Set<number>();
  const queue: Array<{ at: number; isSubIfd: boolean }> = [{ at: firstOffset, isSubIfd: false }];
  while (queue.length > 0) {
    const item = queue.shift();
    if (item === undefined || item.at === 0 || visited.has(item.at)) continue;
    if (directories.length >= MAX_IFDS) return null;
    visited.add(item.at);
    const dir = readDirectory(reader, item.at, item.isSubIfd);
    if (dir === null) return null;
    directories.push(dir);
    if (dir.entries.has(TAG_SUB_IFDS)) {
      const subIfdOffsets = readIntArray(reader, dir.entries.get(TAG_SUB_IFDS), MAX_SUBIFDS);
      if (subIfdOffsets === null) return null;
      for (const offset of subIfdOffsets) {
        if (offset !== 0) queue.push({ at: offset, isSubIfd: true });
      }
    }
    if (!item.isSubIfd && dir.next !== 0) queue.push({ at: dir.next, isSubIfd: false });
  }
  return directories;
}

function hasBayerOrDngDirectory(directories: readonly ParsedDirectory[], little: boolean): boolean {
  for (const dir of directories) {
    if (dir.entries.has(TAG_DNG_VERSION)) return true;
    const photometric = readSingleInt(dir.entries.get(TAG_PHOTOMETRIC), little);
    if (photometric === PHOTOMETRIC_CFA || photometric === PHOTOMETRIC_LINEAR_RAW) return true;
  }
  return false;
}

function isFullResolutionDirectory(dir: ParsedDirectory, little: boolean): boolean {
  const subfileType = dir.entries.get(TAG_NEW_SUBFILE_TYPE);
  return subfileType === undefined || readSingleInt(subfileType, little) === 0;
}

function selectFullResDirectory(directories: readonly ParsedDirectory[], little: boolean): ParsedDirectory | null {
  const subIfds = directories.filter((dir) => dir.isSubIfd);
  const fullSubIfd = subIfds.find((dir) => isFullResolutionDirectory(dir, little));
  if (fullSubIfd !== undefined) return fullSubIfd;
  const firstDir = directories[0];
  if (subIfds.length === 0 && firstDir !== undefined && isFullResolutionDirectory(firstDir, little)) {
    return firstDir;
  }
  return null;
}

function readIccRange(reader: SafeReader, dir: ParsedDirectory): ByteRange | null {
  const entry = dir.entries.get(TAG_ICC_PROFILE);
  if (entry === undefined) return null;
  if (entry.type !== TYPE_UNDEFINED && entry.type !== TYPE_BYTE) return null;
  if (entry.count <= INLINE_VALUE_BYTES || entry.count > MAX_ICC_BYTES) return null;
  const offset = readUInt32(entry.field, 0, reader.little);
  if (!Number.isSafeInteger(offset) || offset + entry.count > reader.size) return null;
  return { offset, length: entry.count };
}

function readOrientation(dir: ParsedDirectory, fallback: ParsedDirectory, little: boolean): number {
  for (const candidate of [dir, fallback]) {
    const value = readSingleInt(candidate.entries.get(TAG_ORIENTATION), little);
    if (value !== null && value >= MIN_ORIENTATION && value <= MAX_ORIENTATION) return value;
  }
  return MIN_ORIENTATION;
}

function readRgbBitsPerSample(reader: SafeReader, dir: ParsedDirectory): 8 | 16 | null {
  const entry = dir.entries.get(TAG_BITS_PER_SAMPLE);
  if (entry === undefined || entry.type !== TYPE_SHORT || entry.count !== SAMPLES_PER_PIXEL_RGB) return null;
  const values = readIntArray(reader, entry, SAMPLES_PER_PIXEL_RGB);
  if (values === null || values[0] !== values[1] || values[1] !== values[2]) return null;
  return values[0] === 8 || values[0] === 16 ? values[0] : null;
}

function validateRgbDirectoryStrips(
  reader: SafeReader,
  dir: ParsedDirectory,
  expectedPixelBytes: number
): { strips: StripRange[] } | { truncated: string } | null {
  const offsets = readIntArray(reader, dir.entries.get(TAG_STRIP_OFFSETS), MAX_STRIPS);
  const counts = readIntArray(reader, dir.entries.get(TAG_STRIP_BYTE_COUNTS), MAX_STRIPS);
  if (offsets === null || counts === null || offsets.length !== counts.length) {
    return { truncated: 'its strip offset table is unreadable or incomplete' };
  }
  const strips: StripRange[] = new Array<StripRange>(offsets.length);
  let totalBytes = 0;
  for (let i = 0; i < offsets.length; i += 1) {
    const offset = offsets[i];
    const byteCount = counts[i];
    if (offset === undefined || byteCount === undefined || byteCount <= 0) return { truncated: 'an uncompressed image strip is empty' };
    if (offset + byteCount > reader.size) return { truncated: 'its image data runs past the end of the file' };
    totalBytes += byteCount;
    if (totalBytes > expectedPixelBytes) return { truncated: 'its strip byte counts exceed the declared image dimensions' };
    strips[i] = { offset, byteCount };
  }
  if (totalBytes !== expectedPixelBytes) {
    return { truncated: 'its strip byte counts do not match the declared image dimensions' };
  }
  return { strips };
}

function openClassicTiffReader(fd: number): { reader: SafeReader; firstOffset: number } | null {
  const size = fs.fstatSync(fd).size;
  const readAt = (offset: number, length: number): Buffer | null => {
    if (!Number.isSafeInteger(offset) || offset < 0 || length <= 0 || offset + length > size) return null;
    const buffer = Buffer.allocUnsafe(length);
    return fs.readSync(fd, buffer, 0, length, offset) === length ? buffer : null;
  };
  const header = readAt(0, TIFF_HEADER_BYTES);
  if (header === null) return null;
  const order = header.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  if (readUInt16(header, 2, little) !== TIFF_MAGIC) return null;
  const firstOffset = readUInt32(header, 4, little);
  if (firstOffset < TIFF_HEADER_BYTES || firstOffset >= size) return null;
  return { reader: { size, little, readAt }, firstOffset };
}

function isNikonScannerIdentity(reader: SafeReader, ifd0: ParsedDirectory): boolean {
  const make = readAsciiTag(reader, ifd0.entries.get(TAG_MAKE));
  const model = readAsciiTag(reader, ifd0.entries.get(TAG_MODEL));
  return (
    make !== null &&
    model !== null &&
    make.toUpperCase().startsWith(NIKON_MAKE_PREFIX) &&
    NIKON_SCANNER_MODEL_PATTERN.test(model)
  );
}

/**
 * Inspects `filePath` to determine whether it is a genuine Nikon COOLSCAN / LS-series uncompressed 3-channel RGB
 * TIFF-NEF film scan. Reads only TIFF headers and IFD metadata with strict bounds; returns `null` for all camera
 * Bayer/LinearRaw NEFs and any non-matching or structurally unrecognized file.
 */
export function inspectNikonScannerRgbNef(filePath: string): NikonScannerRgbNefInspection {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const opened = openClassicTiffReader(fd);
    if (opened === null) return null;
    const { reader, firstOffset } = opened;
    const directories = collectDirectories(reader, firstOffset);
    if (directories === null || directories.length === 0) return null;
    const ifd0 = directories[0];
    if (!ifd0) return null;
    if (!isNikonScannerIdentity(reader, ifd0)) return null;
    if (hasBayerOrDngDirectory(directories, reader.little)) return null;

    const fullRes = selectFullResDirectory(directories, reader.little);
    if (fullRes === null) return null;
    if (fullRes.entries.has(TAG_TILE_OFFSETS) || fullRes.entries.has(TAG_TILE_BYTE_COUNTS)) return null;

    const photometric = readSingleInt(fullRes.entries.get(TAG_PHOTOMETRIC), reader.little);
    const samples = readSingleInt(fullRes.entries.get(TAG_SAMPLES_PER_PIXEL), reader.little);
    const compression = readSingleInt(fullRes.entries.get(TAG_COMPRESSION), reader.little);
    const planar = fullRes.entries.has(TAG_PLANAR_CONFIG)
      ? readSingleInt(fullRes.entries.get(TAG_PLANAR_CONFIG), reader.little)
      : PLANAR_CHUNKY;
    const bitsPerSample = readRgbBitsPerSample(reader, fullRes);
    const width = readSingleInt(fullRes.entries.get(TAG_IMAGE_WIDTH), reader.little);
    const height = readSingleInt(fullRes.entries.get(TAG_IMAGE_LENGTH), reader.little);

    const isUncompressedChunkyRgb =
      photometric === PHOTOMETRIC_RGB &&
      samples === SAMPLES_PER_PIXEL_RGB &&
      compression === COMPRESSION_UNCOMPRESSED &&
      planar === PLANAR_CHUNKY &&
      bitsPerSample !== null &&
      width !== null &&
      height !== null &&
      width >= 1 &&
      width <= MAX_SIDE &&
      height >= 1 &&
      height <= MAX_SIDE;
    if (!isUncompressedChunkyRgb) return null;

    const bytesPerPixel = SAMPLES_PER_PIXEL_RGB * (bitsPerSample / 8);
    const pixelBytes = width * height * bytesPerPixel;
    if (!Number.isSafeInteger(pixelBytes) || pixelBytes <= 0 || pixelBytes > RAW_DECODE_MAX_OUTPUT_BYTES) {
      return { status: 'truncated', detail: 'its declared uncompressed pixel payload exceeds the decoder output limit' };
    }

    const stripCheck = validateRgbDirectoryStrips(reader, fullRes, pixelBytes);
    if (stripCheck === null) return null;
    if ('truncated' in stripCheck) return { status: 'truncated', detail: stripCheck.truncated };

    const iccProfile = readIccRange(reader, fullRes) ?? readIccRange(reader, ifd0);
    const orientation = readOrientation(fullRes, ifd0, reader.little);
    return {
      status: 'valid',
      layout: {
        little: reader.little,
        width,
        height,
        bitsPerSample,
        orientation,
        strips: stripCheck.strips,
        pixelBytes,
        iccProfile,
      },
    };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

interface OutEntry {
  tag: number;
  type: number;
  count: number;
  value: number;
}

function writeU16(buf: Buffer, value: number, at: number, little: boolean): void {
  if (little) buf.writeUInt16LE(value, at);
  else buf.writeUInt16BE(value, at);
}

function writeU32(buf: Buffer, value: number, at: number, little: boolean): void {
  if (little) buf.writeUInt32LE(value, at);
  else buf.writeUInt32BE(value, at);
}

function buildSingleIfdTiffHeader(layout: NikonScannerRgbNefLayout, iccBytes: Buffer | null): Buffer {
  const hasIcc = iccBytes !== null && iccBytes.length > 0;
  const entryCount = hasIcc ? 13 : 12;
  const ifdSize = IFD_COUNT_BYTES + entryCount * IFD_ENTRY_BYTES + IFD_NEXT_BYTES;
  const bpsOffset = TIFF_HEADER_BYTES + ifdSize;
  const iccOffset = bpsOffset + SAMPLES_PER_PIXEL_RGB * 2;
  const rawPixelOffset = iccOffset + (hasIcc ? iccBytes.length : 0);
  const pixelOffset = (rawPixelOffset + 3) & ~3;

  const entries: OutEntry[] = [
    { tag: TAG_IMAGE_WIDTH, type: TYPE_LONG, count: 1, value: layout.width },
    { tag: TAG_IMAGE_LENGTH, type: TYPE_LONG, count: 1, value: layout.height },
    { tag: TAG_BITS_PER_SAMPLE, type: TYPE_SHORT, count: SAMPLES_PER_PIXEL_RGB, value: bpsOffset },
    { tag: TAG_COMPRESSION, type: TYPE_SHORT, count: 1, value: COMPRESSION_UNCOMPRESSED },
    { tag: TAG_PHOTOMETRIC, type: TYPE_SHORT, count: 1, value: PHOTOMETRIC_RGB },
    { tag: TAG_STRIP_OFFSETS, type: TYPE_LONG, count: 1, value: pixelOffset },
    { tag: TAG_ORIENTATION, type: TYPE_SHORT, count: 1, value: layout.orientation },
    { tag: TAG_SAMPLES_PER_PIXEL, type: TYPE_SHORT, count: 1, value: SAMPLES_PER_PIXEL_RGB },
    { tag: TAG_ROWS_PER_STRIP, type: TYPE_LONG, count: 1, value: layout.height },
    { tag: TAG_STRIP_BYTE_COUNTS, type: TYPE_LONG, count: 1, value: layout.pixelBytes },
    { tag: TAG_PLANAR_CONFIG, type: TYPE_SHORT, count: 1, value: PLANAR_CHUNKY },
    { tag: TAG_RESOLUTION_UNIT, type: TYPE_SHORT, count: 1, value: RESOLUTION_UNIT_NONE },
  ];
  if (hasIcc) {
    entries.push({ tag: TAG_ICC_PROFILE, type: TYPE_UNDEFINED, count: iccBytes.length, value: iccOffset });
  }

  const header = Buffer.alloc(pixelOffset);
  header.write(layout.little ? 'II' : 'MM', 0, 'latin1');
  writeU16(header, TIFF_MAGIC, 2, layout.little);
  writeU32(header, TIFF_HEADER_BYTES, 4, layout.little);
  writeU16(header, entries.length, TIFF_HEADER_BYTES, layout.little);

  entries.forEach((entry, index) => {
    const at = TIFF_HEADER_BYTES + IFD_COUNT_BYTES + index * IFD_ENTRY_BYTES;
    writeU16(header, entry.tag, at, layout.little);
    writeU16(header, entry.type, at + 2, layout.little);
    writeU32(header, entry.count, at + 4, layout.little);
    if (entry.type === TYPE_SHORT && entry.count === 1) writeU16(header, entry.value, at + 8, layout.little);
    else writeU32(header, entry.value, at + 8, layout.little);
  });

  for (let i = 0; i < SAMPLES_PER_PIXEL_RGB; i += 1) {
    writeU16(header, layout.bitsPerSample, bpsOffset + i * 2, layout.little);
  }
  if (hasIcc) iccBytes.copy(header, iccOffset);
  return header;
}

function copyRange(inFd: number, outFd: number, offset: number, length: number, chunk: Buffer): void {
  let remaining = length;
  let pos = offset;
  while (remaining > 0) {
    const toRead = Math.min(remaining, chunk.length);
    const bytesRead = fs.readSync(inFd, chunk, 0, toRead, pos);
    if (bytesRead !== toRead) {
      throw new RawDecodeError('The .nef file changed or ended unexpectedly while extracting scanner RGB data');
    }
    const bytesWritten = fs.writeSync(outFd, chunk, 0, bytesRead);
    if (bytesWritten !== bytesRead) {
      throw new RawDecodeError('Failed to write complete intermediate TIFF for Nikon scanner .nef');
    }
    pos += bytesRead;
    remaining -= bytesRead;
  }
}

/**
 * When `inputPath` is a validated Nikon COOLSCAN / LS-series uncompressed 3-channel RGB TIFF-NEF, writes a clean
 * single-IFD TIFF (preserving pixel depth, orientation, and embedded ICC profile, with `ResolutionUnit = 1`) to
 * `decodedPath` and returns a buffer or file-head reference for `convertImage(..., 'tiff')`.
 *
 * Returns `null` for all standard camera RAW NEFs so they remain on `dcraw_emu`, and throws `RawDecodeError`
 * fail-closed when a verified Nikon scanner RGB NEF is truncated or exceeds the pixel cap.
 */
export function extractNikonScannerRgbPicture(inputPath: string, decodedPath: string, target: string): Buffer | null {
  const inspection = inspectNikonScannerRgbNef(inputPath);
  if (inspection === null) return null;
  if (inspection.status === 'truncated') {
    throw new RawDecodeError(`The .nef file is truncated: ${inspection.detail}`);
  }
  const { layout } = inspection;
  const rowBytes = layout.width * SAMPLES_PER_PIXEL_RGB * (layout.bitsPerSample / 8);
  assertWithinPixelCap({ width: layout.width, height: layout.height, dataOffset: 0, rowBytes });

  const inFd = fs.openSync(inputPath, 'r');
  let outFd: number | null = null;
  try {
    let iccBytes: Buffer | null = null;
    if (layout.iccProfile !== null) {
      iccBytes = Buffer.allocUnsafe(layout.iccProfile.length);
      if (fs.readSync(inFd, iccBytes, 0, iccBytes.length, layout.iccProfile.offset) !== iccBytes.length) {
        throw new RawDecodeError('The .nef file is truncated: its embedded ICC profile could not be read');
      }
    }
    const header = buildSingleIfdTiffHeader(layout, iccBytes);
    outFd = fs.openSync(decodedPath, 'w', 0o600);
    if (fs.writeSync(outFd, header, 0, header.length) !== header.length) {
      throw new RawDecodeError('Failed to write TIFF header for Nikon scanner .nef');
    }
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    for (const strip of layout.strips) {
      copyRange(inFd, outFd, strip.offset, strip.byteCount, chunk);
    }
    fs.closeSync(outFd);
    outFd = null;
    if (WHOLE_PICTURE_TARGETS.has(target) || header.length > MAX_HEAD_BYTES) {
      return readSandboxOutput(decodedPath);
    }
    return pictureFileHead(decodedPath, header);
  } finally {
    if (outFd !== null) fs.closeSync(outFd);
    fs.closeSync(inFd);
  }
}
