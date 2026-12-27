/**
 * Live production Discovery, Public Contract, Edge Isolation, Auth, and Fail-Closed Adversarial suite.
 * Verifies 0 credits are charged across all adversarial / auth refusals.
 */
import {
  assertCond,
  bodySnippet,
  bufferToBlob,
  buildPixelBombPng,
  createScopedSuiteContext,
  governedCall,
  readCreditsRemaining,
  resolveSampleBytes,
  runCase,
  SkipCaseError,
  buildSuiteSummary,
} from './helpers';
import { validateImage } from './helpers';
import type { SuiteCaseResult, SuiteContext, SuiteRunSummary } from './types';

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return false;
  }
}

export async function runDiscoverySuite(parentCtx: SuiteContext): Promise<SuiteRunSummary> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const { scopedCtx: ctx, registry } = createScopedSuiteContext(parentCtx);
  const cases: SuiteCaseResult[] = [];
  const isLoopback = isLoopbackBaseUrl(ctx.baseUrl);
  let captureWebsiteEnabled = true;

  try {
    // 1. GET /api/health
    cases.push(
      await runCase(ctx, 'discovery', 'health-public', 'GET /api/health returns 200 healthy', async () => {
        const res = await ctx.client.requestJson<{ status?: string }>({ method: 'GET', path: '/api/health', auth: false, timeoutMs: 15_000 });
        assertCond(res.status === 200, `Expected HTTP 200, got ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        assertCond(res.json !== null, `Invalid JSON: ${res.parseError ?? 'empty'}`);
        assertCond(
          res.json.status === 'ok' || res.json.status === 'healthy',
          `Unexpected health status: ${JSON.stringify(res.json)}`
        );
        return { httpStatus: res.status, validation: `status=${res.json.status}` };
      })
    );

    // 2. Edge 404 isolation (/api/health/live, /api/health/conversion, /api/queue/stats)
    for (const [id, edgePath] of [
      ['edge-404-health-live', '/api/health/live'],
      ['edge-404-health-conversion', '/api/health/conversion'],
      ['edge-404-queue-stats', '/api/queue/stats'],
    ] as const) {
      cases.push(
        await runCase(ctx, 'discovery', id, `Edge 404 isolation: GET ${edgePath}`, async () => {
          const res = await ctx.client.requestRaw({ method: 'GET', path: edgePath, auth: false, timeoutMs: 15_000 });
          if (isLoopback && res.status !== 404) {
            throw new SkipCaseError(`Loopback target without nginx edge returned HTTP ${res.status}`, res.status);
          }
          assertCond(res.status === 404, `Expected edge 404 on ${edgePath}, got HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
          return { httpStatus: res.status, validation: 'edge-404-isolated' };
        })
      );
    }

    // 3. GET /api/formats (bare + filters + invalid category)
    cases.push(
      await runCase(ctx, 'discovery', 'formats-bare', 'GET /api/formats bare catalog', async () => {
        const res = await ctx.client.requestJson<{
          success?: boolean;
          count?: number;
          formats?: unknown[];
          engines?: unknown[];
          capture?: { website?: { enabled?: boolean; formats?: string[] } };
        }>({ method: 'GET', path: '/api/formats', auth: false, timeoutMs: 25_000 });
        assertCond(res.status === 200, `Expected HTTP 200, got ${res.status}`);
        assertCond(res.json?.success === true, 'Expected success:true');
        const count = res.json.count ?? res.json.formats?.length ?? 0;
        assertCond(count >= 300, `Expected >=300 formats, got ${count}`);
        if (typeof res.json.capture?.website?.enabled === 'boolean') {
          captureWebsiteEnabled = res.json.capture.website.enabled;
        }
        return {
          httpStatus: res.status,
          validation: `formats=${count}, engines=${res.json.engines?.length ?? 0}, captureEnabled=${captureWebsiteEnabled}`,
        };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'formats-filters', 'GET /api/formats category, pair, engine, and invalid category 400', async () => {
        const cat = await ctx.client.requestJson<{ count?: number; formats?: Array<{ category?: string }> }>({
          method: 'GET',
          path: '/api/formats?category=image',
          auth: false,
        });
        assertCond(cat.status === 200 && (cat.json?.count ?? 0) > 10, `category=image failed: HTTP ${cat.status}`);
        assertCond(
          (cat.json?.formats ?? []).every((f) => f.category === 'image'),
          'category=image returned non-image format'
        );

        const pair = await ctx.client.requestJson<{ pairs?: Array<{ source?: string; target?: string }> }>({
          method: 'GET',
          path: '/api/formats?source=png&target=webp',
          auth: false,
        });
        assertCond(pair.status === 200 && Array.isArray(pair.json?.pairs) && pair.json.pairs.length >= 1, `pair filter failed: HTTP ${pair.status}`);

        const eng = await ctx.client.requestJson<{ pairs?: unknown[] }>({
          method: 'GET',
          path: '/api/formats?engine=easyconvert',
          auth: false,
        });
        assertCond(eng.status === 200 && Array.isArray(eng.json?.pairs) && eng.json.pairs.length > 0, `engine=easyconvert failed: HTTP ${eng.status}`);

        const bad = await ctx.client.requestRaw({
          method: 'GET',
          path: '/api/formats?category=nonexistent_qa_category',
          auth: false,
        });
        assertCond(bad.status === 400, `Expected 400 for invalid category, got HTTP ${bad.status}`);
        return { httpStatus: 200, validation: `image=${cat.json?.count}, pair=${pair.json?.pairs?.length}, easyconvert=${eng.json?.pairs?.length}, badCat=400` };
      })
    );

    // 4. GET /api/v1/operations
    cases.push(
      await runCase(ctx, 'discovery', 'v1-operations', 'GET /api/v1/operations bare, filtered+includes, and unknown 400', async () => {
        const bare = await ctx.client.requestJson<{ success?: boolean; count?: number; operations?: unknown[] }>({
          method: 'GET',
          path: '/api/v1/operations',
          auth: false,
        });
        assertCond(bare.status === 200 && bare.json?.success === true, `Bare /api/v1/operations failed: HTTP ${bare.status}`);
        assertCond((bare.json?.count ?? 0) >= 40, `Expected >=40 operations, got ${bare.json?.count}`);

        const filtered = await ctx.client.requestJson<{
          count?: number;
          operations?: Array<{ optionsSchema?: unknown; operation?: string }>;
          engines?: unknown[];
        }>({
          method: 'GET',
          path: '/api/v1/operations?operation=convert&input_format=png&output_format=jpg&include=options_schema,engine_versions',
          auth: false,
        });
        assertCond(filtered.status === 200 && (filtered.json?.count ?? 0) >= 1, `Filtered operations failed: HTTP ${filtered.status}`);
        assertCond(Array.isArray(filtered.json?.engines) && filtered.json.engines.length > 0, 'Expected engines with include=engine_versions');

        const bad = await ctx.client.requestRaw({
          method: 'GET',
          path: '/api/v1/operations?operation=nonexistent_qa_op',
          auth: false,
        });
        assertCond(bad.status === 400, `Expected 400 for unknown operation, got HTTP ${bad.status}`);
        return { httpStatus: 200, validation: `ops=${bare.json?.count}, filtered=${filtered.json?.count}, unknown=400` };
      })
    );

    // 5. OpenAPI specs
    cases.push(
      await runCase(ctx, 'discovery', 'openapi-specs', 'GET /api/v1/openapi.json and /api/openapi.json valid OpenAPI 3.1', async () => {
        const counts: string[] = [];
        for (const specPath of ['/api/v1/openapi.json', '/api/openapi.json']) {
          const res = await ctx.client.requestJson<{ openapi?: string; paths?: Record<string, unknown> }>({
            method: 'GET',
            path: specPath,
            auth: false,
          });
          assertCond(res.status === 200, `${specPath} returned HTTP ${res.status}`);
          assertCond(typeof res.json?.openapi === 'string' && res.json.openapi.startsWith('3.1'), `${specPath} openapi=${res.json?.openapi}`);
          const pathCount = Object.keys(res.json.paths ?? {}).length;
          assertCond(pathCount > 10, `${specPath} has too few paths (${pathCount})`);
          counts.push(`${specPath}:${res.json.openapi}(${pathCount} paths)`);
        }
        return { httpStatus: 200, validation: counts.join(', ') };
      })
    );

    // 6. GET /api/v1/ocr/languages
    cases.push(
      await runCase(ctx, 'discovery', 'v1-ocr-languages', 'GET /api/v1/ocr/languages lists eng and kor installed', async () => {
        const res = await ctx.client.requestJson<{
          success?: boolean;
          languages?: Array<{ code?: string; traineddata?: string; installed?: boolean }>;
          maxLanguagesPerRequest?: number;
        }>({
          method: 'GET',
          path: '/api/v1/ocr/languages',
          auth: true,
        });
        assertCond(res.status === 200 && res.json?.success === true, `HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        const langs = res.json.languages ?? [];
        const eng = langs.find((l) => l.traineddata === 'eng' || l.code === 'en' || l.code === 'eng');
        const kor = langs.find((l) => l.traineddata === 'kor' || l.code === 'ko' || l.code === 'kor');
        assertCond(eng?.installed === true, 'eng OCR language not installed');
        assertCond(kor?.installed === true, 'kor OCR language not installed');
        return { httpStatus: res.status, validation: `total=${langs.length}, eng(${eng.code})=installed, kor(${kor.code})=installed, max=${res.json.maxLanguagesPerRequest}` };
      })
    );

    // 7. GET /api/keys/usage
    cases.push(
      await runCase(ctx, 'discovery', 'keys-usage', 'GET /api/keys/usage returns valid balance and charge ledger', async () => {
        const res = await ctx.client.requestJson<{
          success?: boolean;
          usage?: { remaining?: number; dailyLimit?: number; used?: number; period?: string };
          charges?: unknown[];
        }>({
          method: 'GET',
          path: '/api/keys/usage',
          auth: true,
        });
        assertCond(res.status === 200 && res.json?.success === true, `HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        assertCond(typeof res.json.usage?.remaining === 'number', 'usage.remaining missing');
        assertCond(Array.isArray(res.json.charges), 'charges ledger array missing');
        return {
          httpStatus: res.status,
          validation: `remaining=${res.json.usage.remaining}/${res.json.usage.dailyLimit}, charges=${res.json.charges.length}`,
        };
      })
    );

    // 8. GET /api/og (en, ko, invalid locale)
    cases.push(
      await runCase(ctx, 'discovery', 'og-images', 'GET /api/og returns valid PNG for en & ko and 400 for invalid locale', async () => {
        const dims: string[] = [];
        for (const locale of ['en', 'ko'] as const) {
          const res = await ctx.client.requestRaw({ method: 'GET', path: `/api/og?locale=${locale}&path=/`, auth: false });
          assertCond(res.status === 200, `/api/og?locale=${locale} returned HTTP ${res.status}`);
          assertCond((res.headers.get('content-type') ?? '').includes('image/png'), `Expected image/png for locale=${locale}`);
          const img = validateImage(res.body, 'png', ctx.strictTools);
          assertCond(img.format.toUpperCase() === 'PNG' && img.width >= 600 && img.height >= 300, `Unexpected OG dimensions ${img.width}x${img.height}`);
          dims.push(`${locale}:${img.width}x${img.height}`);
        }
        const bad = await ctx.client.requestRaw({ method: 'GET', path: '/api/og?locale=zz&path=/', auth: false });
        assertCond(bad.status === 400, `Expected 400 for invalid OG locale, got HTTP ${bad.status}`);
        return { httpStatus: 200, validation: `${dims.join(', ')}, invalid=400` };
      })
    );

    // 9. Static discovery metadata files
    cases.push(
      await runCase(ctx, 'discovery', 'well-known-and-seo', 'GET /robots.txt, /sitemap.xml, /.well-known/security.txt, /manifest.webmanifest', async () => {
        const robots = await ctx.client.requestRaw({ method: 'GET', path: '/robots.txt', auth: false });
        assertCond(robots.status === 200 && /user-agent/i.test(robots.body.toString('utf8')), `robots.txt failed: HTTP ${robots.status}`);

        const sitemap = await ctx.client.requestRaw({ method: 'GET', path: '/sitemap.xml', auth: false });
        const sitemapText = sitemap.body.toString('utf8');
        assertCond(
          sitemap.status === 200 && (sitemapText.includes('<urlset') || sitemapText.includes('<sitemapindex')),
          `sitemap.xml failed: HTTP ${sitemap.status}`
        );

        const secTxt = await ctx.client.requestRaw({ method: 'GET', path: '/.well-known/security.txt', auth: false });
        assertCond(secTxt.status === 200 && /contact:/i.test(secTxt.body.toString('utf8')), `security.txt failed: HTTP ${secTxt.status}`);

        const manifest = await ctx.client.requestJson<{ name?: string }>({ method: 'GET', path: '/manifest.webmanifest', auth: false });
        assertCond(manifest.status === 200 && typeof manifest.json?.name === 'string' && manifest.json.name.length > 0, `manifest.webmanifest failed: HTTP ${manifest.status}`);

        return { httpStatus: 200, validation: `robots=${robots.body.length}B, sitemap=${sitemap.body.length}B, security.txt=ok, manifest=${manifest.json.name}` };
      })
    );

    // 10. Auth & Fail-Closed Adversarial Checks (verify 0 credits charged!)
    const creditsBeforeAdversarial = await readCreditsRemaining(ctx);

    cases.push(
      await runCase(ctx, 'discovery', 'auth-missing-key', 'POST /api/v1/convert without API key -> 401 problem+json', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(Buffer.from('hello'), 'text/plain'), 'a.txt');
        form.set('targetFormat', 'pdf');
        const res = await ctx.client.postMultipart('/api/v1/convert', form, { auth: false });
        assertCond(res.status === 401, `Expected 401, got HTTP ${res.status}`);
        assertCond(
          (res.headers.get('content-type') ?? '').includes('application/problem+json'),
          `Expected application/problem+json, got ${res.headers.get('content-type')}`
        );
        return { httpStatus: res.status, validation: '401 application/problem+json' };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'auth-invalid-key', 'POST /api/v1/convert with invalid API key -> 401', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(Buffer.from('hello'), 'text/plain'), 'a.txt');
        form.set('targetFormat', 'pdf');
        const res = await ctx.client.postMultipart('/api/v1/convert', form, {
          auth: false,
          headers: { 'x-api-key': 'ec_invalid_qa_probe_0000000000000000' },
        });
        assertCond(res.status === 401, `Expected 401 for invalid key, got HTTP ${res.status}`);
        return { httpStatus: res.status, validation: '401 rejected' };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'storage-nonexistent-key', 'GET /api/storage/file/{nonexistent} -> 404', async () => {
        const res = await ctx.client.requestRaw({
          method: 'GET',
          path: `/api/storage/file/results/nonexistent-qa-${ctx.runId}.bin`,
          auth: true,
        });
        assertCond(res.status === 404, `Expected 404 for nonexistent storage key, got HTTP ${res.status}`);
        return { httpStatus: res.status, validation: '404 fail-closed' };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'adversarial-empty-file', '0-byte upload -> 400 refusal', async () => {
        const form = new FormData();
        form.set('file', bufferToBlob(Buffer.alloc(0), 'image/png'), 'empty.png');
        form.set('targetFormat', 'jpg');
        const res = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', form, { auth: true }));
        assertCond(res.status === 400, `Expected 400 for 0-byte file, got HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`);
        return { httpStatus: res.status, validation: '400 empty_file' };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'adversarial-spoofed-magic', 'Spoofed magic (PNG as .pdf, HTML as .png) -> 400', async () => {
        const pngSample = resolveSampleBytes(ctx, 'base-png', ['bench/corpus/photo-b.png', 'tests/fixtures/ocr/en_a__clean300.png']);
        const form1 = new FormData();
        form1.set('file', bufferToBlob(pngSample.bytes, 'application/pdf'), 'spoofed.pdf');
        form1.set('targetFormat', 'txt');
        const res1 = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', form1, { auth: true }));
        assertCond(res1.status === 400, `Expected 400 for PNG-as-PDF, got HTTP ${res1.status}: ${bodySnippet(res1, ctx.apiKey)}`);

        const form2 = new FormData();
        form2.set('file', bufferToBlob(Buffer.from('<!doctype html><html><body>spoof</body></html>'), 'image/png'), 'spoofed.png');
        form2.set('targetFormat', 'jpg');
        const res2 = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', form2, { auth: true }));
        assertCond(res2.status === 400, `Expected 400 for HTML-as-PNG, got HTTP ${res2.status}: ${bodySnippet(res2, ctx.apiKey)}`);
        return { httpStatus: 400, validation: `png-as-pdf=${res1.status}, html-as-png=${res2.status}` };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'adversarial-unsupported-pair', 'Unsupported pair (mp3 -> docx) -> 400/422', async () => {
        const mp3 = resolveSampleBytes(ctx, 'base-mp3', ['tests/fixtures/golden/media/golden-clip.mp3', 'tests/fixtures/golden/media/golden-audio.mp3']);
        const form = new FormData();
        form.set('file', bufferToBlob(mp3.bytes, 'audio/mpeg'), 'sample.mp3');
        form.set('targetFormat', 'docx');
        const res = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', form, { auth: true }));
        assertCond(res.status === 400 || res.status === 422, `Expected 400/422 for mp3->docx, got HTTP ${res.status}`);
        return { httpStatus: res.status, validation: `unsupported_pair=${res.status}` };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'adversarial-pixel-bomb', 'Pixel bomb PNG (50000x50000) -> 400/413/422 (never 500)', async () => {
        let bombBytes: Buffer;
        try {
          bombBytes = resolveSampleBytes(ctx, 'adversarial-pixel-bomb-png').bytes;
        } catch {
          bombBytes = buildPixelBombPng(50_000, 50_000);
        }
        const form = new FormData();
        form.set('file', bufferToBlob(bombBytes, 'image/png'), 'pixel-bomb.png');
        form.set('targetFormat', 'jpg');
        const res = await governedCall(ctx, 0, () => ctx.client.postMultipart('/api/v1/convert', form, { auth: true }));
        assertCond(
          res.status === 400 || res.status === 413 || res.status === 422,
          `Expected 400/413/422 for pixel bomb (never 500), got HTTP ${res.status}: ${bodySnippet(res, ctx.apiKey)}`
        );
        return { httpStatus: res.status, validation: `pixel-bomb refused HTTP ${res.status}` };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'ssrf-fetch-url', 'POST /api/fetch-url blocks loopback & cloud metadata SSRF', async () => {
        const targets = ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/'];
        const statuses: string[] = [];
        for (const url of targets) {
          const res = await governedCall(
            ctx,
            0,
            () =>
              ctx.client.requestJson({
                method: 'POST',
                path: '/api/fetch-url',
                auth: true,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url }),
              }),
            { allowAuthFailure: true }
          );
          assertCond(
            res.status === 403 || res.status === 400 || res.status === 422,
            `Expected 403/400/422 for fetch-url SSRF (${url}), got HTTP ${res.status}`
          );
          statuses.push(`${new URL(url).hostname}=${res.status}`);
        }
        return { httpStatus: 403, validation: statuses.join(', ') };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'ssrf-capture-jobs', 'POST /api/capture/jobs blocks SSRF with 422 capture_target_blocked', async () => {
        if (!captureWebsiteEnabled) {
          throw new SkipCaseError('capture.website.enabled is false on server');
        }
        const targets = ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd'];
        const results: string[] = [];
        for (const url of targets) {
          const res = await governedCall(ctx, 0, () =>
            ctx.client.requestJson<{ code?: string }>({
              method: 'POST',
              path: '/api/capture/jobs',
              auth: true,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ url, targetFormat: 'pdf' }),
            })
          );
          assertCond(
            res.status === 422 && res.json?.code === 'capture_target_blocked',
            `Expected 422 capture_target_blocked for ${url}, got HTTP ${res.status} (${bodySnippet(res, ctx.apiKey)})`
          );
          results.push(`${url.split('/')[2] || 'file'}=422`);
        }
        return { httpStatus: 422, validation: results.join(', ') };
      })
    );

    cases.push(
      await runCase(ctx, 'discovery', 'adversarial-zero-credits', 'Verify 0 credits charged across all adversarial refusals', async () => {
        const creditsAfter = await readCreditsRemaining(ctx);
        assertCond(
          creditsBeforeAdversarial !== null && creditsAfter !== null,
          `Could not read credit balance before (${creditsBeforeAdversarial}) or after (${creditsAfter})`
        );
        const delta = creditsBeforeAdversarial - creditsAfter;
        assertCond(delta === 0, `Expected 0 credits charged across refusals, but delta=${delta} (${creditsBeforeAdversarial} -> ${creditsAfter})`);
        return { httpStatus: 200, creditsDelta: delta, validation: `before=${creditsBeforeAdversarial}, after=${creditsAfter}, delta=0` };
      })
    );
  } finally {
    const cleanupErrors = await registry.runAll(ctx.apiKey, ctx.log);
    if (cleanupErrors.length > 0) {
      return buildSuiteSummary('discovery', startedAt, startedMs, cases, cleanupErrors);
    }
  }

  return buildSuiteSummary('discovery', startedAt, startedMs, cases, []);
}
