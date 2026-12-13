/*
 * Port of the Group 4 and TIFF parts of crates/ezdwf-core/src/raster.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * The fax-compressed pictures of W2D as packed one-bit rows, top row first, most significant bit first, `ceil(columns / 8)` bytes a row. A pixel is a
 * colour map index by its raw bit value, as in the source: bit 0 for the pixels of the T.6 "white" runs and bit 1 for the "black" runs, so the picture takes
 * its two colours from the record's colour map and the PhotometricInterpretation of a TIFF wrapper is not read (the source's note: Autodesk's writer puts the
 * same template header on every picture, and real files carry colour maps that contradict it).
 *
 * Differences from the Rust file:
 * - the `fax` crate's `decode_g4` is EasyConvert's clean-room ITU-T T.4/T.6 CCITT decoder (`../../ccitt-fax-decoder.ts`), which reads bytes of packed rows (BlackIs1);
 * - a TIFF strip of compression 3 (Group 3, T.4) is decoded too (the source refuses it);
 * - `group3x_mapped` (opcode 0x0003), which the source refuses, is read as the WHIP format description gives it: each raster starts with a 2-bit method (00 CCITT
 *   Group 3 run lengths of the raster, 01 the same XOR the previous raster, 10 the raster as uncompressed bits), rasters follow each other bit by bit and the
 *   last one is padded to a byte; a TIFF behind the 4-byte signature is read as a TIFF whatever the opcode says;
 * - the PNG encoder is not translated (`cad-dwf-images.ts` writes the PNG).
 */
import { CCITTFaxDecoder, CcittFaxError, CCITT_MAX_COLUMNS, type CCITTFaxDecoderOptions } from '../../ccitt-fax-decoder';
import { dwfErrors } from './dwf-error';

/** The formats of W2D pictures this module decodes (the names the W2D decoder gives them). */
export type FaxFormat = 'group3x_mapped' | 'group4' | 'group4x_mapped';

/** The most pixels one fax picture may have: the 100 million of the raw pictures, 12.5 MB of packed rows. */
export const W2D_MAX_FAX_PIXELS = 100_000_000;

const TAG_WIDTH = 256;
const TAG_HEIGHT = 257;
const TAG_BITS_PER_SAMPLE = 258;
const TAG_COMPRESSION = 259;
const TAG_FILL_ORDER = 266;
const TAG_STRIP_OFFSETS = 273;
const TAG_SAMPLES_PER_PIXEL = 277;
const TAG_ROWS_PER_STRIP = 278;
const TAG_STRIP_BYTE_COUNTS = 279;
const TAG_T4_OPTIONS = 292;
const COMPRESSION_NONE = 1;
const COMPRESSION_GROUP3 = 3;
const COMPRESSION_GROUP4 = 4;
const T4_OPTION_TWO_DIMENSIONAL = 1;
const T4_OPTION_UNCOMPRESSED = 2;
const FILL_ORDER_LSB_FIRST = 2;
const METHOD_RUNS = 0;
const METHOD_RUNS_XOR_PREVIOUS = 1;
const METHOD_UNCOMPRESSED = 2;
const MAX_TIFF_ENTRIES = 0xffff;

export function isFaxFormat(format: string): format is FaxFormat {
  return format === 'group3x_mapped' || format === 'group4' || format === 'group4x_mapped';
}

const rowStride = (columns: number): number => Math.ceil(columns / 8);

function byteSource(bytes: Uint8Array): { next(): number } {
  let position = 0;
  return { next: (): number => (position < bytes.length ? bytes[position++] : -1) };
}

/** Set bits `[from, to)` of a row stored most significant bit first. */
function setBits(row: Uint8Array, from: number, to: number): void {
  if (to <= from) return;
  const first = from >> 3;
  const last = (to - 1) >> 3;
  const head = 0xff >> (from & 7);
  const tail = (0xff << (8 - (to - last * 8))) & 0xff;
  if (first === last) {
    row[first] |= head & tail;
    return;
  }
  row[first] |= head;
  row.fill(0xff, first + 1, last);
  row[last] |= tail;
}

/** Clears the bits after the last column of a row, which the decoder fills as part of its last byte. */
function clearPadding(row: Uint8Array, columns: number): void {
  const tailBits = columns & 7;
  if (tailBits !== 0) row[row.length - 1] &= (0xff << (8 - tailBits)) & 0xff;
}

/** Decode a T.6 (or T.4) stream of `rows` rows into the packed rows at `out[offset..]`; the error names the format and the row where the data ends. */
function faxRows(format: string, stream: Uint8Array, options: CCITTFaxDecoderOptions, out: Uint8Array, offset: number): void {
  const columns = options.Columns;
  const stride = rowStride(columns);
  let decoder: CCITTFaxDecoder;
  try {
    decoder = new CCITTFaxDecoder(byteSource(stream), options);
  } catch (error) {
    if (error instanceof CcittFaxError) throw dwfErrors.invalidImage(format, error.message);
    throw error;
  }
  for (let row = 0; row < options.Rows; row += 1) {
    // The decoder hands out one more row after its data (made of nothing); a row that comes after the end of the data is not one of the picture.
    if (decoder.eof && decoder.outputBits === 0) throw dwfErrors.invalidImage(format, `Group ${options.K < 0 ? 4 : 3} data ends after ${row} of ${options.Rows} rows`);
    const start = offset + row * stride;
    for (let index = 0; index < stride; index += 1) {
      const byte = decoder.readNextChar();
      if (byte < 0) throw dwfErrors.invalidImage(format, `Group ${options.K < 0 ? 4 : 3} data ends after ${row} of ${options.Rows} rows`);
      out[start + index] = byte;
    }
    clearPadding(out.subarray(start, start + stride), columns);
  }
}

function group4Rows(format: string, stream: Uint8Array, columns: number, rows: number, out: Uint8Array, offset: number): void {
  faxRows(format, stream, { K: -1, EndOfLine: false, EncodedByteAlign: false, Columns: columns, Rows: rows, EndOfBlock: true, BlackIs1: true }, out, offset);
}

/** The Group 3 strip of a TIFF: the rows carry end-of-line codes (fill bits before them are skipped with them), and the T4Options say whether a tag bit chooses one or two dimensions. */
function group3Rows(format: string, stream: Uint8Array, columns: number, rows: number, t4Options: number, out: Uint8Array, offset: number): void {
  if ((t4Options & T4_OPTION_UNCOMPRESSED) !== 0) throw dwfErrors.unsupportedImage(format, 'Group 3 TIFF data in uncompressed mode is not decoded');
  const K = (t4Options & T4_OPTION_TWO_DIMENSIONAL) !== 0 ? 1 : 0;
  faxRows(format, stream, { K, EndOfLine: true, EncodedByteAlign: false, Columns: columns, Rows: rows, EndOfBlock: true, BlackIs1: true }, out, offset);
}

/**
 * The raster-by-raster Group 3X data of a W2D picture. A raster the data has no bits for is an error; the bits after the last raster are the padding.
 */
function group3xRows(format: string, data: Uint8Array, columns: number, rows: number): Uint8Array {
  const stride = rowStride(columns);
  const out = new Uint8Array(stride * rows);
  let decoder: CCITTFaxDecoder;
  try {
    decoder = new CCITTFaxDecoder(byteSource(data), {
      K: 0,
      EndOfLine: false,
      EncodedByteAlign: false,
      Columns: columns,
      Rows: rows,
      EndOfBlock: true,
      BlackIs1: true,
      StartAtFirstBit: true,
    });
  } catch (error) {
    if (error instanceof CcittFaxError) throw dwfErrors.invalidImage(format, error.message);
    throw error;
  }
  for (let row = 0; row < rows; row += 1) {
    if (!decoder.hasBits()) throw dwfErrors.invalidImage(format, `Group 3X data ends after ${row} of ${rows} rasters`);
    const target = out.subarray(row * stride, (row + 1) * stride);
    const method = decoder.readBits(2);
    if (method === METHOD_RUNS || method === METHOD_RUNS_XOR_PREVIOUS) {
      const last = decoder.readRunLengthRow();
      const ends = decoder.codingLine;
      for (let run = 1; run <= last; run += 2) setBits(target, ends[run - 1], Math.min(ends[run], columns));
      if (method === METHOD_RUNS_XOR_PREVIOUS && row > 0) {
        const previous = out.subarray((row - 1) * stride, row * stride);
        for (let index = 0; index < stride; index += 1) target[index] ^= previous[index];
      }
    } else if (method === METHOD_UNCOMPRESSED) {
      for (let column = 0; column < columns; column += 8) {
        const count = Math.min(8, columns - column);
        target[column >> 3] = decoder.readBits(count) << (8 - count);
      }
    } else {
      throw dwfErrors.invalidImage(format, `raster ${row} uses the reserved method 3`);
    }
  }
  return out;
}

class Tiff {
  private readonly view: DataView;

  constructor(
    private readonly data: Uint8Array,
    private readonly littleEndian: boolean
  ) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  private u16(offset: number): number | null {
    return offset >= 0 && offset + 2 <= this.data.length ? this.view.getUint16(offset, this.littleEndian) : null;
  }

  private u32(offset: number): number | null {
    return offset >= 0 && offset + 4 <= this.data.length ? this.view.getUint32(offset, this.littleEndian) : null;
  }

  /** The first image file directory as tag to values (BYTE, SHORT and LONG entries; other types are left out); null when the directory runs past the data. */
  tags(): Map<number, number[]> | null {
    const directory = this.u32(4);
    const count = directory === null ? null : this.u16(directory);
    if (directory === null || count === null || count > MAX_TIFF_ENTRIES) return null;
    const tags = new Map<number, number[]>();
    for (let index = 0; index < count; index += 1) {
      const entry = directory + 2 + 12 * index;
      const tag = this.u16(entry);
      const kind = this.u16(entry + 2);
      const values = this.u32(entry + 4);
      if (tag === null || kind === null || values === null) return null;
      const size = kind === 1 || kind === 2 || kind === 6 || kind === 7 ? 1 : kind === 3 || kind === 8 ? 2 : kind === 4 || kind === 9 ? 4 : 0;
      if (size === 0) continue;
      const base = size * values <= 4 ? entry + 8 : this.u32(entry + 8);
      if (base === null || base + size * values > this.data.length) return null;
      const row: number[] = new Array(values);
      for (let position = 0; position < values; position += 1) {
        const at = base + size * position;
        row[position] = size === 1 ? this.data[at] : size === 2 ? this.view.getUint16(at, this.littleEndian) : this.view.getUint32(at, this.littleEndian);
      }
      tags.set(tag, row);
    }
    return tags;
  }
}

const isTiff = (data: Uint8Array): boolean =>
  data.length >= 4 && ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0) || (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0 && data[3] === 0x2a));

/** The packed one-bit rows of a single-bit TIFF, strip by strip. */
function tiffBilevelRows(format: string, columns: number, rows: number, data: Uint8Array): Uint8Array {
  const tags = new Tiff(data, data[0] === 0x49).tags();
  if (tags === null) throw dwfErrors.invalidImage(format, 'TIFF directory is truncated');
  const first = (tag: number, fallback: number): number => tags.get(tag)?.[0] ?? fallback;
  const [tiffWidth, tiffHeight] = [first(TAG_WIDTH, 0), first(TAG_HEIGHT, 0)];
  if (tiffWidth !== columns || tiffHeight !== rows) {
    throw dwfErrors.invalidImage(format, `TIFF is ${tiffWidth}x${tiffHeight} pixels, the record says ${columns}x${rows}`);
  }
  if (first(TAG_BITS_PER_SAMPLE, 1) !== 1 || first(TAG_SAMPLES_PER_PIXEL, 1) !== 1) throw dwfErrors.unsupportedImage(format, 'only single-bit TIFF data is decoded');
  const compression = first(TAG_COMPRESSION, COMPRESSION_NONE);
  const reverseBits = first(TAG_FILL_ORDER, 1) === FILL_ORDER_LSB_FIRST;
  const offsets = tags.get(TAG_STRIP_OFFSETS) ?? [];
  // A single strip may leave its count out; it then runs to the end.
  const counts = tags.get(TAG_STRIP_BYTE_COUNTS) ?? (offsets.length === 1 ? [Math.max(0, data.length - offsets[0])] : []);
  if (offsets.length === 0 || offsets.length !== counts.length) throw dwfErrors.invalidImage(format, 'TIFF strips are not described');
  const rowsPerStrip = Math.min(Math.max(first(TAG_ROWS_PER_STRIP, rows), 1), rows);
  const stride = rowStride(columns);
  const out = new Uint8Array(stride * rows);
  let done = 0;
  for (let index = 0; index < offsets.length && done < rows; index += 1) {
    const stripRows = Math.min(rowsPerStrip, rows - done);
    const offset = offsets[index];
    const count = counts[index];
    if (offset + count > data.length) throw dwfErrors.invalidImage(format, 'TIFF strip lies outside the data');
    let strip = data.subarray(offset, offset + count);
    if (reverseBits) strip = strip.map(reverseByte);
    const at = done * stride;
    switch (compression) {
      case COMPRESSION_GROUP4:
        group4Rows(format, strip, columns, stripRows, out, at);
        break;
      case COMPRESSION_NONE:
        if (strip.length < stride * stripRows) throw dwfErrors.invalidImage(format, 'TIFF strip is shorter than its rows');
        out.set(strip.subarray(0, stride * stripRows), at);
        break;
      case COMPRESSION_GROUP3:
        group3Rows(format, strip, columns, stripRows, first(TAG_T4_OPTIONS, 0), out, at);
        break;
      default:
        throw dwfErrors.unsupportedImage(format, `TIFF compression ${compression} is not decoded`);
    }
    done += stripRows;
  }
  if (done !== rows) throw dwfErrors.invalidImage(format, `TIFF strips cover ${done} of ${rows} rows`);
  return out;
}

function reverseByte(byte: number): number {
  let value = byte;
  value = ((value & 0xf0) >> 4) | ((value & 0x0f) << 4);
  value = ((value & 0xcc) >> 2) | ((value & 0x33) << 2);
  return ((value & 0xaa) >> 1) | ((value & 0x55) << 1);
}

/**
 * The packed one-bit rows of a `group3x_mapped`, `group4` or `group4x_mapped` picture of `columns` x `rows` pixels (bit 0: colour map index 0, bit 1: index
 * 1). Throws a `DwfError` of kind `InvalidImage` for data that does not decode and `UnsupportedImage` for an encoding or a size it does not read.
 */
export function decodeFaxRows(format: FaxFormat, columns: number, rows: number, data: Uint8Array): Uint8Array {
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 1 || rows < 1) throw dwfErrors.invalidImage(format, 'image has no pixels');
  if (columns > CCITT_MAX_COLUMNS || columns * rows > W2D_MAX_FAX_PIXELS) {
    throw dwfErrors.unsupportedImage(format, `a picture of ${columns}x${rows} pixels is over the limit of ${W2D_MAX_FAX_PIXELS} pixels`);
  }
  if (isTiff(data)) return tiffBilevelRows(format, columns, rows, data);
  if (format === 'group3x_mapped') return group3xRows(format, data, columns, rows);
  const out = new Uint8Array(rowStride(columns) * rows);
  group4Rows(format, data, columns, rows, out, 0);
  return out;
}
