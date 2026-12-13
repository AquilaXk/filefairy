/**
 * Zero-dependency streaming STORE (method 0) ZIP 4.5 + ZIP64 archive writer implemented from
 * PKWARE APPNOTE 6.3.10 and ISO 3309 CRC-32. Works identically in Node.js and browsers.
 */

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL_FILE_HEADER = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;

const EXTRA_TAG_ZIP64 = 0x0001;
const LFH_FIXED_BYTES = 30;
const LFH_ZIP64_EXTRA_BYTES = 20;
const CDH_FIXED_BYTES = 46;
const ZIP64_EOCD_BYTES = 56;
const ZIP64_LOCATOR_BYTES = 20;
const EOCD_BYTES = 22;

const VERSION_STORE = 20;
const VERSION_ZIP64 = 45;
const VERSION_MADE_BY_UNIX = 3 << 8;
const GP_FLAG_DATA_DESCRIPTOR_AND_UTF8 = (1 << 3) | (1 << 11);
const METHOD_STORE = 0;
const DEFAULT_POSIX_FILE_MODE = 0o100644;

const MAX_U16_BIG = 0xffffn;
const MAX_U32_BIG = 0xffffffffn;
const MAX_U64_BIG = 0xffffffffffffffffn;
const U32_SENTINEL = 0xffffffff;
const U16_SENTINEL = 0xffff;

/** Maximum UTF-8 encoded length of a ZIP entry path per PKWARE APPNOTE 4.4.10. */
export const MAX_ZIP_ENTRY_NAME_BYTES = 0xffff;
/** Maximum entry count buffered for the streaming ZIP central directory. */
export const MAX_STREAMING_ZIP_ENTRIES = 262_144;

const DRIVE_LETTER_PREFIX = /^[A-Za-z]:(?:\/|$)/;
const UTF8_ENCODER = new TextEncoder();

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

const NATIVE_CRC32: ((data: Uint8Array, value?: number) => number) | null = (() => {
  if (typeof process === 'undefined') return null;
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') return null;
  const mod = getBuiltin('node:zlib') as { crc32?: (data: Uint8Array, value?: number) => number } | undefined;
  return typeof mod?.crc32 === 'function' ? mod.crc32 : null;
})();

/** Contiguous slicing-by-8 ISO 3309 / IEEE 802.3 CRC-32 lookup table (polynomial 0xEDB88320). */
const CRC_TABLES = new Uint32Array(8 * 256);
for (let byte = 0; byte < 256; byte += 1) {
  let rem = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    rem = (rem & 1) !== 0 ? 0xedb88320 ^ (rem >>> 1) : rem >>> 1;
  }
  CRC_TABLES[byte] = rem >>> 0;
}
for (let slice = 1; slice < 8; slice += 1) {
  const prevBase = (slice - 1) * 256;
  const nextBase = slice * 256;
  for (let byte = 0; byte < 256; byte += 1) {
    const prev = CRC_TABLES[prevBase + byte];
    CRC_TABLES[nextBase + byte] = (CRC_TABLES[prev & 0xff] ^ (prev >>> 8)) >>> 0;
  }
}

/** Pure-JS slicing-by-8 ISO 3309 / PKZIP CRC-32 fallback for browsers and non-Node runtimes. */
export function crc32Software(data: Uint8Array, previous = 0): number {
  let state = (previous ^ -1) >>> 0;
  const len = data.byteLength;
  const t = CRC_TABLES;
  let pos = 0;

  if (IS_LITTLE_ENDIAN && len >= 16) {
    const alignLead = (4 - ((data.byteOffset + pos) & 3)) & 3;
    for (; pos < alignLead; pos += 1) {
      state = (t[(state ^ data[pos]) & 0xff] ^ (state >>> 8)) >>> 0;
    }
    const wordCount = (len - pos) >>> 2;
    const words = new Uint32Array(data.buffer, data.byteOffset + pos, wordCount);
    const pairLimit = wordCount & ~1;
    let wi = 0;
    while (wi < pairLimit) {
      const w0 = (state ^ words[wi]) >>> 0;
      const w1 = words[wi + 1];
      state =
        (t[7 * 256 + (w0 & 0xff)] ^
          t[6 * 256 + ((w0 >>> 8) & 0xff)] ^
          t[5 * 256 + ((w0 >>> 16) & 0xff)] ^
          t[4 * 256 + (w0 >>> 24)] ^
          t[3 * 256 + (w1 & 0xff)] ^
          t[2 * 256 + ((w1 >>> 8) & 0xff)] ^
          t[256 + ((w1 >>> 16) & 0xff)] ^
          t[w1 >>> 24]) >>>
        0;
      wi += 2;
    }
    pos += wi << 2;
  } else {
    const limit = len & ~7;
    while (pos < limit) {
      const w0 = (state ^ (data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24))) >>> 0;
      const w1 = (data[pos + 4] | (data[pos + 5] << 8) | (data[pos + 6] << 16) | (data[pos + 7] << 24)) >>> 0;
      state =
        (t[7 * 256 + (w0 & 0xff)] ^
          t[6 * 256 + ((w0 >>> 8) & 0xff)] ^
          t[5 * 256 + ((w0 >>> 16) & 0xff)] ^
          t[4 * 256 + (w0 >>> 24)] ^
          t[3 * 256 + (w1 & 0xff)] ^
          t[2 * 256 + ((w1 >>> 8) & 0xff)] ^
          t[256 + ((w1 >>> 16) & 0xff)] ^
          t[w1 >>> 24]) >>>
        0;
      pos += 8;
    }
  }

  while (pos < len) {
    state = (t[(state ^ data[pos]) & 0xff] ^ (state >>> 8)) >>> 0;
    pos += 1;
  }
  return (state ^ -1) >>> 0;
}

/** Computes incremental ISO 3309 / PKZIP CRC-32 over arbitrary byte slices. */
export function crc32(data: Uint8Array, previous = 0): number {
  if (NATIVE_CRC32 !== null) {
    return NATIVE_CRC32(data, previous) >>> 0;
  }
  return crc32Software(data, previous);
}

class LittleEndianWriter {
  readonly bytes: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(byteLength: number) {
    const buf = new ArrayBuffer(byteLength);
    this.bytes = new Uint8Array(buf);
    this.view = new DataView(buf);
  }

  u16(value: number): this {
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
    return this;
  }

  u32(value: number): this {
    this.view.setUint32(this.offset, value >>> 0, true);
    this.offset += 4;
    return this;
  }

  u64(value: bigint): this {
    this.view.setBigUint64(this.offset, value, true);
    this.offset += 8;
    return this;
  }
}

export type StreamingZipInput =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>;

export interface StreamingZipEntry {
  name: string;
  data: StreamingZipInput;
  size?: number | bigint;
  date?: Date;
  mode?: number;
}

interface DirectoryRecord {
  readonly nameBytes: Uint8Array;
  readonly crc: number;
  readonly size: bigint;
  readonly localOffset: bigint;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly unixMode: number;
  readonly zip64Sizes: boolean;
  readonly zip64Offset: boolean;
}

function encodeDosTimestamp(date: Date = new Date()): { dosTime: number; dosDate: number } {
  const yearOffset = Math.min(127, Math.max(0, date.getFullYear() - 1980));
  const dosDate = (yearOffset << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosTime, dosDate };
}

function sanitizeAndEncodeEntryPath(rawName: string): Uint8Array {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new RangeError('ZIP entry name must be a non-empty string.');
  }
  if (rawName.includes('\0')) {
    throw new RangeError('ZIP entry name cannot contain NUL bytes.');
  }
  const slashPath = rawName.replace(/\\/g, '/');
  if (slashPath.startsWith('/') || DRIVE_LETTER_PREFIX.test(slashPath)) {
    throw new RangeError(`ZIP entry name must be a relative path: "${rawName.slice(0, 64)}"`);
  }
  const body = slashPath.endsWith('/') ? slashPath.slice(0, -1) : slashPath;
  if (body.length === 0 || body.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new RangeError(`ZIP entry name contains unsafe path segments: "${rawName.slice(0, 64)}"`);
  }
  const encoded = UTF8_ENCODER.encode(slashPath);
  if (encoded.byteLength > MAX_ZIP_ENTRY_NAME_BYTES) {
    throw new RangeError(
      `ZIP entry name exceeds ${MAX_ZIP_ENTRY_NAME_BYTES} UTF-8 bytes (got ${encoded.byteLength}).`
    );
  }
  return encoded;
}

function inferEntryByteSize(entry: StreamingZipEntry): bigint | undefined {
  if (entry.size !== undefined) {
    if (typeof entry.size === 'bigint') {
      if (entry.size < 0n || entry.size > MAX_U64_BIG) {
        throw new RangeError(`Invalid ZIP entry size: ${entry.size}`);
      }
      return entry.size;
    }
    if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new RangeError(`Invalid ZIP entry size: ${String(entry.size)}`);
    }
    return BigInt(entry.size);
  }
  if (entry.data instanceof Uint8Array || entry.data instanceof ArrayBuffer) {
    return BigInt(entry.data.byteLength);
  }
  if (typeof Blob !== 'undefined' && entry.data instanceof Blob && Number.isSafeInteger(entry.data.size) && entry.data.size >= 0) {
    return BigInt(entry.data.size);
  }
  return undefined;
}

function serializeLocalHeader(nameLen: number, dosTime: number, dosDate: number, useZip64: boolean): Uint8Array {
  return new LittleEndianWriter(LFH_FIXED_BYTES)
    .u32(SIG_LOCAL_FILE_HEADER)
    .u16(useZip64 ? VERSION_ZIP64 : VERSION_STORE)
    .u16(GP_FLAG_DATA_DESCRIPTOR_AND_UTF8)
    .u16(METHOD_STORE)
    .u16(dosTime)
    .u16(dosDate)
    .u32(0)
    .u32(useZip64 ? U32_SENTINEL : 0)
    .u32(useZip64 ? U32_SENTINEL : 0)
    .u16(nameLen)
    .u16(useZip64 ? LFH_ZIP64_EXTRA_BYTES : 0).bytes;
}

function serializeLocalZip64Extra(): Uint8Array {
  return new LittleEndianWriter(LFH_ZIP64_EXTRA_BYTES)
    .u16(EXTRA_TAG_ZIP64)
    .u16(16)
    .u64(0n)
    .u64(0n).bytes;
}

function serializeDataDescriptor(crc: number, byteSize: bigint, useZip64: boolean): Uint8Array {
  if (useZip64) {
    return new LittleEndianWriter(24).u32(SIG_DATA_DESCRIPTOR).u32(crc).u64(byteSize).u64(byteSize).bytes;
  }
  const size32 = Number(byteSize) >>> 0;
  return new LittleEndianWriter(16).u32(SIG_DATA_DESCRIPTOR).u32(crc).u32(size32).u32(size32).bytes;
}

function centralZip64ExtraBytes(rec: DirectoryRecord): number {
  const payload = (rec.zip64Sizes ? 16 : 0) + (rec.zip64Offset ? 8 : 0);
  return payload > 0 ? payload + 4 : 0;
}

function serializeCentralHeader(rec: DirectoryRecord, extraLen: number): Uint8Array {
  const version = extraLen > 0 ? VERSION_ZIP64 : VERSION_STORE;
  return new LittleEndianWriter(CDH_FIXED_BYTES)
    .u32(SIG_CENTRAL_FILE_HEADER)
    .u16(VERSION_MADE_BY_UNIX | version)
    .u16(version)
    .u16(GP_FLAG_DATA_DESCRIPTOR_AND_UTF8)
    .u16(METHOD_STORE)
    .u16(rec.dosTime)
    .u16(rec.dosDate)
    .u32(rec.crc)
    .u32(rec.zip64Sizes ? U32_SENTINEL : Number(rec.size))
    .u32(rec.zip64Sizes ? U32_SENTINEL : Number(rec.size))
    .u16(rec.nameBytes.byteLength)
    .u16(extraLen)
    .u16(0)
    .u16(0)
    .u16(0)
    .u32((rec.unixMode << 16) >>> 0)
    .u32(rec.zip64Offset ? U32_SENTINEL : Number(rec.localOffset)).bytes;
}

function serializeCentralZip64Extra(rec: DirectoryRecord, extraLen: number): Uint8Array {
  const writer = new LittleEndianWriter(extraLen).u16(EXTRA_TAG_ZIP64).u16(extraLen - 4);
  if (rec.zip64Sizes) writer.u64(rec.size).u64(rec.size);
  if (rec.zip64Offset) writer.u64(rec.localOffset);
  return writer.bytes;
}

function serializeZip64Trailer(entryCount: bigint, cdBytes: bigint, cdOffset: bigint): Uint8Array {
  return new LittleEndianWriter(ZIP64_EOCD_BYTES + ZIP64_LOCATOR_BYTES)
    .u32(SIG_ZIP64_EOCD)
    .u64(BigInt(ZIP64_EOCD_BYTES - 12))
    .u16(VERSION_MADE_BY_UNIX | VERSION_ZIP64)
    .u16(VERSION_ZIP64)
    .u32(0)
    .u32(0)
    .u64(entryCount)
    .u64(entryCount)
    .u64(cdBytes)
    .u64(cdOffset)
    .u32(SIG_ZIP64_EOCD_LOCATOR)
    .u32(0)
    .u64(cdOffset + cdBytes)
    .u32(1).bytes;
}

function serializeEndOfCentralDir(entryCount: bigint, cdBytes: bigint, cdOffset: bigint): Uint8Array {
  const countField = entryCount >= MAX_U16_BIG ? U16_SENTINEL : Number(entryCount);
  const sizeField = cdBytes >= MAX_U32_BIG ? U32_SENTINEL : Number(cdBytes);
  const offsetField = cdOffset >= MAX_U32_BIG ? U32_SENTINEL : Number(cdOffset);
  return new LittleEndianWriter(EOCD_BYTES)
    .u32(SIG_EOCD)
    .u16(0)
    .u16(0)
    .u16(countField)
    .u16(countField)
    .u32(sizeField)
    .u32(offsetField)
    .u16(0).bytes;
}

async function* readChunks(source: StreamingZipInput): AsyncGenerator<Uint8Array, void, undefined> {
  if (source instanceof Uint8Array) {
    if (source.byteLength > 0) yield source;
    return;
  }
  if (source instanceof ArrayBuffer) {
    if (source.byteLength > 0) yield new Uint8Array(source);
    return;
  }
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    if (typeof source.stream === 'function') {
      yield* readChunks(source.stream());
    } else {
      const buf = await source.arrayBuffer();
      if (buf.byteLength > 0) yield new Uint8Array(buf);
    }
    return;
  }
  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = source.getReader();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value && chunk.value.byteLength > 0) yield chunk.value;
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (Symbol.asyncIterator in source) {
    for await (const chunk of source as AsyncIterable<Uint8Array>) {
      if (chunk && chunk.byteLength > 0) yield chunk;
    }
    return;
  }
  if (Symbol.iterator in source) {
    for (const chunk of source as Iterable<Uint8Array>) {
      if (chunk && chunk.byteLength > 0) yield chunk;
    }
  }
}

/** Streams APPNOTE 6.3.10 STORE ZIP / ZIP64 chunks incrementally with bounded central-directory memory. */
export async function* streamZip(
  entries: Iterable<StreamingZipEntry> | AsyncIterable<StreamingZipEntry>
): AsyncGenerator<Uint8Array, void, undefined> {
  const directory: DirectoryRecord[] = [];
  let cursorOffset = 0n;

  for await (const entry of entries) {
    if (directory.length >= MAX_STREAMING_ZIP_ENTRIES) {
      throw new RangeError(`ZIP entry count exceeds ${MAX_STREAMING_ZIP_ENTRIES} limit.`);
    }
    const nameBytes = sanitizeAndEncodeEntryPath(entry.name);
    const declaredSize = inferEntryByteSize(entry);
    const localZip64 = declaredSize === undefined || declaredSize >= MAX_U32_BIG;
    const { dosTime, dosDate } = encodeDosTimestamp(entry.date);
    const localOffset = cursorOffset;

    yield serializeLocalHeader(nameBytes.byteLength, dosTime, dosDate, localZip64);
    yield nameBytes;
    cursorOffset += BigInt(LFH_FIXED_BYTES + nameBytes.byteLength);
    if (localZip64) {
      yield serializeLocalZip64Extra();
      cursorOffset += BigInt(LFH_ZIP64_EXTRA_BYTES);
    }

    let runningCrc = 0;
    let actualSize = 0n;
    for await (const chunk of readChunks(entry.data)) {
      yield chunk;
      runningCrc = crc32(chunk, runningCrc);
      actualSize += BigInt(chunk.byteLength);
    }

    if (declaredSize !== undefined && actualSize !== declaredSize) {
      throw new RangeError(
        `ZIP entry "${entry.name.slice(0, 64)}" declared ${declaredSize} bytes but produced ${actualSize}.`
      );
    }
    if (!localZip64 && actualSize >= MAX_U32_BIG) {
      throw new RangeError(
        `ZIP entry "${entry.name.slice(0, 64)}" outgrew its classic 32-bit local header.`
      );
    }
    cursorOffset += actualSize;

    const dd = serializeDataDescriptor(runningCrc, actualSize, localZip64);
    yield dd;
    cursorOffset += BigInt(dd.byteLength);

    directory.push({
      nameBytes,
      crc: runningCrc,
      size: actualSize,
      localOffset,
      dosTime,
      dosDate,
      unixMode: entry.mode ?? DEFAULT_POSIX_FILE_MODE,
      zip64Sizes: localZip64 || actualSize >= MAX_U32_BIG,
      zip64Offset: localOffset >= MAX_U32_BIG,
    });
  }

  const cdStart = cursorOffset;
  let cdSize = 0n;
  for (const rec of directory) {
    const extraLen = centralZip64ExtraBytes(rec);
    const header = serializeCentralHeader(rec, extraLen);
    yield header;
    yield rec.nameBytes;
    cdSize += BigInt(header.byteLength + rec.nameBytes.byteLength);
    if (extraLen > 0) {
      const extra = serializeCentralZip64Extra(rec, extraLen);
      yield extra;
      cdSize += BigInt(extra.byteLength);
    }
  }

  const totalCount = BigInt(directory.length);
  if (totalCount >= MAX_U16_BIG || cdSize >= MAX_U32_BIG || cdStart >= MAX_U32_BIG) {
    yield serializeZip64Trailer(totalCount, cdSize, cdStart);
  }
  yield serializeEndOfCentralDir(totalCount, cdSize, cdStart);
}

/** Exposes {@link streamZip} as a pull-driven Web `ReadableStream<Uint8Array>`. */
export function streamZipReadable(
  entries: Iterable<StreamingZipEntry> | AsyncIterable<StreamingZipEntry>
): ReadableStream<Uint8Array> {
  const gen = streamZip(entries);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const step = await gen.next();
        if (step.done) {
          controller.close();
        } else {
          controller.enqueue(step.value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      await gen.return?.();
    },
  });
}
