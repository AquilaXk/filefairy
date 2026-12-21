import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  extractClassicHfsArchive,
  isClassicHfsBuffer,
  readClassicHfsVolume,
} from '../src/lib/conversions/archive-hfs-reader';
import { inspectArchive } from '../src/lib/conversions/archive-inspect';
import { UnreadableArchiveError, UnsafeArchiveError } from '../src/lib/conversions/archive-extraction-safety';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { oracleTest } from './helpers/oracle-test';
import { buildStoredRar4 } from './helpers/rar4-stored';
import { requireRealworldSample } from './helpers/realworld-sample';

/**
 * An archive that cannot be converted is refused with a typed answer that names the limit of the file, not with 7-Zip's
 * "malformed or unsupported". Each file below is a few hundred bytes made for the case: a RAR first volume written by hand
 * to the RAR 4.x layout, disk images that are all signature and zeros, and a real cabinet with one byte of data flipped.
 */

const ENGINE_TIMEOUT_MS = 120_000;
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'archive-sources');
const CLASSIC_HFS_SIGNATURE_OFFSET = 1024;
const IMAGE_BYTES = 4096;

async function failureOf(source: Buffer, format: string, name: string): Promise<Error> {
  const failure = await dispatchConversion(source, format, 'zip', {}, name).then(
    () => {
      throw new Error('Expected a typed refusal but the conversion completed');
    },
    (err: unknown) => err
  );
  return failure as Error;
}

describe('the refusals that name the limit of the file', () => {
  oracleTest(
    'the first volume of a multi-volume RAR set says the other parts are missing',
    ['7z'],
    async () => {
      const firstVolume = buildStoredRar4(
        [
          { name: 'a.txt', data: Buffer.from('first file') },
          { name: 'vols/big.txt', data: Buffer.alloc(4000, 0x41) },
        ],
        { firstVolume: true }
      );
      const failure = await failureOf(firstVolume, 'rar', 'part1.rar');
      expect(failure).toMatchObject({ name: 'UnreadableArchiveError' });
      expect(failure.message).toBe(
        'Could not read the archive: it is the first part of a multi-volume set and the next volume, part1.r00, is not part of the upload; upload all parts together as one archive.'
      );
    },
    ENGINE_TIMEOUT_MS
  );

  oracleTest(
    'a damaged classic HFS volume header is named as one',
    ['7z'],
    async () => {
      const volume = Buffer.alloc(IMAGE_BYTES);
      volume.write('BD', CLASSIC_HFS_SIGNATURE_OFFSET, 'latin1');
      const failure = await failureOf(volume, 'img', 'classic.img');
      expect(failure).toMatchObject({ name: 'UnreadableArchiveError' });
      expect(failure.message).toBe('Could not read the archive: the classic HFS volume header is damaged or incomplete.');
    },
    ENGINE_TIMEOUT_MS
  );

  oracleTest(
    'a disk image with no file system 7-Zip reads says so',
    ['7z'],
    async () => {
      for (const fill of [0x00, 0xf6]) {
        const failure = await failureOf(Buffer.alloc(IMAGE_BYTES, fill), 'img', 'blank.img');
        expect(failure, `fill ${fill}`).toMatchObject({ name: 'UnreadableArchiveError' });
        expect(failure.message, `fill ${fill}`).toBe(
          'Could not read the archive: the disk image holds no file system that can be read (it may be blank, unformatted or use an unsupported file system).'
        );
      }
    },
    ENGINE_TIMEOUT_MS
  );

  oracleTest(
    'an entry whose data does not decode is named',
    ['7z'],
    async () => {
      const cabinet = Buffer.from(fs.readFileSync(path.join(FIXTURE_DIR, 'probe.cab')));
      cabinet[cabinet.length - 30] ^= 0xff;
      const failure = await failureOf(cabinet, 'cab', 'damaged.cab');
      expect(failure).toMatchObject({ name: 'UnreadableArchiveError' });
      expect(failure.message).toBe("Could not read the archive: the data of 'hello.txt' is damaged (7-Zip reports a data error).");
    },
    ENGINE_TIMEOUT_MS
  );
});

/** Builds a minimal valid synthetic Classic HFS image with optional custom catalog/extents tweaks for edge-case testing. */
function buildSyntheticHfsImage(opts: {
  files?: Array<{ name: string; parentId?: number; cnid?: number; data: Buffer; rsrcSize?: number; extents?: Array<[number, number]> }>;
  dirs?: Array<{ name: string; parentId: number; dirId: number }>;
  overflow?: Array<{ cnid: number; startFabn: number; extents: Array<[number, number]> }>;
  cycleLeaf?: boolean;
  embedSig?: string;
} = {}): Buffer {
  const blockSize = 512;
  const totalBlocks = 128;
  const firstAllocSector = 4; // byte offset 2048
  const img = Buffer.alloc((firstAllocSector + totalBlocks) * 512);
  const mdbOff = 1024;
  img.write('BD', mdbOff, 'latin1');
  img.writeUInt16BE(totalBlocks, mdbOff + 18);
  img.writeUInt32BE(blockSize, mdbOff + 20);
  img.writeUInt16BE(firstAllocSector, mdbOff + 28);
  img[mdbOff + 36] = 4;
  img.write('Test', mdbOff + 37, 'latin1');
  if (opts.embedSig) img.write(opts.embedSig, mdbOff + 124, 'latin1');

  // Extents overflow B-tree: blocks 0..1 (2 nodes = 1024 bytes)
  img.writeUInt32BE(1024, mdbOff + 130);
  img.writeUInt16BE(0, mdbOff + 134);
  img.writeUInt16BE(2, mdbOff + 136);
  // Catalog B-tree: blocks 2..3 (2 nodes = 1024 bytes)
  img.writeUInt32BE(1024, mdbOff + 146);
  img.writeUInt16BE(2, mdbOff + 150);
  img.writeUInt16BE(2, mdbOff + 152);

  const writeBtreeHeader = (nodeOff: number, firstLeaf: number, nNodes: number): void => {
    img.writeInt8(1, nodeOff + 8);
    img.writeUInt16BE(1, nodeOff + 14); // depth
    img.writeUInt32BE(firstLeaf, nodeOff + 16); // root
    img.writeUInt32BE(firstLeaf, nodeOff + 24); // fNode
    img.writeUInt32BE(firstLeaf, nodeOff + 28); // lNode
    img.writeUInt16BE(512, nodeOff + 32); // nodeSize
    img.writeUInt32BE(nNodes, nodeOff + 36); // nNodes
  };

  const writeLeafRecords = (nodeOff: number, records: Buffer[], fLink = 0): void => {
    img.writeUInt32BE(fLink, nodeOff);
    img.writeInt8(-1, nodeOff + 8);
    img.writeUInt16BE(records.length, nodeOff + 10);
    let cursor = 14;
    for (let i = 0; i < records.length; i++) {
      img.writeUInt16BE(cursor, nodeOff + 512 - 2 * (i + 1));
      records[i].copy(img, nodeOff + cursor);
      cursor += records[i].length;
    }
    img.writeUInt16BE(cursor, nodeOff + 512 - 2 * (records.length + 1));
  };

  const xtBase = firstAllocSector * 512;
  writeBtreeHeader(xtBase, opts.overflow && opts.overflow.length > 0 ? 1 : 0, 2);
  if (opts.overflow && opts.overflow.length > 0) {
    const xtRecs = opts.overflow.map((entry) => {
      const r = Buffer.alloc(20);
      r[0] = 7;
      r[1] = 0x00;
      r.writeUInt32BE(entry.cnid, 2);
      r.writeUInt16BE(entry.startFabn, 6);
      entry.extents.slice(0, 3).forEach(([s, c], idx) => {
        r.writeUInt16BE(s, 8 + idx * 4);
        r.writeUInt16BE(c, 10 + idx * 4);
      });
      return r;
    });
    writeLeafRecords(xtBase + 512, xtRecs);
  }

  const catBase = firstAllocSector * 512 + 2 * 512;
  writeBtreeHeader(catBase, 1, 2);
  const catRecs: Buffer[] = [];
  const makeDirRec = (parentId: number, dirId: number, name: string): Buffer => {
    const nameBytes = Buffer.from(name, 'latin1');
    const keyLen = 6 + nameBytes.length;
    let dataOff = 1 + keyLen;
    if ((dataOff & 1) !== 0) dataOff++;
    const rec = Buffer.alloc(dataOff + 70);
    rec[0] = keyLen;
    rec.writeUInt32BE(parentId, 2);
    rec[6] = nameBytes.length;
    nameBytes.copy(rec, 7);
    rec[dataOff] = 1; // cdrDirRec
    rec.writeUInt32BE(dirId, dataOff + 6);
    return rec;
  };
  catRecs.push(makeDirRec(1, 2, 'Test'));
  for (const d of opts.dirs ?? []) catRecs.push(makeDirRec(d.parentId, d.dirId, d.name));

  let nextAllocBlock = 10;
  for (let i = 0; i < (opts.files ?? []).length; i++) {
    const f = opts.files![i];
    const nameBytes = Buffer.from(f.name, 'latin1');
    const keyLen = 6 + nameBytes.length;
    let dataOff = 1 + keyLen;
    if ((dataOff & 1) !== 0) dataOff++;
    const rec = Buffer.alloc(dataOff + 102);
    rec[0] = keyLen;
    rec.writeUInt32BE(f.parentId ?? 2, 2);
    rec[6] = nameBytes.length;
    nameBytes.copy(rec, 7);
    rec[dataOff] = 2; // cdrFilRec
    rec.writeUInt32BE(f.cnid ?? 16 + i, dataOff + 20);
    rec.writeUInt32BE(f.data.length, dataOff + 26);
    rec.writeUInt32BE(f.rsrcSize ?? 0, dataOff + 36);
    let exts = f.extents;
    if (!exts) {
      const blocks = Math.max(1, Math.ceil(f.data.length / blockSize));
      const start = nextAllocBlock;
      nextAllocBlock += blocks;
      f.data.copy(img, firstAllocSector * 512 + start * blockSize);
      exts = f.data.length > 0 ? [[start, blocks]] : [];
    } else {
      // Write file data across supplied extents
      let offset = 0;
      const allExts = [...exts];
      for (const ov of opts.overflow ?? []) {
        if (ov.cnid === (f.cnid ?? 16 + i)) allExts.push(...ov.extents);
      }
      for (const [s, c] of allExts) {
        if (offset >= f.data.length) break;
        const len = Math.min(c * blockSize, f.data.length - offset);
        if (s + c <= totalBlocks) f.data.copy(img, firstAllocSector * 512 + s * blockSize, offset, offset + len);
        offset += len;
      }
    }
    exts.slice(0, 3).forEach(([s, c], idx) => {
      rec.writeUInt16BE(s, dataOff + 74 + idx * 4);
      rec.writeUInt16BE(c, dataOff + 76 + idx * 4);
    });
    catRecs.push(rec);
  }
  writeLeafRecords(catBase + 512, catRecs, opts.cycleLeaf ? 1 : 0);
  return img;
}

describe('classic HFS disk image reader', () => {
  oracleTest(
    'converts real classic HFS volumes (blank, single-file, and multi-file) to zip, 7z, tar, tar.gz and tar.bz2',
    ['7z'],
    async (ctx) => {
      const blank = await requireRealworldSample(ctx, 'opf-blank-untitled-volume.img');
      for (const tgt of ['7z', 'tar', 'tar.bz2', 'tar.gz', 'zip'] as const) {
        const res = await dispatchConversion(blank.bytes, 'img', tgt, {}, 'opf-blank-untitled-volume.img');
        expect(res.size, `blank img->${tgt}`).toBeGreaterThan(0);
      }

      const hello = await requireRealworldSample(ctx, 'opf-hello-world-untitled-volume.img');
      const helloZip = await dispatchConversion(hello.bytes, 'img', 'zip', {}, 'opf-hello-world-untitled-volume.img');
      const parsedHello = await JSZip.loadAsync(helloZip.buffer);
      expect(Object.keys(parsedHello.files)).toEqual(['helloworld.txt']);
      expect(await parsedHello.file('helloworld.txt')!.async('string')).toBe('hello world of hfs\n');

      const wp = await requireRealworldSample(ctx, 'opf-jw_disk9_hfstest_9.img');
      const inspected = await inspectArchive(wp.bytes, { filename: 'opf-jw_disk9_hfstest_9.img' });
      expect(inspected.totalEntries).toBe(19);
      expect(readClassicHfsVolume(wp.bytes).alternateStreams).toBe(1);
    },
    ENGINE_TIMEOUT_MS
  );

  it('extracts nested folders, sanitizes slash in Mac filenames, decodes MacRoman, and follows overflow extents', () => {
    const bigPayload = Buffer.alloc(2100);
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 13 + 7) & 0xff;
    // MacRoman 0x8E is 'é'
    const macName = Buffer.concat([Buffer.from('caf'), Buffer.from([0x8e]), Buffer.from(' 95/96.txt')]).toString('latin1');
    const img = buildSyntheticHfsImage({
      dirs: [{ parentId: 2, dirId: 10, name: 'Docs' }],
      files: [
        {
          parentId: 10,
          cnid: 20,
          name: macName,
          data: bigPayload,
          rsrcSize: 512,
          extents: [[10, 1], [15, 1], [20, 1]],
        },
      ],
      overflow: [{ cnid: 20, startFabn: 3, extents: [[25, 2]] }],
    });
    const { files, alternateStreams } = extractClassicHfsArchive(img);
    expect(alternateStreams).toBe(1);
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe('Docs/café 95_96.txt');
    expect(files[0].buffer.equals(bigPayload)).toBe(true);
  });

  it('ignores HFS+ wrapper volumes and fails closed on B-tree cycles, directory cycles, out-of-bounds extents, and traversal names', () => {
    const hfsPlusWrapper = buildSyntheticHfsImage({ embedSig: 'H+' });
    expect(isClassicHfsBuffer(hfsPlusWrapper)).toBe(false);

    const cyclicLeaf = buildSyntheticHfsImage({ cycleLeaf: true });
    expect(() => readClassicHfsVolume(cyclicLeaf)).toThrow(UnreadableArchiveError);

    const cyclicDir = buildSyntheticHfsImage({
      dirs: [
        { parentId: 11, dirId: 10, name: 'A' },
        { parentId: 10, dirId: 11, name: 'B' },
      ],
      files: [{ parentId: 10, name: 'loop.txt', data: Buffer.from('x') }],
    });
    expect(() => readClassicHfsVolume(cyclicDir)).toThrow(UnreadableArchiveError);

    const oobExtent = buildSyntheticHfsImage({
      files: [{ name: 'oob.bin', data: Buffer.from('abc'), extents: [[127, 5]] }],
    });
    expect(() => extractClassicHfsArchive(oobExtent)).toThrow(UnreadableArchiveError);

    const traversal = buildSyntheticHfsImage({
      files: [{ name: '..', data: Buffer.from('bad') }],
    });
    expect(() => readClassicHfsVolume(traversal)).toThrow(UnsafeArchiveError);
  });

  it('applies default rename collision policy, enforces entry filter safety, and reports dmg format on inspect', async () => {
    const dupImg = buildSyntheticHfsImage({
      files: [
        { cnid: 16, name: 'same.txt', data: Buffer.from('first') },
        { cnid: 17, name: 'same.txt', data: Buffer.from('second') },
      ],
    });
    const renamed = extractClassicHfsArchive(dupImg);
    expect(renamed.files.map((f) => f.filename)).toEqual(['same.txt', 'same-1.txt']);
    expect(renamed.files.map((f) => f.buffer.toString())).toEqual(['first', 'second']);
    expect(() => extractClassicHfsArchive(dupImg, { collisionPolicy: 'error' })).toThrow(/collision/i);
    expect(() => extractClassicHfsArchive(dupImg, { entries: ['bad\0name'] })).toThrow(UnsafeArchiveError);

    const inspectedDmg = await inspectArchive(dupImg, { filename: 'legacy.dmg' });
    expect(inspectedDmg.format).toBe('dmg');
    expect(inspectedDmg.totalEntries).toBe(2);
  });
});
