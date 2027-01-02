import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseArgs, parseCliRetryDelayMs, runCli, signSignedUrl } from '../sdk/cli/src/cli.mjs';
import { verifySignedUrlSignature } from '../src/lib/signed-urls/verify';

const CLI_ROOT = path.resolve(__dirname, '../sdk/cli');

async function invokeCli(argv: string[], env: Record<string, string | undefined> = {}) {
  let out = '';
  let err = '';
  const exitCode = await runCli(argv, {
    stdout: (chunk: string) => {
      out += chunk;
    },
    stderr: (chunk: string) => {
      err += chunk;
    },
    env,
  });
  return { exitCode, stdout: out, stderr: err };
}

describe('FileFairy zero-dependency CLI (sdk/cli)', () => {
  let tmpDir: string;
  let server: http.Server | undefined;
  let baseUrl = '';
  const receivedRequests: Array<{ method: string; url: string; auth?: string; bodyText: string }> = [];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-cli-test-'));
    receivedRequests.length = 0;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function startStubServer(handler: http.RequestListener) {
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyBuf = Buffer.concat(chunks);
      (req as unknown as { rawBody: Buffer }).rawBody = bodyBuf;
      receivedRequests.push({
        method: req.method || '',
        url: req.url || '',
        auth: req.headers.authorization,
        bodyText: bodyBuf.toString('utf8', 0, Math.min(bodyBuf.length, 4096)),
      });
      handler(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  it('declares zero runtime dependencies and executes bin/filefairy.mjs --help cleanly', async () => {
    const pkgText = await fs.readFile(path.join(CLI_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgText) as {
      name: string;
      version: string;
      type: string;
      engines?: { node?: string };
      sideEffects?: boolean | string[];
      files?: string[];
      publishConfig?: { access?: string; provenance?: boolean; registry?: string };
      dependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe('filefairy-cli');
    expect(pkg.version).toBe('1.1.0');
    expect(pkg.type).toBe('module');
    expect(pkg.engines?.node).toBe('>=20.0.0');
    expect(pkg.sideEffects).toEqual(['./bin/filefairy.mjs']);
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.files).toEqual(expect.arrayContaining(['bin', 'src', 'README.md', 'CHANGELOG.md', 'LICENSE']));
    expect(pkg.publishConfig).toEqual({
      access: 'public',
      provenance: true,
      registry: 'https://registry.npmjs.org/',
    });

    const packOut = execFileSync('npm', ['pack', CLI_ROOT, '--pack-destination', tmpDir], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    const tgzName = packOut
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.endsWith('.tgz'));
    expect(tgzName, `npm pack failed to report tarball: ${packOut}`).toBeTruthy();

    const extractDir = path.join(tmpDir, 'packed-cli');
    await fs.mkdir(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', path.join(tmpDir, tgzName!), '-C', extractDir], { stdio: 'pipe' });
    const packedDir = path.join(extractDir, 'package');

    const packedFiles: string[] = [];
    const walk = async (dir: string, rel = ''): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), nextRel);
        else packedFiles.push(nextRel);
      }
    };
    await walk(packedDir);
    expect(packedFiles).toEqual(expect.arrayContaining(['package.json', 'CHANGELOG.md', 'README.md', 'LICENSE', 'bin/filefairy.mjs', 'src/cli.mjs']));

    const packedPkg = JSON.parse(await fs.readFile(path.join(packedDir, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
      sideEffects?: string[];
    };
    expect(packedPkg.engines?.node).toBe('>=20.0.0');
    expect(packedPkg.sideEffects).toEqual(['./bin/filefairy.mjs']);

    for (const rel of packedFiles) {
      const content = await fs.readFile(path.join(packedDir, rel), 'utf8');
      expect(content.toLowerCase(), `packed filefairy-cli/${rel} must not contain legacy brand strings`).not.toContain('easyconvert');
    }

    const helpOut = execFileSync(process.execPath, [path.join(CLI_ROOT, 'bin/filefairy.mjs'), '--help'], {
      encoding: 'utf8',
    });
    expect(helpOut).toContain('filefairy convert <input>');
    expect(helpOut).toContain('filefairy signed-url sign');
  });

  it('parses flags cleanly and masks secrets on errors', async () => {
    const parsed = parseArgs(['convert', 'in.png', '--to=webp', '--out', 'out.webp', '--json']);
    expect(parsed.positionals).toEqual(['convert', 'in.png']);
    expect(parsed.flags.to).toBe('webp');
    expect(parsed.flags.out).toBe('out.webp');
    expect(parsed.flags.json).toBe(true);

    const leakedKey = 'ff_sandbox_supersecretkey0123456789';
    await startStubServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: `Rejected token ${leakedKey}` }));
    });
    const errRes = await invokeCli(['jobs', 'status', 'job_123', '--api-key', leakedKey, '--base-url', baseUrl]);
    expect(errRes.exitCode).toBe(1);
    expect(errRes.stderr).not.toContain(leakedKey);
    expect(errRes.stderr).toContain('***');
  });

  it('generates valid HMAC signed URLs locally matching verifySignedUrlSignature without leaking secret', async () => {
    const signingSecret = 'signing-secret-must-never-echo-xyz';
    const jobJson = JSON.stringify({
      tasks: {
        src: { operation: 'import/url', url: 'https://public.example.org/pic.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'webp' },
        out: { operation: 'export/url', input: 'conv' },
      },
    });
    const futureExp = String(Math.floor(Date.now() / 1000) + 600);

    const signed = signSignedUrl({
      baseUrl: 'https://convert.aquilaxk.site',
      baseId: 'su_0123456789abcdef',
      secret: signingSecret,
      jobJson,
      cacheKey: 'thumb:v1',
      exp: futureExp,
      inline: true,
    });
    const urlObj = new URL(signed.url);
    expect(urlObj.pathname).toBe('/api/v1/signed-urls/su_0123456789abcdef/run');
    expect(urlObj.searchParams.get('cache_key')).toBe('thumb:v1');
    expect(urlObj.searchParams.get('exp')).toBe(futureExp);
    expect(urlObj.searchParams.get('inline')).toBe('1');

    const verified = verifySignedUrlSignature({
      baseId: 'su_0123456789abcdef',
      signingSecret,
      rawJobParam: urlObj.searchParams.get('job')!,
      signature: urlObj.searchParams.get('s')!,
      cacheKey: urlObj.searchParams.get('cache_key') ?? undefined,
      exp: urlObj.searchParams.get('exp') ?? undefined,
    });
    expect(verified.ok).toBe(true);

    const cliOut = await invokeCli([
      'signed-url',
      'sign',
      '--base-id',
      'su_noexp',
      '--secret',
      signingSecret,
      '--job',
      jobJson,
    ]);
    expect(cliOut.exitCode).toBe(0);
    expect(cliOut.stdout).not.toContain(signingSecret);
    expect(cliOut.stderr).not.toContain(signingSecret);
    const cliUrl = new URL(cliOut.stdout.trim());
    const verifiedNoExp = verifySignedUrlSignature({
      baseId: 'su_noexp',
      signingSecret,
      rawJobParam: cliUrl.searchParams.get('job')!,
      signature: cliUrl.searchParams.get('s')!,
    });
    expect(verifiedNoExp.ok).toBe(true);
  });

  it('executes convert, jobs create/status/wait/delete, and formats against HTTP endpoints', async () => {
    const apiKey = 'ec_live_clitesttoken000111222';
    let pollCount = 0;
    await startStubServer((req, res) => {
      const u = new URL(req.url || '/', baseUrl);
      if (req.method === 'POST' && u.pathname === '/api/v1/convert') {
        if (u.searchParams.get('raw') === 'true') {
          res.writeHead(200, { 'Content-Type': 'image/webp' });
          res.end(Buffer.from('RAW-WEBP-OUT'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, targetFormat: 'jpg', size: 42 }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/api/v1/jobs') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, jobId: 'job_cli_1', status: 'waiting' }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/v1/jobs/job_cli_1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobId: 'job_cli_1', status: 'active' }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/v1/jobs/job_cli_1/wait') {
        pollCount += 1;
        if (pollCount < 2) {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jobId: 'job_cli_1', status: 'active', timedOut: true }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jobId: 'job_cli_1',
            status: 'completed',
            result: { downloadUrl: '/api/storage/file/res.pdf' },
          })
        );
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/v1/jobs/job_failed/wait') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobId: 'job_failed', status: 'failed', failedReason: 'Bad file' }));
        return;
      }
      if (req.method === 'DELETE' && u.pathname === '/api/v1/jobs/job_cli_1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, deleted: true }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/formats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            count: 1,
            pairs: [{ source: u.searchParams.get('source'), target: u.searchParams.get('target') }],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const inFile = path.join(tmpDir, 'photo.png');
    const outFile = path.join(tmpDir, 'photo.webp');
    const jobFile = path.join(tmpDir, 'job.json');
    await fs.writeFile(inFile, Buffer.from('FAKE-PNG-INPUT'));
    await fs.writeFile(jobFile, JSON.stringify({ targetFormat: 'pdf' }));

    const env = { FILEFAIRY_API_KEY: apiKey, FILEFAIRY_BASE_URL: baseUrl };

    const convOut = await invokeCli(['convert', inFile, '--to', 'webp', '--out', outFile], env);
    expect(convOut.exitCode).toBe(0);
    expect(await fs.readFile(outFile, 'utf8')).toBe('RAW-WEBP-OUT');

    const convJson = await invokeCli(['convert', inFile, '--to', 'jpg'], env);
    expect(convJson.exitCode).toBe(0);
    expect(JSON.parse(convJson.stdout).targetFormat).toBe('jpg');

    const jobCreate = await invokeCli(['jobs', 'create', '--file', jobFile], env);
    expect(jobCreate.exitCode).toBe(0);
    expect(JSON.parse(jobCreate.stdout).jobId).toBe('job_cli_1');

    const jobStatus = await invokeCli(['jobs', 'status', 'job_cli_1'], env);
    expect(jobStatus.exitCode).toBe(0);
    expect(JSON.parse(jobStatus.stdout).status).toBe('active');

    const jobWait = await invokeCli(['jobs', 'wait', 'job_cli_1', '--timeout', '5', '--interval', '20'], env);
    expect(jobWait.exitCode).toBe(0);
    expect(JSON.parse(jobWait.stdout).status).toBe('completed');
    expect(pollCount).toBe(2);
    expect(receivedRequests.some((r) => r.url.startsWith('/api/v1/jobs/job_cli_1/wait?timeout='))).toBe(true);

    const jobWaitFailed = await invokeCli(['jobs', 'wait', 'job_failed', '--timeout', '5', '--interval', '20'], env);
    expect(jobWaitFailed.exitCode).toBe(1);

    const jobDel = await invokeCli(['jobs', 'delete', 'job_cli_1'], env);
    expect(jobDel.exitCode).toBe(0);
    expect(JSON.parse(jobDel.stdout).deleted).toBe(true);

    const formatsRes = await invokeCli(['formats', '--from', 'png', '--to', 'webp'], env);
    expect(formatsRes.exitCode).toBe(0);
    expect(JSON.parse(formatsRes.stdout).pairs[0]).toEqual({ source: 'png', target: 'webp' });
    expect(receivedRequests.every((r) => !r.url.includes(apiKey))).toBe(true);
    expect(receivedRequests.find((r) => r.url.startsWith('/api/v1/jobs'))?.auth).toBe(`Bearer ${apiKey}`);
  });

  it('does not send Authorization header to cross-origin downloadUrl after async 202 convert', async () => {
    const apiKey = 'ec_live_crossorigintest001';
    const cdnAuthHeaders: Array<string | undefined> = [];
    const cdnServer = http.createServer((req, res) => {
      cdnAuthHeaders.push(req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'image/webp' });
      res.end(Buffer.from('CROSS-ORIGIN-CDN-WEBP'));
    });
    await new Promise<void>((resolve) => cdnServer.listen(0, '127.0.0.1', () => resolve()));
    const cdnPort = (cdnServer.address() as AddressInfo).port;
    const cdnUrl = `http://127.0.0.1:${cdnPort}/signed-cdn-output.webp`;

    try {
      await startStubServer((req, res) => {
        const u = new URL(req.url || '/', baseUrl);
        if (req.method === 'POST' && u.pathname === '/api/v1/convert') {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, jobId: 'job_async_cdn', status: 'waiting' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/api/v1/jobs/job_async_cdn/wait') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jobId: 'job_async_cdn',
              status: 'completed',
              result: { downloadUrl: cdnUrl },
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const inFile = path.join(tmpDir, 'async.png');
      const outFile = path.join(tmpDir, 'async.webp');
      await fs.writeFile(inFile, Buffer.from('ASYNC-PNG-IN'));
      const res = await invokeCli(['convert', inFile, '--to', 'webp', '--out', outFile], {
        FILEFAIRY_API_KEY: apiKey,
        FILEFAIRY_BASE_URL: baseUrl,
      });
      expect(res.exitCode).toBe(0);
      expect(await fs.readFile(outFile, 'utf8')).toBe('CROSS-ORIGIN-CDN-WEBP');
      expect(cdnAuthHeaders).toEqual([undefined]);
    } finally {
      await new Promise<void>((resolve) => cdnServer.close(() => resolve()));
    }
  });

  it('executes presets, watched-sources, storage-credentials, sandbox-hashes, archives inspect, and ocr-languages subcommands', async () => {
    const apiKey = 'ec_live_cliresources001';
    const archivePw = 'super-secret-zip-pass';
    const validSha = 'a'.repeat(64);
    const seen: Array<{ method: string; path: string; contentType: string | undefined }> = [];

    await startStubServer((req, res) => {
      const u = new URL(req.url || '/', baseUrl);
      seen.push({ method: req.method || '', path: u.pathname, contentType: req.headers['content-type'] });
      if (u.pathname === '/api/v1/presets' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, presets: [{ id: 'pre_1' }] }));
        return;
      }
      if (u.pathname === '/api/v1/presets' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, preset: { id: 'pre_2' } }));
        return;
      }
      if (u.pathname === '/api/v1/presets/pre_1' && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'DELETE')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id: 'pre_1', method: req.method }));
        return;
      }
      if (u.pathname === '/api/v1/watched-sources' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, watchedSources: [{ id: 'ws_1' }] }));
        return;
      }
      if (u.pathname === '/api/v1/watched-sources/ws_1' && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'DELETE')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id: 'ws_1', method: req.method }));
        return;
      }
      if (u.pathname === '/api/v1/watched-sources/ws_1/poll' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, polled: true }));
        return;
      }
      if (u.pathname === '/api/v1/storage/credentials' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, credentials: [{ id: 'cred_1' }] }));
        return;
      }
      if (u.pathname === '/api/v1/storage/credentials/cred_1' && req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, deleted: true }));
        return;
      }
      if (u.pathname === '/api/v1/sandbox/hashes' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, hashes: [{ hash: validSha }] }));
        return;
      }
      if (u.pathname === `/api/v1/sandbox/hashes/${validSha}` && req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, deleted: true }));
        return;
      }
      if (u.pathname === '/api/v1/archives/inspect' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, entries: [{ path: 'readme.txt', size: 12 }] }));
        return;
      }
      if (u.pathname === '/api/v1/ocr/languages' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, languages: [{ code: 'eng' }, { code: 'kor' }] }));
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const payloadFile = path.join(tmpDir, 'resource.json');
    const archiveFile = path.join(tmpDir, 'sample.zip');
    await fs.writeFile(payloadFile, JSON.stringify({ name: 'demo' }));
    await fs.writeFile(archiveFile, Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'latin1'));
    const env = { FILEFAIRY_API_KEY: apiKey, FILEFAIRY_BASE_URL: baseUrl };

    expect((await invokeCli(['presets', 'list'], env)).exitCode).toBe(0);
    expect((await invokeCli(['presets', 'get', 'pre_1'], env)).exitCode).toBe(0);
    expect((await invokeCli(['presets', 'create', '--file', payloadFile], env)).exitCode).toBe(0);
    expect((await invokeCli(['presets', 'update', 'pre_1', '--file', payloadFile], env)).exitCode).toBe(0);
    expect((await invokeCli(['presets', 'delete', 'pre_1'], env)).exitCode).toBe(0);

    expect((await invokeCli(['watched-sources', 'list'], env)).exitCode).toBe(0);
    expect((await invokeCli(['watched-sources', 'get', 'ws_1'], env)).exitCode).toBe(0);
    expect((await invokeCli(['watched-sources', 'create', '--file', payloadFile], env)).exitCode).toBe(0);
    expect((await invokeCli(['watched-sources', 'update', 'ws_1', '--file', payloadFile], env)).exitCode).toBe(0);
    expect((await invokeCli(['watched-sources', 'poll', 'ws_1'], env)).exitCode).toBe(0);
    expect((await invokeCli(['watched-sources', 'delete', 'ws_1'], env)).exitCode).toBe(0);

    expect((await invokeCli(['storage-credentials', 'list'], env)).exitCode).toBe(0);
    expect((await invokeCli(['storage-credentials', 'create', '--file', payloadFile], env)).exitCode).toBe(0);
    expect((await invokeCli(['storage-credentials', 'delete', 'cred_1'], env)).exitCode).toBe(0);

    expect((await invokeCli(['sandbox-hashes', 'list'], env)).exitCode).toBe(0);
    expect((await invokeCli(['sandbox-hashes', 'register', validSha, '--label', 'sample'], env)).exitCode).toBe(0);
    expect((await invokeCli(['sandbox-hashes', 'delete', validSha], env)).exitCode).toBe(0);
    expect((await invokeCli(['sandbox-hashes', 'register', 'not-a-sha'], env)).exitCode).toBe(1);

    const archMultipart = await invokeCli(['archives', 'inspect', archiveFile, '--password', archivePw], env);
    expect(archMultipart.exitCode).toBe(0);
    expect(JSON.parse(archMultipart.stdout).entries[0].path).toBe('readme.txt');
    const archKey = await invokeCli(['archives', 'inspect', '--storage-key', 'uploads/u/a.zip', '--password', archivePw], env);
    expect(archKey.exitCode).toBe(0);

    const ocrRes = await invokeCli(['ocr-languages'], env);
    expect(ocrRes.exitCode).toBe(0);
    expect(JSON.parse(ocrRes.stdout).languages).toHaveLength(2);

    // Ensure archive password is redacted if an error occurs
    const badArch = await invokeCli(['archives', 'inspect', '/nonexistent/path.zip', '--password', archivePw], env);
    expect(badArch.exitCode).toBe(1);
    expect(badArch.stderr).not.toContain(archivePw);

    expect(seen.some((r) => r.method === 'POST' && r.path === '/api/v1/watched-sources/ws_1/poll')).toBe(true);
    expect(seen.some((r) => r.method === 'GET' && r.path === '/api/v1/ocr/languages')).toBe(true);
  });

  it('exposes Retry-After delay parsing and honors Retry-After on retries', async () => {
    expect(parseCliRetryDelayMs('3')).toBe(3000);
    expect(parseCliRetryDelayMs('999')).toBe(30_000);
    expect(parseCliRetryDelayMs('0')).toBe(0);
    expect(parseCliRetryDelayMs('not-a-date', 2, 250)).toBe(1000);
    expect(parseCliRetryDelayMs(null, 10, 250)).toBe(30_000);
    const futureDelay = parseCliRetryDelayMs(new Date(Date.now() + 5_000).toUTCString());
    expect(futureDelay).toBeGreaterThan(0);
    expect(futureDelay).toBeLessThanOrEqual(30_000);

    const apiKey = 'ec_live_cliretry001';
    let attempts = 0;
    await startStubServer((req, res) => {
      const u = new URL(req.url || '/', baseUrl);
      if (req.method === 'GET' && u.pathname === '/api/keys/usage') {
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(429, { 'Content-Type': 'application/problem+json', 'Retry-After': '0' });
          res.end(JSON.stringify({ title: 'Too Many Requests', status: 429, detail: 'Slow down' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, usage: { tier: 'free', remaining: 3 }, charges: [] }));
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const env = { FILEFAIRY_API_KEY: apiKey, FILEFAIRY_BASE_URL: baseUrl };
    const retried = await invokeCli(['usage', '--max-retries', '1'], env);
    expect(retried.exitCode).toBe(0);
    expect(JSON.parse(retried.stdout).usage.remaining).toBe(3);
    expect(attempts).toBe(2);
    expect(receivedRequests).toHaveLength(2);
  });

  it('executes usage and dlq subcommands against HTTP endpoints', async () => {
    const apiKey = 'ec_live_clidlq001';
    const seen: Array<{ method: string; path: string; query: string }> = [];

    await startStubServer((req, res) => {
      const u = new URL(req.url || '/', baseUrl);
      seen.push({ method: req.method || '', path: u.pathname, query: u.search });
      if (req.method === 'GET' && u.pathname === '/api/keys/usage') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, usage: { tier: 'free', remaining: 9 }, charges: [] }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/webhooks/dlq') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, total: 1, entries: [{ id: 'dlq/1' }] }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/webhooks/dlq/dlq%2F1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, entry: { id: 'dlq/1', status: 'failed' } }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/api/webhooks/dlq/dlq%2F1/replay') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, deliveryId: 'dlq/1', statusCode: 200 }));
        return;
      }
      if (req.method === 'DELETE' && u.pathname === '/api/webhooks/dlq') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'cleared' }));
        return;
      }
      if (req.method === 'DELETE' && u.pathname === '/api/webhooks/dlq/dlq%2F1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'deleted' }));
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const env = { FILEFAIRY_API_KEY: apiKey, FILEFAIRY_BASE_URL: baseUrl };
    const usageRes = await invokeCli(['usage'], env);
    expect(usageRes.exitCode).toBe(0);
    expect(JSON.parse(usageRes.stdout).usage.remaining).toBe(9);

    const listRes = await invokeCli(['dlq', 'list', '--limit', '5', '--offset', '1'], env);
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout).total).toBe(1);
    expect(seen.find((r) => r.path === '/api/webhooks/dlq')?.query).toBe('?limit=5&offset=1');

    const aliasRes = await invokeCli(['webhooks', 'dlq', 'list'], env);
    expect(aliasRes.exitCode).toBe(0);

    const getRes = await invokeCli(['dlq', 'get', 'dlq/1'], env);
    expect(getRes.exitCode).toBe(0);
    expect(JSON.parse(getRes.stdout).entry.id).toBe('dlq/1');

    const replayRes = await invokeCli(['dlq', 'replay', 'dlq/1'], env);
    expect(replayRes.exitCode).toBe(0);
    expect(JSON.parse(replayRes.stdout).statusCode).toBe(200);

    const deleteRes = await invokeCli(['dlq', 'delete', 'dlq/1'], env);
    expect(deleteRes.exitCode).toBe(0);

    const clearRes = await invokeCli(['dlq', 'clear'], env);
    expect(clearRes.exitCode).toBe(0);
    expect(JSON.parse(clearRes.stdout).message).toBe('cleared');

    const invalidLimit = await invokeCli(['dlq', 'list', '--limit', '0'], env);
    expect(invalidLimit.exitCode).toBe(1);
    expect(invalidLimit.stderr).toContain('--limit');

    expect(seen.some((r) => r.method === 'DELETE' && r.path === '/api/webhooks/dlq')).toBe(true);
    expect(seen.some((r) => r.method === 'POST' && r.path === '/api/webhooks/dlq/dlq%2F1/replay')).toBe(true);
    expect(receivedRequests.every((r) => r.auth === `Bearer ${apiKey}`)).toBe(true);
  });

  it('rotates webhook secrets via POST /api/v1/webhooks/secrets/rotate with --json, human output, retries, and error redaction', async () => {
    const apiKey = 'ff_live_rotate_test_key_001';
    const rotatedSecret = `whsec_${'ab'.repeat(32)}`;
    const leakedErrorSecret = `whsec_${'cd'.repeat(32)}`;
    const rotateRequests: Array<{ body: Record<string, unknown>; idempotencyKey?: string; auth?: string }> = [];
    let retryAttempts = 0;

    await startStubServer((req, res) => {
      const u = new URL(req.url || '/', baseUrl);
      if (req.method === 'POST' && u.pathname === '/api/v1/webhooks/secrets/rotate') {
        const bodyText = ((req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0)).toString('utf8');
        const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        rotateRequests.push({
          body: parsed,
          idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
          auth: req.headers.authorization,
        });
        if (parsed.endpointId === 'ep_retry_once' && retryAttempts === 0) {
          retryAttempts += 1;
          res.writeHead(503, { 'Content-Type': 'application/problem+json', 'Retry-After': '0' });
          res.end(JSON.stringify({ detail: 'Transient unavailable' }));
          return;
        }
        if (parsed.endpointId === 'ep_error_leak') {
          res.writeHead(500, { 'Content-Type': 'application/problem+json' });
          res.end(JSON.stringify({ detail: `Failed with key ${apiKey} and secret ${leakedErrorSecret}` }));
          return;
        }
        const graceSeconds = typeof parsed.graceSeconds === 'number' ? parsed.graceSeconds : 86400;
        const expiresAt = Date.UTC(2027, 0, 3, 0, 0, 0);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            secret: rotatedSecret,
            expiresAt,
            graceSeconds,
            previousExpiresAt: expiresAt,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const env = { FILEFAIRY_API_KEY: apiKey, FILEFAIRY_BASE_URL: baseUrl };

    // Help text advertises webhook secret rotation
    const helpRes = await invokeCli(['--help'], env);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('filefairy webhooks secrets rotate');

    // JSON output with --endpoint-id and --grace-hours
    const jsonRes = await invokeCli(
      ['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_123', '--grace-hours', '24', '--json'],
      env
    );
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toBe('');
    const jsonBody = JSON.parse(jsonRes.stdout) as { success: boolean; secret: string; graceSeconds: number };
    expect(jsonBody.success).toBe(true);
    expect(jsonBody.secret).toBe(rotatedSecret);
    expect(jsonBody.graceSeconds).toBe(86400);
    expect(rotateRequests[0]).toEqual({
      body: { endpointId: 'ep_123', graceSeconds: 86400 },
      idempotencyKey: undefined,
      auth: `Bearer ${apiKey}`,
    });

    // Human output with --api-key-id and --grace-seconds
    const humanRes = await invokeCli(
      ['webhooks', 'secrets', 'rotate', '--api-key-id', 'key_456', '--grace-seconds', '3600'],
      env
    );
    expect(humanRes.exitCode).toBe(0);
    expect(humanRes.stdout).toContain('Webhook secret rotated successfully.');
    expect(humanRes.stdout).toContain(`New secret: ${rotatedSecret}`);
    expect(humanRes.stdout).toContain('Grace period: 3600s');
    expect(humanRes.stdout).toContain('2027-01-03T00:00:00.000Z');
    expect(humanRes.stdout).not.toContain(apiKey);
    expect(rotateRequests[1].body).toEqual({ apiKeyId: 'key_456', graceSeconds: 3600 });

    // Idempotent retry on 503 with explicit --idempotency-key
    const retryRes = await invokeCli(
      ['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_retry_once', '--idempotency-key', 'idem-rot-1', '--max-retries', '1', '--json'],
      env
    );
    expect(retryRes.exitCode).toBe(0);
    expect(retryAttempts).toBe(1);
    expect(rotateRequests[2].idempotencyKey).toBe('idem-rot-1');
    expect(rotateRequests[3].idempotencyKey).toBe('idem-rot-1');

    // Error log redaction: never leak API key or any whsec_* secret in stderr
    const errLeak = await invokeCli(
      ['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_error_leak'],
      env
    );
    expect(errLeak.exitCode).toBe(1);
    expect(errLeak.stderr).not.toContain(apiKey);
    expect(errLeak.stderr).not.toContain(leakedErrorSecret);
    expect(errLeak.stderr).toContain('***');

    // Client-side validation refusals (zero network requests sent)
    const countBefore = rotateRequests.length;
    expect((await invokeCli(['webhooks', 'secrets', 'rotate'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_1', '--api-key-id', 'key_1'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_1', '--grace-seconds', '120', '--grace-hours', '1'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_1', '--grace-seconds', '59'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_1', '--grace-seconds', '604801'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_1', '--grace-hours', '0'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'rotate', '--endpoint-id', 'ep_1', '--grace-hours', '169'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'secrets', 'list'], env)).exitCode).toBe(1);
    expect((await invokeCli(['webhooks', 'unknown'], env)).exitCode).toBe(1);
    expect(rotateRequests.length).toBe(countBefore);
  });
});
