import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnsafeArchiveError } from '../src/lib/conversions/archive-extraction-safety';
import { readZipUncompressedTotalFromFile } from '../src/lib/conversions/archive-zip-tail';
import { DecompressionLimitError, UnsupportedArchiveMethodError } from '../src/lib/types';
import { craftZip, craftZipArchive, zip64Extra } from './helpers/zip-craft';

/**
 * Compact adversarial and round-trip tests for the bounded ZIP64 central-directory tail reader
 * (`readZipUncompressedTotalFromFile` in `src/lib/conversions/archive-zip-tail.ts`).
 */

const MAX_U32 = 0xffffffff;
const ZIP64_END_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const END_SIGNATURE = 0x06054b50;
const DIGITAL_SIGNATURE_RECORD = 0x05054b50;

let tempDir = '';
let counter = 0;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-tail-zip64-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeBin(name: string, bytes: Buffer): { filePath: string; fileBytes: number } {
  counter += 1;
  const filePath = path.join(tempDir, `${counter}-${name}.zip`);
  fs.writeFileSync(filePath, bytes);
  return { filePath, fileBytes: bytes.length };
}

function readTail(name: string, bytes: Buffer, maxFiles?: number): number {
  const { filePath, fileBytes } = writeBin(name, bytes);
  return readZipUncompressedTotalFromFile(filePath, fileBytes, maxFiles);
}

describe('readZipUncompressedTotalFromFile valid compact ZIP64 round-trips', () => {
  it('sums regular and 0xffffffff ZIP64-extended entry sizes across a compact ZIP64 archive', () => {
    const bigDeclared = 5_000_000_000n;
    const extraBefore = Buffer.alloc(6);
    extraBefore.writeUInt16LE(0x5455, 0); // unrelated extended timestamp header
    extraBefore.writeUInt16LE(2, 2);
    extraBefore.writeUInt16LE(0x1234, 4);

    const archive = craftZip(
      [
        {
          name: 'big.bin',
          data: Buffer.from('tiny-payload'),
          method: 0,
          uncompressedSize: MAX_U32,
          localUncompressedSize: MAX_U32,
          centralExtra: Buffer.concat([extraBefore, zip64Extra({ uncompressed: bigDeclared })]),
        },
        {
          name: 'small.txt',
          data: Buffer.from('hello world'),
          method: 0,
        },
      ],
      { zip64End: true }
    );

    expect(readTail('valid-zip64', archive)).toBe(Number(bigDeclared) + 'hello world'.length);
  });

  it('clamps ZIP64 entry uncompressed size above MAX_SAFE_INTEGER to MAX_SAFE_INTEGER', () => {
    const huge = BigInt(Number.MAX_SAFE_INTEGER) + 1024n;
    const archive = craftZip(
      [
        {
          name: 'huge.bin',
          data: Buffer.from('x'),
          method: 0,
          uncompressedSize: MAX_U32,
          centralExtra: zip64Extra({ uncompressed: huge }),
        },
      ],
      { zip64End: true }
    );

    expect(readTail('clamp-max-safe', archive)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('accepts a central directory that ends with a ZIP digital signature record', () => {
    const base = craftZipArchive([{ name: 'doc.xml', data: Buffer.from('<root/>'), method: 0 }]);
    const sigRecord = Buffer.alloc(6);
    sigRecord.writeUInt32LE(DIGITAL_SIGNATURE_RECORD, 0);
    sigRecord.writeUInt16LE(0, 4);

    const beforeEocd = base.archive.subarray(0, base.directoryOffset + base.directorySize);
    const eocd = Buffer.from(base.archive.subarray(base.directoryOffset + base.directorySize));
    eocd.writeUInt32LE(base.directorySize + sigRecord.length, 12);
    const withSig = Buffer.concat([beforeEocd, sigRecord, eocd]);

    expect(readTail('with-digital-sig', withSig)).toBe('<root/>'.length);
  });
});

describe('readZipUncompressedTotalFromFile hostile ZIP64 extra fields and saturated sizes', () => {
  it('refuses a 0xffffffff uncompressed size with no ZIP64 extra field', () => {
    const archive = craftZip(
      [
        {
          name: 'missing-extra.bin',
          data: Buffer.from('abc'),
          method: 0,
          uncompressedSize: MAX_U32,
        },
      ],
      { zip64End: true }
    );

    expect(() => readTail('missing-zip64-extra', archive)).toThrow(UnsafeArchiveError);
    expect(() => readTail('missing-zip64-extra-msg', archive)).toThrow(/saturated uncompressed size without ZIP64 extra field/);
  });

  it('refuses a truncated ZIP64 extra field shorter than 8 bytes', () => {
    const truncated = Buffer.alloc(8);
    truncated.writeUInt16LE(0x0001, 0);
    truncated.writeUInt16LE(4, 2); // claims 4 bytes, needs >= 8
    truncated.writeUInt32LE(1234, 4);

    const archive = craftZip(
      [
        {
          name: 'trunc.bin',
          data: Buffer.from('abc'),
          method: 0,
          uncompressedSize: MAX_U32,
          centralExtra: truncated,
        },
      ],
      { zip64End: true }
    );

    expect(() => readTail('truncated-zip64-extra', archive)).toThrow(UnsafeArchiveError);
    expect(() => readTail('truncated-zip64-extra-msg', archive)).toThrow(/truncated ZIP64 extended size field/);
  });

  it('refuses a central directory extra field whose declared length overruns the entry extra area', () => {
    const overrun = Buffer.alloc(6);
    overrun.writeUInt16LE(0x0001, 0);
    overrun.writeUInt16LE(32, 2); // declares 32 bytes inside a 6-byte extra buffer

    const archive = craftZip(
      [
        {
          name: 'overrun.bin',
          data: Buffer.from('abc'),
          method: 0,
          uncompressedSize: MAX_U32,
          centralExtra: overrun,
        },
      ],
      { zip64End: true }
    );

    expect(() => readTail('overrun-extra', archive)).toThrow(UnsafeArchiveError);
    expect(() => readTail('overrun-extra-msg', archive)).toThrow(/extra field overruns entry/);
  });
});

describe('readZipUncompressedTotalFromFile hostile ZIP64 end/locator records, multi-disk, and bounds', () => {
  function craftZip64Parts() {
    const layout = craftZipArchive([{ name: 'a.txt', data: Buffer.from('hello'), method: 0 }], { zip64End: true });
    const eocdOffset = layout.archive.length - 22;
    const locatorOffset = eocdOffset - 20;
    const zip64EndOffset = locatorOffset - 56;
    return { archive: Buffer.from(layout.archive), zip64EndOffset, locatorOffset, eocdOffset };
  }

  it('refuses ZIP64 locator offset > MAX_SAFE_INTEGER', () => {
    const { archive, locatorOffset } = craftZip64Parts();
    archive.writeBigUInt64LE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, locatorOffset + 8);
    expect(() => readTail('locator-offset-unsafe', archive)).toThrow(UnsafeArchiveError);
    expect(() => readTail('locator-offset-unsafe-msg', archive)).toThrow(/exceeds safe integer range/);
  });

  it('refuses ZIP64 end record entry count or directory size > MAX_SAFE_INTEGER', () => {
    const { archive: countOverflow, zip64EndOffset: z1 } = craftZip64Parts();
    const unsafeBig = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    countOverflow.writeBigUInt64LE(unsafeBig, z1 + 24);
    countOverflow.writeBigUInt64LE(unsafeBig, z1 + 32);
    expect(() => readTail('zip64-count-unsafe', countOverflow)).toThrow(/ZIP64 entry count exceeds safe integer range/);

    const { archive: sizeOverflow, zip64EndOffset: z2 } = craftZip64Parts();
    sizeOverflow.writeBigUInt64LE(unsafeBig, z2 + 40);
    expect(() => readTail('zip64-dirsize-unsafe', sizeOverflow)).toThrow(/ZIP64 central directory size exceeds safe integer range/);
  });

  it('refuses a ZIP64 locator whose ZIP64 end record signature or record size is invalid', () => {
    const { archive: badSig, zip64EndOffset: z1 } = craftZip64Parts();
    badSig.writeUInt32LE(0xdeadbeef, z1);
    expect(() => readTail('missing-zip64-end', badSig)).toThrow(UnsafeArchiveError);
    expect(() => readTail('missing-zip64-end-msg', badSig)).toThrow(/missing ZIP64 end record/);

    const { archive: badSize, zip64EndOffset: z2 } = craftZip64Parts();
    badSize.writeBigUInt64LE(100n, z2 + 4);
    expect(() => readTail('bad-zip64-end-size', badSize)).toThrow(/missing ZIP64 end record/);
  });

  it('refuses multi-disk ZIP64 locator, multi-disk ZIP64 end record, mismatched disk counts, and multi-disk EOCD', () => {
    const { archive: locDisk, locatorOffset: l1 } = craftZip64Parts();
    locDisk.writeUInt32LE(2, l1 + 4);
    expect(() => readTail('multidisk-locator-disk', locDisk)).toThrow(UnsupportedArchiveMethodError);

    const { archive: locTotal, locatorOffset: l2 } = craftZip64Parts();
    locTotal.writeUInt32LE(2, l2 + 16);
    expect(() => readTail('multidisk-locator-total', locTotal)).toThrow(UnsupportedArchiveMethodError);

    const { archive: endDisk, zip64EndOffset: z1 } = craftZip64Parts();
    endDisk.writeUInt32LE(1, z1 + 16);
    expect(() => readTail('multidisk-end-disk', endDisk)).toThrow(UnsupportedArchiveMethodError);

    const { archive: countMismatch, zip64EndOffset: z2 } = craftZip64Parts();
    countMismatch.writeBigUInt64LE(2n, z2 + 32); // total=2 vs onDisk=1
    expect(() => readTail('multidisk-end-mismatch', countMismatch)).toThrow(UnsupportedArchiveMethodError);

    const regular = Buffer.from(craftZip([{ name: 'a.txt', data: Buffer.from('x'), method: 0 }]));
    regular.writeUInt16LE(1, regular.length - 22 + 4); // non-zero disk number in EOCD
    expect(() => readTail('multidisk-eocd', regular)).toThrow(UnsupportedArchiveMethodError);
  });

  it('enforces maxFiles and 64 MiB central-directory limits with DecompressionLimitError', () => {
    const { archive: tooMany } = craftZip64Parts();
    expect(() => readTail('exceeds-max-files', tooMany, 0)).toThrow(DecompressionLimitError);

    const { archive: hugeDir, zip64EndOffset } = craftZip64Parts();
    hugeDir.writeBigUInt64LE(BigInt(64 * 1024 * 1024 + 1), zip64EndOffset + 40);
    expect(() => readTail('exceeds-cd-limit', hugeDir)).toThrow(DecompressionLimitError);
  });

  it('refuses files smaller than EOCD, missing EOCD, ambiguous overlapping EOCD, and trailing CD garbage', () => {
    expect(() => readTail('too-short', Buffer.alloc(10))).toThrow(/smaller than EOCD/);
    expect(() => readTail('no-eocd', Buffer.alloc(64, 0x41))).toThrow(/end of central directory record not found/);

    // Craft two overlapping plausible EOCD records in the tail.
    const eocd1 = Buffer.alloc(22);
    eocd1.writeUInt32LE(END_SIGNATURE, 0);
    eocd1.writeUInt16LE(22, 20); // comment extends across the second EOCD
    const eocd2 = Buffer.alloc(22);
    eocd2.writeUInt32LE(END_SIGNATURE, 0);
    eocd2.writeUInt16LE(0, 20);
    expect(() => readTail('ambiguous-eocd', Buffer.concat([eocd1, eocd2]))).toThrow(/ambiguous end of central directory records/);

    // Trailing non-signature bytes inside central directory.
    const base = craftZipArchive([{ name: 'a.txt', data: Buffer.from('ok'), method: 0 }]);
    const garbage = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const beforeEocd = base.archive.subarray(0, base.directoryOffset + base.directorySize);
    const eocd = Buffer.from(base.archive.subarray(base.directoryOffset + base.directorySize));
    eocd.writeUInt32LE(base.directorySize + garbage.length, 12);
    expect(() => readTail('trailing-cd-garbage', Buffer.concat([beforeEocd, garbage, eocd]))).toThrow(/trailing bytes in central directory/);
  });

  it('verifies ZIP64 locator signature constant aligns with crafted ZIP64 header', () => {
    const { archive, zip64EndOffset, locatorOffset } = craftZip64Parts();
    expect(archive.readUInt32LE(zip64EndOffset)).toBe(ZIP64_END_SIGNATURE);
    expect(archive.readUInt32LE(locatorOffset)).toBe(ZIP64_LOCATOR_SIGNATURE);
    expect(readTail('verified-header-roundtrip', archive)).toBe('hello'.length);
  });
});
