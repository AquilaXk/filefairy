import { describe, expect, it, vi } from 'vitest';
import {
  ACE_METHOD_BLOCKED,
  ACE_METHOD_LZ77,
  AceDecompressor,
  decompressAceComment,
} from '../src/lib/conversions/archive-ace-codec';
import { AceBlowfish } from '../src/lib/conversions/archive-ace-blowfish';
import { extractAceArchive, readAceArchive } from '../src/lib/conversions/archive-ace-reader';
import { extractAlzArchive, isAlzArchive, readAlzArchive } from '../src/lib/conversions/archive-alz-reader';
import { extractArcArchive, isArcArchive, readArcArchive } from '../src/lib/conversions/archive-arc-reader';
import { compressBzip2, decodeBzip2BlockProbe } from '../src/lib/conversions/bzip2';
import { convertFile } from '../src/lib/conversions';
import {
  ArchiveEntryCollisionError,
  ConversionFailedError,
  CorruptStreamError,
  DecompressionLimitError,
  UnsupportedArchiveMethodError,
} from '../src/lib/types';
import {
  AceBitWriter,
  writeAceCode,
  writeAceGolombRice,
  writeAceHuffmanTree,
  writeAceLiterals,
  writeAceLz77Header,
  writeAceSoundHeader,
} from './helpers/ace-bits';
import {
  ACE_ATTR_DIRECTORY,
  ACE_FLAG_ADDSIZE,
  ACE_FLAG_COMMENT,
  ACE_FLAG_NTSECURITY,
  aceCrc32,
  buildAceArchive,
  buildStoredAce,
} from './helpers/ace-archive';
import { ALZ_ATTR_DIRECTORY, buildAlzArchive } from './helpers/alz-archive';
import {
  ARC_METHOD_CRUNCHED_LZW,
  ARC_METHOD_PACKED,
  ARC_METHOD_SQUEEZED,
  ARC_METHOD_STORED,
  buildArcArchive,
} from './helpers/arc-archive';

/**
 * Edge cases of the in-process archive readers and the bzip2 block probe that the real-fixture suites do not reach: the
 * ACE compressed modes (delta, EXE, SOUND, PIC), comment streams, Blowfish block alignment; ALZ entry selection,
 * collisions and size-field checks; ARC header markers, malformed codec streams and collisions.
 */

const DICTIONARY_SIZE = 1 << 16;
const TYPE_MAIN = 0;
const TYPE_FILE32 = 1;
const TYPE_RECOVERY32 = 2;
const TYPE_FILE64 = 3;
const TYPE_UNKNOWN = 6;
const FLAG_64BIT = 1 << 2;
/** The main-header fixed fields (26 bytes) plus the advert size byte that follows them. */
const MAIN_FIXED_BYTES = 27;
const FILE_FIXED_BYTES = 31;

/** A record as the ACE container writes it: the lower 16 bits of the ACE CRC-32 of the body, the body length, the body. */
function aceRecord(body: Buffer): Buffer {
  const record = Buffer.alloc(4 + body.length);
  record.writeUInt16LE(aceCrc32(body) & 0xffff, 0);
  record.writeUInt16LE(body.length, 2);
  body.copy(record, 4);
  return record;
}

function mainRecord(flags: number, extra: Buffer = Buffer.alloc(0)): Buffer {
  const body = Buffer.alloc(MAIN_FIXED_BYTES + extra.length);
  body[0] = TYPE_MAIN;
  body.writeUInt16LE(flags, 1);
  body.write('**ACE**', 3, 'latin1');
  body[10] = 10;
  body[11] = 20;
  body[12] = 2;
  body[26] = 0;
  extra.copy(body, MAIN_FIXED_BYTES);
  return aceRecord(body);
}

function storedFileRecord(name: string, data: Buffer, flags = ACE_FLAG_ADDSIZE, extra: Buffer = Buffer.alloc(0)): Buffer {
  const nameBytes = Buffer.from(name, 'latin1');
  const body = Buffer.alloc(FILE_FIXED_BYTES + nameBytes.length + extra.length);
  body[0] = TYPE_FILE32;
  body.writeUInt16LE(flags, 1);
  body.writeUInt32LE(data.length, 3);
  body.writeUInt32LE(data.length, 7);
  body.writeUInt32LE(0x20, 15);
  body.writeUInt32LE(aceCrc32(data), 19);
  body.writeUInt16LE(nameBytes.length, 29);
  nameBytes.copy(body, FILE_FIXED_BYTES);
  extra.copy(body, FILE_FIXED_BYTES + nameBytes.length);
  return Buffer.concat([aceRecord(body), data]);
}

/** A compressed ACE comment holding `text.length` copies of `symbol`. */
function aceComment(symbol: number, text: string): Buffer {
  const writer = new AceBitWriter();
  writer.writeBits(text.length, 15);
  writeAceHuffmanTree(writer, [[symbol, 1]] as const, 284);
  for (let i = 0; i < text.length; i++) writeAceCode(writer, 1);
  const compressed = writer.finish();
  const sizes = Buffer.alloc(2);
  sizes.writeUInt16LE(compressed.length, 0);
  return Buffer.concat([sizes, compressed]);
}

async function failureOf(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the operation to fail');
}

/** Writes a blocked-stream mode switch: a one-symbol LZ77 chunk holding the type code and the next mode's fields. */
function writeModeSwitch(writer: AceBitWriter, mode: number, extra: (w: AceBitWriter) => void = () => undefined): void {
  writeAceLz77Header(writer, [[283, 1]] as const, 1);
  writeAceCode(writer, 1);
  writer.writeBits(mode, 8);
  extra(writer);
}

describe('ACE decompression modes and comment stream', () => {
  it('decodes a compressed comment with literals and a back-reference', () => {
    const writer = new AceBitWriter();
    writer.writeBits(4, 15);
    writeAceHuffmanTree(writer, [[65, 1], [66, 2], [256, 3]] as const, 284);
    writeAceCode(writer, 1);
    writeAceCode(writer, 2);
    writeAceCode(writer, 3);
    expect(decompressAceComment(writer.finish()).toString('latin1')).toBe('ABAB');
  });

  it('rejects a comment whose back-reference leaves the comment', () => {
    const writer = new AceBitWriter();
    writer.writeBits(4, 15);
    writeAceHuffmanTree(writer, [[256, 1], [65, 2]] as const, 284);
    writeAceCode(writer, 1);
    expect(() => decompressAceComment(writer.finish())).toThrow(/comment back-reference is out of range/);
  });

  it('decodes literal LZ77 and blocked streams, rejects a mode switch and an unknown method', () => {
    const writer = new AceBitWriter();
    writeAceLiterals(writer, Buffer.from('abc'));
    const compressed = writer.finish();
    expect(new AceDecompressor().decompress(ACE_METHOD_LZ77, compressed, 3, DICTIONARY_SIZE).toString()).toBe('abc');
    expect(new AceDecompressor().decompress(ACE_METHOD_BLOCKED, compressed, 3, DICTIONARY_SIZE).toString()).toBe('abc');
    expect(new AceDecompressor().decompress(ACE_METHOD_LZ77, compressed, 0, DICTIONARY_SIZE)).toEqual(Buffer.alloc(0));
    expect(() => new AceDecompressor().decompress(99, compressed, 3, DICTIONARY_SIZE)).toThrow(/unknown compression method 99/);

    const switching = new AceBitWriter();
    writeAceLz77Header(switching, [[97, 1], [98, 2], [283, 3]] as const, 3);
    writeAceCode(switching, 1);
    writeAceCode(switching, 2);
    writeAceCode(switching, 3);
    switching.writeBits(0, 8);
    const switchingFailure = (() => {
      try {
        new AceDecompressor().decompress(ACE_METHOD_LZ77, switching.finish(), 5, DICTIONARY_SIZE);
      } catch (error) {
        return error as Error;
      }
      return null;
    })();
    expect(switchingFailure).toBeInstanceOf(CorruptStreamError);
    expect(switchingFailure?.message).toBe('Invalid ACE archive: ACE 1.0 LZ77 stream switches compression mode');
  });

  it('extracts LZ77 and blocked entries built from the compressed stream', async () => {
    const writer = new AceBitWriter();
    writeAceLiterals(writer, Buffer.from('abc'));
    const compressed = writer.finish();
    for (const method of [ACE_METHOD_LZ77, ACE_METHOD_BLOCKED]) {
      const archive = buildAceArchive([{ name: 'text.txt', data: Buffer.from('abc'), method, stored: compressed }]);
      expect(readAceArchive(archive).entries[0]).toMatchObject({ name: 'text.txt', method, uncompressedSize: 3 });
      expect(await extractAceArchive(archive)).toEqual([{ filename: 'text.txt', buffer: Buffer.from('abc') }]);
    }
  });

  it('decodes a blocked stream through DELTA, EXE, SOUND and PIC modes', async () => {
    const deltaWriter = new AceBitWriter();
    writeModeSwitch(deltaWriter, 1, (w) => {
      w.writeBits(1, 8);
      w.writeBits(2, 17);
    });
    writeAceLiterals(deltaWriter, Buffer.from([1, 1]));
    const deltaArchive = buildAceArchive([{ name: 'delta.bin', data: Buffer.from([1, 2]), method: ACE_METHOD_BLOCKED, stored: deltaWriter.finish() }]);
    expect(await extractAceArchive(deltaArchive)).toEqual([{ filename: 'delta.bin', buffer: Buffer.from([1, 2]) }]);

    const exeStored = Buffer.from([0xe8, 0x01, 0x00, 0xe9, 0x01, 0x00, 0x41, 0x42]);
    const exeExpected = Buffer.from([0xe8, 0x01, 0x00, 0xe9, 0xfe, 0xff, 0x41, 0x42]);
    const exeWriter = new AceBitWriter();
    writeModeSwitch(exeWriter, 2, (w) => w.writeBits(0, 8));
    writeAceLiterals(exeWriter, exeStored);
    const exeArchive = buildAceArchive([{ name: 'code.exe', data: exeExpected, method: ACE_METHOD_BLOCKED, stored: exeWriter.finish() }]);
    expect(await extractAceArchive(exeArchive)).toEqual([{ filename: 'code.exe', buffer: exeExpected }]);

    const soundWriter = new AceBitWriter();
    writeModeSwitch(soundWriter, 4);
    writeAceSoundHeader(
      soundWriter,
      Array.from({ length: 6 }, () => [[0, 1]] as const),
      100
    );
    const soundArchive = buildAceArchive([{ name: 'sound.raw', data: Buffer.alloc(4), method: ACE_METHOD_BLOCKED, stored: soundWriter.finish() }]);
    expect(await extractAceArchive(soundArchive)).toEqual([{ filename: 'sound.raw', buffer: Buffer.alloc(4) }]);

    const picWriter = new AceBitWriter();
    writeModeSwitch(picWriter, 7);
    writeAceGolombRice(picWriter, 1, 12);
    writeAceGolombRice(picWriter, 1, 2);
    picWriter.writeBits(1, 1);
    writeAceGolombRice(picWriter, 0, 3);
    const picArchive = buildAceArchive([{ name: 'pic.bin', data: Buffer.from([0]), method: ACE_METHOD_BLOCKED, stored: picWriter.finish() }]);
    expect(await extractAceArchive(picArchive)).toEqual([{ filename: 'pic.bin', buffer: Buffer.from([0]) }]);
  });

  it('decodes an LZ77 repeat from the distance history', () => {
    const writer = new AceBitWriter();
    writeAceLz77Header(writer, [[97, 1], [256, 2], [283, 3]] as const, 2);
    writeAceCode(writer, 1);
    writeAceCode(writer, 2);
    writeAceCode(writer, 1);
    expect(new AceDecompressor().decompress(ACE_METHOD_LZ77, writer.finish(), 3, DICTIONARY_SIZE).toString()).toBe('aaa');
  });

  it('reports skipped links and extracts a stored entry with a selector', async () => {
    const archive = buildStoredAce([
      { name: 'a.txt', data: Buffer.from('alpha') },
      { name: 'b.log', data: Buffer.from('bravo') },
    ]);
    const skipped = vi.fn();
    const files = await extractAceArchive(archive, { entries: ['*.txt'], onSkippedLinks: skipped, collisionPolicy: 'rename' });
    expect(files).toEqual([{ filename: 'a.txt', buffer: Buffer.from('alpha') }]);
    expect(skipped).toHaveBeenCalledWith([]);
  });

  it('rejects a Blowfish ciphertext that is not a whole number of blocks', () => {
    expect(() => new AceBlowfish(Buffer.from('key')).decrypt(Buffer.alloc(7))).toThrow(CorruptStreamError);
    expect(() => new AceBlowfish(Buffer.from('key')).decrypt(Buffer.alloc(7))).toThrow('Invalid ACE archive: truncated ciphertext block');
  });
});

describe('ACE container records', () => {
  it('skips recovery and unknown records and reads a file after a main-header comment', async () => {
    const recoveryBody = Buffer.alloc(28);
    recoveryBody[0] = TYPE_RECOVERY32;
    recoveryBody.writeUInt16LE(ACE_FLAG_ADDSIZE, 1);
    recoveryBody.writeUInt32LE(2, 3);
    const recovery = Buffer.concat([aceRecord(recoveryBody), Buffer.from('rr')]);

    const unknownBody = Buffer.alloc(7);
    unknownBody[0] = TYPE_UNKNOWN;
    unknownBody.writeUInt16LE(ACE_FLAG_ADDSIZE, 1);
    unknownBody.writeUInt32LE(1, 3);
    const unknown = Buffer.concat([aceRecord(unknownBody), Buffer.from('u')]);

    const archive = Buffer.concat([
      mainRecord(ACE_FLAG_COMMENT, aceComment(65, 'AA')),
      recovery,
      unknown,
      storedFileRecord('note.txt', Buffer.from('hello')),
    ]);
    expect(readAceArchive(archive).entries.map((entry) => entry.name)).toEqual(['note.txt']);
    expect(await extractAceArchive(archive)).toEqual([{ filename: 'note.txt', buffer: Buffer.from('hello') }]);
  });

  it('reads a file header comment and an NT security descriptor', async () => {
    const commented = Buffer.concat([
      mainRecord(0),
      storedFileRecord('comment.txt', Buffer.from('body'), ACE_FLAG_ADDSIZE | ACE_FLAG_COMMENT, aceComment(66, 'BB')),
    ]);
    expect(await extractAceArchive(commented)).toEqual([{ filename: 'comment.txt', buffer: Buffer.from('body') }]);

    const security = Buffer.alloc(2);
    security.writeUInt16LE(2, 0);
    const secured = Buffer.concat([
      mainRecord(0),
      storedFileRecord('secure.txt', Buffer.from('body'), ACE_FLAG_ADDSIZE | ACE_FLAG_NTSECURITY, Buffer.concat([security, Buffer.from([1, 2])])),
    ]);
    expect(await extractAceArchive(secured)).toEqual([{ filename: 'secure.txt', buffer: Buffer.from('body') }]);
  });

  it('refuses an unknown record whose data runs past the archive and mismatched 32/64-bit headers', () => {
    const unknownBody = Buffer.alloc(7);
    unknownBody[0] = TYPE_UNKNOWN;
    unknownBody.writeUInt16LE(ACE_FLAG_ADDSIZE, 1);
    unknownBody.writeUInt32LE(9, 3);
    const pastEnd = Buffer.concat([mainRecord(0), aceRecord(unknownBody)]);
    expect(() => readAceArchive(pastEnd)).toThrow('Invalid ACE archive: extra data runs past the end of the archive');

    const wrongFlag = Buffer.concat([mainRecord(0), storedFileRecord('a.txt', Buffer.from('a'), ACE_FLAG_ADDSIZE | FLAG_64BIT)]);
    expect(() => readAceArchive(wrongFlag)).toThrow('Invalid ACE archive: 64 bit flag in 32 bit header');

    const file64Body = Buffer.alloc(3 + 16 + 20 + 1);
    file64Body[0] = TYPE_FILE64;
    file64Body.writeUInt16LE(ACE_FLAG_ADDSIZE, 1);
    file64Body.writeUInt32LE(1, 3 + 16 + 14);
    const wrongType = Buffer.concat([mainRecord(0), aceRecord(file64Body)]);
    expect(() => readAceArchive(wrongType)).toThrow('Invalid ACE archive: 32 bit flag in 64 bit header');
  });

  it('refuses a 64-bit size that does not fit in the archive', () => {
    const body = Buffer.alloc(3 + 16 + 20);
    body[0] = TYPE_FILE64;
    body.writeUInt16LE(ACE_FLAG_ADDSIZE | FLAG_64BIT, 1);
    body.writeBigUInt64LE(1n << 60n, 3);
    body.writeBigUInt64LE(0n, 11);
    const archive = Buffer.concat([mainRecord(0), aceRecord(body)]);
    expect(() => readAceArchive(archive)).toThrow('Invalid ACE archive: the packed size does not fit in the archive');
  });
});

describe('ALZ reader options and fail-closed checks', () => {
  it('recognises only the ALZ file-header signature', () => {
    expect(isAlzArchive(Buffer.from('anything at all'))).toBe(false);
    expect(isAlzArchive(Buffer.from([0x41, 0x4c, 0x5a, 0x01]))).toBe(true);
    expect(() => readAlzArchive(Buffer.from('anything at all'))).toThrow('Invalid ALZ archive: not an ALZ archive');
  });

  it('selects entries by glob and resolves duplicate names by policy', async () => {
    const archive = buildAlzArchive([
      { name: 'a.txt', data: Buffer.from('alpha') },
      { name: 'b.log', data: Buffer.from('bravo') },
      { name: 'dup.txt', data: Buffer.from('first') },
      { name: 'dup.txt', data: Buffer.from('second') },
    ]);
    const skipped = vi.fn();
    const selected = await extractAlzArchive(archive, { entries: ['*.txt'], onSkippedLinks: skipped });
    expect(selected.map((file) => [file.filename, file.buffer.toString()])).toEqual([
      ['a.txt', 'alpha'],
      ['dup.txt', 'first'],
      ['dup-1.txt', 'second'],
    ]);
    expect(skipped).toHaveBeenCalledWith([]);
    await expect(extractAlzArchive(archive, { collisionPolicy: 'error' })).rejects.toBeInstanceOf(ArchiveEntryCollisionError);
    const overwritten = await extractAlzArchive(archive, { collisionPolicy: 'overwrite' });
    expect(overwritten.filter((file) => file.filename.startsWith('dup'))).toEqual([{ filename: 'dup.txt', buffer: Buffer.from('second') }]);
  });

  it('refuses an unknown size-field width before reading entry data', () => {
    const archive = buildAlzArchive([{ name: 'a.txt', data: Buffer.from('a'), width: 1, descriptor: 0x30 }]);
    expect(() => readAlzArchive(archive)).toThrow(/invalid size-field width 0x30/);
  });

  it('stops decoding when the request signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const failure = await failureOf(() => extractAlzArchive(buildAlzArchive([{ name: 'a.txt', data: Buffer.from('a') }]), { signal: controller.signal }));
    expect(failure.name).toBe('AbortError');
  });

  it('refuses malformed ALZ-framed bzip2 and deflate entry data', async () => {
    const eos = Buffer.from([0x44, 0x4c, 0x5a, 0x02]);
    const empty = await extractAlzArchive(buildAlzArchive([{ name: 'empty.bin', data: Buffer.alloc(0), method: 1, stored: eos }]));
    expect(empty).toEqual([{ filename: 'empty.bin', buffer: Buffer.alloc(0) }]);

    const cases: Array<[string, Buffer, RegExp]> = [
      ['short', Buffer.from([1, 2]), /bzip2 stream ends without an end marker/],
      ['marker', Buffer.alloc(4), /bzip2 stream has an unrecognized block marker/],
      ['block', Buffer.from([0x44, 0x4c, 0x5a, 0x01]), /bzip2 block could not be decoded|decodes to more than/],
    ];
    for (const [name, stored, pattern] of cases) {
      const archive = buildAlzArchive([{ name: `${name}.bin`, data: Buffer.from('x'), method: 1, stored }]);
      const failure = await failureOf(() => extractAlzArchive(archive));
      expect(failure, name).toBeInstanceOf(CorruptStreamError);
      expect((failure as Error).message, name).toMatch(pattern);
    }

    const deflate = buildAlzArchive([{ name: 'bad.bin', data: Buffer.from('x'), method: 2, stored: Buffer.from([0xff, 0xff, 0xff]) }]);
    const deflateFailure = await failureOf(() => extractAlzArchive(deflate));
    expect(deflateFailure).toBeInstanceOf(CorruptStreamError);
    expect(deflateFailure.message).toMatch(/is not a valid deflate stream/);
  });
});

describe('archives that hold only directories', () => {
  it('refuse to convert when there are no files to put in the target', async () => {
    const cases = [
      ['alz', buildAlzArchive([{ name: 'dir/', data: Buffer.alloc(0), attribute: ALZ_ATTR_DIRECTORY }])],
      ['arc', buildArcArchive([{ name: 'dir', data: Buffer.alloc(0), method: 0x1e }])],
      ['ace', buildStoredAce([{ name: 'dir/', data: Buffer.alloc(0), attribute: ACE_ATTR_DIRECTORY }])],
    ] as const;
    for (const [format, archive] of cases) {
      const failure = await failureOf(() => convertFile(archive, format, 'zip', {}, `dirs.${format}`));
      expect(failure, format).toBeInstanceOf(ConversionFailedError);
      expect((failure as Error).message, format).toMatch(/Failed to extract any files/);
      expect(failure.message, format).toContain('Failed to extract any files');
    }
  });
});

describe('ARC reader edge cases', () => {
  it('tells ARC headers apart by magic, zero padding and the method byte', () => {
    expect(isArcArchive(Buffer.alloc(0))).toBe(false);
    expect(isArcArchive(Buffer.from([0x1a]))).toBe(false);
    expect(isArcArchive(Buffer.from([0x00, 0x1a]))).toBe(false);
    expect(isArcArchive(Buffer.from([0x1a, 0x00]))).toBe(true);
    expect(isArcArchive(Buffer.from([0x1a, 0x1f]))).toBe(true);
    expect(isArcArchive(Buffer.from([0x1a, 0x20, ...Buffer.from('name\0\0\0\0\0\0\0\0\0')]))).toBe(false);
  });

  it('skips the 0x1f and 0x80 markers before an entry', async () => {
    const entry = buildArcArchive([{ name: 'a.txt', data: Buffer.from('alpha') }]);
    for (const marker of [0x1f, 0x80]) {
      const archive = Buffer.concat([Buffer.from([0x1a, marker]), entry]);
      expect(isArcArchive(archive)).toBe(true);
      expect((await extractArcArchive(archive)).map((file) => [file.filename, file.buffer.toString()])).toEqual([['a.txt', 'alpha']]);
    }
  });

  it('decodes an RLE escape with no repeat and refuses a dangling or stray escape', async () => {
    const literalEscape = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('A'), method: ARC_METHOD_PACKED, stored: Buffer.from([0x41, 0x90, 0x01]) },
    ]);
    expect((await extractArcArchive(literalEscape))[0].buffer.toString()).toBe('A');

    const dangling = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('A'), method: ARC_METHOD_PACKED, stored: Buffer.from([0x90]) },
    ]);
    expect((await failureOf(() => extractArcArchive(dangling))).message).toBe("Invalid ARC archive: 'a.txt' RLE data ends after an escape byte");

    const stray = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('A'), method: ARC_METHOD_PACKED, stored: Buffer.from([0x90, 0x02]) },
    ]);
    expect((await failureOf(() => extractArcArchive(stray))).message).toBe("Invalid ARC archive: 'a.txt' RLE repeat has no preceding byte");
  });

  it('refuses a squeezed stream without a tree, an empty tree and a cut-short tree', async () => {
    const emptyTree = buildArcArchive([
      { name: 'empty.txt', data: Buffer.alloc(0), method: ARC_METHOD_SQUEEZED, stored: Buffer.from([0x00, 0x00]) },
    ]);
    expect(await extractArcArchive(emptyTree)).toEqual([{ filename: 'empty.txt', buffer: Buffer.alloc(0) }]);

    const noTree = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('A'), method: ARC_METHOD_SQUEEZED, stored: Buffer.from([0x01]) },
    ]);
    expect((await failureOf(() => extractArcArchive(noTree))).message).toBe("Invalid ARC archive: 'a.txt' squeezed data has no tree header");

    const cutTree = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('A'), method: ARC_METHOD_SQUEEZED, stored: Buffer.from([0x01, 0x00]) },
    ]);
    expect((await failureOf(() => extractArcArchive(cutTree))).message).toBe("Invalid ARC archive: 'a.txt' squeezed tree is cut short");
  });

  it('refuses crunched LZW data without its 12-bit header', async () => {
    const archive = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('A'), method: ARC_METHOD_CRUNCHED_LZW, stored: Buffer.from([0x00]) },
    ]);
    expect((await failureOf(() => extractArcArchive(archive))).message).toBe("Invalid ARC archive: 'a.txt' crunched LZW data lacks its 12-bit header");
  });

  it('resolves duplicate names by policy and refuses an unsupported stored method', async () => {
    const unsupported = buildArcArchive([
      { name: 'x.bin', data: Buffer.from('x'), method: 0x7f, stored: Buffer.from('x') },
    ]);
    await expect(extractArcArchive(unsupported)).rejects.toBeInstanceOf(UnsupportedArchiveMethodError);

    const archive = buildArcArchive([
      { name: 'dup.txt', data: Buffer.from('first'), method: ARC_METHOD_STORED },
      { name: 'dup.txt', data: Buffer.from('second'), method: ARC_METHOD_STORED },
    ]);
    expect((await extractArcArchive(archive)).map((file) => [file.filename, file.buffer.toString()])).toEqual([
      ['dup.txt', 'first'],
      ['dup-1.txt', 'second'],
    ]);
    await expect(extractArcArchive(archive, { collisionPolicy: 'error' })).rejects.toBeInstanceOf(ArchiveEntryCollisionError);
  });

  it('reads an archive with zero padding around its headers and refuses data after the end marker', () => {
    const archive = buildArcArchive([{ name: 'a.txt', data: Buffer.from('alpha') }], { leadingZeros: 4, trailingZeros: 3 });
    expect(readArcArchive(archive).entries.map((entry) => entry.name)).toEqual(['a.txt']);
    expect(isArcArchive(Buffer.from([0x1a, 0x00]))).toBe(true);
    expect(() => readArcArchive(Buffer.from([0x1a, 0x00, 0x01]))).toThrow('Invalid ARC archive: unexpected data after the end-of-archive marker');
  });
});

describe('bzip2 block probe', () => {
  it('returns the bytes of the first block and nothing for input that is not a bzip2 block', () => {
    const bytes = Buffer.from('probe payload '.repeat(20));
    expect(decodeBzip2BlockProbe(compressBzip2(bytes), 1 << 20).equals(bytes)).toBe(true);
    expect(decodeBzip2BlockProbe(Buffer.from('ab'), 1 << 20)).toEqual(Buffer.alloc(0));
    expect(decodeBzip2BlockProbe(Buffer.from('not a bzip2 stream at all'), 1 << 20)).toEqual(Buffer.alloc(0));
  });

  it('refuses a block that expands past the output limit', () => {
    expect(() => decodeBzip2BlockProbe(compressBzip2(Buffer.alloc(4096, 0x41)), 16)).toThrow(DecompressionLimitError);
  });
});
