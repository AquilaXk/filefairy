import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { convertFile } from '../src/lib/conversions';
import { inspectArchive } from '../src/lib/conversions/archive';
import { extractZipArchive } from '../src/lib/conversions/archive';
import {
  extractAlzArchive,
  readAlzArchive,
} from '../src/lib/conversions/archive-alz-reader';
import {
  buildAlzArchive,
  ALZ_ATTR_DIRECTORY,
  ALZ_DESCRIPTOR_DATA_DESCR,
} from './helpers/alz-archive';
import {
  ArchivePasswordRequiredError,
  CorruptStreamError,
  DecompressionLimitError,
  InvalidArchivePasswordError,
  MissingVolumeError,
  UnsupportedArchiveMethodError,
} from '../src/lib/types';
import { UnsafeArchiveError } from '../src/lib/conversions/archive-extraction-safety';

/**
 * ALZ archives: stored, raw DEFLATE and ALZ-framed bzip2 entries; CP949 names; ZipCrypto encryption; standalone
 * directory entries; the split-volume refusal and the fail-closed checks (CRC, declared size, unknown method, unsafe
 * names, resource caps). The sample archives under tests/fixtures/alz are public-domain files written by ALZ writers
 * (see their README); the synthesized archives come from tests/helpers/alz-archive.ts, authored separately from the
 * reader under test.
 */

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'alz');
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURE_DIR, name));
const crc32 = (bytes: Buffer): number => zlib.crc32(bytes);

interface ExpectedFile {
  name: string;
  size: number;
  crc: number;
}

/** `store.alz`: ten stored entries (CP949 names included) with their original lengths and CRC-32. */
const STORE_FILES: readonly ExpectedFile[] = [
  { name: 'binary.bin', size: 1024, crc: 0xb70b4c26 },
  { name: 'empty.txt', size: 0, crc: 0x00000000 },
  { name: 'euckr_content.txt', size: 71, crc: 0x3e3e0f3f },
  { name: 'hello.txt', size: 131, crc: 0x1b239eb9 },
  { name: 'large.txt', size: 131364, crc: 0xfe5598ec },
  { name: 'repeated.txt', size: 720, crc: 0x33ab076a },
  { name: '뷁테스트.txt', size: 72, crc: 0x64205eb3 },
  { name: '한글파일.txt', size: 56, crc: 0xf223d6ec },
  { name: 'subdir/inner.txt', size: 28, crc: 0xda872f18 },
  { name: 'subdir/nested/deep.txt', size: 20, crc: 0xaab59c3d },
];

function expectFiles(files: Array<{ filename: string; buffer: Buffer }>, expected: readonly ExpectedFile[]): void {
  const byName = new Map(files.map((file) => [file.filename, file.buffer]));
  for (const want of expected) {
    const got = byName.get(want.name);
    expect(got, `missing ${want.name}`).toBeDefined();
    expect(got?.length, want.name).toBe(want.size);
    expect(crc32(got as Buffer), want.name).toBe(want.crc);
  }
}

describe('reading ALZ archives', () => {
  it('extracts every stored entry of a real ALZ archive, including CP949 names and an empty file', async () => {
    const files = await extractAlzArchive(fixture('store.alz'));
    expect(files).toHaveLength(STORE_FILES.length);
    expectFiles(files, STORE_FILES);
  });

  it('extracts raw DEFLATE and ALZ-framed bzip2 entries from real archives', async () => {
    const deflated = await extractAlzArchive(fixture('deflate_pure.alz'));
    expectFiles(deflated, [{ name: 'text.txt', size: 9000, crc: 0x1859c604 }]);

    const bzip2Files = await extractAlzArchive(fixture('bzip2.alz'));
    expect(bzip2Files).toHaveLength(2);
    expectFiles(bzip2Files, [
      { name: 'a.txt', size: 2340, crc: 0xcf5af352 },
      { name: 'b.txt', size: 2160, crc: 0x7b6217fe },
    ]);
  });

  it('decodes a multi-block ALZ-framed bzip2 entry', async () => {
    let state = 0x12345678;
    const data = Buffer.alloc(1_200_000);
    for (let i = 0; i < data.length; i++) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      data[i] = i % 64 < 40 ? (i / 997) & 0xff : (state >>> 24) & 0xff;
    }
    const archive = buildAlzArchive([{ name: 'big.bin', data, method: 1 }]);
    const files = await extractAlzArchive(archive);
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe('big.bin');
    expect(files[0].buffer.length).toBe(data.length);
    expect(crc32(files[0].buffer)).toBe(crc32(data));

    const probe = await inspectArchive(archive, { filename: 'big.alz' });
    expect(probe.entries[0]).toMatchObject({ name: 'big.bin', uncompressedSize: data.length, crc32: crc32(data).toString(16).padStart(8, '0') });
  }, 120_000);

  it('extracts directory-tree archives keeping the regular files of the tree', async () => {
    const files = await extractAlzArchive(fixture('dir_tree.alz'));
    expectFiles(files, [
      { name: 'work/tree/top.txt', size: 10, crc: 0xfb2ea7cf },
      { name: 'work/tree/sub/one.txt', size: 8, crc: 0xd874ffc9 },
      { name: 'work/tree/sub/deeper/two.txt', size: 8, crc: 0xf359ac0a },
      { name: 'work/tree/sub/deeper/deepest/three.txt', size: 16, crc: 0x75ec5dfb },
    ]);
    const report = await inspectArchive(fixture('dir_tree.alz'), { filename: 'dir_tree.alz' });
    const folder = report.entries.find((entry) => entry.name === 'work/tree/empty_folder');
    expect(folder).toMatchObject({ isDirectory: true, uncompressedSize: 0 });
  });

  it('reads UTF-8 names as UTF-8 and CP949 names as CP949', async () => {
    const utf8Name = '테스트.txt';
    const cp949Name = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x2e, 0x74, 0x78, 0x74]);
    const archive = buildAlzArchive([
      { name: utf8Name, data: Buffer.from('alpha') },
      { name: cp949Name, data: Buffer.from('beta') },
    ]);
    const parsed = readAlzArchive(archive);
    expect(parsed.entries.map((entry) => entry.name)).toEqual([utf8Name, '한글.txt']);
    const files = await extractAlzArchive(archive);
    expect(files.map((file) => file.filename)).toEqual([utf8Name, '한글.txt']);
  });

  it('reads 1-byte and 8-byte size fields and descriptor width zero entries', async () => {
    const narrow = buildAlzArchive([{ name: 'narrow.txt', data: Buffer.from('narrow entry'), width: 1 }]);
    expect(await extractAlzArchive(narrow)).toEqual([{ filename: 'narrow.txt', buffer: Buffer.from('narrow entry') }]);

    const wide = buildAlzArchive([{ name: 'wide.txt', data: Buffer.from('wide entry'), width: 8 }]);
    expect(await extractAlzArchive(wide)).toEqual([{ filename: 'wide.txt', buffer: Buffer.from('wide entry') }]);

    const noSizes = buildAlzArchive([{ name: 'empty.txt', data: Buffer.alloc(0), width: 0 }]);
    expect(await extractAlzArchive(noSizes)).toEqual([{ filename: 'empty.txt', buffer: Buffer.alloc(0) }]);
  });
});

describe('ALZ ZipCrypto encryption', () => {
  it('extracts encrypted stored and deflated entries with the password', async () => {
    const stored = await extractAlzArchive(fixture('enc_store.alz'), { password: 'test1234' });
    expectFiles(stored, [{ name: 'text.txt', size: 3600, crc: 0x2c19aec0 }]);

    const deflated = await extractAlzArchive(fixture('enc_deflate.alz'), { password: 'test1234' });
    expectFiles(deflated, [
      { name: 'a.txt', size: 3150, crc: 0x7a553a9d },
      { name: 'b.bin', size: 512, crc: 0x7735137b },
    ]);
  });

  it('requires a password and rejects a wrong one with typed errors', async () => {
    const archive = fixture('enc_store.alz');
    await expect(extractAlzArchive(archive)).rejects.toBeInstanceOf(ArchivePasswordRequiredError);
    await expect(extractAlzArchive(archive, { password: 'test1234' })).resolves.toHaveLength(1);
    const wrong = await extractAlzArchive(archive, { password: 'wrong' }).catch((error: unknown) => error);
    expect(wrong).toBeInstanceOf(InvalidArchivePasswordError);
    expect((wrong as Error).message).toBe('Invalid password for encrypted ALZ archive.');
  });

  it('derives the keys from CP949 password bytes and validates a data-descriptor check byte', async () => {
    const data = Buffer.from('secret payload');
    const archive = buildAlzArchive([
      { name: 'secret.txt', data, password: '한글', descriptor: ALZ_DESCRIPTOR_DATA_DESCR },
    ]);
    const parsed = readAlzArchive(archive);
    expect(parsed.entries[0].isEncrypted).toBe(true);
    const files = await extractAlzArchive(archive, { password: '한글' });
    expect(files).toEqual([{ filename: 'secret.txt', buffer: data }]);
    await expect(extractAlzArchive(archive, { password: 'hangul' })).rejects.toBeInstanceOf(InvalidArchivePasswordError);
  });

  it('lists encrypted entries during inspection without a password', async () => {
    const report = await inspectArchive(fixture('enc_store.alz'), { filename: 'enc_store.alz' });
    expect(report).toMatchObject({ format: 'alz', totalEntries: 1, isEncrypted: true, extractable: true });
    expect(report.entries[0]).toMatchObject({ name: 'text.txt', isEncrypted: true, uncompressedSize: 3600 });
  });
});

describe('ALZ split volumes', () => {
  it('refuses a first volume whose later volumes are not part of the upload', async () => {
    const failure = await extractAlzArchive(fixture('split_store.alz')).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MissingVolumeError);
    expect((failure as Error).message).toBe(
      'Could not read the archive: it is the first part of a multi-volume set and the other parts are not part of the upload; upload all parts together as one archive.'
    );
    await expect(inspectArchive(fixture('split_store.alz'), { filename: 'split_store.alz' })).rejects.toBeInstanceOf(MissingVolumeError);
  });

  it('refuses a split marker and a later volume header', () => {
    const marked = buildAlzArchive([{ name: 'a.txt', data: Buffer.from('a') }], { split: true });
    expect(() => readAlzArchive(marked)).toThrow(MissingVolumeError);
    expect(() => readAlzArchive(marked)).toThrow(/first part of a multi-volume set/);

    const later = buildAlzArchive([{ name: 'a.txt', data: Buffer.from('a') }], { volumeIndex: 2 });
    expect(() => readAlzArchive(later)).toThrow(MissingVolumeError);
    expect(() => readAlzArchive(later)).toThrow(/later part of a multi-volume set/);

  });
});

describe('ALZ fail-closed checks', () => {
  it('rejects bytes that are not an ALZ archive, a truncated archive and trailing data', async () => {
    const junk = await extractAlzArchive(Buffer.from('anything at all')).catch((error: unknown) => error);
    expect(junk).toBeInstanceOf(CorruptStreamError);
    expect((junk as Error).message).toBe('Invalid ALZ archive: not an ALZ archive');
    const archive = buildAlzArchive([{ name: 'a.txt', data: Buffer.from('alpha') }]);
    const truncated = await extractAlzArchive(archive.subarray(0, archive.length - 2)).catch((error: unknown) => error);
    expect(truncated).toBeInstanceOf(CorruptStreamError);
    expect((truncated as Error).message).toMatch(/Invalid ALZ archive:/);
    const trailing = await extractAlzArchive(Buffer.concat([archive, Buffer.from('extra')])).catch((error: unknown) => error);
    expect(trailing).toBeInstanceOf(CorruptStreamError);
    expect((trailing as Error).message).toBe('Invalid ALZ archive: unexpected data after the end-of-archive record');
  });

  it('rejects an entry whose CRC-32 does not match its data', async () => {
    const archive = buildAlzArchive([{ name: 'bad.txt', data: Buffer.from('good'), stored: Buffer.from('evil') }]);
    const failure = await extractAlzArchive(archive).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CorruptStreamError);
    expect((failure as Error).message).toBe("Invalid ALZ archive: 'bad.txt' does not match its CRC-32");
  });

  it('rejects a stored entry whose size differs and a deflated entry that expands past its declared size', async () => {
    const wrongSize = buildAlzArchive([{ name: 'short.txt', data: Buffer.from('12345'), uncompressedSize: 7 }]);
    const wrongFailure = await extractAlzArchive(wrongSize).catch((error: unknown) => error);
    expect(wrongFailure).toBeInstanceOf(CorruptStreamError);
    expect((wrongFailure as Error).message).toBe("Invalid ALZ archive: 'short.txt' stores 5 bytes but declares 7");

    const lies = buildAlzArchive([
      { name: 'bomb.bin', data: Buffer.alloc(2048), method: 2, uncompressedSize: 16 },
    ]);
    const failure = await extractAlzArchive(lies).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CorruptStreamError);
    expect((failure as Error).message).toBe("Invalid ALZ archive: 'bomb.bin' decodes to more than the 16 bytes it declares");
  });

  it('refuses compression methods other than store, bzip2 and deflate', async () => {
    const archive = buildAlzArchive([
      { name: 'mystery.bin', data: Buffer.from('payload'), method: 3, stored: Buffer.from('payload'), crc: crc32(Buffer.from('payload')) },
    ]);
    await expect(extractAlzArchive(archive)).rejects.toBeInstanceOf(UnsupportedArchiveMethodError);
    const report = await inspectArchive(archive, { filename: 'mystery.alz' });
    expect(report.entries.map((entry) => entry.name)).toEqual(['mystery.bin']);
  });

  it('stops decoding when the request signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const failure = await extractAlzArchive(fixture('store.alz'), { signal: controller.signal }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe('AbortError');
  });

  it('refuses traversal names on extraction but reports them from inspection', async () => {
    const archive = buildAlzArchive([{ name: '../evil.txt', data: Buffer.from('x') }]);
    const extraction = await extractAlzArchive(archive).catch((error: unknown) => error);
    expect(extraction).toBeInstanceOf(UnsafeArchiveError);
    expect((extraction as UnsafeArchiveError).reason).toBe('path-traversal');
    const report = await inspectArchive(archive, { filename: 'evil.alz' });
    expect(report.extractable).toBe(false);
    expect(report.entries[0]).toMatchObject({ name: '../evil.txt', unsafePath: true });
  });

  it('enforces the entry count, uncompressed size and ratio caps', async () => {
    const archive = buildAlzArchive([
      { name: 'a.txt', data: Buffer.from('a') },
      { name: 'b.txt', data: Buffer.from('b') },
      { name: 'c.txt', data: Buffer.from('c') },
    ]);
    const limits = { MAX_FILES: 2, MAX_UNCOMPRESSED_SIZE: 500, MAX_RATIO: 100 };
    const tooMany = await extractAlzArchive(archive, { limits }).catch((error: unknown) => error);
    expect(tooMany).toBeInstanceOf(DecompressionLimitError);
    expect((tooMany as Error).message).toBe('Archive bomb detected: file count exceeds limit of 2');

    const small = { MAX_FILES: 10, MAX_UNCOMPRESSED_SIZE: 2, MAX_RATIO: 100 };
    const tooLarge = await extractAlzArchive(archive, { limits: small }).catch((error: unknown) => error);
    expect(tooLarge).toBeInstanceOf(DecompressionLimitError);
    expect((tooLarge as Error).message).toMatch(/Archive bomb detected: uncompressed size exceeds limit of 2 bytes/);

    const ratioArchive = buildAlzArchive([{ name: 'zeros.bin', data: Buffer.alloc(40 * 1024 * 1024), method: 2 }]);
    const ratioLimits = { MAX_FILES: 10, MAX_UNCOMPRESSED_SIZE: 500 * 1024 * 1024, MAX_RATIO: 100 };
    const failure = await extractAlzArchive(ratioArchive, { limits: ratioLimits }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DecompressionLimitError);
    expect((failure as Error).message).toMatch(/Archive bomb detected: compression ratio \([0-9.]+:1\) exceeds 100:1 limit/);
  }, 120_000);

  it('lists entries with sizes, checksums and modification times during inspection', async () => {
    const dosDateTime = 0x4e8c2209;
    const data = Buffer.from('inspection payload');
    const archive = buildAlzArchive([
      { name: 'docs', data: Buffer.alloc(0), attribute: ALZ_ATTR_DIRECTORY | 0x20, dosDateTime },
      { name: 'docs/note.txt', data, method: 2, dosDateTime },
    ]);
    const report = await inspectArchive(archive, { filename: 'probe.alz' });
    expect(report).toMatchObject({
      format: 'alz',
      totalEntries: 2,
      totalUncompressedBytes: data.length,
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
        compressedSize: expect.any(Number),
        isEncrypted: false,
        isDirectory: false,
        modifiedAt: '2019-04-12T04:16:18.000Z',
        crc32: crc32(data).toString(16).padStart(8, '0'),
      },
    ]);
  });
});

describe('ALZ conversions', () => {
  it('converts a real ALZ archive to ZIP with every entry intact', async () => {
    const converted = await convertFile(fixture('store.alz'), 'alz', 'zip', {}, 'store.alz');
    const entries = await extractZipArchive(converted.buffer);
    expectFiles(entries, STORE_FILES);
    expect(converted.filename).toBe('store.zip');
  });

  it('converts an empty ALZ archive to a valid empty ZIP instead of refusing it', async () => {
    const converted = await convertFile(buildAlzArchive([]), 'alz', 'zip', {}, 'empty.alz');
    expect(converted.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(converted.buffer.length).toBeGreaterThanOrEqual(22);
  });
});
