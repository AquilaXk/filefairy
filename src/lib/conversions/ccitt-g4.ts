/**
 * CCITT Group 4 (ITU-T T.6, two-dimensional) encoder for bitonal rasters.
 *
 * Written from the recommendation: each row is coded against the row above it (the reference line, an all-white
 * row for the first) with the pass, horizontal and vertical modes of T.6 clause 2.2, and runs use the white and
 * black terminating and make-up code tables of T.4 (Tables 2 and 3), which T.6 reuses. The strip ends with the
 * EOFB code (two EOL codes). The output is a PDF `/CCITTFaxDecode` stream with `/K -1`, `/BlackIs1 false`.
 * Uses 32-bit big-endian word XOR + `Math.clz32` transition scanning (`changingElements`).
 */

import {
  CCITT_BLACK_MAKEUP_BITS,
  CCITT_BLACK_TERMINATING_BITS,
  CCITT_EXTENDED_MAKEUP_BITS,
  CCITT_WHITE_MAKEUP_BITS,
  CCITT_WHITE_TERMINATING_BITS,
} from './ccitt-tables';

/** Bits in a byte, for the packed-raster arithmetic. */
const BITS_PER_BYTE = 8;
/** Longest run one make-up code covers; longer runs repeat this code (T.4 clause 4.1.3). */
const LONGEST_MAKEUP_RUN = 2560;
/** Make-up codes exist for multiples of this run length. */
const MAKEUP_STEP = 64;
/** First run length of the make-up codes shared by both colours. */
const FIRST_EXTENDED_MAKEUP_RUN = 1792;
/** Largest distance in pixels between a1 and b1 that vertical mode can code. */
const MAX_VERTICAL_OFFSET = 3;
/** Pixel value of white in a packed 1-bit gray raster (a clear bit is black, as in PNG and PDF DeviceGray). */
const WHITE_BYTE = 0xff;
/** A byte of eight black pixels. */
const BLACK_BYTE = 0x00;
/** Bit index mask within a byte. */
const BIT_INDEX_MASK = 7;
/** Bytes per row shift: eight pixels per byte. */
const BYTE_SHIFT = 3;
/** Bits of the accumulator that are flushed to the output at a time. */
const FLUSH_BITS = 8;

/** Thrown for a raster whose shape does not match the data given. */
export class CcittRasterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CcittRasterError';
  }
}

/** Packed T.4/T.6 bit code: `(length << 16) | bits`, where `length <= 13` fits cleanly in a 32-bit accumulator. */
function packCode(pattern: string): number {
  return (pattern.length << 16) | Number.parseInt(pattern, 2);
}

function packCodeTable(patterns: readonly string[]): Uint32Array {
  const table = new Uint32Array(patterns.length);
  for (let i = 0; i < patterns.length; i += 1) table[i] = packCode(patterns[i]);
  return table;
}

/** T.4 Table 2: terminating codes for white runs of 0 to 63. */
const WHITE_TERMINATING = packCodeTable(CCITT_WHITE_TERMINATING_BITS);

/** T.4 Table 2: terminating codes for black runs of 0 to 63. */
const BLACK_TERMINATING = packCodeTable(CCITT_BLACK_TERMINATING_BITS);

/** T.4 Table 3: make-up codes for white runs of 64, 128, ... 1728. */
const WHITE_MAKEUP = packCodeTable(CCITT_WHITE_MAKEUP_BITS);

/** T.4 Table 3: make-up codes for black runs of 64, 128, ... 1728. */
const BLACK_MAKEUP = packCodeTable(CCITT_BLACK_MAKEUP_BITS);

/** T.4 Table 3: make-up codes for runs of 1792, 1856, ... 2560, the same for both colours. */
const EXTENDED_MAKEUP = packCodeTable(CCITT_EXTENDED_MAKEUP_BITS);

const PASS_CODE = packCode('0001');
const HORIZONTAL_CODE = packCode('001');
/** Vertical mode codes for a1 - b1 of -3 to +3 (T.6 Table 1), indexed by offset + 3. */
const VERTICAL_CODES = packCodeTable(['0000010', '000010', '010', '1', '011', '000011', '0000011']);
/** Single 12-bit EOL code; EOFB (T.6 clause 2.4) emits this twice so 13-bit max width holds in BitSink. */
const EOL_CODE = packCode('000000000001');
const PACKED_BITS_MASK = 0xffff;
const PACKED_LENGTH_SHIFT = 16;
const FLUSH_THRESHOLD_BITS = 16;

/** Appends packed bit codes (`<= 13` bits each) through a 32-bit MSB accumulator, stopping past `maxBytes`. */
class BitSink {
  private bytes: Uint8Array;
  private used = 0;
  private accumulator = 0;
  private pending = 0;

  constructor(private readonly maxBytes: number) {
    this.bytes = new Uint8Array(Math.min(maxBytes, 4096));
  }

  /** False when `maxBytes` has been passed; the caller stops encoding. */
  get overflowed(): boolean {
    return this.used > this.maxBytes;
  }

  put(packed: number): void {
    const length = packed >>> PACKED_LENGTH_SHIFT;
    this.accumulator = (this.accumulator << length) | (packed & PACKED_BITS_MASK);
    this.pending += length;
    if (this.pending >= FLUSH_THRESHOLD_BITS) {
      this.pending -= FLUSH_THRESHOLD_BITS;
      this.pushByte((this.accumulator >>> (this.pending + FLUSH_BITS)) & 0xff);
      this.pushByte((this.accumulator >>> this.pending) & 0xff);
    }
  }

  private pushByte(byte: number): void {
    if (this.used >= this.maxBytes) {
      this.used = this.maxBytes + 1;
      return;
    }
    if (this.used === this.bytes.length) {
      const grown = new Uint8Array(Math.min(this.maxBytes, this.bytes.length * 2));
      grown.set(this.bytes);
      this.bytes = grown;
    }
    this.bytes[this.used++] = byte;
  }

  /** Pads the last byte with zero bits and returns the bytes, or null once `maxBytes` was passed. */
  finish(): Uint8Array | null {
    if (this.pending >= FLUSH_BITS) {
      this.pending -= FLUSH_BITS;
      this.pushByte((this.accumulator >>> this.pending) & 0xff);
    }
    if (this.pending > 0) {
      this.pushByte((this.accumulator << (FLUSH_BITS - this.pending)) & 0xff);
      this.pending = 0;
    }
    this.accumulator = 0;
    return this.overflowed ? null : this.bytes.subarray(0, this.used);
  }
}

/** Writes one run of `length` pixels of one colour: make-up codes, then the terminating code. */
function putRun(sink: BitSink, length: number, black: boolean): void {
  let remaining = length;
  while (remaining >= LONGEST_MAKEUP_RUN) {
    sink.put(EXTENDED_MAKEUP[EXTENDED_MAKEUP.length - 1]);
    remaining -= LONGEST_MAKEUP_RUN;
  }
  if (remaining >= MAKEUP_STEP) {
    const multiple = remaining >>> 6;
    if (remaining >= FIRST_EXTENDED_MAKEUP_RUN) {
      sink.put(EXTENDED_MAKEUP[multiple - (FIRST_EXTENDED_MAKEUP_RUN >>> 6)]);
    } else {
      sink.put((black ? BLACK_MAKEUP : WHITE_MAKEUP)[multiple - 1]);
    }
    remaining &= 63;
  }
  sink.put((black ? BLACK_TERMINATING : WHITE_TERMINATING)[remaining]);
}

const WORD_BITS = 32;
const WHITE_WORD = 0xffffffff;
const TOP_BIT = 0x80000000;

/**
 * Lists the changing elements of a row (T.6 clause 2.1): the position of each pixel whose colour differs from
 * the pixel before it, the pixel before the first being white (`prevBit = 1`). Returns how many were found; the
 * list ends with `width` sentinels so a lookup past the last change reads the end of the row.
 */
function changingElements(
  data: Uint8Array,
  view: DataView,
  rowByteOffset: number,
  width: number,
  out: Int32Array
): number {
  let count = 0;
  let prevBit = 1;
  let x = 0;
  while (x + WORD_BITS <= width) {
    const word = view.getUint32(rowByteOffset + (x >>> BYTE_SHIFT), false);
    if (word === (prevBit === 1 ? WHITE_WORD : 0)) {
      x += WORD_BITS;
      continue;
    }
    let diff = (word ^ (((word >>> 1) | (prevBit << 31)) >>> 0)) >>> 0;
    while (diff !== 0) {
      const lead = Math.clz32(diff);
      out[count++] = x + lead;
      diff = (diff ^ (TOP_BIT >>> lead)) >>> 0;
    }
    prevBit = word & 1;
    x += WORD_BITS;
  }
  let black = prevBit === 0;
  while (x < width) {
    if ((x & BIT_INDEX_MASK) === 0 && x + BITS_PER_BYTE <= width) {
      if (data[rowByteOffset + (x >>> BYTE_SHIFT)] === (black ? BLACK_BYTE : WHITE_BYTE)) {
        x += BITS_PER_BYTE;
        continue;
      }
    }
    const pixelIsBlack = ((data[rowByteOffset + (x >>> BYTE_SHIFT)] >> (BITS_PER_BYTE - 1 - (x & BIT_INDEX_MASK))) & 1) === 0;
    if (pixelIsBlack !== black) {
      out[count++] = x;
      black = pixelIsBlack;
    }
    x++;
  }
  out[count] = width;
  out[count + 1] = width;
  out[count + 2] = width;
  return count;
}

export interface BitonalRaster {
  readonly width: number;
  readonly height: number;
  /** Rows of `ceil(width / 8)` bytes, most significant bit first; a clear bit is a black pixel. */
  readonly data: Uint8Array;
}

/**
 * Encodes `raster` as one CCITT G4 strip, or returns null when the strip would be longer than `maxBytes` (the
 * caller then keeps the other encoding). Output memory never exceeds `maxBytes`.
 */
export function encodeCcittG4(raster: BitonalRaster, maxBytes: number): Uint8Array | null {
  const { width, height, data } = raster;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new CcittRasterError(`A CCITT raster needs a positive integer size, got ${width}x${height}`);
  }
  const rowBytes = Math.ceil(width / BITS_PER_BYTE);
  if (data.length !== rowBytes * height) {
    throw new CcittRasterError(`A ${width}x${height} bitonal raster is ${rowBytes * height} bytes, got ${data.length}`);
  }
  const sink = new BitSink(maxBytes);
  // Changing elements plus the three sentinels.
  let reference = new Int32Array(width + 3);
  let current = new Int32Array(width + 3);
  let referenceCount = 0;
  reference[0] = width;
  reference[1] = width;
  reference[2] = width;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let y = 0; y < height; y++) {
    const currentCount = changingElements(data, view, y * rowBytes, width, current);
    codeRow(sink, current, currentCount, reference, referenceCount, width);
    if (sink.overflowed) return null;
    [reference, current] = [current, reference];
    referenceCount = currentCount;
  }
  sink.put(EOL_CODE);
  sink.put(EOL_CODE);
  return sink.finish();
}

/** Codes one row against its reference line with the T.6 algorithm (clause 2.2). */
function codeRow(
  sink: BitSink,
  current: Int32Array,
  currentCount: number,
  reference: Int32Array,
  referenceCount: number,
  width: number
): void {
  let a0 = -1;
  let black = false;
  // Index of the first changing element to the right of a0, on each line. a0 only moves right, so both only advance.
  let currentIndex = 0;
  let referenceIndex = 0;
  while (a0 < width) {
    while (currentIndex < currentCount && current[currentIndex] <= a0) currentIndex++;
    while (referenceIndex < referenceCount && reference[referenceIndex] <= a0) referenceIndex++;
    // a1 is the next change on the coding line; b1 the first change on the reference line to the right of a0
    // that goes to the colour opposite a0's, which is every other element, even indexes being white to black.
    const a1 = current[currentIndex];
    let b1Index = referenceIndex;
    if (b1Index % 2 !== (black ? 1 : 0)) b1Index++;
    const b1 = b1Index < referenceCount ? reference[b1Index] : width;
    const b2 = b1Index + 1 < referenceCount ? reference[b1Index + 1] : width;
    const offset = a1 - b1;

    if (b2 < a1) {
      sink.put(PASS_CODE);
      a0 = b2;
    } else if (Math.abs(offset) <= MAX_VERTICAL_OFFSET) {
      sink.put(VERTICAL_CODES[offset + MAX_VERTICAL_OFFSET]);
      a0 = a1;
      black = !black;
    } else {
      const a2 = currentIndex + 1 < currentCount ? current[currentIndex + 1] : width;
      sink.put(HORIZONTAL_CODE);
      putRun(sink, a1 - Math.max(a0, 0), black);
      putRun(sink, a2 - a1, !black);
      a0 = a2;
    }
    if (sink.overflowed) return;
  }
}
