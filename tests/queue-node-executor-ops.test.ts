import { afterEach, describe, it, expect, vi } from 'vitest';
import iconv from 'iconv-lite';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import type { Job } from '@/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';
import { ConversionFailedError } from '@/lib/types';
import { processGraphNodeJob } from '@/lib/queue/graph/node-executor';
import { graphScheduler } from '@/lib/queue/graph/scheduler';
import type { ConversionEnginePort } from '@/lib/queue/engine-port';
import { s3Storage } from '@/lib/storage/s3-storage';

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
});
