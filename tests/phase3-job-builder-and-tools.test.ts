// @vitest-environment node
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { NextRequest } from 'next/server';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  BUILDER_OPERATIONS,
  buildJobPayload,
  buildJobSnippet,
  collectDownloadUrls,
  INITIAL_BUILDER_TASKS,
  parseSavedCredentialsResponse,
} from '../src/components/job-builder/job-builder-snippets';
import { NAMED_TASK_OPERATIONS, namedTasksToJobGraph } from '../src/lib/jobs/named-tasks';
import {
  isSafeRemotePathSegment,
  openBoundedNodeWebStream,
  readBoundedNodeStream,
  safeLeafFilenameOf,
} from '../src/lib/storage/byos-browser-import';
import { StorageSizeLimitError, StorageTimeoutError } from '../src/lib/storage/adapters/adapter-interface';
import { Readable } from 'node:stream';
import { toolAccepts } from '../src/hooks/useToolRun';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { protectPdf } from '../src/lib/conversions/pdf-postprocess/protect';
import { openPasswordOption, sealPasswordOption } from '../src/lib/queue/option-secrets';
import * as waitForJobModule from '../src/lib/queue/wait-for-job';
import { webToolResourceFormat } from '../src/lib/queue/wait-for-job';
import { conversionQueue, processConversionJob, resourceQueues } from '../src/lib/queue/conversion-queue';
import { Worker } from '../src/lib/queue/bullmq-engine';
import * as workerPresence from '../src/lib/queue/worker-presence';
import { getFfmpegPath } from '../src/lib/conversions/media';
import { readMetadata } from '../src/lib/jobs/metadata/read';
import { writeMetadata } from '../src/lib/jobs/metadata/write';
import { extractPrefillMetadataFields, normalizeWebToolMetadataEdits } from '../src/lib/tools/web-tool-ops';
import { ConversionFailedError, EngineMissingError, JobTimeoutError, type ConversionJobData, type ConversionJobResult } from '../src/lib/types';
import sharp from 'sharp';
import { parseConverterSlug } from '../src/lib/slug-parser';
import { credentialsVault, S3_DEV_ENDPOINT_ALLOWLIST_ENV, storageProvider } from '../src/lib/storage';
import { startS3StubServer } from './helpers/s3-stub-server';
import testCredentials from './fixtures/sigv4/test-credentials.json';
import { stagedInputKey } from '../src/lib/storage/key-namespace';
import { resultNameOf } from '../src/lib/tools/tool-client';
import { TOOLS_WITH_OPTIONS, WEB_TOOLS } from '../src/lib/tools/tool-names';
import { WebToolRefusal, assertToolInput, parseToolOptions, runWebTool } from '../src/lib/tools/web-tools';
import { POST as createThumbnailPost } from '../src/app/api/tools/create-thumbnail/route';
import { POST as editMetadataPost } from '../src/app/api/tools/edit-metadata/route';
import { POST as editMetadataInspectPost } from '../src/app/api/tools/edit-metadata/inspect/route';
import { POST as mediaPackagePost } from '../src/app/api/tools/media-package/route';
import { POST as reorderPagesPost } from '../src/app/api/tools/reorder-pages/route';
import { POST as toolJobsPost } from '../src/app/api/tools/jobs/route';
import { POST as redactPdfPost } from '../src/app/api/tools/redact-pdf/route';
import { POST as signPdfPost } from '../src/app/api/tools/sign-pdf/route';
import { POST as watermarkPost } from '../src/app/api/tools/watermark/route';
import { POST as watermarkImagePost } from '../src/app/api/tools/watermark-image/route';
import { POST as watermarkVideoPost } from '../src/app/api/tools/watermark-video/route';
import { POST as byosListPost } from '../src/app/api/storage/byos/list/route';
import { POST as byosImportPost } from '../src/app/api/storage/byos/import/route';

// Minimal valid 1x1 transparent PNG (67 bytes).
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

/** Builds a valid PNG of at least `minBytes` by inserting a valid CRC32-checked ancillary tEXt chunk before IEND. */
function makeLargeValidPng(minBytes: number): Buffer {
  const payloadLen = Math.max(16, minBytes - TINY_PNG_BYTES.length);
  const typeBuf = Buffer.from('tEXt', 'ascii');
  const dataBuf = Buffer.concat([Buffer.from('Comment\0', 'ascii'), Buffer.alloc(payloadLen, 0x41)]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, dataBuf])) >>> 0, 0);
  const iendStart = TINY_PNG_BYTES.length - 12;
  return Buffer.concat([
    TINY_PNG_BYTES.subarray(0, iendStart),
    lenBuf,
    typeBuf,
    dataBuf,
    crcBuf,
    TINY_PNG_BYTES.subarray(iendStart),
  ]);
}

async function createMinimalPdf(text?: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  if (text) {
    page.drawText(text, { x: 40, y: 200, size: 12 });
  }
  doc.setTitle('Initial Doc Title');
  return Buffer.from(await doc.save());
}

describe('Phase 3 Job Builder Payload and Snippet Generation', () => {
  it('builds named-task DAG JSON and cURL, TypeScript, Python, and CLI snippets across import, process, and export operations', () => {
    const payload = buildJobPayload(
      [
        INITIAL_BUILDER_TASKS[0]!,
        {
          ...INITIAL_BUILDER_TASKS[1]!,
          optionsJson: '{"quality": 90}',
        },
        {
          id: 'task-3',
          name: 's3-export',
          operation: 'export/s3',
          input: 'convert-1',
          output_format: '',
          filename: '',
          url: '',
          file: '',
          credential_ref: 'prod-s3',
          prefix: 'out/',
          directory: '',
          optionsJson: '',
        },
      ],
      'daily-run'
    );

    expect(payload.tag).toBe('daily-run');
    expect(Object.keys(payload.tasks)).toEqual(['import-1', 'convert-1', 's3-export']);
    expect(payload.tasks['convert-1']).toMatchObject({
      operation: 'convert',
      input: 'import-1',
      output_format: 'pdf',
      options: { quality: 90 },
    });
    expect(payload.tasks['s3-export']).toMatchObject({
      operation: 'export/s3',
      input: 'convert-1',
      credential_ref: 'prod-s3',
      prefix: 'out/',
    });

    const origin = 'https://convert.aquilaxk.site';
    const curl = buildJobSnippet('curl', payload, origin);
    const ts = buildJobSnippet('typescript', payload, origin);
    const py = buildJobSnippet('python', payload, origin);
    const go = buildJobSnippet('go', payload, origin);
    const php = buildJobSnippet('php', payload, origin);
    const java = buildJobSnippet('java', payload, origin);
    const ruby = buildJobSnippet('ruby', payload, origin);
    const dotnet = buildJobSnippet('dotnet', payload, origin);
    const cli = buildJobSnippet('cli', payload, origin);

    expect(curl).toContain(`${origin}/api/v1/jobs`);
    expect(curl).toContain('"daily-run"');
    expect(curl).toContain('$FILEFAIRY_API_KEY');
    expect(ts).toContain('filefairy-sdk');
    expect(ts).toContain('FileFairyClient');
    expect(ts).toContain('FILEFAIRY_API_KEY');
    expect(ts).toContain('waitForJob');
    expect(py).toContain('FileFairyClient');
    expect(py).toContain('FILEFAIRY_API_KEY');
    expect(py).toContain('wait_for_job');
    expect(go).toContain('github.com/AquilaXk/filefairy/sdk/go');
    expect(go).toContain('CreateNamedTasksJob');
    expect(go).toContain('WaitForJob');
    expect(go).toContain('"daily-run"');
    expect(php).toContain('FileFairy\\FileFairyClient');
    expect(php).toContain('createNamedTasksJob');
    expect(php).toContain('waitForJob');
    expect(php).toContain("'daily-run'");
    expect(java).toContain('io.filefairy.sdk.FileFairyClient');
    expect(java).toContain('createNamedTasksJob');
    expect(java).toContain('waitForJob');
    expect(java).toContain('"daily-run"');
    expect(ruby).toContain('FileFairy::Client.new');
    expect(ruby).toContain('create_named_tasks_job');
    expect(ruby).toContain('wait_for_job');
    expect(ruby).toContain('"daily-run"');
    expect(dotnet).toContain('using FileFairy.Sdk;');
    expect(dotnet).toContain('CreateNamedTasksJobAsync');
    expect(dotnet).toContain('WaitForJobAsync');
    expect(dotnet).toContain('"daily-run"');
    expect(cli).toContain('filefairy');
    expect(cli).toContain('$FILEFAIRY_API_KEY');
    expect(cli).toContain('jobs create');
    for (const snippet of [curl, ts, py, go, php, java, ruby, dotnet, cli]) {
      expect(snippet).toContain(origin);
      expect(snippet).toContain('FILEFAIRY_API_KEY');
      expect(snippet).not.toContain('EASYCONVERT_API_KEY');
    }
  });

  it('emits valid ignore_error and depends_on DAG controls while filtering self or stale task names', () => {
    const payload = buildJobPayload(
      [
        { ...INITIAL_BUILDER_TASKS[0]!, ignore_error: true, depends_on: ['import-1', 'deleted-step'] },
        { ...INITIAL_BUILDER_TASKS[1]!, depends_on: ['import-1'] },
        { ...INITIAL_BUILDER_TASKS[2]!, ignore_error: true, depends_on: ['import-1', 'convert-1', 'convert-1'] },
      ],
      ''
    );

    expect(payload.tasks['import-1']).toMatchObject({ operation: 'import/url', ignore_error: true });
    expect(payload.tasks['import-1']?.depends_on).toBeUndefined();
    expect(payload.tasks['convert-1']?.depends_on).toBe('import-1');
    expect(payload.tasks['convert-1']?.ignore_error).toBeUndefined();
    expect(payload.tasks['export-1']).toMatchObject({
      operation: 'export/url',
      ignore_error: true,
      depends_on: ['import-1', 'convert-1'],
    });

    const translated = namedTasksToJobGraph(payload.tasks);
    expect(translated.ok).toBe(true);
    if (translated.ok) {
      expect(translated.graph.nodes?.['import-1']?.ignoreError).toBe(true);
      expect(translated.graph.nodes?.['convert-1']?.dependsOn).toBe('import-1');
      expect(translated.graph.nodes?.['export-1']?.dependsOn).toEqual(['import-1', 'convert-1']);
    }
  });

  it('extracts named-task tasks[name].result.files[].downloadUrl and filenames alongside top-level result.downloadUrl', () => {
    const extracted = collectDownloadUrls({
      result: { downloadUrl: '/api/storage/file/top.pdf', filename: 'top.pdf' },
      tasks: {
        'import-1': { operation: 'import/url', status: 'completed' },
        'export-1': {
          operation: 'export/url',
          status: 'completed',
          result: {
            fileCount: 2,
            files: [
              { filename: 'report.pdf', downloadUrl: '/api/storage/file/results%2Fjb-1%2Freport.pdf' },
              { filename: 'summary.pdf', downloadUrl: '/api/storage/file/results%2Fjb-1%2Fsummary.pdf' },
              { filename: 'dup.pdf', downloadUrl: '/api/storage/file/top.pdf' },
            ],
          },
        },
        'export-s3': {
          operation: 'export/s3',
          status: 'completed',
          result: {
            fileCount: 1,
            files: [{ filename: 'remote.pdf', destination: 's3://bucket/remote.pdf' }],
          },
        },
      },
    });

    expect(extracted).toEqual([
      { url: '/api/storage/file/top.pdf', filename: 'top.pdf' },
      { url: '/api/storage/file/results%2Fjb-1%2Freport.pdf', filename: 'report.pdf' },
      { url: '/api/storage/file/results%2Fjb-1%2Fsummary.pdf', filename: 'summary.pdf' },
    ]);
  });
});

describe('Phase 3 Watermark Image Mode and 4 New Dedicated Web Tools', () => {
  it('registers all 4 tools in slugs, tool-client, toolAccepts, and API route exports', () => {
    expect(WEB_TOOLS).toContain('sign-pdf');
    expect(WEB_TOOLS).toContain('redact-pdf');
    expect(WEB_TOOLS).toContain('edit-metadata');
    expect(WEB_TOOLS).toContain('create-thumbnail');
    expect(TOOLS_WITH_OPTIONS.has('sign-pdf')).toBe(true);
    expect(TOOLS_WITH_OPTIONS.has('redact-pdf')).toBe(true);
    expect(TOOLS_WITH_OPTIONS.has('edit-metadata')).toBe(true);
    expect(TOOLS_WITH_OPTIONS.has('create-thumbnail')).toBe(true);

    expect(parseConverterSlug('sign-pdf')?.copy).toEqual({ kind: 'signPdf' });
    expect(parseConverterSlug('redact-pdf')?.copy).toEqual({ kind: 'redactPdf' });
    expect(parseConverterSlug('edit-metadata')?.copy).toEqual({ kind: 'editMetadata' });
    expect(parseConverterSlug('create-thumbnail')?.copy).toEqual({ kind: 'createThumbnail' });

    expect(resultNameOf('sign-pdf', 'contract.pdf', {})).toBe('contract-signed.pdf');
    expect(resultNameOf('redact-pdf', 'contract.pdf', {})).toBe('contract-redacted.pdf');
    expect(resultNameOf('edit-metadata', 'photo.png', {})).toBe('photo.png');
    expect(resultNameOf('create-thumbnail', 'clip.mp4', { thumbnail: { format: 'webp' } })).toBe('clip-thumbnail.webp');

    expect(toolAccepts('sign-pdf', 'contract.pdf')).toBe(true);
    expect(toolAccepts('sign-pdf', 'notes.txt')).toBe(false);
    expect(toolAccepts('redact-pdf', 'contract.pdf')).toBe(true);
    expect(toolAccepts('edit-metadata', 'track.mp3')).toBe(true);
    expect(toolAccepts('edit-metadata', 'notes.txt')).toBe(false);
    expect(toolAccepts('create-thumbnail', 'clip.mp4')).toBe(true);

    expect(typeof signPdfPost).toBe('function');
    expect(typeof redactPdfPost).toBe('function');
    expect(typeof editMetadataPost).toBe('function');
    expect(typeof createThumbnailPost).toBe('function');
  });

  it('validates watermark image mode options, rejects SVG data URIs, and embeds a PNG watermark onto a real PDF', async () => {
    expect(() =>
      parseToolOptions('watermark', JSON.stringify({
        type: 'image',
        image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      }))
    ).toThrow(WebToolRefusal);

    expect(() =>
      parseToolOptions('watermark', JSON.stringify({
        type: 'image',
        scale: 99,
        image: TINY_PNG_BYTES.toString('base64'),
      }))
    ).toThrow(WebToolRefusal);

    const parsed = parseToolOptions(
      'watermark',
      JSON.stringify({
        type: 'image',
        image: `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`,
        imageType: 'png',
        scale: 0.5,
        opacity: 0.4,
        position: 'center',
      })
    );
    expect(parsed.watermark?.type).toBe('image');
    expect(parsed.watermark?.scale).toBe(0.5);

    const pdfBuf = await createMinimalPdf('Watermark Target');
    const out = await runWebTool('watermark', [{ name: 'doc.pdf', buffer: pdfBuf }], parsed);
    expect(out.kind).toBe('file');
    if (out.kind === 'file') {
      expect(out.filename).toBe('doc-watermarked.pdf');
      expect(out.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(out.buffer.length).toBeGreaterThan(pdfBuf.length);
    }
  });

  it('enforces fail-closed option bounds across sign-pdf, redact-pdf, edit-metadata, and create-thumbnail', () => {
    expect(() =>
      parseToolOptions('sign-pdf', JSON.stringify({ p12Base64: 'AAAA', certificatePem: 'PEM' }))
    ).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('sign-pdf', JSON.stringify({}))).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions(
        'sign-pdf',
        JSON.stringify({
          certificatePem: '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----',
          privateKeyPem: '-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----',
          reason: 'Bad\nControl',
        })
      )
    ).toThrow(WebToolRefusal);

    expect(() => parseToolOptions('redact-pdf', JSON.stringify({}))).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('redact-pdf', JSON.stringify({ patterns: ['ok'], mode: 'invalid-mode' }))
    ).toThrow(WebToolRefusal);

    expect(() => parseToolOptions('edit-metadata', JSON.stringify({}))).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('edit-metadata', JSON.stringify({ fields: { constructor: 'bad' } }))
    ).toThrow(WebToolRefusal);

    expect(() =>
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { format: 'gif' } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { width: 4 } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { at: '1;rm' } }))
    ).toThrow(WebToolRefusal);

    expect(() => assertToolInput('sign-pdf', [{ name: 'note.txt', buffer: Buffer.from('hi') }])).toThrow(WebToolRefusal);
    expect(() => assertToolInput('redact-pdf', [{ name: 'note.txt', buffer: Buffer.from('hi') }])).toThrow(WebToolRefusal);
    expect(() => assertToolInput('edit-metadata', [{ name: 'note.txt', buffer: Buffer.from('hi') }])).toThrow(WebToolRefusal);
  });

  it('executes redact-pdf, edit-metadata, and create-thumbnail end-to-end and validates route refusal', async () => {
    const pdfBuf = await createMinimalPdf('Secret Account #1234');
    const redacted = await runWebTool(
      'redact-pdf',
      [{ name: 'secret.pdf', buffer: pdfBuf }],
      parseToolOptions('redact-pdf', JSON.stringify({ patterns: ['Secret'], stripMetadata: true, overlayText: 'XXXX' }))
    );
    expect(redacted.kind).toBe('file');
    if (redacted.kind === 'file') {
      expect(redacted.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    }

    const updatedPdf = await runWebTool(
      'edit-metadata',
      [{ name: 'doc.pdf', buffer: pdfBuf }],
      parseToolOptions('edit-metadata', JSON.stringify({ fields: { Title: 'Phase 3 Title', Author: 'QA Tester' } }))
    );
    expect(updatedPdf.kind).toBe('file');
    if (updatedPdf.kind === 'file') {
      const reloaded = await PDFDocument.load(updatedPdf.buffer);
      expect(reloaded.getTitle()).toBe('Phase 3 Title');
      expect(reloaded.getAuthor()).toBe('QA Tester');
    }

    const thumbOut = await runWebTool(
      'create-thumbnail',
      [{ name: 'tiny.png', buffer: TINY_PNG_BYTES }],
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { format: 'webp', width: 32, height: 32, fit: 'cover' } }))
    );
    expect(thumbOut.kind).toBe('file');
    if (thumbOut.kind === 'file') {
      expect(thumbOut.filename).toBe('tiny-thumbnail.webp');
      expect(thumbOut.mimeType).toBe('image/webp');
      expect(thumbOut.buffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
    }

    const form = new FormData();
    form.append('files', new Blob([TINY_PNG_BYTES], { type: 'image/png' }), 'tiny.png');
    form.append('options', JSON.stringify({ thumbnail: { format: 'svg' } }));
    const badRouteRes = await createThumbnailPost(
      new NextRequest('http://localhost/api/tools/create-thumbnail', {
        method: 'POST',
        body: form,
      })
    );
    expect(badRouteRes.status).toBe(400);
    const badJson = (await badRouteRes.json()) as { code?: string };
    expect(badJson.code).toBe('invalid_options');
  });

  it('preserves aspect ratio for single-axis create-thumbnail requests without clamping the omitted axis to 256px', async () => {
    const samplePng = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#336699' } }).png().toBuffer();

    const widthOnly = await runWebTool(
      'create-thumbnail',
      [{ name: 'photo.png', buffer: samplePng }],
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { format: 'png', width: 400 } }))
    );
    expect(widthOnly.kind).toBe('file');
    if (widthOnly.kind === 'file') {
      const meta = await sharp(widthOnly.buffer).metadata();
      expect(meta.width).toBe(400);
      expect(meta.height).toBe(300);
    }

    const heightOnly = await runWebTool(
      'create-thumbnail',
      [{ name: 'photo.png', buffer: samplePng }],
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { format: 'png', height: 300 } }))
    );
    expect(heightOnly.kind).toBe('file');
    if (heightOnly.kind === 'file') {
      const meta = await sharp(heightOnly.buffer).metadata();
      expect(meta.width).toBe(400);
      expect(meta.height).toBe(300);
    }

    const defaultEdge = await runWebTool(
      'create-thumbnail',
      [{ name: 'photo.png', buffer: samplePng }],
      parseToolOptions('create-thumbnail', JSON.stringify({ thumbnail: { format: 'png' } }))
    );
    expect(defaultEdge.kind).toBe('file');
    if (defaultEdge.kind === 'file') {
      const meta = await sharp(defaultEdge.buffer).metadata();
      expect(meta.width).toBe(256);
      expect(meta.height).toBe(192);
    }
  });

  it('routes create-thumbnail and edit-metadata to the input format resource class', () => {
    expect(webToolResourceFormat('create-thumbnail', 'clip.mp4')).toBe('mp4');
    expect(webToolResourceFormat('edit-metadata', 'song.mp3')).toBe('mp3');
    expect(webToolResourceFormat('create-thumbnail', 'photo.png')).toBe('png');
    expect(webToolResourceFormat('watermark', 'doc.pdf')).toBe('pdf');
    expect(webToolResourceFormat('archive-create', 'files.zip')).toBe('zip');
  });

  it('accepts >1.6 MiB multipart watermarkImage file part and >1.1 MiB /api/tools/jobs JSON while failing closed above caps', async () => {
    const pdfBuf = await createMinimalPdf('Large Watermark Attachment');
    const largePng = makeLargeValidPng(1_700_000);
    expect(largePng.length).toBeGreaterThan(1_600_000);

    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), 'doc.pdf');
    form.append('watermarkImage', new Blob([new Uint8Array(largePng)], { type: 'image/png' }), 'logo.png');
    form.append('options', JSON.stringify({ watermark: { type: 'image', scale: 0.5, opacity: 0.4 } }));

    const multipartRes = await watermarkPost(
      new NextRequest('http://localhost/api/tools/watermark', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.211' },
        body: form,
      })
    );
    expect(multipartRes.status).toBe(200);
    const multipartOut = Buffer.from(await multipartRes.arrayBuffer());
    expect(multipartOut.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(multipartOut.length).toBeGreaterThan(pdfBuf.length);

    const overCapForm = new FormData();
    overCapForm.append('files', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), 'doc.pdf');
    overCapForm.append('watermarkImage', new Blob([new Uint8Array(5 * 1024 * 1024 + 64)], { type: 'image/png' }), 'huge.png');
    overCapForm.append('options', JSON.stringify({ watermark: { type: 'image' } }));
    const overCapRes = await watermarkPost(
      new NextRequest('http://localhost/api/tools/watermark', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.212' },
        body: overCapForm,
      })
    );
    expect(overCapRes.status).toBe(413);

    const user = await userStore.createUser({
      email: `wm_job_${crypto.randomBytes(6).toString('hex')}@tools.test`,
      name: 'WM Job Tester',
      tier: 'paid',
    });
    const apiKey = (
      await redisKeyStore.generateApiKey(user.id, 'WM Job Key', { scopes: ['convert:write', 'convert:read'] })
    ).secretKey;
    const key = stagedInputKey(user.id, `wm_${crypto.randomUUID()}.pdf`);
    await storageProvider.saveObject(key, pdfBuf, 'application/pdf', 'doc.pdf');

    const jobPng = makeLargeValidPng(900_000);
    const jobBase64 = `data:image/png;base64,${jobPng.toString('base64')}`;
    expect(jobBase64.length).toBeGreaterThan(1_150_000);

    const jsonJobRes = await toolJobsPost(
      new NextRequest('http://localhost/api/tools/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          tool: 'watermark',
          files: [{ key, name: 'doc.pdf' }],
          options: { watermark: { type: 'image', image: jobBase64, imageType: 'png', scale: 0.5 } },
        }),
      })
    );
    expect(jsonJobRes.status).toBe(201);

    const over8MibRes = await toolJobsPost(
      new NextRequest('http://localhost/api/tools/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          tool: 'watermark',
          files: [{ key, name: 'doc.pdf' }],
          options: { watermark: { type: 'image', image: 'A'.repeat(8 * 1024 * 1024 + 128) } },
        }),
      })
    );
    expect(over8MibRes.status).toBe(413);

    // Non-watermark tools stay capped at 1 MiB JSON inside parseJsonJobInputs even though the edge cap is 8 MiB.
    const nonWatermarkOver1Mib = await toolJobsPost(
      new NextRequest('http://localhost/api/tools/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          tool: 'rotate',
          files: [{ key, name: 'doc.pdf' }],
          options: { rotate: { rotation: 90, pages: '1'.repeat(1_100_000) } },
        }),
      })
    );
    expect(nonWatermarkOver1Mib.status).toBe(413);
  });
});

describe('Real OpenSSL PKCS#12 and PEM end-to-end integration for sign-pdf', () => {
  let certDir = '';

  afterAll(async () => {
    if (certDir) {
      await fs.rm(certDir, { recursive: true, force: true });
    }
  });

  it('signs a PDF end-to-end with ephemeral OpenSSL PKCS#12 and PEM certs across runWebTool, POST /api/tools/sign-pdf, and option sealing', async () => {
    certDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-sign-pdf-test-'));
    const keyPath = path.join(certDir, 'signer.key.pem');
    const certPath = path.join(certDir, 'signer.cert.pem');
    const p12Path = path.join(certDir, 'signer.p12');
    const passphrase = 'ephemeral-p12-pass-7712';

    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-subj',
        '/CN=FileFairy Integration Signer/O=FileFairy Test',
      ],
      { stdio: 'pipe' }
    );
    execFileSync(
      'openssl',
      [
        'pkcs12',
        '-export',
        '-inkey',
        keyPath,
        '-in',
        certPath,
        '-out',
        p12Path,
        '-passout',
        `pass:${passphrase}`,
      ],
      { stdio: 'pipe' }
    );

    const certificatePem = await fs.readFile(certPath, 'utf8');
    const privateKeyPem = await fs.readFile(keyPath, 'utf8');
    const p12Base64 = (await fs.readFile(p12Path)).toString('base64');
    const pdfBuf = await createMinimalPdf('Contract Ready For Signature');

    // 1. Direct runWebTool with PKCS#12
    const p12Opts = parseToolOptions(
      'sign-pdf',
      JSON.stringify({
        p12Base64,
        passphrase,
        reason: 'QA Verification',
        location: 'Seoul',
        name: 'QA Signer',
      })
    );
    const p12Signed = await runWebTool('sign-pdf', [{ name: 'contract.pdf', buffer: pdfBuf }], p12Opts);
    expect(p12Signed.kind).toBe('file');
    if (p12Signed.kind === 'file') {
      const latin1 = p12Signed.buffer.toString('latin1');
      expect(p12Signed.filename).toBe('contract-signed.pdf');
      expect(latin1.startsWith('%PDF-')).toBe(true);
      expect(latin1).toContain('/Type /Sig');
      expect(latin1).toContain('/ByteRange');
      expect(p12Signed.buffer.length).toBeGreaterThan(pdfBuf.length);
    }

    // 2. Direct runWebTool with PEM cert + key
    const pemOpts = parseToolOptions(
      'sign-pdf',
      JSON.stringify({
        certificatePem,
        privateKeyPem,
        reason: 'PEM Signing',
      })
    );
    const pemSigned = await runWebTool('sign-pdf', [{ name: 'contract.pdf', buffer: pdfBuf }], pemOpts);
    expect(pemSigned.kind).toBe('file');
    if (pemSigned.kind === 'file') {
      const latin1 = pemSigned.buffer.toString('latin1');
      expect(latin1).toContain('/Type /Sig');
      expect(latin1).toContain('/ByteRange');
    }

    // 3. HTTP multipart route POST /api/tools/sign-pdf
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), 'route-contract.pdf');
    form.append('options', JSON.stringify({ p12Base64, passphrase, reason: 'HTTP Route Signing' }));
    const routeRes = await signPdfPost(
      new NextRequest('http://localhost/api/tools/sign-pdf', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.213' },
        body: form,
      })
    );
    expect(routeRes.status).toBe(200);
    const routeBytes = Buffer.from(await routeRes.arrayBuffer());
    expect(routeBytes.toString('latin1')).toContain('/Type /Sig');
    expect(routeBytes.toString('latin1')).toContain('/ByteRange');

    // 4. sealPasswordOption -> openPasswordOption -> runWebTool on a real password-protected PDF
    const openPw = 'open-pdf-pw-seal-test';
    const encryptedPdfBuf = await protectPdf(pdfBuf, { userPassword: openPw, ownerPassword: `${openPw}-owner`, keyLength: 256 });
    const optsWithPw = parseToolOptions(
      'sign-pdf',
      JSON.stringify({
        sign: { p12Base64, passphrase, password: openPw, confirmEditRights: true, reason: 'Sealed Queue Signing' },
      })
    );
    const sealed = sealPasswordOption(optsWithPw, 'job_sign_e2e_1');
    const serialized = JSON.stringify(sealed);
    expect(serialized).not.toContain(p12Base64);
    expect(serialized).not.toContain(passphrase);
    expect(serialized).not.toContain(openPw);

    const reopened = openPasswordOption(sealed, 'job_sign_e2e_1');
    const sealedSigned = await runWebTool('sign-pdf', [{ name: 'sealed.pdf', buffer: encryptedPdfBuf }], reopened);
    expect(sealedSigned.kind).toBe('file');
    if (sealedSigned.kind === 'file') {
      expect(sealedSigned.buffer.toString('latin1')).toContain('/Type /Sig');
      expect(sealedSigned.buffer.toString('latin1')).toContain('/ByteRange');
    }
  });
});

describe('P2 Expansion: 39 Named-Task Builder Parity, New Web Tools, Metadata Prefill, and BYOS Bounds', () => {
  it('covers 100% of NAMED_TASK_OPERATIONS in BUILDER_OPERATIONS and emits only allowed fields for every operation', () => {
    const builderIds = BUILDER_OPERATIONS.map((spec) => spec.id).sort();
    const backendIds = [...NAMED_TASK_OPERATIONS].sort();
    expect(builderIds).toEqual(backendIds);
    expect(builderIds).toHaveLength(39);

    for (const spec of BUILDER_OPERATIONS) {
      const payload = buildJobPayload(
        [
          {
            id: 't1',
            name: 'step-1',
            operation: spec.id,
            input: spec.acceptsInput ? 'upstream-1' : '',
            output_format: spec.acceptsOutputFormat ? 'pdf' : '',
            filename: spec.acceptsFilename ? 'out.pdf' : '',
            url: spec.needsUrl ? 'https://example.com/a.pdf' : '',
            file: spec.needsInlineFile ? 'hello' : '',
            upload_id: spec.needsUpload ? 'upl_123' : '',
            credential_ref: spec.storageStyle ? 'cred_abc' : '',
            key: spec.storageStyle === 'bucketImport' ? 'docs/a.pdf' : '',
            path: spec.storageStyle === 'pathImport' ? '/docs/a.pdf' : '',
            prefix: spec.storageStyle === 'bucketPrefix' ? 'out/' : '',
            directory: spec.storageStyle === 'pathDir' ? '/out' : '',
            max_objects: spec.storageStyle === 'bucketImport' || spec.storageStyle === 'pathImport' ? '10' : '',
            entries: spec.acceptsEntries ? 'a.txt, b.txt' : '',
            optionsJson: spec.acceptsOptions ? '{"quality":85}' : '',
          },
        ],
        ''
      );
      const translated = namedTasksToJobGraph(payload.tasks, { upl_123: 'uploads/u/a.pdf' });
      const invalidFieldErrors = translated.ok
        ? []
        : translated.errors.filter((err) => err.code === 'INVALID_TASK_FIELD');
      expect(invalidFieldErrors, `Disallowed field emitted for ${spec.id}`).toEqual([]);
    }

    expect(
      parseSavedCredentialsResponse({
        success: true,
        credentials: [
          { id: 'cred_1', providerType: 's3', name: 'Prod Bucket' },
          { id: '', providerType: 's3' },
          null,
          { id: 'cred_2', providerType: 'sftp' },
        ],
      })
    ).toEqual([
      { id: 'cred_1', providerType: 's3', name: 'Prod Bucket' },
      { id: 'cred_2', providerType: 'sftp' },
    ]);
  });

  it('registers and executes reorder-pages, watermark-image, and edit-metadata inspect prefill with fail-closed validation', async () => {
    expect(WEB_TOOLS).toContain('reorder-pages');
    expect(WEB_TOOLS).toContain('media-package');
    expect(WEB_TOOLS).toContain('watermark-image');
    expect(WEB_TOOLS).toContain('watermark-video');

    expect(parseConverterSlug('reorder-pdf-pages')?.copy).toEqual({ kind: 'reorderPdfPages' });
    expect(parseConverterSlug('package-media')?.copy).toEqual({ kind: 'mediaPackage' });
    expect(parseConverterSlug('watermark-image')?.copy).toEqual({ kind: 'watermarkImage' });
    expect(parseConverterSlug('watermark-video')?.copy).toEqual({ kind: 'watermarkVideo' });

    expect(resultNameOf('reorder-pages', 'slides.pdf', {})).toBe('slides-reordered.pdf');
    expect(resultNameOf('media-package', 'clip.mp4', { packaging: { format: 'dash' } })).toBe('clip-dash.zip');
    expect(resultNameOf('watermark-image', 'pic.webp', {})).toBe('pic-watermarked.webp');
    expect(resultNameOf('watermark-video', 'clip.mkv', {})).toBe('clip-watermarked.mkv');

    expect(toolAccepts('reorder-pages', 'slides.pdf')).toBe(true);
    expect(toolAccepts('reorder-pages', 'slides.png')).toBe(false);
    expect(toolAccepts('media-package', 'clip.mp4')).toBe(true);
    expect(toolAccepts('media-package', 'notes.txt')).toBe(false);
    expect(toolAccepts('watermark-image', 'pic.png')).toBe(true);
    expect(toolAccepts('watermark-image', 'pic.tiff')).toBe(true);
    expect(toolAccepts('watermark-image', 'pic.tif')).toBe(false);
    expect(toolAccepts('watermark-image', 'clip.mp4')).toBe(false);
    expect(toolAccepts('watermark-video', 'clip.mp4')).toBe(true);
    expect(toolAccepts('watermark-video', 'pic.png')).toBe(false);

    expect(webToolResourceFormat('media-package', 'clip.mp4')).toBe('mp4');
    expect(webToolResourceFormat('watermark-image', 'pic.png')).toBe('png');
    expect(webToolResourceFormat('watermark-video', 'clip.mp4')).toBe('mp4');
    expect(typeof reorderPagesPost).toBe('function');
    expect(typeof mediaPackagePost).toBe('function');
    expect(typeof watermarkImagePost).toBe('function');
    expect(typeof watermarkVideoPost).toBe('function');

    // Fail-closed option bounds
    expect(() => parseToolOptions('reorder-pages', JSON.stringify({}))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('media-package', JSON.stringify({ format: 'rtmp' }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('media-package', JSON.stringify({ format: 'hls', segmentSeconds: 1 }))).toThrow(
      WebToolRefusal
    );
    expect(() => parseToolOptions('media-package', JSON.stringify({ format: 'hls', segmentSeconds: 11 }))).toThrow(
      WebToolRefusal
    );
    expect(() => parseToolOptions('media-package', JSON.stringify({ format: 'hls', segmentSeconds: 3.5 }))).toThrow(
      WebToolRefusal
    );
    expect(() => parseToolOptions('media-package', JSON.stringify({ format: 'hls', segmentSeconds: 999 }))).toThrow(
      WebToolRefusal
    );
    expect(parseToolOptions('media-package', JSON.stringify({ format: 'hls', segmentSeconds: 2 })).packaging).toEqual({
      format: 'hls',
      segmentSeconds: 2,
    });
    expect(parseToolOptions('media-package', JSON.stringify({ format: 'hls', segmentSeconds: 10 })).packaging).toEqual({
      format: 'hls',
      segmentSeconds: 10,
    });
    const dashOpts = parseToolOptions('media-package', JSON.stringify({ format: 'dash', segmentType: 'ts', segmentSeconds: 4 }));
    expect(dashOpts.packaging).toEqual({ format: 'dash', segmentType: 'fmp4', segmentSeconds: 4 });

    // API ingress fast-fails segmentSeconds=1 with HTTP 400 invalid_options and emits RateLimit headers
    vi.stubEnv('PRICING_ENABLED', 'true');
    vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
    try {
      const badPkgForm = new FormData();
      badPkgForm.append('files', new File([new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])], 'clip.mp4'));
      badPkgForm.append('options', JSON.stringify({ packaging: { format: 'hls', segmentSeconds: 1 } }));
      const badPkgRes = await mediaPackagePost(
        new NextRequest('http://localhost/api/tools/media-package', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.244' },
          body: badPkgForm,
        })
      );
      expect(badPkgRes.status).toBe(400);
      expect((await badPkgRes.json()).code).toBe('invalid_options');
      expect(badPkgRes.headers.get('ratelimit-limit')).toMatch(/^\d+$/);
      expect(badPkgRes.headers.get('x-ratelimit-remaining')).toMatch(/^\d+$/);
    } finally {
      vi.unstubAllEnvs();
    }

    // Real 3-page PDF reorder execution
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]).drawText('Page One', { x: 10, y: 100, size: 12 });
    doc.addPage([200, 200]).drawText('Page Two', { x: 10, y: 100, size: 12 });
    doc.addPage([200, 200]).drawText('Page Three', { x: 10, y: 100, size: 12 });
    doc.setTitle('Quarterly Review');
    doc.setAuthor('FileFairy QA');
    const threePagePdf = Buffer.from(await doc.save());

    const reordered = await runWebTool(
      'reorder-pages',
      [{ name: 'deck.pdf', buffer: threePagePdf }],
      parseToolOptions('reorder-pages', JSON.stringify({ order: '3,1,2' }))
    );
    expect(reordered.kind).toBe('file');
    if (reordered.kind === 'file') {
      expect(reordered.filename).toBe('deck-reordered.pdf');
      const loaded = await PDFDocument.load(reordered.buffer);
      expect(loaded.getPageCount()).toBe(3);
    }

    // Real PNG watermark-image execution
    const wmImg = await runWebTool(
      'watermark-image',
      [{ name: 'photo.png', buffer: TINY_PNG_BYTES }],
      parseToolOptions('watermark-image', JSON.stringify({ text: 'DRAFT', opacity: 0.5 }))
    );
    expect(wmImg.kind).toBe('file');
    if (wmImg.kind === 'file') {
      expect(wmImg.filename).toBe('photo-watermarked.png');
      expect(wmImg.buffer.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }

    // POST /api/tools/edit-metadata/inspect prefill + fail-closed refusals
    const inspectForm = new FormData();
    inspectForm.append('file', new Blob([new Uint8Array(threePagePdf)], { type: 'application/pdf' }), 'deck.pdf');
    const inspectRes = await editMetadataInspectPost(
      new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.221' },
        body: inspectForm,
      })
    );
    expect(inspectRes.status).toBe(200);
    const inspectJson = (await inspectRes.json()) as { success: boolean; fields: Record<string, string> };
    expect(inspectJson.success).toBe(true);
    expect(inspectJson.fields.Title).toBe('Quarterly Review');
    expect(inspectJson.fields.Author).toBe('FileFairy QA');

    const spoofForm = new FormData();
    spoofForm.append('file', new Blob([Buffer.from('not-a-pdf')], { type: 'application/pdf' }), 'fake.pdf');
    const spoofRes = await editMetadataInspectPost(
      new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.222' },
        body: spoofForm,
      })
    );
    expect(spoofRes.status).toBe(400);
  });

  it('enforces BYOS browser picker path bounds, stream byte ceiling, and auth/IDOR fail-closed rules', async () => {
    expect(isSafeRemotePathSegment('incoming/report.pdf', 1024)).toBe(true);
    expect(isSafeRemotePathSegment('../etc/passwd', 1024)).toBe(false);
    expect(isSafeRemotePathSegment('a/./b.pdf', 1024)).toBe(false);
    expect(isSafeRemotePathSegment('bad\x00name.pdf', 1024)).toBe(false);
    expect(safeLeafFilenameOf('folder/sub/report.pdf')).toBe('report.pdf');
    expect(safeLeafFilenameOf('..')).toBe('cloud_file.bin');

    const okBuf = await readBoundedNodeStream(Readable.from([Buffer.from('abc'), Buffer.from('def')]), 10, 's3');
    expect(okBuf.toString('utf8')).toBe('abcdef');

    await expect(
      readBoundedNodeStream(Readable.from([Buffer.alloc(8, 1), Buffer.alloc(8, 2)]), 10, 's3')
    ).rejects.toBeInstanceOf(StorageSizeLimitError);

    const emptyWebStream = await openBoundedNodeWebStream(Readable.from([]), { maxBytes: 10, provider: 's3' });
    expect(emptyWebStream).toBeNull();
    const webStream = await openBoundedNodeWebStream(
      Readable.from([Buffer.from('abc'), Buffer.from('def')]),
      { maxBytes: 10, provider: 's3' }
    );
    expect(webStream).not.toBeNull();
    expect(Buffer.from(await new Response(webStream!).arrayBuffer()).toString('utf8')).toBe('abcdef');
    await expect(
      openBoundedNodeWebStream(Readable.from([Buffer.alloc(11, 1)]), { maxBytes: 10, provider: 's3' })
    ).rejects.toBeInstanceOf(StorageSizeLimitError);
    const overflowingWebStream = await openBoundedNodeWebStream(
      Readable.from([Buffer.alloc(8, 1), Buffer.alloc(8, 2)]),
      { maxBytes: 10, provider: 's3' }
    );
    await expect(new Response(overflowingWebStream!).arrayBuffer()).rejects.toBeInstanceOf(StorageSizeLimitError);
    const stalledStream = new Readable({ read() {} });
    await expect(
      openBoundedNodeWebStream(stalledStream, { maxBytes: 10, provider: 's3', deadlineMs: 20 })
    ).rejects.toBeInstanceOf(JobTimeoutError);
    expect(stalledStream.destroyed).toBe(true);
    const abortedStream = new Readable({ read() {} });
    const abortController = new AbortController();
    const opening = openBoundedNodeWebStream(abortedStream, {
      maxBytes: 10,
      provider: 's3',
      signal: abortController.signal,
    });
    abortController.abort(new Error('deadline_hit'));
    await expect(opening).rejects.toThrow('deadline_hit');
    expect(abortedStream.destroyed).toBe(true);

    // Unauthenticated callers rejected with 401
    const unauthList = await byosListPost(
      new NextRequest('http://localhost/api/storage/byos/list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentialId: 'cred_1' }),
      })
    );
    expect(unauthList.status).toBe(401);

    const unauthImport = await byosImportPost(
      new NextRequest('http://localhost/api/storage/byos/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentialId: 'cred_1', key: 'doc.pdf' }),
      })
    );
    expect(unauthImport.status).toBe(401);

    // Authenticated caller: traversal rejected with 400 and unknown credentialId rejected with 404
    const user = await userStore.createUser({
      email: `byos-picker-${crypto.randomUUID()}@example.com`,
      name: 'BYOS Picker Tester',
      tier: 'paid',
    });
    const issued = await redisKeyStore.generateApiKey(user.id, 'byos-test', {
      scopes: ['convert:read', 'convert:write'],
    });
    const badPathRes = await byosImportPost(
      new NextRequest('http://localhost/api/storage/byos/import', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${issued.secretKey}`,
        },
        body: JSON.stringify({ credentialId: 'cred_missing', key: '../secret.txt' }),
      })
    );
    expect(badPathRes.status).toBe(400);

    const missingCredRes = await byosListPost(
      new NextRequest('http://localhost/api/storage/byos/list', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${issued.secretKey}`,
        },
        body: JSON.stringify({ credentialId: 'cred_missing', prefix: 'incoming/' }),
      })
    );
    expect(missingCredRes.status).toBe(404);
  });

  it('executes media-package (HLS and DASH) and watermark-video end-to-end with real FFmpeg via HTTP routes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-media-tool-'));
    try {
      const mp4Path = path.join(tmpDir, 'sample.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=navy:s=64x64:d=1',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=44100:cl=mono',
          '-t',
          '1',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          mp4Path,
        ],
        { stdio: 'pipe' }
      );
      const mp4Bytes = await fs.readFile(mp4Path);

      const hlsForm = new FormData();
      hlsForm.append('files', new Blob([new Uint8Array(mp4Bytes)], { type: 'video/mp4' }), 'sample.mp4');
      hlsForm.append('options', JSON.stringify({ packaging: { format: 'hls', segmentSeconds: 2, segmentType: 'ts' } }));
      const hlsRes = await mediaPackagePost(
        new NextRequest('http://localhost/api/tools/media-package', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.223' },
          body: hlsForm,
        })
      );
      expect(hlsRes.status).toBe(200);
      const hlsZip = Buffer.from(await hlsRes.arrayBuffer());
      expect(hlsZip.subarray(0, 4).toString('hex')).toBe('504b0304');
      expect(hlsZip.toString('latin1')).toContain('.m3u8');

      const dashForm = new FormData();
      dashForm.append('files', new Blob([new Uint8Array(mp4Bytes)], { type: 'video/mp4' }), 'sample.mp4');
      dashForm.append('options', JSON.stringify({ packaging: { format: 'dash', segmentSeconds: 2 } }));
      const dashRes = await mediaPackagePost(
        new NextRequest('http://localhost/api/tools/media-package', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.224' },
          body: dashForm,
        })
      );
      expect(dashRes.status).toBe(200);
      const dashZip = Buffer.from(await dashRes.arrayBuffer());
      expect(dashZip.subarray(0, 4).toString('hex')).toBe('504b0304');
      expect(dashZip.toString('latin1')).toContain('.mpd');

      const wmForm = new FormData();
      wmForm.append('files', new Blob([new Uint8Array(mp4Bytes)], { type: 'video/mp4' }), 'sample.mp4');
      wmForm.append('options', JSON.stringify({ watermark: { text: 'SAMPLE', opacity: 0.5, position: 'center' } }));
      const wmRes = await watermarkVideoPost(
        new NextRequest('http://localhost/api/tools/watermark-video', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.225' },
          body: wmForm,
        })
      );
      expect(wmRes.status).toBe(200);
      const wmMp4 = Buffer.from(await wmRes.arrayBuffer());
      expect(wmMp4.length).toBeGreaterThan(500);
      expect(wmMp4.subarray(4, 8).toString('ascii')).toBe('ftyp');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('lists and imports objects from a real SigV4 S3 stub via /api/storage/byos/{list,import}, enforces cross-user IDOR and HTTP rejection, and destroys stream on abort', async () => {
    const bucket = 'picker-e2e-bucket';
    const accessKey = testCredentials.roundtripStub.accessKeyId;
    const secretKey = testCredentials.roundtripStub.secretAccessKey;
    const stub = await startS3StubServer({ bucket, credentials: { [accessKey]: secretKey } });
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv(S3_DEV_ENDPOINT_ALLOWLIST_ENV, stub.host);
    try {
      const payload = Buffer.from('%PDF-1.4\nbyos-picker-body\n%%EOF\n', 'ascii');
      stub.objects.set('incoming/invoice.pdf', {
        body: payload,
        contentType: 'application/pdf',
        etag: '"etag-inv"',
      });
      stub.objects.set('other/ignored.txt', {
        body: Buffer.from('skip', 'ascii'),
        contentType: 'text/plain',
        etag: '"etag-skip"',
      });

      const owner = await userStore.createUser({
        email: `byos-owner-${crypto.randomUUID()}@example.com`,
        name: 'BYOS Owner',
        tier: 'paid',
      });
      const intruder = await userStore.createUser({
        email: `byos-intruder-${crypto.randomUUID()}@example.com`,
        name: 'BYOS Intruder',
        tier: 'paid',
      });
      const readOnlyOwnerKey = (await redisKeyStore.generateApiKey(owner.id, 'owner-read', { scopes: ['convert:read'] })).secretKey;
      const ownerKey = (await redisKeyStore.generateApiKey(owner.id, 'owner-k', { scopes: ['convert:write'] })).secretKey;
      const intruderKey = (await redisKeyStore.generateApiKey(intruder.id, 'intruder-k', { scopes: ['convert:write'] })).secretKey;

      const s3CredId = await credentialsVault.store(
        owner.id,
        {
          type: 's3',
          bucket,
          accessKeyId: accessKey,
          secretAccessKey: secretKey,
          region: 'us-west-2',
          endpoint: stub.url,
        },
        { name: 'Picker S3' }
      );
      const httpCredId = await credentialsVault.store(
        owner.id,
        { type: 'http', url: 'https://example.com/file.pdf' },
        { name: 'HTTP Only' }
      );

      // Least privilege: convert:read-only API keys cannot enumerate or import private BYOS storage
      const readOnlyList = await byosListPost(
        new NextRequest('http://localhost/api/storage/byos/list', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${readOnlyOwnerKey}` },
          body: JSON.stringify({ credentialId: s3CredId, prefix: 'incoming/' }),
        })
      );
      expect(readOnlyList.status).toBe(403);
      expect((await readOnlyList.json()).detail).toContain('credentials:read');

      const readOnlyImport = await byosImportPost(
        new NextRequest('http://localhost/api/storage/byos/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${readOnlyOwnerKey}` },
          body: JSON.stringify({ credentialId: s3CredId, key: 'incoming/invoice.pdf' }),
        })
      );
      expect(readOnlyImport.status).toBe(403);
      expect((await readOnlyImport.json()).detail).toContain('credentials:read');

      const listRes = await byosListPost(
        new NextRequest('http://localhost/api/storage/byos/list', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerKey}` },
          body: JSON.stringify({ credentialId: s3CredId, prefix: 'incoming/' }),
        })
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { success: boolean; provider: string; entries: Array<{ key: string; size: number }> };
      expect(listJson).toEqual({
        success: true,
        provider: 's3',
        entries: [{ key: 'incoming/invoice.pdf', size: payload.length }],
      });

      const importRes = await byosImportPost(
        new NextRequest('http://localhost/api/storage/byos/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerKey}` },
          body: JSON.stringify({ credentialId: s3CredId, key: 'incoming/invoice.pdf' }),
        })
      );
      expect(importRes.status).toBe(200);
      expect(importRes.headers.get('X-Filename')).toBe('invoice.pdf');
      expect(importRes.headers.get('Content-Disposition')).toContain('invoice.pdf');
      expect(Buffer.from(await importRes.arrayBuffer())).toEqual(payload);

      // Cross-user IDOR on real stored credential -> 404
      const idorList = await byosListPost(
        new NextRequest('http://localhost/api/storage/byos/list', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${intruderKey}` },
          body: JSON.stringify({ credentialId: s3CredId, prefix: 'incoming/' }),
        })
      );
      expect(idorList.status).toBe(404);
      const idorImport = await byosImportPost(
        new NextRequest('http://localhost/api/storage/byos/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${intruderKey}` },
          body: JSON.stringify({ credentialId: s3CredId, key: 'incoming/invoice.pdf' }),
        })
      );
      expect(idorImport.status).toBe(404);

      // Missing remote object -> 404
      const missingKeyRes = await byosImportPost(
        new NextRequest('http://localhost/api/storage/byos/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerKey}` },
          body: JSON.stringify({ credentialId: s3CredId, key: 'incoming/missing.pdf' }),
        })
      );
      expect(missingKeyRes.status).toBe(404);

      // HTTP credential rejected cleanly with 400 on both routes
      const httpList = await byosListPost(
        new NextRequest('http://localhost/api/storage/byos/list', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerKey}` },
          body: JSON.stringify({ credentialId: httpCredId }),
        })
      );
      expect(httpList.status).toBe(400);
      const httpImport = await byosImportPost(
        new NextRequest('http://localhost/api/storage/byos/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerKey}` },
          body: JSON.stringify({ credentialId: httpCredId, key: 'file.pdf' }),
        })
      );
      expect(httpImport.status).toBe(400);

      // Abort signal destroys the underlying Node stream immediately
      const abortController = new AbortController();
      const slowStream = new Readable({ read() {} });
      const readPromise = readBoundedNodeStream(slowStream, 1024, 's3', abortController.signal);
      abortController.abort(new Error('deadline_hit'));
      await expect(readPromise).rejects.toThrow('deadline_hit');
      expect(slowStream.destroyed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await stub.close();
    }
  });

  it('dispatches /api/tools/edit-metadata/inspect via queue-only workers and round-trips JPEG+XMP, PDF, MP3, and MP4', async () => {
    const ffmpegBin = getFfmpegPath();
    if (!ffmpegBin) throw new Error('FFmpeg binary is required for edit-metadata inspect/round-trip tests.');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edit-meta-qa-'));
    const openWorkers: Worker<ConversionJobData, ConversionJobResult>[] = [];
    try {
      // Build real media samples with embedded tags so ffprobe populates report.Media.
      const mp3Path = path.join(tmpDir, 'sample.mp3');
      const mp4Path = path.join(tmpDir, 'sample.mp4');
      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.25',
          '-c:a', 'libmp3lame', '-b:a', '64k',
          '-id3v2_version', '3',
          '-metadata', 'title=Night Track',
          '-metadata', 'artist=Band One',
          '-metadata', 'copyright=2026 Label',
          '-metadata', 'comment=Studio Mix',
          mp3Path,
        ],
        { stdio: 'pipe' }
      );
      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-f', 'lavfi', '-i', 'color=c=navy:s=32x32:d=0.25',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.25',
          '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p',
          '-metadata', 'title=Clip Demo',
          '-metadata', 'artist=Director A',
          '-metadata', 'description=Opening Scene',
          mp4Path,
        ],
        { stdio: 'pipe' }
      );
      const mp3Bytes = await fs.readFile(mp3Path);
      const mp4Bytes = await fs.readFile(mp4Path);

      // 1. Bug 1B: extractPrefillMetadataFields reads Media group and skips unwritable XMP/cross-format fields.
      const jpegBase = await sharp({
        create: { width: 16, height: 12, channels: 3, background: '#336699' },
      })
        .jpeg({ quality: 90 })
        .toBuffer();
      const jpegWithExifAndXmp = (
        await writeMetadata(jpegBase, 'photo.jpg', {
          Artist: 'Alice Photo',
          Copyright: '2026 Studio',
          ImageDescription: 'Coastal View',
          'XMP:Title': 'Existing XMP Title',
          'XMP:Creator': ['XMP Creator'],
          'XMP:Subject': ['coast'],
        })
      ).buffer;
      const jpegReport = await readMetadata(jpegWithExifAndXmp, 'photo.jpg');
      expect(jpegReport.XMP).toMatchObject({ Title: 'Existing XMP Title', Creator: ['XMP Creator'] });
      expect(extractPrefillMetadataFields(jpegReport)).toEqual({
        Artist: 'Alice Photo',
        Copyright: '2026 Studio',
        Description: 'Coastal View',
      });

      // 2. Bug 1A: queue-only mode returns 503 when no live worker exists, and dispatches to worker when live.
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      workerPresence.resetLocalLiveWorkersForTests();
      const noWorkerForm = new FormData();
      noWorkerForm.append('file', new Blob([new Uint8Array(mp3Bytes)], { type: 'audio/mpeg' }), 'sample.mp3');
      const noWorkerRes = await editMetadataInspectPost(
        new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.231' },
          body: noWorkerForm,
        })
      );
      expect(noWorkerRes.status).toBe(503);

      // Start a worker covering light, cpu, and memory queues (deliberately excluding gpu) to prove
      // MP4 metadata inspection runs on the CPU lane rather than stalling without a GPU worker.
      const seenJobNames: string[] = [];
      const seenInspectClasses: Array<string | undefined> = [];
      openWorkers.push(
        new Worker<ConversionJobData, ConversionJobResult>(
          [conversionQueue, resourceQueues.light, resourceQueues.cpu, resourceQueues.memory],
          async (job) => {
            seenJobNames.push(job.name);
            if (job.name === 'metadata-inspect-sync') seenInspectClasses.push(job.data.resourceClass);
            return processConversionJob(job);
          },
          { concurrency: 2 }
        )
      );
      await workerPresence.registerLiveWorkerHeartbeat('test-edit-meta-worker');

      const mp3InspectForm = new FormData();
      mp3InspectForm.append('file', new Blob([new Uint8Array(mp3Bytes)], { type: 'audio/mpeg' }), 'sample.mp3');
      const mp3InspectRes = await editMetadataInspectPost(
        new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.232' },
          body: mp3InspectForm,
        })
      );
      expect(mp3InspectRes.status).toBe(200);
      const mp3InspectJson = (await mp3InspectRes.json()) as { success: boolean; fields: Record<string, string> };
      expect(mp3InspectJson).toEqual({
        success: true,
        fields: {
          Title: 'Night Track',
          Artist: 'Band One',
          Copyright: '2026 Label',
          Description: 'Studio Mix',
        },
      });
      expect(seenJobNames).toContain('metadata-inspect-sync');

      const mp4InspectForm = new FormData();
      mp4InspectForm.append('file', new Blob([new Uint8Array(mp4Bytes)], { type: 'video/mp4' }), 'sample.mp4');
      const mp4InspectRes = await editMetadataInspectPost(
        new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.233' },
          body: mp4InspectForm,
        })
      );
      expect(mp4InspectRes.status).toBe(200);
      const mp4InspectJson = (await mp4InspectRes.json()) as { success: boolean; fields: Record<string, string> };
      expect(mp4InspectJson).toEqual({
        success: true,
        fields: {
          Title: 'Clip Demo',
          Artist: 'Director A',
          Description: 'Opening Scene',
        },
      });
      expect(seenInspectClasses).toEqual(['cpu', 'cpu']);

      // Case-insensitive Media prefill handles uppercase ffprobe tag keys (e.g. TITLE/ARTIST/COMMENT).
      expect(
        extractPrefillMetadataFields({
          schemaVersion: 1,
          File: { FileTypeExtension: 'mp3' },
          Media: { TITLE: 'Upper Track', ARTIST: 'Upper Band', COPYRIGHT: '2026', COMMENT: 'Upper Note' },
        })
      ).toEqual({
        Title: 'Upper Track',
        Artist: 'Upper Band',
        Copyright: '2026',
        Description: 'Upper Note',
      });

      // 3. Bug 1C: Full inspect -> prefill -> submit round-trip for JPEG (with existing XMP), MP3, MP4, and PDF.
      const jpgInspectForm = new FormData();
      jpgInspectForm.append('file', new Blob([new Uint8Array(jpegWithExifAndXmp)], { type: 'image/jpeg' }), 'photo.jpg');
      const jpgInspectRes = await editMetadataInspectPost(
        new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.234' },
          body: jpgInspectForm,
        })
      );
      expect(jpgInspectRes.status).toBe(200);
      const jpgPrefill = ((await jpgInspectRes.json()) as { fields: Record<string, string> }).fields;
      expect(jpgPrefill).toEqual({ Artist: 'Alice Photo', Copyright: '2026 Studio', Description: 'Coastal View' });

      const jpgSubmitForm = new FormData();
      jpgSubmitForm.append('files', new Blob([new Uint8Array(jpegWithExifAndXmp)], { type: 'image/jpeg' }), 'photo.jpg');
      jpgSubmitForm.append('options', JSON.stringify({ metadata: { set: { ...jpgPrefill, Description: 'Updated Coast' } } }));
      const jpgSubmitRes = await editMetadataPost(
        new NextRequest('http://localhost/api/tools/edit-metadata', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.235' },
          body: jpgSubmitForm,
        })
      );
      expect(jpgSubmitRes.status).toBe(200);
      const updatedJpgBuf = Buffer.from(await jpgSubmitRes.arrayBuffer());
      const updatedJpgReport = await readMetadata(updatedJpgBuf, 'photo.jpg');
      expect(updatedJpgReport.EXIF).toMatchObject({
        Artist: 'Alice Photo',
        Copyright: '2026 Studio',
        ImageDescription: 'Updated Coast',
      });
      // Existing XMP packet must remain intact.
      expect(updatedJpgReport.XMP).toMatchObject({ Title: 'Existing XMP Title' });

      // Cross-format web-tool alias normalization (Author on JPEG/MP3/MP4, Description on PDF).
      const jpgAuthorOut = await runWebTool(
        'edit-metadata',
        [{ name: 'photo.jpg', buffer: jpegWithExifAndXmp }],
        parseToolOptions('edit-metadata', JSON.stringify({ fields: { Author: 'New Photographer' } }))
      );
      expect(jpgAuthorOut.kind).toBe('file');
      if (jpgAuthorOut.kind === 'file') {
        expect((await readMetadata(jpgAuthorOut.buffer, 'photo.jpg')).EXIF).toMatchObject({ Artist: 'New Photographer' });
      }

      const pdfBytes = await createMinimalPdf('Metadata PDF');
      const pdfDescOut = await runWebTool(
        'edit-metadata',
        [{ name: 'report.pdf', buffer: pdfBytes }],
        parseToolOptions('edit-metadata', JSON.stringify({ fields: { Description: 'Executive Summary', Artist: 'Author A' } }))
      );
      expect(pdfDescOut.kind).toBe('file');
      if (pdfDescOut.kind === 'file') {
        expect((await readMetadata(pdfDescOut.buffer, 'report.pdf')).PDF).toMatchObject({
          Subject: 'Executive Summary',
          Author: 'Author A',
        });
      }

      const mp3AuthorOut = await runWebTool(
        'edit-metadata',
        [{ name: 'sample.mp3', buffer: mp3Bytes }],
        parseToolOptions('edit-metadata', JSON.stringify({ fields: { Author: 'New Band', Title: 'Track Two' } }))
      );
      expect(mp3AuthorOut.kind).toBe('file');
      if (mp3AuthorOut.kind === 'file') {
        expect((await readMetadata(mp3AuthorOut.buffer, 'sample.mp3')).Media).toMatchObject({
          Artist: 'New Band',
          Title: 'Track Two',
        });
      }

      // Lossless XMP packet merging (policy decision 656): explicit XMP:Description updates XMP while preserving existing XMP and EXIF properties.
      expect(normalizeWebToolMetadataEdits('photo.jpg', { 'XMP:Description': 'Explicit' })).toEqual({
        'XMP:Description': 'Explicit',
      });
      const xmpForm = new FormData();
      xmpForm.append('files', new Blob([new Uint8Array(jpegWithExifAndXmp)], { type: 'image/jpeg' }), 'photo.jpg');
      xmpForm.append('options', JSON.stringify({ metadata: { set: { 'XMP:Description': 'Overwrite' } } }));
      const xmpRes = await editMetadataPost(
        new NextRequest('http://localhost/api/tools/edit-metadata', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.236' },
          body: xmpForm,
        })
      );
      expect(xmpRes.status).toBe(200);
      const mergedXmpReport = await readMetadata(Buffer.from(await xmpRes.arrayBuffer()), 'photo.jpg');
      expect(mergedXmpReport.XMP).toMatchObject({
        Title: 'Existing XMP Title',
        Description: 'Overwrite',
      });
      expect(mergedXmpReport.EXIF).toMatchObject({
        Artist: 'Alice Photo',
        Copyright: '2026 Studio',
      });

      // Fail-closed contracts: conflicting Author+Artist and unsupported PDF Copyright still 422.

      const conflictForm = new FormData();
      conflictForm.append('files', new Blob([new Uint8Array(jpegWithExifAndXmp)], { type: 'image/jpeg' }), 'photo.jpg');
      conflictForm.append('options', JSON.stringify({ metadata: { set: { Author: 'Alice', Artist: 'Bob' } } }));
      const conflictRes = await editMetadataPost(
        new NextRequest('http://localhost/api/tools/edit-metadata', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.237' },
          body: conflictForm,
        })
      );
      expect(conflictRes.status).toBe(422);

      // Even on a clean JPEG without XMP, conflicting Description + EXIF:ImageDescription must fail closed (422),
      // and case-variant alias collisions on MP3/MP4 must also fail closed instead of silently overwriting.
      const cleanDescConflictForm = new FormData();
      cleanDescConflictForm.append('files', new Blob([new Uint8Array(jpegBase)], { type: 'image/jpeg' }), 'clean.jpg');
      cleanDescConflictForm.append(
        'options',
        JSON.stringify({ metadata: { set: { Description: 'From Form', 'EXIF:ImageDescription': 'From EXIF' } } })
      );
      const cleanDescConflictRes = await editMetadataPost(
        new NextRequest('http://localhost/api/tools/edit-metadata', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.239' },
          body: cleanDescConflictForm,
        })
      );
      expect(cleanDescConflictRes.status).toBe(422);
      expect(() => normalizeWebToolMetadataEdits('sample.mp3', { Author: 'Alice', author: 'Bob' })).toThrow(/Conflicting metadata fields/);
      expect(normalizeWebToolMetadataEdits('sample.mp3', { Author: 'Alice', author: 'Alice' })).toEqual({ Artist: 'Alice' });

      // Round-trip verification on PNG, WebP, and TIFF with existing XMP preserved.
      for (const [ext, buildBuf] of [
        ['png', () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#224466' } }).png().toBuffer()],
        ['webp', () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#224466' } }).webp().toBuffer()],
        ['tiff', () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#224466' } }).tiff().toBuffer()],
      ] as const) {
        const seeded = (
          await writeMetadata(await buildBuf(), `sample.${ext}`, {
            Artist: `Artist ${ext}`,
            Copyright: `Copy ${ext}`,
            ImageDescription: `Desc ${ext}`,
            'XMP:Title': `Keep XMP ${ext}`,
          })
        ).buffer;
        const prefill = extractPrefillMetadataFields(await readMetadata(seeded, `sample.${ext}`));
        expect(prefill, ext).toEqual({ Artist: `Artist ${ext}`, Copyright: `Copy ${ext}`, Description: `Desc ${ext}` });
        const edited = await runWebTool(
          'edit-metadata',
          [{ name: `sample.${ext}`, buffer: seeded }],
          parseToolOptions('edit-metadata', JSON.stringify({ metadata: { set: { ...prefill, Description: `New ${ext}` } } }))
        );
        expect(edited.kind, ext).toBe('file');
        if (edited.kind === 'file') {
          const after = await readMetadata(edited.buffer, `sample.${ext}`);
          expect(after.EXIF, ext).toMatchObject({ Artist: `Artist ${ext}`, Copyright: `Copy ${ext}`, ImageDescription: `New ${ext}` });
          expect(after.XMP, ext).toMatchObject({ Title: `Keep XMP ${ext}` });
        }
      }

      const pdfUnsupportedForm = new FormData();
      pdfUnsupportedForm.append('files', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'report.pdf');
      pdfUnsupportedForm.append('options', JSON.stringify({ metadata: { set: { Copyright: '2026' } } }));
      const pdfUnsupportedRes = await editMetadataPost(
        new NextRequest('http://localhost/api/tools/edit-metadata', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.238' },
          body: pdfUnsupportedForm,
        })
      );
      expect(pdfUnsupportedRes.status).toBe(422);

      // Array equality in normalizeWebToolMetadataEdits and fallback read groups for non-PDF/image/media extensions.
      expect(
        normalizeWebToolMetadataEdits('report.pdf', {
          Author: ['Alice', 'Bob'] as unknown as string,
          Artist: ['Alice', 'Bob'] as unknown as string,
        })
      ).toEqual({ Author: ['Alice', 'Bob'] });
      expect(
        extractPrefillMetadataFields({
          schemaVersion: 1,
          File: { FileTypeExtension: 'mkv' },
          Media: { Title: 'Container Clip', Comment: 'Fallback Note' },
        })
      ).toEqual({ Title: 'Container Clip', Description: 'Fallback Note' });

      // Route error mapping for EngineMissingError (503) and StorageServiceError (503).
      const dispatchSpy = vi.spyOn(waitForJobModule, 'dispatchSyncMetadataInspection');
      try {
        dispatchSpy.mockRejectedValueOnce(new EngineMissingError('ffprobe missing'));
        const engForm = new FormData();
        engForm.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'deck.pdf');
        const engRes = await editMetadataInspectPost(
          new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
            method: 'POST',
            headers: { 'x-forwarded-for': '198.51.100.240' },
            body: engForm,
          })
        );
        expect(engRes.status).toBe(503);

        dispatchSpy.mockRejectedValueOnce(new StorageTimeoutError(5000, 's3'));
        const storForm = new FormData();
        storForm.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'deck.pdf');
        const storRes = await editMetadataInspectPost(
          new NextRequest('http://localhost/api/tools/edit-metadata/inspect', {
            method: 'POST',
            headers: { 'x-forwarded-for': '198.51.100.241' },
            body: storForm,
          })
        );
        expect(storRes.status).toBe(503);
      } finally {
        dispatchSpy.mockRestore();
      }

      // Queue-only dispatch fails closed when worker omits metadataReport, and cancels cleanly on client abort.
      while (openWorkers.length > 0) {
        await openWorkers.pop()!.close();
      }
      openWorkers.push(
        new Worker<ConversionJobData, ConversionJobResult>(
          [resourceQueues.light, resourceQueues.cpu],
          async (job) => ({
            jobId: job.id,
            status: 'completed',
            resultKey: '',
            downloadUrl: '',
            filename: 'deck.pdf',
            mimeType: 'application/json',
            size: 0,
            durationMs: 1,
          }),
          { concurrency: 1 }
        )
      );
      await expect(
        waitForJobModule.dispatchSyncMetadataInspection({
          buffer: pdfBytes,
          filename: 'deck.pdf',
          userId: 'u-meta-err',
          tier: 'paid',
          deadlineAt: Date.now() + 10_000,
        })
      ).rejects.toBeInstanceOf(ConversionFailedError);

      while (openWorkers.length > 0) {
        await openWorkers.pop()!.close();
      }
      const abortCtrl = new AbortController();
      openWorkers.push(
        new Worker<ConversionJobData, ConversionJobResult>(
          [resourceQueues.light, resourceQueues.cpu],
          async (job) => {
            abortCtrl.abort();
            await new Promise((resolve) => setTimeout(resolve, 150));
            return {
              jobId: job.id,
              status: 'completed',
              resultKey: '',
              downloadUrl: '',
              filename: 'deck.pdf',
              mimeType: 'application/json',
              size: 0,
              durationMs: 1,
            };
          },
          { concurrency: 1 }
        )
      );
      await expect(
        waitForJobModule.dispatchSyncMetadataInspection({
          buffer: pdfBytes,
          filename: 'deck.pdf',
          userId: 'u-meta-abort',
          tier: 'paid',
          signal: abortCtrl.signal,
          deadlineAt: Date.now() + 10_000,
        })
      ).rejects.toThrow();
    } finally {
      while (openWorkers.length > 0) {
        await openWorkers.pop()!.close();
      }
      workerPresence.resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
