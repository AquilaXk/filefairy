import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { validateJobGraph } from '@/lib/jobs';
import { processGraphNodeJob } from '@/lib/queue/graph/node-executor';
import { graphScheduler } from '@/lib/queue/graph';
import { s3Storage } from '@/lib/storage/s3-storage';
import { extractPdfDocument } from '@/lib/conversions/pdf-text-document';
import { ConversionFailedError, type ConversionJobData, type ConversionJobResult } from '@/lib/types';
import type { Job } from '@/lib/queue/bullmq-engine';

const ARTIFACT_TTL_MS = 60 * 60 * 1000;

function makeNodeJob(
  graphId: string,
  nodeId: string,
  graphNode: Record<string, unknown>,
  inputArtifacts: string[]
): Job<ConversionJobData, ConversionJobResult> {
  return {
    id: `${graphId}:${nodeId}`,
    data: {
      jobId: `${graphId}:${nodeId}`,
      sourceFormat: 'bin',
      targetFormat: 'bin',
      fileSize: 0,
      options: {},
      graphId,
      graphNodeId: nodeId,
      graphNode,
      inputArtifacts,
    },
    opts: { attempts: 1 },
    attemptsMade: 1,
    signal: new AbortController().signal,
    log: async () => {},
    updateProgress: async () => {},
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
}

async function makeSimplePdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 300]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 40, y: 240, size: 14, font });
  return Buffer.from(await doc.save());
}

describe('Heterogeneous PDF merge and tar.bz2 archive/create', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('merges heterogeneous PNG + TXT + PDF inputs into a single valid 3-page PDF', async () => {
    vi.spyOn(graphScheduler, 'onNodeCompleted').mockResolvedValue({
      graphCompleted: false,
      graphStatus: 'running',
      newlyQueuedNodes: [],
    } as never);

    const graphId = `g_het_merge_${Date.now()}`;
    const pngBuf = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();
    const txtBuf = Buffer.from('Heterogeneous TXT Page Content\n', 'utf-8');
    const pdfBuf = await makeSimplePdf('Native PDF Page Content');

    const k1 = `intermediate/${graphId}/n1/0_cover.png`;
    const k2 = `intermediate/${graphId}/n2/0_notes.txt`;
    const k3 = `intermediate/${graphId}/n3/0_body.pdf`;
    await s3Storage.saveObject(k1, pngBuf, 'image/png', 'cover.png', ARTIFACT_TTL_MS);
    await s3Storage.saveObject(k2, txtBuf, 'text/plain', 'notes.txt', ARTIFACT_TTL_MS);
    await s3Storage.saveObject(k3, pdfBuf, 'application/pdf', 'body.pdf', ARTIFACT_TTL_MS);

    const job = makeNodeJob(
      graphId,
      'merge1',
      { op: 'merge', input: ['n1', 'n2', 'n3'], targetFormat: 'pdf' },
      [k1, k2, k3]
    );
    const result = await processGraphNodeJob(job, undefined, s3Storage);
    const stored = await s3Storage.getObject(result.resultKey);
    expect(stored).toBeDefined();

    const mergedDoc = await PDFDocument.load(stored!.buffer);
    expect(mergedDoc.getPageCount()).toBe(3);

    const extracted = await extractPdfDocument(stored!.buffer);
    expect(extracted.text).toContain('Heterogeneous TXT Page Content');
    expect(extracted.text).toContain('Native PDF Page Content');
  }, 20_000);

  it('rejects unconvertible heterogeneous inputs in PDF merge executor and validator', async () => {
    const validation = validateJobGraph({
      nodes: {
        a: { op: 'import.upload', storageKey: 'uploads/u/clip.mp3' },
        b: { op: 'import.upload', storageKey: 'uploads/u/doc.pdf' },
        m: { op: 'merge', input: ['a', 'b'], targetFormat: 'pdf' },
        out: { op: 'export.internal', input: 'm' },
      },
    } as never);
    expect(validation.valid).toBe(false);
    expect(validation.errors.some((e) => e.code === 'INCOMPATIBLE_MERGE_INPUT')).toBe(true);

    const graphId = `g_het_bad_${Date.now()}`;
    const k1 = `intermediate/${graphId}/a/0_clip.mp3`;
    const k2 = `intermediate/${graphId}/b/0_doc.pdf`;
    await s3Storage.saveObject(k1, Buffer.from('ID3fakeaudio'), 'audio/mpeg', 'clip.mp3', ARTIFACT_TTL_MS);
    await s3Storage.saveObject(k2, await makeSimplePdf('ok'), 'application/pdf', 'doc.pdf', ARTIFACT_TTL_MS);

    const job = makeNodeJob(graphId, 'm', { op: 'merge', input: ['a', 'b'], targetFormat: 'pdf' }, [k1, k2]);
    await expect(processGraphNodeJob(job, undefined, s3Storage)).rejects.toBeInstanceOf(ConversionFailedError);
  });

  it('creates a valid tar.bz2 archive via archive.create verified by system bzip2 and tar', async () => {
    vi.spyOn(graphScheduler, 'onNodeCompleted').mockResolvedValue({
      graphCompleted: false,
      graphStatus: 'running',
      newlyQueuedNodes: [],
    } as never);

    const validation = validateJobGraph({
      nodes: {
        a: { op: 'import.upload', storageKey: 'uploads/u/hello.txt' },
        b: { op: 'import.upload', storageKey: 'uploads/u/data.json' },
        arc: { op: 'archive.create', input: ['a', 'b'], targetFormat: 'tar.bz2' },
        out: { op: 'export.internal', input: 'arc' },
      },
    } as never);
    expect(validation.errors).toEqual([]);

    const graphId = `g_tbz2_${Date.now()}`;
    const k1 = `intermediate/${graphId}/a/0_hello.txt`;
    const k2 = `intermediate/${graphId}/b/0_data.json`;
    const helloBytes = Buffer.from('Hello tar.bz2 world!\n', 'utf-8');
    const jsonBytes = Buffer.from('{"ok":true,"items":[1,2,3]}\n', 'utf-8');
    await s3Storage.saveObject(k1, helloBytes, 'text/plain', 'hello.txt', ARTIFACT_TTL_MS);
    await s3Storage.saveObject(k2, jsonBytes, 'application/json', 'data.json', ARTIFACT_TTL_MS);

    const job = makeNodeJob(
      graphId,
      'arc',
      { op: 'archive.create', input: ['a', 'b'], targetFormat: 'tar.bz2' },
      [k1, k2]
    );
    const result = await processGraphNodeJob(job, undefined, s3Storage);
    const stored = await s3Storage.getObject(result.resultKey);
    expect(stored).toBeDefined();
    expect(stored!.filename).toBe('bundle.tar.bz2');
    // bzip2 magic bytes 'BZh'
    expect(stored!.buffer.subarray(0, 3).toString('ascii')).toBe('BZh');

    // Independently verify integrity and contents with system bzip2 and tar binaries.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-tbz2-verify-'));
    const archivePath = path.join(tmpDir, 'bundle.tar.bz2');
    const extractDir = path.join(tmpDir, 'out');
    fs.mkdirSync(extractDir);
    try {
      fs.writeFileSync(archivePath, stored!.buffer);
      execFileSync('/usr/bin/bzip2', ['-t', archivePath], { stdio: 'pipe' });
      const listing = execFileSync('/usr/bin/tar', ['-tjf', archivePath], { encoding: 'utf-8' })
        .trim()
        .split('\n')
        .sort();
      expect(listing).toEqual(['data.json', 'hello.txt']);

      execFileSync('/usr/bin/tar', ['-xjf', archivePath, '-C', extractDir], { stdio: 'pipe' });
      expect(fs.readFileSync(path.join(extractDir, 'hello.txt'))).toEqual(helloBytes);
      expect(fs.readFileSync(path.join(extractDir, 'data.json'))).toEqual(jsonBytes);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
