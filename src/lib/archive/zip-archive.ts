import { Readable } from 'node:stream';
import { CorruptStreamError } from '../types';
import { readZipDirectory } from '../conversions/archive-zip-reader';
import { createChunkedInflateRawStream } from '../conversions/bounded-inflate';
import { createZipBuffer, type ZipEntryInput } from '../conversions/zip-writer';

/**
 * Clean-room in-memory ZIP package reader/writer built on EasyConvert's PKWARE APPNOTE 6.3.10
 * central-directory parser (`archive-zip-reader`), native zlib streaming inflater (`bounded-inflate`),
 * and streaming ZIP writer (`zip-writer`).
 */

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const END_RECORD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const LOCAL_HEADER_FIXED_BYTES = 30;
const CENTRAL_HEADER_FIXED_BYTES = 46;
const END_RECORD_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const MAX_END_COMMENT_BYTES = 0xffff;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const METHOD_AES = 99;
const ENCRYPTION_FLAGS = 0x0001 | 0x0040 | 0x2000;
const DOS_DIRECTORY_ATTRIBUTE = 0x10;
const UNIX_MODE_SHIFT = 16;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const STORED_STREAM_CHUNK_BYTES = 64 * 1024;
const END_SIG_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

export type ZipCompressionMode = 'STORE' | 'DEFLATE';

export interface ZipArchiveFileOptions {
  compression?: ZipCompressionMode;
  createFolders?: boolean;
  date?: Date;
}

export interface ZipArchiveGenerateOptions {
  type?: 'nodebuffer' | 'uint8array';
  compression?: ZipCompressionMode;
}

/** Structural interface satisfied by both {@link ZipArchiveEntry} and third-party test ZIP objects. */
export interface ZipEntryLike {
  readonly name: string;
  readonly dir: boolean;
  nodeStream(type?: 'nodebuffer'): NodeJS.ReadableStream;
}

/** Structural interface satisfied by both {@link ZipArchive} and third-party test ZIP objects. */
export interface ZipArchiveLike {
  readonly files: Record<string, ZipEntryLike>;
  file(name: string): ZipEntryLike | null;
}

interface StoredEntryState {
  readonly rawData: Buffer;
  readonly method: number;
  readonly isEncrypted: boolean;
  readonly wantedCompression?: ZipCompressionMode;
  readonly mtime?: Date;
}

const entryStateMap = new WeakMap<ZipArchiveEntry, StoredEntryState>();

function createBufferReadable(data: Buffer): Readable {
  let offset = 0;
  return new Readable({
    read() {
      if (offset >= data.length) {
        this.push(null);
        return;
      }
      const end = Math.min(offset + STORED_STREAM_CHUNK_BYTES, data.length);
      const slice = data.subarray(offset, end);
      offset = end;
      this.push(slice);
    },
  });
}

function createErrorReadable(message: string): Readable {
  return new Readable({
    read() {
      this.destroy(new CorruptStreamError(message));
    },
  });
}

function collectEntryStream(entry: ZipArchiveEntry): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const stream = entry.nodeStream('nodebuffer');
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function toBuffer(data: string | Buffer | Uint8Array | ArrayBuffer): Buffer {
  if (typeof data === 'string') return Buffer.from(data, 'utf-8');
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

/** One entry inside a {@link ZipArchive}. */
export class ZipArchiveEntry implements ZipEntryLike {
  readonly name: string;
  readonly dir: boolean;
  readonly _data: { readonly uncompressedSize: number };

  constructor(name: string, dir: boolean, uncompressedSize: number, state: StoredEntryState) {
    this.name = name;
    this.dir = dir;
    this._data = { uncompressedSize };
    entryStateMap.set(this, state);
  }

  nodeStream(_type: 'nodebuffer' = 'nodebuffer'): Readable {
    if (this.dir) return createBufferReadable(Buffer.alloc(0));
    const state = entryStateMap.get(this);
    if (!state) return createErrorReadable(`ZIP entry '${this.name}' has no backing state.`);
    if (state.isEncrypted) return createErrorReadable(`ZIP entry '${this.name}' is encrypted.`);
    if (state.method === METHOD_STORED) return createBufferReadable(state.rawData);
    if (state.method === METHOD_DEFLATE) return createChunkedInflateRawStream(state.rawData);
    return createErrorReadable(`ZIP entry '${this.name}' uses unsupported compression method ${state.method}.`);
  }

  async(type: 'nodebuffer'): Promise<Buffer>;
  async(type: 'uint8array'): Promise<Uint8Array>;
  async(type: 'string' | 'text' | 'base64'): Promise<string>;
  async(type: 'nodebuffer' | 'uint8array' | 'string' | 'text' | 'base64'): Promise<Buffer | Uint8Array | string> {
    return collectEntryStream(this).then((buf) => {
      if (type === 'nodebuffer') return buf;
      if (type === 'uint8array') return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (type === 'base64') return buf.toString('base64');
      return buf.toString('utf-8');
    });
  }
}

function parseEntryDataSlice(buf: Buffer, localOffset: number, compressedSize: number, name: string): Buffer {
  if (localOffset < 0 || localOffset + LOCAL_HEADER_FIXED_BYTES > buf.length) {
    throw new CorruptStreamError(`Invalid ZIP archive: local header of '${name}' is out of bounds.`);
  }
  if (buf.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE) {
    throw new CorruptStreamError(`Invalid ZIP archive: local header signature of '${name}' is missing.`);
  }
  const localNameLen = buf.readUInt16LE(localOffset + 26);
  const localExtraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + LOCAL_HEADER_FIXED_BYTES + localNameLen + localExtraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataStart > buf.length || dataEnd > buf.length) {
    throw new CorruptStreamError(`Invalid ZIP archive: payload of '${name}' runs past the end of the archive.`);
  }
  return buf.subarray(dataStart, dataEnd);
}

interface ParsedCentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  externalAttributes: number;
  isEncrypted: boolean;
}

function readWrappedEntry(buf: Buffer, at: number, limit: number, shift: number): { entry: ParsedCentralEntry; next: number } | null {
  if (at + CENTRAL_HEADER_FIXED_BYTES > limit || buf.readUInt32LE(at) !== CENTRAL_HEADER_SIGNATURE) return null;
  const flags = buf.readUInt16LE(at + 8);
  const method = buf.readUInt16LE(at + 10);
  const nameLen = buf.readUInt16LE(at + 28);
  const extraLen = buf.readUInt16LE(at + 30);
  const commentLen = buf.readUInt16LE(at + 32);
  const nameStart = at + CENTRAL_HEADER_FIXED_BYTES;
  const next = nameStart + nameLen + extraLen + commentLen;
  if (next > limit) return null;
  return {
    entry: {
      name: buf.toString('utf8', nameStart, nameStart + nameLen),
      method,
      compressedSize: buf.readUInt32LE(at + 20),
      uncompressedSize: buf.readUInt32LE(at + 24),
      localOffset: buf.readUInt32LE(at + 42) + shift,
      externalAttributes: buf.readUInt32LE(at + 38),
      isEncrypted: (flags & ENCRYPTION_FLAGS) !== 0 || method === METHOD_AES,
    },
    next,
  };
}

/**
 * Fallback for non-ZIP64 archives whose 16-bit EOCD entry count wrapped modulo 65,536
 * (produced by legacy ZIP writers when exceeding 65,535 entries without writing a ZIP64 EOCD).
 */
function parseWrappedCentralDirectory(buf: Buffer): ParsedCentralEntry[] | null {
  if (buf.length < END_RECORD_BYTES) return null;
  const windowStart = Math.max(0, buf.length - END_RECORD_BYTES - MAX_END_COMMENT_BYTES);
  const eocdAt = buf.lastIndexOf(END_SIG_BYTES, buf.length - END_RECORD_BYTES);
  if (eocdAt < windowStart || buf.readUInt32LE(eocdAt) !== END_RECORD_SIGNATURE) return null;
  const locatorAt = eocdAt - ZIP64_LOCATOR_BYTES;
  if (locatorAt >= 0 && buf.readUInt32LE(locatorAt) === ZIP64_LOCATOR_SIGNATURE) return null;

  const declaredMod16 = buf.readUInt16LE(eocdAt + 10);
  const directorySize = buf.readUInt32LE(eocdAt + 12);
  const directoryStart = eocdAt - directorySize;
  const shift = directoryStart - buf.readUInt32LE(eocdAt + 16);
  if (directorySize === 0 || directoryStart < 0 || shift < 0) return null;

  const entries: ParsedCentralEntry[] = [];
  let at = directoryStart;
  while (at < eocdAt) {
    const parsed = readWrappedEntry(buf, at, eocdAt, shift);
    if (!parsed) return null;
    entries.push(parsed.entry);
    at = parsed.next;
  }
  const countMatches = entries.length > 0xffff && (entries.length & 0xffff) === declaredMod16;
  return at === eocdAt && countMatches ? entries : null;
}

function loadEntriesFromBuffer(buf: Buffer): readonly ParsedCentralEntry[] {
  try {
    return readZipDirectory(buf, { MAX_FILES: Number.MAX_SAFE_INTEGER }).entries;
  } catch (err) {
    const wrapped = parseWrappedCentralDirectory(buf);
    if (wrapped !== null) return wrapped;
    throw err;
  }
}

/** In-memory ZIP archive supporting lazy central-directory reading and native zlib writing. */
export class ZipArchive implements ZipArchiveLike {
  readonly files: Record<string, ZipArchiveEntry> = Object.create(null);

  file(name: string): ZipArchiveEntry | null;
  file(name: string, data: string | Buffer | Uint8Array, options?: ZipArchiveFileOptions): this;
  file(
    name: string,
    data?: string | Buffer | Uint8Array,
    options?: ZipArchiveFileOptions
  ): ZipArchiveEntry | null | this {
    if (data === undefined) {
      return Object.prototype.hasOwnProperty.call(this.files, name) ? this.files[name] : null;
    }
    const buf = toBuffer(data);
    this.files[name] = new ZipArchiveEntry(name, false, buf.length, {
      rawData: buf,
      method: METHOD_STORED,
      isEncrypted: false,
      wantedCompression: options?.compression,
      mtime: options?.date,
    });
    return this;
  }

  remove(name: string): this {
    delete this.files[name];
    const prefix = name.endsWith('/') ? name : `${name}/`;
    for (const key of Object.keys(this.files)) {
      if (key.startsWith(prefix)) delete this.files[key];
    }
    return this;
  }

  async generateAsync(options: ZipArchiveGenerateOptions = {}): Promise<Buffer> {
    const entries: ZipEntryInput[] = [];
    const defaultComp = options.compression ?? 'STORE';
    for (const entry of Object.values(this.files)) {
      if (entry.dir) {
        const dirName = entry.name.endsWith('/') ? entry.name : `${entry.name}/`;
        entries.push({ name: dirName, method: 'store' });
        continue;
      }
      const state = entryStateMap.get(entry);
      const data =
        state && state.method === METHOD_STORED && !state.isEncrypted
          ? state.rawData
          : await collectEntryStream(entry);
      const comp = state?.wantedCompression ?? defaultComp;
      entries.push({
        name: entry.name,
        data,
        method: comp === 'DEFLATE' ? 'deflate' : 'store',
        mtime: state?.mtime,
      });
    }
    return createZipBuffer(entries);
  }

  static async loadAsync(input: Buffer | Uint8Array | ArrayBuffer): Promise<ZipArchive> {
    const buf = toBuffer(input);
    const entries = loadEntriesFromBuffer(buf);
    const archive = new ZipArchive();
    for (const entry of entries) {
      const mode = (entry.externalAttributes >>> UNIX_MODE_SHIFT) & S_IFMT;
      const isDir =
        entry.name.endsWith('/') ||
        (entry.externalAttributes & DOS_DIRECTORY_ATTRIBUTE) !== 0 ||
        mode === S_IFDIR;
      const rawData = parseEntryDataSlice(buf, entry.localOffset, entry.compressedSize, entry.name);
      archive.files[entry.name] = new ZipArchiveEntry(entry.name, isDir, entry.uncompressedSize, {
        rawData,
        method: entry.method,
        isEncrypted: entry.isEncrypted,
      });
    }
    return archive;
  }
}

export default ZipArchive;
