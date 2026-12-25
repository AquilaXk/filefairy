import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EasyConvertApiError, EasyConvertClient, FileFairyApiError, FileFairyClient } from '../sdk/typescript/src/client';
import { POST as postV1Convert } from '../src/app/api/v1/convert/route';
import { GET as getV1Jobs, POST as postV1Jobs } from '../src/app/api/v1/jobs/route';
import { DELETE as deleteV1JobById, GET as getV1JobById } from '../src/app/api/v1/jobs/[id]/route';
import { POST as postV1WebhookRotate } from '../src/app/api/v1/webhooks/secrets/rotate/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';

const ROOT = path.resolve(__dirname, '..');
const TS_SDK_DIR = path.join(ROOT, 'sdk', 'typescript');
const PY_SDK_DIR = path.join(ROOT, 'sdk', 'python');

/** Routes fetch calls from EasyConvertClient directly into live Next.js App Router handlers. */
function makeLiveRouteFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const bodyBytes = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const nextReq = new NextRequest(req.url, {
      method,
      headers: req.headers,
      body: bodyBytes,
    });

    if (url.pathname === '/api/v1/convert' && method === 'POST') {
      return postV1Convert(nextReq);
    }
    if (url.pathname === '/api/v1/jobs' && method === 'POST') {
      return postV1Jobs(nextReq);
    }
    if (url.pathname === '/api/v1/jobs' && method === 'GET') {
      return getV1Jobs(nextReq);
    }
    const jobMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(url.pathname);
    if (jobMatch && method === 'GET') {
      return getV1JobById(nextReq, { params: Promise.resolve({ id: decodeURIComponent(jobMatch[1]) }) });
    }
    if (jobMatch && method === 'DELETE') {
      return deleteV1JobById(nextReq, { params: Promise.resolve({ id: decodeURIComponent(jobMatch[1]) }) });
    }
    if (url.pathname === '/api/v1/webhooks/secrets/rotate' && method === 'POST') {
      return postV1WebhookRotate(nextReq);
    }
    return new Response(
      JSON.stringify({
        type: 'https://convert.aquilaxk.site/api-docs/errors#not-found',
        title: 'Not Found',
        status: 404,
        detail: `No route for ${method} ${url.pathname}`,
        instance: url.pathname,
      }),
      { status: 404, headers: { 'content-type': 'application/problem+json' } }
    );
  }) as typeof fetch;
}

describe('SDK packaging compatibility (dual CJS + ESM build, exports map, Python metadata & parity)', () => {
  it('builds sdk/typescript cleanly and loads identically from real CommonJS, ESM, and NodeNext TypeScript consumers', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sdk-pkg-'));
    const sdkCopy = path.join(scratch, 'node_modules', 'filefairy-sdk');
    fs.mkdirSync(path.dirname(sdkCopy), { recursive: true });
    fs.cpSync(TS_SDK_DIR, sdkCopy, { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules', 'openapi-fetch'), path.join(scratch, 'node_modules', 'openapi-fetch'));
    fs.symlinkSync(path.join(ROOT, 'node_modules', '@types'), path.join(scratch, 'node_modules', '@types'));

    const server = http.createServer((req, res) => {
      if (req.url === '/api/v1/jobs?limit=5' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jobs: [{ jobId: 'pkg_job_1', status: 'completed' }], count: 1 }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/problem+json' });
      res.end(JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404, detail: 'Missing', instance: req.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const tscBin = path.join(ROOT, 'node_modules', '.bin', 'tsc');
      const buildEnv = {
        ...process.env,
        PATH: `${path.join(ROOT, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      };
      // Execute the exact package.json build script so any quoting or emit regression fails the test.
      const pkg = JSON.parse(fs.readFileSync(path.join(sdkCopy, 'package.json'), 'utf8')) as {
        name: string;
        main: string;
        module: string;
        types: string;
        sideEffects?: boolean | string[];
        engines?: { node?: string };
        files?: string[];
        scripts: { build: string };
        exports?: { '.': { import: { default: string; types: string }; require: { default: string; types: string } } };
      };
      expect(pkg.name).toBe('filefairy-sdk');
      expect(pkg.engines?.node).toBe('>=20.0.0');
      expect(pkg.sideEffects).toBe(false);
      expect(pkg.scripts.build).toContain('--target=es2022');
      execFileSync('/bin/sh', ['-c', pkg.scripts.build], { cwd: sdkCopy, stdio: 'pipe', env: buildEnv });

      // Verify package.json build script produces dist/index.d.mts and every declared entrypoint exists.
      expect(pkg.scripts.build).toContain('dist/index.d.mts');
      expect(pkg.exports?.['.'].import.types).toBe('./dist/index.d.mts');
      expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'README.md', 'CHANGELOG.md', 'LICENSE']));
      expect(fs.existsSync(path.join(sdkCopy, 'README.md'))).toBe(true);
      expect(fs.existsSync(path.join(sdkCopy, 'CHANGELOG.md'))).toBe(true);
      const tsReadme = fs.readFileSync(path.join(sdkCopy, 'README.md'), 'utf8');
      expect(tsReadme).toContain('Node.js 20 or newer.');
      expect(tsReadme).toContain('npm install filefairy-sdk');
      expect(tsReadme).toContain('client.api');
      expect(tsReadme).not.toContain('client.generated');

      // Verify emitted declarations carry @deprecated JSDoc on legacy aliases and OpenAPI headers, and expose X-Storage-Key.
      const clientDts = fs.readFileSync(path.join(sdkCopy, 'dist', 'client.d.ts'), 'utf8');
      const indexDmts = fs.readFileSync(path.join(sdkCopy, 'dist', 'index.d.mts'), 'utf8');
      const schemaDts = fs.readFileSync(path.join(sdkCopy, 'dist', 'generated', 'schema.d.ts'), 'utf8');
      expect(indexDmts).toContain("export * from './client.js';");
      expect(clientDts).toMatch(/@deprecated[^\n]*FileFairyClientConfig[^\n]*v2\.0\.0[\s\S]*?export type EasyConvertClientConfig = FileFairyClientConfig;/);
      expect(clientDts).toMatch(/@deprecated[^\n]*FileFairyApiError[^\n]*v2\.0\.0[\s\S]*?export type EasyConvertApiError = FileFairyApiError;/);
      expect(clientDts).toMatch(/@deprecated[^\n]*FileFairyApiError[^\n]*v2\.0\.0[\s\S]*?export declare const EasyConvertApiError: typeof FileFairyApiError;/);
      expect(clientDts).toMatch(/@deprecated[^\n]*FileFairyClient[^\n]*v2\.0\.0[\s\S]*?export type EasyConvertClient = FileFairyClient;/);
      expect(clientDts).toMatch(/@deprecated[^\n]*FileFairyClient[^\n]*v2\.0\.0[\s\S]*?export declare const EasyConvertClient: typeof FileFairyClient;/);

      expect(schemaDts).toContain('"X-Storage-Key"?: string;');
      expect(schemaDts).toMatch(/@deprecated[\s\S]{0,200}"EasyConvert-Storage-Key"\?: string;/);
      for (const legacyHeader of [
        'X-EasyConvert-Signature',
        'X-EasyConvert-Timestamp',
        'X-EasyConvert-Event',
        'X-EasyConvert-Delivery',
      ]) {
        expect(schemaDts, `schema.d.ts missing @deprecated on ${legacyHeader}`).toMatch(
          new RegExp(`@deprecated[\\s\\S]{0,260}"${legacyHeader}": string;`),
        );
      }
      expect(schemaDts).not.toContain('EASYCONVERT_MAX_INPUT_PIXELS');

      // Verify packed filefairy-sdk tarball includes CHANGELOG.md, engines.node >=20.0.0, and sideEffects === false.
      const packDir = path.join(scratch, 'pack');
      fs.mkdirSync(packDir, { recursive: true });
      const packOut = execFileSync('npm', ['pack', sdkCopy, '--ignore-scripts', '--pack-destination', packDir], {
        cwd: scratch,
        encoding: 'utf8',
        env: buildEnv,
      });
      const tgzName = packOut
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.endsWith('.tgz'));
      expect(tgzName, `npm pack failed to report tarball: ${packOut}`).toBeTruthy();
      const extractDir = path.join(scratch, 'packed-sdk');
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', path.join(packDir, tgzName!), '-C', extractDir], { stdio: 'pipe' });
      const packedPkgDir = path.join(extractDir, 'package');
      expect(fs.existsSync(path.join(packedPkgDir, 'CHANGELOG.md'))).toBe(true);
      const packedChangelog = fs.readFileSync(path.join(packedPkgDir, 'CHANGELOG.md'), 'utf8');
      expect(packedChangelog).toContain('## [Unreleased]');
      expect(packedChangelog).toContain('## [1.1.0] - 2026-12-26');
      const packedManifest = JSON.parse(fs.readFileSync(path.join(packedPkgDir, 'package.json'), 'utf8')) as {
        engines?: { node?: string };
        sideEffects?: boolean;
      };
      expect(packedManifest.engines?.node).toBe('>=20.0.0');
      expect(packedManifest.sideEffects).toBe(false);
      const readmeTsMatch = /```ts\n([\s\S]*?)```/.exec(tsReadme);
      expect(readmeTsMatch, 'sdk/typescript/README.md must include a ```ts usage snippet').not.toBeNull();
      for (const rel of [
        pkg.main,
        pkg.module,
        pkg.types,
        pkg.exports?.['.'].import.default,
        pkg.exports?.['.'].import.types,
        pkg.exports?.['.'].require.default,
        pkg.exports?.['.'].require.types,
      ]) {
        expect(rel, 'missing package.json export path').toBeTruthy();
        expect(fs.existsSync(path.join(sdkCopy, rel!)), `built artifact missing: ${rel}`).toBe(true);
      }

      const execFileAsync = promisify(execFile);

      // Real CommonJS package resolution through package.json conditional exports.
      const { stdout: cjsOut } = await execFileAsync(
        process.execPath,
        [
          '-e',
          `
          const mod = require('filefairy-sdk');
          const client = new mod.FileFairyClient({ apiKey: 'ec_live_pkg_test', baseUrl: ${JSON.stringify(baseUrl)} });
          client.listJobs({ limit: 5 }).then((res) => {
            console.log(JSON.stringify({ defaultMatches: mod.default === mod.FileFairyClient && mod.EasyConvertClient === mod.FileFairyClient && mod.EasyConvertApiError === mod.FileFairyApiError, count: res.count, id: res.jobs[0].jobId }));
          });
          `,
        ],
        { cwd: scratch, encoding: 'utf8' }
      );
      expect(JSON.parse(cjsOut)).toEqual({ defaultMatches: true, count: 1, id: 'pkg_job_1' });

      // Real ESM package resolution through package.json conditional exports.
      const { stdout: esmOut } = await execFileAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import DefaultClient, { EasyConvertClient, FileFairyClient } from 'filefairy-sdk';
          const client = new DefaultClient({ apiKey: 'ec_live_pkg_test', baseUrl: ${JSON.stringify(baseUrl)} });
          const res = await client.listJobs({ limit: 5 });
          console.log(JSON.stringify({ defaultMatches: DefaultClient === FileFairyClient && EasyConvertClient === FileFairyClient, count: res.count, id: res.jobs[0].jobId }));
          `,
        ],
        { cwd: scratch, encoding: 'utf8' }
      );
      expect(JSON.parse(esmOut)).toEqual({ defaultMatches: true, count: 1, id: 'pkg_job_1' });

      // Real TypeScript NodeNext type checking for both ESM ("type": "module") and CJS consumers (prevents masquerading-as-CJS TS2351),
      // plus strict type-checking of the README usage snippet itself.
      const readmeLines = readmeTsMatch![1].trim().split('\n');
      const readmeImports = readmeLines.filter((line) => line.startsWith('import '));
      const readmeBody = readmeLines.filter((line) => !line.startsWith('import ')).map((line) => `  ${line}`);
      const consumerEntry = [
        `import DefaultClient, { EasyConvertClient, FileFairyClient, type JobDetails } from 'filefairy-sdk';`,
        `const a = new DefaultClient({ apiKey: 'ec_live_pkg_test' });`,
        `const b = new FileFairyClient({ apiKey: 'ec_live_pkg_test' });`,
        `const c = new EasyConvertClient({ apiKey: 'ec_live_pkg_test' });`,
        `const job: Promise<JobDetails> = a.getJob('pkg_job_1');`,
        `void job; void a.listJobs({ limit: 5 }); void b.cancelJob('pkg_job_1'); void c.cancelJob('pkg_job_1');`,
      ].join('\n');
      const readmeEntry = [...readmeImports, 'async function runReadmeExample(): Promise<void> {', ...readmeBody, '  void output;', '}', 'void runReadmeExample;'].join('\n');
      fs.writeFileSync(path.join(scratch, 'consumer.ts'), consumerEntry, 'utf8');
      fs.writeFileSync(path.join(scratch, 'readme-example.ts'), readmeEntry, 'utf8');
      fs.writeFileSync(
        path.join(scratch, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            target: 'ES2022',
            strict: true,
            esModuleInterop: true,
            noEmit: true,
            skipLibCheck: false,
          },
          include: ['consumer.ts', 'readme-example.ts'],
        }),
        'utf8'
      );
      for (const consumerType of ['module', 'commonjs'] as const) {
        fs.writeFileSync(path.join(scratch, 'package.json'), JSON.stringify({ name: 'sdk-consumer', type: consumerType }), 'utf8');
        execFileSync(tscBin, ['-p', 'tsconfig.json'], { cwd: scratch, stdio: 'pipe' });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);

  it('maintains ergonomic method parity between TypeScript and Python SDKs and valid pyproject.toml metadata', () => {
    const tsSource = fs.readFileSync(path.join(TS_SDK_DIR, 'src', 'client.ts'), 'utf8');
    const pySource = fs.readFileSync(path.join(PY_SDK_DIR, 'filefairy', 'client.py'), 'utf8');
    const pyproject = fs.readFileSync(path.join(PY_SDK_DIR, 'pyproject.toml'), 'utf8');

    const parityPairs: ReadonlyArray<[string, string]> = [
      ['convert(', 'def convert('],
      ['createJob(', 'def create_job('],
      ['getJob(', 'def get_job('],
      ['listJobs(', 'def list_jobs('],
      ['cancelJob(', 'def cancel_job('],
      ['retryJob(', 'def retry_job('],
      ['waitForJob(', 'def wait_for_job('],
      ['rotateWebhookSecret(', 'def rotate_webhook_secret('],
      ['download(', 'def download('],
      ['downloadStream(', 'def download_stream('],
      ['createGraphJob(', 'def create_graph_job('],
      ['uploadTus(', 'def upload_tus('],
      ['uploadMultipart(', 'def upload_multipart('],
      ['inspectArchive(', 'def inspect_archive('],
      ['createCredential(', 'def create_credential('],
      ['listCredentials(', 'def list_credentials('],
      ['deleteCredential(', 'def delete_credential('],
      ['createPreset(', 'def create_preset('],
      ['listPresets(', 'def list_presets('],
      ['getPreset(', 'def get_preset('],
      ['updatePreset(', 'def update_preset('],
      ['deletePreset(', 'def delete_preset('],
      ['createWatchedSource(', 'def create_watched_source('],
      ['listWatchedSources(', 'def list_watched_sources('],
      ['getWatchedSource(', 'def get_watched_source('],
      ['updateWatchedSource(', 'def update_watched_source('],
      ['deleteWatchedSource(', 'def delete_watched_source('],
      ['pollWatchedSource(', 'def poll_watched_source('],
      ['getUsage(', 'def get_usage('],
      ['listDlqEntries(', 'def list_dlq_entries('],
      ['getDlqEntry(', 'def get_dlq_entry('],
      ['replayDlqEntry(', 'def replay_dlq_entry('],
      ['deleteDlqEntry(', 'def delete_dlq_entry('],
      ['clearDlq(', 'def clear_dlq('],
      ['parseRetryAfterMs(', 'def compute_retry_delay_seconds('],
      ['verifyWebhookSignature(', 'def verify_webhook_signature('],
    ];
    for (const [tsMethod, pyMethod] of parityPairs) {
      expect(tsSource, `TS SDK missing ${tsMethod}`).toContain(tsMethod);
      expect(pySource, `Python SDK missing ${pyMethod}`).toContain(pyMethod);
    }

    expect(EasyConvertClient).toBe(FileFairyClient);
    expect(EasyConvertApiError).toBe(FileFairyApiError);

    const pyReadme = fs.readFileSync(path.join(PY_SDK_DIR, 'README.md'), 'utf8');
    expect(pyproject).toContain('name = "filefairy-sdk"');
    expect(pyproject).toContain('requires-python = ">=3.11"');
    expect(pyproject).toContain('Apache Software License');
    expect(pyproject).toContain('httpx2>=');
    expect(pyproject).toContain('attrs>=');
    expect(pyReadme).toContain('pip install filefairy-sdk');
  });

  it('keeps npm and PyPI publish metadata and versions synchronized across sdk/typescript, sdk/cli, and sdk/python', () => {
    const verifyScript = path.join(ROOT, 'scripts', 'verify-sdk-publish.mjs');
    const okOut = execFileSync(process.execPath, [verifyScript, '--tag', 'refs/tags/sdk-v1.1.0'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(okOut).toContain('verify-sdk-publish: ok');
    expect(okOut).toContain('version=1.1.0');

    let mismatchExitCode = 0;
    try {
      execFileSync(process.execPath, [verifyScript, '--tag', 'refs/tags/sdk-v9.9.9'], {
        cwd: ROOT,
        stdio: 'pipe',
      });
    } catch (err) {
      mismatchExitCode = (err as { status?: number }).status ?? 1;
    }
    expect(mismatchExitCode).toBe(1);
  });
});

describe('TypeScript SDK live route-handler compatibility coverage', () => {
  let savedRedis: ReturnType<typeof redisKeyStore.getRedisClient>;
  let savedUserRedis: ReturnType<typeof userStore.getRedisClient>;
  let apiKey: string;
  let apiKeyId: string;

  beforeEach(async () => {
    savedRedis = redisKeyStore.getRedisClient();
    savedUserRedis = userStore.getRedisClient();
    redisKeyStore.setRedisClient(null);
    redisKeyStore.resetStore();
    userStore.setRedisClient(null);
    userStore.resetStore();
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
    vi.stubEnv('WEBHOOK_SECRET_KEK', 'a'.repeat(64));

    const user = await userStore.createUser({
      email: `sdk-compat-${Date.now()}-${Math.random()}@example.test`,
      name: 'SDK Compat User',
      tier: 'free',
      emailVerified: true,
    });
    const generated = await redisKeyStore.generateApiKey(user.id, 'sdk-compat-key', {
      scopes: ['*'],
    });
    apiKey = generated.secretKey;
    apiKeyId = generated.key.id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    redisKeyStore.setRedisClient(savedRedis);
    userStore.setRedisClient(savedUserRedis);
  });

  it('completes live convert, job create/list/get/cancel, and webhook secret rotation against real route handlers', async () => {
    const client = new EasyConvertClient({
      apiKey,
      baseUrl: 'http://127.0.0.1:3000',
      fetch: makeLiveRouteFetch(),
    });

    // 1. Sync JSON convert
    const syncRes = await client.convert({
      file: new Blob(['name,age\nAda,36\n'], { type: 'text/csv' }),
      filename: 'people.csv',
      targetFormat: 'json',
    });
    expect(syncRes).toMatchObject({ success: true, targetFormat: 'json' });

    // 2. Sync raw binary convert
    const rawRes = await client.convert({
      file: new Blob(['name,age\nAda,36\n'], { type: 'text/csv' }),
      filename: 'people.csv',
      targetFormat: 'json',
      raw: true,
    });
    expect(rawRes).toBeInstanceOf(ArrayBuffer);
    const parsedJson = JSON.parse(new TextDecoder().decode(rawRes as ArrayBuffer)) as Array<{ name: string }>;
    expect(parsedJson[0]?.name).toBe('Ada');

    // 3. Async job lifecycle: create -> list -> get -> cancel
    const queued = await client.createJob({
      file: new Blob(['k,v\n1,2\n'], { type: 'text/csv' }),
      filename: 'queued.csv',
      targetFormat: 'json',
    });
    expect(queued.jobId).toBeTruthy();

    const listed = await client.listJobs({ limit: 10 });
    expect(listed.jobs?.some((job) => job.jobId === queued.jobId)).toBe(true);

    const details = await client.getJob(queued.jobId);
    expect(details.jobId).toBe(queued.jobId);

    const cancelled = await client.cancelJob(queued.jobId);
    expect(cancelled.status).toBe('cancelled');

    const afterCancel = await client.waitForJob(queued.jobId, { intervalMs: 5, timeoutMs: 1_000 });
    expect(afterCancel.status).toBe('cancelled');

    // 4. Webhook signing secret rotation against real route
    const rotated = await client.rotateWebhookSecret({ apiKeyId, graceSeconds: 3600 });
    expect(rotated.success).toBe(true);
    expect(rotated.secret).toBeTruthy();
    expect(rotated.graceSeconds).toBe(3600);

    // 5. RFC 7807 error propagation (404 missing job)
    await expect(client.getJob('job-nonexistent-999')).rejects.toMatchObject({
      name: 'FileFairyApiError',
      status: 404,
      problem: expect.objectContaining({ status: 404 }),
    });
  });

  it('rejects waitForJob on timeout and parses 429 rate-limit ProblemDetails cleanly', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/v1/jobs/job_slow')) {
        return new Response(JSON.stringify({ jobId: 'job_slow', status: 'active' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          type: 'https://convert.aquilaxk.site/api-docs/errors#rate-limited',
          title: 'Too Many Requests',
          status: 429,
          detail: 'Rate limit exceeded',
          instance: '/api/v1/jobs/job_rate',
        }),
        { status: 429, headers: { 'content-type': 'application/problem+json', 'retry-after': '5' } }
      );
    });
    const client = new EasyConvertClient({ apiKey, baseUrl: 'http://127.0.0.1:3000', fetch: mockFetch });

    await expect(client.waitForJob('job_slow', { intervalMs: 25, timeoutMs: 10 })).rejects.toThrow(/did not finish/);

    let caught: unknown;
    try {
      await client.getJob('job_rate');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FileFairyApiError);
    expect(caught).toBeInstanceOf(EasyConvertApiError);
    expect((caught as EasyConvertApiError).status).toBe(429);
    expect((caught as EasyConvertApiError).problem?.detail).toBe('Rate limit exceeded');
  });

  it('prefers X-Storage-Key over deprecated EasyConvert-Storage-Key in uploadTus and falls back cleanly', async () => {
    const runTusWithHeaders = async (patchHeaders: Record<string, string>) => {
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'POST') {
          return new Response(null, {
            status: 201,
            headers: {
              Location: '/api/v1/uploads/tus_hdr_1',
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': '0',
            },
          });
        }
        if (method === 'PATCH') {
          return new Response(null, {
            status: 204,
            headers: {
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': '5',
              ...patchHeaders,
            },
          });
        }
        return new Response(null, { status: 404 });
      });

      const client = new FileFairyClient({
        apiKey,
        baseUrl: 'http://127.0.0.1:3000',
        fetch: mockFetch,
      });
      return client.uploadTus(new Blob(['hello'], { type: 'text/plain' }), { filename: 'hello.txt', chunkSize: 1024 });
    };

    const both = await runTusWithHeaders({
      'X-Storage-Key': 'uploads/u/preferred.txt',
      'EasyConvert-Storage-Key': 'uploads/u/legacy.txt',
    });
    expect(both.storageKey).toBe('uploads/u/preferred.txt');

    const modernOnly = await runTusWithHeaders({
      'X-Storage-Key': 'uploads/u/modern-only.txt',
    });
    expect(modernOnly.storageKey).toBe('uploads/u/modern-only.txt');

    const legacyOnly = await runTusWithHeaders({
      'EasyConvert-Storage-Key': 'uploads/u/legacy-only.txt',
    });
    expect(legacyOnly.storageKey).toBe('uploads/u/legacy-only.txt');
  });
});
