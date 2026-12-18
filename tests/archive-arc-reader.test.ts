import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { convertFile } from '../src/lib/conversions';
import { inspectArchive } from '../src/lib/conversions/archive';
import { extractZipArchive } from '../src/lib/conversions/archive';
import {
  extractArcArchive,
  readArcArchive,
} from '../src/lib/conversions/archive-arc-reader';
import {
  ARC_METHOD_CRUNCHED,
  ARC_METHOD_CRUNCHED_LZW,
  ARC_METHOD_CRUNCHED_PACKED,
  ARC_METHOD_CRUNCHED_PACKED_FAST,
  ARC_METHOD_OLD_STORED,
  ARC_METHOD_PACKED,
  ARC_METHOD_SQUASHED,
  ARC_METHOD_SQUEEZED,
  ARC_METHOD_STORED,
  buildArcArchive,
  crc16Arc,
} from './helpers/arc-archive';
import {
  CorruptStreamError,
  DecompressionLimitError,
  UnsupportedArchiveMethodError,
} from '../src/lib/types';
import { UnsafeArchiveError } from '../src/lib/conversions/archive-extraction-safety';

/**
 * ARC archives: the 29-byte and old 25-byte headers, stored entries, RLE90, squeezed trees, the crunched
 * dictionary variants and 12/13-bit LZW, repeating-XOR passwords, CRC-16 and the fail-closed checks. The
 * fixtures under tests/fixtures/arc are real archives written by ARC tools (see their README); the
 * synthesized archives come from tests/helpers/arc-archive.ts, authored separately from the reader under test.
 */

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'arc');
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURE_DIR, name));
const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

function shiftingText(license: Buffer): Buffer {
  let state = 12345;
  const noise = Buffer.allocUnsafe(12000);
  for (let i = 0; i < noise.length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    noise[i] = 0x41 + ((state >>> 16) % 23);
  }
  return Buffer.concat([license, noise, license]);
}

function syntheticPayload(): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  parts.push(Buffer.alloc(600, 0x90));
  parts.push(Buffer.from('ARC test payload '.repeat(400)));
  let state = 0x12345678;
  const noise = Buffer.allocUnsafe(48_000);
  for (let i = 0; i < noise.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    noise[i] = (state >>> 24) & 0xff;
  }
  parts.push(noise);
  parts.push(Buffer.alloc(300, 0x41));
  parts.push(Buffer.from(Array.from({ length: 256 }, (_, i) => (255 - i) & 0xff)));
  return Buffer.concat(parts);
}

describe('reading ARC archives', () => {
  it('extracts the real store/RLE90 sample with its three entries and DOS times', async () => {
    const files = await extractArcArchive(fixture('fruits.arc'));
    expect(files.map((file) => file.filename)).toEqual(['aaaaaaaa.txt', 'apple.txt', 'cherry.txt']);
    expect(files[0].buffer.toString('latin1')).toBe('aaaaaaaaaaaa\n');
    expect(files[1].buffer.toString('latin1')).toBe('apple\n');
    expect(files[2].buffer.toString('latin1')).toBe('cherry\n');
    const archive = readArcArchive(fixture('fruits.arc'));
    expect(archive.entries.map((entry) => entry.method)).toEqual([ARC_METHOD_PACKED, ARC_METHOD_STORED, ARC_METHOD_STORED]);
  });

  it('extracts the old method 1 header and the padded copy of the same archive', async () => {
    const oldFiles = await extractArcArchive(fixture('fruits.old.arc'));
    const paddedFiles = await extractArcArchive(fixture('fruits.old.padded.arc'));
    expect(oldFiles).toEqual(paddedFiles);
    expect(oldFiles.map((file) => file.filename)).toEqual(['apple.txt', 'cherry.txt']);
    expect(oldFiles[0].buffer.toString('latin1')).toBe('apple\n');
    expect(oldFiles[1].buffer.toString('latin1')).toBe('cherry\n');
    const archive = readArcArchive(fixture('fruits.old.arc'));
    expect(archive.entries[0].method).toBe(ARC_METHOD_OLD_STORED);
    expect(archive.entries[0].uncompressedSize).toBe(6);
  });

  it('extracts the real stored, crunched and squashed samples to the same bytes', async () => {
    const stored = await extractArcArchive(fixture('store.arc'));
    expect(stored).toHaveLength(1);
    expect(stored[0].filename).toBe('LICENSE');
    expect(stored[0].buffer.length).toBe(11357);
    const license = stored[0].buffer;
    for (const name of ['crunch.arc', 'squashed.arc']) {
      const files = await extractArcArchive(fixture(name));
      expect(files[0].buffer.equals(license), name).toBe(true);
    }
  });

  it('extracts squeezed and RLE90 entries from a real two-entry archive', async () => {
    const files = await extractArcArchive(fixture('cpm.arc'));
    expect(files.map((file) => [file.filename, file.buffer.length])).toEqual([
      ['DDTZ.COM', 9984],
      ['READ.COM', 128],
    ]);
    expect(sha256(files[0].buffer)).toBe('fc2769fe9c0c473e8dde316112aed12970c97b38f5cef9420b21015cfac0d2c9');
    expect(sha256(files[1].buffer)).toBe('25784f644057784a5d9e5143e07f48e2be384eb00a8619a76725e6dfcb327e79');
    expect(readArcArchive(fixture('cpm.arc')).entries.map((entry) => entry.method)).toEqual([ARC_METHOD_SQUEEZED, ARC_METHOD_PACKED]);
  });

  it('reads the table clear produced mid-group by real ARC writers', async () => {
    const license = (await extractArcArchive(fixture('store.arc')))[0].buffer;
    const expected = shiftingText(license);
    for (const name of ['crunch_clear.arc', 'squash_clear.arc']) {
      const files = await extractArcArchive(fixture(name));
      expect(files[0].buffer.equals(expected), name).toBe(true);
    }
  });

  it('decrypts a real XOR-protected entry with the password and refuses it otherwise', async () => {
    const license = (await extractArcArchive(fixture('store.arc')))[0].buffer;
    await expect(extractArcArchive(fixture('license_cypted.arc'))).rejects.toBeInstanceOf(CorruptStreamError);
    await expect(extractArcArchive(fixture('license_cypted.arc'), { password: 'WRONG' })).rejects.toBeInstanceOf(CorruptStreamError);
    const files = await extractArcArchive(fixture('license_cypted.arc'), { password: 'SECRET' });
    expect(files[0].buffer.equals(license)).toBe(true);
  });

  it('round-trips every supported storage method on synthesized data', async () => {
    const payload = syntheticPayload();
    for (const method of [
      ARC_METHOD_OLD_STORED,
      ARC_METHOD_STORED,
      ARC_METHOD_PACKED,
      ARC_METHOD_SQUEEZED,
      ARC_METHOD_CRUNCHED,
      ARC_METHOD_CRUNCHED_PACKED,
      ARC_METHOD_CRUNCHED_PACKED_FAST,
      ARC_METHOD_CRUNCHED_LZW,
      ARC_METHOD_SQUASHED,
    ]) {
      const archive = buildArcArchive([{ name: 'payload.bin', data: payload, method }]);
      const files = await extractArcArchive(archive).catch((error: unknown) => {
        throw new Error(`method ${method}: ${(error as Error).message}`);
      });
      expect(files[0].filename, `method ${method}`).toBe('payload.bin');
      expect(files[0].buffer.equals(payload), `method ${method}`).toBe(true);
      const parsed = readArcArchive(archive);
      expect(parsed.entries[0].method, `method ${method}`).toBe(method);
    }
  }, 120_000);

  it('round-trips empty entries for the methods that represent them', async () => {
    for (const method of [
      ARC_METHOD_OLD_STORED,
      ARC_METHOD_STORED,
      ARC_METHOD_PACKED,
      ARC_METHOD_SQUEEZED,
      ARC_METHOD_CRUNCHED_LZW,
      ARC_METHOD_SQUASHED,
    ]) {
      const archive = buildArcArchive([{ name: 'empty.bin', data: Buffer.alloc(0), method }]);
      const files = await extractArcArchive(archive);
      expect(files[0].buffer.length, `method ${method}`).toBe(0);
    }
  });

  it('handles multiple entries, a directory and Archimedes headers with the 0x80 flag', async () => {
    const archive = buildArcArchive([
      { name: 'dir', data: Buffer.alloc(0), method: 0x1e, dosDateTime: 0x53796cef },
      { name: 'dir/a.txt', data: Buffer.from('alpha'), method: ARC_METHOD_PACKED },
      {
        name: 'arch.bin',
        data: Buffer.from('archimedes payload'),
        archimedes: { loadAddress: 0x8000, execAddress: 0x8010, fileAttributes: 0x0f },
      },
      {
        name: 'marked-dir',
        data: Buffer.alloc(0),
        archimedes: { loadAddress: 0xfffddc00, execAddress: 0, fileAttributes: 0 },
      },
    ]);
    const parsed = readArcArchive(archive);
    expect(parsed.entries.map((entry) => [entry.name, entry.method, entry.isDirectory])).toEqual([
      ['dir', 0x1e, true],
      ['dir/a.txt', ARC_METHOD_PACKED, false],
      ['arch.bin', 0x82, false],
      ['marked-dir', 0x82, true],
    ]);
    expect(parsed.entries[2]).toMatchObject({ isArchimedes: true, loadAddress: 0x8000, execAddress: 0x8010, fileAttributes: 0x0f });
    const files = await extractArcArchive(archive);
    expect(files.map((file) => [file.filename, file.buffer.toString('latin1')])).toEqual([
      ['dir/a.txt', 'alpha'],
      ['arch.bin', 'archimedes payload'],
    ]);
  });

  it('decrypts synthesized XOR entries and refuses wrong passwords', async () => {
    const archive = buildArcArchive([{ name: 'secret.txt', data: Buffer.from('hidden payload '.repeat(20)) }], { password: 'open sesame' });
    await expect(extractArcArchive(archive)).rejects.toBeInstanceOf(CorruptStreamError);
    await expect(extractArcArchive(archive, { password: 'wrong' })).rejects.toBeInstanceOf(CorruptStreamError);
    const files = await extractArcArchive(archive, { password: 'open sesame' });
    expect(files[0].buffer.toString('latin1')).toBe('hidden payload '.repeat(20));
  });

  it('extracts selected entries by glob and refuses unsafe names in the archive', async () => {
    const archive = buildArcArchive([
      { name: 'one.txt', data: Buffer.from('1') },
      { name: 'two.log', data: Buffer.from('2') },
      { name: '../evil.txt', data: Buffer.from('x') },
    ]);
    await expect(extractArcArchive(archive, { entries: ['*.txt'] })).rejects.toBeInstanceOf(UnsafeArchiveError);
    const clean = buildArcArchive([
      { name: 'one.txt', data: Buffer.from('1') },
      { name: 'two.log', data: Buffer.from('2') },
      { name: 'sub/one.txt', data: Buffer.from('3') },
    ]);
    const files = await extractArcArchive(clean, { entries: ['*.txt'] });
    expect(files.map((file) => [file.filename, file.buffer.toString('latin1')])).toEqual([
      ['one.txt', '1'],
      ['sub/one.txt', '3'],
    ]);
  });
});

describe('ARC fail-closed checks', () => {
  it('rejects non-ARC bytes, truncated archives, missing end markers and trailing data', async () => {
    const junk = await extractArcArchive(Buffer.from('anything at all')).catch((error: unknown) => error);
    expect(junk).toBeInstanceOf(CorruptStreamError);
    expect((junk as Error).message).toBe('Invalid ARC archive: not an ARC archive');

    const archive = buildArcArchive([{ name: 'a.txt', data: Buffer.from('alpha') }]);
    const truncated = await extractArcArchive(archive.subarray(0, 10)).catch((error: unknown) => error);
    expect(truncated).toBeInstanceOf(CorruptStreamError);
    expect((truncated as Error).message).toMatch(/Invalid ARC archive:/);

    const noEnd = buildArcArchive([{ name: 'a.txt', data: Buffer.from('alpha') }], { omitEnd: true });
    const missing = await extractArcArchive(noEnd).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(CorruptStreamError);
    expect((missing as Error).message).toBe('Invalid ARC archive: the end-of-archive marker is missing');

    const trailing = Buffer.concat([archive, Buffer.from([1])]);
    const extra = await extractArcArchive(trailing).catch((error: unknown) => error);
    expect(extra).toBeInstanceOf(CorruptStreamError);
    expect((extra as Error).message).toBe('Invalid ARC archive: unexpected data after the end-of-archive marker');
  });

  it('accepts an empty archive and zero padding around the headers', async () => {
    expect(await extractArcArchive(Buffer.from([0x1a, 0x00]))).toEqual([]);
    const archive = buildArcArchive([{ name: 'a.txt', data: Buffer.from('alpha') }], { leadingZeros: 8, trailingZeros: 9 });
    const files = await extractArcArchive(archive);
    expect(files[0].buffer.toString('latin1')).toBe('alpha');
  });

  it('rejects CRC-16 mismatches, wrong stored sizes and decoded data larger than declared', async () => {
    const badCrc = buildArcArchive([{ name: 'bad.txt', data: Buffer.from('good'), stored: Buffer.from('evil') }]);
    const crcFailure = await extractArcArchive(badCrc).catch((error: unknown) => error);
    expect(crcFailure).toBeInstanceOf(CorruptStreamError);
    expect((crcFailure as Error).message).toBe("Invalid ARC archive: 'bad.txt' does not match its CRC-16");
    await expect(extractArcArchive(fixture('wrongcrc16.arc'))).rejects.toBeInstanceOf(CorruptStreamError);

    const wrongSize = buildArcArchive([{ name: 'short.txt', data: Buffer.from('12345'), uncompressedSize: 7 }]);
    const sizeFailure = await extractArcArchive(wrongSize).catch((error: unknown) => error);
    expect(sizeFailure).toBeInstanceOf(CorruptStreamError);
    expect((sizeFailure as Error).message).toBe("Invalid ARC archive: 'short.txt' stores 5 bytes but declares 7");

    const rleBomb = buildArcArchive([
      { name: 'bomb.bin', data: Buffer.alloc(2048), method: ARC_METHOD_PACKED, uncompressedSize: 16, crc: 0 },
    ]);
    const bombFailure = await extractArcArchive(rleBomb).catch((error: unknown) => error);
    expect(bombFailure).toBeInstanceOf(CorruptStreamError);
    expect((bombFailure as Error).message).toBe("Invalid ARC archive: 'bomb.bin' decodes to more than the 16 bytes it declares");
  });

  it('rejects malformed codec streams without looping', async () => {
    const badSqueeze = buildArcArchive([
      { name: 'tree.bin', data: Buffer.from('x'), method: ARC_METHOD_SQUEEZED, stored: Buffer.from([0x01, 0x01, 0, 0]), crc: 0 },
    ]);
    const squeezeFailure = await extractArcArchive(badSqueeze).catch((error: unknown) => error);
    expect(squeezeFailure).toBeInstanceOf(CorruptStreamError);
    expect((squeezeFailure as Error).message).toBe("Invalid ARC archive: 'tree.bin' squeezed tree has 257 nodes");

    const badLzw = buildArcArchive([
      { name: 'lzw.bin', data: Buffer.from('abcdefgh'), method: ARC_METHOD_SQUASHED, stored: Buffer.from([0xff, 0xff, 0xff, 0xff]), crc: 0 },
    ]);
    const lzwFailure = await extractArcArchive(badLzw).catch((error: unknown) => error);
    expect(lzwFailure).toBeInstanceOf(CorruptStreamError);
    expect((lzwFailure as Error).message).toBe("Invalid ARC archive: 'lzw.bin' LZW stream starts with code 511");

    const badCrunch = buildArcArchive([
      { name: 'crunch.bin', data: Buffer.from('abcdefgh'), method: ARC_METHOD_CRUNCHED, stored: Buffer.from([0xff, 0xff, 0xff]), crc: 0 },
    ]);
    const crunchFailure = await extractArcArchive(badCrunch).catch((error: unknown) => error);
    expect(crunchFailure).toBeInstanceOf(CorruptStreamError);
    expect((crunchFailure as Error).message).toBe("Invalid ARC archive: 'crunch.bin' crunched data starts with an unused code");
  });

  it('refuses PAK methods 10 and 11 and unknown methods with a typed error', async () => {
    for (const method of [10, 11, 0x7f]) {
      const archive = buildArcArchive([
        { name: 'pak.bin', data: Buffer.from('payload'), method, stored: Buffer.from('payload') },
      ]);
      await expect(extractArcArchive(archive)).rejects.toBeInstanceOf(UnsupportedArchiveMethodError);
      const report = await inspectArchive(archive, { filename: 'pak.arc' });
      expect(report.entries.map((entry) => entry.name)).toEqual(['pak.bin']);
    }
  });

  it('refuses traversal names on extraction', async () => {
    const archive = buildArcArchive([{ name: '../evil.txt', data: Buffer.from('x') }]);
    const extraction = await extractArcArchive(archive).catch((error: unknown) => error);
    expect(extraction).toBeInstanceOf(UnsafeArchiveError);
    expect((extraction as UnsafeArchiveError).reason).toBe('path-traversal');
  });

  it('enforces the entry count, uncompressed size and ratio caps', async () => {
    const archive = buildArcArchive([
      { name: 'a.txt', data: Buffer.from('a') },
      { name: 'b.txt', data: Buffer.from('b') },
      { name: 'c.txt', data: Buffer.from('c') },
    ]);
    const tooMany = await extractArcArchive(archive, { limits: { MAX_FILES: 2, MAX_UNCOMPRESSED_SIZE: 500, MAX_RATIO: 100 } }).catch((error: unknown) => error);
    expect(tooMany).toBeInstanceOf(DecompressionLimitError);
    expect((tooMany as Error).message).toBe('Archive bomb detected: file count exceeds limit of 2');

    const tooLarge = await extractArcArchive(archive, { limits: { MAX_FILES: 10, MAX_UNCOMPRESSED_SIZE: 2, MAX_RATIO: 100 } }).catch((error: unknown) => error);
    expect(tooLarge).toBeInstanceOf(DecompressionLimitError);
    expect((tooLarge as Error).message).toMatch(/Archive bomb detected: uncompressed size exceeds limit of 2 bytes/);

    const ratioArchive = buildArcArchive([
      { name: 'zeros.bin', data: Buffer.from('x'), uncompressedSize: 40 * 1024 * 1024, crc: 0 },
    ]);
    const ratio = await extractArcArchive(ratioArchive, { limits: { MAX_FILES: 10, MAX_UNCOMPRESSED_SIZE: 500 * 1024 * 1024, MAX_RATIO: 100 } }).catch((error: unknown) => error);
    expect(ratio).toBeInstanceOf(DecompressionLimitError);
    expect((ratio as Error).message).toMatch(/Archive bomb detected: compression ratio \([0-9.]+:1\) exceeds 100:1 limit/);
  });
});

describe('ARC inspection and conversion', () => {
  it('lists entries with sizes, CRC-16 values and DOS modification times during inspection', async () => {
    const report = await inspectArchive(fixture('fruits.arc'));
    expect(report).toMatchObject({
      format: 'arc',
      totalEntries: 3,
      isEncrypted: false,
      extractable: true,
      unextractableReasons: [],
    });
    expect(report.entries.map((entry) => entry.name)).toEqual(['aaaaaaaa.txt', 'apple.txt', 'cherry.txt']);
    expect(report.entries[0]).toMatchObject({
      uncompressedSize: 13,
      compressedSize: 4,
      isEncrypted: false,
      isDirectory: false,
      crc32: crc16Arc(Buffer.from('aaaaaaaaaaaa\n')).toString(16).padStart(4, '0'),
    });
    const stored = await inspectArchive(fixture('store.arc'), { filename: 'store.arc' });
    expect(stored.entries[0].modifiedAt).toBe('2024-05-16T23:08:26.000Z');
    const cpm = await inspectArchive(fixture('cpm.arc'), { filename: 'cpm.arc' });
    expect(cpm.entries[0].modifiedAt).toBe('1985-11-20T00:00:38.000Z');
  });

  it('reports unsafe entries and directories from inspection and handles the empty archive', async () => {
    const archive = buildArcArchive([
      { name: 'dir', data: Buffer.alloc(0), method: 0x1e },
      { name: '../evil.txt', data: Buffer.from('x') },
    ]);
    const report = await inspectArchive(archive, { filename: 'evil.arc' });
    expect(report.extractable).toBe(false);
    expect(report.entries[0]).toMatchObject({ name: 'dir', isDirectory: true });
    expect(report.entries[1]).toMatchObject({ name: '../evil.txt', unsafePath: true });

    const empty = await inspectArchive(buildArcArchive([]), { filename: 'empty.arc' });
    expect(empty).toMatchObject({ format: 'arc', totalEntries: 0, extractable: true });
  });

  it('converts a real ARC archive to ZIP with every entry intact', async () => {
    const converted = await convertFile(fixture('fruits.arc'), 'arc', 'zip', {}, 'fruits.arc');
    const entries = await extractZipArchive(converted.buffer);
    expect(entries.map((entry) => entry.filename)).toEqual(['aaaaaaaa.txt', 'apple.txt', 'cherry.txt']);
    expect(entries[0].buffer.toString('latin1')).toBe('aaaaaaaaaaaa\n');
    expect(converted.filename).toBe('fruits.zip');
  });

  it('converts an empty ARC archive to a valid empty ZIP instead of refusing it', async () => {
    const converted = await convertFile(buildArcArchive([]), 'arc', 'zip', {}, 'empty.arc');
    expect(converted.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(converted.buffer.length).toBeGreaterThanOrEqual(22);
  });
});
