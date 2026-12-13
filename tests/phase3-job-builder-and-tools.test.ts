// @vitest-environment node
import { PDFDocument } from 'pdf-lib';
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { buildJobPayload, buildJobSnippet, INITIAL_BUILDER_TASKS } from '../src/components/job-builder/job-builder-snippets';
import { toolAccepts } from '../src/hooks/useToolRun';
import { parseConverterSlug } from '../src/lib/slug-parser';
import { resultNameOf } from '../src/lib/tools/tool-client';
import { TOOLS_WITH_OPTIONS, WEB_TOOLS } from '../src/lib/tools/tool-names';
import { WebToolRefusal, assertToolInput, parseToolOptions, runWebTool } from '../src/lib/tools/web-tools';
import { POST as createThumbnailPost } from '../src/app/api/tools/create-thumbnail/route';
import { POST as editMetadataPost } from '../src/app/api/tools/edit-metadata/route';
import { POST as redactPdfPost } from '../src/app/api/tools/redact-pdf/route';
import { POST as signPdfPost } from '../src/app/api/tools/sign-pdf/route';

// Minimal valid 1x1 transparent PNG (67 bytes).
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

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
});
