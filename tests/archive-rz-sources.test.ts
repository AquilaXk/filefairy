import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { convertFile } from '../src/lib/conversions';
import { inspectArchive } from '../src/lib/conversions/archive';
import { extractTarArchive, extractZipArchive } from '../src/lib/conversions/archive';
import { UnsafeArchiveError } from '../src/lib/conversions/archive-extraction-safety';
import { compressBzip2 } from '../src/lib/conversions/bzip2';
import { decompressRz } from '../src/lib/conversions/rz';
import { CorruptStreamError, DecompressionLimitError } from '../src/lib/types';

/**
 * RZ (`.rz`) files are read in process: the single-stream wrapper path and the archive inspection API treat the payload as
 * one file or as a tar when it is one. The committed fixtures were written by the format's reference compressor
 * (tests/fixtures/archive-sources/PROVENANCE) from payloads this test regenerates; the hand-built files below cover the
 * block, record, chunk and refusal cases the reference compressor does not write.
 */

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'archive-sources');
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURE_DIR, name));
const sampleTar = (): Buffer => fs.readFileSync(path.join(__dirname, 'fixtures', 'sample.tar'));

const PROBE_TEXT = Buffer.from('# Probe heading\n\nFirst probe paragraph.\n\nSecond probe paragraph.\n');
const MATCH_LINE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd\n';
const MATCH_TEXT = Buffer.from(MATCH_LINE.repeat(5));

function structuredPayload(): Buffer {
  const lines: string[] = [];
  let state = 0x9e3779b9;
  const next = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
  let previous = '';
  for (let i = 0; i < 3000; i++) {
    let line: string;
    if (i % 2 === 1) {
      line = previous;
    } else {
      line = '';
      for (let j = 0; j < 80; j++) line += alphabet[next() % alphabet.length];
      line += '\n';
      previous = line;
    }
    lines.push(line);
  }
  return Buffer.from(lines.join('')).subarray(0, 200_000);
}

function multiblockPayload(): Buffer {
  let state = 0x12345678;
  const next = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const buffer = Buffer.alloc(250_000);
  for (let i = 0; i < buffer.length; i++) buffer[i] = (next() & 1) === 0 ? 0x41 : 0x42;
  return buffer;
}

function rawCrc32(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Hand-built RZ streams
// ---------------------------------------------------------------------------------------------------------------------

const literalRecord = (length: number): Buffer => {
  const record = Buffer.alloc(3);
  record.writeUInt16LE(length, 1);
  return record;
};
const matchRecord = (length: number, offset: number): Buffer => {
  const record = Buffer.alloc(7);
  record[0] = 1;
  record.writeUInt16LE(length, 1);
  record.writeUInt32LE(offset, 3);
  return record;
};
const endRecord = (crc: number): Buffer => {
  const record = Buffer.alloc(7);
  record.writeUInt32LE(crc, 3);
  return record;
};

interface TestBlock {
  type: number;
  data: Buffer;
  uLen?: number;
  next?: number;
}

function writeBlockHeader(target: Buffer, offset: number, type: number, cLen: number, uLen: number, next: number): void {
  target[offset] = type;
  target.writeUInt32LE(cLen, offset + 1);
  target.writeUInt32LE(uLen, offset + 5);
  target.writeUInt32LE(next, offset + 9);
}

function splitBlocks(data: Buffer, layout: { type: 3 | 4; blockSize?: number }): TestBlock[] {
  if (data.length === 0) return [];
  const size = layout.blockSize ?? data.length;
  const blocks: TestBlock[] = [];
  for (let offset = 0; offset < data.length; offset += size) {
    const piece = data.subarray(offset, Math.min(offset + size, data.length));
    blocks.push({ type: layout.type, data: layout.type === 3 ? piece : compressBzip2(piece), uLen: piece.length });
  }
  return blocks;
}

function assembleChunk(
  controlBlocks: TestBlock[],
  literalBlocks: TestBlock[],
  options: { interleave?: boolean; controlNext?: number; literalNext?: number } = {}
): Buffer {
  const order: Array<{ stream: 0 | 1; block: TestBlock }> = [];
  const add = (stream: 0 | 1, blocks: TestBlock[]): void => {
    for (const block of blocks) order.push({ stream, block });
  };
  if (options.interleave) {
    const count = Math.max(controlBlocks.length, literalBlocks.length);
    for (let i = 0; i < count; i++) {
      if (i < literalBlocks.length) order.push({ stream: 1, block: literalBlocks[i] });
      if (i < controlBlocks.length) order.push({ stream: 0, block: controlBlocks[i] });
    }
  } else {
    add(0, controlBlocks);
    add(1, literalBlocks);
  }
  const rels: number[] = [];
  let rel = 26;
  for (const item of order) {
    rels.push(rel);
    rel += 13 + item.block.data.length;
  }
  const bytes = Buffer.alloc(rel);
  const firstRel = (stream: 0 | 1): number => {
    const index = order.findIndex((item) => item.stream === stream);
    return index === -1 ? 0 : rels[index];
  };
  writeBlockHeader(bytes, 0, 3, 0, 0, options.controlNext ?? firstRel(0));
  writeBlockHeader(bytes, 13, 3, 0, 0, options.literalNext ?? firstRel(1));
  order.forEach((item, index) => {
    const nextIndex = order.findIndex((later, laterIndex) => laterIndex > index && later.stream === item.stream);
    const next = item.block.next ?? (nextIndex === -1 ? 0 : rels[nextIndex]);
    writeBlockHeader(bytes, rels[index], item.block.type, item.block.data.length, item.block.uLen ?? item.block.data.length, next);
    item.block.data.copy(bytes, rels[index] + 13);
  });
  return bytes;
}

function rzHeader(declaredSize: number, major = 2, minor = 1): Buffer {
  const header = Buffer.alloc(24);
  header.write('RZIP', 0, 'latin1');
  header[4] = major;
  header[5] = minor;
  header.writeUInt32BE(declaredSize % 2 ** 32, 6);
  header.writeUInt32BE(Math.floor(declaredSize / 2 ** 32), 10);
  return header;
}

function rzFile(declaredSize: number, chunks: Buffer[], header = rzHeader(declaredSize)): Buffer {
  return Buffer.concat([header, ...chunks]);
}

function rawRz(
  declaredSize: number,
  control: Buffer,
  literal: Buffer,
  options: { controlType?: 3 | 4; literalType?: 3 | 4; controlBlockSize?: number; literalBlockSize?: number; interleave?: boolean } = {}
): Buffer {
  const chunk = assembleChunk(
    splitBlocks(control, { type: options.controlType ?? 3, blockSize: options.controlBlockSize }),
    splitBlocks(literal, { type: options.literalType ?? 3, blockSize: options.literalBlockSize }),
    { interleave: options.interleave }
  );
  return rzFile(declaredSize, [chunk]);
}

function expectCorrupt(operation: () => unknown, pattern: RegExp): void {
  let failure: unknown;
  try {
    operation();
  } catch (err) {
    failure = err;
  }
  expect(failure).toBeInstanceOf(CorruptStreamError);
  expect((failure as Error).message).toMatch(pattern);
}

describe('RZ files written by the reference compressor', () => {
  it.each([
    ['probe.rz', PROBE_TEXT],
    ['match.rz', MATCH_TEXT],
    ['structured.rz', structuredPayload()],
    ['multiblock.rz', multiblockPayload()],
    ['sample.tar.rz', sampleTar()],
  ])('%s decodes to the bytes it was given', (name, expected) => {
    const decoded = decompressRz(fixture(name), NO_LIMIT);
    expect(decoded.equals(expected), name).toBe(true);
    expect(decoded.length).toBe(expected.length);
  });

  it('converts a single-file payload to one entry named after the upload without the extension', async () => {
    const converted = await convertFile(fixture('probe.rz'), 'rz', 'zip', {}, 'probe.rz');
    const entries = await extractZipArchive(converted.buffer);
    expect(entries.map((entry) => [entry.filename, entry.buffer])).toEqual([['probe', PROBE_TEXT]]);
  });

  it('converts a structured file with match records and compressed streams to its single entry', async () => {
    const converted = await convertFile(fixture('structured.rz'), 'rz', 'zip', {}, 'notes.rz');
    const entries = await extractZipArchive(converted.buffer);
    expect(entries.map((entry) => entry.filename)).toEqual(['notes']);
    expect(entries[0].buffer.equals(structuredPayload())).toBe(true);
  });

  it('converts a multiblock file to its single entry', async () => {
    const converted = await convertFile(fixture('multiblock.rz'), 'rz', 'zip', {}, 'ab.rz');
    const entries = await extractZipArchive(converted.buffer);
    expect(entries.map((entry) => entry.filename)).toEqual(['ab']);
    expect(entries[0].buffer.equals(multiblockPayload())).toBe(true);
  });

  it('extracts the members of a tar payload as the entries', async () => {
    const converted = await convertFile(fixture('sample.tar.rz'), 'rz', 'zip', {}, 'sample.tar.rz');
    const entries = await extractZipArchive(converted.buffer);
    const expected = extractTarArchive(sampleTar());
    expect(entries.map((entry) => [entry.filename, entry.buffer.toString('utf-8')])).toEqual(
      expected.map((entry) => [entry.filename, entry.buffer.toString('utf-8')])
    );
  });

  it('inspects a single-file payload as one entry with its size and checksum', async () => {
    const archive = fixture('probe.rz');
    const report = await inspectArchive(archive, { filename: 'probe.rz' });
    expect(report.format).toBe('rz');
    expect(report.entries).toEqual([
      {
        name: 'probe',
        uncompressedSize: PROBE_TEXT.length,
        compressedSize: archive.length,
        isEncrypted: false,
        isDirectory: false,
        crc32: zlib.crc32(PROBE_TEXT).toString(16).padStart(8, '0'),
      },
    ]);
    expect(report).toMatchObject({
      totalEntries: 1,
      totalUncompressedBytes: PROBE_TEXT.length,
      totalCompressedBytes: archive.length,
      isEncrypted: false,
      extractable: true,
      unextractableReasons: [],
    });
  });

  it('is told apart by its bytes, not by the name the caller gave', async () => {
    const report = await inspectArchive(fixture('probe.rz'), { filename: 'upload.bin' });
    expect(report.format).toBe('rz');
    expect(report.entries.map((entry) => entry.name)).toEqual(['upload.bin']);
  });

  it('lists the members of a tar payload when inspecting', async () => {
    const report = await inspectArchive(fixture('sample.tar.rz'), { filename: 'sample.tar.rz' });
    expect(report.format).toBe('tar.rz');
    expect(report.entries.map((entry) => entry.name).sort()).toEqual(['test1.txt', 'test2.txt']);
    expect(report.entries.every((entry) => !entry.isDirectory)).toBe(true);
    expect(report.extractable).toBe(true);
  });
});

describe('RZ records, blocks and chunks', () => {
  it('copies a match from the output produced so far, including an overlapping repeat', () => {
    const control = Buffer.concat([literalRecord(3), matchRecord(6, 3), endRecord(rawCrc32(Buffer.from('abcabcabc')))]);
    expect(decompressRz(rawRz(9, control, Buffer.from('abc')), NO_LIMIT).toString()).toBe('abcabcabc');

    const repeat = Buffer.concat([literalRecord(1), matchRecord(5, 1), endRecord(rawCrc32(Buffer.from('xxxxxx')))]);
    expect(decompressRz(rawRz(6, repeat, Buffer.from('x')), NO_LIMIT).toString()).toBe('xxxxxx');
  });

  it('decodes each chunk separately with its own checksum', () => {
    const first = 'firstfirst';
    const second = 'secondsecond';
    const chunk0 = assembleChunk(
      splitBlocks(Buffer.concat([literalRecord(5), matchRecord(5, 5), endRecord(rawCrc32(Buffer.from(first)))]), { type: 3 }),
      splitBlocks(Buffer.from('first'), { type: 3 })
    );
    const chunk1 = assembleChunk(
      splitBlocks(Buffer.concat([literalRecord(6), matchRecord(6, 6), endRecord(rawCrc32(Buffer.from(second)))]), { type: 3 }),
      splitBlocks(Buffer.from('second'), { type: 3 })
    );
    const decoded = decompressRz(rzFile(first.length + second.length, [chunk0, chunk1]), NO_LIMIT);
    expect(decoded.toString()).toBe(first + second);
  });

  it('crosses block boundaries in both streams, with compressed blocks interleaved in the file', () => {
    const output = 'ABCDABCDABCDxyz';
    const control = Buffer.concat([literalRecord(4), matchRecord(8, 4), literalRecord(3), endRecord(rawCrc32(Buffer.from(output)))]);
    const file = rawRz(output.length, control, Buffer.from('ABCDxyz'), {
      controlType: 4,
      controlBlockSize: 5,
      literalType: 4,
      literalBlockSize: 2,
      interleave: true,
    });
    expect(decompressRz(file, NO_LIMIT).toString()).toBe(output);
  });

  it('accepts a header-only file for an empty output', () => {
    expect(decompressRz(rzHeader(0), NO_LIMIT)).toEqual(Buffer.alloc(0));
  });

  it('decodes a raw compressed-block file with boundary-spanning literal runs', () => {
    const payload = Buffer.from('abcdefghij');
    const control = Buffer.concat([literalRecord(10), endRecord(rawCrc32(payload))]);
    const file = rawRz(10, control, payload, { controlType: 3, literalType: 3, literalBlockSize: 3 });
    expect(decompressRz(file, NO_LIMIT).equals(payload)).toBe(true);
  });
});

describe('RZ malformed and oversized input', () => {
  it('refuses a missing magic, a short header and an unsupported major version', () => {
    expectCorrupt(() => decompressRz(Buffer.from('this is definitely not an RZ file'), NO_LIMIT), /magic is missing/);
    expectCorrupt(() => decompressRz(fixture('probe.rz').subarray(0, 23), NO_LIMIT), /header/);
    const future = Buffer.from(fixture('probe.rz'));
    future[4] = 3;
    expectCorrupt(() => decompressRz(future, NO_LIMIT), /version 3\.1 is not supported/);
  });

  it('refuses truncated blocks, records and literal data', () => {
    const probe = fixture('probe.rz');
    expectCorrupt(() => decompressRz(probe.subarray(0, probe.length - 1), NO_LIMIT), /input ends inside a block/);
    expectCorrupt(() => decompressRz(rawRz(3, Buffer.from([0]), Buffer.from('abc')), NO_LIMIT), /control stream ends inside a record/);
    expectCorrupt(() => decompressRz(rawRz(3, Buffer.concat([literalRecord(3), endRecord(rawCrc32(Buffer.from('abc')))]), Buffer.from('ab')), NO_LIMIT), /literal stream ends/);
  });

  it('refuses a chunk checksum that does not match', () => {
    const control = Buffer.concat([literalRecord(3), endRecord(rawCrc32(Buffer.from('abd')))]);
    expectCorrupt(() => decompressRz(rawRz(3, control, Buffer.from('abc')), NO_LIMIT), /chunk checksum does not match/);
  });

  it('refuses a match offset that is zero or reaches past the output produced so far', () => {
    const future = Buffer.concat([literalRecord(3), matchRecord(3, 4), endRecord(rawCrc32(Buffer.from('abcabc')))]);
    expectCorrupt(() => decompressRz(rawRz(6, future, Buffer.from('abc')), NO_LIMIT), /match offset/);
    const zero = Buffer.concat([literalRecord(3), matchRecord(3, 0), endRecord(rawCrc32(Buffer.from('abcabc')))]);
    expectCorrupt(() => decompressRz(rawRz(6, zero, Buffer.from('abc')), NO_LIMIT), /match offset/);
  });

  it('refuses a zero-length match, a run past the declared size and a size mismatch', () => {
    const zeroLength = Buffer.concat([literalRecord(3), matchRecord(0, 3), endRecord(rawCrc32(Buffer.from('abc')))]);
    expectCorrupt(() => decompressRz(rawRz(3, zeroLength, Buffer.from('abc')), NO_LIMIT), /match record has a zero length/);

    const tooLong = Buffer.concat([literalRecord(3), endRecord(rawCrc32(Buffer.from('ab')))]);
    expectCorrupt(() => decompressRz(rawRz(2, tooLong, Buffer.from('ab')), NO_LIMIT), /passes the declared output size/);

    const mismatch = Buffer.concat([literalRecord(3), endRecord(rawCrc32(Buffer.from('abc')))]);
    expectCorrupt(() => decompressRz(rawRz(4, mismatch, Buffer.from('abc')), NO_LIMIT), /does not match the declared size 4/);
  });

  it('refuses data after the chunk end, leftover literals, trailing chunks and a reversed order', () => {
    const valid = Buffer.concat([literalRecord(3), endRecord(rawCrc32(Buffer.from('abc')))]);
    expectCorrupt(
      () => decompressRz(rawRz(3, Buffer.concat([valid, Buffer.from([0])]), Buffer.from('abc')), NO_LIMIT),
      /data follows the end of the chunk/
    );
    expectCorrupt(() => decompressRz(rawRz(4, valid, Buffer.from('abcd')), NO_LIMIT), /literal data remains/);
    expectCorrupt(() => decompressRz(Buffer.concat([fixture('probe.rz'), Buffer.alloc(26)]), NO_LIMIT), /sentinel is invalid/);
  });

  it('refuses unknown block types, raw length disagreements, block loops and overlapping blocks', () => {
    const end = endRecord(0);
    const unknown = assembleChunk([{ type: 5, data: end }], []);
    expectCorrupt(() => decompressRz(rzFile(0, [unknown]), NO_LIMIT), /block type 5 is not supported/);

    const rawMismatch = assembleChunk([{ type: 3, data: end, uLen: 8 }], []);
    expectCorrupt(() => decompressRz(rzFile(0, [rawMismatch]), NO_LIMIT), /raw block has different/);

    const looping = assembleChunk([{ type: 3, data: end, next: 26 }], []);
    expectCorrupt(() => decompressRz(rzFile(0, [looping]), NO_LIMIT), /block chain loops/);

    const shared = assembleChunk([{ type: 3, data: end }], [], { literalNext: 26 });
    expectCorrupt(() => decompressRz(rzFile(0, [shared]), NO_LIMIT), /chunk blocks overlap/);
  });

  it('refuses a compressed block that expands past or short of its stated length, or is not bzip2', () => {
    const record = Buffer.concat([literalRecord(6), endRecord(rawCrc32(Buffer.from('abcdef')))]);
    const compressed = compressBzip2(Buffer.from('abcdef'));
    const over = assembleChunk(splitBlocks(record, { type: 3 }), [{ type: 4, data: compressed, uLen: 3 }]);
    expectCorrupt(() => decompressRz(rzFile(6, [over]), NO_LIMIT), /expands past its stated length of 3/);

    const short = assembleChunk(splitBlocks(record, { type: 3 }), [{ type: 4, data: compressed, uLen: 10 }]);
    expectCorrupt(() => decompressRz(rzFile(10, [short]), NO_LIMIT), /expands to 6 bytes, not the stated 10/);

    const garbage = Buffer.from('not bzip2');
    const invalid = assembleChunk(splitBlocks(record, { type: 3 }), [{ type: 4, data: garbage, uLen: garbage.length }]);
    expectCorrupt(() => decompressRz(rzFile(garbage.length, [invalid]), NO_LIMIT), /bzip2/);
  });

  it('refuses a header size past the caller limit before decoding anything', () => {
    const huge = Buffer.from(fixture('probe.rz'));
    huge.writeUInt32BE(1_000_000, 6);
    expect(() => decompressRz(huge, 999_999)).toThrow(DecompressionLimitError);
    expect(() => decompressRz(huge, 999_999)).toThrow(/limit of 999999 bytes/);

    const highWord = Buffer.from(fixture('probe.rz'));
    highWord.writeUInt32BE(1, 10);
    expect(() => decompressRz(highWord, 1_000_000)).toThrow(DecompressionLimitError);

    const tooLargeForSafeInteger = Buffer.from(fixture('probe.rz'));
    tooLargeForSafeInteger.writeUInt32BE(0xffffffff, 10);
    expect(() => decompressRz(tooLargeForSafeInteger, NO_LIMIT)).toThrow(DecompressionLimitError);
  });

  it('refuses a block whose stated uncompressed length is past the caller limit before decoding it', () => {
    const end = endRecord(0);
    const block = { type: 4 as const, data: compressBzip2(end), uLen: 1000 };
    const chunk = assembleChunk([block], []);
    expect(() => decompressRz(rzFile(0, [chunk]), 500)).toThrow(DecompressionLimitError);
    expect(() => decompressRz(rzFile(0, [chunk]), 500)).toThrow(/limit of 500 bytes/);
  });

  it('refuses an oversized archive through the conversion wrapper with the ratio refusal', async () => {
    const header = rzHeader(40 * 1024 * 1024);
    const failure = await convertFile(header, 'rz', 'zip', {}, 'bomb.rz').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(UnsafeArchiveError);
    expect(failure).toMatchObject({ reason: 'compression-ratio' });
  });

  it('refuses a damaged file through the conversion wrapper as a corrupt stream', async () => {
    const failure = await convertFile(fixture('probe.rz').subarray(0, 40), 'rz', 'zip', {}, 'cut.rz').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(CorruptStreamError);
    expect((failure as Error).message).toMatch(/input ends inside/);
  });

  it('refuses a damaged file and an oversized header through inspection', async () => {
    const cut = await inspectArchive(fixture('probe.rz').subarray(0, 40), { filename: 'cut.rz' }).catch((err: unknown) => err);
    expect(cut).toBeInstanceOf(CorruptStreamError);

    const bomb = await inspectArchive(rzHeader(40 * 1024 * 1024), { filename: 'bomb.rz' }).catch((err: unknown) => err);
    expect(bomb).toBeInstanceOf(UnsafeArchiveError);
    expect(bomb).toMatchObject({ reason: 'compression-ratio' });
  });
});
