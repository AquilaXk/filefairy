import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PRODUCTION_API_KEY_ENV_PRIORITY,
  PRODUCTION_BASE_URL,
  parseDotEnv,
  resolveProductionApiKey,
} from '../bench/production/config';
import {
  DEFAULT_PROFILES,
  formatFullReportMarkdown,
  parseFullRunArgs,
  parsePairsArtifacts,
  parsePlaywrightJsonReport,
  type FullRunReport,
} from '../bench/production/full-run';
import {
  DEEP_SAMPLES_MANIFEST_PATH,
  fixtureCandidates,
  indexCandidates,
  isMpegTsFile,
  readDeepSamplesManifest,
  resolveDeepSample,
  type SampleCandidate,
} from '../bench/production/samples';
import {
  OpenApiResponseObserver,
  buildSafeBoundaryProbes,
  compileOpenApiContract,
  getActiveProbeSafetySkipReason,
  matchDeclaredMediaType,
  matchOpenApiPath,
  validateResponseAgainstOpenApi,
  type OpenApiDocument,
} from '../bench/production/suite/openapi-contract';
import { COVERED_TOOL_SLUGS } from '../bench/production/suite/tools-all';
import { ArgumentError } from '../bench/realworld/cli';
import { buildOpenApiDocument } from '../src/lib/api/openapi';

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-full-suite-test-'));

afterAll(() => {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
});

function walkRouteFiles(dir: string, root: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkRouteFiles(full, root));
    } else if (entry.isFile() && entry.name === 'route.ts') {
      const slug = path.relative(root, path.dirname(full)).split(path.sep).join('/');
      found.push(slug);
    }
  }
  return found.sort();
}

describe('samples.ts bug-fix regressions', () => {
  it('excludes TypeScript scripts under bench/corpus and *.gt.txt ground-truth files from fixtureCandidates()', () => {
    const candidates = fixtureCandidates();
    expect(candidates.length).toBeGreaterThan(0);

    const gtFiles = candidates.filter((c) => /\.gt\.txt$/i.test(c.id));
    expect(gtFiles).toEqual([]);

    const corpusTsScripts = candidates.filter(
      (c) => c.id.startsWith('bench/corpus/') && c.id.endsWith('.ts')
    );
    expect(corpusTsScripts).toEqual([]);

    const tsCandidates = candidates.filter((c) => c.format === 'ts');
    expect(tsCandidates.length).toBeGreaterThanOrEqual(1);
    for (const tsFile of tsCandidates) {
      expect(tsFile.path).toBeTruthy();
      expect(isMpegTsFile(tsFile.path!)).toBe(true);
    }
  });

  it('merges canonical candidates for aliases (qt, pdfa, alac, webpvideo) ahead of tiny synthetic alias fixtures', () => {
    const fakeCandidate = (
      id: string,
      format: string,
      bytes: number,
      origin: 'corpus' | 'fixture' = 'corpus'
    ): SampleCandidate => ({
      id,
      format,
      bytes,
      origin,
      emptyInput: false,
    });

    const input: SampleCandidate[] = [
      // Tiny alias fixtures (< 1 KiB)
      fakeCandidate('tiny-alias.qt', 'qt', 120, 'fixture'),
      fakeCandidate('tiny-alias.pdfa', 'pdfa', 150, 'fixture'),
      fakeCandidate('tiny-alias.alac', 'alac', 180, 'fixture'),
      fakeCandidate('tiny-alias.webpvideo', 'webpvideo', 200, 'fixture'),
      // Real canonical corpus samples (>= 1 KiB)
      fakeCandidate('real-canonical.mov', 'mov', 25_000, 'corpus'),
      fakeCandidate('real-canonical.pdf', 'pdf', 30_000, 'corpus'),
      fakeCandidate('real-canonical.m4a', 'm4a', 40_000, 'corpus'),
      fakeCandidate('real-canonical.webp', 'webp', 50_000, 'corpus'),
    ];

    const indexed = indexCandidates(input, 'weekly');

    expect(indexed.get('qt')?.map((c) => c.id)).toEqual(['real-canonical.mov', 'tiny-alias.qt']);
    expect(indexed.get('pdfa')?.map((c) => c.id)).toEqual(['real-canonical.pdf', 'tiny-alias.pdfa']);
    expect(indexed.get('alac')?.map((c) => c.id)).toEqual(['real-canonical.m4a', 'tiny-alias.alac']);
    expect(indexed.get('webpvideo')?.map((c) => c.id)).toEqual([
      'real-canonical.webp',
      'tiny-alias.webpvideo',
    ]);
  });

  it('resolveDeepSample resolves verified internet and generated samples and fails closed on mismatch or missing files', () => {
    const cacheDir = path.join(TEMP_ROOT, 'deep-samples-cache');
    const internetDir = path.join(cacheDir, 'deep-samples', 'internet');
    const generatedDir = path.join(cacheDir, 'deep-samples', 'generated');
    fs.mkdirSync(internetDir, { recursive: true });
    fs.mkdirSync(generatedDir, { recursive: true });

    const payload = Buffer.from('synthetic-verified-payload-for-offline-test', 'utf8');
    const digest = createHash('sha256').update(payload).digest('hex');
    const manifestPath = path.join(TEMP_ROOT, 'deep-manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        internet: [
          {
            id: 'deep-test-item',
            filename: 'sample.bin',
            format: 'bin',
            scenario: 'test-scenario',
            url: 'https://example.test/sample.bin',
            sha256: digest,
            bytes: payload.length,
            license: 'MIT',
            source: 'offline unit test',
            description: 'offline verification payload',
          },
        ],
        generated: [
          {
            id: 'gen-test-item',
            filename: 'gen.pdf',
            format: 'pdf',
            scenario: 'gen-scenario',
            generator: 'test-gen',
            description: 'offline generated payload',
          },
        ],
      })
    );

    const manifest = readDeepSamplesManifest(manifestPath);

    // Missing files fail closed
    expect(() => resolveDeepSample('deep-test-item', cacheDir, manifest)).toThrow(/fetch-samples\.ts --deep-only/);
    expect(() => resolveDeepSample('does-not-exist', cacheDir, manifest)).toThrow(/Unknown deep sample/);

    // Write valid files -> resolves by id, scenario, or filename
    const internetPath = path.join(internetDir, 'sample.bin');
    const generatedPath = path.join(generatedDir, 'gen.pdf');
    fs.writeFileSync(internetPath, payload);
    fs.writeFileSync(generatedPath, Buffer.from('%PDF-1.7\n'));

    const resolvedInternet = resolveDeepSample('test-scenario', cacheDir, manifest);
    expect(resolvedInternet.id).toBe('deep-test-item');
    expect(resolvedInternet.path).toBe(internetPath);
    expect(resolvedInternet.sha256).toBe(digest);

    const resolvedGen = resolveDeepSample('gen-test-item', cacheDir, manifest);
    expect(resolvedGen.kind).toBe('generated');
    expect(resolvedGen.path).toBe(generatedPath);

    // Corrupted digest fails closed
    fs.writeFileSync(internetPath, Buffer.from('tampered-bytes-of-same-length-padding-12345', 'utf8'));
    expect(() => resolveDeepSample('deep-test-item', cacheDir, manifest)).toThrow(/missing or failed digest/);
  });
});

describe('deep-samples-manifest.json integrity', () => {
  it('has valid schema, unique IDs, HTTPS URLs with 64-hex SHA-256 and permissive licenses, and all generated IDs', () => {
    expect(fs.existsSync(DEEP_SAMPLES_MANIFEST_PATH)).toBe(true);
    const manifest = readDeepSamplesManifest(DEEP_SAMPLES_MANIFEST_PATH);

    expect(manifest.schema).toBe(1);
    expect(manifest.internet.length).toBeGreaterThanOrEqual(13);
    expect(manifest.generated.length).toBe(9);

    const ids = [...manifest.internet.map((i) => i.id), ...manifest.generated.map((g) => g.id)];
    expect(new Set(ids).size).toBe(ids.length);

    const forbiddenLicense = /\b(A?GPL)\b/i;
    for (const item of manifest.internet) {
      expect(item.url.startsWith('https://'), item.id).toBe(true);
      expect(item.sha256, item.id).toMatch(/^[0-9a-f]{64}$/);
      expect(item.bytes, item.id).toBeGreaterThan(0);
      expect(item.license.trim().length, item.id).toBeGreaterThan(0);
      expect(forbiddenLicense.test(item.license), `${item.id} license ${item.license}`).toBe(false);
    }

    const expectedGeneratedIds = [
      'gen-encrypted-user-pw-pdf',
      'gen-encrypted-archive-zip',
      'gen-encrypted-archive-7z',
      'gen-redact-target-pdf',
      'gen-multipage-3p-pdf',
      'gen-adversarial-empty-png',
      'gen-adversarial-spoof-png-as-pdf',
      'gen-adversarial-spoof-html-as-png',
      'gen-adversarial-pixel-bomb-png',
    ];
    expect(manifest.generated.map((g) => g.id).sort()).toEqual([...expectedGeneratedIds].sort());
  });
});

describe('27-tool exact route parity', () => {
  it('COVERED_TOOL_SLUGS covers 100% (27/27) of src/app/api/tools/**/route.ts routes', () => {
    const toolsDir = path.join(REPO_ROOT, 'src', 'app', 'api', 'tools');
    const actualSlugs = walkRouteFiles(toolsDir, toolsDir);
    const coveredSlugs = [...COVERED_TOOL_SLUGS].sort();

    expect(actualSlugs).toHaveLength(27);
    expect(coveredSlugs).toEqual(actualSlugs);
    expect(new Set(coveredSlugs).size).toBe(27);
  });
});

describe('resolveProductionApiKey & parseDotEnv', () => {
  it('parses quoted values, export prefixes, comments, and blank lines safely', () => {
    const parsed = parseDotEnv(
      [
        '# comment line',
        '',
        'PLAIN_KEY=plain-value # inline comment',
        'export DOUBLE_KEY="double\\"quoted\\nvalue"',
        "SINGLE_KEY='single # not a comment'",
        'INVALID LINE WITHOUT EQUALS',
      ].join('\n')
    );

    expect(parsed.PLAIN_KEY).toBe('plain-value');
    expect(parsed.DOUBLE_KEY).toBe('double"quoted\nvalue');
    expect(parsed.SINGLE_KEY).toBe('single # not a comment');
    expect(parsed.INVALID).toBeUndefined();
  });

  it('resolves API keys in priority order across env and .env and fails closed when absent', () => {
    const dotEnvFile = path.join(TEMP_ROOT, 'test-priority.env');
    fs.writeFileSync(
      dotEnvFile,
      [
        'EASYCONVERT_PROBE_API_KEY="probe-from-file"',
        'EASYCONVERT_QA_API_KEY=\'qa-from-file\'',
        'CUSTOM_TEST_KEY=custom-from-file',
      ].join('\n')
    );

    // 1. Default priority prefers PROD_PROBE > PROBE > QA in env
    expect(PRODUCTION_API_KEY_ENV_PRIORITY).toEqual([
      'EASYCONVERT_PROD_PROBE_API_KEY',
      'EASYCONVERT_PROBE_API_KEY',
      'EASYCONVERT_QA_API_KEY',
    ]);

    const fromEnvTop = resolveProductionApiKey(undefined, {
      env: {
        EASYCONVERT_PROD_PROBE_API_KEY: 'top-env-val',
        EASYCONVERT_PROBE_API_KEY: 'probe-env-val',
      },
      envFile: dotEnvFile,
    });
    expect(fromEnvTop).toEqual({ apiKey: 'top-env-val', source: 'env:EASYCONVERT_PROD_PROBE_API_KEY' });

    const fromEnvSecond = resolveProductionApiKey(undefined, {
      env: {
        EASYCONVERT_PROD_PROBE_API_KEY: '   ',
        EASYCONVERT_PROBE_API_KEY: 'probe-env-val',
      },
      envFile: dotEnvFile,
    });
    expect(fromEnvSecond).toEqual({ apiKey: 'probe-env-val', source: 'env:EASYCONVERT_PROBE_API_KEY' });

    // 2. Falls back to .env in priority order when env vars are unset
    const fromDotEnv = resolveProductionApiKey(undefined, {
      env: {},
      envFile: dotEnvFile,
    });
    expect(fromDotEnv).toEqual({ apiKey: 'probe-from-file', source: '.env:EASYCONVERT_PROBE_API_KEY' });

    // 3. Explicit preferredEnv checks only that variable
    const fromPreferred = resolveProductionApiKey('CUSTOM_TEST_KEY', {
      env: {},
      envFile: dotEnvFile,
    });
    expect(fromPreferred).toEqual({ apiKey: 'custom-from-file', source: '.env:CUSTOM_TEST_KEY' });

    // 4. Fails closed when missing (lists checked names only)
    const missingEnvFile = path.join(TEMP_ROOT, 'does-not-exist.env');
    expect(() => resolveProductionApiKey(undefined, { env: {}, envFile: missingEnvFile })).toThrow(
      /EASYCONVERT_PROD_PROBE_API_KEY.*EASYCONVERT_PROBE_API_KEY.*EASYCONVERT_QA_API_KEY/
    );
    expect(() => resolveProductionApiKey('MISSING_ONLY_VAR', { env: {}, envFile: dotEnvFile })).toThrow(
      /MISSING_ONLY_VAR/
    );
  });
});

describe('parseFullRunArgs & formatFullReportMarkdown', () => {
  it('resolves profile defaults for smoke, standard, and full', () => {
    const fixedDate = new Date('2026-12-27T05:00:00.000Z');

    const standard = parseFullRunArgs([], fixedDate);
    expect(standard.profile).toBe('standard');
    expect(standard.suites).toEqual(DEFAULT_PROFILES.standard.suites);
    expect(standard.creditBudget).toBe(350);
    expect(standard.strictTools).toBe(true);
    expect(standard.baseUrl).toBe(PRODUCTION_BASE_URL);
    expect(standard.out).toContain('production-full-2026-12-27_05-00-00-000');
    expect(standard.dryRun).toBe(false);

    const smoke = parseFullRunArgs(['--profile', 'smoke'], fixedDate);
    expect(smoke.suites).toEqual(['discovery', 'openapi-contract', 'clients']);
    expect(smoke.creditBudget).toBe(100);

    const full = parseFullRunArgs(['--profile', 'full', '--fetch-samples', '--dry-run'], fixedDate);
    expect(full.suites).toEqual(DEFAULT_PROFILES.full.suites);
    expect(full.creditBudget).toBe(4500);
    expect(full.fetchSamples).toBe(true);
    expect(full.dryRun).toBe(true);
  });

  it('supports explicit --suites, --no-strict-tools, targeted pairs flags, and fails closed on invalid flags', () => {
    const originalArgv = [
      '--profile',
      'standard',
      '--suites',
      'tools, discovery, tools',
      '--no-strict-tools',
      '--api-key-env',
      'EASYCONVERT_QA_API_KEY',
      '--base-url',
      'http://127.0.0.1:3000',
      '--out',
      'tmp/out',
      '--credit-budget',
      '250',
      '--pairs',
      'png->jpg,docx->pdf',
      '--pairs-limit',
      '5',
      '--raw-sync',
    ];
    const snapshot = [...originalArgv];
    const parsed = parseFullRunArgs(originalArgv);

    // Must not mutate caller argv
    expect(originalArgv).toEqual(snapshot);
    expect(parsed.suites).toEqual(['tools', 'discovery']);
    expect(parsed.strictTools).toBe(false);
    expect(parsed.apiKeyEnv).toBe('EASYCONVERT_QA_API_KEY');
    expect(parsed.baseUrl).toBe('http://127.0.0.1:3000');
    expect(parsed.out).toBe('tmp/out');
    expect(parsed.creditBudget).toBe(250);
    expect(parsed.pairs).toBe('png->jpg,docx->pdf');
    expect(parsed.pairsLimit).toBe(5);
    expect(parsed.rawSync).toBe(true);

    // Invalid inputs fail closed with ArgumentError
    expect(() => parseFullRunArgs(['--profile', 'turbo'])).toThrow(ArgumentError);
    expect(() => parseFullRunArgs(['--suites', 'discovery,unknown-suite'])).toThrow(ArgumentError);
    expect(() => parseFullRunArgs(['--suites', ','])).toThrow(ArgumentError);
    expect(() => parseFullRunArgs(['--credit-budget', '0'])).toThrow(ArgumentError);
    expect(() => parseFullRunArgs(['--api-key-env', '9INVALID'])).toThrow(ArgumentError);
    expect(() => parseFullRunArgs(['--base-url', 'http://non-loopback.example'])).toThrow(ArgumentError);
    expect(() => parseFullRunArgs(['--bogus-flag'])).toThrow(ArgumentError);
  });

  it('renders Markdown summary with failure diagnostics, latency, credits, artifacts, and zero secret leakage', () => {
    const secretMarker = 'qa-secret-token-never-print-987654';
    const report: FullRunReport = {
      schema: 1,
      runId: 'prod-1700000000000',
      commit: 'abc1234',
      profile: 'standard',
      baseUrl: PRODUCTION_BASE_URL,
      apiKeySource: '.env:EASYCONVERT_QA_API_KEY',
      strictTools: true,
      startedAt: '2026-12-27T05:00:00.000Z',
      finishedAt: '2026-12-27T05:01:30.000Z',
      durationMs: 90_000,
      creditBudget: 350,
      creditsBefore: 1000,
      creditsAfter: 925,
      creditsSpent: 75,
      stopped: null,
      totals: {
        suites: 2,
        cases: 3,
        passed: 1,
        failed: 1,
        skipped: 1,
        cleanupErrors: 1,
        latency: { count: 3, p50Ms: 240, p95Ms: 880 },
      },
      suites: [
        {
          suite: 'tools',
          startedAt: '2026-12-27T05:00:00.000Z',
          finishedAt: '2026-12-27T05:00:30.000Z',
          durationMs: 30_000,
          passed: 1,
          failed: 1,
          skipped: 0,
          cases: [
            {
              suite: 'tools',
              id: 'tool-merge',
              title: 'POST /api/tools/merge',
              status: 'pass',
              durationMs: 240,
              httpStatus: 200,
              validation: 'pdfinfo: pages=2',
            },
            {
              suite: 'tools',
              id: 'tool-sign-pdf',
              title: 'POST /api/tools/sign-pdf',
              status: 'fail',
              durationMs: 880,
              httpStatus: 500,
              error: `Server echoed ${secretMarker} on failure`,
              validation: 'qpdf: damaged xref',
            },
          ],
          cleanupErrors: [`storage:results/leak.pdf failed with ${secretMarker}`],
        },
        {
          suite: 'platform',
          startedAt: '2026-12-27T05:00:30.000Z',
          finishedAt: '2026-12-27T05:01:00.000Z',
          durationMs: 30_000,
          passed: 0,
          failed: 0,
          skipped: 1,
          cases: [
            {
              suite: 'platform',
              id: 'capture-pdf',
              title: 'POST /api/capture/jobs (pdf)',
              status: 'skip',
              durationMs: 12,
              detail: 'capture.website.enabled=false',
            },
          ],
          cleanupErrors: [],
        },
      ],
      pairsArtifacts: {
        probeJson: 'out/pairs/production-probe.json',
        probeMarkdown: 'out/pairs/production-probe.md',
        classificationJson: 'out/pairs/failure-classification.json',
        classificationMarkdown: 'out/pairs/failure-classification.md',
        gatePass: true,
        topClusters: [{ failureClass: 'output-invalid', count: 1, signature: 'bad magic bytes' }],
      },
    };

    const md = formatFullReportMarkdown(report, secretMarker);
    expect(md).toContain('# Production Full Verification Report (FAIL)');
    expect(md).toContain('spent=75 / budget=350');
    expect(md).toContain('p50=240ms, p95=880ms');
    expect(md).toContain('tool-sign-pdf');
    expect(md).toContain('500');
    expect(md).toContain('qpdf: damaged xref');
    expect(md).toContain('capture.website.enabled=false');
    expect(md).toContain('out/pairs/production-probe.md');
    expect(md).toContain('out/pairs/failure-classification.md');
    expect(md).toContain('[REDACTED]');
    expect(md).not.toContain(secretMarker);
  });

  it('parses Playwright JSON and pairs artifacts cleanly into SuiteRunSummary', () => {
    const pwSummary = parsePlaywrightJsonReport(
      {
        suites: [
          {
            title: 'e2e/production-live.spec.ts',
            specs: [
              {
                title: 'loads all 5 locales',
                ok: true,
                tests: [{ status: 'expected', results: [{ status: 'passed', duration: 420 }] }],
              },
              {
                title: 'converts png to webp',
                ok: false,
                tests: [
                  {
                    status: 'unexpected',
                    results: [{ status: 'failed', duration: 910, error: { message: 'preview modal missing' } }],
                  },
                ],
              },
            ],
          },
        ],
      },
      '2026-12-27T05:00:00.000Z',
      performance.now()
    );
    expect(pwSummary.passed).toBe(1);
    expect(pwSummary.failed).toBe(1);
    expect(pwSummary.cases[1].error).toContain('preview modal missing');

    const pairsParsed = parsePairsArtifacts(
      {
        gate: {
          pass: false,
          bootstrap: false,
          failures: [{ kind: 'regression', subject: 'png->jpg', message: 'png->jpg broke' }],
          throttled: [],
          families: [],
        },
        report: {
          schema: 1,
          mode: 'daily',
          baseUrl: PRODUCTION_BASE_URL,
          commit: 'abc',
          startedAt: '2026-12-27T05:00:00.000Z',
          elapsedMs: 1200,
          creditsSpent: 2,
          planned: 2,
          notRun: [],
          notAdvertised: [],
          noSample: [],
          sourceFormats: 1,
          unreachableFormats: [],
          unavailable: [],
          stopped: null,
          tools: {},
          jobs: [
            {
              pair: 'png->jpg',
              source: 'png',
              target: 'jpg',
              family: 'image>image',
              input: { id: 'a.png', origin: 'fixture', bytes: 1024 },
              verdict: 'ok',
              httpStatus: 200,
              transport: 'sync',
              attempts: 1,
              timing: { uploadMs: 10, convertMs: 90, downloadMs: 20, totalMs: 120 },
              outputBytes: 900,
              mimeType: 'image/jpeg',
              validation: { problem: null },
              quality: { metric: 'ssim', value: 0.99 },
              deletion: 'deleted',
              creditsRemaining: 99,
            },
            {
              pair: 'png->webp',
              source: 'png',
              target: 'webp',
              family: 'image>image',
              input: {
                id: 'corrupt-png',
                origin: 'diversity',
                bytes: 16,
                axis: 'corrupt',
                expectOutcome: 'typed-error',
                expectedHttpStatuses: [400, 422],
              },
              verdict: 'refused',
              httpStatus: 422,
              transport: 'sync',
              attempts: 1,
              timing: { uploadMs: 5, convertMs: 15, downloadMs: 0, totalMs: 20 },
              outputBytes: null,
              mimeType: null,
              validation: null,
              quality: null,
              deletion: 'not-attempted',
              creditsRemaining: 99,
            },
          ],
        },
      },
      null,
      {
        probeJson: 'p.json',
        probeMarkdown: 'p.md',
        classificationJson: 'c.json',
        classificationMarkdown: 'c.md',
      },
      '2026-12-27T05:00:00.000Z',
      performance.now()
    );
    expect(pairsParsed.summary.passed).toBe(2);
    expect(pairsParsed.summary.failed).toBe(1);
    expect(pairsParsed.creditsSpent).toBe(2);
    expect(pairsParsed.artifacts.gatePass).toBe(false);
  });
});

describe('openapi-contract offline validator & passive observer', () => {
  const realSpec = buildOpenApiDocument() as unknown as OpenApiDocument;
  const contract = compileOpenApiContract(realSpec);

  it('matchOpenApiPath prefers static segments over {param}, strips queries, supports catch-all, and rejects unknown paths', () => {
    expect(matchOpenApiPath(realSpec, '/api/v1/uploads/direct')).toBe('/api/v1/uploads/direct');
    expect(matchOpenApiPath(realSpec, '/api/v1/uploads/direct?foo=bar')).toBe('/api/v1/uploads/direct');
    expect(matchOpenApiPath(realSpec, '/api/v1/uploads/upl_12345')).toBe('/api/v1/uploads/{id}');
    expect(matchOpenApiPath(realSpec, '/api/v1/uploads/direct/part?uploadId=u1&partNumber=1')).toBe(
      '/api/v1/uploads/direct/part'
    );
    expect(matchOpenApiPath(realSpec, '/api/v1/jobs/job_abc123?expand=nodes')).toBe('/api/v1/jobs/{id}');
    expect(matchOpenApiPath(realSpec, '/api/v1/jobs/job_1/nodes/n1/retry')).toBe(
      '/api/v1/jobs/{id}/nodes/{nodeId}/retry'
    );
    expect(matchOpenApiPath(realSpec, '/api/storage/file/results/2026/output.pdf')).toBe('/api/storage/file/{key}');
    expect(matchOpenApiPath(realSpec, '/api/does-not-exist/nowhere')).toBeNull();
    expect(matchOpenApiPath(realSpec, '/robots.txt')).toBeNull();
  });

  it('validates conforming /api/health, /api/v1/ocr/languages, and RFC 7807 401 payloads against buildOpenApiDocument()', () => {
    const healthOk = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/health',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: Buffer.from(JSON.stringify({ status: 'healthy' }), 'utf8'),
    });
    expect(healthOk.matched).toBe(true);
    expect(healthOk.valid, healthOk.errors.join('; ')).toBe(true);
    expect(healthOk.checks).toEqual({
      notServerError: true,
      statusCodeConformance: true,
      contentTypeConformance: true,
      responseSchemaConformance: true,
    });

    const ocrOk = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/v1/ocr/languages',
      status: 200,
      contentType: 'application/json',
      body: Buffer.from(
        JSON.stringify({
          success: true,
          languages: [
            { code: 'en', traineddata: 'eng', name: 'English', script: 'Latin', direction: 'ltr', installed: true },
          ],
          maxLanguagesPerRequest: 3,
        }),
        'utf8'
      ),
    });
    expect(ocrOk.valid, ocrOk.errors.join('; ')).toBe(true);

    const unauth401Ok = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/v1/ocr/languages',
      status: 401,
      contentType: 'application/problem+json; charset=utf-8',
      body: Buffer.from(
        JSON.stringify({
          type: 'https://convert.aquilaxk.site/api-docs/errors#unauthorized',
          title: 'Unauthorized',
          status: 401,
          detail: 'API key required.',
          instance: '/api/v1/ocr/languages',
        }),
        'utf8'
      ),
    });
    expect(unauth401Ok.valid, unauth401Ok.errors.join('; ')).toBe(true);
  });

  it('reverse-verifies failures on missing required fields, wrong field types, undocumented 500, and wrong Content-Type', () => {
    // 1. Missing required field in RFC 7807 ProblemDetails (missing title & type)
    const missingRequired = validateResponseAgainstOpenApi(contract, {
      method: 'POST',
      path: '/api/v1/convert',
      status: 401,
      contentType: 'application/problem+json',
      body: Buffer.from(JSON.stringify({ status: 401, detail: 'missing fields' }), 'utf8'),
    });
    expect(missingRequired.valid).toBe(false);
    expect(missingRequired.checks.responseSchemaConformance).toBe(false);
    expect(missingRequired.errors.some((e) => e.includes('response_schema_conformance'))).toBe(true);

    // 2. Wrong field type (`status: "401"` instead of integer)
    const wrongType = validateResponseAgainstOpenApi(contract, {
      method: 'POST',
      path: '/api/v1/convert',
      status: 401,
      contentType: 'application/problem+json',
      body: Buffer.from(
        JSON.stringify({
          type: 'https://convert.aquilaxk.site/api-docs/errors#unauthorized',
          title: 'Unauthorized',
          status: '401',
          detail: 'wrong status type',
        }),
        'utf8'
      ),
    });
    expect(wrongType.valid).toBe(false);
    expect(wrongType.checks.responseSchemaConformance).toBe(false);
    expect(wrongType.errors.some((e) => e.includes('/status'))).toBe(true);

    // 3. Undocumented 500 server error
    const server500 = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/v1/ocr/languages',
      status: 500,
      contentType: 'application/problem+json',
      body: Buffer.from(JSON.stringify({ error: 'boom' }), 'utf8'),
    });
    expect(server500.valid).toBe(false);
    expect(server500.checks.notServerError).toBe(false);
    expect(server500.checks.statusCodeConformance).toBe(false);
    expect(server500.errors.some((e) => e.includes('not_a_server_error'))).toBe(true);
    expect(server500.errors.some((e) => e.includes('status_code_conformance'))).toBe(true);

    // 4. Wrong Content-Type (`text/html` where `application/json` is declared)
    const wrongCt = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/health',
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: Buffer.from('<html>not json</html>', 'utf8'),
    });
    expect(wrongCt.valid).toBe(false);
    expect(wrongCt.checks.contentTypeConformance).toBe(false);
    expect(wrongCt.errors.some((e) => e.includes('content_type_conformance'))).toBe(true);
  });

  it('OpenApiResponseObserver records valid responses, skips non-OpenAPI/edge paths, flags schema violations, and scrubs secrets', () => {
    const secret = 'ff_live_test_observer_secret_12345';
    const observer = new OpenApiResponseObserver(undefined, { apiKey: secret });

    // Buffered before attachContract:
    // 1. Non-API path (ignored)
    observer.observe({
      method: 'GET',
      path: '/robots.txt',
      status: 200,
      contentType: 'text/plain',
      body: Buffer.from('User-agent: *\n', 'utf8'),
    });
    // 2. Nginx edge-isolated route returning 404 HTML (ignored)
    observer.observe({
      method: 'GET',
      path: '/api/health/live',
      status: 404,
      contentType: 'text/html',
      body: Buffer.from('<html>404</html>', 'utf8'),
    });
    // 3. Valid /api/health 200
    observer.observe({
      method: 'GET',
      path: '/api/health',
      status: 200,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ status: 'healthy' }), 'utf8'),
    });
    // 4. Valid /api/v1/ocr/languages 401
    observer.observe({
      method: 'GET',
      path: '/api/v1/ocr/languages',
      status: 401,
      contentType: 'application/problem+json',
      body: Buffer.from(
        JSON.stringify({
          type: 'https://convert.aquilaxk.site/api-docs/errors#unauthorized',
          title: 'Unauthorized',
          status: 401,
          detail: 'Missing API key.',
          instance: '/api/v1/ocr/languages',
        }),
        'utf8'
      ),
    });

    observer.attachContract(contract);
    expect(observer.checkedCount).toBe(2);
    expect(observer.matchedOperations.size).toBe(2);
    expect(observer.violations).toEqual([]);
    expect(observer.toSuiteCaseResult().status).toBe('pass');

    // 5. Inject a schema violation with secret in path -> must fail and scrub secret!
    observer.observe({
      method: 'GET',
      path: `/api/v1/jobs/job-${secret}`,
      status: 404,
      contentType: 'application/problem+json',
      body: Buffer.from(JSON.stringify({ status: 'not-an-int' }), 'utf8'),
    });

    expect(observer.checkedCount).toBe(3);
    expect(observer.violations).toHaveLength(1);
    expect(observer.violations[0].path).not.toContain(secret);
    expect(observer.violations[0].path).toContain('[REDACTED]');

    const failedCase = observer.toSuiteCaseResult();
    expect(failedCase.status).toBe('fail');
    expect(failedCase.error).toContain('GET /api/v1/jobs/{id}');
    expect(failedCase.error).not.toContain(secret);
  });

  it('safety skip rules exclude auth, billing, account, key mutations, and edge-isolated internal routes', () => {
    expect(getActiveProbeSafetySkipReason('/api/auth/login', 'post')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/billing/checkout', 'post')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/account/files', 'get')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/keys', 'post')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/keys/{id}', 'delete')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/keys/{id}/rotate', 'post')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/health/live', 'get')).not.toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/keys/usage', 'get')).toBeNull();
    expect(getActiveProbeSafetySkipReason('/api/v1/jobs', 'post')).toBeNull();

    // Collection DELETE without path parameter (e.g. DELETE /api/webhooks/dlq) must NEVER send an authenticated DELETE
    const dlqPathItem = realSpec.paths['/api/webhooks/dlq'];
    expect(dlqPathItem?.delete).toBeDefined();
    const dlqDeleteProbes = buildSafeBoundaryProbes(
      realSpec,
      '/api/webhooks/dlq',
      dlqPathItem!,
      'delete',
      dlqPathItem!.delete!
    );
    expect(dlqDeleteProbes.length).toBe(1);
    expect(dlqDeleteProbes.every((p) => p.auth === false)).toBe(true);
  });

  it('matchDeclaredMediaType enforces 3-tier RFC 9110 specificity (exact > type/* > */*) regardless of key order', () => {
    const wildcardFirst = {
      '*/*': { schema: { type: 'string', format: 'binary' } },
      'image/*': { schema: { type: 'string', format: 'binary' } },
      'image/png': { schema: { type: 'string', format: 'binary' } },
      'application/json': { schema: { type: 'object', required: ['ok'] } },
    };
    const exactFirst = {
      'image/png': { schema: { type: 'string', format: 'binary' } },
      'image/*': { schema: { type: 'string', format: 'binary' } },
      '*/*': { schema: { type: 'string', format: 'binary' } },
    };

    // Tier 1: exact wins over image/* and */* regardless of insertion order
    expect(matchDeclaredMediaType(wildcardFirst, 'image/png')?.key).toBe('image/png');
    expect(matchDeclaredMediaType(wildcardFirst, 'IMAGE/PNG; charset=utf-8')?.key).toBe('image/png');
    expect(matchDeclaredMediaType(exactFirst, 'image/png')?.key).toBe('image/png');

    // Tier 2: image/* wins over */* even when */* appears first
    expect(matchDeclaredMediaType(wildcardFirst, 'image/webp')?.key).toBe('image/*');
    expect(matchDeclaredMediaType(exactFirst, 'image/webp')?.key).toBe('image/*');

    // Tier 3: */* matches other media types when no exact or type/* entry exists
    expect(matchDeclaredMediaType(wildcardFirst, 'application/pdf')?.key).toBe('*/*');
    expect(matchDeclaredMediaType(exactFirst, 'application/xml')?.key).toBe('*/*');

    // Exact application/json beats */* even when */* is first
    expect(matchDeclaredMediaType(wildcardFirst, 'application/json')?.key).toBe('application/json');

    // Missing wildcard returns null for undeclared types; empty contentType returns null
    expect(matchDeclaredMediaType({ 'application/json': {} }, 'image/jpeg')).toBeNull();
    expect(matchDeclaredMediaType(wildcardFirst, '')).toBeNull();
  });

  it('accepts dynamic binary MIME types via */* while strictly validating exact application/json schemas and dashboard/OG contracts', () => {
    // 1. Dynamic binary MIME types pass on POST /api/v1/convert, POST /api/convert, and GET /api/storage/file/{key} (200 & 206)
    for (const mime of ['image/jpeg', 'image/webp', 'application/pdf', 'application/xml']) {
      const v1Raw = validateResponseAgainstOpenApi(contract, {
        method: 'POST',
        path: '/api/v1/convert?raw=true',
        status: 200,
        contentType: mime,
        body: Buffer.from([0x01, 0x02, 0x03]),
      });
      expect(v1Raw.valid, `v1 convert ${mime}: ${v1Raw.errors.join('; ')}`).toBe(true);

      const webRaw = validateResponseAgainstOpenApi(contract, {
        method: 'POST',
        path: '/api/convert',
        status: 200,
        contentType: mime,
        body: Buffer.from([0x01, 0x02, 0x03]),
      });
      expect(webRaw.valid, `web convert ${mime}: ${webRaw.errors.join('; ')}`).toBe(true);

      for (const status of [200, 206] as const) {
        const stored = validateResponseAgainstOpenApi(contract, {
          method: 'GET',
          path: '/api/storage/file/results/job_1/output.bin',
          status,
          contentType: mime,
          body: Buffer.from([0x01, 0x02, 0x03]),
        });
        expect(stored.valid, `storage ${status} ${mime}: ${stored.errors.join('; ')}`).toBe(true);
      }

      const signedRun = validateResponseAgainstOpenApi(contract, {
        method: 'GET',
        path: '/api/v1/signed-urls/surl_1/run?sig=abc',
        status: 200,
        contentType: mime,
        body: Buffer.from([0x01, 0x02, 0x03]),
      });
      expect(signedRun.valid, `signed-urls run ${mime}: ${signedRun.errors.join('; ')}`).toBe(true);
    }

    // 2. Exact application/json on POST /api/v1/convert still wins over */* and validates ConversionResponse strictly
    const badConvertJson = validateResponseAgainstOpenApi(contract, {
      method: 'POST',
      path: '/api/v1/convert',
      status: 200,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ success: 'not-a-boolean', size: 'not-an-int' }), 'utf8'),
    });
    expect(badConvertJson.valid).toBe(false);
    expect(badConvertJson.checks.responseSchemaConformance).toBe(false);

    // Reverse verification with required JSON field alongside */*: missing required field MUST still fail
    const strictContract = compileOpenApiContract({
      openapi: '3.1.0',
      paths: {
        '/api/v1/test-mixed': {
          post: {
            responses: {
              '200': {
                content: {
                  '*/*': { schema: { type: 'string', format: 'binary' } },
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['success', 'fileId'],
                      properties: { success: { type: 'boolean' }, fileId: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const missingRequiredField = validateResponseAgainstOpenApi(strictContract, {
      method: 'POST',
      path: '/api/v1/test-mixed',
      status: 200,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ success: true }), 'utf8'),
    });
    expect(missingRequiredField.valid).toBe(false);
    expect(missingRequiredField.checks.responseSchemaConformance).toBe(false);
    expect(missingRequiredField.errors.some((e) => e.includes('fileId'))).toBe(true);

    // 3. GET /api/og 400 passes with instance='/api/og' and fails if instance is omitted
    const ogValid = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/og?locale=xx&path=%2F',
      status: 400,
      contentType: 'application/problem+json',
      body: Buffer.from(
        JSON.stringify({
          type: 'https://convert.aquilaxk.site/api-docs/errors#bad-request',
          title: 'Bad Request',
          status: 400,
          detail: 'Unsupported social preview locale.',
          instance: '/api/og',
        }),
        'utf8'
      ),
    });
    expect(ogValid.valid, ogValid.errors.join('; ')).toBe(true);

    const ogMissingInstance = validateResponseAgainstOpenApi(contract, {
      method: 'GET',
      path: '/api/og?locale=xx&path=%2F',
      status: 400,
      contentType: 'application/problem+json',
      body: Buffer.from(
        JSON.stringify({
          type: 'https://convert.aquilaxk.site/api-docs/errors#bad-request',
          title: 'Bad Request',
          status: 400,
          detail: 'Unsupported social preview locale.',
        }),
        'utf8'
      ),
    });
    expect(ogMissingInstance.valid).toBe(false);
    expect(ogMissingInstance.checks.responseSchemaConformance).toBe(false);

    // 4. Dashboard key and webhook DLQ routes validate 401/403 strictly against OpenAPI 3.1
    const dashboardOps: Array<{ method: string; path: string }> = [
      { method: 'GET', path: '/api/keys' },
      { method: 'GET', path: '/api/keys/usage' },
      { method: 'GET', path: '/api/webhooks/deliveries' },
      { method: 'GET', path: '/api/webhooks/dlq' },
      { method: 'DELETE', path: '/api/webhooks/dlq' },
      { method: 'GET', path: '/api/webhooks/dlq/dlq_123' },
      { method: 'DELETE', path: '/api/webhooks/dlq/dlq_123' },
      { method: 'POST', path: '/api/webhooks/dlq/dlq_123/replay' },
    ];
    for (const op of dashboardOps) {
      const check401 = validateResponseAgainstOpenApi(contract, {
        method: op.method,
        path: op.path,
        status: 401,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ success: false, error: 'Unauthorized' }), 'utf8'),
      });
      expect(check401.valid, `${op.method} ${op.path} 401: ${check401.errors.join('; ')}`).toBe(true);

      const check403Json = validateResponseAgainstOpenApi(contract, {
        method: op.method,
        path: op.path,
        status: 403,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ success: false, code: 'admin_scope_required', error: 'Forbidden' }), 'utf8'),
      });
      expect(check403Json.valid, `${op.method} ${op.path} 403 json: ${check403Json.errors.join('; ')}`).toBe(true);

      const check403Problem = validateResponseAgainstOpenApi(contract, {
        method: op.method,
        path: op.path,
        status: 403,
        contentType: 'application/problem+json',
        body: Buffer.from(
          JSON.stringify({
            type: 'https://convert.aquilaxk.site/api-docs/errors#sandbox-route-not-allowed',
            title: 'Forbidden',
            status: 403,
            detail: 'Sandbox keys cannot call this route.',
            instance: op.path,
          }),
          'utf8'
        ),
      });
      expect(check403Problem.valid, `${op.method} ${op.path} 403 problem: ${check403Problem.errors.join('; ')}`).toBe(true);
    }
  });
});
