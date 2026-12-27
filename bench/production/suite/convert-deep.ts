/**
 * Deep live production conversion options & transport suite:
 * - `?raw=true` binary streaming, `Idempotency-Key` replay + mismatch refusal, `Prefer: respond-async`
 * - Web routes `POST /api/convert` & `POST /api/convert/batch`
 * - OCR (EN, KO, EN+KO -> searchable PDF; JSON, hOCR, ALTO; invalid language 400)
 * - PDF/A (`pdfa-1b`, `pdfa-2b`, `pdfa-3b`) with honest validator reporting
 * - `customFonts` staged via `/api/v1/uploads` -> embedded font verification (`pdffonts`)
 * - Encrypted PDF open-password refusal & success
 * - `POST /api/fetch-url`, `POST /api/storage/bundle`, `POST /api/storage/multipart`
 */
import path from 'node:path';
import {
  assertCond,
  bodySnippet,
  bufferToBlob,
  buildEncryptedPdfWithQpdf,
  buildSuiteSummary,
  buildTextPdf,
  createScopedSuiteContext,
  extractStorageKey,
  governedCall,
  pollJobUntilTerminal,
  readCreditsRemaining,
  resolveSampleBytes,
  runCase,
  trackJobCleanup,
  trackStorageCleanup,
  validateImage,
  validatePdf,
  validatePdfA,
  validatePdfFonts,
  validateZip,
} from './helpers';
import type { SuiteCaseResult, SuiteContext, SuiteRunSummary } from './types';

const ENCRYPTED_PDF_PASSWORD = 'FileFairyTest2026!';
const ENCRYPTED_PDF_OWNER = 'FileFairyOwner2026!';

async function uploadViaTus(ctx: SuiteContext, bytes: Buffer, filename: string, contentType: string): Promise<string> {
  const b64Name = Buffer.from(filename, 'utf8').toString('base64');
  const b64Type = Buffer.from(contentType, 'utf8').toString('base64');
  const create = await ctx.client.requestRaw({
    method: 'POST',
    path: '/api/v1/uploads',
    auth: true,
    headers: {
      'tus-resumable': '1.0.0',
      'upload-length': String(bytes.length),
      'upload-metadata': `filename ${b64Name},filetype ${b64Type}`,
    },
  });
  assertCond(create.status === 201, `tus create failed: HTTP ${create.status} (${bodySnippet(create, ctx.apiKey)})`);
  const location = create.headers.get('location');
  assertCond(location && location.startsWith('/api/v1/uploads/'), `Missing tus Location header: ${location}`);

  const patch = await ctx.client.requestRaw({
    method: 'PATCH',
    path: location,
    auth: true,
    headers: {
      'tus-resumable': '1.0.0',
      'content-type': 'application/offset+octet-stream',
      'upload-offset': '0',
      'content-length': String(bytes.length),
    },
    body: bytes,
  });
  assertCond(patch.status === 204, `tus PATCH failed: HTTP ${patch.status} (${bodySnippet(patch, ctx.apiKey)})`);
  const storageKey = patch.headers.get('easyconvert-storage-key') ?? patch.headers.get('x-storage-key');
  assertCond(storageKey && storageKey.length > 0, 'tus complete response missing EasyConvert-Storage-Key / X-Storage-Key header');
  return storageKey;
}

export async function runConvertDeepSuite(parentCtx: SuiteContext): Promise<SuiteRunSummary> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const { scopedCtx: ctx, registry } = createScopedSuiteContext(parentCtx);
  const cases: SuiteCaseResult[] = [];
  let cleanupErrors: string[] = [];

  try {
    const pngFixture = resolveSampleBytes(ctx, 'base-png', ['bench/corpus/photo-b.png', 'tests/fixtures/ocr/en_a__clean300.png']);
    const ocrEnFixture = resolveSampleBytes(ctx, 'ocr-en-scan', ['tests/fixtures/ocr/en_a__clean300.png']);
    const ocrEnMime = /\.tiff?$/i.test(ocrEnFixture.filename) ? 'image/tiff' : 'image/png';
    const ocrKoFixture = resolveSampleBytes(ctx, 'ocr-ko-scan', ['tests/fixtures/ocr/ko_a__clean300.png']);
    const ocrKoMime = /\.tiff?$/i.test(ocrKoFixture.filename) ? 'image/tiff' : 'image/png';
    const fontFixture = resolveSampleBytes(ctx, 'custom-font-ttf', ['bench/corpus/fonts/sans.ttf']);

    // 1. ?raw=true streaming binary response
    cases.push(
      await runCase(ctx, 'convert-deep', 'raw-query-streaming', 'POST /api/v1/convert?raw=true streams binary output + X-Conversion-Time-Ms', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(pngFixture.bytes, 'image/png'), 'sample.png');
        form.set('targetFormat', 'jpg');
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form, { auth: true }));
        assertCond(res.status === 200, `Expected HTTP 200, got ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        const timeHdr = res.headers.get('x-conversion-time-ms');
        assertCond(timeHdr !== null && /^\d+$/.test(timeHdr.trim()), `Missing numeric X-Conversion-Time-Ms header (got "${timeHdr}")`);
        const img = validateImage(res.body, 'jpg', ctx.strictTools);
        assertCond(img.format.toUpperCase() === 'JPEG', `Expected JPEG output, got ${img.format}`);
        return { httpStatus: res.status, validation: `JPEG ${img.width}x${img.height}, time=${timeHdr}ms` };
      })
    );

    // 2. Idempotency-Key replay (0 extra credits + mismatch -> 422)
    cases.push(
      await runCase(ctx, 'convert-deep', 'idempotency-replay-and-mismatch', 'Idempotency-Key replays with 0 extra credits and refuses mismatched payload (422)', async () => {
        const key = `qa-prod-idem-${ctx.runId}`;
        const makeForm = (target: string) => {
          const form = new FormData();
          form.set('file', bufferToBlob(Buffer.from('name,val\nalpha,1\nbeta,2\n'), 'text/csv'), 'data.csv');
          form.set('targetFormat', target);
          return form;
        };

        const first = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart('/api/v1/convert', makeForm('json'), { auth: true, idempotencyKey: key })
        );
        assertCond(first.status === 200, `1st request failed: HTTP ${first.status} (${bodySnippet(first, ctx.apiKey)})`);
        const firstJson = JSON.parse(first.body.toString('utf8')) as { downloadUrl?: string };
        assertCond(typeof firstJson.downloadUrl === 'string', '1st response missing downloadUrl');
        trackStorageCleanup(ctx, firstJson.downloadUrl, `idem-output:${firstJson.downloadUrl}`);

        const creditsBeforeReplay = await readCreditsRemaining(ctx);
        const replay = await governedCall(ctx, 0, () =>
          ctx.client.postMultipart('/api/v1/convert', makeForm('json'), { auth: true, idempotencyKey: key })
        );
        const creditsAfterReplay = await readCreditsRemaining(ctx);
        assertCond(replay.status === 200, `Replay failed: HTTP ${replay.status}`);
        assertCond(
          replay.headers.get('idempotent-replayed')?.toLowerCase() === 'true',
          `Expected Idempotent-Replayed: true, got ${replay.headers.get('idempotent-replayed')}`
        );
        const replayJson = JSON.parse(replay.body.toString('utf8')) as { downloadUrl?: string };
        assertCond(replayJson.downloadUrl === firstJson.downloadUrl, 'Replay returned different downloadUrl');
        if (creditsBeforeReplay !== null && creditsAfterReplay !== null) {
          assertCond(
            creditsBeforeReplay - creditsAfterReplay === 0,
            `Replay charged ${creditsBeforeReplay - creditsAfterReplay} credits`
          );
        }

        const mismatch = await governedCall(ctx, 0, () =>
          ctx.client.postMultipart('/api/v1/convert', makeForm('yaml'), { auth: true, idempotencyKey: key })
        );
        assertCond(mismatch.status === 422, `Expected 422 on payload mismatch, got HTTP ${mismatch.status}: ${bodySnippet(mismatch, ctx.apiKey)}`);
        return {
          httpStatus: 200,
          creditsDelta: creditsBeforeReplay !== null && creditsAfterReplay !== null ? creditsBeforeReplay - creditsAfterReplay : 0,
          validation: `replayed=true, mismatch=422`,
        };
      })
    );

    // 3. Prefer: respond-async
    cases.push(
      await runCase(ctx, 'convert-deep', 'prefer-respond-async', 'POST /api/v1/convert with Prefer: respond-async -> 202 + poll + download + cleanup', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(Buffer.from('a,b\n10,20\n'), 'text/csv'), 'async.csv');
        form.set('targetFormat', 'json');
        const res = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart('/api/v1/convert', form, { auth: true, prefer: 'respond-async' })
        );
        assertCond(res.status === 202, `Expected 202, got HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        const location = res.headers.get('location');
        const body = JSON.parse(res.body.toString('utf8')) as { jobId?: string };
        const jobId = body.jobId;
        assertCond(typeof jobId === 'string' && jobId.length > 0, '202 response missing jobId');
        assertCond(location !== null && location.includes(jobId), `Expected Location header naming ${jobId}, got ${location}`);
        trackJobCleanup(ctx, jobId);

        const finished = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(finished.status === 'completed', `Async convert job ended with status=${finished.status}`);
        const resultObj = finished.body.result as { downloadUrl?: string } | undefined;
        assertCond(typeof resultObj?.downloadUrl === 'string', 'Completed async job missing result.downloadUrl');
        trackStorageCleanup(ctx, resultObj.downloadUrl);

        const dl = await ctx.client.download(resultObj.downloadUrl);
        assertCond(dl.status === 200, `Download failed: HTTP ${dl.status}`);
        const parsed = JSON.parse(dl.body.toString('utf8')) as unknown;
        assertCond(Array.isArray(parsed) && parsed.length === 1, 'Downloaded JSON did not match CSV rows');
        return { httpStatus: 202, validation: `jobId=${jobId}, pref=${res.headers.get('preference-applied') ?? 'none'}, rows=1` };
      })
    );

    // 4. Web routes: POST /api/convert & POST /api/convert/batch
    cases.push(
      await runCase(ctx, 'convert-deep', 'web-convert-single', 'POST /api/convert with x-api-key + Origin converts cleanly', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(pngFixture.bytes, 'image/png'), 'web.png');
        form.set('targetFormat', 'webp');
        const res = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart('/api/convert', form, { auth: true, origin: ctx.baseUrl })
        );
        assertCond(res.status === 200, `POST /api/convert failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const img = validateImage(res.body, 'webp', ctx.strictTools);
        assertCond(img.format.toUpperCase() === 'WEBP', `Expected WEBP, got ${img.format}`);
        return { httpStatus: res.status, validation: `WEBP ${img.width}x${img.height}` };
      })
    );

    cases.push(
      await runCase(ctx, 'convert-deep', 'web-convert-batch', 'POST /api/convert/batch converts 2 files into verified ZIP', async () => {
        const form = new FormData();
        form.append('files', bufferToBlob(pngFixture.bytes, 'image/png'), 'batch-a.png');
        form.append('files', bufferToBlob(pngFixture.bytes, 'image/png'), 'batch-b.png');
        form.set('targetFormats', JSON.stringify({ default: 'jpg' }));
        const res = await governedCall(ctx, 2, () =>
          ctx.client.postMultipart('/api/convert/batch', form, { auth: true, origin: ctx.baseUrl })
        );
        assertCond(res.status === 200, `POST /api/convert/batch failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const zip = validateZip(res.body, ctx.strictTools);
        assertCond(zip.entries.length >= 2, `Expected >=2 entries in batch ZIP, got ${zip.entries.length}`);
        return { httpStatus: res.status, validation: `zip entries=${zip.entries.join(',')}` };
      })
    );

    // 5. OCR tests (EN, KO, EN+KO -> PDF; JSON; hOCR; ALTO; invalid lang 400)
    let ocrEnPdfBytes: Buffer | null = null;
    cases.push(
      await runCase(ctx, 'convert-deep', 'ocr-en-pdf', 'OCR eng -> searchable PDF verified via pdftotext', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(ocrEnFixture.bytes, ocrEnMime), ocrEnFixture.filename);
        form.set('targetFormat', 'pdf');
        form.set('options', JSON.stringify({ ocrEnabled: true, ocrLanguage: 'eng', ocrMode: 'force' }));
        const res = await governedCall(ctx, 2, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form, { auth: true }));
        assertCond(res.status === 200, `OCR eng failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        ocrEnPdfBytes = res.body;
        const lower = pdf.text.toLowerCase();
        assertCond(
          lower.includes('committee') || lower.includes('report') || lower.includes('4471') || pdf.text.trim().length > 20,
          `OCR eng extracted unexpected text: "${pdf.text.slice(0, 120)}"`
        );
        return { httpStatus: res.status, validation: `pages=${pdf.pages}, chars=${pdf.text.trim().length}` };
      })
    );

    cases.push(
      await runCase(ctx, 'convert-deep', 'ocr-ko-pdf', 'OCR kor -> searchable PDF extracts Korean text via pdftotext', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(ocrKoFixture.bytes, ocrKoMime), ocrKoFixture.filename);
        form.set('targetFormat', 'pdf');
        form.set('options', JSON.stringify({ ocrEnabled: true, ocrLanguage: 'kor', ocrMode: 'force' }));
        const res = await governedCall(ctx, 2, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form, { auth: true }));
        assertCond(res.status === 200, `OCR kor failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(/[가-힣]{2,}/.test(pdf.text), `OCR kor PDF missing Korean characters: "${pdf.text.slice(0, 120)}"`);
        return { httpStatus: res.status, validation: `pages=${pdf.pages}, hangulChars=${(pdf.text.match(/[가-힣]/g) ?? []).length}` };
      })
    );

    cases.push(
      await runCase(ctx, 'convert-deep', 'ocr-eng-kor-bilingual', 'OCR eng+kor -> searchable PDF', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(ocrKoFixture.bytes, ocrKoMime), ocrKoFixture.filename);
        form.set('targetFormat', 'pdf');
        form.set('options', JSON.stringify({ ocrEnabled: true, ocrLanguage: 'eng+kor', ocrMode: 'force' }));
        const res = await governedCall(ctx, 2, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form, { auth: true }));
        assertCond(res.status === 200, `OCR eng+kor failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.text.trim().length > 2, 'OCR eng+kor returned empty text layer');
        return { httpStatus: res.status, validation: `pages=${pdf.pages}, chars=${pdf.text.trim().length}` };
      })
    );

    cases.push(
      await runCase(ctx, 'convert-deep', 'ocr-json-hocr-alto', 'OCR outputs structured JSON (PDF), hOCR XML, and ALTO XML', async () => {
        const runOcrTarget = async (
          input: { bytes: Buffer; mime: string; filename: string },
          target: 'json' | 'hocr' | 'alto'
        ) => {
          const form = new FormData();
          form.set('file', bufferToBlob(input.bytes, input.mime), input.filename);
          form.set('targetFormat', target);
          form.set('options', JSON.stringify({ ocrEnabled: true, ocrLanguage: 'eng', ocrMode: 'force' }));
          const res = await governedCall(ctx, 2, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form, { auth: true }));
          assertCond(res.status === 200, `OCR -> ${target} failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
          return res.body.toString('utf8');
        };

        // Structured OCR JSON is advertised for PDF sources (`pdf -> json`), while images support `hocr` and `alto`.
        const pdfBytes = ocrEnPdfBytes ?? (await buildTextPdf(['OCR JSON structured target verification']));
        const jsonStr = await runOcrTarget({ bytes: pdfBytes, mime: 'application/pdf', filename: 'ocr-source.pdf' }, 'json');
        const parsedJson = JSON.parse(jsonStr) as Record<string, unknown>;
        assertCond(parsedJson && typeof parsedJson === 'object', 'OCR JSON did not parse as object');

        const imgInput = { bytes: ocrEnFixture.bytes, mime: ocrEnMime, filename: ocrEnFixture.filename };
        const hocrStr = await runOcrTarget(imgInput, 'hocr');
        assertCond(hocrStr.includes('ocr_page') && hocrStr.includes('ocrx_word'), 'hOCR missing ocr_page / ocrx_word markup');

        const altoStr = await runOcrTarget(imgInput, 'alto');
        assertCond(/<alto\b/i.test(altoStr) && /<String\b/i.test(altoStr), 'ALTO missing <alto> / <String> markup');

        return { httpStatus: 200, validation: `json=${jsonStr.length}B, hocr=${hocrStr.length}B, alto=${altoStr.length}B` };
      })
    );

    cases.push(
      await runCase(ctx, 'convert-deep', 'ocr-invalid-language', 'Invalid ocrLanguage fails closed with HTTP 400', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(ocrEnFixture.bytes, ocrEnMime), ocrEnFixture.filename);
        form.set('targetFormat', 'pdf');
        form.set('options', JSON.stringify({ ocrEnabled: true, ocrLanguage: 'not_a_real_lang_999' }));
        const res = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', form, { auth: true }));
        assertCond(res.status === 400, `Expected 400 for invalid ocrLanguage, got HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        return { httpStatus: res.status, validation: '400 invalid ocrLanguage' };
      })
    );

    // 6. PDF/A (pdfa-1b, pdfa-2b, pdfa-3b)
    const sampleHtml = Buffer.from(
      '<!doctype html><html><head><meta charset="utf-8"><title>PDF/A QA</title></head><body><h1>FileFairy PDF/A Test</h1><p>Archival conformance verification.</p></body></html>',
      'utf8'
    );
    for (const [std, part, conf] of [
      ['pdfa-1b', '1', 'B'],
      ['pdfa-2b', '2', 'B'],
      ['pdfa-3b', '3', 'B'],
    ] as const) {
      cases.push(
        await runCase(ctx, 'convert-deep', `pdfa-${std}`, `HTML -> PDF with pdfStandard=${std} validated independently`, async () => {
          const form = new FormData();
          form.set('file', bufferToBlob(sampleHtml, 'text/html'), `archival-${std}.html`);
          form.set('targetFormat', 'pdf');
          form.set('options', JSON.stringify({ pdfStandard: std }));
          const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form, { auth: true }));
          assertCond(res.status === 200, `PDF/A ${std} failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
          const checked = validatePdfA(res.body, part, conf, ctx.strictTools);
          return {
            httpStatus: res.status,
            validation: `PDF/A-${checked.part}${checked.conformance} pages=${checked.pages} via ${checked.validator}`,
          };
        })
      );
    }

    // 7. customFonts via /api/v1/uploads + pdffonts check
    cases.push(
      await runCase(ctx, 'convert-deep', 'custom-fonts-embed', 'Upload custom TTF via /api/v1/uploads -> HTML->PDF embeds font (pdffonts)', async () => {
        const fontKey = await uploadViaTus(ctx, fontFixture.bytes, path.basename(fontFixture.filename), 'font/ttf');
        trackStorageCleanup(ctx, fontKey, `custom-font:${fontKey}`);

        const htmlWithFont = Buffer.from(
          '<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:"DejaVu Sans",sans-serif;font-size:20px;}</style></head><body><p>Custom Font Embedding QA 2026</p></body></html>',
          'utf8'
        );
        const form = new FormData();
        form.set('file', bufferToBlob(htmlWithFont, 'text/html'), 'custom-font.html');
        form.set('targetFormat', 'pdf');
        form.set('options', JSON.stringify({ customFonts: [{ storageKey: fontKey, filename: 'sans.ttf' }] }));

        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/v1/convert', form, { auth: true }));
        assertCond(res.status === 200, `customFonts convert failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const json = JSON.parse(res.body.toString('utf8')) as { downloadUrl?: string };
        assertCond(typeof json.downloadUrl === 'string', 'Missing downloadUrl');
        trackStorageCleanup(ctx, json.downloadUrl);

        const dl = await ctx.client.download(json.downloadUrl);
        assertCond(dl.status === 200, `Download customFonts PDF failed: HTTP ${dl.status}`);
        const fonts = validatePdfFonts(dl.body, ctx.strictTools);
        const embedded = fonts.filter((f) => f.embedded);
        assertCond(embedded.length > 0, `Expected embedded font in output PDF, pdffonts returned: ${JSON.stringify(fonts)}`);
        const hasDejaVu = embedded.some((f) => /dejavu/i.test(f.name));
        return {
          httpStatus: res.status,
          validation: `embedded=${embedded.map((f) => f.name).join(', ')} (dejavu=${hasDejaVu})`,
        };
      })
    );

    // 8. Encrypted PDF password handling (refusal without password, success with valid password)
    cases.push(
      await runCase(ctx, 'convert-deep', 'encrypted-pdf-password', 'Encrypted PDF refused without password (4xx) and converts to txt with password', async () => {
        let encryptedBytes: Buffer;
        try {
          encryptedBytes = resolveSampleBytes(ctx, 'encrypted-user-pw-pdf').bytes;
        } catch {
          const plain = buildTextPdf(['ENCRYPTED_QA_PAYLOAD_2026']);
          encryptedBytes = buildEncryptedPdfWithQpdf(plain, ENCRYPTED_PDF_PASSWORD, ENCRYPTED_PDF_OWNER, ctx.strictTools);
        }

        const noPwForm = new FormData();
        noPwForm.set('file', bufferToBlob(encryptedBytes, 'application/pdf'), 'encrypted-user-pw.pdf');
        noPwForm.set('targetFormat', 'txt');
        const refused = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', noPwForm, { auth: true }));
        assertCond(
          refused.status >= 400 && refused.status < 500,
          `Expected 4xx refusal without password, got HTTP ${refused.status}`
        );

        const withPwForm = new FormData();
        withPwForm.set('file', bufferToBlob(encryptedBytes, 'application/pdf'), 'encrypted-user-pw.pdf');
        withPwForm.set('targetFormat', 'txt');
        withPwForm.set('options', JSON.stringify({ password: ENCRYPTED_PDF_PASSWORD }));
        const ok = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/v1/convert?raw=true', withPwForm, { auth: true }));
        assertCond(ok.status === 200, `Encrypted PDF with valid password failed: HTTP ${ok.status} (${bodySnippet(ok, ctx.apiKey)})`);
        const extracted = ok.body.toString('utf8').trim();
        assertCond(extracted.length > 0, 'Encrypted PDF -> txt returned empty text');
        return { httpStatus: ok.status, validation: `withoutPw=${refused.status}, withPw=200, chars=${extracted.length}` };
      })
    );

    // 9. POST /api/fetch-url (public URL fetch)
    cases.push(
      await runCase(ctx, 'convert-deep', 'fetch-url-public', 'POST /api/fetch-url fetches public URL cleanly', async () => {
        const res = await governedCall(ctx, 0, () =>
          ctx.client.requestRaw({
            method: 'POST',
            path: '/api/fetch-url',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com/' }),
          })
        );
        assertCond(res.status === 200, `POST /api/fetch-url failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const html = res.body.toString('utf8');
        assertCond(/example domain/i.test(html), `Unexpected /api/fetch-url body (${res.body.length}B)`);
        return { httpStatus: res.status, validation: `fetched ${res.body.length}B from example.com` };
      })
    );

    // 10. POST /api/storage/bundle (ZIP of 2 owned outputs)
    cases.push(
      await runCase(ctx, 'convert-deep', 'storage-bundle-zip', 'POST /api/storage/bundle streams verified ZIP of 2 owned outputs', async () => {
        const keys: Array<{ key: string; name: string }> = [];
        for (const idx of [1, 2]) {
          const form = new FormData();
          form.set('file', bufferToBlob(Buffer.from(`col\nval_${idx}\n`), 'text/csv'), `bundle_${idx}.csv`);
          form.set('targetFormat', 'json');
          const conv = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/v1/convert', form, { auth: true }));
          assertCond(conv.status === 200, `Prep convert #${idx} failed: HTTP ${conv.status}`);
          const parsed = JSON.parse(conv.body.toString('utf8')) as { downloadUrl?: string };
          assertCond(typeof parsed.downloadUrl === 'string', `Prep convert #${idx} missing downloadUrl`);
          trackStorageCleanup(ctx, parsed.downloadUrl);
          keys.push({ key: extractStorageKey(parsed.downloadUrl), name: `bundle_${idx}.json` });
        }

        const bundle = await governedCall(ctx, 0, () =>
          ctx.client.requestRaw({
            method: 'POST',
            path: '/api/storage/bundle',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ files: keys, archiveName: `qa-bundle-${ctx.runId}.zip` }),
          })
        );
        assertCond(bundle.status === 200, `POST /api/storage/bundle failed: HTTP ${bundle.status} (${bodySnippet(bundle, ctx.apiKey)})`);
        const zip = validateZip(bundle.body, ctx.strictTools);
        assertCond(
          zip.entries.includes('bundle_1.json') && zip.entries.includes('bundle_2.json'),
          `Bundle ZIP missing entries: ${zip.entries.join(', ')}`
        );
        return { httpStatus: bundle.status, validation: `zip entries=${zip.entries.join(',')}` };
      })
    );

    // 11. POST /api/storage/multipart (initiate -> chunk -> complete -> discard)
    cases.push(
      await runCase(ctx, 'convert-deep', 'storage-multipart-lifecycle', 'POST /api/storage/multipart initiate -> chunk -> complete -> discard', async () => {
        const payload = Buffer.from(`FileFairy multipart QA ${ctx.runId}\n`, 'utf8');
        const init = await ctx.client.requestJson<{ success?: boolean; uploadId?: string; key?: string }>({
          method: 'POST',
          path: '/api/storage/multipart?action=initiate',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filename: 'qa-mp.txt', mimeType: 'text/plain', totalSize: payload.length }),
        });
        assertCond(init.status === 200 && init.json?.uploadId, `multipart initiate failed: HTTP ${init.status} (${bodySnippet(init, ctx.apiKey)})`);
        const uploadId = init.json.uploadId;
        let completedKey: string | null = null;
        ctx.trackCleanup(`multipart:${uploadId}`, async () => {
          if (completedKey) {
            await ctx.client.requestRaw({
              method: 'POST',
              path: '/api/storage/multipart?action=discard',
              auth: true,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ key: completedKey }),
            });
          } else {
            await ctx.client.requestRaw({
              method: 'POST',
              path: '/api/storage/multipart?action=abort',
              auth: true,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ uploadId }),
            });
          }
        });

        const chunk = await ctx.client.requestJson<{ success?: boolean; etag?: string; partNumber?: number }>({
          method: 'POST',
          path: '/api/storage/multipart?action=chunk',
          auth: true,
          headers: {
            'x-upload-id': uploadId,
            'x-part-number': '1',
            'content-length': String(payload.length),
            'content-type': 'application/octet-stream',
          },
          body: payload,
        });
        assertCond(chunk.status === 200 && chunk.json?.etag, `multipart chunk failed: HTTP ${chunk.status} (${bodySnippet(chunk, ctx.apiKey)})`);

        const complete = await ctx.client.requestJson<{ success?: boolean; key?: string }>({
          method: 'POST',
          path: '/api/storage/multipart?action=complete',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uploadId, parts: [{ partNumber: 1, etag: chunk.json.etag }] }),
        });
        assertCond(complete.status === 200 && complete.json?.key, `multipart complete failed: HTTP ${complete.status} (${bodySnippet(complete, ctx.apiKey)})`);
        completedKey = complete.json.key;

        const discard = await ctx.client.requestJson<{ success?: boolean }>({
          method: 'POST',
          path: '/api/storage/multipart?action=discard',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: completedKey }),
        });
        assertCond(discard.status === 200 && discard.json?.success === true, `multipart discard failed: HTTP ${discard.status}`);
        completedKey = null; // already discarded
        return { httpStatus: 200, validation: 'initiate->chunk->complete->discard ok' };
      })
    );
  } finally {
    cleanupErrors = await registry.runAll(ctx.apiKey, ctx.log);
  }

  return buildSuiteSummary('convert-deep', startedAt, startedMs, cases, cleanupErrors);
}
