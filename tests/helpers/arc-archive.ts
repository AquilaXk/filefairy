/**
 * Writes ARC archives and the codec streams of its methods for tests, from the published container layout:
 * the 29-byte header (25 bytes for old method 1), the 13-byte name field, CRC-16/ARC, RLE90, the squeezed
 * tree, the crunched hash dictionary and the `compress`-style LZW group packing. The writers never read the
 * format back; the reader under test does.
 */

export const ARC_METHOD_OLD_STORED = 1;
export const ARC_METHOD_STORED = 2;
export const ARC_METHOD_PACKED = 3;
export const ARC_METHOD_SQUEEZED = 4;
export const ARC_METHOD_CRUNCHED = 5;
export const ARC_METHOD_CRUNCHED_PACKED = 6;
export const ARC_METHOD_CRUNCHED_PACKED_FAST = 7;
export const ARC_METHOD_CRUNCHED_LZW = 8;
export const ARC_METHOD_SQUASHED = 9;

const MAGIC = 0x1a;
const NAME_BYTES = 13;
const RLE_DLE = 0x90;
const LZW_FIRST = 257;
const LZW_CLEAR = 256;
const LZW_INIT_BITS = 9;
const LZW_GROUP_CODES = 8;

const CRC16_TABLE = (() => {
  const table = new Uint16Array(256);
  for (let i = 0; i < table.length; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    table[i] = crc & 0xffff;
  }
  return table;
})();

export function crc16Arc(data: Buffer): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) crc = (CRC16_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)) & 0xffff;
  return crc;
}

class BitWriter {
  private bytes: number[] = [];
  private bit = 0;

  writeBits(value: number, count: number): void {
    for (let i = 0; i < count; i++) {
      if ((this.bit & 7) === 0) this.bytes.push(0);
      if (((value >>> i) & 1) !== 0) this.bytes[this.bytes.length - 1] |= 1 << (this.bit & 7);
      this.bit++;
    }
  }

  toBuffer(): Buffer {
    return Buffer.from(this.bytes);
  }
}

export function rle90Encode(data: Buffer): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const byte = data[i];
    let run = 1;
    while (i + run < data.length && data[i + run] === byte) run++;
    if (byte === RLE_DLE) {
      if (run === 1) {
        out.push(RLE_DLE, 0);
      } else {
        out.push(RLE_DLE, 0);
        let remaining = run - 1;
        while (remaining > 0) {
          const add = Math.min(remaining, 254);
          out.push(RLE_DLE, add + 1);
          remaining -= add;
        }
      }
    } else {
      out.push(byte);
      let remaining = run - 1;
      while (remaining > 0) {
        const add = Math.min(remaining, 254);
        out.push(RLE_DLE, add + 1);
        remaining -= add;
      }
    }
    i += run;
  }
  return Buffer.from(out);
}

interface HuffmanNode {
  weight: number;
  symbol?: number;
  left?: HuffmanNode;
  right?: HuffmanNode;
}

export function squeezeEncode(data: Buffer): Buffer {
  if (data.length === 0) return Buffer.from([0, 0]);
  const frequencies = new Map<number, number>();
  for (const byte of data) frequencies.set(byte, (frequencies.get(byte) ?? 0) + 1);
  frequencies.set(0x100, 1);
  let queue: HuffmanNode[] = [...frequencies.entries()].map(([symbol, weight]) => ({ symbol, weight }));
  queue.sort((a, b) => a.weight - b.weight || (a.symbol ?? 0) - (b.symbol ?? 0));
  while (queue.length > 1) {
    const left = queue.shift() as HuffmanNode;
    const right = queue.shift() as HuffmanNode;
    const merged: HuffmanNode = { weight: left.weight + right.weight, left, right };
    let at = 0;
    while (at < queue.length && (queue[at].weight < merged.weight || (queue[at].weight === merged.weight && (queue[at].symbol ?? 0x1000) < 0x1000))) at++;
    queue = [...queue.slice(0, at), merged, ...queue.slice(at)];
  }
  const root = queue[0];
  const internalIndex = new Map<HuffmanNode, number>();
  const order: HuffmanNode[] = [];
  const assign = (node: HuffmanNode): void => {
    if (node.symbol !== undefined) return;
    internalIndex.set(node, order.length);
    order.push(node);
    assign(node.left as HuffmanNode);
    assign(node.right as HuffmanNode);
  };
  assign(root);
  const pairs: number[] = [];
  for (const node of order) {
    const ref = (child: HuffmanNode): number => {
      if (child.symbol !== undefined) return -(child.symbol + 1);
      return internalIndex.get(child) as number;
    };
    pairs.push(ref(node.left as HuffmanNode), ref(node.right as HuffmanNode));
  }
  const writer = new BitWriter();
  const writeSymbol = (node: HuffmanNode, symbol: number): void => {
    if (node.symbol !== undefined) return;
    if (node.left !== undefined && node.right !== undefined) {
      const leftHas = containsSymbol(node.left, symbol);
      if (leftHas) {
        writer.writeBits(0, 1);
        writeSymbol(node.left, symbol);
      } else {
        writer.writeBits(1, 1);
        writeSymbol(node.right, symbol);
      }
    }
  };
  for (const byte of data) writeSymbol(root, byte);
  writeSymbol(root, 0x100);
  const header = Buffer.alloc(2 + pairs.length * 2);
  header.writeUInt16LE(order.length, 0);
  for (let i = 0; i < pairs.length; i++) header.writeInt16LE(pairs[i], 2 + i * 2);
  return Buffer.concat([header, writer.toBuffer()]);
}

function containsSymbol(node: HuffmanNode, symbol: number): boolean {
  if (node.symbol !== undefined) return node.symbol === symbol;
  return containsSymbol(node.left as HuffmanNode, symbol) || containsSymbol(node.right as HuffmanNode, symbol);
}

interface CrunchEncoderTable {
  used: Uint8Array;
  parent: Int16Array;
  byte: Uint8Array;
  next: Uint16Array;
}

function insertCrunch(table: CrunchEncoderTable, parent: number, byte: number, fast: boolean): number {
  const sum = (parent + byte) & 0xffff;
  let index: number;
  if (fast) {
    index = Math.imul(sum, 15073) & 0xfff;
  } else {
    const mixed = (sum | 0x0800) & 0xffff;
    index = ((mixed * mixed) >>> 6) & 0xfff;
  }
  if (table.used[index] !== 0) {
    while (table.next[index] !== 0) index = table.next[index];
    let next = (index + 101) & 0xfff;
    while (table.used[next] !== 0) next = (next + 1) & 0xfff;
    table.next[index] = next;
    index = next;
  }
  table.used[index] = 1;
  table.next[index] = 0;
  table.parent[index] = parent;
  table.byte[index] = byte;
  return index;
}

export function crunchEncode(data: Buffer, fast: boolean): Buffer {
  const table: CrunchEncoderTable = {
    used: new Uint8Array(4096),
    parent: new Int16Array(4096),
    byte: new Uint8Array(4096),
    next: new Uint16Array(4096),
  };
  const roots = new Uint16Array(256);
  for (let i = 0; i < 256; i++) roots[i] = insertCrunch(table, -1, i, fast);
  if (data.length === 0) return Buffer.alloc(0);
  const dictionary = new Map<number, number>();
  const writer = new BitWriter();
  let inserted = 0;
  let current = roots[data[0]];
  for (let i = 1; i < data.length; i++) {
    const byte = data[i];
    const key = current * 256 + byte;
    const found = dictionary.get(key);
    if (found !== undefined) {
      current = found;
      continue;
    }
    writer.writeBits(current, 12);
    if (inserted < 4096 - 256) {
      dictionary.set(key, insertCrunch(table, current, byte, fast));
      inserted++;
    }
    current = roots[byte];
  }
  writer.writeBits(current, 12);
  return writer.toBuffer();
}

export function compressLzwEncode(data: Buffer, maxBits: number): Buffer {
  if (data.length === 0) return Buffer.alloc(0);
  const maxCodes = 1 << maxBits;
  const writer = new BitWriter();
  const dictionary = new Map<number, number>();
  let nBits = LZW_INIT_BITS;
  let freeEnt = LZW_FIRST;
  let extCode = nBits < maxBits ? (1 << nBits) + 1 : 1 << maxBits;
  let group = 0;

  const emit = (code: number): void => {
    if (nBits < maxBits && freeEnt >= extCode) {
      const pad = (LZW_GROUP_CODES - group) % LZW_GROUP_CODES;
      if (pad > 0) writer.writeBits(0, pad * nBits);
      group = 0;
      nBits++;
      extCode = nBits < maxBits ? (1 << nBits) + 1 : 1 << maxBits;
    }
    writer.writeBits(code, nBits);
    group = (group + 1) % LZW_GROUP_CODES;
  };

  let current = data[0];
  for (let i = 1; i < data.length; i++) {
    const byte = data[i];
    const key = current * 256 + byte;
    const found = dictionary.get(key);
    if (found !== undefined) {
      current = found;
      continue;
    }
    emit(current);
    if (freeEnt < maxCodes) {
      dictionary.set(key, freeEnt);
      freeEnt++;
    }
    current = byte;
  }
  emit(current);
  return writer.toBuffer();
}

function compressedBytes(data: Buffer, method: number): Buffer {
  if (method === ARC_METHOD_OLD_STORED || method === ARC_METHOD_STORED) return data;
  if (method === ARC_METHOD_PACKED) return rle90Encode(data);
  if (method === ARC_METHOD_SQUEEZED) return squeezeEncode(rle90Encode(data));
  if (method === ARC_METHOD_CRUNCHED) return crunchEncode(data, false);
  if (method === ARC_METHOD_CRUNCHED_PACKED) return crunchEncode(rle90Encode(data), false);
  if (method === ARC_METHOD_CRUNCHED_PACKED_FAST) return crunchEncode(rle90Encode(data), true);
  if (method === ARC_METHOD_CRUNCHED_LZW) {
    if (data.length === 0) return Buffer.from([0x0c]);
    return Buffer.concat([Buffer.from([0x0c]), compressLzwEncode(rle90Encode(data), 12)]);
  }
  if (method === ARC_METHOD_SQUASHED) return compressLzwEncode(data, 13);
  throw new Error(`unsupported test method ${method}`);
}

export interface ArcTestEntry {
  name: string | Buffer;
  data: Buffer;
  method?: number;
  /** Raw stored data in place of the compressed representation. */
  stored?: Buffer;
  crc?: number;
  uncompressedSize?: number;
  dosDateTime?: number;
  archimedes?: { loadAddress: number; execAddress: number; fileAttributes: number };
}

export interface ArcTestArchiveOptions {
  password?: string;
  leadingZeros?: number;
  trailingZeros?: number;
  omitEnd?: boolean;
}

function xorBytes(data: Buffer, password: string): Buffer {
  const key = Buffer.from(password, 'utf8');
  const output = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) output[i] = data[i] ^ key[i % key.length];
  return output;
}

function encodeEntry(entry: ArcTestEntry, password?: string): Buffer {
  const method = entry.method ?? ARC_METHOD_STORED;
  const rawMethod = entry.archimedes !== undefined ? (method & 0x7f) | 0x80 : method;
  let payload: Buffer;
  if (entry.stored !== undefined) payload = entry.stored;
  else if (method === 0x1e) payload = Buffer.alloc(0);
  else payload = compressedBytes(entry.data, method & 0x7f);
  if (password !== undefined && password.length > 0) payload = xorBytes(payload, password);
  const old = method === ARC_METHOD_OLD_STORED && entry.archimedes === undefined;
  const headerBytes = old ? 25 : 29;
  const header = Buffer.alloc(headerBytes);
  header[0] = MAGIC;
  header[1] = rawMethod;
  const nameBytes = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, 'ascii');
  nameBytes.copy(header, 2, 0, Math.min(nameBytes.length, NAME_BYTES));
  header.writeUInt32LE(payload.length, 15);
  const dos = entry.dosDateTime ?? 0;
  header.writeUInt16LE((dos >>> 16) & 0xffff, 19);
  header.writeUInt16LE(dos & 0xffff, 21);
  header.writeUInt16LE(entry.crc ?? crc16Arc(entry.data), 23);
  if (!old) header.writeUInt32LE(entry.uncompressedSize ?? entry.data.length, 25);
  if (entry.archimedes === undefined) return Buffer.concat([header, payload]);
  const extra = Buffer.alloc(12);
  extra.writeUInt32LE(entry.archimedes.loadAddress, 0);
  extra.writeUInt32LE(entry.archimedes.execAddress, 4);
  extra.writeUInt32LE(entry.archimedes.fileAttributes, 8);
  return Buffer.concat([header, extra, payload]);
}

export function buildArcArchive(entries: readonly ArcTestEntry[], options: ArcTestArchiveOptions = {}): Buffer {
  const parts: Buffer[] = [];
  if (options.leadingZeros !== undefined && options.leadingZeros > 0) parts.push(Buffer.alloc(options.leadingZeros));
  for (const entry of entries) parts.push(encodeEntry(entry, options.password));
  if (options.omitEnd !== true) parts.push(Buffer.from([MAGIC, 0]));
  if (options.trailingZeros !== undefined && options.trailingZeros > 0) parts.push(Buffer.alloc(options.trailingZeros));
  return Buffer.concat(parts);
}
