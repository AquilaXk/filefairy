import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { convertFile } from '../src/lib/conversions';
import { extractZipArchive, inspectArchive } from '../src/lib/conversions/archive';
import { extractAceArchive, isAceArchive, readAceArchive } from '../src/lib/conversions/archive-ace-reader';
import {
  ACE_ATTR_ARCHIVE,
  ACE_ATTR_DIRECTORY,
  AceBlowfishEncryptor,
  aceCrc32,
  buildAceArchive,
  buildStoredAce,
} from './helpers/ace-archive';
import {
  ArchiveEntryCollisionError,
  ArchivePasswordRequiredError,
  CorruptStreamError,
  DecompressionLimitError,
  InvalidArchivePasswordError,
  MissingVolumeError,
  UnsupportedArchiveMethodError,
} from '../src/lib/types';
import { UnsafeArchiveError } from '../src/lib/conversions/archive-extraction-safety';

/**
 * ACE archives: stored, LZ77 and blocked entries; CP437 and UTF-8 names; Blowfish-CBC encryption; standalone
 * directories; 64-bit file headers; self-extracting stubs; the split-volume refusal and the fail-closed checks
 * (header CRC, data CRC, declared size, unknown method, unsafe names, resource caps). The two sample archives under
 * tests/fixtures/ace are real ACE archives with Apache-2.0 provenance (see their README); the synthesized archives
 * come from tests/helpers/ace-archive.ts, authored separately from the reader under test.
 */

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'ace');
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURE_DIR, name));
const crc32 = (bytes: Buffer): number => zlib.crc32(bytes);

const LICENSE_SIZE = 11357;
const LICENSE_CRC = 0x7b5d04bc;

describe('reading real ACE archives', () => {
  it('extracts the LZ77 entry of a real solid ACE 1.0 archive', async () => {
    const parsed = readAceArchive(fixture('license1.ace'));
    expect(parsed).toMatchObject({ isSolid: true, isEncrypted: false, volume: 0 });
    expect(parsed.entries).toEqual([
      expect.objectContaining({
        name: 'LICENSE',
        method: 1,
        quality: 3,
        isDirectory: false,
        isEncrypted: false,
        compressedSize: 3952,
        uncompressedSize: LICENSE_SIZE,
      }),
    ]);
    const files = await extractAceArchive(fixture('license1.ace'));
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe('LICENSE');
    expect(files[0].buffer.length).toBe(LICENSE_SIZE);
    expect(crc32(files[0].buffer)).toBe(LICENSE_CRC);
    expect(files[0].buffer.toString('latin1').toLowerCase()).toContain('apache license');
  });

  it('extracts the blocked-mode entry of a real solid ACE 2.0 archive', async () => {
    const parsed = readAceArchive(fixture('license2.ace'));
    expect(parsed).toMatchObject({ isSolid: true, isEncrypted: false, volume: 0 });
    expect(parsed.entries[0]).toMatchObject({
      name: 'LICENSE',
      method: 2,
      compressedSize: 3952,
      uncompressedSize: LICENSE_SIZE,
    });
    const files = await extractAceArchive(fixture('license2.ace'));
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe('LICENSE');
    expect(files[0].buffer.length).toBe(LICENSE_SIZE);
    expect(crc32(files[0].buffer)).toBe(LICENSE_CRC);
  });
});

describe('reading ACE containers', () => {
  it('extracts stored entries, skipping directories, and decodes CP437 and UTF-8 names', async () => {
    const cp437Name = Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]);
    const utf8Name = '한글.txt';
    const dosDateTime = 0x4e8c2209;
    const archive = buildAceArchive([
      { name: 'docs/', data: Buffer.alloc(0), attribute: ACE_ATTR_DIRECTORY | ACE_ATTR_ARCHIVE, dosDateTime },
      { name: 'docs/note.txt', data: Buffer.from('alpha'), dosDateTime, ntSecurity: Buffer.from([1, 2, 3]) },
      { name: cp437Name, data: Buffer.from('cafe') },
      { name: utf8Name, data: Buffer.from('hangul') },
      { name: 'wide.bin', data: Buffer.from('wide entry'), is64: true },
      { name: 'dictionary.bin', data: Buffer.from('dict'), params: 4 },
    ], { solid: true, advert: 'test advert' });

    const parsed = readAceArchive(archive);
    expect(parsed).toMatchObject({ isSolid: true, isEncrypted: false, volume: 0 });
    expect(parsed.entries.map((entry) => entry.name)).toEqual([
      'docs/',
      'docs/note.txt',
      'café.txt',
      '한글.txt',
      'wide.bin',
      'dictionary.bin',
    ]);
    expect(parsed.entries[0].isDirectory).toBe(true);
    expect(parsed.entries[5].dictionarySize).toBe(16384);

    const files = await extractAceArchive(archive);
    expect(files.map((file) => [file.filename, file.buffer.toString('utf8')])).toEqual([
      ['docs/note.txt', 'alpha'],
      ['café.txt', 'cafe'],
      ['한글.txt', 'hangul'],
      ['wide.bin', 'wide entry'],
      ['dictionary.bin', 'dict'],
    ]);
  });

  it('finds the MAIN header after a self-extracting stub', async () => {
    const archive = buildStoredAce([{ name: 'stub.txt', data: Buffer.from('after the stub') }], {
      prefix: Buffer.from('MZ self-extracting stub bytes'),
    });
    expect(isAceArchive(archive)).toBe(true);
    const files = await extractAceArchive(archive);
    expect(files).toEqual([{ filename: 'stub.txt', buffer: Buffer.from('after the stub') }]);
    const report = await inspectArchive(archive, { filename: 'stub.exe' });
    expect(report).toMatchObject({ format: 'ace', totalEntries: 1, extractable: true });
  });

  it('selects entries by glob and resolves duplicate names by policy', async () => {
    const archive = buildStoredAce([
      { name: 'a.txt', data: Buffer.from('alpha') },
      { name: 'docs/c.txt', data: Buffer.from('charlie') },
      { name: 'dup.txt', data: Buffer.from('first') },
      { name: 'dup.txt', data: Buffer.from('second') },
    ]);
    const selected = await extractAceArchive(archive, { entries: ['a.txt', 'docs/*'] });
    expect(selected.map((file) => file.filename)).toEqual(['a.txt', 'docs/c.txt']);

    const renamed = await extractAceArchive(archive);
    expect(renamed.filter((file) => file.filename.startsWith('dup')).map((file) => [file.filename, file.buffer.toString()])).toEqual([
      ['dup.txt', 'first'],
      ['dup-1.txt', 'second'],
    ]);
    await expect(extractAceArchive(archive, { collisionPolicy: 'error' })).rejects.toBeInstanceOf(ArchiveEntryCollisionError);
    const overwritten = await extractAceArchive(archive, { collisionPolicy: 'overwrite' });
    expect(overwritten.find((file) => file.filename === 'dup.txt')?.buffer.toString()).toBe('second');
  });

  it('lists entries with sizes, checksums and modification times during inspection', async () => {
    const dosDateTime = 0x4e8c2209;
    const data = Buffer.from('inspection payload');
    const archive = buildAceArchive([
      { name: 'docs', data: Buffer.alloc(0), attribute: ACE_ATTR_DIRECTORY | ACE_ATTR_ARCHIVE, dosDateTime },
      { name: 'docs/note.txt', data, dosDateTime },
      { name: 'empty.txt', data: Buffer.alloc(0), dosDateTime },
    ]);
    const report = await inspectArchive(archive, { filename: 'probe.ace' });
    expect(report).toMatchObject({
      format: 'ace',
      totalEntries: 3,
      totalUncompressedBytes: data.length,
      totalCompressedBytes: data.length,
      isEncrypted: false,
      extractable: true,
      unextractableReasons: [],
    });
    expect(report.entries).toEqual([
      {
        name: 'docs',
        uncompressedSize: 0,
        compressedSize: 0,
        isEncrypted: false,
        isDirectory: true,
        modifiedAt: '2019-04-12T04:16:18.000Z',
        crc32: '00000000',
      },
      {
        name: 'docs/note.txt',
        uncompressedSize: data.length,
        compressedSize: data.length,
        isEncrypted: false,
        isDirectory: false,
        modifiedAt: '2019-04-12T04:16:18.000Z',
        crc32: aceCrc32(data).toString(16).padStart(8, '0'),
      },
      {
        name: 'empty.txt',
        uncompressedSize: 0,
        compressedSize: 0,
        isEncrypted: false,
        isDirectory: false,
        modifiedAt: '2019-04-12T04:16:18.000Z',
        crc32: '00000000',
      },
    ]);
  });
});

describe('ACE Blowfish encryption', () => {
  it('writes the fixed ciphertext of the test Blowfish writer and extracts encrypted stored entries', async () => {
    expect(new AceBlowfishEncryptor('test').encrypt(Buffer.from('AAAAAAAA')).toString('hex')).toBe('c651ef0f46e53b00');

    const secret = Buffer.from('secret!!');
    const archive = buildAceArchive([
      { name: 'secret.txt', data: secret, password: 'test' },
      { name: 'plain.txt', data: Buffer.from('plain') },
    ]);
    const parsed = readAceArchive(archive);
    expect(parsed.isEncrypted).toBe(true);
    expect(parsed.entries[0].isEncrypted).toBe(true);
    expect(parsed.entries[1].isEncrypted).toBe(false);

    const files = await extractAceArchive(archive, { password: 'test' });
    expect(files.map((file) => [file.filename, file.buffer.toString()])).toEqual([
      ['secret.txt', 'secret!!'],
      ['plain.txt', 'plain'],
    ]);
  });

  it('requires a password and rejects a wrong one with typed errors', async () => {
    const archive = buildAceArchive([{ name: 'secret.txt', data: Buffer.from('secret!!'), password: 'test' }]);
    const missing = await extractAceArchive(archive).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ArchivePasswordRequiredError);
    expect((missing as Error).message).toBe('ACE archive is password protected. A password is required to extract.');
    const wrong = await extractAceArchive(archive, { password: 'wrong' }).catch((error: unknown) => error);
    expect(wrong).toBeInstanceOf(InvalidArchivePasswordError);
    expect((wrong as Error).message).toBe('Invalid password for encrypted ACE archive.');
  });

  it('lists encrypted entries during inspection without a password and truncates passwords to 50 bytes', async () => {
    const longPassword = `${'p'.repeat(50)}ignored-suffix`;
    const archive = buildAceArchive([{ name: 'secret.txt', data: Buffer.from('12345678'), password: longPassword }]);
    const report = await inspectArchive(archive, { filename: 'encrypted.ace' });
    expect(report).toMatchObject({ format: 'ace', totalEntries: 1, isEncrypted: true, extractable: true });
    expect(report.entries[0]).toMatchObject({ name: 'secret.txt', isEncrypted: true, uncompressedSize: 8 });
    const files = await extractAceArchive(archive, { password: 'p'.repeat(50) });
    expect(files).toEqual([{ filename: 'secret.txt', buffer: Buffer.from('12345678') }]);
  });
});

describe('ACE split volumes', () => {
  it('refuses a multi-volume archive and a continuation entry', async () => {
    const multi = buildStoredAce([{ name: 'a.txt', data: Buffer.from('a') }], { multivolume: true });
    const failure = await extractAceArchive(multi).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MissingVolumeError);
    expect((failure as Error).message).toBe(
      'Could not read the archive: it is the first part of a multi-volume set and the other parts are not part of the upload; upload all parts together as one archive.'
    );
    await expect(inspectArchive(multi, { filename: 'multi.ace' })).rejects.toBeInstanceOf(MissingVolumeError);

    const later = buildStoredAce([{ name: 'a.txt', data: Buffer.from('a') }], { volume: 2 });
    expect(() => readAceArchive(later)).toThrow(MissingVolumeError);
    expect(() => readAceArchive(later)).toThrow(/later part of a multi-volume set/);

    const continuesNext = buildAceArchive([{ name: 'a.txt', data: Buffer.from('a'), contNext: true }]);
    expect(() => readAceArchive(continuesNext)).toThrow(MissingVolumeError);
    expect(() => readAceArchive(continuesNext)).toThrow(/first part of a multi-volume set/);
    const continuesPrev = buildAceArchive([{ name: 'a.txt', data: Buffer.from('a'), contPrev: true }]);
    expect(() => readAceArchive(continuesPrev)).toThrow(MissingVolumeError);
    expect(() => readAceArchive(continuesPrev)).toThrow(/later part of a multi-volume set/);
  });
});

describe('ACE fail-closed checks', () => {
  it('rejects bytes that are not an ACE archive, a corrupt header and truncated entry data', async () => {
    const junk = await extractAceArchive(Buffer.from('anything at all')).catch((error: unknown) => error);
    expect(junk).toBeInstanceOf(CorruptStreamError);
    expect((junk as Error).message).toBe('Invalid ACE archive: not an ACE archive');
    expect(isAceArchive(Buffer.from('anything at all'))).toBe(false);

    const archive = buildStoredAce([{ name: 'a.txt', data: Buffer.from('alpha') }]);
    const corrupt = Buffer.from(archive);
    const fileHeaderOffset = 4 + archive.readUInt16LE(2);
    corrupt[fileHeaderOffset] ^= 0xff;
    const headerFailure = await extractAceArchive(corrupt).catch((error: unknown) => error);
    expect(headerFailure).toBeInstanceOf(CorruptStreamError);
    expect((headerFailure as Error).message).toBe('Invalid ACE archive: header CRC failed');

    const truncated = await extractAceArchive(archive.subarray(0, archive.length - 2)).catch((error: unknown) => error);
    expect(truncated).toBeInstanceOf(CorruptStreamError);
    expect((truncated as Error).message).toBe("Invalid ACE archive: the data of 'a.txt' runs past the end of the archive");
  });

  it('rejects an entry whose CRC-32 does not match and one whose decoded size differs', async () => {
    const badCrc = buildAceArchive([{ name: 'bad.txt', data: Buffer.from('good'), stored: Buffer.from('evil') }]);
    const crcFailure = await extractAceArchive(badCrc).catch((error: unknown) => error);
    expect(crcFailure).toBeInstanceOf(CorruptStreamError);
    expect((crcFailure as Error).message).toBe("Invalid ACE archive: 'bad.txt' does not match its CRC-32");

    const wrongSize = buildAceArchive([{ name: 'short.txt', data: Buffer.from('12345'), uncompressedSize: 7 }]);
    const sizeFailure = await extractAceArchive(wrongSize).catch((error: unknown) => error);
    expect(sizeFailure).toBeInstanceOf(CorruptStreamError);
    expect((sizeFailure as Error).message).toBe('Invalid ACE archive: stored data is truncated');
  });

  it('refuses compression methods other than stored, LZ77 and blocked mode', async () => {
    const archive = buildAceArchive([
      { name: 'mystery.bin', data: Buffer.from('payload'), method: 9, stored: Buffer.from('payload') },
    ]);
    const failure = await extractAceArchive(archive).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UnsupportedArchiveMethodError);
    expect((failure as Error).message).toBe("ACE entry 'mystery.bin' uses compression method 9, which is not supported.");
    const report = await inspectArchive(archive, { filename: 'mystery.ace' });
    expect(report.entries.map((entry) => entry.name)).toEqual(['mystery.bin']);
  });

  it('stops decoding when the request signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const failure = await extractAceArchive(fixture('license1.ace'), { signal: controller.signal }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe('AbortError');
  });

  it('refuses traversal names on extraction but reports them from inspection', async () => {
    const archive = buildStoredAce([{ name: '../evil.txt', data: Buffer.from('x') }]);
    const extraction = await extractAceArchive(archive).catch((error: unknown) => error);
    expect(extraction).toBeInstanceOf(UnsafeArchiveError);
    expect((extraction as UnsafeArchiveError).reason).toBe('path-traversal');
    const report = await inspectArchive(archive, { filename: 'evil.ace' });
    expect(report.extractable).toBe(false);
    expect(report.entries[0]).toMatchObject({ name: '../evil.txt', unsafePath: true });
  });

  it('enforces the entry count, uncompressed size and ratio caps', async () => {
    const archive = buildStoredAce([
      { name: 'a.txt', data: Buffer.from('a') },
      { name: 'b.txt', data: Buffer.from('b') },
      { name: 'c.txt', data: Buffer.from('c') },
    ]);
    const tooMany = await extractAceArchive(archive, { limits: { MAX_FILES: 2, MAX_UNCOMPRESSED_SIZE: 500, MAX_RATIO: 100 } }).catch((error: unknown) => error);
    expect(tooMany).toBeInstanceOf(DecompressionLimitError);
    expect((tooMany as Error).message).toBe('Archive bomb detected: file count exceeds limit of 2');

    const small = { MAX_FILES: 10, MAX_UNCOMPRESSED_SIZE: 2, MAX_RATIO: 100 };
    const tooLarge = await extractAceArchive(archive, { limits: small }).catch((error: unknown) => error);
    expect(tooLarge).toBeInstanceOf(DecompressionLimitError);
    expect((tooLarge as Error).message).toMatch(/Archive bomb detected: uncompressed size exceeds limit of 2 bytes/);

    const ratioArchive = buildAceArchive([
      { name: 'zeros.bin', data: Buffer.alloc(0), stored: Buffer.alloc(0), uncompressedSize: 40 * 1024 * 1024 },
    ]);
    const ratioLimits = { MAX_FILES: 10, MAX_UNCOMPRESSED_SIZE: 500 * 1024 * 1024, MAX_RATIO: 100 };
    const ratioFailure = await extractAceArchive(ratioArchive, { limits: ratioLimits }).catch((error: unknown) => error);
    expect(ratioFailure).toBeInstanceOf(DecompressionLimitError);
    expect((ratioFailure as Error).message).toMatch(/Archive bomb detected: compression ratio \([0-9.]+:1\) exceeds 100:1 limit/);
  });
});

describe('ACE conversions', () => {
  it('converts a real ACE archive to ZIP with its member intact', async () => {
    const converted = await convertFile(fixture('license1.ace'), 'ace', 'zip', {}, 'license1.ace');
    const entries = await extractZipArchive(converted.buffer);
    expect(entries).toHaveLength(1);
    expect(entries[0].filename).toBe('LICENSE');
    expect(entries[0].buffer.length).toBe(LICENSE_SIZE);
    expect(crc32(entries[0].buffer)).toBe(LICENSE_CRC);
    expect(converted.filename).toBe('license1.zip');
  });

  it('converts an encrypted ACE archive with the password passed through options', async () => {
    const archive = buildAceArchive([{ name: 'secret.txt', data: Buffer.from('12345678'), password: 'open-sesame' }]);
    const converted = await convertFile(archive, 'ace', 'zip', { password: 'open-sesame' }, 'secret.ace');
    const entries = await extractZipArchive(converted.buffer, { password: 'open-sesame' });
    expect(entries.map((entry) => [entry.filename, entry.buffer.toString()])).toEqual([['secret.txt', '12345678']]);
  });

  it('converts an empty ACE archive to a valid empty ZIP instead of refusing it', async () => {
    const converted = await convertFile(buildAceArchive([]), 'ace', 'zip', {}, 'empty.ace');
    expect(converted.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(converted.buffer.length).toBeGreaterThanOrEqual(22);
  });
});
