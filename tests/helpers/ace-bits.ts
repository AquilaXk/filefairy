/**
 * Writes ACE compressed bit streams for tests: the 32-bit little-endian word layout of the ACE bit stream (bits read
 * MSB first within each word), Huffman trees with up to three symbols of distinct code widths, and Golomb-Rice values.
 * The writer never decodes anything; the reader under test does.
 */

export const ACE_LZ77_MAIN_CODES = 284;
export const ACE_LZ77_LENGTH_CODES = 255;
export const ACE_SOUND_NUM_CODES = 289;
const ACE_TREE_UPPER_WIDTH = 4;
const ACE_TREE_WIDTH_WIDTHS = [1, 2, 3, 4, 0];

/** Writes bits into 32-bit words: word bytes are stored little-endian, the first bit written is bit 31. */
export class AceBitWriter {
  private readonly bits: number[] = [];

  writeBits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }

  finish(): Buffer {
    const words = Math.ceil(this.bits.length / 32);
    const out = Buffer.alloc(words * 4);
    for (let word = 0; word < words; word++) {
      let value = 0;
      for (let bit = 0; bit < 32; bit++) {
        const index = word * 32 + bit;
        value = ((value << 1) | (index < this.bits.length ? this.bits[index] : 0)) >>> 0;
      }
      out.writeUInt32LE(value, word * 4);
    }
    return out;
  }
}

/**
 * Writes the canonical code of a symbol whose code width is `width` in a tree whose used symbols have the distinct
 * widths 1..k: the shorter codes are 0, 10, 110 and 1110.
 */
export function writeAceCode(writer: AceBitWriter, width: number): void {
  writer.writeBits((1 << width) - 2, width);
}

/** Writes a Golomb-Rice value with the given parameter and its zero continuation bit (values below 2^rBits only). */
export function writeAceGolombRice(writer: AceBitWriter, value: number, rBits: number): void {
  if (value < 0 || value >= 1 << rBits) throw new Error('test ACE Golomb-Rice writer needs a value that fits rBits');
  if (rBits > 0) writer.writeBits(value, rBits);
  writer.writeBits(0, 1);
}

/**
 * Writes a Huffman tree whose width differences are `cumulativeWidths` (each a value 0..3 before `lowerWidth` is
 * added on the reader side), for `numCodes` format symbols. The width table uses the four direct symbols 0..3 with
 * widths 1..4 and upper width 4.
 */
export function writeAceCumulativeTree(
  writer: AceBitWriter,
  cumulativeWidths: readonly number[],
  numCodes: number,
  lowerWidth = 0
): void {
  if (cumulativeWidths.length < 1 || cumulativeWidths.length > numCodes + 1) {
    throw new Error('test ACE tree width count does not fit the format');
  }
  for (const value of cumulativeWidths) {
    if (value < 0 || value > ACE_TREE_UPPER_WIDTH - 1) throw new Error('test ACE tree width value is out of range');
  }
  writer.writeBits(cumulativeWidths.length - 1, 9);
  writer.writeBits(lowerWidth, 4);
  writer.writeBits(ACE_TREE_UPPER_WIDTH, 4);
  for (const width of ACE_TREE_WIDTH_WIDTHS) writer.writeBits(width, 3);
  let previous = 0;
  for (const target of cumulativeWidths) {
    const delta = (target - previous + ACE_TREE_UPPER_WIDTH) % ACE_TREE_UPPER_WIDTH;
    writeAceCode(writer, delta + 1);
    previous = target;
  }
}

/**
 * Writes a Huffman tree as `readHuffmanTree` reads it. Each entry is a `[symbol, width]` pair; the used symbols must
 * have the contiguous code widths 1..n (a single symbol has width 1).
 */
export function writeAceHuffmanTree(writer: AceBitWriter, entries: ReadonlyArray<readonly [number, number]>, numCodes: number): void {
  if (entries.length < 1 || entries.length > 3) throw new Error('test ACE tree writer supports one to three symbols');
  const widths = entries.map(([, width]) => width).sort((a, b) => a - b);
  if (widths.some((width, index) => width !== index + 1)) {
    throw new Error('test ACE tree writer needs the contiguous code widths 1..n');
  }
  const numWidths = Math.max(...entries.map(([symbol]) => symbol)) + 1;
  const targets = new Array<number>(numWidths).fill(0);
  for (const [symbol, width] of entries) targets[symbol] = width;
  writeAceCumulativeTree(writer, targets, numCodes);
}

/** Writes the LZ77 main tree, the length tree and the count of symbols the next block holds. */
export function writeAceLz77Header(
  writer: AceBitWriter,
  mainEntries: ReadonlyArray<readonly [number, number]>,
  symbolsToRead: number,
  lengthEntries: ReadonlyArray<readonly [number, number]> = [[0, 1]]
): void {
  writeAceHuffmanTree(writer, mainEntries, ACE_LZ77_MAIN_CODES);
  writeAceHuffmanTree(writer, lengthEntries, ACE_LZ77_LENGTH_CODES);
  writer.writeBits(symbolsToRead, 15);
}

/** Writes the trees for every SOUND model and the count of symbols the next chunk holds. */
export function writeAceSoundHeader(
  writer: AceBitWriter,
  trees: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  symbolsToRead: number
): void {
  for (const entries of trees) writeAceHuffmanTree(writer, entries, ACE_SOUND_NUM_CODES);
  writer.writeBits(symbolsToRead, 15);
}

/** Writes `bytes` as LZ77 literals, starting a fresh tree chunk whenever three distinct byte values would be exceeded. */
export function writeAceLiterals(writer: AceBitWriter, bytes: Uint8Array): void {
  let at = 0;
  while (at < bytes.length) {
    const order: number[] = [];
    let end = at;
    while (end < bytes.length) {
      const value = bytes[end];
      if (!order.includes(value)) {
        if (order.length === 3) break;
        order.push(value);
      }
      end++;
    }
    writeAceLz77Header(writer, order.map((symbol, index) => [symbol, index + 1] as const), end - at);
    const widthOf = (value: number): number => order.indexOf(value) + 1;
    for (let i = at; i < end; i++) writeAceCode(writer, widthOf(bytes[i]));
    at = end;
  }
}
