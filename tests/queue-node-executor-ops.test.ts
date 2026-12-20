import { afterEach, describe, it, expect, vi } from 'vitest';
import iconv from 'iconv-lite';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import type { Job } from '@/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';
import { ConversionFailedError, DecompressionLimitError } from '@/lib/types';
import { processGraphNodeJob } from '@/lib/queue/graph/node-executor';
import { loadBoundedArchiveExtractSource } from '@/lib/queue/graph/node-executor-ops';
import { graphScheduler } from '@/lib/queue/graph/scheduler';
import type { ConversionEnginePort } from '@/lib/queue/engine-port';
import { createZipArchive } from '@/lib/conversions/archive';
import { MAX_STITCH_BUFFER_SIZE, MultiVolumeBufferOverflowError } from '@/lib/conversions/archive-split';
import * as storageErrors from '@/lib/storage/errors';
import { PayloadTooLargeForMemoryError } from '@/lib/storage/errors';
import { s3Storage } from '@/lib/storage/s3-storage';
import type { IStorageBackend, StoredObject } from '@/lib/storage/types';

const ARTIFACT_TTL_MS = 60 * 60 * 1000;
const FIRST_PAGE_SIZE: [number, number] = [400, 400];
const SECOND_PAGE_SIZE: [number, number] = [300, 500];
const SOURCE_WIDTH = 320;
const SOURCE_HEIGHT = 200;
const THUMB_EDGE = 64;
const JPEG_SOI = [0xff, 0xd8, 0xff];

let graphSeq = 0;

function nodeJob(graphNode: Record<string, unknown>, inputArtifacts: string[]) {
  graphSeq += 1;
  const graphId = `g_ops_${Date.now()}_${graphSeq}`;
  const job = {
    id: `${graphId}:n1`,
    data: {
      jobId: `${graphId}:n1`,
      sourceFormat: 'bin',
      targetFormat: 'bin',
      fileSize: 0,
      options: {},
      graphId,
      graphNodeId: 'n1',
      graphNode,
      inputArtifacts,
    },
    opts: { attempts: 1 },
    attemptsMade: 1,
    signal: new AbortController().signal,
    log: async () => {},
    updateProgress: async () => {},
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
  return job;
}

async function seed(name: string, buffer: Buffer, mimeType: string): Promise<string> {
  const key = `tests/queue-node-executor-ops/${Date.now()}_${graphSeq}_${name}`;
  await s3Storage.saveObject(key, buffer, mimeType, name, ARTIFACT_TTL_MS);
  return key;
}

async function singlePagePdf(size: [number, number], text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage(size).drawText(text, { x: 20, y: 20 });
  return Buffer.from(await doc.save());
}

async function sourcePng(): Promise<Buffer> {
  return sharp({
    create: { width: SOURCE_WIDTH, height: SOURCE_HEIGHT, channels: 3, background: { r: 200, g: 40, b: 90 } },
  })
    .png()
    .toBuffer();
}

function storedOutput(resultKey: string): Buffer {
  const stored = s3Storage.getObject(resultKey);
  if (!stored) throw new Error(`Output artifact "${resultKey}" missing from storage`);
  return stored.buffer;
}

describe('queue node executor operations', () => {
  describe('merge', () => {
    it('merges two PDFs into one document with pages in input order', async () => {
      const first = await seed('a.pdf', await singlePagePdf(FIRST_PAGE_SIZE, 'A'), 'application/pdf');
      const second = await seed('b.pdf', await singlePagePdf(SECOND_PAGE_SIZE, 'B'), 'application/pdf');

      const result = await processGraphNodeJob(
        nodeJob({ op: 'merge', targetFormat: 'pdf' }, [first, second]),
        undefined,
        s3Storage
      );

      expect(result.resultKey).toMatch(/\/n1\/0\/merged\.pdf$/);
      const merged = storedOutput(result.resultKey);
      expect(merged.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const doc = await PDFDocument.load(merged);
      const sizes = doc.getPages().map((page) => {
        const { width, height } = page.getSize();
        return [width, height];
      });
      expect(sizes).toEqual([FIRST_PAGE_SIZE, SECOND_PAGE_SIZE]);
    });

    it('merges text inputs in any encoding into one UTF-8 text without byte order marks', async () => {
      const korean = '대한민국은 민주공화국이다. 대한민국의 주권은 국민에게 있다.\n';
      const cp949 = await seed('ko.txt', iconv.encode(korean, 'cp949'), 'text/plain');
      const bom = await seed('bom.txt', Buffer.from('\uFEFFsecond 둘째\n', 'utf-8'), 'text/plain');
      const utf16 = await seed('wide.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('third 셋째\n', 'utf16le')]), 'text/plain');
      const result = await processGraphNodeJob(nodeJob({ op: 'merge', targetFormat: 'txt' }, [cp949, bom, utf16]), undefined, s3Storage);
      expect(storedOutput(result.resultKey).toString('utf-8')).toBe(`${korean}\n\nsecond 둘째\n\n\nthird 셋째\n`);
    });

    it('rejects a missing input artifact', async () => {
      await expect(
        processGraphNodeJob(nodeJob({ op: 'merge', targetFormat: 'pdf' }, ['tests/none/missing.pdf']), undefined, s3Storage)
      ).rejects.toThrow(/Input artifact "tests\/none\/missing\.pdf" not found in storage/);
    });

    it('rejects an input whose format differs from a non-PDF target format or cannot convert to PDF', async () => {
      const pdf = await seed('a.pdf', await singlePagePdf(FIRST_PAGE_SIZE, 'A'), 'application/pdf');
      const txt = await seed('notes.txt', Buffer.from('plain text', 'utf-8'), 'text/plain');
      const mp3 = await seed('clip.mp3', Buffer.from('ID3-stub', 'utf-8'), 'audio/mpeg');
      const textMerge = processGraphNodeJob(nodeJob({ op: 'merge', targetFormat: 'txt' }, [txt, pdf]), undefined, s3Storage);
      await expect(textMerge).rejects.toBeInstanceOf(ConversionFailedError);
      await expect(textMerge).rejects.toThrow(/received a "pdf" input; expected "txt"/);
      const pdfMerge = processGraphNodeJob(nodeJob({ op: 'merge', targetFormat: 'pdf' }, [pdf, mp3]), undefined, s3Storage);
      await expect(pdfMerge).rejects.toBeInstanceOf(ConversionFailedError);
      await expect(pdfMerge).rejects.toThrow(/cannot be converted to "pdf" for merging/);
    });

    it('rejects a zero-byte PDF input with a typed error', async () => {
      const pdf = await seed('a.pdf', await singlePagePdf(FIRST_PAGE_SIZE, 'A'), 'application/pdf');
      const empty = await seed('empty.pdf', Buffer.alloc(0), 'application/pdf');
      const run = processGraphNodeJob(nodeJob({ op: 'merge', targetFormat: 'pdf' }, [pdf, empty]), undefined, s3Storage);
      await expect(run).rejects.toBeInstanceOf(ConversionFailedError);
      await expect(run).rejects.toThrow(/is empty/);
    });
  });

  describe('thumbnail', () => {
    it('renders a PNG into a JPEG thumbnail within the requested bounds', async () => {
      const png = await seed('photo.png', await sourcePng(), 'image/png');

      const result = await processGraphNodeJob(
        nodeJob(
          { op: 'thumbnail', targetFormat: 'jpg', options: { thumbnail: { width: THUMB_EDGE, height: THUMB_EDGE } } },
          [png]
        ),
        undefined,
        s3Storage
      );

      expect(result.filename).toBe('thumbnail.jpg');
      const thumb = storedOutput(result.resultKey);
      expect([...thumb.subarray(0, JPEG_SOI.length)]).toEqual(JPEG_SOI);
      const meta = await sharp(thumb).metadata();
      expect(meta.format).toBe('jpeg');
      // fit: inside keeps the 320x200 aspect ratio, so the long edge is 64 and the short edge 40.
      expect(meta.width).toBe(THUMB_EDGE);
      expect(meta.height).toBe(Math.round((THUMB_EDGE * SOURCE_HEIGHT) / SOURCE_WIDTH));
    });

    it('rejects a target format outside the thumbnail formats', async () => {
      const png = await seed('photo.png', await sourcePng(), 'image/png');
      const run = processGraphNodeJob(nodeJob({ op: 'thumbnail', targetFormat: 'gif' }, [png]), undefined, s3Storage);
      await expect(run).rejects.toBeInstanceOf(ConversionFailedError);
      await expect(run).rejects.toThrow(/cannot produce "gif"/);
    });
  });

  describe('metadata', () => {
    it('writes metadata.json whose dimensions match the source image', async () => {
      const source = await sourcePng();
      const sourceMeta = await sharp(source).metadata();
      const png = await seed('photo.png', source, 'image/png');

      const result = await processGraphNodeJob(nodeJob({ op: 'metadata' }, [png]), undefined, s3Storage);

      expect(result.resultKey).toMatch(/\/n1\/0\/metadata\.json$/);
      const parsed = JSON.parse(storedOutput(result.resultKey).toString('utf-8'));
      expect(parsed).toMatchObject({
        schemaVersion: 1,
        File: { FileType: 'PNG', FileSize: source.length },
        Image: { ImageWidth: sourceMeta.width, ImageHeight: sourceMeta.height },
      });
      expect(parsed.Image.ImageWidth).toBe(SOURCE_WIDTH);
      expect(parsed.Image.ImageHeight).toBe(SOURCE_HEIGHT);
    });
  });

  describe('convert node charge', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const PDF_BYTES = Buffer.from('%PDF-1.4\n');
    const stubEngine: ConversionEnginePort = {
      name: 'stub',
      convert: async () => ({ buffer: PDF_BYTES, size: PDF_BYTES.length, mimeType: 'application/pdf', filename: 'out.pdf' }),
    };

    /** The credits the node told the scheduler it charged. */
    async function chargedBy(inputs: string[]): Promise<number> {
      vi.restoreAllMocks();
      const completed = vi.spyOn(graphScheduler, 'onNodeCompleted').mockResolvedValue({ graphCompleted: false } as never);
      await processGraphNodeJob(nodeJob({ op: 'convert', targetFormat: 'pdf' }, inputs), stubEngine, s3Storage);
      expect(completed).toHaveBeenCalledTimes(1);
      return completed.mock.calls[0][3] as number;
    }

    it('charges each input at the class of its own format, not every input at the class of the first', async () => {
      const word = await seed('letter.docx', Buffer.from('docx'), 'application/octet-stream');
      const picture = await seed('photo.png', await sourcePng(), 'image/png');
      // A Word file to PDF costs 2, a picture to PDF 1: 3 in all, whichever input comes first.
      expect(await chargedBy([word, picture])).toBe(3);
      expect(await chargedBy([picture, word])).toBe(3);
    });

    it('charges the class of the one input of a node with one input', async () => {
      expect(await chargedBy([await seed('letter.docx', Buffer.from('docx'), 'application/octet-stream')])).toBe(2);
    });
  });

  describe('unknown operations', () => {
    it.each(['bogus', 'archive/create'])('rejects %s', async (op) => {
      const png = await seed('photo.png', await sourcePng(), 'image/png');
      await expect(processGraphNodeJob(nodeJob({ op }, [png]), undefined, s3Storage)).rejects.toThrow(
        new RegExp(`Unsupported graph node operation: ${op.replace('/', '\\/')}`)
      );
    });
  });

  describe('memory bounds and streaming for merge and archive.extract (NEW-03)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('rejects non-PDF text merge exceeding getMaxInMemoryBytes before touching stored.buffer and releases opened objects', async () => {
      vi.spyOn(storageErrors, 'getMaxInMemoryBytes').mockReturnValue(64);
      let secondBufferTouched = false;
      let firstReleased = false;
      let secondReleased = false;

      const fakeStorage = {
        getObject: vi.fn(async (key: string) => {
          if (key === 'k1') {
            return {
              key,
              filename: 'a.txt',
              mimeType: 'text/plain',
              size: 40,
              etag: 'e1',
              uploadedAt: 0,
              expiresAt: 0,
              buffer: Buffer.alloc(40, 'a'),
              release: async () => {
                firstReleased = true;
              },
            } as StoredObject;
          }
          return {
            key,
            filename: 'b.txt',
            mimeType: 'text/plain',
            size: 40,
            etag: 'e2',
            uploadedAt: 0,
            expiresAt: 0,
            get buffer() {
              secondBufferTouched = true;
              return Buffer.alloc(40, 'b');
            },
            release: async () => {
              secondReleased = true;
            },
          } as StoredObject;
        }),
        saveObject: vi.fn(),
        stat: vi.fn(),
      } as unknown as IStorageBackend;

      await expect(
        processGraphNodeJob(nodeJob({ op: 'merge', targetFormat: 'txt' }, ['k1', 'k2']), undefined, fakeStorage)
      ).rejects.toBeInstanceOf(PayloadTooLargeForMemoryError);
      expect(secondBufferTouched).toBe(false);
      expect(firstReleased).toBe(true);
      expect(secondReleased).toBe(true);
    });

    it('pre-checks multi-volume archive stat sizes before reading any part buffer or stream', async () => {
      const getObjectSpy = vi.fn();
      const openReadStreamSpy = vi.fn();
      const fakeStorage = {
        stat: vi.fn(async (key: string) => ({
          size: Math.floor(MAX_STITCH_BUFFER_SIZE / 2) + 1024,
          etag: 'e',
          mimeType: 'application/octet-stream',
          filename: key.endsWith('1') ? 'archive.zip.001' : 'archive.zip.002',
        })),
        getObject: getObjectSpy,
        openReadStream: openReadStreamSpy,
      } as unknown as IStorageBackend;

      await expect(
        loadBoundedArchiveExtractSource(['part1', 'part2'], fakeStorage)
      ).rejects.toBeInstanceOf(MultiVolumeBufferOverflowError);
      expect(getObjectSpy).not.toHaveBeenCalled();
      expect(openReadStreamSpy).not.toHaveBeenCalled();
    });

    it('rejects single-volume archive exceeding getMaxInMemoryBytes before touching stored.buffer', async () => {
      vi.spyOn(storageErrors, 'getMaxInMemoryBytes').mockReturnValue(128);
      const getObjectSpy = vi.fn();
      const fakeStorage = {
        stat: vi.fn(async () => ({
          size: 512,
          etag: 'e',
          mimeType: 'application/zip',
          filename: 'big.zip',
        })),
        getObject: getObjectSpy,
      } as unknown as IStorageBackend;

      await expect(
        loadBoundedArchiveExtractSource(['big-key'], fakeStorage)
      ).rejects.toBeInstanceOf(PayloadTooLargeForMemoryError);
      expect(getObjectSpy).not.toHaveBeenCalled();
    });

    it('streams unencrypted ZIP extraction entry-by-entry and enforces getMaxInMemoryBytes on uncompressed output', async () => {
      const zip = await createZipArchive(
        [
          { filename: 'one.txt', buffer: Buffer.from('hello one', 'utf-8') },
          { filename: 'two.txt', buffer: Buffer.from('hello two', 'utf-8') },
        ],
        {},
        'bundle.zip'
      );
      const key = await seed('bundle.zip', zip.buffer, 'application/zip');

      const result = await processGraphNodeJob(
        nodeJob({ op: 'archive.extract' }, [key]),
        undefined,
        s3Storage
      );
      expect(result.resultKey).toMatch(/\/n1\/0\/one\.txt$/);
      expect(storedOutput(result.resultKey).toString('utf-8')).toBe('hello one');

      // Tightening getMaxInMemoryBytes below total uncompressed bytes rejects fail-closed.
      vi.spyOn(storageErrors, 'getMaxInMemoryBytes').mockReturnValue(10);
      // Keep the archive itself readable by returning a small archive size check only if archive <= limit:
      // here archiveBuffer > 10 triggers PayloadTooLargeForMemoryError before extraction; test uncompressed cap directly with larger limit.
      vi.restoreAllMocks();
      const compressibleZip = await createZipArchive(
        [{ filename: 'big.txt', buffer: Buffer.alloc(4096, 'A') }],
        {},
        'compressible.zip'
      );
      const compKey = await seed('compressible.zip', compressibleZip.buffer, 'application/zip');
      vi.spyOn(storageErrors, 'getMaxInMemoryBytes').mockReturnValue(compressibleZip.buffer.length + 100);
      await expect(
        processGraphNodeJob(nodeJob({ op: 'archive.extract' }, [compKey]), undefined, s3Storage)
      ).rejects.toBeInstanceOf(DecompressionLimitError);
    });

    it('cleans up partially saved outputs when streaming ZIP extraction fails mid-archive on CRC mismatch', async () => {
      const zip = await createZipArchive(
        [
          { filename: 'good.txt', buffer: Buffer.from('valid first entry', 'utf-8') },
          { filename: 'corrupt.txt', buffer: Buffer.from('second entry bytes', 'utf-8') },
        ],
        {},
        'corrupt.zip'
      );
      // Corrupt one payload byte of the second entry while leaving headers intact so entry 0 saves and entry 1 fails CRC-32.
      const patched = Buffer.from(zip.buffer);
      const secondPos = patched.indexOf(Buffer.from('second entry bytes', 'utf-8'));
      expect(secondPos).toBeGreaterThan(0);
      patched[secondPos] ^= 0xff;

      const key = await seed('corrupt.zip', patched, 'application/zip');
      const savedKeys: string[] = [];
      const deletedKeys: string[] = [];
      const saveSpy = vi.spyOn(s3Storage, 'saveObject').mockImplementation(async (outKey, ...rest) => {
        savedKeys.push(outKey);
        return Object.getPrototypeOf(s3Storage).saveObject.call(s3Storage, outKey, ...rest);
      });
      const delSpy = vi.spyOn(s3Storage, 'deleteObject').mockImplementation((outKey) => {
        deletedKeys.push(outKey);
        return Object.getPrototypeOf(s3Storage).deleteObject.call(s3Storage, outKey) as boolean;
      });
      try {
        await expect(
          processGraphNodeJob(nodeJob({ op: 'archive.extract' }, [key]), undefined, s3Storage)
        ).rejects.toThrow(/CRC-32/i);
        expect(savedKeys).toHaveLength(1);
        expect(deletedKeys).toContain(savedKeys[0]);
        expect(await s3Storage.getObject(savedKeys[0])).toBeUndefined();
      } finally {
        saveSpy.mockRestore();
        delSpy.mockRestore();
      }
    });
  });
});
