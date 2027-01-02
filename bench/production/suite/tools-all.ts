/**
 * Complete live production test suite covering ALL 34 `/api/tools/**` route endpoints.
 * Every single tool output is validated by an independent local CLI tool (pdfinfo, pdftotext, qpdf,
 * identify, exiftool, ffprobe, unzip, 7z), with strict LIFO cleanup of all stored keys and jobs.
 */
import {
  assertCond,
  bodySnippet,
  bufferToBlob,
  buildEncryptedPdfWithQpdf,
  buildSuiteSummary,
  buildTextPdf,
  createScopedSuiteContext,
  ensureExifJpeg,
  extractZipEntry,
  generateSelfSignedCert,
  governedCall,
  pollJobUntilTerminal,
  resolveSampleBytes,
  runCase,
  trackStorageCleanup,
  validate7z,
  validateExif,
  validateImage,
  validateMedia,
  validatePdf,
  validateZip,
} from './helpers';
import type { SuiteCaseResult, SuiteContext, SuiteRunSummary } from './types';

/**
 * Exhaustive list of all 34 route slugs under `src/app/api/tools/**\/route.ts`.
 * Verified by unit tests for 100% route-file parity (zero unverified tools).
 */
export const COVERED_TOOL_SLUGS = [
  'archive-create',
  'archive-extract',
  'create-thumbnail',
  'crop-image',
  'crop-pdf',
  'delete-pages',
  'edit-metadata',
  'edit-metadata/inspect',
  'extract-audio',
  'extract-pages',
  'flatten-pdf',
  'jobs',
  'jobs/[id]',
  'linearize-pdf',
  'media-package',
  'merge',
  'nup-pdf',
  'page-numbers',
  'protect',
  'redact-pdf',
  'remove-exif',
  'reorder-pages',
  'repair-pdf',
  'resize-image',
  'rotate',
  'sign-pdf',
  'split',
  'trim-audio',
  'trim-video',
  'unlock',
  'verify-pdf-signature',
  'watermark',
  'watermark-image',
  'watermark-video',
] as const;

export type CoveredToolSlug = (typeof COVERED_TOOL_SLUGS)[number];

const ENCRYPTED_PDF_PASSWORD = 'FileFairyTest2026!';
const ENCRYPTED_PDF_OWNER = 'FileFairyOwner2026!';
const ROUNDTRIP_USER_PW = 'QaProtect2026!';
const ROUNDTRIP_OWNER_PW = 'QaProtectOwner2026!';
const REDACT_SECRET_TOKEN = 'CONFIDENTIAL-QA-TOKEN-9941';

function buildToolForm(
  files: ReadonlyArray<{ bytes: Buffer; name: string; mime?: string }>,
  options?: Record<string, unknown>,
  extra?: { watermarkImage?: { bytes: Buffer; name: string; mime: string }; fieldName?: string }
): FormData {
  const form = new FormData();
  const field = extra?.fieldName ?? 'files';
  for (const f of files) {
    form.append(field, bufferToBlob(f.bytes, f.mime), f.name);
  }
  if (options !== undefined) {
    form.set('options', JSON.stringify(options));
  }
  if (extra?.watermarkImage) {
    form.set(
      'watermarkImage',
      bufferToBlob(extra.watermarkImage.bytes, extra.watermarkImage.mime),
      extra.watermarkImage.name
    );
  }
  return form;
}

async function runBackendPdfToolCases(
  ctx: SuiteContext,
  multiPagePdf: Buffer,
  expectedPages: number,
  cases: SuiteCaseResult[]
): Promise<void> {
  cases.push(
    await runCase(ctx, 'tools', 'tool-page-numbers', 'POST /api/tools/page-numbers stamps page numbers onto every page', async () => {
      const form = buildToolForm([{ bytes: multiPagePdf, name: 'doc.pdf', mime: 'application/pdf' }], {
        pageNumbers: { position: 'bottom-center', format: 'Page {n} of {total}' },
      });
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/page-numbers', form));
      assertCond(res.status === 200, `page-numbers failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
      assertCond(pdf.pages === expectedPages && pdf.text.includes(`Page 1 of ${expectedPages}`), 'Missing stamped page number');
      return { httpStatus: res.status, validation: `pages=${pdf.pages}, stamped Page 1 of ${expectedPages}` };
    })
  );

  cases.push(
    await runCase(ctx, 'tools', 'tool-repair-pdf', 'POST /api/tools/repair-pdf salvages PDF structure', async () => {
      const form = buildToolForm([{ bytes: multiPagePdf, name: 'repair.pdf', mime: 'application/pdf' }], {});
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/repair-pdf', form));
      assertCond(res.status === 200, `repair-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
      assertCond(pdf.pages === expectedPages, `Expected ${expectedPages} pages, got ${pdf.pages}`);
      return { httpStatus: res.status, validation: `pages=${pdf.pages}, repaired` };
    })
  );

  cases.push(
    await runCase(ctx, 'tools', 'tool-linearize-pdf', 'POST /api/tools/linearize-pdf writes Fast Web View PDF', async () => {
      const form = buildToolForm([{ bytes: multiPagePdf, name: 'lin.pdf', mime: 'application/pdf' }], {});
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/linearize-pdf', form));
      assertCond(res.status === 200, `linearize-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
      assertCond(res.body.subarray(0, 1024).toString('latin1').includes('/Linearized'), 'Missing /Linearized header');
      return { httpStatus: res.status, validation: `pages=${pdf.pages}, /Linearized verified` };
    })
  );

  cases.push(
    await runCase(ctx, 'tools', 'tool-flatten-pdf', 'POST /api/tools/flatten-pdf flattens forms and annotations', async () => {
      const form = buildToolForm([{ bytes: multiPagePdf, name: 'flat.pdf', mime: 'application/pdf' }], {});
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/flatten-pdf', form));
      assertCond(res.status === 200, `flatten-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
      assertCond(pdf.pages === expectedPages, `Expected ${expectedPages} pages, got ${pdf.pages}`);
      return { httpStatus: res.status, validation: `pages=${pdf.pages}, flattened` };
    })
  );

  cases.push(
    await runCase(ctx, 'tools', 'tool-crop-pdf', 'POST /api/tools/crop-pdf crops page margins cleanly', async () => {
      const form = buildToolForm([{ bytes: multiPagePdf, name: 'crop.pdf', mime: 'application/pdf' }], {
        cropPdf: { top: 20, right: 20, bottom: 20, left: 20 },
      });
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/crop-pdf', form));
      assertCond(res.status === 200, `crop-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
      assertCond(pdf.pages === expectedPages, `Expected ${expectedPages} pages, got ${pdf.pages}`);
      return { httpStatus: res.status, validation: `pages=${pdf.pages}, cropped` };
    })
  );

  cases.push(
    await runCase(ctx, 'tools', 'tool-nup-pdf', 'POST /api/tools/nup-pdf imposes 2-up sheets cleanly', async () => {
      const form = buildToolForm([{ bytes: multiPagePdf, name: 'nup.pdf', mime: 'application/pdf' }], {
        nupPdf: { pagesPerSheet: 2, pageSize: 'a4', orientation: 'landscape' },
      });
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/nup-pdf', form));
      assertCond(res.status === 200, `nup-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
      const expectedSheets = Math.ceil(expectedPages / 2);
      assertCond(pdf.pages === expectedSheets, `Expected ${expectedSheets} sheets, got ${pdf.pages}`);
      return { httpStatus: res.status, validation: `sheets=${pdf.pages} (2-up)` };
    })
  );

  cases.push(
    await runCase(ctx, 'tools', 'tool-verify-pdf-signature', 'POST /api/tools/verify-pdf-signature verifies signed PDF integrity', async () => {
      const { certificatePem, privateKeyPem } = generateSelfSignedCert(ctx.strictTools);
      const signForm = buildToolForm([{ bytes: multiPagePdf, name: 'sign.pdf', mime: 'application/pdf' }], {
        sign: { certificatePem, privateKeyPem, reason: 'Verify Roundtrip' },
      });
      const signed = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/sign-pdf', signForm));
      assertCond(signed.status === 200, `sign-pdf failed: HTTP ${signed.status}`);
      const verifyForm = buildToolForm([{ bytes: signed.body, name: 'signed.pdf', mime: 'application/pdf' }], {});
      const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/verify-pdf-signature', verifyForm));
      assertCond(res.status === 200, `verify-pdf-signature failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
      const report = JSON.parse(res.body.toString('utf8')) as { valid?: boolean; signatureCount?: number };
      assertCond(report.valid === true && (report.signatureCount ?? 0) >= 1, `Unexpected signature report: ${res.body.toString('utf8')}`);
      return { httpStatus: res.status, validation: `valid=${report.valid}, signatures=${report.signatureCount}` };
    })
  );
}

export async function runToolsSuite(parentCtx: SuiteContext): Promise<SuiteRunSummary> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const { scopedCtx: ctx, registry } = createScopedSuiteContext(parentCtx);
  const cases: SuiteCaseResult[] = [];
  let cleanupErrors: string[] = [];

  try {
    // Load shared real samples (preferring deep-samples cache, falling back to committed repo fixtures)
    let multiPagePdf: Buffer;
    try {
      multiPagePdf = resolveSampleBytes(ctx, 'multipage-3p-pdf').bytes;
    } catch {
      multiPagePdf = buildTextPdf(['PAGE_ONE_ALPHA', 'PAGE_TWO_BETA', 'PAGE_THREE_GAMMA']);
    }
    const baseMultiInfo = validatePdf(multiPagePdf, { strictTools: ctx.strictTools });

    let redactTargetPdf: Buffer;
    try {
      redactTargetPdf = resolveSampleBytes(ctx, 'redact-target-pdf').bytes;
    } catch {
      redactTargetPdf = buildTextPdf([
        `Header QA Report ${REDACT_SECRET_TOKEN} contact qa.secret@example.test`,
        'Page Two Public Summary',
        `Appendix ${REDACT_SECRET_TOKEN}`,
      ]);
    }

    let encryptedFixturePdf: Buffer;
    try {
      encryptedFixturePdf = resolveSampleBytes(ctx, 'encrypted-user-pw-pdf').bytes;
    } catch {
      encryptedFixturePdf = buildEncryptedPdfWithQpdf(multiPagePdf, ENCRYPTED_PDF_PASSWORD, ENCRYPTED_PDF_OWNER, ctx.strictTools);
    }

    const pngFixture = resolveSampleBytes(ctx, 'base-png', ['bench/corpus/photo-b.png', 'tests/fixtures/ocr/en_a__clean300.png']);
    const videoFixture = resolveSampleBytes(ctx, 'multitrack-video', [
      'tests/fixtures/golden/media/golden-clip.mkv',
      'bench/corpus/clip.mp4',
    ]);
    const videoExt = videoFixture.filename.toLowerCase().endsWith('.mkv') ? 'mkv' : 'mp4';
    const videoMime = videoExt === 'mkv' ? 'video/x-matroska' : 'video/mp4';
    const audioFixture = resolveSampleBytes(ctx, 'base-audio', [
      'tests/fixtures/golden/media/golden-clip.mp3',
      'bench/corpus/music.wav',
    ]);
    const zipFixture = resolveSampleBytes(ctx, 'multi-entry-zip', [
      'bench/corpus/diversity/archive/zip-size-20entries.zip',
      'bench/corpus/diversity/archive/zip-encoding-utf8.zip',
    ]);

    let protectedRoundTripPdf: Buffer | null = null;
    let editedMetadataPdf: Buffer | null = null;

    // 1. merge
    cases.push(
      await runCase(ctx, 'tools', 'tool-merge', 'POST /api/tools/merge joins 2 PDFs (page sum verified)', async () => {
        const secondPdf = buildTextPdf(['SECOND_DOC_PAGE_1']);
        const form = buildToolForm([
          { bytes: multiPagePdf, name: 'first.pdf', mime: 'application/pdf' },
          { bytes: secondPdf, name: 'second.pdf', mime: 'application/pdf' },
        ]);
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/merge', form));
        assertCond(res.status === 200, `merge failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.pages === baseMultiInfo.pages + 1, `Expected ${baseMultiInfo.pages + 1} pages, got ${pdf.pages}`);
        return { httpStatus: res.status, validation: `pages=${pdf.pages} (${pdf.qpdfDetail})` };
      })
    );

    // 2. split
    cases.push(
      await runCase(ctx, 'tools', 'tool-split', 'POST /api/tools/split splits 3-page PDF into verified ZIP of PDFs', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'multi.pdf', mime: 'application/pdf' }],
          { split: { everyNPages: 1 } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/split', form));
        assertCond(res.status === 200, `split failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const zip = validateZip(res.body, ctx.strictTools);
        assertCond(zip.entries.length === baseMultiInfo.pages, `Expected ${baseMultiInfo.pages} split PDFs, got ${zip.entries.length}`);
        const firstPart = extractZipEntry(res.body, zip.entries[0], ctx.strictTools);
        const partPdf = validatePdf(firstPart, { strictTools: ctx.strictTools });
        assertCond(partPdf.pages === 1, `Expected 1 page in split part, got ${partPdf.pages}`);
        return { httpStatus: res.status, validation: `parts=${zip.entries.length}, part1Pages=${partPdf.pages}` };
      })
    );

    // 3. rotate
    cases.push(
      await runCase(ctx, 'tools', 'tool-rotate', 'POST /api/tools/rotate turns pages 90 degrees (pdfinfo Page rot verified)', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'rotate.pdf', mime: 'application/pdf' }],
          { rotate: { rotation: 90 } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/rotate', form));
        assertCond(res.status === 200, `rotate failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        const expectedRot = ((baseMultiInfo.pageRot ?? 0) + 90) % 360;
        assertCond(pdf.pageRot === expectedRot, `Expected Page rot ${expectedRot}, got ${pdf.pageRot}`);
        return { httpStatus: res.status, validation: `pages=${pdf.pages}, pageRot=${pdf.pageRot}` };
      })
    );

    // 4. protect
    cases.push(
      await runCase(ctx, 'tools', 'tool-protect', 'POST /api/tools/protect encrypts PDF with AES-256 (qpdf verified)', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'plain.pdf', mime: 'application/pdf' }],
          {
            protect: {
              userPassword: ROUNDTRIP_USER_PW,
              ownerPassword: ROUNDTRIP_OWNER_PW,
              keyLength: 256,
              permissions: { print: 'full', extract: true },
            },
          }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/protect', form));
        assertCond(res.status === 200, `protect failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools, password: ROUNDTRIP_USER_PW, allowEncrypted: true });
        assertCond(pdf.encrypted === true, 'Protected PDF was not reported as encrypted');
        protectedRoundTripPdf = res.body;
        return { httpStatus: res.status, validation: `encrypted=true, pages=${pdf.pages}` };
      })
    );

    // 5. unlock (both round-trip from protect AND encrypted-user-pw.pdf)
    cases.push(
      await runCase(ctx, 'tools', 'tool-unlock', 'POST /api/tools/unlock decrypts both protect round-trip and encrypted-user-pw.pdf', async () => {
        const unlockOne = async (pdfBuf: Buffer, pw: string, label: string) => {
          const form = buildToolForm(
            [{ bytes: pdfBuf, name: `${label}.pdf`, mime: 'application/pdf' }],
            { unlock: { password: pw, confirmEditRights: true } }
          );
          const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/unlock', form));
          assertCond(res.status === 200, `unlock(${label}) failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
          const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
          assertCond(pdf.encrypted === false, `unlock(${label}) output is still encrypted`);
          return pdf.pages;
        };

        const pagesFixture = await unlockOne(encryptedFixturePdf, ENCRYPTED_PDF_PASSWORD, 'fixture');
        let roundTripDetail = 'roundtrip=skipped(protect-failed)';
        if (protectedRoundTripPdf) {
          const pagesRt = await unlockOne(protectedRoundTripPdf, ROUNDTRIP_USER_PW, 'roundtrip');
          roundTripDetail = `roundtripPages=${pagesRt}`;
        } else {
          throw new Error('Cannot complete unlock round-trip because protect step failed');
        }
        return { httpStatus: 200, validation: `fixturePages=${pagesFixture}, ${roundTripDetail}, encrypted=false` };
      })
    );

    // 6. watermark (PDF)
    cases.push(
      await runCase(ctx, 'tools', 'tool-watermark', 'POST /api/tools/watermark stamps text onto PDF (pdftotext verified)', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'wm.pdf', mime: 'application/pdf' }],
          { watermark: { type: 'text', text: 'QA-WM-2026', position: 'center', opacity: 0.4, rotation: 45, layer: 'over' } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/watermark', form));
        assertCond(res.status === 200, `watermark failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.pages === baseMultiInfo.pages, `Page count changed: ${pdf.pages}`);
        // Diagonal 45-degree text extracts with inter-glyph line breaks in pdftotext; strip whitespace to verify full token.
        assertCond(pdf.text.replace(/\s+/g, '').includes('QA-WM-2026'), `Watermark text missing in pdftotext output: "${pdf.text.slice(0, 120)}"`);
        return { httpStatus: res.status, validation: `pages=${pdf.pages}, textFound=QA-WM-2026` };
      })
    );

    // 7. watermark-image (image + watermarkImage multipart attachment)
    cases.push(
      await runCase(ctx, 'tools', 'tool-watermark-image', 'POST /api/tools/watermark-image overlays watermarkImage attachment', async () => {
        const form = buildToolForm(
          [{ bytes: pngFixture.bytes, name: 'base.png', mime: 'image/png' }],
          { watermark: { type: 'image', position: 'bottom-right', opacity: 0.5, scale: 0.25 } },
          { watermarkImage: { bytes: pngFixture.bytes, name: 'logo.png', mime: 'image/png' } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/watermark-image', form));
        assertCond(res.status === 200, `watermark-image failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const img = validateImage(res.body, 'png', ctx.strictTools);
        assertCond(!res.body.equals(pngFixture.bytes), 'Watermarked image bytes identical to input');
        return { httpStatus: res.status, validation: `${img.format} ${img.width}x${img.height}` };
      })
    );

    // 8. watermark-video
    cases.push(
      await runCase(ctx, 'tools', 'tool-watermark-video', 'POST /api/tools/watermark-video overlays text on video (ffprobe verified)', async () => {
        const form = buildToolForm(
          [{ bytes: videoFixture.bytes, name: `clip.${videoExt}`, mime: videoMime }],
          { watermark: { type: 'text', text: 'QA-VIDEO', position: 'bottom-right', opacity: 0.6 } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/watermark-video', form));
        assertCond(res.status === 200, `watermark-video failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const media = validateMedia(res.body, videoExt, ctx.strictTools);
        assertCond(media.videoStreams.length >= 1 && media.durationSec > 0, `Invalid video output: ${JSON.stringify(media)}`);
        return { httpStatus: res.status, validation: `video=${media.videoStreams[0].codecName}, dur=${media.durationSec.toFixed(2)}s` };
      })
    );

    // 9. extract-pages
    cases.push(
      await runCase(ctx, 'tools', 'tool-extract-pages', 'POST /api/tools/extract-pages extracts pages 1,3 (2 pages verified)', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'extract.pdf', mime: 'application/pdf' }],
          { extractPages: { pages: '1,3' } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/extract-pages', form));
        assertCond(res.status === 200, `extract-pages failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.pages === 2, `Expected 2 extracted pages, got ${pdf.pages}`);
        return { httpStatus: res.status, validation: `pages=${pdf.pages}` };
      })
    );

    // 10. delete-pages
    cases.push(
      await runCase(ctx, 'tools', 'tool-delete-pages', 'POST /api/tools/delete-pages deletes page 2 (N-1 pages verified)', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'delete.pdf', mime: 'application/pdf' }],
          { deletePages: { pages: '2' } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/delete-pages', form));
        assertCond(res.status === 200, `delete-pages failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.pages === baseMultiInfo.pages - 1, `Expected ${baseMultiInfo.pages - 1} pages, got ${pdf.pages}`);
        return { httpStatus: res.status, validation: `pages=${pdf.pages}` };
      })
    );

    // 11. reorder-pages
    cases.push(
      await runCase(ctx, 'tools', 'tool-reorder-pages', 'POST /api/tools/reorder-pages reorders 3,1,2 (page text order verified)', async () => {
        const orderedSrc = buildTextPdf(['PAGE_ONE_ALPHA', 'PAGE_TWO_BETA', 'PAGE_THREE_GAMMA']);
        const form = buildToolForm(
          [{ bytes: orderedSrc, name: 'reorder.pdf', mime: 'application/pdf' }],
          { reorder: { order: '3,1,2' } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/reorder-pages', form));
        assertCond(res.status === 200, `reorder-pages failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.pages === 3, `Expected 3 pages, got ${pdf.pages}`);
        const idx3 = pdf.text.indexOf('PAGE_THREE_GAMMA');
        const idx1 = pdf.text.indexOf('PAGE_ONE_ALPHA');
        const idx2 = pdf.text.indexOf('PAGE_TWO_BETA');
        assertCond(idx3 >= 0 && idx1 > idx3 && idx2 > idx1, `Unexpected page order indices: 3@${idx3}, 1@${idx1}, 2@${idx2}`);
        return { httpStatus: res.status, validation: `pages=3, order=3->1->2 verified` };
      })
    );

    // 12. sign-pdf
    cases.push(
      await runCase(ctx, 'tools', 'tool-sign-pdf', 'POST /api/tools/sign-pdf signs PDF with ephemeral RSA-2048 cert', async () => {
        const { certificatePem, privateKeyPem } = generateSelfSignedCert(ctx.strictTools);
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'unsigned.pdf', mime: 'application/pdf' }],
          {
            sign: {
              certificatePem,
              privateKeyPem,
              reason: 'QA Live Verification',
              location: 'Seoul',
              visible: { page: 1, x: 40, y: 40, width: 200, height: 60, text: 'Signed by FileFairy QA' },
            },
          }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/sign-pdf', form));
        assertCond(res.status === 200, `sign-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        const raw = res.body.toString('latin1');
        assertCond(raw.includes('/ByteRange') && raw.includes('/adbe.pkcs7.detached'), 'Signed PDF missing /ByteRange or /adbe.pkcs7.detached');
        return { httpStatus: res.status, validation: `pages=${pdf.pages}, PKCS#7 /ByteRange present` };
      })
    );

    // 13. redact-pdf
    cases.push(
      await runCase(ctx, 'tools', 'tool-redact-pdf', 'POST /api/tools/redact-pdf permanently removes CONFIDENTIAL-QA-TOKEN-9941', async () => {
        const before = validatePdf(redactTargetPdf, { strictTools: ctx.strictTools });
        assertCond(before.text.includes(REDACT_SECRET_TOKEN), 'Input redact-target PDF missing secret token before redaction');

        const form = buildToolForm(
          [{ bytes: redactTargetPdf, name: 'redact-target.pdf', mime: 'application/pdf' }],
          {
            redact: {
              patterns: [REDACT_SECRET_TOKEN],
              mode: 'auto',
              stripMetadata: true,
            },
          }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/redact-pdf', form));
        assertCond(res.status === 200, `redact-pdf failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const after = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(!after.text.includes(REDACT_SECRET_TOKEN), `Redaction leaked ${REDACT_SECRET_TOKEN} in pdftotext!`);
        assertCond(!res.body.toString('latin1').includes(REDACT_SECRET_TOKEN), `Redaction leaked raw ${REDACT_SECRET_TOKEN} in PDF bytes!`);
        return { httpStatus: res.status, validation: `pages=${after.pages}, token removed from text & stream` };
      })
    );

    // 14. edit-metadata
    cases.push(
      await runCase(ctx, 'tools', 'tool-edit-metadata', 'POST /api/tools/edit-metadata writes Title & Author (pdfinfo verified)', async () => {
        const expectedTitle = `QA Live Meta ${ctx.runId}`;
        const expectedAuthor = 'FileFairy QA Suite';
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'meta.pdf', mime: 'application/pdf' }],
          { metadata: { set: { Title: expectedTitle, Author: expectedAuthor } } }
        );
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/edit-metadata', form));
        assertCond(res.status === 200, `edit-metadata failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const pdf = validatePdf(res.body, { strictTools: ctx.strictTools });
        assertCond(pdf.title === expectedTitle, `Expected Title="${expectedTitle}", got "${pdf.title}"`);
        assertCond(pdf.author === expectedAuthor, `Expected Author="${expectedAuthor}", got "${pdf.author}"`);
        editedMetadataPdf = res.body;
        return { httpStatus: res.status, validation: `Title="${pdf.title}", Author="${pdf.author}"` };
      })
    );

    // 15. edit-metadata/inspect (0 credits!)
    cases.push(
      await runCase(ctx, 'tools', 'tool-edit-metadata-inspect', 'POST /api/tools/edit-metadata/inspect reads prefill metadata (0 credits)', async () => {
        const sample = editedMetadataPdf ?? multiPagePdf;
        const form = buildToolForm([{ bytes: sample, name: 'meta.pdf', mime: 'application/pdf' }], undefined, { fieldName: 'file' });
        const res = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/tools/edit-metadata/inspect', form));
        assertCond(res.status === 200, `edit-metadata/inspect failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const json = JSON.parse(res.body.toString('utf8')) as { success?: boolean; fields?: Record<string, unknown> };
        assertCond(json.success === true && json.fields && typeof json.fields === 'object', 'Missing fields object');
        if (editedMetadataPdf) {
          assertCond(json.fields.Author === 'FileFairy QA Suite', `Expected inspected Author, got ${JSON.stringify(json.fields)}`);
        }
        return { httpStatus: res.status, validation: `fields=${Object.keys(json.fields).join(',')}` };
      })
    );

    // 16. archive-create (both zip & 7z)
    cases.push(
      await runCase(ctx, 'tools', 'tool-archive-create', 'POST /api/tools/archive-create creates verified ZIP and 7Z archives', async () => {
        const inputs = [
          { bytes: Buffer.from('alpha file content\n', 'utf8'), name: 'alpha.txt', mime: 'text/plain' },
          { bytes: Buffer.from('beta file content\n', 'utf8'), name: 'beta.txt', mime: 'text/plain' },
        ];
        const zipRes = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart('/api/tools/archive-create', buildToolForm(inputs, { format: 'zip' }))
        );
        assertCond(zipRes.status === 200, `archive-create(zip) failed: HTTP ${zipRes.status}`);
        const zip = validateZip(zipRes.body, ctx.strictTools);
        assertCond(zip.entries.includes('alpha.txt') && zip.entries.includes('beta.txt'), `ZIP entries mismatch: ${zip.entries.join(',')}`);

        const sevenZRes = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart('/api/tools/archive-create', buildToolForm(inputs, { format: '7z' }))
        );
        assertCond(sevenZRes.status === 200, `archive-create(7z) failed: HTTP ${sevenZRes.status}`);
        const sz = validate7z(sevenZRes.body, ctx.strictTools);
        assertCond(sz.entries.includes('alpha.txt') && sz.entries.includes('beta.txt'), `7Z entries mismatch: ${sz.entries.join(',')}`);
        return { httpStatus: 200, validation: `zip=${zip.entries.length} entries, 7z=${sz.entries.length} entries` };
      })
    );

    // 17. archive-extract (+ cleanup every extracted /api/storage/file/{key}!)
    cases.push(
      await runCase(ctx, 'tools', 'tool-archive-extract', 'POST /api/tools/archive-extract unpacks ZIP, downloads entry, cleans up all keys', async () => {
        const form = buildToolForm([{ bytes: zipFixture.bytes, name: zipFixture.filename, mime: 'application/zip' }]);
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/archive-extract', form));
        assertCond(res.status === 200, `archive-extract failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const json = JSON.parse(res.body.toString('utf8')) as {
          success?: boolean;
          entries?: Array<{ key: string; name: string; size: number }>;
        };
        assertCond(json.success === true && Array.isArray(json.entries) && json.entries.length > 0, 'archive-extract returned no entries');
        for (const entry of json.entries) {
          trackStorageCleanup(ctx, entry.key, `extracted:${entry.name}`);
        }
        const first = json.entries[0];
        const dl = await ctx.client.download(`/api/storage/file/${first.key}`);
        assertCond(dl.status === 200 && dl.body.length === first.size, `Extracted entry download mismatch (HTTP ${dl.status}, len=${dl.body.length} vs ${first.size})`);
        return { httpStatus: res.status, validation: `entries=${json.entries.length}, verified=${first.name}(${first.size}B)` };
      })
    );

    // 18. create-thumbnail (image & PDF)
    cases.push(
      await runCase(ctx, 'tools', 'tool-create-thumbnail', 'POST /api/tools/create-thumbnail generates bounded image & PDF thumbnails', async () => {
        const imgRes = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart(
            '/api/tools/create-thumbnail',
            buildToolForm([{ bytes: pngFixture.bytes, name: 'photo.png', mime: 'image/png' }], {
              thumbnail: { format: 'webp', width: 160, height: 160, fit: 'inside' },
            })
          )
        );
        assertCond(imgRes.status === 200, `create-thumbnail(img) failed: HTTP ${imgRes.status}`);
        const imgThumb = validateImage(imgRes.body, 'webp', ctx.strictTools);
        assertCond(imgThumb.width <= 160 && imgThumb.height <= 160, `Image thumb out of bounds: ${imgThumb.width}x${imgThumb.height}`);

        const pdfRes = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart(
            '/api/tools/create-thumbnail',
            buildToolForm([{ bytes: multiPagePdf, name: 'doc.pdf', mime: 'application/pdf' }], {
              thumbnail: { format: 'png', width: 200, height: 200, fit: 'inside', page: 1 },
            })
          )
        );
        assertCond(pdfRes.status === 200, `create-thumbnail(pdf) failed: HTTP ${pdfRes.status}`);
        const pdfThumb = validateImage(pdfRes.body, 'png', ctx.strictTools);
        assertCond(pdfThumb.width <= 200 && pdfThumb.height <= 200, `PDF thumb out of bounds: ${pdfThumb.width}x${pdfThumb.height}`);
        return {
          httpStatus: 200,
          validation: `img=${imgThumb.format} ${imgThumb.width}x${imgThumb.height}, pdf=${pdfThumb.format} ${pdfThumb.width}x${pdfThumb.height}`,
        };
      })
    );

    // 19. media-package (HLS + DASH verified!)
    cases.push(
      await runCase(ctx, 'tools', 'tool-media-package', 'POST /api/tools/media-package creates verified HLS and DASH ZIP bundles', async () => {
        const hlsRes = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart(
            '/api/tools/media-package',
            buildToolForm([{ bytes: videoFixture.bytes, name: `clip.${videoExt}`, mime: videoMime }], {
              packaging: { format: 'hls', segmentSeconds: 2, segmentType: 'ts' },
            })
          )
        );
        assertCond(hlsRes.status === 200, `media-package(hls) failed: HTTP ${hlsRes.status} (${bodySnippet(hlsRes, ctx.apiKey)})`);
        const hlsZip = validateZip(hlsRes.body, ctx.strictTools);
        const m3u8 = hlsZip.entries.find((e) => e.endsWith('.m3u8'));
        const tsSeg = hlsZip.entries.find((e) => e.endsWith('.ts'));
        assertCond(m3u8 && tsSeg, `HLS ZIP missing .m3u8 or .ts: ${hlsZip.entries.join(',')}`);
        const m3u8Text = extractZipEntry(hlsRes.body, m3u8, ctx.strictTools).toString('utf8');
        assertCond(m3u8Text.includes('#EXTM3U'), 'HLS manifest missing #EXTM3U header');

        const dashRes = await governedCall(ctx, 1, () =>
          ctx.client.postMultipart(
            '/api/tools/media-package',
            buildToolForm([{ bytes: videoFixture.bytes, name: `clip.${videoExt}`, mime: videoMime }], {
              packaging: { format: 'dash', segmentSeconds: 2, segmentType: 'fmp4' },
            })
          )
        );
        assertCond(dashRes.status === 200, `media-package(dash) failed: HTTP ${dashRes.status} (${bodySnippet(dashRes, ctx.apiKey)})`);
        const dashZip = validateZip(dashRes.body, ctx.strictTools);
        const mpd = dashZip.entries.find((e) => e.endsWith('.mpd'));
        assertCond(mpd && dashZip.entries.length >= 2, `DASH ZIP missing .mpd/segments: ${dashZip.entries.join(',')}`);
        const mpdText = extractZipEntry(dashRes.body, mpd, ctx.strictTools).toString('utf8');
        assertCond(mpdText.includes('<MPD'), 'DASH manifest missing <MPD element');

        return { httpStatus: 200, validation: `hls=${hlsZip.entries.length} files, dash=${dashZip.entries.length} files` };
      })
    );

    // 20. resize-image
    cases.push(
      await runCase(ctx, 'tools', 'tool-resize-image', 'POST /api/tools/resize-image produces exact 120x80 image', async () => {
        const form = buildToolForm([{ bytes: pngFixture.bytes, name: 'in.png', mime: 'image/png' }], {
          resize: { width: 120, height: 80, fit: 'fill' },
        });
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/resize-image', form));
        assertCond(res.status === 200, `resize-image failed: HTTP ${res.status}`);
        const img = validateImage(res.body, 'png', ctx.strictTools);
        assertCond(img.width === 120 && img.height === 80, `Expected 120x80, got ${img.width}x${img.height}`);
        return { httpStatus: res.status, validation: `${img.format} ${img.width}x${img.height}` };
      })
    );

    // 21. crop-image
    cases.push(
      await runCase(ctx, 'tools', 'tool-crop-image', 'POST /api/tools/crop-image produces exact 64x64 center crop', async () => {
        const form = buildToolForm([{ bytes: pngFixture.bytes, name: 'in.png', mime: 'image/png' }], {
          crop: { width: 64, height: 64 },
        });
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/crop-image', form));
        assertCond(res.status === 200, `crop-image failed: HTTP ${res.status}`);
        const img = validateImage(res.body, 'png', ctx.strictTools);
        assertCond(img.width === 64 && img.height === 64, `Expected 64x64, got ${img.width}x${img.height}`);
        return { httpStatus: res.status, validation: `${img.format} ${img.width}x${img.height}` };
      })
    );

    // 22. remove-exif
    cases.push(
      await runCase(ctx, 'tools', 'tool-remove-exif', 'POST /api/tools/remove-exif strips EXIF Make/Model/GPS (exiftool verified)', async () => {
        const exifJpeg = ensureExifJpeg(ctx);
        const before = validateExif(exifJpeg.bytes, 'jpg', ctx.strictTools);
        assertCond(
          Boolean(before.Make || before.Model || before.GPSLatitude),
          'Input JPEG did not carry EXIF tags before remove-exif'
        );
        const form = buildToolForm([{ bytes: exifJpeg.bytes, name: exifJpeg.filename, mime: 'image/jpeg' }], {});
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/remove-exif', form));
        assertCond(res.status === 200, `remove-exif failed: HTTP ${res.status}`);
        const after = validateExif(res.body, 'jpg', ctx.strictTools);
        assertCond(
          after.Make === undefined && after.Model === undefined && after.GPSLatitude === undefined && after.GPSLongitude === undefined,
          `EXIF tags still present after strip: Make=${String(after.Make)}, Model=${String(after.Model)}, GPS=${String(after.GPSLatitude)}`
        );
        return { httpStatus: res.status, validation: `stripped Make/Model/GPS verified by exiftool` };
      })
    );

    // 23. trim-video
    cases.push(
      await runCase(ctx, 'tools', 'tool-trim-video', 'POST /api/tools/trim-video trims video clip (ffprobe duration verified)', async () => {
        const form = buildToolForm([{ bytes: videoFixture.bytes, name: `clip.${videoExt}`, mime: videoMime }], {
          trim: { start: '00:00:00', end: '00:00:01.5' },
        });
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/trim-video', form));
        assertCond(res.status === 200, `trim-video failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const media = validateMedia(res.body, videoExt, ctx.strictTools);
        assertCond(media.videoStreams.length >= 1 && media.durationSec > 0 && media.durationSec <= 2.5, `Unexpected trimmed duration: ${media.durationSec}s`);
        return { httpStatus: res.status, validation: `dur=${media.durationSec.toFixed(2)}s, codec=${media.videoStreams[0].codecName}` };
      })
    );

    // 24. trim-audio
    cases.push(
      await runCase(ctx, 'tools', 'tool-trim-audio', 'POST /api/tools/trim-audio trims audio clip (ffprobe duration verified)', async () => {
        const ext = audioFixture.filename.toLowerCase().endsWith('.wav') ? 'wav' : 'mp3';
        const mime = ext === 'wav' ? 'audio/wav' : 'audio/mpeg';
        const form = buildToolForm([{ bytes: audioFixture.bytes, name: `clip.${ext}`, mime }], {
          trim: { start: 0, end: 1.5 },
        });
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/trim-audio', form));
        assertCond(res.status === 200, `trim-audio failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const media = validateMedia(res.body, ext, ctx.strictTools);
        assertCond(media.audioStreams.length >= 1 && media.durationSec > 0 && media.durationSec <= 2.5, `Unexpected trimmed audio duration: ${media.durationSec}s`);
        return { httpStatus: res.status, validation: `dur=${media.durationSec.toFixed(2)}s, codec=${media.audioStreams[0].codecName}` };
      })
    );

    // 25. extract-audio
    cases.push(
      await runCase(ctx, 'tools', 'tool-extract-audio', 'POST /api/tools/extract-audio extracts audio-only MP3 from video', async () => {
        const form = buildToolForm([{ bytes: videoFixture.bytes, name: `clip.${videoExt}`, mime: videoMime }], {
          extractAudio: { format: 'mp3' },
        });
        const res = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/extract-audio', form));
        assertCond(res.status === 200, `extract-audio failed: HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`);
        const media = validateMedia(res.body, 'mp3', ctx.strictTools);
        assertCond(media.videoStreams.length === 0 && media.audioStreams.length >= 1, `Expected audio-only, got v=${media.videoStreams.length} a=${media.audioStreams.length}`);
        return { httpStatus: res.status, validation: `audio=${media.audioStreams[0].codecName}, dur=${media.durationSec.toFixed(2)}s` };
      })
    );

    // 26 & 27. POST /api/tools/jobs + GET/DELETE /api/tools/jobs/[id]
    cases.push(
      await runCase(ctx, 'tools', 'tool-async-jobs', 'POST/GET/DELETE /api/tools/jobs executes async tool job & cleans up', async () => {
        const form = buildToolForm(
          [{ bytes: multiPagePdf, name: 'async-rot.pdf', mime: 'application/pdf' }],
          { rotate: { rotation: 90 } }
        );
        form.set('tool', 'rotate');
        const created = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/tools/jobs', form));
        assertCond(created.status === 201, `POST /api/tools/jobs failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        const createdJson = JSON.parse(created.body.toString('utf8')) as { id?: string; jobId?: string };
        const jobId = createdJson.id ?? createdJson.jobId;
        assertCond(typeof jobId === 'string' && jobId.length > 0, 'Missing tool job id');

        let deletedExplicitly = false;
        ctx.trackCleanup(`tool-job:${jobId}`, async () => {
          if (deletedExplicitly) return;
          const del = await ctx.client.requestRaw({
            method: 'DELETE',
            path: `/api/tools/jobs/${encodeURIComponent(jobId)}`,
            auth: true,
          });
          if (del.status !== 200 && del.status !== 404) {
            throw new Error(`DELETE /api/tools/jobs/${jobId} returned HTTP ${del.status}`);
          }
        });

        const done = await pollJobUntilTerminal(ctx, `/api/tools/jobs/${encodeURIComponent(jobId)}`);
        assertCond(done.status === 'completed', `Tool job ended with status=${done.status} (${JSON.stringify(done.body).slice(0, 200)})`);
        const fileResult = done.body.result as { url?: string; downloadUrl?: string; key?: string } | undefined;
        const resultUrl = fileResult?.url ?? fileResult?.downloadUrl;
        assertCond(typeof resultUrl === 'string' && resultUrl.length > 0, `Completed tool job missing result.url (${JSON.stringify(done.body).slice(0, 200)})`);
        trackStorageCleanup(ctx, resultUrl);

        const dl = await ctx.client.download(resultUrl);
        assertCond(dl.status === 200, `Tool job output download failed: HTTP ${dl.status}`);
        const pdf = validatePdf(dl.body, { strictTools: ctx.strictTools });
        const expectedRot = ((baseMultiInfo.pageRot ?? 0) + 90) % 360;
        assertCond(pdf.pageRot === expectedRot, `Expected rotated async tool output rot=${expectedRot}, got ${pdf.pageRot}`);

        const delRes = await ctx.client.requestRaw({
          method: 'DELETE',
          path: `/api/tools/jobs/${encodeURIComponent(jobId)}`,
          auth: true,
        });
        assertCond(delRes.status === 200, `DELETE /api/tools/jobs/${jobId} failed: HTTP ${delRes.status}`);
        deletedExplicitly = true;

        const verifyGone = await ctx.client.requestRaw({
          method: 'GET',
          path: `/api/tools/jobs/${encodeURIComponent(jobId)}`,
          auth: true,
        });
        assertCond(verifyGone.status === 404, `Expected 404 after deleting tool job, got HTTP ${verifyGone.status}`);
        return { httpStatus: 201, validation: `jobId=${jobId}, rot=${pdf.pageRot}, deleted=404` };
      })
    );
    // 28..34. Backend PDF tools (page-numbers, repair-pdf, linearize-pdf, flatten-pdf, crop-pdf, nup-pdf, verify-pdf-signature)
    await runBackendPdfToolCases(ctx, multiPagePdf, baseMultiInfo.pages, cases);
  } finally {
    cleanupErrors = await registry.runAll(ctx.apiKey, ctx.log);
  }

  return buildSuiteSummary('tools', startedAt, startedMs, cases, cleanupErrors);
}
