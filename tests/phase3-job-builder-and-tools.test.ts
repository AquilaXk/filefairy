// @vitest-environment node
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { NextRequest } from 'next/server';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildJobPayload,
  buildJobSnippet,
  collectDownloadUrls,
  INITIAL_BUILDER_TASKS,
} from '../src/components/job-builder/job-builder-snippets';
import { toolAccepts } from '../src/hooks/useToolRun';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { protectPdf } from '../src/lib/conversions/pdf-postprocess/protect';
import { openPasswordOption, sealPasswordOption } from '../src/lib/queue/option-secrets';
import { webToolResourceFormat } from '../src/lib/queue/wait-for-job';
import { parseConverterSlug } from '../src/lib/slug-parser';
import { storageProvider } from '../src/lib/storage';
import { stagedInputKey } from '../src/lib/storage/key-namespace';
import { resultNameOf } from '../src/lib/tools/tool-client';
import { TOOLS_WITH_OPTIONS, WEB_TOOLS } from '../src/lib/tools/tool-names';
import { WebToolRefusal, assertToolInput, parseToolOptions, runWebTool } from '../src/lib/tools/web-tools';
import { POST as createThumbnailPost } from '../src/app/api/tools/create-thumbnail/route';
import { POST as editMetadataPost } from '../src/app/api/tools/edit-metadata/route';
import { POST as toolJobsPost } from '../src/app/api/tools/jobs/route';
import { POST as redactPdfPost } from '../src/app/api/tools/redact-pdf/route';
import { POST as signPdfPost } from '../src/app/api/tools/sign-pdf/route';
import { POST as watermarkPost } from '../src/app/api/tools/watermark/route';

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
    const cli = buildJobSnippet('cli', payload, origin);

    expect(curl).toContain(`${origin}/api/v1/jobs`);
    expect(curl).toContain('"daily-run"');
    expect(ts).toContain('filefairy-sdk');
    expect(ts).toContain('FileFairyClient');
    expect(ts).toContain('waitForJob');
    expect(py).toContain('FileFairyClient');
    expect(py).toContain('wait_for_job');
    expect(cli).toContain('filefairy');
    expect(cli).toContain('jobs create');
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
