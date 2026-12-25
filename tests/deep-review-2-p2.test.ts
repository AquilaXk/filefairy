import { describe, it, expect, vi, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { FileFairyClient } from '../sdk/typescript/src/client';
import { runCli } from '../sdk/cli/src/cli.mjs';
import { V1_CORS_ALLOW_HEADERS, V1_CORS_EXPOSE_HEADERS } from '@/lib/api/v1-cors';
import { extractApiKeySecret } from '@/lib/api-keys/extract-secret';
import { middleware } from '@/middleware';
import { getMessages, getMessagesSync } from '@/lib/i18n/server';
import { collectQueueJobIds } from '@/lib/queue/queue-queries';
import { DistributedBullMQAdapter } from '@/lib/queue/bullmq-engine';
import { PURGE_DEAD_LETTERS_LUA_SCRIPT } from '@/lib/queue/lua-scripts';
import { RedisGraphScheduler } from '@/lib/queue/graph/redis-scheduler';
import { KeyStore } from '@/lib/api-keys/key-store';
import { RedisKeyStore } from '@/lib/api-keys/redis-key-store';
import { scriptOf, itemizeParagraph, COMMON_SCRIPT } from '@/lib/conversions/text-shaping/itemize';
import { sniffZipPackage, ownSignatureVerdict } from '@/lib/format-signatures';
import { writeIndexedPng } from '@/lib/conversions/png-palette-quantizer';
import { XmlSaxParser } from '@/lib/xml/sax-parser';
import { forEachContentToken } from '@/lib/conversions/pdf-content-tokens';
import { buildCffTable } from '@/lib/conversions/font-outlines';
import { parsePptxSlideSceneGraph } from '@/lib/conversions/office/pptx-scene';
import { discoverRedisTestSuites } from '../scripts/run-redis-tests.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const workerHealthcheck = require('../scripts/worker-healthcheck.js') as {
  parseRedisTarget: (env?: Record<string, string | undefined>) => {
    host: string;
    port: number;
    tls: boolean;
    username?: string;
    password?: string;
  } | null;
  checkRedisConnectivity: (
    hostOrTarget: string | { host: string; port: number; tls?: boolean; username?: string; password?: string },
    portArg?: number,
    timeoutMs?: number
  ) => Promise<boolean>;
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P2-01: TypeScript SDK response typing and upload/format helpers', () => {
  const BASE_URL = 'https://api.filefairy.test';
  const API_KEY = 'ec_live_p2_test_key_123456';

  it('returns server-aligned listJobs shape (success, total, nextCursor, jobs) and typed management responses', async () => {
    const seen: Array<{ method: string; url: string; headers: Headers }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : input instanceof URL ? input.toString() : String(input);
      const method = (req ? req.method : init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(req ? req.headers : init?.headers);
      seen.push({ method, url, headers });
      const parsed = new URL(url);

      if (method === 'GET' && parsed.pathname === '/api/v1/jobs') {
        return new Response(
          JSON.stringify({
            success: true,
            total: 1,
            nextCursor: 'cur_2',
            jobs: [{ jobId: 'job_1', status: 'completed', sourceFormat: 'png', targetFormat: 'webp' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'GET' && parsed.pathname === '/api/formats') {
        return new Response(
          JSON.stringify({ success: true, count: 1, formats: {}, categories: {}, engines: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'GET' && parsed.pathname === '/api/v1/signed-urls/su_1') {
        return new Response(
          JSON.stringify({ success: true, signedUrl: { id: 'su_1', name: 'Thumbnails' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'HEAD' && parsed.pathname === '/api/v1/uploads/tus_42') {
        return new Response(null, {
          status: 200,
          headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '1024', 'Upload-Length': '4096' },
        });
      }
      if (method === 'DELETE' && parsed.pathname === '/api/v1/uploads/tus_42') {
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE' && parsed.pathname === '/api/v1/uploads/direct/mp_99') {
        return new Response(null, { status: 204 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const client = new FileFairyClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });

    const jobsPage = await client.listJobs({ limit: 10 });
    expect(jobsPage.success).toBe(true);
    expect(jobsPage.total).toBe(1);
    expect(jobsPage.nextCursor).toBe('cur_2');
    expect(jobsPage.jobs?.[0]?.jobId).toBe('job_1');

    const formats = await client.listFormats({ category: 'image', source: 'png', target: 'webp', engine: 'easyconvert' });
    expect(formats.count).toBe(1);
    const fmtUrl = new URL(seen.find((r) => r.url.includes('/api/formats'))!.url);
    expect(fmtUrl.searchParams.get('category')).toBe('image');
    expect(fmtUrl.searchParams.get('engine')).toBe('easyconvert');

    const su = await client.getSignedUrl('su_1');
    expect(su.signedUrl?.id).toBe('su_1');

    const offsetInfo = await client.getTusUploadOffset('tus_42');
    expect(offsetInfo).toEqual({ offset: 1024, length: 4096 });
    await expect(client.terminateTusUpload('tus_42')).resolves.toBeUndefined();
    await expect(client.abortMultipartUpload('mp_99')).resolves.toBeUndefined();
  });

  it('rejects empty secret and negative tolerance in verifyWebhookSignature and allows empty deliveryId for legacy mode', async () => {
    const now = Math.floor(Date.now() / 1000);
    const payload = '{"event":"job.completed"}';
    const secret = 'whsec_test';
    const legacyHex = crypto.createHmac('sha256', secret).update(`${now}.${payload}`).digest('hex');

    expect(await FileFairyClient.verifyWebhookSignature(payload, legacyHex, now, '')).toBe(false);
    expect(await FileFairyClient.verifyWebhookSignature(payload, legacyHex, now, secret, -1)).toBe(false);
    expect(await FileFairyClient.verifyWebhookSignature(payload, legacyHex, Number.NaN, secret)).toBe(false);
    expect(await FileFairyClient.verifyWebhookSignature(payload, legacyHex, now, secret, 300, '')).toBe(true);
  });
});

describe('P2-02: X-Request-Id, case-insensitive Bearer parsing, CLI options/retries, and SDK parity', () => {
  it('exposes and allows X-Request-Id in public API CORS headers', () => {
    expect(V1_CORS_ALLOW_HEADERS.includes('X-Request-Id')).toBe(true);
    expect(V1_CORS_EXPOSE_HEADERS.includes('X-Request-Id')).toBe(true);
  });

  it('attaches X-Request-Id in middleware (echoing safe IDs and replacing unsafe ones)', async () => {
    const reqSafe = new NextRequest('https://example.test/api/formats', {
      headers: { 'x-request-id': 'req_abc-123:45' },
    });
    const resSafe = await middleware(reqSafe);
    expect(resSafe.headers.get('X-Request-Id')).toBe('req_abc-123:45');

    const reqUnsafe = new NextRequest('https://example.test/api/formats', {
      headers: { 'x-request-id': 'bad value with spaces!' },
    });
    const resUnsafe = await middleware(reqUnsafe);
    const generated = resUnsafe.headers.get('X-Request-Id') ?? '';
    expect(generated).not.toBe('bad value with spaces!');
    expect(generated).toMatch(/^[0-9a-f-]{36}$/i);

    // Chunked POST without Content-Length goes through countedBody() and must still forward X-Request-Id downstream.
    const reqChunkedPost = new NextRequest('https://example.test/api/v1/jobs', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ec_live_middleware_test_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetFormat: 'pdf' }),
    });
    const resChunkedPost = await middleware(reqChunkedPost);
    const postReqId = resChunkedPost.headers.get('X-Request-Id') ?? '';
    expect(postReqId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(resChunkedPost.headers.get('x-middleware-request-x-request-id')).toBe(postReqId);
  });

  it('parses Authorization Bearer scheme case-insensitively per RFC 9110 §11.1', () => {
    const reqLower = new Request('https://example.test/api/v1/jobs', {
      headers: { Authorization: 'bearer ec_live_lower123' },
    });
    expect(extractApiKeySecret(reqLower)).toBe('ec_live_lower123');

    const reqMixed = new Request('https://example.test/api/v1/jobs', {
      headers: { Authorization: 'BeArEr   ff_sandbox_mixed456' },
    });
    expect(extractApiKeySecret(reqMixed)).toBe('ff_sandbox_mixed456');

    const reqBasic = new Request('https://example.test/api/v1/jobs', {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(extractApiKeySecret(reqBasic)).toBeNull();
  });

  it('supports CLI --options, --preset, formats --category/--engine, 32-hex MD5 sandbox hashes, and GET/DELETE retries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-cli-p2-'));
    tempDirs.push(tmpDir);
    const sampleFile = path.join(tmpDir, 'sample.png');
    fs.writeFileSync(sampleFile, Buffer.from('fake-png-bytes'));

    const capturedForms: FormData[] = [];
    let formatsAttempts = 0;
    let capturedFormatsUrl = '';
    let capturedHashBody = '';

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v1/convert') {
        capturedForms.push(init?.body as FormData);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (parsed.pathname === '/api/formats') {
        capturedFormatsUrl = url;
        formatsAttempts += 1;
        if (formatsAttempts === 1) {
          return new Response(JSON.stringify({ detail: 'retry me' }), { status: 503 });
        }
        return new Response(JSON.stringify({ success: true, count: 1 }), { status: 200 });
      }
      if (parsed.pathname === '/api/v1/sandbox/hashes' && init?.method === 'POST') {
        capturedHashBody = String(init.body ?? '');
        return new Response(JSON.stringify({ success: true }), { status: 201 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const out: string[] = [];
    const err: string[] = [];
    const code1 = await runCli(
      ['convert', sampleFile, '--preset', 'prs_123', '--options', '{"quality":85}', '--api-key', 'ec_live_cli', '--base-url', 'https://api.test'],
      { fetch: mockFetch, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: {}, retryBaseDelayMs: 1 }
    );
    expect(code1).toBe(0);
    expect(capturedForms[0]?.get('presetId')).toBe('prs_123');
    expect(capturedForms[0]?.get('options')).toBe('{"quality":85}');

    const code2 = await runCli(
      ['formats', '--category', 'image', '--from', 'png', '--to', 'webp', '--engine', 'easyconvert', '--max-retries', '1', '--base-url', 'https://api.test'],
      { fetch: mockFetch, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: {}, retryBaseDelayMs: 1 }
    );
    expect(code2).toBe(0);
    expect(formatsAttempts).toBe(2);
    const fmtParsed = new URL(capturedFormatsUrl);
    expect(fmtParsed.searchParams.get('category')).toBe('image');
    expect(fmtParsed.searchParams.get('engine')).toBe('easyconvert');

    const md5 = 'd41d8cd98f00b204e9800998ecf8427e';
    const code3 = await runCli(
      ['sandbox-hashes', 'register', md5, '--api-key', 'ec_live_cli', '--base-url', 'https://api.test'],
      { fetch: mockFetch, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: {} }
    );
    expect(code3).toBe(0);
    expect(JSON.parse(capturedHashBody)).toEqual({ hash: md5 });

    // DELETE returning 409 Conflict must not be retried even when --max-retries > 0.
    let delete409Attempts = 0;
    const mockDelete409 = vi.fn(async () => {
      delete409Attempts += 1;
      return new Response(JSON.stringify({ detail: 'already terminal' }), { status: 409 });
    });
    const code4 = await runCli(
      ['jobs', 'delete', 'job_done', '--max-retries', '2', '--api-key', 'ec_live_cli', '--base-url', 'https://api.test'],
      { fetch: mockDelete409, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: {}, retryBaseDelayMs: 1 }
    );
    expect(code4).toBe(1);
    expect(delete409Attempts).toBe(1);
  });

  it('allows explicit 0-second webhook tolerance in Go SDK and uses HttpResponse::getHeader + CURLOPT_NOBODY in PHP SDK', () => {
    const goCrypto = fs.readFileSync(path.resolve(__dirname, '../sdk/go/crypto.go'), 'utf8');
    expect(goCrypto.includes('Tolerance        *int64')).toBe(true);
    expect(goCrypto.includes('ZeroTolerance    bool')).toBe(true);
    expect(goCrypto.includes('else if opts.ZeroTolerance')).toBe(true);

    const phpClient = fs.readFileSync(path.resolve(__dirname, '../sdk/php/src/FileFairyClient.php'), 'utf8');
    expect(phpClient.includes("$res->getHeader('Upload-Offset')")).toBe(true);
    expect(phpClient.includes("$res->getHeader('Upload-Length')")).toBe(true);
    expect(phpClient).not.toContain('$res->header(');

    const phpTransport = fs.readFileSync(path.resolve(__dirname, '../sdk/php/src/CurlTransport.php'), 'utf8');
    expect(phpTransport.includes('CURLOPT_NOBODY')).toBe(true);
  });
});

describe('P2-03: lazy i18n loading, auto-discovered Redis suites, and worker-healthcheck URL/TLS/AUTH', () => {
  it('loads locale messages lazily on demand without static top-level imports of all 5 locales', async () => {
    const serverSrc = fs.readFileSync(path.resolve(__dirname, '../src/lib/i18n/server.ts'), 'utf8');
    expect(serverSrc).not.toContain("import koMessages from '../../../messages/ko.json'");
    expect(serverSrc).not.toContain("import frMessages from '../../../messages/fr.json'");

    const en = getMessagesSync('en');
    expect(Object.keys(en.formatDescriptions).length).toBeGreaterThan(10);
    const es = await getMessages({ locale: 'es' });
    expect(es).toBeTruthy();
    // getMessages() must warm the sync cache so getMessagesSync() returns the cached object without touching disk.
    expect(getMessagesSync('es')).toBe(es);

    const dockerfileWeb = fs.readFileSync(path.resolve(__dirname, '../Dockerfile.web'), 'utf8');
    const messageCopies = dockerfileWeb.match(/COPY --from=webbuilder --chown=easyconvert:easyconvert \/app\/messages \.\/messages/g) ?? [];
    expect(messageCopies.length).toBe(2);
  });

  it('auto-discovers Redis-gated and *-redis.test.ts suites under a directory without leaking nonexistent dual-mode entries', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-redis-disc-'));
    tempDirs.push(root);
    const testsDir = path.join(root, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    fs.writeFileSync(path.join(testsDir, 'sample-redis.test.ts'), 'export {};\n');
    fs.writeFileSync(path.join(testsDir, 'gated.test.ts'), 'describe.skipIf(!process.env.REDIS_URL)("r", () => {});\n');
    fs.writeFileSync(path.join(testsDir, 'plain.test.ts'), 'describe("plain", () => {});\n');

    const discovered = discoverRedisTestSuites(testsDir, root);
    expect(discovered).toEqual(['tests/gated.test.ts', 'tests/sample-redis.test.ts']);
  });

  it('parses REDIS_URL (including rediss:// + ACL credentials) and speaks RESP AUTH + PING in worker-healthcheck', async () => {
    expect(workerHealthcheck.parseRedisTarget({})).toBeNull();
    expect(workerHealthcheck.parseRedisTarget({ REDIS_URL: 'rediss://alice:s3cr3t@redis.example.com:6380/0' })).toEqual({
      host: 'redis.example.com',
      port: 6380,
      tls: true,
      username: 'alice',
      password: 's3cr3t',
    });
    expect(
      workerHealthcheck.parseRedisTarget({
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: '6381',
        REDIS_TLS: 'true',
        REDIS_PASSWORD: 'pw',
      })
    ).toEqual({
      host: '127.0.0.1',
      port: 6381,
      tls: true,
      username: undefined,
      password: 'pw',
    });
    expect(() => workerHealthcheck.parseRedisTarget({ REDIS_URL: 'http://bad.example.com' })).toThrow(/Unsupported REDIS_URL/);
    expect(() => workerHealthcheck.parseRedisTarget({ REDIS_HOST: '127.0.0.1', REDIS_PORT: '6379abc' })).toThrow(/Invalid REDIS_PORT/);

    const seenCommands: string[] = [];
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('AUTH') && buf.includes('PING')) {
          seenCommands.push(buf);
          socket.write('+OK\r\n+PONG\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      const ok = await workerHealthcheck.checkRedisConnectivity(
        { host: '127.0.0.1', port: addr.port, tls: false, username: 'alice', password: 'secret' },
        2000
      );
      expect(ok).toBe(true);
      expect(seenCommands[0]).toContain('$4\r\nAUTH\r\n$5\r\nalice\r\n$6\r\nsecret\r\n');
      expect(seenCommands[0]).toContain('*1\r\n$4\r\nPING\r\n');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Premature disconnect must reject with a connection-closed error rather than waiting for timeout.
    const dropServer = net.createServer((socket) => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve));
    const dropAddr = dropServer.address() as net.AddressInfo;
    try {
      const disconnectErr = await workerHealthcheck
        .checkRedisConnectivity({ host: '127.0.0.1', port: dropAddr.port, tls: false }, 2000)
        .then(() => null, (err: Error) => err);
      expect(disconnectErr).not.toBeNull();
      expect(disconnectErr?.message ?? '').not.toMatch(/timed out/i);
    } finally {
      await new Promise<void>((resolve) => dropServer.close(() => resolve()));
    }
  });
});

describe('P2-04: bounded queue queries, DLQ step cap, windowed graph listing, and KeyStore secondary index', () => {
  it('passes bounded start/end to Redis ZRANGE for single sorted-set state queries', async () => {
    const zrangeCalls: Array<[string, string, string]> = [];
    const fakeRedis = {
      pipeline: () => ({
        zrange: (key: string, start: string, end: string) => {
          zrangeCalls.push([key, start, end]);
        },
        exec: async () => [[null, ['job_2', 'job_3']]],
      }),
    };
    const ids = await collectQueueJobIds(
      fakeRedis as never,
      {
        waitingKey: 'q:waiting',
        delayedKey: 'q:delayed',
        activeKey: 'q:active',
        completedKey: 'q:completed',
        failedKey: 'q:failed',
        cancelledKey: 'q:cancelled',
      },
      ['waiting'],
      (err) => {
        throw err;
      },
      { start: 10, end: 19 }
    );
    expect(ids).toEqual(['job_2', 'job_3']);
    expect(zrangeCalls).toEqual([['q:waiting', '10', '19']]);

    // Negative end other than -1 must not be forwarded directly to ZRANGE (Redis treats -2 as dropping the tail).
    zrangeCalls.length = 0;
    await collectQueueJobIds(
      fakeRedis as never,
      {
        waitingKey: 'q:waiting',
        delayedKey: 'q:delayed',
        activeKey: 'q:active',
        completedKey: 'q:completed',
        failedKey: 'q:failed',
        cancelledKey: 'q:cancelled',
      },
      ['waiting'],
      (err) => {
        throw err;
      },
      { start: 0, end: -2 }
    );
    expect(zrangeCalls).toEqual([['q:waiting', '0', '-1']]);
  });

  it('slices in-memory BullMQEngine.getJobs(types, start, end) and enforces bounded DLQ purge Lua', async () => {
    const engine = new DistributedBullMQAdapter('p2-slice-test');
    await engine.add('c', { userId: 'u1' }, { jobId: 'j1' });
    await engine.add('c', { userId: 'u1' }, { jobId: 'j2' });
    await engine.add('c', { userId: 'u1' }, { jobId: 'j3' });

    const slice = await engine.getJobs(['waiting'], 1, 1);
    expect(slice).toHaveLength(1);
    expect(slice[0].id).toBe('j2');

    expect(PURGE_DEAD_LETTERS_LUA_SCRIPT).toContain('stepLimit = 200');
    expect(PURGE_DEAD_LETTERS_LUA_SCRIPT).toContain('elseif stepLimit > 1000 then');
    expect(PURGE_DEAD_LETTERS_LUA_SCRIPT).not.toContain("ZRANGE', KEYS[1] .. ':order', 0, -1");
  });

  it('fetches bounded index window (0..49) in RedisGraphScheduler.listGraphsOfUser and hydrates only limit graphs per page', async () => {
    const zrevCalls: Array<[string, number, number]> = [];
    const hgetallKeys: string[] = [];
    const ids = Array.from({ length: 10 }, (_, idx) => `g_${idx}`);
    const fakeRedis = {
      zrevrange: async (key: string, start: number, stop: number) => {
        zrevCalls.push([key, start, stop]);
        return ids;
      },
      pipeline: () => {
        const replies: Array<[null, Record<string, string>]> = [];
        const pipe = {
          hgetall: (key: string) => {
            hgetallKeys.push(key);
            if (key.endsWith(':nodes')) {
              replies.push([null, {}]);
            } else {
              const id = key.slice(key.indexOf('{') + 1, key.indexOf('}'));
              replies.push([
                null,
                {
                  graphId: id,
                  status: 'running',
                  policy: 'fail_fast',
                  owner: 'user_window',
                  reservationId: '',
                  webhookUrl: '',
                  webhookSecret: '',
                  originalFilename: '',
                  sourceStorageKey: '',
                  totalNodes: '0',
                  completedNodes: '0',
                  failedNodes: '0',
                  createdAt: '1000',
                  graph: JSON.stringify({ nodes: {} }),
                },
              ]);
            }
            return pipe;
          },
          exec: async () => replies,
        };
        return pipe;
      },
    };
    const scheduler = new RedisGraphScheduler({ redisClient: fakeRedis as never, keyPrefix: 'test:' });
    const graphs = await scheduler.listGraphsOfUser('user_window', 2);
    expect(graphs.map((g) => g.graphId)).toEqual(['g_0', 'g_1']);
    expect(zrevCalls).toEqual([['test:user_graphs:{user_window}', 0, 49]]);
    // Only 2 graphs hydrated (2 hgetall calls per graph = 4), never all 10 from the window.
    expect(hgetallKeys).toHaveLength(4);
  });

  it('breaks the redis-scheduler -> scheduler circular import under REDIS_URL and preserves proxy invariants', async () => {
    try {
      // 1) Importing redis-scheduler before scheduler while REDIS_URL is set must not throw
      //    `TypeError: RedisGraphScheduler is not a constructor` or eagerly dial Redis.
      vi.resetModules();
      vi.stubEnv('REDIS_MODE', 'standalone');
      vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
      vi.stubEnv('REDIS_HOST', '');
      const redisMod = await import('@/lib/queue/graph/redis-scheduler');
      const schedMod = await import('@/lib/queue/graph/scheduler');
      const queueMod = await import('@/lib/queue/conversion-queue');
      expect(typeof redisMod.RedisGraphScheduler).toBe('function');
      expect(typeof schedMod.getGraphScheduler).toBe('function');
      await Promise.all(queueMod.allConversionQueues.map((q) => q.close?.().catch(() => undefined)));

      // 2) Under in-memory mode, the lazy facade preserves method identity, vi.spyOn (mocked + passthrough),
      //    explicit .bind(), and exposes the InMemoryGraphScheduler instance via getGraphScheduler().
      vi.resetModules();
      vi.stubEnv('REDIS_MODE', 'standalone');
      vi.stubEnv('REDIS_URL', '');
      vi.stubEnv('REDIS_HOST', '');
      const { graphScheduler, getGraphScheduler, InMemoryGraphScheduler } = await import('@/lib/queue/graph/scheduler');

      expect(getGraphScheduler() instanceof InMemoryGraphScheduler).toBe(true);
      const firstGetRef = graphScheduler.getGraphState;
      const secondGetRef = graphScheduler.getGraphState;
      expect(firstGetRef).toBe(secondGetRef);

      const fakeState = { graphId: 'spy-graph', status: 'running' } as unknown as Awaited<
        ReturnType<typeof graphScheduler.getGraphState>
      >;
      const spy = vi.spyOn(graphScheduler, 'getGraphState').mockResolvedValueOnce(fakeState);
      expect(vi.isMockFunction(graphScheduler.getGraphState)).toBe(true);
      expect(await graphScheduler.getGraphState('spy-graph')).toBe(fakeState);
      expect(spy).toHaveBeenCalledWith('spy-graph');
      spy.mockRestore();

      const passthroughSpy = vi.spyOn(graphScheduler, 'getGraphState');
      expect(await graphScheduler.getGraphState('missing-graph')).toBeUndefined();
      expect(passthroughSpy).toHaveBeenCalledWith('missing-graph');
      passthroughSpy.mockRestore();

      const boundGet = graphScheduler.getGraphState.bind(graphScheduler);
      expect(await boundGet('nonexistent-graph')).toBeUndefined();

      Object.defineProperty(getGraphScheduler(), 'nonConfigInvariantCheck', { value: 7, configurable: false });
      expect(Object.getOwnPropertyDescriptor(getGraphScheduler(), 'nonConfigInvariantCheck')?.value).toBe(7);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }, 15_000);

  it('maintains per-user file index in KeyStore across record, list/prune, delete, forgetUsage, and reset', async () => {
    const store = new KeyStore(true);
    const f1 = await store.recordUserFile({
      userId: 'u_a',
      fileName: 'a.pdf',
      fromFormat: 'docx',
      toFormat: 'pdf',
      size: 100,
      downloadUrl: '/api/storage/file/a',
    });
    await store.recordUserFile({
      userId: 'u_b',
      fileName: 'b.pdf',
      fromFormat: 'docx',
      toFormat: 'pdf',
      size: 200,
      downloadUrl: '/api/storage/file/b',
    });
    await store.recordUserFile({
      userId: 'u_a',
      fileName: 'expired.pdf',
      fromFormat: 'docx',
      toFormat: 'pdf',
      size: 50,
      downloadUrl: '/api/storage/file/exp',
      ttlMs: -1000,
    });

    const listA = await store.listUserFiles('u_a');
    expect(listA.map((f) => f.id)).toEqual([f1.id]);
    expect((await store.listUserFiles('u_b')).length).toBe(1);

    expect(await store.deleteUserFile('u_a', f1.id)).toBe(true);
    expect(await store.listUserFiles('u_a')).toEqual([]);
    expect(await store.forgetUsage('u_b')).toBe(1);
    expect(await store.listUserFiles('u_b')).toEqual([]);
  });

  it('indexes RedisKeyStore outage-fallback files in userFilesByUser so listUserFiles and forgetUsage see them', async () => {
    const failingRedis = {
      status: 'ready',
      multi: () => {
        throw new Error('simulated redis outage');
      },
      pipeline: () => {
        throw new Error('simulated redis outage');
      },
      eval: async () => {
        throw new Error('simulated redis outage');
      },
      zrevrange: async () => [],
      zrangebyscore: async () => [],
      zrange: async () => [],
      hkeys: async () => [],
      scan: async () => ['0', []],
      smembers: async () => [],
      del: async () => 0,
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const store = new RedisKeyStore({ isolated: true, redisClient: failingRedis as never });
      const recorded = await store.recordUserFile({
        userId: 'u_outage',
        fileName: 'fallback.pdf',
        fromFormat: 'docx',
        toFormat: 'pdf',
        size: 123,
        downloadUrl: '/api/storage/file/fallback',
      });
      const listed = await store.listUserFiles('u_outage');
      expect(listed.map((f) => f.id)).toEqual([recorded.id]);
      expect(await store.forgetUsage('u_outage')).toBeGreaterThanOrEqual(1);
      expect(await store.listUserFiles('u_outage')).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('P2-05: qpdf-runner bounded drain, exact scratch wipe, and small reply_queue reuse', () => {
  it('bounds drain chunks per poll turn, wipes only touched scratch bytes, and reuses small reply buffers', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../native/qpdf-runner/qpdf-runner.c'), 'utf8');
    expect(src.includes('#define DRAIN_MAX_CHUNKS_PER_TURN 8')).toBe(true);
    expect(src.includes('#define REPLY_QUEUE_REUSE_MAX_BYTES (64u * 1024)')).toBe(true);
    expect(src.includes('if (reply_queue.cap <= REPLY_QUEUE_REUSE_MAX_BYTES)')).toBe(true);
    expect(src.includes('explicit_bzero(reply_queue.data, reply_queue.len);')).toBe(true);
    expect(src.includes('if (touched > 0) explicit_bzero(read_scratch.data, touched);')).toBe(true);
  });
});

describe('P2-06: secondary hot-path optimizations', () => {
  it('classifies Unicode scripts accurately across hints, holes, and bounded cache size', () => {
    expect(scriptOf(0x0041)).toBe('Latn');
    expect(scriptOf(0x0030)).toBe(COMMON_SCRIPT);
    expect(scriptOf(0x0627)).toBe('Arab');
    expect(scriptOf(0x060c)).toBe(COMMON_SCRIPT); // Arabic comma is Common inside Arabic block
    expect(scriptOf(0x0905)).toBe('Deva');
    expect(scriptOf(0x0964)).toBe(COMMON_SCRIPT); // Devanagari danda is Common inside Devanagari block
    expect(scriptOf(0xac00)).toBe('Hang');
    expect(scriptOf(0x4e00)).toBe('Hani');
    expect(scriptOf(0x200d)).toBe(COMMON_SCRIPT);

    const itemized = itemizeParagraph('Hello مرحبا 한글 123');
    expect(itemized.runs.map((r) => r.script)).toContain('Latn');
    expect(itemized.runs.map((r) => r.script)).toContain('Arab');
    expect(itemized.runs.map((r) => r.script)).toContain('Hang');
  });

  it('preserves all adjacent top-level PPTX groups while deduplicating nested child groups', async () => {
    const makeGroup = (label: string, x: number, childXml = '') =>
      `<p:grpSp><p:grpSpPr><a:xfrm><a:off x="${x}" y="0"/><a:ext cx="127000" cy="127000"/><a:chOff x="0" y="0"/><a:chExt cx="127000" cy="127000"/></a:xfrm></p:grpSpPr>` +
      `<p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>${label}</a:t></a:r></a:p></p:txBody></p:sp>` +
      `${childXml}</p:grpSp>`;

    // Three touching sibling <p:grpSp> elements with zero whitespace between them (s_next === e_prev),
    // plus a nested child <p:grpSp> inside Group2 and a standalone shape after Group3.
    const xml =
      '<p:spTree>' +
      makeGroup('Group1', 0) +
      makeGroup('Group2', 127000, makeGroup('NestedInGroup2', 0)) +
      makeGroup('Group3', 254000) +
      '<p:sp><p:spPr><a:xfrm><a:off x="381000" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Outside</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree>';
    const texts: string[] = [];
    const shapes = await parsePptxSlideSceneGraph(xml, {
      slideWidth: 960,
      slideHeight: 540,
      relsMap: new Map(),
      zip: { files: {}, file: () => null },
      texts,
    });
    expect(texts).toContain('Group1');
    expect(texts).toContain('Group2');
    expect(texts).toContain('NestedInGroup2');
    expect(texts).toContain('Group3');
    expect(texts).toContain('Outside');
    // Exactly 5 shapes: Group1 + Group2 + NestedInGroup2 (visited via Group2 only, not duplicated) + Group3 + Outside.
    expect(shapes.length).toBe(5);
  });

  it('sniffs ZIP packages in a single pass and rejects PDF headers in PalmDB sniffing', () => {
    const validPalm = Buffer.alloc(78);
    validPalm.write('SampleBook', 0, 'ascii');
    validPalm.write('BOOKMOBI', 60, 'ascii');
    validPalm.writeUInt32BE(0, 72); // nextRecordListId = 0
    validPalm.writeUInt16BE(1, 76); // numRecords = 1
    expect(ownSignatureVerdict('mobi', validPalm)).toBe(true);

    const pdfSpoofedPalm = Buffer.from(validPalm);
    pdfSpoofedPalm.write('%PDF-', 10, 'ascii');
    expect(ownSignatureVerdict('mobi', pdfSpoofedPalm)).toBe(false);
    expect(ownSignatureVerdict('pdb', pdfSpoofedPalm)).toBe(false);
    expect(sniffZipPackage(new Uint8Array(0))).toBe('application/zip');
  });

  it('validates indexed PNG palette bounds with direct loop', async () => {
    const badPic = {
      width: 2,
      height: 1,
      palette: Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]),
      indices: Buffer.from([0, 2]),
    };
    await expect(writeIndexedPng(badPic, Buffer.alloc(0))).rejects.toThrow(/palette entries/);
  });

  it('parses XML in plain and xmlns modes with scratch reuse and lazy buffer compaction', () => {
    const plainTags: Array<{ name: string; attrs: Record<string, string> }> = [];
    const plain = new XmlSaxParser({ xmlns: false });
    plain.on('opentag', (t) => plainTags.push({ name: t.name, attrs: { ...t.attributes } }));
    const xml = '<root a="1" b="2"><empty/><child k="v">text</child></root>';
    for (let i = 0; i < xml.length; i += 3) plain.write(xml.slice(i, i + 3));
    plain.close();
    expect(plainTags).toEqual([
      { name: 'root', attrs: { a: '1', b: '2' } },
      { name: 'empty', attrs: {} },
      { name: 'child', attrs: { k: 'v' } },
    ]);

    const nsTags: string[] = [];
    const ns = new XmlSaxParser({ xmlns: true });
    ns.on('opentag', (t) => nsTags.push(`${t.uri}:${t.local}:${Object.keys(t.attributes).join(',')}`));
    ns.write('<r xmlns="urn:test" x="1"><c y="2"/></r>').close();
    expect(nsTags).toEqual(['urn:test:r:xmlns,x', 'urn:test:c:y']);
  });

  it('handles multiple consecutive PDF inline images with hoisted EI regex', () => {
    const tokens: string[] = [];
    const stream = 'q BI /W 1 /H 1 ID xyz EI BI /W 1 /H 1 ID abc EI Q';
    forEachContentToken(stream, (tok) => {
      tokens.push(tok);
    });
    expect(tokens).toEqual(['q', 'BI', '1', '1', 'ID', 'BI', '1', '1', 'ID', 'Q']);
  });

  it('builds valid CFF table without intermediate charstring array spreads', () => {
    const cff = buildCffTable('TestFont', [
      { contours: [], advWidth: 500 },
      {
        advWidth: 600,
        contours: [
          [
            { x: 0, y: 0, onCurve: true },
            { x: 300, y: 0, onCurve: false },
            { x: 300, y: 600, onCurve: true },
            { x: 0, y: 600, onCurve: true },
          ],
        ],
      },
    ]);
    expect(cff.length).toBeGreaterThan(20);
    expect(cff[0]).toBe(1); // CFF major version 1
  });
});
