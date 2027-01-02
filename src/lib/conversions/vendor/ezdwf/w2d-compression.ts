/*
 * Port of crates/ezdwf-core/src/w2d/compression.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * Decoders for W2D's zero-length compressed-data wrappers. The zlib preset dictionary is generated from the public WHIP/W2D format definition instead of
 * being stored as an opaque binary asset. The Rust `flate2` decoder becomes `zlib.inflateSync` with the same preset dictionary; the number of input bytes
 * the stream consumed is the engine's `bytesWritten`.
 */
import * as zlib from 'node:zlib';

export const EXPECTED_DICTIONARY_ADLER32 = 0x5cbc15b9;

export interface ExpandedBlock {
  bytes: Uint8Array;
  consumed: number;
}

/** Thrown with the text the Rust code returns as `Err(String)`. */
export class W2dExpandError extends Error {}

let cachedDictionary: Buffer | null = null;

function dictionary(): Buffer {
  cachedDictionary ??= Buffer.from(w2dZlibDictionary());
  return cachedDictionary;
}

function isInflateInfoResult(value: unknown): value is { buffer: Buffer; engine: zlib.Inflate } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'buffer' in value &&
    Buffer.isBuffer((value as { buffer?: unknown }).buffer) &&
    'engine' in value
  );
}

export function expandZlib(input: Uint8Array, limit: number): ExpandedBlock {
  const preset = dictionary();
  let result: { buffer: Buffer; engine: zlib.Inflate };
  try {
    const raw: unknown = zlib.inflateSync(input, { dictionary: preset, info: true, maxOutputLength: Math.max(limit, 1) });
    if (!isInflateInfoResult(raw)) throw new W2dExpandError('zlib inflateSync did not return info metadata');
    result = raw;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new W2dExpandError('expanded data exceeds configured limit');
    const message = (error as Error).message;
    if (/unexpected end of file/i.test(message)) throw new W2dExpandError('truncated zlib compressed data');
    if (/dictionary/i.test(message)) throw new W2dExpandError('zlib stream rejected the W2D preset dictionary');
    throw new W2dExpandError(`invalid zlib compressed data: ${message}`);
  }
  if (result.buffer.length > limit) throw new W2dExpandError('expanded data exceeds configured limit');
  return { bytes: result.buffer, consumed: result.engine.bytesWritten };
}

const HISTORY_LIMIT = 65_536;

/** A first-in first-out byte history with indexed reads, standing in for the Rust `VecDeque<u8>`. */
class ByteDeque {
  private store: Uint8Array;
  private head = 0;
  private count = 0;

  constructor(initial: Uint8Array | null) {
    this.store = new Uint8Array(Math.max(2 * HISTORY_LIMIT, (initial?.length ?? 0) * 2));
    if (initial) {
      this.store.set(initial, 0);
      this.count = initial.length;
    }
  }

  get length(): number {
    return this.count;
  }

  get(index: number): number | undefined {
    return index < this.count ? this.store[this.head + index] : undefined;
  }

  pushBack(byte: number): void {
    if (this.head + this.count === this.store.length) {
      this.store.copyWithin(0, this.head, this.head + this.count);
      this.head = 0;
    }
    this.store[this.head + this.count] = byte;
    this.count += 1;
  }

  popFront(): void {
    this.head += 1;
    this.count -= 1;
  }
}

export function expandLz(input: Uint8Array, decimalRevision: number, limit: number): ExpandedBlock {
  const history = new ByteDeque(decimalRevision >= 23 ? w2dLzHistory() : null);
  const output: number[] = [];
  const chunks: Uint8Array[] = [];
  let outputLength = 0;
  let position = 0;
  const flush = () => {
    if (output.length > 0) {
      chunks.push(Uint8Array.from(output));
      output.length = 0;
    }
  };
  const appendLimited = (bytes: Uint8Array) => {
    if (outputLength + bytes.length > limit) throw new W2dExpandError('expanded data exceeds configured limit');
    outputLength += bytes.length;
    for (const byte of bytes) output.push(byte);
    if (output.length >= 1 << 16) flush();
  };

  for (;;) {
    const code = input[position];
    if (code === undefined) throw new W2dExpandError('truncated LZ compressed data');
    position += 1;
    if (code === 0) {
      flush();
      return { bytes: concat(chunks, outputLength), consumed: position };
    }

    let literalCount = code & 0x0f;
    let compressedCount = code >> 4;
    if (literalCount === 15) {
      const extra = input[position];
      if (extra === undefined) throw new W2dExpandError('truncated extended LZ literal length');
      literalCount += extra;
      position += 1;
    }
    const literalEnd = position + literalCount;
    if (literalEnd > input.length) throw new W2dExpandError('truncated LZ literal run');
    const literals = input.subarray(position, literalEnd);
    appendLimited(literals);
    for (const byte of literals) {
      history.pushBack(byte);
      if (history.length > HISTORY_LIMIT) history.popFront();
    }
    position = literalEnd;

    if (compressedCount === 0) continue;
    compressedCount += 3;
    if (code >> 4 === 15) {
      const extra = input[position];
      if (extra === undefined) throw new W2dExpandError('truncated extended LZ compressed length');
      compressedCount += extra;
      position += 1;
    }
    if (position + 2 > input.length) throw new W2dExpandError('truncated LZ history offset');
    const encodedOffset = input[position] | (input[position + 1] << 8);
    position += 2;
    let historyOffset: number;
    if (decimalRevision >= 23) {
      historyOffset = history.length - (encodedOffset + 1);
      if (historyOffset < 0) throw new W2dExpandError('LZ history offset is outside the recall buffer');
    } else {
      historyOffset = encodedOffset;
    }
    for (let copied = 0; copied < compressedCount; copied += 1) {
      const byte = history.get(historyOffset);
      if (byte === undefined) throw new W2dExpandError('LZ copy exceeds the available recall buffer');
      appendLimited(Uint8Array.of(byte));
      history.pushBack(byte);
      historyOffset += 1;
      if (history.length > HISTORY_LIMIT) {
        history.popFront();
        historyOffset = Math.max(0, historyOffset - 1);
      }
    }
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const result = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    result.set(chunk, at);
    at += chunk.length;
  }
  return result;
}

function w2dLzHistory(): Uint8Array {
  const parts = [w2dZlibDictionary()];
  const white = legacyAciPalette(true);
  const black = legacyAciPalette(false);
  parts.push(white.subarray(1), black);
  return concat(parts, parts.reduce((sum, part) => sum + part.length, 0));
}

const WHITE_FIRST: number[][] = [
  [255, 255, 255],
  [0, 0, 255],
  [0, 255, 255],
  [0, 255, 0],
  [255, 255, 0],
  [255, 0, 0],
  [255, 0, 255],
  [0, 0, 0],
  [128, 128, 128],
  [192, 192, 192],
];
const BLACK_FIRST: number[][] = [
  [0, 0, 0],
  [0, 0, 255],
  [0, 255, 255],
  [0, 255, 0],
  [255, 255, 0],
  [255, 0, 0],
  [255, 0, 255],
  [255, 255, 255],
  [128, 128, 128],
  [192, 192, 192],
];
// Standard AutoCAD R13 ACI intensities. Columns correspond to the 0, 1/4, 1/2, 5/8, 3/4, 7/8, and full channel levels.
const WHITE_LEVELS: number[][] = [
  [0, 63, 127, 159, 191, 223, 255],
  [0, 41, 82, 103, 124, 145, 165],
  [0, 31, 63, 79, 95, 111, 127],
  [0, 19, 38, 47, 57, 66, 76],
  [0, 9, 19, 23, 28, 33, 38],
];
const BLACK_LEVELS: number[][] = [
  [0, 63, 127, 159, 191, 223, 255],
  [0, 51, 102, 127, 153, 178, 204],
  [0, 38, 76, 95, 114, 133, 153],
  [0, 31, 63, 79, 95, 111, 127],
  [0, 19, 38, 47, 57, 66, 76],
];

/** The legacy 256-colour AutoCAD palette as B, G, R, 255 bytes, first for a white background and then for a black one. */
export function legacyAciPalette(whiteBackground: boolean): Uint8Array {
  const first = whiteBackground ? WHITE_FIRST : BLACK_FIRST;
  const levels = whiteBackground ? WHITE_LEVELS : BLACK_LEVELS;
  const output: number[] = [];
  for (const color of first) output.push(color[0], color[1], color[2], 255);
  for (let hue = 0; hue < 24; hue += 1) {
    const sector = Math.floor(hue / 4);
    const remainder = hue % 4;
    for (const row of levels) {
      const lowIndex = remainder === 0 ? 0 : remainder === 1 ? 1 : remainder === 2 ? 2 : 4;
      const highIndex = 6;
      const low = row[lowIndex];
      const high = row[highIndex];
      const descending = remainder === 0 ? high : remainder === 1 ? row[4] : remainder === 2 ? row[2] : row[1];
      let red: number;
      let green: number;
      let blue: number;
      switch (sector) {
        case 0:
          [red, green, blue] = [high, low, 0];
          break;
        case 1:
          [red, green, blue] = [descending, high, 0];
          break;
        case 2:
          [red, green, blue] = [0, high, low];
          break;
        case 3:
          [red, green, blue] = [0, descending, high];
          break;
        case 4:
          [red, green, blue] = [low, 0, high];
          break;
        default:
          [red, green, blue] = [high, 0, descending];
          break;
      }
      output.push(blue, green, red, 255);

      const pastelIndex = remainder === 0 ? 2 : remainder === 1 ? 3 : remainder === 2 ? 4 : 5;
      const pastelLow = row[pastelIndex];
      const pastelDescending = remainder === 0 ? high : remainder === 1 ? row[5] : remainder === 2 ? row[4] : row[3];
      switch (sector) {
        case 0:
          [red, green, blue] = [high, pastelLow, row[2]];
          break;
        case 1:
          [red, green, blue] = [pastelDescending, high, row[2]];
          break;
        case 2:
          [red, green, blue] = [row[2], high, pastelLow];
          break;
        case 3:
          [red, green, blue] = [row[2], pastelDescending, high];
          break;
        case 4:
          [red, green, blue] = [pastelLow, row[2], high];
          break;
        default:
          [red, green, blue] = [high, row[2], pastelDescending];
          break;
      }
      output.push(blue, green, red, 255);
    }
  }
  const grays = whiteBackground ? [0, 45, 91, 137, 183, 179] : [51, 91, 132, 173, 214, 255];
  for (const gray of grays) output.push(gray, gray, gray, 255);
  return Uint8Array.from(output);
}

const DICTIONARY_TEXTS = [
  '(NamedView ',
  '(Author ',
  '(Background ',
  '(Bezier ',
  '(Bounds ',
  '(Clip ',
  '(Color ',
  '(ColorMap ',
  '(Comment ',
  '(Created ',
  '(Creator ',
  '(Description ',
  '(DrawingInfo ',
  ")(Embed 'image/vnd.dwg;' 'AutoCAD-r13' 'unknown.dwg' '')",
  '(View ',
  '(Gouraud ',
  '(Image ',
  '(Layer ',
  '(LineCap ',
  '(LineJoin ',
  '(LinePattern ',
  '(LineWeight ',
  '(Modified ',
  '(Projection ',
  '(Scale ',
  '(SourceCreated ',
  '(SourceFilename ',
  '(SourceModified ',
  '(Text ',
  "(URL 'http://www.com')",
  "'ftp://ftp.",
];

/** The zlib preset dictionary of W2D compressed-data wrappers (11,476 bytes, Adler-32 0x5CBC15B9). */
export function w2dZlibDictionary(): Uint8Array {
  const dictionary: number[] = [];
  const pushText = (text: string) => {
    for (let index = 0; index < text.length; index += 1) dictionary.push(text.charCodeAt(index));
  };
  pushText('(DashPattern (LineStyle (Copyright (Keywords (Viewport (CodePage ');
  appendBinaryColorMap(dictionary);
  for (const text of DICTIONARY_TEXTS) pushText(text);
  appendDecimalDeBruijn(dictionary);
  dictionary.push(0x7b, 0x04, 0x04, 0, 0, 1, 0, 0, 0xff);
  return Uint8Array.from(dictionary);
}

function appendBinaryColorMap(output: number[]): void {
  output.push(0x7b, 0x04, 0x04, 0, 0, 1, 0, 0);
  const levels = [0, 51, 102, 153, 204, 255];
  const grays = [0, 13, 26, 40, 53, 67, 80, 93, 107, 120, 134, 147, 161, 174, 187, 201, 214, 228, 241, 255];
  const first = [
    [0, 0, 0],
    [0, 0, 128],
    [0, 128, 0],
    [0, 128, 128],
    [128, 0, 0],
    [128, 0, 128],
    [128, 128, 0],
    [192, 192, 192],
    [192, 220, 192],
    [240, 202, 166],
  ];
  const last = [
    [240, 251, 255],
    [164, 160, 160],
    [128, 128, 128],
    [0, 0, 255],
    [0, 255, 0],
    [0, 255, 255],
    [255, 0, 0],
    [255, 0, 255],
    [255, 255, 0],
    [255, 255, 255],
  ];
  for (const rgb of first) output.push(rgb[0], rgb[1], rgb[2], 255);
  for (const blue of levels) for (const green of levels) for (const red of levels) output.push(red, green, blue, 255);
  for (const gray of grays) output.push(gray, gray, gray, 255);
  for (const rgb of last) output.push(rgb[0], rgb[1], rgb[2], 255);
}

function appendDecimalDeBruijn(output: number[]): void {
  const ALPHABET = 10;
  const ORDER = 4;
  const generate = (t: number, period: number, state: number[], sequence: number[]): void => {
    if (t > ORDER) {
      if (ORDER % period === 0) for (let index = 1; index <= period; index += 1) sequence.push(state[index]);
      return;
    }
    state[t] = state[t - period];
    generate(t + 1, period, state, sequence);
    for (let digit = state[t - period] + 1; digit < ALPHABET; digit += 1) {
      state[t] = digit;
      generate(t + 1, t, state, sequence);
    }
  };

  const state = new Array<number>(40).fill(0);
  const sequence: number[] = [];
  generate(1, 1, state, sequence);
  for (const digit of sequence) output.push(0x30 + digit);
  for (const digit of sequence.slice(0, 3)) output.push(0x30 + digit);
}

export function adler32(bytes: Uint8Array): number {
  const MODULUS = 65_521;
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % MODULUS;
    b = (b + a) % MODULUS;
  }
  return ((b << 16) | a) >>> 0;
}
