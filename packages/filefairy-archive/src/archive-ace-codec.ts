/**
 * ACE decompression engines (bitstream, Huffman trees, LZ77, blocked DELTA/EXE, SOUND and PIC modes), ported from
 * the BSD-2-Clause ACE archive reader whose licence notice follows. The port adds explicit bounds on every stream
 * read and decoder loop, typed corruption errors and the repository's dictionary and output size checks.
 *
 * Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
 * following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this list of conditions, and the following
 *    disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the
 *    following disclaimer in the documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
 * TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
 * THE AUTHOR BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING,
 * BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 *
 * Copyright (c) 2017-2026, Daniel Roethlisberger and contributors. All rights reserved.
 */
import { CorruptStreamError } from 'filefairy-internal';

export const ACE_METHOD_STORED = 0;
export const ACE_METHOD_LZ77 = 1;
export const ACE_METHOD_BLOCKED = 2;

const FILE_BLOCKSIZE = 131072;
const LZ77_MAX_CODE_WIDTH = 11;
const LZ77_MINDICBITS = 10;
const LZ77_MAXDICBITS = 22;
const LZ77_MINDICSIZE = 1 << LZ77_MINDICBITS;
const LZ77_MAXDICSIZE = 1 << LZ77_MAXDICBITS;
const LZ77_MAXDISTATLEN2 = 255;
const LZ77_MAXDISTATLEN3 = 8191;
const LZ77_TYPECODE = 260 + LZ77_MAXDICBITS + 1;
const LZ77_NUMMAINCODES = 260 + LZ77_MAXDICBITS + 2;
const LZ77_NUMLENCODES = 255;

const SOUND_RUNLENCODES = 32;
const SOUND_TYPECODE = 256 + SOUND_RUNLENCODES;
const SOUND_NUMCODES = SOUND_TYPECODE + 1;
const SOUND_MAX_CODE_WIDTH = 10;
const SOUND_NUMCHANNELS = [1, 2, 3, 3] as const;
const SOUND_USECHANNELS = [
  [0, 0, 0, 0],
  [0, 1, 0, 1],
  [0, 1, 0, 2],
  [1, 0, 2, 0],
] as const;

const MODE_LZ77 = 0;
const MODE_LZ77_DELTA = 1;
const MODE_LZ77_EXE = 2;
const MODE_SOUND_8 = 3;
const MODE_SOUND_16 = 4;
const MODE_SOUND_32A = 5;
const MODE_SOUND_32B = 6;
const MODE_PIC = 7;
const MAX_PIC_WIDTH = 16384;
const MAX_PIC_PLANES = 4;
const PIC_ERR_CONTEXTS = 365;
const PIC_ERR_COUNTERS = 4;

function malformed(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Invalid ACE archive: ${detail}`);
}

function unsignedByte(value: number): number {
  return value & 0xff;
}

function signedByte(value: number): number {
  return ((((value + 128) % 256) + 256) % 256) - 128;
}

function bitLength(value: number): number {
  return value <= 0 ? 0 : 32 - Math.clz32(value);
}

interface AceMode {
  mode: number;
  deltaDist?: number;
  deltaLen?: number;
  exeMode?: number;
}

class AceBitStream {
  private readonly totalBits: number;
  private readonly totalWords: number;
  private position = 0;
  private wordIndex = 0;
  private bitOffset = 0;
  private curWord = 0;
  private nextWord = 0;
  private steps = 0;

  constructor(private readonly data: Buffer, private readonly maxSteps: number) {
    if (data.length % 4 !== 0) throw malformed('compressed stream length is not a multiple of 4');
    this.totalBits = data.length * 8;
    this.totalWords = data.length >>> 2;
    this.curWord = this.totalWords > 0 ? this.loadWord(0) : 0;
    this.nextWord = this.totalWords > 1 ? this.loadWord(1) : 0;
  }

  private loadWord(index: number): number {
    const o = index << 2;
    const d = this.data;
    return (d[o]! | (d[o + 1]! << 8) | (d[o + 2]! << 16) | (d[o + 3]! << 24)) >>> 0;
  }

  step(): void {
    this.steps += 1;
    if (this.steps > this.maxSteps) throw malformed('decoder work limit exceeded');
  }

  peekBits(bits: number): number {
    if (bits < 0 || bits > 32) throw malformed('bit read width is out of range');
    if (bits === 0) return 0;
    if (this.position + bits > this.totalBits + 31) throw malformed('compressed stream is truncated');
    const shift = this.bitOffset;
    const top32 =
      shift === 0
        ? this.curWord
        : ((this.curWord << shift) | (this.nextWord >>> (32 - shift))) >>> 0;
    return top32 >>> (32 - bits);
  }

  skipBits(bits: number): void {
    if (bits < 0 || this.position + bits > this.totalBits) throw malformed('compressed stream is truncated');
    this.position += bits;
    let offset = this.bitOffset + bits;
    if (offset >= 32) {
      const advance = offset >>> 5;
      this.wordIndex += advance;
      offset &= 31;
      if (advance === 1) {
        this.curWord = this.nextWord;
        this.nextWord = this.wordIndex + 1 < this.totalWords ? this.loadWord(this.wordIndex + 1) : 0;
      } else {
        this.curWord = this.wordIndex < this.totalWords ? this.loadWord(this.wordIndex) : 0;
        this.nextWord = this.wordIndex + 1 < this.totalWords ? this.loadWord(this.wordIndex + 1) : 0;
      }
    }
    this.bitOffset = offset;
  }

  readBits(bits: number): number {
    const value = this.peekBits(bits);
    this.skipBits(bits);
    return value;
  }

  readGolombRice(rBits: number, signed: boolean): number {
    if (rBits < 0 || rBits > 30) throw malformed('Golomb-Rice parameter is out of range');
    let value = rBits === 0 ? 0 : this.readBits(rBits);
    while (this.readBits(1) === 1) {
      value += 1 << rBits;
      if (value > 0x7fffffff) throw malformed('Golomb-Rice value is out of range');
    }
    if (!signed) return value;
    return (value & 1) !== 0 ? -(value >> 1) - 1 : value >> 1;
  }

  readKnownWidthUint(bits: number): number {
    if (bits < 2) return bits;
    const width = bits - 1;
    return this.readBits(width) + (1 << width);
  }
}

function readMode(bs: AceBitStream): AceMode {
  const mode = bs.readBits(8);
  const parsed: AceMode = { mode };
  if (mode === MODE_LZ77_DELTA) {
    parsed.deltaDist = bs.readBits(8);
    parsed.deltaLen = bs.readBits(17);
  } else if (mode === MODE_LZ77_EXE) {
    parsed.exeMode = bs.readBits(8);
  }
  return parsed;
}

class HuffmanTree {
  constructor(
    readonly codes: Uint16Array,
    readonly widths: Uint8Array,
    readonly maxWidth: number
  ) {}

  readSymbol(bs: AceBitStream): number {
    const code = bs.peekBits(this.maxWidth);
    if (code >= this.codes.length) throw malformed('Huffman code is out of range');
    const symbol = this.codes[code]!;
    const width = this.widths[symbol];
    if (width === undefined || width <= 0) throw malformed('Huffman symbol has no code width');
    bs.skipBits(width);
    return symbol;
  }
}

function quicksortDescending(keys: number[], values: number[]): void {
  const swap = (list: number[], a: number, b: number): void => {
    const temporary = list[a]!;
    list[a] = list[b]!;
    list[b] = temporary;
  };
  const subrange = (left: number, right: number): void => {
    let newLeft = left;
    let newRight = right;
    const middle = keys[right]!;
    for (;;) {
      while (keys[newLeft]! > middle) newLeft += 1;
      while (keys[newRight]! < middle) newRight -= 1;
      if (newLeft <= newRight) {
        swap(keys, newLeft, newRight);
        swap(values, newLeft, newRight);
        newLeft += 1;
        newRight -= 1;
      }
      if (newLeft >= newRight) break;
    }
    if (left < newRight) {
      if (left < newRight - 1) {
        subrange(left, newRight);
      } else if (keys[left]! < keys[newRight]!) {
        swap(keys, left, newRight);
        swap(values, left, newRight);
      }
    }
    if (right > newLeft) {
      if (newLeft < right - 1) {
        subrange(newLeft, right);
      } else if (keys[newLeft]! < keys[right]!) {
        swap(keys, newLeft, right);
        swap(values, newLeft, right);
      }
    }
  };
  if (keys.length > 1) subrange(0, keys.length - 1);
}

function makeHuffmanTree(widths: number[], maxWidth: number): HuffmanTree {
  const sortedSymbols = Array.from({ length: widths.length }, (_, index) => index);
  const sortedWidths = widths.slice();
  quicksortDescending(sortedWidths, sortedSymbols);
  let used = 0;
  while (used < sortedWidths.length && sortedWidths[used] !== 0) used += 1;
  if (used < 2) {
    widths[sortedSymbols[0]!] = 1;
    if (used === 0) used += 1;
  }
  sortedSymbols.length = used;
  sortedWidths.length = used;
  const maxCodes = 1 << maxWidth;
  let totalCodes = 0;
  for (let position = used - 1; position >= 0; position--) {
    const width = sortedWidths[position]!;
    if (width > maxWidth) throw malformed('Huffman code width exceeds maximum');
    totalCodes += 1 << (maxWidth - width);
    if (totalCodes > maxCodes) throw malformed('Huffman code table is too large');
  }
  const codes = new Uint16Array(totalCodes);
  let cursor = 0;
  for (let position = used - 1; position >= 0; position--) {
    const symbol = sortedSymbols[position]!;
    const repeat = 1 << (maxWidth - sortedWidths[position]!);
    codes.fill(symbol, cursor, cursor + repeat);
    cursor += repeat;
  }
  return new HuffmanTree(codes, Uint8Array.from(widths), maxWidth);
}

function readHuffmanTree(bs: AceBitStream, maxWidth: number, numCodes: number): HuffmanTree {
  const declaredWidths = bs.readBits(9) + 1;
  const numWidths = Math.min(declaredWidths, numCodes + 1);
  const lowerWidth = bs.readBits(4);
  const upperWidth = bs.readBits(4);
  const widthWidths: number[] = [];
  for (let i = 0; i <= upperWidth; i++) widthWidths.push(bs.readBits(3));
  const widthTree = makeHuffmanTree(widthWidths, 7);
  const widths: number[] = [];
  while (widths.length < numWidths) {
    bs.step();
    const symbol = widthTree.readSymbol(bs);
    if (symbol < upperWidth) {
      widths.push(symbol);
    } else {
      const length = Math.min(bs.readBits(4) + 4, numWidths - widths.length);
      for (let i = 0; i < length; i++) widths.push(0);
    }
  }
  if (upperWidth > 0) {
    for (let i = 1; i < widths.length; i++) widths[i] = (widths[i]! + widths[i - 1]!) % upperWidth;
  }
  for (let i = 0; i < widths.length; i++) {
    if (widths[i]! > 0) widths[i] = widths[i]! + lowerWidth;
  }
  return makeHuffmanTree(widths, maxWidth);
}

export function decompressAceComment(compressed: Buffer): Buffer {
  const bs = new AceBitStream(compressed, Number.MAX_SAFE_INTEGER);
  const wanted = bs.readBits(15);
  const tree = readHuffmanTree(bs, LZ77_MAX_CODE_WIDTH, LZ77_NUMMAINCODES);
  const comment: number[] = [];
  const history = new Uint32Array(511);
  while (comment.length < wanted) {
    let sourcePosition = 0;
    if (comment.length > 1) {
      const key = comment[comment.length - 1]! + comment[comment.length - 2]!;
      sourcePosition = history[key]!;
      history[key] = comment.length;
    }
    const code = tree.readSymbol(bs);
    if (code < 256) {
      comment.push(code);
    } else {
      const count = code - 256 + 2;
      if (sourcePosition + count > comment.length) throw malformed('comment back-reference is out of range');
      for (let i = 0; i < count; i++) comment.push(comment[sourcePosition + i]!);
      if (comment.length > wanted + 28) throw malformed('comment expands past its declared size');
    }
  }
  return Buffer.from(comment);
}

class Lz77Dictionary {
  private data: Buffer = Buffer.alloc(LZ77_MINDICSIZE);
  private length = 0;
  private dictionarySize = LZ77_MINDICSIZE;

  constructor(private readonly maxSize: number) {}

  setSize(dictionarySize: number): void {
    this.dictionarySize = Math.min(Math.max(dictionarySize, this.dictionarySize), this.maxSize);
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.data.length) return;
    let capacity = Math.max(this.data.length * 2, LZ77_MINDICSIZE);
    while (capacity < needed) capacity *= 2;
    const next = Buffer.allocUnsafe(capacity);
    this.data.copy(next, 0, 0, this.length);
    this.data = next;
  }

  private truncate(): void {
    if (this.length <= 8 * this.dictionarySize) return;
    const next = Buffer.from(this.data.subarray(this.length - this.dictionarySize, this.length));
    this.data = next;
    this.length = this.dictionarySize;
  }

  appendByte(byte: number): void {
    this.ensure(1);
    this.data[this.length++] = byte;
  }

  extend(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.ensure(bytes.length);
    bytes.copy(this.data, this.length);
    this.length += bytes.length;
  }

  copy(distance: number, count: number): void {
    if (distance <= 0) throw malformed('LZ77 copy distance is zero');
    const source = this.length - distance;
    if (source < 0) throw malformed('LZ77 copy source is out of bounds');
    this.ensure(count);
    if (distance >= count) {
      this.data.copy(this.data, this.length, source, source + count);
      this.length += count;
      return;
    }
    for (let i = 0; i < count; i++) this.data[this.length++] = this.data[source + i]!;
  }

  copyIn(bytes: Buffer): void {
    this.extend(bytes);
    this.truncate();
  }

  copyOut(count: number): Buffer {
    if (count < 0 || count > this.length) throw malformed('LZ77 output is larger than its dictionary');
    const chunk = count === 0 ? Buffer.alloc(0) : Buffer.from(this.data.subarray(this.length - count, this.length));
    this.truncate();
    return chunk;
  }
}

class Lz77DistanceHistory {
  private d0 = 0;
  private d1 = 0;
  private d2 = 0;
  private d3 = 0;

  append(distance: number): void {
    this.d0 = this.d1;
    this.d1 = this.d2;
    this.d2 = this.d3;
    this.d3 = distance;
  }

  retrieve(offset: number): number {
    if (offset === 0) return this.d3;
    if (offset === 1) {
      const dist = this.d2;
      this.d2 = this.d3;
      this.d3 = dist;
      return dist;
    }
    if (offset === 2) {
      const dist = this.d1;
      this.d1 = this.d2;
      this.d2 = this.d3;
      this.d3 = dist;
      return dist;
    }
    const dist = this.d0;
    this.d0 = this.d1;
    this.d1 = this.d2;
    this.d2 = this.d3;
    this.d3 = dist;
    return dist;
  }
}

class Lz77SymbolReader {
  private mainTree: HuffmanTree | null = null;
  private lengthTree: HuffmanTree | null = null;
  private symbolsToRead = 0;

  private readTrees(bs: AceBitStream): void {
    this.mainTree = readHuffmanTree(bs, LZ77_MAX_CODE_WIDTH, LZ77_NUMMAINCODES);
    this.lengthTree = readHuffmanTree(bs, LZ77_MAX_CODE_WIDTH, LZ77_NUMLENCODES);
    this.symbolsToRead = bs.readBits(15);
  }

  readMainSymbol(bs: AceBitStream): number {
    if (this.symbolsToRead === 0) this.readTrees(bs);
    this.symbolsToRead -= 1;
    if (this.mainTree === null) throw malformed('LZ77 main tree is missing');
    return this.mainTree.readSymbol(bs);
  }

  readLengthSymbol(bs: AceBitStream): number {
    if (this.lengthTree === null) throw malformed('LZ77 length tree is missing');
    return this.lengthTree.readSymbol(bs);
  }
}

class Lz77Engine {
  private readonly dictionary = new Lz77Dictionary(LZ77_MAXDICSIZE);
  private symbolReader = new Lz77SymbolReader();
  private distanceHistory = new Lz77DistanceHistory();

  setDictionarySize(dictionarySize: number): void {
    this.dictionary.setSize(dictionarySize);
  }

  reinit(): void {
    this.symbolReader = new Lz77SymbolReader();
    this.distanceHistory = new Lz77DistanceHistory();
  }

  register(bytes: Buffer): void {
    this.dictionary.copyIn(bytes);
  }

  read(bs: AceBitStream, wanted: number): { chunk: Buffer; nextMode: AceMode | null } {
    if (wanted <= 0) throw malformed('LZ77 read size is not positive');
    let produced = 0;
    let nextMode: AceMode | null = null;
    while (produced < wanted) {
      bs.step();
      const symbol = this.symbolReader.readMainSymbol(bs);
      if (symbol <= 255) {
        this.dictionary.appendByte(symbol);
        produced += 1;
      } else if (symbol < LZ77_TYPECODE) {
        let copyDistance: number;
        let copyLength: number;
        if (symbol <= 259) {
          copyLength = this.symbolReader.readLengthSymbol(bs);
          const offset = symbol & 0x03;
          copyDistance = this.distanceHistory.retrieve(offset);
          copyLength += offset > 1 ? 3 : 2;
        } else {
          copyDistance = bs.readKnownWidthUint(symbol - 260);
          copyLength = this.symbolReader.readLengthSymbol(bs);
          this.distanceHistory.append(copyDistance);
          if (copyDistance <= LZ77_MAXDISTATLEN2) copyLength += 2;
          else if (copyDistance <= LZ77_MAXDISTATLEN3) copyLength += 3;
          else copyLength += 4;
        }
        copyDistance += 1;
        if (produced + copyLength > wanted) throw malformed('LZ77 copy exceeds its output bound');
        this.dictionary.copy(copyDistance, copyLength);
        produced += copyLength;
      } else if (symbol === LZ77_TYPECODE) {
        nextMode = readMode(bs);
        break;
      } else {
        throw malformed('LZ77 symbol is out of range');
      }
    }
    return { chunk: this.dictionary.copyOut(produced), nextMode };
  }
}

const SOUND_QUANTIZER = /* @__PURE__ */ (() => {
  const table = new Uint8Array(256);
  for (let i = 1; i <= 128; i++) {
    const width = bitLength(i);
    table[i] = width;
    table[256 - i] = width;
  }
  return table;
})();

class SoundSymbolReader {
  private readonly trees: Array<HuffmanTree | null>;
  private symbolsToRead = 0;

  constructor(private readonly numModels: number) {
    this.trees = new Array<HuffmanTree | null>(numModels).fill(null);
  }

  private readTrees(bs: AceBitStream): void {
    for (let i = 0; i < this.numModels; i++) {
      this.trees[i] = readHuffmanTree(bs, SOUND_MAX_CODE_WIDTH, SOUND_NUMCODES);
    }
    this.symbolsToRead = bs.readBits(15);
  }

  readSymbol(bs: AceBitStream, model: number): number {
    if (this.symbolsToRead === 0) this.readTrees(bs);
    this.symbolsToRead -= 1;
    const tree = this.trees[model];
    if (tree === null || tree === undefined) throw malformed('SOUND Huffman tree is missing');
    return tree.readSymbol(bs);
  }
}

class SoundChannel {
  private readonly predDifCount = [0, 0];
  private readonly lastPredDifCount = [0, 0];
  private readonly rarDifCount = [0, 0, 0, 0];
  private readonly rarCoeff = [0, 0, 0, 0];
  private readonly rarDif = new Array<number>(9).fill(0);
  private byteCount = 0;
  private lastSample = 0;
  private lastDelta = 0;
  private adaptModelCount = 0;
  private adaptModelUse = 0;
  private getState = 0;
  private getCode = 0;

  constructor(private readonly symbolReader: SoundSymbolReader, private readonly channelIndex: number) {}

  private getSymbol(bs: AceBitStream): number {
    let model = this.getState << 1;
    if (model === 0) model += this.adaptModelUse;
    model += this.channelIndex * 3;
    return this.symbolReader.readSymbol(bs, model);
  }

  get(bs: AceBitStream): number | AceMode {
    bs.step();
    if (this.getState !== 2) {
      this.getCode = this.getSymbol(bs);
      if (this.getCode === SOUND_TYPECODE) return readMode(bs);
    }
    let value = 0;
    if (this.getState === 0) {
      if (this.getCode >= SOUND_RUNLENCODES) {
        value = this.getCode - SOUND_RUNLENCODES;
        this.adaptModelCount = ((this.adaptModelCount * 7) >> 3) + value;
        this.adaptModelUse = this.adaptModelCount > 40 ? 1 : 0;
      } else {
        this.getState = 2;
      }
    } else if (this.getState === 1) {
      value = this.getCode;
      this.getState = 0;
    }
    if (this.getState === 2) {
      if (this.getCode === 0) this.getState = 1;
      else this.getCode -= 1;
      value = 0;
    }
    return (value & 1) !== 0 ? 255 - (value >> 1) : value >> 1;
  }

  predict(): number {
    return this.predDifCount[0]! > this.predDifCount[1]! ? this.lastSample : this.getPredictedSample();
  }

  private getPredictedSample(): number {
    const value =
      (8 * this.lastSample +
        this.rarCoeff[0]! * this.rarDifCount[0]! +
        this.rarCoeff[1]! * this.rarDifCount[1]! +
        this.rarCoeff[2]! * this.rarDifCount[2]! +
        this.rarCoeff[3]! * this.rarDifCount[3]!) >>
      3;
    return unsignedByte(value);
  }

  private adjustCoefficients(byteCount: number): void {
    if ((byteCount & 0x1f) !== 0) return;
    let minimum = 0xffff;
    let minimumPosition = 8;
    for (let i = 8; i >= 0; i--) {
      if (this.rarDif[i]! <= minimum) {
        minimum = this.rarDif[i]!;
        minimumPosition = i;
      }
      this.rarDif[i] = 0;
    }
    if (minimumPosition !== 8) {
      const index = minimumPosition >> 1;
      if ((minimumPosition & 1) === 0) {
        if (this.rarCoeff[index]! >= -16) this.rarCoeff[index] = this.rarCoeff[index]! - 1;
      } else if (this.rarCoeff[index]! <= 16) {
        this.rarCoeff[index] = this.rarCoeff[index]! + 1;
      }
    }
    if ((byteCount & 0xff) === 0) {
      for (let i = 0; i < 2; i++) {
        this.predDifCount[i] = this.predDifCount[i]! - this.lastPredDifCount[i]!;
        this.lastPredDifCount[i] = this.predDifCount[i]!;
      }
    }
  }

  adjust(sample: number): void {
    this.byteCount += 1;
    const predicted = this.getPredictedSample();
    const predictionDifference = signedByte(predicted - sample) << 3;
    this.rarDif[0] = this.rarDif[0]! + Math.abs(predictionDifference - this.rarDifCount[0]!);
    this.rarDif[1] = this.rarDif[1]! + Math.abs(predictionDifference + this.rarDifCount[0]!);
    this.rarDif[2] = this.rarDif[2]! + Math.abs(predictionDifference - this.rarDifCount[1]!);
    this.rarDif[3] = this.rarDif[3]! + Math.abs(predictionDifference + this.rarDifCount[1]!);
    this.rarDif[4] = this.rarDif[4]! + Math.abs(predictionDifference - this.rarDifCount[2]!);
    this.rarDif[5] = this.rarDif[5]! + Math.abs(predictionDifference + this.rarDifCount[2]!);
    this.rarDif[6] = this.rarDif[6]! + Math.abs(predictionDifference - this.rarDifCount[3]!);
    this.rarDif[7] = this.rarDif[7]! + Math.abs(predictionDifference + this.rarDifCount[3]!);
    this.rarDif[8] = this.rarDif[8]! + Math.abs(predictionDifference);
    this.lastDelta = signedByte(sample - this.lastSample);
    this.predDifCount[0] = this.predDifCount[0]! + SOUND_QUANTIZER[(predictionDifference >> 3) & 0xff]!;
    this.predDifCount[1] = this.predDifCount[1]! + SOUND_QUANTIZER[(this.lastSample - sample) & 0xff]!;
    this.lastSample = sample;
    this.adjustCoefficients(this.byteCount);
    this.rarDifCount[3] = this.rarDifCount[2]!;
    this.rarDifCount[2] = this.rarDifCount[1]!;
    this.rarDifCount[1] = this.lastDelta - this.rarDifCount[0]!;
    this.rarDifCount[0] = this.lastDelta;
  }
}

class SoundEngine {
  private modeIndex = -1;
  private channels: SoundChannel[] = [];

  reinit(mode: number): void {
    this.modeIndex = mode - MODE_SOUND_8;
    if (this.modeIndex < 0 || this.modeIndex >= SOUND_NUMCHANNELS.length) {
      throw malformed('unknown SOUND mode');
    }
    const numChannels = SOUND_NUMCHANNELS[this.modeIndex]!;
    const reader = new SoundSymbolReader(numChannels * 3);
    this.channels = Array.from({ length: numChannels }, (_, index) => new SoundChannel(reader, index));
  }

  read(bs: AceBitStream, wanted: number): { chunk: Buffer; nextMode: AceMode | null } {
    if (this.modeIndex < 0 || this.channels.length === 0) throw malformed('SOUND stream starts without a mode header');
    const output = Buffer.allocUnsafe(wanted & 0xfffffffc);
    let written = 0;
    let nextMode: AceMode | null = null;
    const use = SOUND_USECHANNELS[this.modeIndex]!;
    for (let i = 0; i < output.length; i++) {
      const channel = this.channels[use[i % 4]!]!;
      const value = channel.get(bs);
      if (typeof value !== 'number') {
        nextMode = value;
        break;
      }
      const sample = unsignedByte(value + channel.predict());
      output[written++] = sample;
      channel.adjust(signedByte(sample));
    }
    return { chunk: output.subarray(0, written), nextMode };
  }
}

const PIC_DIF_BIT_WIDTH = /* @__PURE__ */ (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 128; i++) table[i] = bitLength(2 * i);
  for (let i = -128; i < 0; i++) table[i + 256] = bitLength(-2 * i - 1);
  return table;
})();

const PIC_QUANTIZER = /* @__PURE__ */ (() => {
  const table: number[] = [];
  const append = (from: number, to: number, value: number): void => {
    for (let i = from; i < to; i++) table.push(value);
  };
  append(-255, -20, -4);
  append(-20, -6, -3);
  append(-6, -2, -2);
  append(-2, 0, -1);
  table.push(0);
  append(1, 3, 1);
  append(3, 7, 2);
  append(7, 21, 3);
  append(21, 256, 4);
  return table;
})();

const PIC_QUANTIZER_9 = PIC_QUANTIZER.map((value) => value * 9);
const PIC_QUANTIZER_81 = PIC_QUANTIZER.map((value) => value * 81);

interface PicErrorContext {
  usedCounter: number;
  predictorNumber: number;
  averageCounter: number;
  errorCounters: number[];
}

class PicErrorModel {
  readonly contexts: PicErrorContext[] = Array.from({ length: PIC_ERR_CONTEXTS }, () => ({
    usedCounter: 0,
    predictorNumber: 0,
    averageCounter: 4,
    errorCounters: new Array<number>(PIC_ERR_COUNTERS).fill(0),
  }));
}

class PicPixelDecoder {
  protected pixelA: number;
  protected pixelB: number;
  protected pixelC: number;
  protected pixelX: number;
  protected pixelD = 0;

  constructor(pixel: number) {
    this.pixelA = pixel;
    this.pixelB = pixel;
    this.pixelC = pixel;
    this.pixelX = pixel;
  }

  static readFrom(bs: AceBitStream): PicPixelDecoder {
    const kind = bs.readBits(2);
    if (kind === 0) return new PicPixelDecoder0();
    if (kind === 1) return new PicPixelDecoder1();
    if (kind === 2) return new PicPixelDecoder2();
    throw malformed('unknown PIC pixel decoder');
  }

  shiftPixels(): void {
    this.pixelC = this.pixelA;
    this.pixelA = this.pixelD;
    this.pixelB = this.pixelX;
  }

  getContext(): number {
    const value =
      PIC_QUANTIZER_81[255 + this.pixelD - this.pixelA]! +
      PIC_QUANTIZER_9[255 + this.pixelA - this.pixelC]! +
      PIC_QUANTIZER[255 + this.pixelC - this.pixelB]!;
    return Math.abs(value);
  }

  protected predict(usePredictor: number): number {
    if (usePredictor === 0) return this.pixelA;
    if (usePredictor === 1) return this.pixelB;
    if (usePredictor === 2) return (this.pixelA + this.pixelB) >> 1;
    if (usePredictor === 3) return unsignedByte(this.pixelA + this.pixelB - this.pixelC);
    throw malformed('unknown PIC predictor');
  }

  updatePixelX(bs: AceBitStream, context: PicErrorContext): void {
    bs.step();
    context.usedCounter += 1;
    const average = Math.trunc(context.averageCounter / context.usedCounter);
    const epsilon = bs.readGolombRice(bitLength(average), true);
    const predicted = this.predict(context.predictorNumber);
    this.pixelX = unsignedByte(predicted + epsilon);
    context.averageCounter += Math.abs(epsilon);
    if (context.usedCounter === 128) {
      context.usedCounter >>= 1;
      context.averageCounter >>= 1;
    }
    let bestPredictor = 0;
    for (let i = 0; i < context.errorCounters.length; i++) {
      const difference = (this.pixelX - this.predict(i)) & 0xff;
      context.errorCounters[i] = context.errorCounters[i]! + PIC_DIF_BIT_WIDTH[difference]!;
      if (i === 0 || context.errorCounters[i]! < context.errorCounters[bestPredictor]!) bestPredictor = i;
    }
    context.predictorNumber = bestPredictor;
    if (context.errorCounters.some((value) => value > 0x7f)) {
      for (let i = 0; i < context.errorCounters.length; i++) context.errorCounters[i] = context.errorCounters[i]! >> 1;
    }
  }

  updatePixelD(thisPlaneD: number, referencePlaneD: number): void {
    this.pixelD = thisPlaneD;
  }

  produce(referencePixel: number): number {
    return this.pixelX;
  }
}

class PicPixelDecoder0 extends PicPixelDecoder {
  constructor() {
    super(0);
  }
}

class PicPixelDecoder1 extends PicPixelDecoder {
  constructor() {
    super(128);
  }

  override updatePixelD(thisPlaneD: number, referencePlaneD: number): void {
    this.pixelD = unsignedByte(128 + thisPlaneD - referencePlaneD);
  }

  override produce(referencePixel: number): number {
    return unsignedByte(this.pixelX + referencePixel - 128);
  }
}

class PicPixelDecoder2 extends PicPixelDecoder {
  constructor() {
    super(128);
  }

  override updatePixelD(thisPlaneD: number, referencePlaneD: number): void {
    this.pixelD = unsignedByte(128 + thisPlaneD - ((referencePlaneD * 11) >> 4));
  }

  override produce(referencePixel: number): number {
    return unsignedByte(this.pixelX + ((referencePixel * 11) >> 4) - 128);
  }
}

class PicEngine {
  private width = 0;
  private planes = 0;
  private errorModelPlane0 = new PicErrorModel();
  private errorModelPlane1 = new PicErrorModel();
  private previousRow = new Uint8Array(0);
  private leftover = new Uint8Array(0);

  reinit(bs: AceBitStream): void {
    this.width = bs.readGolombRice(12, false);
    this.planes = bs.readGolombRice(2, false);
    if (this.width <= 0 || this.width > MAX_PIC_WIDTH) throw malformed('PIC width is out of range');
    if (this.planes <= 0 || this.planes > MAX_PIC_PLANES) throw malformed('PIC plane count is out of range');
    this.errorModelPlane0 = new PicErrorModel();
    this.errorModelPlane1 = new PicErrorModel();
    this.previousRow = new Uint8Array(this.width + this.planes);
    this.leftover = new Uint8Array(0);
  }

  private previousAt(index: number): number {
    return index < 0 ? 0 : this.previousRow[index]!;
  }

  private readRow(bs: AceBitStream): Uint8Array {
    const row = new Uint8Array(this.width + this.planes);
    for (let plane = 0; plane < this.planes; plane++) {
      const errorModel = plane === 0 ? this.errorModelPlane0 : this.errorModelPlane1;
      const decoder = plane === 0 ? new PicPixelDecoder0() : PicPixelDecoder.readFrom(bs);
      decoder.updatePixelD(this.previousAt(plane), this.previousAt(plane - 1));
      for (let column = plane; column < this.width; column += this.planes) {
        decoder.shiftPixels();
        decoder.updatePixelD(this.previousAt(column + this.planes), this.previousAt(column + this.planes - 1));
        const context = errorModel.contexts[decoder.getContext()]!;
        decoder.updatePixelX(bs, context);
        const reference = column - 1 < 0 ? 0 : row[column - 1]!;
        row[column] = decoder.produce(reference);
      }
    }
    this.previousRow = row;
    return row.subarray(0, this.width);
  }

  read(bs: AceBitStream, wanted: number): { chunk: Buffer; nextMode: AceMode | null } {
    const output = Buffer.allocUnsafe(wanted);
    let outLen = 0;
    let nextMode: AceMode | null = null;
    if (this.leftover.length > 0) {
      const take = Math.min(wanted, this.leftover.length);
      output.set(this.leftover.subarray(0, take), 0);
      outLen = take;
      this.leftover = take < this.leftover.length ? this.leftover.slice(take) : new Uint8Array(0);
    }
    while (outLen < wanted) {
      bs.step();
      if (bs.readBits(1) === 0) {
        nextMode = readMode(bs);
        break;
      }
      const row = this.readRow(bs);
      const count = Math.min(wanted - outLen, row.length);
      output.set(row.subarray(0, count), outLen);
      outLen += count;
      if (count < row.length) this.leftover = row.slice(count);
    }
    return { chunk: outLen === wanted ? output : output.subarray(0, outLen), nextMode };
  }
}

class BlockedDecoder {
  private mode: AceMode = { mode: MODE_LZ77 };
  private nextMode: AceMode | null = null;
  private exeLeftover: Buffer = Buffer.alloc(0);
  private lastDelta = 0;

  constructor(
    private readonly lz77: Lz77Engine,
    private readonly sound: SoundEngine,
    private readonly pic: PicEngine,
    private readonly filesize: number,
    private readonly signal?: AbortSignal
  ) {}

  private enterNextMode(bs: AceBitStream): void {
    if (this.nextMode === null) return;
    const next = this.nextMode;
    if (this.mode.mode !== next.mode) {
      if (next.mode >= MODE_SOUND_8 && next.mode <= MODE_SOUND_32B) this.sound.reinit(next.mode);
      else if (next.mode === MODE_PIC) this.pic.reinit(bs);
    }
    this.mode = next;
    this.nextMode = null;
  }

  private decodeDelta(bs: AceBitStream): { chunk: Buffer; nextMode: AceMode | null } {
    const distance = this.mode.deltaDist ?? 0;
    const length = this.mode.deltaLen ?? 0;
    if (distance <= 0 || length <= 0) throw malformed('DELTA block has an invalid size');
    const delta = Buffer.allocUnsafe(length);
    let deltaLength = 0;
    let nextMode: AceMode | null = null;
    while (deltaLength < length) {
      this.signal?.throwIfAborted();
      const result = this.lz77.read(bs, length - deltaLength);
      if (result.chunk.length > 0) {
        const take = Math.min(result.chunk.length, length - deltaLength);
        result.chunk.copy(delta, deltaLength, 0, take);
        deltaLength += take;
      }
      if (result.nextMode !== null) {
        if (nextMode !== null) throw malformed('DELTA block clobbers a pending mode');
        nextMode = result.nextMode;
        if (deltaLength === 0) break;
      }
    }
    if (deltaLength === 0) return { chunk: Buffer.alloc(0), nextMode };
    for (let i = 0; i < deltaLength; i++) {
      const value = unsignedByte(delta[i]! + this.lastDelta);
      delta[i] = value;
      this.lastDelta = value;
    }
    const planeSize = Math.trunc(length / distance);
    if (planeSize === 0) throw malformed('DELTA distance exceeds its block length');
    const output = Buffer.allocUnsafe(length);
    let outputPosition = 0;
    for (let planePosition = 0; planePosition < planeSize; planePosition++) {
      for (let plane = 0; plane < length; plane += planeSize) {
        const source = plane + planePosition;
        if (source >= length) throw malformed('DELTA block layout is invalid');
        output[outputPosition++] = delta[source]!;
      }
    }
    return { chunk: output, nextMode };
  }

  private transformExe(input: Buffer, outputBase: number): { chunk: Buffer; leftover: Buffer } {
    let work = input;
    let brokeAt: number | null = null;
    let index = 0;
    while (index < work.length) {
      if (index + 4 >= work.length) {
        brokeAt = index;
        break;
      }
      const opcode = work[index]!;
      if (opcode === 0xe8) {
        const position = outputBase + index;
        if ((this.mode.exeMode ?? 1) === 0) {
          const value = (work[index + 1]! + (work[index + 2]! << 8) - position) & 0xffff;
          work[index + 1] = value & 0xff;
          work[index + 2] = (value >> 8) & 0xff;
          index += 3;
        } else {
          let value = (work[index + 1]! + (work[index + 2]! << 8) + (work[index + 3]! << 16) + work[index + 4]! * 0x1000000) >>> 0;
          value = (value - position) >>> 0;
          work[index + 1] = value & 0xff;
          work[index + 2] = (value >>> 8) & 0xff;
          work[index + 3] = (value >>> 16) & 0xff;
          work[index + 4] = (value >>> 24) & 0xff;
          index += 5;
        }
      } else if (opcode === 0xe9) {
        const position = outputBase + index;
        const value = (work[index + 1]! + (work[index + 2]! << 8) - position) & 0xffff;
        work[index + 1] = value & 0xff;
        work[index + 2] = (value >> 8) & 0xff;
        index += 3;
      } else {
        index += 1;
      }
    }
    if (brokeAt === null) return { chunk: work, leftover: Buffer.alloc(0) };
    let leftover = Buffer.alloc(0);
    for (let position = brokeAt + 1; position < work.length; position++) {
      if (work[position] === 0xe8 || work[position] === 0xe9) {
        leftover = Buffer.from(work.subarray(position));
        work = Buffer.from(work.subarray(0, position));
        break;
      }
    }
    return { chunk: work, leftover };
  }

  private decodeLz77(bs: AceBitStream, wanted: number, outputBase: number): { chunk: Buffer; nextMode: AceMode | null } {
    let pending = this.exeLeftover;
    this.exeLeftover = Buffer.alloc(0);
    if (pending.length >= wanted) throw malformed('EXE leftover exceeds the remaining output size');
    const result = this.lz77.read(bs, wanted - pending.length);
    let chunk: Buffer = pending.length === 0 ? result.chunk : Buffer.concat([pending, result.chunk]);
    if (this.mode.mode === MODE_LZ77_EXE) {
      const transformed = this.transformExe(chunk, outputBase);
      chunk = transformed.chunk;
      this.exeLeftover = transformed.leftover;
    }
    return { chunk, nextMode: result.nextMode };
  }

  decode(bs: AceBitStream): Buffer {
    const chunks: Buffer[] = [];
    let produced = 0;
    while (produced < this.filesize) {
      this.signal?.throwIfAborted();
      this.enterNextMode(bs);
      let block: { chunk: Buffer; nextMode: AceMode | null };
      if (this.mode.mode === MODE_LZ77_DELTA) {
        block = this.decodeDelta(bs);
      } else if (this.mode.mode === MODE_LZ77 || this.mode.mode === MODE_LZ77_EXE) {
        block = this.decodeLz77(bs, this.filesize - produced, produced);
      } else if (this.mode.mode >= MODE_SOUND_8 && this.mode.mode <= MODE_SOUND_32B) {
        block = this.sound.read(bs, this.filesize - produced);
        this.lz77.register(block.chunk);
      } else if (this.mode.mode === MODE_PIC) {
        block = this.pic.read(bs, this.filesize - produced);
        this.lz77.register(block.chunk);
      } else {
        throw malformed(`unknown compression mode ${this.mode.mode}`);
      }
      this.nextMode = block.nextMode;
      if (block.chunk.length === 0) {
        if (this.nextMode !== null) continue;
        throw malformed('blocked stream made no decoding progress');
      }
      produced += block.chunk.length;
      if (produced > this.filesize) throw malformed('blocked stream expands past its declared size');
      chunks.push(block.chunk);
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, produced);
  }
}

export class AceDecompressor {
  private readonly lz77 = new Lz77Engine();
  private readonly sound = new SoundEngine();
  private readonly pic = new PicEngine();

  private decompressStored(compressed: Buffer, filesize: number, dictionarySize: number, signal?: AbortSignal): Buffer {
    this.lz77.setDictionarySize(dictionarySize);
    const output = Buffer.allocUnsafe(filesize);
    let produced = 0;
    while (produced < filesize) {
      signal?.throwIfAborted();
      const wanted = Math.min(filesize - produced, FILE_BLOCKSIZE);
      if (produced + wanted > compressed.length) throw malformed('stored data is truncated');
      compressed.copy(output, produced, produced, produced + wanted);
      this.lz77.register(output.subarray(produced, produced + wanted));
      produced += wanted;
    }
    return output;
  }

  private decompressLz77(compressed: Buffer, filesize: number, dictionarySize: number, signal?: AbortSignal): Buffer {
    const maxSteps = Math.max(1_000_000, compressed.length * 32 + filesize * 4 + 4096);
    const bs = new AceBitStream(compressed, maxSteps);
    this.lz77.setDictionarySize(dictionarySize);
    this.lz77.reinit();
    const result = this.lz77.read(bs, filesize);
    if (result.nextMode !== null) throw malformed('ACE 1.0 LZ77 stream switches compression mode');
    if (result.chunk.length !== filesize) throw malformed('LZ77 stream decodes to an unexpected size');
    signal?.throwIfAborted();
    return result.chunk;
  }

  private decompressBlocked(compressed: Buffer, filesize: number, dictionarySize: number, signal?: AbortSignal): Buffer {
    const maxSteps = Math.max(1_000_000, compressed.length * 32 + filesize * 4 + 4096);
    const bs = new AceBitStream(compressed, maxSteps);
    this.lz77.setDictionarySize(dictionarySize);
    this.lz77.reinit();
    return new BlockedDecoder(this.lz77, this.sound, this.pic, filesize, signal).decode(bs);
  }

  decompress(method: number, compressed: Buffer, filesize: number, dictionarySize: number, signal?: AbortSignal): Buffer {
    if (filesize === 0) return Buffer.alloc(0);
    if (method === ACE_METHOD_STORED) return this.decompressStored(compressed, filesize, dictionarySize, signal);
    if (method === ACE_METHOD_LZ77) return this.decompressLz77(compressed, filesize, dictionarySize, signal);
    if (method === ACE_METHOD_BLOCKED) return this.decompressBlocked(compressed, filesize, dictionarySize, signal);
    throw malformed(`unknown compression method ${method}`);
  }
}
