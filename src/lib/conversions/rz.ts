import { CorruptStreamError, DecompressionLimitError } from '../conversion-errors';
import { decompressBzip2 } from './bzip2-decode';

/**
 * RZ long-distance match stream (the format the `.rz` extension names), read in process.
 *
 * Layout: a 24-byte header (`RZIP`, major 2, minor 1, the original size as two 32-bit big-endian words, low word first, and
 * 10 unused bytes), then chunks. A chunk starts with two 13-byte stream sentinels (control stream at +0, literal stream at
 * +13). Every block header is 13 bytes: type (3 raw, 4 bzip2), compressed length u32 LE, uncompressed length u32 LE and the
 * next block's offset from the chunk start (0 ends the stream). The control stream holds records: type u8 (0 literal, any
 * other value a match), length u16 LE, and for a match a u32 LE offset back into the output already produced. A literal
 * record's bytes come from the literal stream; a match copies the earlier output at the current chunk position, so a
 * distance shorter than its length repeats the pattern. A type 0, length 0 record ends the chunk, followed by the chunk's
 * CRC-32.
 *
 * Fail closed: the header size is checked against the caller's limit before anything is decoded, every block header and
 * offset is bounds-checked, the block chains are walked once to reject loops and overlapping blocks, block lengths and
 * streams are bounded by what the declared output can use, the chunk checksum is verified, and the decoded size must equal
 * the header's. The chunk checksum is the reflected CRC-32 with a zero initial value and no final inversion (not the
 * conditioned value `zlib.crc32` returns).
 */

const MAGIC = Buffer.from('RZIP', 'latin1');
const HEADER_BYTES = 24;
const MAJOR_VERSION = 2;
const BLOCK_HEADER_BYTES = 13;
const SENTINEL_RELS = [0, 13] as const;
const FIRST_BLOCK_REL = 26;
const BLOCK_TYPE_RAW = 3;
const BLOCK_TYPE_BZIP2 = 4;
const RECORD_LITERAL = 0;
const U32_BYTES = 4;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value++) {
    let crc = value;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    table[value] = crc >>> 0;
  }
  return table;
})();

function rawCrc32(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return crc >>> 0;
}

function corrupt(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Corrupt RZ data: ${detail}`);
}

interface Block {
  /** Offset of the block header from the start of its chunk. */
  rel: number;
  /** Offset one past the block's data, from the start of its chunk. */
  endRel: number;
  type: number;
  uLen: number;
  /** Compressed bytes, or the raw bytes themselves for a raw block. */
  data: Buffer;
}

interface ChunkStreams {
  control: Block[];
  literals: Block[];
}

/** Reads a 13-byte block header; `what` names it in messages. */
function readBlockFields(input: Buffer, abs: number, what: string): { type: number; cLen: number; uLen: number; next: number } {
  if (abs + BLOCK_HEADER_BYTES > input.length) throw corrupt(`input ends inside ${what}`);
  return {
    type: input[abs],
    cLen: input.readUInt32LE(abs + 1),
    uLen: input.readUInt32LE(abs + 5),
    next: input.readUInt32LE(abs + 9),
  };
}

/** The sentinel of one stream: raw and empty, its `next` pointing at the first block (or 0 when the stream is empty). */
function readSentinel(input: Buffer, chunkBase: number, rel: number, what: string): number {
  const sentinel = readBlockFields(input, chunkBase + rel, `the ${what} stream sentinel`);
  if (sentinel.type !== BLOCK_TYPE_RAW || sentinel.cLen !== 0 || sentinel.uLen !== 0) {
    throw corrupt(`the ${what} stream sentinel is invalid`);
  }
  return sentinel.next;
}

/** Follows one stream's block chain, checking each header and data range and refusing loops. */
function collectBlocks(input: Buffer, chunkBase: number, firstRel: number, what: string): Block[] {
  const blocks: Block[] = [];
  const seen = new Set<number>();
  let rel = firstRel;
  while (rel !== 0) {
    const abs = chunkBase + rel;
    if (rel < FIRST_BLOCK_REL) throw corrupt(`the ${what} stream block points inside the chunk header`);
    if (seen.has(rel)) throw corrupt(`the ${what} stream block chain loops`);
    seen.add(rel);
    const header = readBlockFields(input, abs, `the ${what} stream block header`);
    if (header.type !== BLOCK_TYPE_RAW && header.type !== BLOCK_TYPE_BZIP2) {
      throw corrupt(`block type ${header.type} is not supported`);
    }
    if (header.type === BLOCK_TYPE_RAW && header.cLen !== header.uLen) {
      throw corrupt('a raw block has different compressed and uncompressed lengths');
    }
    const dataStart = abs + BLOCK_HEADER_BYTES;
    if (dataStart + header.cLen > input.length) throw corrupt('input ends inside a block');
    blocks.push({
      rel,
      endRel: rel + BLOCK_HEADER_BYTES + header.cLen,
      type: header.type,
      uLen: header.uLen,
      data: input.subarray(dataStart, dataStart + header.cLen),
    });
    rel = header.next;
  }
  return blocks;
}

/** Sums the uncompressed lengths of a stream, refusing a block or a total past the caller's limit. */
function assertStreamSizes(blocks: Block[], maxOutputBytes: number, streamLimit: number, what: string): number {
  let total = 0;
  for (const block of blocks) {
    if (block.uLen > maxOutputBytes) {
      throw new DecompressionLimitError(`Archive bomb detected: RZ output exceeds the limit of ${maxOutputBytes} bytes`);
    }
    total += block.uLen;
    if (!Number.isSafeInteger(total) || total > streamLimit) {
      throw corrupt(`the ${what} stream is larger than the declared output allows`);
    }
  }
  return total;
}

/** Decodes one block's bytes, verifying that a compressed block expands to exactly the length its header states. */
function decodeBlock(block: Block): Buffer {
  if (block.type === BLOCK_TYPE_RAW) return block.data;
  let decoded: Buffer;
  try {
    decoded = decompressBzip2(block.data, block.uLen);
  } catch (err) {
    if (err instanceof DecompressionLimitError) throw corrupt(`a compressed block expands past its stated length of ${block.uLen} bytes`);
    throw err;
  }
  if (decoded.length !== block.uLen) {
    throw corrupt(`a compressed block expands to ${decoded.length} bytes, not the stated ${block.uLen}`);
  }
  return decoded;
}

/** A byte cursor over the decoded blocks of one stream, decoding each block only when the cursor reaches it. */
class BlockCursor {
  private index = 0;
  private block: Buffer | null = null;
  private offset = 0;
  remaining: number;

  constructor(
    private readonly blocks: readonly Block[],
    totalBytes: number,
    private readonly what: string
  ) {
    this.remaining = totalBytes;
  }

  private fill(): boolean {
    while (this.block === null || this.offset >= this.block.length) {
      if (this.index >= this.blocks.length) return false;
      this.block = decodeBlock(this.blocks[this.index++]);
      this.offset = 0;
    }
    return true;
  }

  u8(): number {
    if (!this.fill()) throw corrupt(`the ${this.what} stream ends inside a record`);
    this.remaining--;
    return this.block![this.offset++];
  }

  u16(): number {
    const low = this.u8();
    const high = this.u8();
    return low | (high << 8);
  }

  u32(): number {
    let value = 0;
    for (let i = 0; i < U32_BYTES; i++) value += this.u8() * 2 ** (8 * i);
    return value;
  }

  /** Copies `length` bytes into `target` at `targetOffset`, pulling across block boundaries as needed. */
  copyTo(target: Buffer, targetOffset: number, length: number): void {
    let left = length;
    let at = targetOffset;
    while (left > 0) {
      if (!this.fill()) throw corrupt(`the ${this.what} stream ends before the output it describes`);
      const take = Math.min(left, this.block!.length - this.offset);
      this.block!.copy(target, at, this.offset, this.offset + take);
      this.offset += take;
      at += take;
      left -= take;
      this.remaining -= take;
    }
  }
}

interface ChunkResult {
  chunkEnd: number;
  chunkBytes: number;
}

/** Decodes one chunk at `chunkBase` into the output at `outputOffset`; returns where the chunk ends and how much it wrote. */
function decodeChunk(
  input: Buffer,
  chunkBase: number,
  output: Buffer,
  outputOffset: number,
  declaredTotal: number,
  maxOutputBytes: number
): ChunkResult {
  const [controlNext, literalNext] = SENTINEL_RELS.map((rel, index) =>
    readSentinel(input, chunkBase, rel, index === 0 ? 'control' : 'literal')
  );
  const streams: ChunkStreams = {
    control: collectBlocks(input, chunkBase, controlNext, 'control'),
    literals: collectBlocks(input, chunkBase, literalNext, 'literal'),
  };
  const located = [...streams.control, ...streams.literals].sort((a, b) => a.rel - b.rel);
  if (located.length === 0) throw corrupt('a chunk holds no blocks');
  for (let i = 1; i < located.length; i++) {
    if (located[i - 1].endRel > located[i].rel) throw corrupt('chunk blocks overlap');
  }
  const chunkEnd = chunkBase + located[located.length - 1].endRel;

  const chunkLimit = declaredTotal - outputOffset;
  const controlLimit = chunkLimit > Math.floor((Number.MAX_SAFE_INTEGER - 7) / 7) ? Number.MAX_SAFE_INTEGER : chunkLimit * 7 + 7;
  const controlBytes = assertStreamSizes(streams.control, maxOutputBytes, controlLimit, 'control');
  const literalBytes = assertStreamSizes(streams.literals, maxOutputBytes, chunkLimit, 'literal');
  const control = new BlockCursor(streams.control, controlBytes, 'control');
  const literals = new BlockCursor(streams.literals, literalBytes, 'literal');

  let written = 0;
  let checksum = 0;
  for (;;) {
    const type = control.u8();
    const length = control.u16();
    if (type === RECORD_LITERAL) {
      if (length === 0) {
        checksum = control.u32();
        break;
      }
      if (written + length > chunkLimit) throw corrupt('a literal run passes the declared output size');
      literals.copyTo(output, outputOffset + written, length);
      written += length;
      continue;
    }
    if (length === 0) throw corrupt('a match record has a zero length');
    const distance = control.u32();
    if (distance === 0 || distance > outputOffset + written) {
      throw corrupt('a match offset points before the start of the output produced so far');
    }
    if (written + length > chunkLimit) throw corrupt('a match run passes the declared output size');
    const target = outputOffset + written;
    if (distance >= length) {
      output.copy(output, target, target - distance, target - distance + length);
    } else {
      for (let i = 0; i < length; i++) output[target + i] = output[target - distance + i];
    }
    written += length;
  }
  if (control.remaining !== 0) throw corrupt('data follows the end of the chunk');
  if (literals.remaining !== 0) throw corrupt('literal data remains after the chunk');
  if (rawCrc32(output.subarray(outputOffset, outputOffset + written)) !== checksum) {
    throw corrupt('the chunk checksum does not match');
  }
  return { chunkEnd, chunkBytes: written };
}

/**
 * Decodes an RZ stream. The result never exceeds `maxOutputBytes`: a header declaring more is refused with a
 * {@link DecompressionLimitError} before any chunk is read, and every block's declared length is checked against the same
 * limit before it is decoded.
 */
export function decompressRz(input: Buffer, maxOutputBytes: number): Buffer {
  if (input.length < HEADER_BYTES) throw corrupt('input ends inside the file header');
  if (!input.subarray(0, MAGIC.length).equals(MAGIC)) throw corrupt('the RZIP magic is missing');
  const major = input[4];
  if (major !== MAJOR_VERSION) throw corrupt(`version ${major}.${input[5]} is not supported`);
  const low = input.readUInt32BE(6);
  const high = input.readUInt32BE(10);
  const declared = high * 2 ** 32 + low;
  if (!Number.isSafeInteger(declared) || declared > maxOutputBytes) {
    throw new DecompressionLimitError(`Archive bomb detected: RZ output exceeds the limit of ${maxOutputBytes} bytes`);
  }

  const output = Buffer.allocUnsafe(declared);
  let chunkBase = HEADER_BYTES;
  let produced = 0;
  while (chunkBase < input.length) {
    const { chunkEnd, chunkBytes } = decodeChunk(input, chunkBase, output, produced, declared, maxOutputBytes);
    if (chunkEnd <= chunkBase || chunkEnd > input.length) throw corrupt('the chunk layout is invalid');
    produced += chunkBytes;
    chunkBase = chunkEnd;
  }
  if (produced !== declared) throw corrupt(`the decoded size ${produced} does not match the declared size ${declared}`);
  return output;
}
