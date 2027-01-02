import fs from 'node:fs';
import { RawDecodeError } from '../lib/types';
import { readSandboxOutput, sandboxOutputSize } from '../lib/security/sandbox-output';
import { RAW_SENSOR_PIXEL_BUDGET, assertInputPixels, assertPixelBudget } from '../lib/conversions/image-input-limits';
import { tiffDirectoryOffsets, withoutAbsoluteResolution } from '../lib/conversions/image-tiff-directories';
import { pictureFileHead } from '../lib/conversions/picture-file';
import { RAW_DECODE_MAX_PIXELS } from '../lib/conversions/raw-formats';
import { assertRawSensorPixels, dngRawImageData, dngRefusal } from './raw-dng-image-data';

export { assertRawSensorPixels };

const TIFF_HEADER_READ_BYTES = 8192;
const TIFF_IFD_ENTRY_BYTES = 12;
const TIFF_BYTE_ORDER_LITTLE = 0x4949;
const TIFF_BYTE_ORDER_BIG = 0x4d4d;
const TAG_IMAGE_WIDTH = 256;
const TAG_IMAGE_LENGTH = 257;
const TAG_BITS_PER_SAMPLE = 258;
const TAG_STRIP_OFFSETS = 273;
const TAG_SAMPLES_PER_PIXEL = 277;
const TYPE_SHORT = 3;
const BITS_PER_BYTE = 8;
/** dcraw_emu writes one contiguous strip of 8-bit or 16-bit RGB samples. */
const EXPECTED_BITS_PER_SAMPLE = 16;
const ALLOWED_BITS_PER_SAMPLE: ReadonlySet<number> = new Set([8, 16]);
const EXPECTED_SAMPLES_PER_PIXEL = 3;

export { RAW_DECODE_MAX_PIXELS };
const DECODED_BYTES_PER_PIXEL = (EXPECTED_BITS_PER_SAMPLE / BITS_PER_BYTE) * EXPECTED_SAMPLES_PER_PIXEL;
const TIFF_HEADER_SLACK_BYTES = 64 * 1024;
/** Upper bound for the decoder's output file, derived from the pixel cap. */
export const RAW_DECODE_MAX_OUTPUT_BYTES = RAW_DECODE_MAX_PIXELS * DECODED_BYTES_PER_PIXEL + TIFF_HEADER_SLACK_BYTES;

/** Fraction of the image height, counted from the bottom, that the truncation probe examines. */
const TAIL_WINDOW_FRACTION = 0.12;
const TAIL_SKIP_BORDER_ROWS = 4;
const TAIL_MIN_PAIRS = 8;
/** Rows are compared two apart: the Bayer pattern repeats every second row, so the filler repeats at that period. */
const TAIL_ROW_PERIOD = 2;
/** Share of examined row pairs that must be byte-identical to call the tail a repeated fill. */
const TAIL_REPEATED_RATIO = 0.9;
/** Rows at the very bottom that may each repeat the row two above in an image whose decoder warned. */
const BOTTOM_RUN_MAX_ROWS = 8;

export interface DecodedTiffLayout {
  width: number;
  height: number;
  dataOffset: number;
  rowBytes: number;
  bitsPerSample?: 8 | 16;
}

function invalid(detail: string): RawDecodeError {
  return new RawDecodeError(`Native RAW decoder produced an unreadable intermediate image: ${detail}`);
}

/** Reads the geometry of the decoder's 16-bit TIFF from its header, without loading the pixels. */
export function readDecodedTiffLayout(filePath: string): DecodedTiffLayout {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(TIFF_HEADER_READ_BYTES);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    const order = head.readUInt16BE(0);
    if (read < TIFF_IFD_ENTRY_BYTES || (order !== TIFF_BYTE_ORDER_LITTLE && order !== TIFF_BYTE_ORDER_BIG)) {
      throw invalid('not a TIFF file');
    }
    const little = order === TIFF_BYTE_ORDER_LITTLE;
    const u16 = (at: number) => (little ? head.readUInt16LE(at) : head.readUInt16BE(at));
    const u32 = (at: number) => (little ? head.readUInt32LE(at) : head.readUInt32BE(at));
    const ifd = u32(4);
    if (ifd + 2 > read) throw invalid('directory outside the header');
    const entries = u16(ifd);
    if (ifd + 2 + entries * TIFF_IFD_ENTRY_BYTES > read) throw invalid('directory outside the header');
    const tags = new Map<number, number>();
    for (let index = 0; index < entries; index += 1) {
      const at = ifd + 2 + index * TIFF_IFD_ENTRY_BYTES;
      const type = u16(at + 2);
      tags.set(u16(at), type === TYPE_SHORT ? u16(at + 8) : u32(at + 8));
    }
    const width = tags.get(TAG_IMAGE_WIDTH);
    const height = tags.get(TAG_IMAGE_LENGTH);
    const dataOffset = tags.get(TAG_STRIP_OFFSETS);
    if (!width || !height || dataOffset === undefined) throw invalid('missing dimensions or strip offset');
    // BitsPerSample holds three SHORTs stored out of line; the first one is representative.
    const bitsPointer = tags.get(TAG_BITS_PER_SAMPLE);
    const bits = bitsPointer !== undefined && bitsPointer + 2 <= read ? u16(bitsPointer) : EXPECTED_BITS_PER_SAMPLE;
    const samples = tags.get(TAG_SAMPLES_PER_PIXEL) ?? EXPECTED_SAMPLES_PER_PIXEL;
    if (!ALLOWED_BITS_PER_SAMPLE.has(bits) || samples !== EXPECTED_SAMPLES_PER_PIXEL) {
      throw invalid(`unexpected sample layout ${samples}x${bits} bit`);
    }
    const bytesPerPixel = (bits / BITS_PER_BYTE) * samples;
    return { width, height, dataOffset, rowBytes: width * bytesPerPixel, bitsPerSample: bits as 8 | 16 };
  } finally {
    fs.closeSync(fd);
  }
}

/** Rejects an image above the pixel cap before its pixels are read. */
export function assertWithinPixelCap(layout: DecodedTiffLayout): void {
  if (layout.width * layout.height > RAW_DECODE_MAX_PIXELS) {
    throw new RawDecodeError(
      `Decoded RAW image of ${layout.width}x${layout.height} pixels exceeds the ${RAW_DECODE_MAX_PIXELS} pixel limit`
    );
  }
  assertInputPixels(layout.width, layout.height);
  assertPixelBudget(layout.width, layout.height, RAW_SENSOR_PIXEL_BUDGET);
}

/** `count` rows of the decoded image from `firstRow` on, in one buffer. */
function readRows(filePath: string, layout: DecodedTiffLayout, firstRow: number, count: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const rows = Buffer.alloc(count * layout.rowBytes);
    fs.readSync(fd, rows, 0, rows.length, layout.dataOffset + firstRow * layout.rowBytes);
    return rows;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether row `row` of `rows` holds the same bytes as the row `TAIL_ROW_PERIOD` above it. */
function repeatsRowAbove(rows: Buffer, rowBytes: number, row: number): boolean {
  const above = row - TAIL_ROW_PERIOD;
  return rows.subarray(row * rowBytes, (row + 1) * rowBytes).equals(rows.subarray(above * rowBytes, (above + 1) * rowBytes));
}

/**
 * A RAW file cut short decodes to its full size, with the rows after the cut repeating one row
 * (the decoder reads zero deltas past the end of file). Camera images never repeat a whole row of
 * 16-bit samples across most of a window at the bottom, so such a tail marks a truncated file.
 */
function hasRepeatedTail(filePath: string, layout: DecodedTiffLayout): boolean {
  const windowRows = Math.floor(layout.height * TAIL_WINDOW_FRACTION);
  const lastRow = layout.height - 1 - TAIL_SKIP_BORDER_ROWS;
  const firstRow = lastRow - windowRows - TAIL_ROW_PERIOD;
  if (windowRows < TAIL_MIN_PAIRS || firstRow < 0) return false;
  const rows = readRows(filePath, layout, firstRow, windowRows + TAIL_ROW_PERIOD);
  let repeated = 0;
  for (let row = TAIL_ROW_PERIOD; row < windowRows + TAIL_ROW_PERIOD; row += 1) {
    if (repeatsRowAbove(rows, layout.rowBytes, row)) repeated += 1;
  }
  return repeated / windowRows >= TAIL_REPEATED_RATIO;
}

/**
 * Whether more than BOTTOM_RUN_MAX_ROWS rows at the very bottom each repeat the row two above. After LibRaw has reported corrupted
 * data it no longer stops at the end of the stream, so a file cut later decodes to its full size with every row past the cut repeating
 * the one before, and a cut near the end leaves too few such rows for `hasRepeatedTail`'s share of its window.
 */
function endsInRepeatedRows(filePath: string, layout: DecodedTiffLayout): boolean {
  const checked = BOTTOM_RUN_MAX_ROWS + 1;
  const firstRow = layout.height - checked - TAIL_ROW_PERIOD;
  if (firstRow < 0) return false;
  const rows = readRows(filePath, layout, firstRow, checked + TAIL_ROW_PERIOD);
  for (let row = TAIL_ROW_PERIOD; row < checked + TAIL_ROW_PERIOD; row += 1) {
    if (!repeatsRowAbove(rows, layout.rowBytes, row)) return false;
  }
  return true;
}

export interface DecodedRaw {
  src: string;
  inputPath: string;
  decodedPath: string;
  layout: DecodedTiffLayout;
  /** Whether the decoder printed LibRaw's `data corrupted at` line, which only a DNG may. */
  warned: boolean;
}

/**
 * Rejects a decoded image that shows its file was cut: a tail of repeated rows, and after the decoder's warning a DNG that does not hold
 * every strip of the raw image LibRaw develops into this picture, or a picture whose last rows each repeat the row two above.
 */
export function assertDecodedRawWhole(decoded: DecodedRaw): void {
  const { src, inputPath, decodedPath, layout, warned } = decoded;
  if (warned) {
    const finding = dngRawImageData(inputPath, layout, { requireDngVersion: true });
    if (finding !== 'whole') throw dngRefusal(finding, src);
  }
  if (hasRepeatedTail(decodedPath, layout) || (warned && endsInRepeatedRows(decodedPath, layout))) {
    throw new RawDecodeError(`The .${src} file is truncated: the decoded image ends in repeated filler rows`);
  }
}

/** Rejects an intermediate image whose file is shorter than its header says, before it is read. */
export function assertCompleteDecodedImage(filePath: string, layout: DecodedTiffLayout): void {
  if ((sandboxOutputSize(filePath) ?? 0) < layout.dataOffset + layout.height * layout.rowBytes) {
    throw invalid('the pixel data is shorter than its header declares');
  }
}

/**
 * The TIFF the decoder wrote, as the conversion reads it: with no absolute resolution. The decoder writes 300 dpi into every file whatever the
 * camera says, a constant of the decoder and not the print size of the picture. The unit is changed in the buffer just read: a copy would hold
 * the whole developed picture twice (75 MB for 12.5 megapixels) for the rest of the conversion.
 */
export function readDecodedRawImage(decodedPath: string): Buffer {
  return withoutAbsoluteResolution(readSandboxOutput(decodedPath), { inPlace: true });
}

/** Targets whose encoders read the bytes of their source themselves (character recognition), so they are given the whole picture. */
const WHOLE_PICTURE_TARGETS: ReadonlySet<string> = new Set(['hocr', 'alto']);
/** The most bytes before the pixels of the decoder's TIFF that are held as the head of the file; the decoder's own header is under 1 KB. */
const MAX_HEAD_BYTES = 1024 * 1024;

/**
 * The developed picture for the encoder of `target`: the head of the decoder's file, the resolution unit cleared in the file (see
 * `readDecodedRawImage`), with the pixels left in the file for sharp to open there. 12.5 megapixels are 75 MB that the process then never
 * holds. A target that reads its source bytes itself, and a file whose directories do not all lie before the pixels, are given the whole
 * picture as `readDecodedRawImage` reads it.
 */
export function developedRawPicture(decodedPath: string, layout: DecodedTiffLayout, target: string): Buffer {
  if (WHOLE_PICTURE_TARGETS.has(target) || layout.dataOffset > MAX_HEAD_BYTES) return readDecodedRawImage(decodedPath);
  const fd = fs.openSync(decodedPath, 'r+');
  try {
    const head = Buffer.alloc(layout.dataOffset);
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length || tiffDirectoryOffsets(head) === null) {
      return readDecodedRawImage(decodedPath);
    }
    const cleared = withoutAbsoluteResolution(head);
    if (cleared !== head) fs.writeSync(fd, cleared, 0, cleared.length, 0);
    return pictureFileHead(decodedPath, cleared);
  } finally {
    fs.closeSync(fd);
  }
}
