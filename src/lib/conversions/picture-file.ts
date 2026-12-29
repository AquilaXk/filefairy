import fs from 'node:fs';
import os from 'node:os';

/**
 * A picture whose pixels stay in a file. The image pipeline takes its source as a Buffer, and every reader of the bytes themselves (the
 * format sniffers, the print density, the TIFF directories) reads the head of the file only, so a picture of tens of megabytes can be
 * handed over as the head of its file: the places that open the picture with sharp (`sharpInput`) open the file instead, and the Node
 * process never holds the pixels. A caller that reads the bytes of a source beyond its head must be given the whole file.
 */
const filesOfHeads = new WeakMap<Buffer, string>();

/** Prefix bytes read to inspect still-image headers on disk (>= 256 bytes covers BMP BITMAPV5HEADER 14 + 124 = 138 bytes and masks). */
export const PICTURE_HEADER_READ_BYTES = 4096;

/** `head` (the bytes of the file before its pixels) standing for the file at `filePath`. */
export function pictureFileHead(filePath: string, head: Buffer): Buffer {
  filesOfHeads.set(head, filePath);
  return head;
}

/** Reads at most `maxBytes` from offset 0 of `filePath` and binds the slice to `filePath` for sharp metadata reads. */
export async function readPictureFileHead(
  filePath: string,
  maxBytes: number = PICTURE_HEADER_READ_BYTES
): Promise<Buffer> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return pictureFileHead(filePath, buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

/** What sharp opens for `source`: the file a head stands for, or the buffer itself. */
export function sharpInput(source: Buffer): Buffer | string {
  return filesOfHeads.get(source) ?? source;
}

const TIFF_LE = 0x4949;
const TIFF_BE = 0x4d4d;
const TIFF_MAGIC = 42;
const TIFF_HEADER_SCAN_BYTES = 8192;
const TIFF_IFD_ENTRY_BYTES = 12;
const TIFF_TYPE_SHORT = 3;
const TIFF_TAG_WIDTH = 256;
const TIFF_TAG_HEIGHT = 257;
const TIFF_TAG_BITS_PER_SAMPLE = 258;
const TIFF_TAG_COMPRESSION = 259;
const TIFF_TAG_PHOTOMETRIC = 262;
const TIFF_TAG_STRIP_OFFSETS = 273;
const TIFF_TAG_ORIENTATION = 274;
const TIFF_TAG_SAMPLES_PER_PIXEL = 277;
const TIFF_TAG_STRIP_BYTE_COUNTS = 279;
const TIFF_TAG_PLANAR_CONFIG = 284;
const HOST_IS_LE = os.endianness() === 'LE';

export interface UncompressedTiffLayout {
  readonly filePath: string;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly bitsPerSample: 8 | 16;
  readonly dataOffset: number;
  readonly rowBytes: number;
  readonly needsSwap16: boolean;
}

interface TiffTagEntry {
  readonly type: number;
  readonly count: number;
  readonly value: number;
}

interface ParsedTiffHead {
  readonly little: boolean;
  readonly head: Buffer;
  readonly read: number;
  readonly tags: Map<number, TiffTagEntry>;
}

function readTiffHeadAndTags(filePath: string, fileSize: number): ParsedTiffHead | null {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.allocUnsafe(Math.min(TIFF_HEADER_SCAN_BYTES, fileSize));
    const read = fs.readSync(fd, head, 0, head.length, 0);
    if (read < 16) return null;
    const order = head.readUInt16BE(0);
    if (order !== TIFF_LE && order !== TIFF_BE) return null;
    const little = order === TIFF_LE;
    const u16 = (at: number) => (little ? head.readUInt16LE(at) : head.readUInt16BE(at));
    const u32 = (at: number) => (little ? head.readUInt32LE(at) : head.readUInt32BE(at));
    if (u16(2) !== TIFF_MAGIC) return null;
    const ifd = u32(4);
    if (ifd + 2 > read) return null;
    const entries = u16(ifd);
    if (ifd + 2 + entries * TIFF_IFD_ENTRY_BYTES > read) return null;

    const tags = new Map<number, TiffTagEntry>();
    for (let i = 0; i < entries; i += 1) {
      const at = ifd + 2 + i * TIFF_IFD_ENTRY_BYTES;
      const type = u16(at + 2);
      const count = u32(at + 4);
      const value = type === TIFF_TYPE_SHORT && count === 1 ? u16(at + 8) : u32(at + 8);
      tags.set(u16(at), { type, count, value });
    }
    return { little, head, read, tags };
  } finally {
    fs.closeSync(fd);
  }
}

function readUniformBitsPerSample(parsed: ParsedTiffHead, channels: number): 8 | 16 | null {
  const bpsTag = parsed.tags.get(TIFF_TAG_BITS_PER_SAMPLE);
  if (!bpsTag) return 8;
  if (bpsTag.count === 1) return bpsTag.value === 8 || bpsTag.value === 16 ? bpsTag.value : null;
  if (bpsTag.count !== channels || bpsTag.value + channels * 2 > parsed.read) return null;
  const u16 = (at: number) => (parsed.little ? parsed.head.readUInt16LE(at) : parsed.head.readUInt16BE(at));
  const bits = u16(bpsTag.value);
  if (bits !== 8 && bits !== 16) return null;
  for (let c = 1; c < channels; c += 1) {
    if (u16(bpsTag.value + c * 2) !== bits) return null;
  }
  return bits;
}

interface TiffStripMeta {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly dataOffset: number;
  readonly stripByteCount: number | undefined;
}

function readUncompressedSingleStripMeta(tags: Map<number, TiffTagEntry>): TiffStripMeta | null {
  const tagVal = (id: number, fallback?: number) => tags.get(id)?.value ?? fallback;
  const width = tagVal(TIFF_TAG_WIDTH);
  const height = tagVal(TIFF_TAG_HEIGHT);
  if (!width || !height) return null;
  if (tagVal(TIFF_TAG_COMPRESSION, 1) !== 1 || tagVal(TIFF_TAG_PLANAR_CONFIG, 1) !== 1) return null;
  if (tagVal(TIFF_TAG_ORIENTATION, 1) !== 1) return null;
  const photometric = tagVal(TIFF_TAG_PHOTOMETRIC);
  if (photometric !== 1 && photometric !== 2) return null;
  const channels = tagVal(TIFF_TAG_SAMPLES_PER_PIXEL, 1)!;
  if (channels < 1 || channels > 4) return null;
  const stripOffsets = tags.get(TIFF_TAG_STRIP_OFFSETS);
  const stripBytes = tags.get(TIFF_TAG_STRIP_BYTE_COUNTS);
  if (stripOffsets?.count !== 1) return null;
  if (stripBytes !== undefined && stripBytes.count !== 1) return null;
  return { width, height, channels, dataOffset: stripOffsets.value, stripByteCount: stripBytes?.value };
}

/**
 * Inspects a file-backed TIFF and returns its direct-row layout when it is a single-strip uncompressed chunky
 * 8-bit or 16-bit greyscale/RGB(A) TIFF with upright orientation (the exact layout `dcraw_emu` writes). Returns
 * `null` fail-closed for compressed, tiled, multi-strip, rotated, or non-standard TIFFs.
 */
export function probeUncompressedSingleStripTiff(filePath: string): UncompressedTiffLayout | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 16) return null;
    const parsed = readTiffHeadAndTags(filePath, stat.size);
    if (!parsed) return null;
    const meta = readUncompressedSingleStripMeta(parsed.tags);
    if (!meta) return null;
    const bits = readUniformBitsPerSample(parsed, meta.channels);
    if (bits === null) return null;
    const rowBytes = meta.width * meta.channels * (bits / 8);
    const totalBytes = rowBytes * meta.height;
    if ((meta.stripByteCount !== undefined && meta.stripByteCount < totalBytes) || meta.dataOffset + totalBytes > stat.size) {
      return null;
    }
    return {
      filePath,
      width: meta.width,
      height: meta.height,
      channels: meta.channels,
      bitsPerSample: bits,
      dataOffset: meta.dataOffset,
      rowBytes,
      needsSwap16: bits === 16 && parsed.little !== HOST_IS_LE,
    };
  } catch {
    return null;
  }
}

/** Runs `fn` with a bounded positional row reader over an uncompressed single-strip TIFF, closing the descriptor in `finally`. */
export async function withUncompressedTiffRowReader<T>(
  layout: UncompressedTiffLayout,
  fn: (readRows: (firstRow: number, rowCount: number) => Promise<Buffer>) => Promise<T>
): Promise<T> {
  const fh = await fs.promises.open(layout.filePath, 'r');
  try {
    const readRows = async (firstRow: number, rowCount: number): Promise<Buffer> => {
      const byteLength = rowCount * layout.rowBytes;
      const buf = Buffer.allocUnsafe(byteLength);
      let offset = 0;
      const filePos = layout.dataOffset + firstRow * layout.rowBytes;
      while (offset < byteLength) {
        const { bytesRead } = await fh.read(buf, offset, byteLength - offset, filePos + offset);
        if (bytesRead <= 0) throw new Error(`Unexpected EOF reading TIFF rows at row ${firstRow}.`);
        offset += bytesRead;
      }
      if (layout.needsSwap16) buf.swap16();
      return buf;
    };
    return await fn(readRows);
  } finally {
    await fh.close();
  }
}
