/**
 * Live production v1 Platform & Capture suite:
 * - Website Capture (`POST /api/capture/jobs` -> pdf, png, jpg, gated by `capture.website.enabled`)
 * - Jobs & DAGs (`/api/v1/jobs`: single + tag filter + `/wait`, sequential `tasks`, fan-out+fan-in `graph` DAG,
 *   `ignore_error: true` branch resilience, `/retry`, per-node `/nodes/{nodeId}/cancel` & `/retry`, `DELETE`)
 * - Uploads: tus 1.0.0 (`OPTIONS`, `POST`, `HEAD`, 2x `PATCH`, `HEAD` -> job + `DELETE` abort + 412 wrong version)
 *   & Direct multipart (`POST /direct`, `PUT` part, `POST /complete` -> job + `DELETE` abort)
 * - Archive inspect (`POST /api/v1/archives/inspect`: normal ZIP + encrypted ZIP w/ & w/o password)
 * - Presets CRUD (`/api/v1/presets`) + convert with `presetId` + `DELETE` + 404 verify
 * - Storage Credentials + Watched Sources (`/api/v1/storage/credentials`, `/api/v1/watched-sources` w/ `enabled: false`)
 * - Signed URLs (`/api/v1/signed-urls`: CRUD + local HMAC-SHA256 + `MISS`/`HIT`/`304`/`HEAD`/tampered refusal)
 * - Sandbox Hashes (`/api/v1/sandbox/hashes`: POST -> GET -> DELETE)
 * - Webhooks & DLQ (`/api/v1/webhooks` w/ `paused: true`, SSRF 400, CRUD, rotate, test, deliveries, DLQ read-only)
 */
import crypto from 'node:crypto';
import {
  assertCond,
  bodySnippet,
  bufferToBlob,
  buildEncryptedZipWith7z,
  buildSuiteSummary,
  createScopedSuiteContext,
  governedCall,
  pollJobUntilTerminal,
  resolveSampleBytes,
  runCase,
  SkipCaseError,
  trackJobCleanup,
  trackStorageCleanup,
  validateImage,
  validatePdf,
} from './helpers';
import type { SuiteCaseResult, SuiteContext, SuiteRunSummary } from './types';

const ENCRYPTED_ZIP_PW = 'FileFairyZip2026!';

function extractGraphOutputDownloadUrls(body: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const collect = (val: unknown) => {
    if (typeof val === 'string' && val.startsWith('/api/storage/file/')) {
      urls.push(val);
    }
  };
  const result = body.result as Record<string, unknown> | undefined;
  if (result) {
    collect(result.downloadUrl);
    if (Array.isArray(result.downloadUrls)) result.downloadUrls.forEach(collect);
    if (Array.isArray(result.files)) {
      for (const f of result.files) {
        if (f && typeof f === 'object') collect((f as { downloadUrl?: unknown }).downloadUrl);
      }
    }
  }
  const nodes = body.nodes as Record<string, { outputs?: unknown[]; downloadUrls?: unknown[] }> | undefined;
  if (nodes && typeof nodes === 'object') {
    for (const node of Object.values(nodes)) {
      if (Array.isArray(node?.downloadUrls)) node.downloadUrls.forEach(collect);
    }
  }
  const tasks = body.tasks as Record<string, { result?: { files?: Array<{ url?: string; downloadUrl?: string }> } }> | undefined;
  if (tasks && typeof tasks === 'object') {
    for (const task of Object.values(tasks)) {
      for (const f of task?.result?.files ?? []) {
        collect(f.downloadUrl ?? f.url);
      }
    }
  }
  return [...new Set(urls)];
}

export async function runPlatformSuite(parentCtx: SuiteContext): Promise<SuiteRunSummary> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const { scopedCtx: ctx, registry } = createScopedSuiteContext(parentCtx);
  const cases: SuiteCaseResult[] = [];
  let cleanupErrors: string[] = [];
  const prefix = `qa-prod-test-${ctx.runId}-`;

  try {
    const pngFixture = resolveSampleBytes(ctx, 'base-png', ['bench/corpus/photo-b.png', 'tests/fixtures/ocr/en_a__clean300.png']);
    const zipFixture = resolveSampleBytes(ctx, 'multi-entry-zip', [
      'bench/corpus/diversity/archive/zip-size-20entries.zip',
      'bench/corpus/diversity/archive/zip-encoding-utf8.zip',
    ]);

    // Check capture feature gate from /api/formats
    let captureEnabled = true;
    const formatsRes = await ctx.client.requestJson<{ capture?: { website?: { enabled?: boolean } } }>({
      method: 'GET',
      path: '/api/formats',
      auth: false,
      timeoutMs: 25_000,
    });
    if (formatsRes.status === 200 && typeof formatsRes.json?.capture?.website?.enabled === 'boolean') {
      captureEnabled = formatsRes.json.capture.website.enabled;
    }

    // 1. Website Capture (pdf, png, jpg)
    for (const fmt of ['pdf', 'png', 'jpg'] as const) {
      cases.push(
        await runCase(ctx, 'platform', `capture-website-${fmt}`, `POST /api/capture/jobs captures https://example.com as ${fmt}`, async () => {
          if (!captureEnabled) {
            throw new SkipCaseError('capture.website.enabled is false on server');
          }
          const created = await governedCall(ctx, 2, () =>
            ctx.client.requestJson<{ jobId?: string }>({
              method: 'POST',
              path: '/api/capture/jobs',
              auth: true,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                url: 'https://example.com',
                targetFormat: fmt,
                options: { viewport: { width: 1024, height: 768 }, fullPage: false },
              }),
            })
          );
          assertCond(created.status === 201 && created.json?.jobId, `capture(${fmt}) failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
          const jobId = created.json.jobId;
          trackJobCleanup(ctx, jobId);

          const done = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
          assertCond(done.status === 'completed', `capture(${fmt}) job ended with status=${done.status}`);
          const urls = extractGraphOutputDownloadUrls(done.body);
          assertCond(urls.length > 0, `capture(${fmt}) completed without downloadUrl`);
          for (const u of urls) trackStorageCleanup(ctx, u);

          const dl = await ctx.client.download(urls[0]);
          assertCond(dl.status === 200, `capture(${fmt}) download failed: HTTP ${dl.status}`);
          if (fmt === 'pdf') {
            const pdf = validatePdf(dl.body, { strictTools: ctx.strictTools });
            assertCond(pdf.pages >= 1, 'Captured PDF has 0 pages');
            return { httpStatus: 201, validation: `PDF pages=${pdf.pages}, bytes=${dl.body.length}` };
          }
          const img = validateImage(dl.body, fmt, ctx.strictTools);
          assertCond(img.width >= 400 && img.height >= 300, `Captured ${fmt} unexpectedly small: ${img.width}x${img.height}`);
          return { httpStatus: 201, validation: `${img.format} ${img.width}x${img.height}` };
        })
      );
    }

    // 2. Single async job + tag filter + /wait?timeout=30 + DELETE verify
    cases.push(
      await runCase(ctx, 'platform', 'jobs-single-tag-wait-delete', 'POST /api/v1/jobs single + GET ?tag= + /wait?timeout=30 + DELETE', async () => {
        const tag = `${prefix}single`;
        const created = await governedCall(ctx, 1, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              filename: 'single.csv',
              targetFormat: 'json',
              inputBufferBase64: Buffer.from('k,v\nx,1\n', 'utf8').toString('base64'),
              tag,
            }),
          })
        );
        assertCond(created.status === 201 || created.status === 202, `POST /api/v1/jobs failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        const jobId = created.json?.jobId;
        assertCond(typeof jobId === 'string' && jobId.length > 0, 'Missing jobId');
        let deleted = false;
        ctx.trackCleanup(`job:${jobId}`, async () => {
          if (deleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/jobs/${encodeURIComponent(jobId)}`, auth: true });
        });

        const waited = await ctx.client.requestJson<Record<string, unknown>>({
          method: 'GET',
          path: `/api/v1/jobs/${encodeURIComponent(jobId)}/wait?timeout=30`,
          auth: true,
          timeoutMs: 45_000,
        });
        assertCond(waited.status === 200 || waited.status === 202, `/wait returned HTTP ${waited.status}`);
        const terminal =
          waited.status === 200 && waited.json?.status === 'completed'
            ? waited.json
            : (await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`)).body;
        assertCond(terminal.status === 'completed', `Job did not complete: status=${String(terminal.status)}`);

        const urls = extractGraphOutputDownloadUrls(terminal);
        for (const u of urls) trackStorageCleanup(ctx, u);
        if (urls.length > 0) {
          const dl = await ctx.client.download(urls[0]);
          assertCond(dl.status === 200 && Array.isArray(JSON.parse(dl.body.toString('utf8'))), 'Job output JSON invalid');
        }

        const list = await ctx.client.requestJson<{ jobs?: Array<{ jobId?: string; id?: string }> }>({
          method: 'GET',
          path: `/api/v1/jobs?tag=${encodeURIComponent(tag)}&limit=5`,
          auth: true,
        });
        assertCond(list.status === 200, `GET /api/v1/jobs?tag= failed: HTTP ${list.status}`);
        const found = (list.json?.jobs ?? []).some((j) => j.jobId === jobId || j.id === jobId);
        assertCond(found, `Created job ${jobId} not returned by GET /api/v1/jobs?tag=${tag}`);

        const delRes = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/jobs/${encodeURIComponent(jobId)}`, auth: true });
        assertCond(delRes.status === 200, `DELETE /api/v1/jobs/${jobId} failed: HTTP ${delRes.status}`);
        deleted = true;
        const afterDel = await ctx.client.requestRaw({ method: 'GET', path: `/api/v1/jobs/${encodeURIComponent(jobId)}`, auth: true });
        assertCond(afterDel.status === 404, `Expected 404 after job DELETE, got HTTP ${afterDel.status}`);
        return { httpStatus: created.status, validation: `jobId=${jobId}, wait=${waited.status}, tagFound=true, deleted=404` };
      })
    );

    // 3. Sequential tasks pipeline
    cases.push(
      await runCase(ctx, 'platform', 'jobs-sequential-tasks', 'POST /api/v1/jobs sequential tasks pipeline (PNG -> PDF -> thumbnail PNG)', async () => {
        const created = await governedCall(ctx, 2, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              filename: 'seq.png',
              inputBufferBase64: pngFixture.bytes.toString('base64'),
              tag: `${prefix}seq`,
              tasks: [
                { operation: 'convert', targetFormat: 'pdf' },
                { operation: 'thumbnail', targetFormat: 'png', options: { thumbnail: { width: 120, height: 120 } } },
              ],
            }),
          })
        );
        assertCond(created.status === 201 || created.status === 202, `Sequential tasks failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        const jobId = created.json?.jobId;
        assertCond(typeof jobId === 'string', 'Missing sequential jobId');
        trackJobCleanup(ctx, jobId);

        const done = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(done.status === 'completed', `Sequential pipeline ended with status=${done.status}`);
        const urls = extractGraphOutputDownloadUrls(done.body);
        assertCond(urls.length > 0, 'Sequential pipeline missing output downloadUrl');
        for (const u of urls) trackStorageCleanup(ctx, u);

        const dl = await ctx.client.download(urls[0]);
        assertCond(dl.status === 200, `Download failed: HTTP ${dl.status}`);
        const img = validateImage(dl.body, 'png', ctx.strictTools);
        assertCond(img.width <= 120 && img.height <= 120, `Expected <=120x120 thumbnail, got ${img.width}x${img.height}`);
        return { httpStatus: created.status, validation: `${img.format} ${img.width}x${img.height}` };
      })
    );

    // 4. Multi-node graph DAG (fan-out + fan-in merge) + per-node cancel/retry 409 on terminal graph
    cases.push(
      await runCase(ctx, 'platform', 'jobs-graph-dag-and-node-controls', 'Multi-node graph DAG (fan-out + fan-in merge) & terminal node 409 guards', async () => {
        const b64Png = pngFixture.bytes.toString('base64');
        const created = await governedCall(ctx, 3, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tag: `${prefix}dag`,
              graph: {
                nodes: {
                  src: { id: 'src', op: 'import.base64', file: b64Png, filename: 'dag.png' },
                  pdf_a: { id: 'pdf_a', op: 'convert', input: 'src', targetFormat: 'pdf' },
                  pdf_b: { id: 'pdf_b', op: 'convert', input: 'src', targetFormat: 'pdf' },
                  merged: { id: 'merged', op: 'merge', inputs: ['pdf_a', 'pdf_b'], targetFormat: 'pdf' },
                  out: { id: 'out', op: 'export.internal', input: 'merged' },
                },
              },
            }),
          })
        );
        assertCond(created.status === 201 || created.status === 202, `DAG submit failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        const jobId = created.json?.jobId;
        assertCond(typeof jobId === 'string', 'Missing DAG jobId');
        trackJobCleanup(ctx, jobId);

        const done = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(done.status === 'completed', `DAG ended with status=${done.status} (${JSON.stringify(done.body).slice(0, 200)})`);
        const urls = extractGraphOutputDownloadUrls(done.body);
        assertCond(urls.length > 0, 'DAG completed without output downloadUrl');
        for (const u of urls) trackStorageCleanup(ctx, u);

        const dl = await ctx.client.download(urls[0]);
        assertCond(dl.status === 200, `DAG download failed: HTTP ${dl.status}`);
        const pdf = validatePdf(dl.body, { strictTools: ctx.strictTools });
        assertCond(pdf.pages === 2, `Expected 2 merged pages from fan-out/fan-in DAG, got ${pdf.pages}`);

        // Per-node cancel & retry on terminal graph must return 409
        const cancelRes = await ctx.client.requestJson<{ code?: string }>({
          method: 'POST',
          path: `/api/v1/jobs/${encodeURIComponent(jobId)}/nodes/merged/cancel`,
          auth: true,
        });
        assertCond(cancelRes.status === 409, `Expected 409 for node cancel on terminal graph, got HTTP ${cancelRes.status}`);

        const retryNodeRes = await ctx.client.requestJson<{ code?: string }>({
          method: 'POST',
          path: `/api/v1/jobs/${encodeURIComponent(jobId)}/nodes/merged/retry`,
          auth: true,
        });
        assertCond(retryNodeRes.status === 409, `Expected 409 for node retry on terminal graph, got HTTP ${retryNodeRes.status}`);

        return {
          httpStatus: created.status,
          validation: `mergedPages=${pdf.pages}, nodeCancel=409(${cancelRes.json?.code}), nodeRetry=409(${retryNodeRes.json?.code})`,
        };
      })
    );

    // 5. ignore_error: true branch resilience
    cases.push(
      await runCase(ctx, 'platform', 'jobs-ignore-error-branch', 'Named-task DAG with ignore_error: true isolates failing branch while sibling completes', async () => {
        const created = await governedCall(ctx, 2, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tag: `${prefix}ignore-err`,
              tasks: {
                good_src: { operation: 'import/raw', file: 'a,b\n1,2\n', filename: 'good.csv' },
                bad_src: { operation: 'import/base64', file: Buffer.from('%PDF-1.4\ncorrupted-broken-xref').toString('base64'), filename: 'broken.pdf' },
                good_conv: { operation: 'convert', input: 'good_src', output_format: 'json' },
                bad_conv: { operation: 'convert', input: 'bad_src', output_format: 'png', ignore_error: true },
                good_out: { operation: 'export/url', input: 'good_conv' },
              },
            }),
          })
        );
        assertCond(created.status === 201 || created.status === 202, `ignore_error submit failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        const jobId = created.json?.jobId;
        assertCond(typeof jobId === 'string', 'Missing ignore_error jobId');
        trackJobCleanup(ctx, jobId);

        const done = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(done.status === 'completed', `Expected job to complete despite ignore_error branch, got status=${done.status}`);
        const urls = extractGraphOutputDownloadUrls(done.body);
        assertCond(urls.length > 0, 'Healthy sibling branch produced no output URL');
        for (const u of urls) trackStorageCleanup(ctx, u);

        const dl = await ctx.client.download(urls[0]);
        assertCond(dl.status === 200 && Array.isArray(JSON.parse(dl.body.toString('utf8'))), 'Healthy sibling output invalid');
        return { httpStatus: created.status, validation: `status=completed, siblingOutput=${dl.body.length}B` };
      })
    );

    // 6. POST /api/v1/jobs/{id}/retry on a failed job
    cases.push(
      await runCase(ctx, 'platform', 'jobs-retry-failed', 'POST /api/v1/jobs/{id}/retry retries a failed job with 202', async () => {
        const created = await governedCall(ctx, 1, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              filename: 'corrupt.pdf',
              targetFormat: 'png',
              inputBufferBase64: Buffer.from('%PDF-1.4\nnot-valid-pdf-objects-corrupt').toString('base64'),
              tag: `${prefix}retry`,
            }),
          })
        );
        assertCond(created.status === 201 || created.status === 202, `Failed-job setup returned HTTP ${created.status}: ${bodySnippet(created, ctx.apiKey)}`);
        const jobId = created.json?.jobId;
        assertCond(typeof jobId === 'string', 'Missing retry setup jobId');
        trackJobCleanup(ctx, jobId);

        const failed = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(failed.status === 'failed', `Expected corrupt PDF job to fail, got status=${failed.status}`);

        const retried = await governedCall(ctx, 1, () =>
          ctx.client.requestJson<{ jobId?: string; status?: string }>({
            method: 'POST',
            path: `/api/v1/jobs/${encodeURIComponent(jobId)}/retry`,
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        );
        assertCond(retried.status === 202 || retried.status === 201, `Expected 202 on job retry, got HTTP ${retried.status} (${bodySnippet(retried, ctx.apiKey)})`);
        const retryJobId = retried.json?.jobId;
        if (typeof retryJobId === 'string' && retryJobId !== jobId) {
          trackJobCleanup(ctx, retryJobId);
        }
        return { httpStatus: retried.status, validation: `orig=${jobId}, retryJobId=${retryJobId ?? jobId}` };
      })
    );

    // 7. Resumable Uploads: tus 1.0.0 (OPTIONS, wrong version 412, POST, HEAD, 2x PATCH, HEAD -> job convert + DELETE abort)
    cases.push(
      await runCase(ctx, 'platform', 'uploads-tus-lifecycle', 'tus 1.0.0 OPTIONS, 412 guard, 2-chunk PATCH -> job convert & DELETE abort', async () => {
        const opt = await ctx.client.requestRaw({ method: 'OPTIONS', path: '/api/v1/uploads', auth: false });
        assertCond(opt.status === 204 || opt.status === 200, `tus OPTIONS failed: HTTP ${opt.status}`);
        assertCond(opt.headers.get('tus-resumable') === '1.0.0', `Missing Tus-Resumable: 1.0.0 (got ${opt.headers.get('tus-resumable')})`);
        assertCond(Boolean(opt.headers.get('tus-extension')), 'Missing Tus-Extension header');

        const badVer = await ctx.client.requestRaw({
          method: 'POST',
          path: '/api/v1/uploads',
          auth: true,
          headers: { 'tus-resumable': '9.9.9', 'upload-length': '10' },
        });
        assertCond(badVer.status === 412, `Expected 412 for wrong Tus-Resumable, got HTTP ${badVer.status}`);

        // 2-chunk upload -> job convert
        const csvBytes = Buffer.from('item,count\napple,3\nbanana,7\n', 'utf8');
        const splitAt = Math.floor(csvBytes.length / 2);
        const chunk1 = csvBytes.subarray(0, splitAt);
        const chunk2 = csvBytes.subarray(splitAt);

        const created = await ctx.client.requestRaw({
          method: 'POST',
          path: '/api/v1/uploads',
          auth: true,
          headers: {
            'tus-resumable': '1.0.0',
            'upload-length': String(csvBytes.length),
            'upload-metadata': `filename ${Buffer.from('tus-sample.csv').toString('base64')},filetype ${Buffer.from('text/csv').toString('base64')}`,
          },
        });
        assertCond(created.status === 201, `tus POST failed: HTTP ${created.status}`);
        const loc = created.headers.get('location')!;
        assertCond(loc.startsWith('/api/v1/uploads/'), `Bad tus Location: ${loc}`);
        const uploadId = loc.split('/').pop()!;

        const head0 = await ctx.client.requestRaw({ method: 'HEAD', path: loc, auth: true, headers: { 'tus-resumable': '1.0.0' } });
        assertCond(head0.status === 200 && head0.headers.get('upload-offset') === '0', `HEAD offset 0 failed: ${head0.status}/${head0.headers.get('upload-offset')}`);

        const p1 = await ctx.client.requestRaw({
          method: 'PATCH',
          path: loc,
          auth: true,
          headers: {
            'tus-resumable': '1.0.0',
            'content-type': 'application/offset+octet-stream',
            'upload-offset': '0',
            'content-length': String(chunk1.length),
          },
          body: chunk1,
        });
        assertCond(p1.status === 204 && p1.headers.get('upload-offset') === String(chunk1.length), `PATCH #1 failed: ${p1.status}`);

        const p2 = await ctx.client.requestRaw({
          method: 'PATCH',
          path: loc,
          auth: true,
          headers: {
            'tus-resumable': '1.0.0',
            'content-type': 'application/offset+octet-stream',
            'upload-offset': String(chunk1.length),
            'content-length': String(chunk2.length),
          },
          body: chunk2,
        });
        assertCond(p2.status === 204 && p2.headers.get('upload-offset') === String(csvBytes.length), `PATCH #2 failed: ${p2.status}`);
        const tusKey = p2.headers.get('easyconvert-storage-key') ?? p2.headers.get('x-storage-key');
        if (tusKey) trackStorageCleanup(ctx, tusKey, `tus-input:${tusKey}`);

        const headFinal = await ctx.client.requestRaw({ method: 'HEAD', path: loc, auth: true, headers: { 'tus-resumable': '1.0.0' } });
        assertCond(headFinal.status === 200 && headFinal.headers.get('upload-offset') === String(csvBytes.length), 'Final HEAD offset mismatch');

        const job = await governedCall(ctx, 1, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ uploadId, filename: 'tus-sample.csv', targetFormat: 'json', tag: `${prefix}tus` }),
          })
        );
        assertCond(job.status === 201 || job.status === 202, `tus job submit failed: HTTP ${job.status} (${bodySnippet(job, ctx.apiKey)})`);
        const jobId = job.json?.jobId!;
        trackJobCleanup(ctx, jobId);
        const done = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(done.status === 'completed', `tus job status=${done.status}`);
        for (const u of extractGraphOutputDownloadUrls(done.body)) trackStorageCleanup(ctx, u);

        // Incomplete upload abort via DELETE
        const abortCreate = await ctx.client.requestRaw({
          method: 'POST',
          path: '/api/v1/uploads',
          auth: true,
          headers: {
            'tus-resumable': '1.0.0',
            'upload-length': '64',
            'upload-metadata': `filename ${Buffer.from('abort.txt').toString('base64')}`,
          },
        });
        assertCond(abortCreate.status === 201, `tus abort create failed: HTTP ${abortCreate.status}`);
        const abortLoc = abortCreate.headers.get('location')!;
        const delAbort = await ctx.client.requestRaw({ method: 'DELETE', path: abortLoc, auth: true, headers: { 'tus-resumable': '1.0.0' } });
        assertCond(delAbort.status === 204, `tus DELETE abort failed: HTTP ${delAbort.status}`);

        return { httpStatus: 201, validation: `options=ok, badVer=412, 2chunks->job=${jobId}, abort=204` };
      })
    );

    // 8. Direct Multipart Uploads (init -> PUT part -> complete -> job convert + DELETE abort)
    cases.push(
      await runCase(ctx, 'platform', 'uploads-direct-lifecycle', 'Direct multipart upload init -> PUT part -> complete -> job & DELETE abort', async () => {
        const csvBytes = Buffer.from('city,pop\nseoul,9700\nbusan,3300\n', 'utf8');
        const init = await ctx.client.requestJson<{
          uploadId?: string;
          storageKey?: string;
          parts?: Array<{ partNumber: number; uploadUrl: string }>;
        }>({
          method: 'POST',
          path: '/api/v1/uploads/direct',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filename: 'direct.csv', mimeType: 'text/csv', totalSize: csvBytes.length }),
        });
        assertCond(init.status === 200 && init.json?.uploadId && init.json.parts?.[0]?.uploadUrl, `direct init failed: HTTP ${init.status} (${bodySnippet(init, ctx.apiKey)})`);
        const uploadId = init.json.uploadId;
        const partUrl = init.json.parts[0].uploadUrl;

        // PUT part to presigned URL (may be same-origin relative/absolute OR external S3/R2 HTTPS presigned URL; never send x-api-key!)
        const resolvedUrl = partUrl.startsWith('/') ? `${ctx.baseUrl}${partUrl}` : partUrl;
        const parsedPartUrl = new URL(resolvedUrl);
        assertCond(
          parsedPartUrl.protocol === 'https:' || parsedPartUrl.hostname === '127.0.0.1' || parsedPartUrl.hostname === 'localhost',
          `Refusing insecure presigned part URL protocol: ${parsedPartUrl.protocol}`
        );
        const putRes = await fetch(resolvedUrl, {
          method: 'PUT',
          headers: { 'content-length': String(csvBytes.length), 'content-type': 'application/octet-stream' },
          body: new Uint8Array(csvBytes),
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
        assertCond(putRes.status === 200, `PUT direct part failed: HTTP ${putRes.status}`);
        let etag = putRes.headers.get('etag');
        if (!etag) {
          const putJson = (await putRes.json().catch(() => null)) as { etag?: string } | null;
          etag = putJson?.etag ?? null;
        }
        assertCond(typeof etag === 'string' && etag.length > 0, 'PUT direct part returned no ETag');

        const complete = await ctx.client.requestJson<{ storageKey?: string; key?: string }>({
          method: 'POST',
          path: '/api/v1/uploads/direct/complete',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uploadId, parts: [{ partNumber: 1, etag }] }),
        });
        assertCond(complete.status === 200 && (complete.json?.storageKey || complete.json?.key), `direct complete failed: HTTP ${complete.status} (${bodySnippet(complete, ctx.apiKey)})`);
        const storageKey = (complete.json.storageKey ?? complete.json.key)!;
        trackStorageCleanup(ctx, storageKey, `direct-input:${storageKey}`);

        const job = await governedCall(ctx, 1, () =>
          ctx.client.requestJson<{ jobId?: string }>({
            method: 'POST',
            path: '/api/v1/jobs',
            auth: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ storageKey, filename: 'direct.csv', targetFormat: 'json', tag: `${prefix}direct` }),
          })
        );
        assertCond(job.status === 201 || job.status === 202, `direct upload job failed: HTTP ${job.status} (${bodySnippet(job, ctx.apiKey)})`);
        const jobId = job.json?.jobId!;
        trackJobCleanup(ctx, jobId);
        const done = await pollJobUntilTerminal(ctx, `/api/v1/jobs/${encodeURIComponent(jobId)}`);
        assertCond(done.status === 'completed', `direct upload job status=${done.status}`);
        for (const u of extractGraphOutputDownloadUrls(done.body)) trackStorageCleanup(ctx, u);

        // Direct abort path
        const initAbort = await ctx.client.requestJson<{ uploadId?: string }>({
          method: 'POST',
          path: '/api/v1/uploads/direct',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filename: 'abort-direct.txt', mimeType: 'text/plain', totalSize: 128 }),
        });
        assertCond(initAbort.status === 200 && initAbort.json?.uploadId, `direct abort init failed: HTTP ${initAbort.status}`);
        const abortDel = await ctx.client.requestRaw({
          method: 'DELETE',
          path: `/api/v1/uploads/direct/${encodeURIComponent(initAbort.json.uploadId)}`,
          auth: true,
        });
        assertCond(abortDel.status === 200 || abortDel.status === 204, `direct DELETE abort failed: HTTP ${abortDel.status}`);
        return { httpStatus: 200, validation: `job=${jobId}, abort=${abortDel.status}` };
      })
    );

    // 9. POST /api/v1/archives/inspect (normal ZIP + encrypted ZIP with & without password)
    cases.push(
      await runCase(ctx, 'platform', 'archives-inspect', 'POST /api/v1/archives/inspect inspects normal & encrypted ZIPs', async () => {
        const formNormal = new FormData();
        formNormal.set('file', bufferToBlob(zipFixture.bytes, 'application/zip'), zipFixture.filename);
        const normalRes = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/archives/inspect', formNormal));
        assertCond(normalRes.status === 200, `inspect normal ZIP failed: HTTP ${normalRes.status} (${bodySnippet(normalRes, ctx.apiKey)})`);
        const normalJson = JSON.parse(normalRes.body.toString('utf8')) as { success?: boolean; entries?: unknown[] };
        assertCond(normalJson.success === true && Array.isArray(normalJson.entries) && normalJson.entries.length > 0, 'Normal ZIP inspect returned 0 entries');

        let encZip: Buffer;
        try {
          encZip = resolveSampleBytes(ctx, 'encrypted-archive-zip').bytes;
        } catch {
          encZip = buildEncryptedZipWith7z(
            [
              { name: 'secret1.txt', content: Buffer.from('qa encrypted entry 1\n', 'utf8') },
              { name: 'secret2.txt', content: Buffer.from('qa encrypted entry 2\n', 'utf8') },
            ],
            ENCRYPTED_ZIP_PW,
            ctx.strictTools
          );
        }

        const formEncNoPw = new FormData();
        formEncNoPw.set('file', bufferToBlob(encZip, 'application/zip'), 'encrypted.zip');
        const noPwRes = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/archives/inspect', formEncNoPw));
        assertCond(noPwRes.status === 200 || noPwRes.status === 422, `Encrypted inspect w/o password unexpected HTTP ${noPwRes.status}`);

        const formEncPw = new FormData();
        formEncPw.set('file', bufferToBlob(encZip, 'application/zip'), 'encrypted.zip');
        formEncPw.set('password', ENCRYPTED_ZIP_PW);
        const withPwRes = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/archives/inspect', formEncPw));
        assertCond(withPwRes.status === 200, `Encrypted inspect w/ password failed: HTTP ${withPwRes.status} (${bodySnippet(withPwRes, ctx.apiKey)})`);
        const encJson = JSON.parse(withPwRes.body.toString('utf8')) as { entries?: unknown[]; encrypted?: boolean };
        assertCond(Array.isArray(encJson.entries) && encJson.entries.length >= 1, 'Encrypted inspect w/ password returned 0 entries');

        return {
          httpStatus: 200,
          validation: `normalEntries=${normalJson.entries.length}, encNoPw=${noPwRes.status}, encWithPwEntries=${encJson.entries.length}`,
        };
      })
    );

    // 10. Presets CRUD + convert with presetId + DELETE + 404 verify
    cases.push(
      await runCase(ctx, 'platform', 'presets-crud-and-convert', 'Presets CRUD + convert with presetId + DELETE + 404 verify', async () => {
        const created = await ctx.client.requestJson<{ preset?: { id: string; name: string } }>({
          method: 'POST',
          path: '/api/v1/presets',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `${prefix}preset`,
            description: 'QA live preset test',
            kind: 'convert',
            sourceFormat: 'png',
            targetFormat: 'jpg',
            options: { quality: 82 },
          }),
        });
        assertCond(created.status === 201 && created.json?.preset?.id, `POST /api/v1/presets failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        const presetId = created.json.preset.id;
        let deleted = false;
        ctx.trackCleanup(`preset:${presetId}`, async () => {
          if (deleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/presets/${encodeURIComponent(presetId)}`, auth: true });
        });

        const list = await ctx.client.requestJson<{ presets?: Array<{ id: string }> }>({ method: 'GET', path: '/api/v1/presets', auth: true });
        assertCond(list.status === 200 && (list.json?.presets ?? []).some((p) => p.id === presetId), 'Preset missing from GET list');

        const getOne = await ctx.client.requestJson<{ preset?: { id: string } }>({ method: 'GET', path: `/api/v1/presets/${encodeURIComponent(presetId)}`, auth: true });
        assertCond(getOne.status === 200 && getOne.json?.preset?.id === presetId, 'GET /api/v1/presets/{id} failed');

        const patched = await ctx.client.requestJson<{ preset?: { description?: string } }>({
          method: 'PATCH',
          path: `/api/v1/presets/${encodeURIComponent(presetId)}`,
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ description: 'QA updated description', options: { quality: 75 } }),
        });
        assertCond(patched.status === 200 && patched.json?.preset?.description === 'QA updated description', `PATCH preset failed: HTTP ${patched.status}`);

        // Use presetId in POST /api/v1/convert?raw=true
        const form = new FormData();
        form.set('file', bufferToBlob(pngFixture.bytes, 'image/png'), 'preset-test.png');
        form.set('presetId', presetId);
        const conv = await governedCall(ctx, 1, () => ctx.client.postMultipart('/api/v1/convert?raw=true', form));
        assertCond(conv.status === 200, `Convert with presetId failed: HTTP ${conv.status} (${bodySnippet(conv, ctx.apiKey)})`);
        const img = validateImage(conv.body, 'jpg', ctx.strictTools);
        assertCond(img.format.toUpperCase() === 'JPEG', `Expected JPEG from preset, got ${img.format}`);

        const del = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/presets/${encodeURIComponent(presetId)}`, auth: true });
        assertCond(del.status === 200 || del.status === 204, `DELETE preset failed: HTTP ${del.status}`);
        deleted = true;

        const verify404 = await ctx.client.requestRaw({ method: 'GET', path: `/api/v1/presets/${encodeURIComponent(presetId)}`, auth: true });
        assertCond(verify404.status === 404, `Expected 404 after preset delete, got HTTP ${verify404.status}`);
        return { httpStatus: 201, validation: `presetId=${presetId}, convert=${img.format} ${img.width}x${img.height}, deleted=404` };
      })
    );

    // 11. Storage Credentials + Watched Sources CRUD (enabled: false) + cleanup
    cases.push(
      await runCase(ctx, 'platform', 'storage-creds-and-watched-sources', 'Storage Credentials + Watched Sources (enabled: false) CRUD & cleanup', async () => {
        const credCreate = await ctx.client.requestJson<{ credentialRef?: string }>({
          method: 'POST',
          path: '/api/v1/storage/credentials',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            providerType: 'webdav',
            name: `${prefix}webdav`,
            ttlSeconds: 300,
            credentials: {
              type: 'webdav',
              url: 'https://example.com',
              basePath: '/qa-noop',
            },
          }),
        });
        assertCond(
          credCreate.status === 201 && credCreate.json?.credentialRef,
          `POST /api/v1/storage/credentials failed: HTTP ${credCreate.status} (${bodySnippet(credCreate, ctx.apiKey)})`
        );
        const credId = credCreate.json.credentialRef;
        let credDeleted = false;
        ctx.trackCleanup(`cred:${credId}`, async () => {
          if (credDeleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/storage/credentials/${encodeURIComponent(credId)}`, auth: true });
        });

        const credList = await ctx.client.requestJson<{ credentials?: Array<{ credentialRef?: string; id?: string }> }>({
          method: 'GET',
          path: '/api/v1/storage/credentials',
          auth: true,
        });
        assertCond(credList.status === 200, `GET /api/v1/storage/credentials failed: HTTP ${credList.status}`);

        const wsCreate = await ctx.client.requestJson<{ watchedSource?: { id: string; enabled: boolean } }>({
          method: 'POST',
          path: '/api/v1/watched-sources',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `${prefix}watch`,
            enabled: false,
            seedExisting: true,
            source: { credentialId: credId, prefix: 'incoming', includeExtensions: ['png'] },
            action: { targetFormat: 'jpg' },
            destination: { credentialId: credId, prefix: 'outgoing' },
            pollIntervalSeconds: 300,
          }),
        });
        assertCond(
          wsCreate.status === 201 && wsCreate.json?.watchedSource?.id,
          `POST /api/v1/watched-sources failed: HTTP ${wsCreate.status} (${bodySnippet(wsCreate, ctx.apiKey)})`
        );
        const wsId = wsCreate.json.watchedSource.id;
        assertCond(wsCreate.json.watchedSource.enabled === false, 'Watched source was not created disabled');
        let wsDeleted = false;
        ctx.trackCleanup(`watched-source:${wsId}`, async () => {
          if (wsDeleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/watched-sources/${encodeURIComponent(wsId)}`, auth: true });
        });

        const wsList = await ctx.client.requestJson<{ watchedSources?: Array<{ id: string }> }>({ method: 'GET', path: '/api/v1/watched-sources', auth: true });
        assertCond(wsList.status === 200 && (wsList.json?.watchedSources ?? []).some((w) => w.id === wsId), 'Watched source missing from list');

        const wsGet = await ctx.client.requestJson<{ watchedSource?: { id: string } }>({ method: 'GET', path: `/api/v1/watched-sources/${encodeURIComponent(wsId)}`, auth: true });
        assertCond(wsGet.status === 200 && wsGet.json?.watchedSource?.id === wsId, 'GET watched-source by id failed');

        const wsPatch = await ctx.client.requestJson<{ watchedSource?: { pollIntervalSeconds?: number } }>({
          method: 'PATCH',
          path: `/api/v1/watched-sources/${encodeURIComponent(wsId)}`,
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pollIntervalSeconds: 600, enabled: false }),
        });
        assertCond(wsPatch.status === 200 && wsPatch.json?.watchedSource?.pollIntervalSeconds === 600, `PATCH watched-source failed: HTTP ${wsPatch.status}`);

        const wsDel = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/watched-sources/${encodeURIComponent(wsId)}`, auth: true });
        assertCond(wsDel.status === 200 || wsDel.status === 204, `DELETE watched-source failed: HTTP ${wsDel.status}`);
        wsDeleted = true;

        const credDel = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/storage/credentials/${encodeURIComponent(credId)}`, auth: true });
        assertCond(credDel.status === 200 || credDel.status === 204, `DELETE storage credential failed: HTTP ${credDel.status}`);
        credDeleted = true;

        return { httpStatus: 201, validation: `cred=${credId}, ws=${wsId}, cleaned=true` };
      })
    );

    // 12. Signed URLs (CRUD + local HMAC-SHA256 + GET MISS/HIT/304/HEAD + tampered sig + DELETE)
    cases.push(
      await runCase(ctx, 'platform', 'signed-urls-lifecycle', 'Signed URLs CRUD + HMAC-SHA256 + MISS/HIT/304/HEAD/tampered refusal', async () => {
        const created = await ctx.client.requestJson<{ signedUrl?: { id: string }; signingSecret?: string }>({
          method: 'POST',
          path: '/api/v1/signed-urls',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: `${prefix}signed`, maxCacheTtlSeconds: 60 }),
        });
        assertCond(
          created.status === 201 && created.json?.signedUrl?.id && created.json.signingSecret,
          `POST /api/v1/signed-urls failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`
        );
        const baseId = created.json.signedUrl.id;
        const secret = created.json.signingSecret;
        let deleted = false;
        ctx.trackCleanup(`signed-url:${baseId}`, async () => {
          if (deleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/signed-urls/${encodeURIComponent(baseId)}`, auth: true });
        });

        const list = await ctx.client.requestJson<{ signedUrls?: Array<{ id: string }> }>({ method: 'GET', path: '/api/v1/signed-urls', auth: true });
        assertCond(list.status === 200 && (list.json?.signedUrls ?? []).some((s) => s.id === baseId), 'Signed URL missing from list');

        const getOne = await ctx.client.requestJson<{ signedUrl?: { id: string } }>({ method: 'GET', path: `/api/v1/signed-urls/${encodeURIComponent(baseId)}`, auth: true });
        assertCond(getOne.status === 200 && getOne.json?.signedUrl?.id === baseId, 'GET signed-url by id failed');

        const jobPayload = {
          tasks: {
            src: { operation: 'import/raw', file: 'key,val\nsigned,42\n', filename: 'signed.csv' },
            conv: { operation: 'convert', input: 'src', output_format: 'json' },
            out: { operation: 'export/url', input: 'conv' },
          },
        };
        const rawJobParam = Buffer.from(JSON.stringify(jobPayload), 'utf8').toString('base64url');
        const cacheKey = `qa-${ctx.runId}`;
        const exp = String(Math.floor(Date.now() / 1000) + 300);
        const canonical = `${baseId}\n${rawJobParam}\n${cacheKey}\n${exp}`;
        const sig = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
        const runPath = `/api/v1/signed-urls/${encodeURIComponent(baseId)}/run?job=${encodeURIComponent(rawJobParam)}&cache_key=${encodeURIComponent(cacheKey)}&exp=${exp}&s=${sig}`;

        // 1st GET -> 200 MISS + ETag
        const miss = await governedCall(ctx, 1, () => ctx.client.requestRaw({ method: 'GET', path: runPath, auth: false }));
        assertCond(miss.status === 200, `Signed URL 1st GET failed: HTTP ${miss.status} (${bodySnippet(miss, ctx.apiKey)})`);
        const etag = miss.headers.get('etag');
        const cache1 = miss.headers.get('x-filefairy-cache');
        assertCond(Boolean(etag), 'Signed URL response missing ETag');
        assertCond(cache1 === 'MISS', `Expected X-FileFairy-Cache: MISS, got ${cache1}`);
        assertCond(Array.isArray(JSON.parse(miss.body.toString('utf8'))), 'Signed URL JSON output invalid');

        // 2nd GET -> 200 HIT
        const hit = await ctx.client.requestRaw({ method: 'GET', path: runPath, auth: false });
        assertCond(hit.status === 200 && hit.headers.get('x-filefairy-cache') === 'HIT', `Expected HIT on 2nd GET, got ${hit.status}/${hit.headers.get('x-filefairy-cache')}`);

        // Conditional If-None-Match -> 304
        const notMod = await ctx.client.requestRaw({
          method: 'GET',
          path: runPath,
          auth: false,
          headers: { 'if-none-match': etag! },
        });
        assertCond(notMod.status === 304, `Expected 304 on If-None-Match, got HTTP ${notMod.status}`);

        // HEAD -> 200 empty body
        const head = await ctx.client.requestRaw({ method: 'HEAD', path: runPath, auth: false });
        assertCond(head.status === 200 && head.body.length === 0, `Expected HEAD 200 empty body, got ${head.status}/${head.body.length}B`);

        // Tampered signature -> 403
        const badSig = `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`;
        const tampered = await ctx.client.requestRaw({
          method: 'GET',
          path: `/api/v1/signed-urls/${encodeURIComponent(baseId)}/run?job=${encodeURIComponent(rawJobParam)}&cache_key=${encodeURIComponent(cacheKey)}&exp=${exp}&s=${badSig}`,
          auth: false,
        });
        assertCond(tampered.status === 403 || tampered.status === 401, `Expected 403/401 on tampered sig, got HTTP ${tampered.status}`);

        const del = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/signed-urls/${encodeURIComponent(baseId)}`, auth: true });
        assertCond(del.status === 200 || del.status === 204, `DELETE signed-url failed: HTTP ${del.status}`);
        deleted = true;

        return { httpStatus: 200, validation: `MISS->HIT->304->HEAD->tampered(${tampered.status})->deleted` };
      })
    );

    // 13. Sandbox Hashes CRUD
    cases.push(
      await runCase(ctx, 'platform', 'sandbox-hashes-crud', 'POST -> GET -> DELETE /api/v1/sandbox/hashes', async () => {
        const hash = crypto.createHash('sha256').update(`${prefix}sandbox-hash`).digest('hex');
        const created = await ctx.client.requestJson<{ entry?: { hash: string } }>({
          method: 'POST',
          path: '/api/v1/sandbox/hashes',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hash, label: `${prefix}hash` }),
        });
        assertCond(created.status === 201, `POST /api/v1/sandbox/hashes failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`);
        let deleted = false;
        ctx.trackCleanup(`sandbox-hash:${hash.slice(0, 12)}`, async () => {
          if (deleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/sandbox/hashes/${hash}`, auth: true });
        });

        const list = await ctx.client.requestJson<{ hashes?: Array<{ hash: string }> }>({
          method: 'GET',
          path: '/api/v1/sandbox/hashes',
          auth: true,
        });
        assertCond(list.status === 200 && (list.json?.hashes ?? []).some((h) => h.hash === hash), 'Registered sandbox hash missing from GET list');

        const del = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/sandbox/hashes/${hash}`, auth: true });
        assertCond(del.status === 200 || del.status === 204, `DELETE sandbox hash failed: HTTP ${del.status}`);
        deleted = true;
        return { httpStatus: 201, validation: `hash=${hash.slice(0, 12)}…, listed & deleted` };
      })
    );

    // 14. Webhooks & DLQ (SSRF 400, paused CRUD, secret rotate, /test, /deliveries, global /deliveries & /dlq read-only)
    cases.push(
      await runCase(ctx, 'platform', 'webhooks-and-dlq', 'Webhooks SSRF 400, paused CRUD, rotate, /test, deliveries & DLQ read-only', async () => {
        // SSRF refusal
        const ssrf = await ctx.client.requestRaw({
          method: 'POST',
          path: '/api/v1/webhooks',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'http://127.0.0.1/hook', events: ['job.completed'], paused: true }),
        });
        assertCond(ssrf.status === 400, `Expected 400 for loopback webhook SSRF, got HTTP ${ssrf.status}`);

        // Create paused subscription
        const created = await ctx.client.requestJson<{ webhook?: { id: string; paused: boolean }; secret?: string }>({
          method: 'POST',
          path: '/api/v1/webhooks',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url: `https://example.com/${prefix}webhook-noop`,
            events: ['job.completed'],
            paused: true,
          }),
        });
        assertCond(
          created.status === 201 && created.json?.webhook?.id && created.json.secret,
          `POST /api/v1/webhooks failed: HTTP ${created.status} (${bodySnippet(created, ctx.apiKey)})`
        );
        const webhookId = created.json.webhook.id;
        let deleted = false;
        ctx.trackCleanup(`webhook:${webhookId}`, async () => {
          if (deleted) return;
          await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/webhooks/${encodeURIComponent(webhookId)}`, auth: true });
        });

        const list = await ctx.client.requestJson<{ webhooks?: Array<{ id: string }> }>({ method: 'GET', path: '/api/v1/webhooks', auth: true });
        assertCond(list.status === 200 && (list.json?.webhooks ?? []).some((w) => w.id === webhookId), 'Webhook missing from list');

        const getOne = await ctx.client.requestJson<{ webhook?: { id: string } }>({ method: 'GET', path: `/api/v1/webhooks/${encodeURIComponent(webhookId)}`, auth: true });
        assertCond(getOne.status === 200 && getOne.json?.webhook?.id === webhookId, 'GET webhook by id failed');

        const patched = await ctx.client.requestJson<{ webhook?: { events?: string[] } }>({
          method: 'PATCH',
          path: `/api/v1/webhooks/${encodeURIComponent(webhookId)}`,
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ events: ['job.completed', 'job.failed'], paused: true }),
        });
        assertCond(patched.status === 200 && (patched.json?.webhook?.events?.length ?? 0) === 2, `PATCH webhook failed: HTTP ${patched.status}`);

        const rotated = await ctx.client.requestJson<{ success?: boolean; secret?: string }>({
          method: 'POST',
          path: '/api/v1/webhooks/secrets/rotate',
          auth: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpointId: webhookId, graceSeconds: 60 }),
        });
        assertCond(rotated.status === 200 && rotated.json?.success === true && typeof rotated.json.secret === 'string', `Rotate webhook secret failed: HTTP ${rotated.status}`);

        const testRes = await ctx.client.requestJson<{ deliveryId?: string; event?: string }>({
          method: 'POST',
          path: `/api/v1/webhooks/${encodeURIComponent(webhookId)}/test`,
          auth: true,
        });
        assertCond(testRes.status === 200 && testRes.json?.event === 'webhook.test', `POST /webhooks/{id}/test failed: HTTP ${testRes.status} (${bodySnippet(testRes, ctx.apiKey)})`);

        const subDeliveries = await ctx.client.requestJson<{ deliveries?: unknown[] }>({
          method: 'GET',
          path: `/api/v1/webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=5`,
          auth: true,
        });
        assertCond(subDeliveries.status === 200, `GET /api/v1/webhooks/{id}/deliveries failed: HTTP ${subDeliveries.status}`);

        const allDeliveries = await ctx.client.requestJson<{ success?: boolean; deliveries?: unknown[] }>({
          method: 'GET',
          path: '/api/webhooks/deliveries?limit=5',
          auth: true,
        });
        assertCond(allDeliveries.status === 200 && allDeliveries.json?.success === true, `GET /api/webhooks/deliveries failed: HTTP ${allDeliveries.status}`);

        const dlq = await ctx.client.requestJson<{ success?: boolean; entries?: unknown[] }>({
          method: 'GET',
          path: '/api/webhooks/dlq?limit=5',
          auth: true,
        });
        assertCond(dlq.status === 200 && dlq.json?.success === true && Array.isArray(dlq.json.entries), `GET /api/webhooks/dlq failed: HTTP ${dlq.status}`);

        const del = await ctx.client.requestRaw({ method: 'DELETE', path: `/api/v1/webhooks/${encodeURIComponent(webhookId)}`, auth: true });
        assertCond(del.status === 200 || del.status === 204, `DELETE webhook failed: HTTP ${del.status}`);
        deleted = true;

        return {
          httpStatus: 201,
          validation: `ssrf=400, rotated=200, testDelivery=${testRes.json?.deliveryId ?? 'ok'}, dlq=${dlq.json.entries.length}, deleted=true`,
        };
      })
    );
  } finally {
    cleanupErrors = await registry.runAll(ctx.apiKey, ctx.log);
  }

  return buildSuiteSummary('platform', startedAt, startedMs, cases, cleanupErrors);
}
