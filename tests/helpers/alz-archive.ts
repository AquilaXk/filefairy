import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import iconv from 'iconv-lite';

/**
 * Writes ALZ archives for tests from the container layout: the `ALZ\x01` file header, `BLZ\x01` local headers with
 * their size-field width in the descriptor, the stored bytes, and the `CLZ\x01`/`CLZ\x02` trailer. Entries can be
 * stored, raw DEFLATE, or ALZ-framed bzip2; the writer never reads them back, the reader under test does.
 */

const SIG_ALZ_HEADER = 0x015a4c41;
const SIG_LOCAL_HEADER = 0x015a4c42;
const SIG_CENTRAL_DIRECTORY = 0x015a4c43;
const SIG_END_OF_CENTRAL_DIR = 0x025a4c43;
const SIG_SPLIT_MARKER = 0x035a4c43;
const ATTR_ARCHIVE = 0x20;
const ATTR_DIRECTORY = 0x10;
const DESCRIPTOR_ENCRYPTED = 0x01;
const DESCRIPTOR_DATA_DESCR = 0x08;
const WIDTH_BITS: Readonly<Record<number, number>> = { 0: 0x00, 1: 0x10, 2: 0x20, 4: 0x40, 8: 0x80 };
const FLUSH_BYTE = 8;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < table.length; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    table[i] = crc >>> 0;
  }
  return table;
})();

class TestZipCrypto {
  private key0 = 0x12345678;
  private key1 = 0x23456789;
  private key2 = 0x34567890;

  constructor(password: Buffer) {
    for (const byte of password) this.updateKeys(byte);
  }

  private updateKeys(byte: number): void {
    this.key0 = (CRC_TABLE[(this.key0 ^ byte) & 0xff] ^ (this.key0 >>> 8)) >>> 0;
    this.key1 = (Math.imul((this.key1 + (this.key0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    this.key2 = (CRC_TABLE[(this.key2 ^ ((this.key1 >>> 24) & 0xff)) & 0xff] ^ (this.key2 >>> 8)) >>> 0;
  }

  private decryptByte(): number {
    const temp = (this.key2 | 2) & 0xffff;
    return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
  }

  encrypt(data: Buffer): Buffer {
    const output = Buffer.allocUnsafe(data.length);
    for (let i = 0; i < data.length; i++) {
      const plain = data[i];
      output[i] = plain ^ this.decryptByte();
      this.updateKeys(plain);
    }
    return output;
  }
}

export interface AlzRawEntry {
  name: string | Buffer;
  /** Plain bytes the entry holds, or the stored bytes when `stored` is given. */
  data: Buffer;
  method?: number;
  attribute?: number;
  dosDateTime?: number;
  /** Bytes written in place of the compressed representation of `data`. */
  stored?: Buffer;
  crc?: number;
  uncompressedSize?: number;
  descriptor?: number;
  width?: number;
  password?: string;
}

function crcOf(entry: AlzRawEntry): number {
  return entry.crc ?? zlib.crc32(entry.data);
}

function compressedBytesOf(entry: AlzRawEntry): Buffer {
  if (entry.stored !== undefined) return entry.stored;
  const method = entry.method ?? 0;
  if (method === 0) return entry.data;
  if (method === 2) return zlib.deflateRawSync(entry.data);
  if (method === 1) return alzToBzip2Framing(execFileSync('bzip2', ['-9', '-c'], { input: entry.data, maxBuffer: 64 * 1024 * 1024 }));
  throw new Error(`unsupported test method ${method}`);
}

function automaticWidth(compressedSize: number, uncompressedSize: number): number {
  const largest = Math.max(compressedSize, uncompressedSize);
  if (largest <= 0xff) return 1;
  if (largest <= 0xffff) return 2;
  if (largest <= 0xffffffff) return 4;
  return 8;
}

function nameBytesOf(name: string | Buffer): Buffer {
  return Buffer.isBuffer(name) ? name : Buffer.from(name, 'utf8');
}

function buildLocalRecord(entry: AlzRawEntry): Buffer {
  const nameBytes = nameBytesOf(entry.name);
  const method = entry.method ?? 0;
  const compressed = compressedBytesOf(entry);
  const crc = crcOf(entry);
  const uncompressedSize = entry.uncompressedSize ?? entry.data.length;
  const width = entry.width ?? automaticWidth(compressed.length, uncompressedSize);
  const encrypted = entry.password !== undefined;
  const dataDescr = ((entry.descriptor ?? 0) & DESCRIPTOR_DATA_DESCR) !== 0;
  const descriptor = (entry.descriptor ?? 0) | (encrypted ? DESCRIPTOR_ENCRYPTED : 0) | WIDTH_BITS[width];
  const attribute = entry.attribute ?? ATTR_ARCHIVE;
  const dosDateTime = entry.dosDateTime ?? 0;

  const parts: Buffer[] = [];
  const fixed = Buffer.alloc(4 + 9);
  fixed.writeUInt32LE(SIG_LOCAL_HEADER, 0);
  fixed.writeUInt16LE(nameBytes.length, 4);
  fixed[6] = attribute;
  fixed.writeUInt32LE(dosDateTime, 7);
  fixed[11] = descriptor;
  fixed[12] = 0;
  parts.push(fixed);
  if (width > 0) {
    const sizes = Buffer.alloc(2 + 4 + width * 2);
    sizes[0] = method;
    sizes[1] = 0;
    sizes.writeUInt32LE(crc, 2);
    if (width === 8) {
      sizes.writeBigUInt64LE(BigInt(compressed.length), 6);
      sizes.writeBigUInt64LE(BigInt(uncompressedSize), 6 + width);
    } else {
      sizes.writeUIntLE(compressed.length, 6, width);
      sizes.writeUIntLE(uncompressedSize, 6 + width, width);
    }
    parts.push(sizes);
  }
  parts.push(nameBytes);

  let payload = compressed;
  if (encrypted) {
    const passwordBytes = iconv.encode(entry.password as string, 'cp949');
    const cipher = new TestZipCrypto(passwordBytes);
    const checkHeader = Buffer.alloc(12);
    for (let i = 0; i < 11; i++) checkHeader[i] = i;
    checkHeader[11] = dataDescr ? (dosDateTime >>> 8) & 0xff : (crc >>> 24) & 0xff;
    parts.push(cipher.encrypt(checkHeader));
    payload = cipher.encrypt(compressed);
  }
  parts.push(payload);
  return Buffer.concat(parts);
}

class TestBitReader {
  private bit = 0;

  constructor(private readonly data: Buffer) {}

  remaining(): number {
    return this.data.length * 8 - this.bit;
  }

  readOne(): number {
    const bit = (this.data[this.bit >>> 3] >>> (7 - (this.bit & 7))) & 1;
    this.bit++;
    return bit;
  }

  read(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = value * 2 + this.readOne();
    return value;
  }

  peek(count: number): number {
    const saved = this.bit;
    const value = this.read(count);
    this.bit = saved;
    return value;
  }

  readBlock(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = value * 2 + this.readOne();
    return value;
  }
}

class TestBitWriter {
  private bytes: number[] = [];
  private current = 0;
  private bitCount = 0;

  write(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.current = (this.current << 1) | ((value >>> i) & 1);
      this.bitCount++;
      if (this.bitCount === FLUSH_BYTE) {
        this.bytes.push(this.current);
        this.current = 0;
        this.bitCount = 0;
      }
    }
  }

  finish(): Buffer {
    if (this.bitCount > 0) this.bytes.push(this.current << (FLUSH_BYTE - this.bitCount));
    return Buffer.from(this.bytes);
  }
}

const STD_BLOCK_MAGIC = 0x314159265359;
const STD_EOS_MAGIC = 0x177245385090;
const ALZ_BLOCK_MAGIC = 0x444c5a01;
const ALZ_EOS_MAGIC = 0x444c5a02;

/** Rewrites a standard single- or multi-block bzip2 stream into the DLZ-framed layout ALZ stores (method 1). */
export function alzToBzip2Framing(standard: Buffer): Buffer {
  const reader = new TestBitReader(standard);
  if (reader.read(24) !== 0x425a68) throw new Error('not a BZh stream');
  reader.read(8);
  const writer = new TestBitWriter();
  for (;;) {
    const magic = reader.read(48);
    if (magic === STD_EOS_MAGIC) {
      writer.write(ALZ_EOS_MAGIC, 32);
      break;
    }
    if (magic !== STD_BLOCK_MAGIC) throw new Error('expected a bzip2 block');
    reader.read(32);
    if (reader.readOne() !== 0) throw new Error('randomised bzip2 blocks unsupported');
    writer.write(ALZ_BLOCK_MAGIC, 32);
    for (;;) {
      if (reader.remaining() < 48) {
        while (reader.remaining() > 0) writer.write(reader.readOne(), 1);
        return writer.finish();
      }
      const lookahead = reader.peek(48);
      if (lookahead === STD_BLOCK_MAGIC || lookahead === STD_EOS_MAGIC) break;
      writer.write(reader.readOne(), 1);
    }
  }
  return writer.finish();
}

export interface AlzBuildOptions {
  /** Ends the first volume with the split marker (`CLZ\x03`) instead of the end record. */
  split?: boolean;
  /** Upper half of the file-header field (the volume index of a later part). */
  volumeIndex?: number;
}

/** Builds an ALZ archive from raw entry descriptions, in order. */
export function buildAlzArchive(entries: AlzRawEntry[], options: AlzBuildOptions = {}): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(SIG_ALZ_HEADER, 0);
  header.writeUInt32LE(10 | ((options.volumeIndex ?? 0) << 16), 4);
  const parts: Buffer[] = [header, ...entries.map(buildLocalRecord)];
  const trailer = Buffer.alloc(12);
  trailer.writeUInt32LE(SIG_CENTRAL_DIRECTORY, 0);
  const end = Buffer.alloc(4);
  end.writeUInt32LE(options.split ? SIG_SPLIT_MARKER : SIG_END_OF_CENTRAL_DIR, 0);
  parts.push(trailer, end);
  return Buffer.concat(parts);
}

/** A stored entry: `data` is the entry's bytes. */
export function buildStoredAlz(entries: Array<{ name: string; data: Buffer; dosDateTime?: number }>): Buffer {
  return buildAlzArchive(entries.map((entry) => ({ name: entry.name, data: entry.data, method: 0, ...(entry.dosDateTime !== undefined ? { dosDateTime: entry.dosDateTime } : {}) })));
}

export const ALZ_ATTR_DIRECTORY = ATTR_DIRECTORY;
export const ALZ_DESCRIPTOR_DATA_DESCR = DESCRIPTOR_DATA_DESCR;
