import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(process.cwd(), 'scripts', 'run-canary-probe.mjs');

const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const tag = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makePng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + width * 3) * height);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

interface MockCanaryBehavior {
  healthStatus?: number;
  healthBody?: unknown;
  healthDelayMs?: number;
  healthFailFirst?: number;
  formatsCount?: number;
  cspHeader?: string;
  convertStatus?: number;
  convertCode?: string;
  v1UnauthStatus?: number;
  v1UnauthContentType?: string;
  internalConversionStatus?: number;
  internalConversionBody?: Buffer;
  internalConversionContentType?: string;
  expectedApiKey?: string;
  authConvertStatus?: number;
  authConvertBody?: string;
  allowedConvertOrigin?: string;
  onConvertOrigin?: (origin: string | undefined) => void;
}

async function startCanaryServer(behavior: MockCanaryBehavior = {}): Promise<{ baseUrl: string; getHealthHits: () => number }> {
  let healthHits = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const urlPath = req.url ?? '/';
      const respond = () => {
        if (urlPath === '/api/health') {
          healthHits += 1;
          if (behavior.healthFailFirst && healthHits <= behavior.healthFailFirst) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: 'unhealthy' }));
            return;
          }
          res.writeHead(behavior.healthStatus ?? 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(behavior.healthBody ?? { status: 'healthy' }));
          return;
        }
        if (urlPath === '/api/formats') {
          const count = behavior.formatsCount ?? 320;
          const formats = Array.from({ length: count }, (_, idx) => ({ id: `fmt${idx}` }));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: true, count, formats }));
          return;
        }
        if (urlPath === '/') {
          const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
          if (behavior.cspHeader !== '') {
            headers['content-security-policy'] = behavior.cspHeader ?? "default-src 'self'; script-src 'nonce-abc123'";
          }
          res.writeHead(200, headers);
          res.end('<!DOCTYPE html><html lang="en"><body>EasyConvert</body></html>');
          return;
        }
        if (urlPath === '/api/convert' && req.method === 'POST') {
          const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
          behavior.onConvertOrigin?.(originHeader);
          if (behavior.allowedConvertOrigin && originHeader && originHeader !== behavior.allowedConvertOrigin) {
            res.writeHead(403, { 'content-type': 'application/problem+json' });
            res.end(JSON.stringify({ status: 403, title: 'Forbidden', detail: `untrusted origin "${originHeader}"` }));
            return;
          }
          res.writeHead(behavior.convertStatus ?? 400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: behavior.convertCode ?? 'invalid_options', error: 'Invalid options JSON' }));
          return;
        }
        if (urlPath === '/api/v1/convert' && req.method === 'POST') {
          const apiKey = req.headers['x-api-key'];
          if (!apiKey) {
            res.writeHead(behavior.v1UnauthStatus ?? 401, {
              'content-type': behavior.v1UnauthContentType ?? 'application/problem+json',
            });
            res.end(JSON.stringify({ status: 401, title: 'Unauthorized' }));
            return;
          }
          if (behavior.authConvertStatus && behavior.authConvertStatus !== 200) {
            res.writeHead(behavior.authConvertStatus, { 'content-type': 'text/plain' });
            res.end(behavior.authConvertBody ?? `upstream error echoing key=${String(apiKey)}`);
            return;
          }
          if (behavior.expectedApiKey && apiKey !== behavior.expectedApiKey) {
            res.writeHead(401, { 'content-type': 'application/problem+json' });
            res.end(JSON.stringify({ status: 401, title: 'Invalid key' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(behavior.authConvertBody ?? JSON.stringify([{ name: 'canary', value: 42 }]));
          return;
        }
        if (urlPath === '/api/health/conversion') {
          const status = behavior.internalConversionStatus ?? 404;
          if (status === 200) {
            res.writeHead(200, { 'content-type': behavior.internalConversionContentType ?? 'image/png' });
            res.end(behavior.internalConversionBody ?? makePng(1, 1));
            return;
          }
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not Found' }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
      };

      if (urlPath === '/api/health' && behavior.healthDelayMs) {
        setTimeout(respond, behavior.healthDelayMs);
      } else {
        respond();
      }
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind local canary server');
  return { baseUrl: `http://127.0.0.1:${addr.port}`, getHealthHits: () => healthHits };
}

async function runCli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, ...env },
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === 'number' ? failed.code : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
    };
  }
}

describe('P2-1 automated synthetic canary probes', () => {
  it('passes all 6 public probes in --mode public, sends matching Origin, and emits structured JSON with --json', async () => {
    const seenOrigins: Array<string | undefined> = [];
    const { baseUrl } = await startCanaryServer({
      internalConversionStatus: 404,
      onConvertOrigin: (origin) => seenOrigins.push(origin),
    });
    const res = await runCli([
      '--base-url',
      baseUrl,
      '--mode',
      'public',
      '--allow-http',
      '--retries',
      '1',
      '--json',
    ]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(seenOrigins).toEqual([new URL(baseUrl).origin]);
    const summary = JSON.parse(res.stdout) as {
      ok: boolean;
      mode: string;
      attempt: number;
      authenticatedChecked: boolean;
      checks: Array<{ name: string; status: number }>;
    };
    expect(summary.ok).toBe(true);
    expect(summary.mode).toBe('public');
    expect(summary.attempt).toBe(1);
    expect(summary.authenticatedChecked).toBe(false);
    expect(summary.checks.map((c) => [c.name, c.status])).toEqual([
      ['health', 200],
      ['formats', 200],
      ['homepage-csp', 200],
      ['convert-route-guard', 400],
      ['v1-auth-fail-closed', 401],
      ['internal-probe-isolated', 404],
    ]);
  });

  it('validates real 1x1 PNG signature and IHDR dimensions in --mode internal and omits loopback Origin', async () => {
    const seenOrigins: Array<string | undefined> = [];
    const { baseUrl } = await startCanaryServer({
      internalConversionStatus: 200,
      internalConversionBody: makePng(1, 1),
      allowedConvertOrigin: 'https://convert.aquilaxk.site',
      onConvertOrigin: (origin) => seenOrigins.push(origin),
    });
    const res = await runCli(['--base-url', baseUrl, '--mode', 'internal', '--retries', '1']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('[canary] PASS mode=internal attempt=1/1');
    expect(res.stdout).toContain('internal-smoke-conversion=200(');
    expect(seenOrigins).toEqual([undefined]);
  });

  it('fails closed on invalid PNG magic or non-1x1 IHDR dimensions in --mode internal', async () => {
    const badMagic = await startCanaryServer({
      internalConversionStatus: 200,
      internalConversionBody: Buffer.from('not-a-png-at-all-definitely-invalid-bytes'),
    });
    const resMagic = await runCli(['--base-url', badMagic.baseUrl, '--mode', 'internal', '--retries', '1']);
    expect(resMagic.code).toBe(1);
    expect(resMagic.stderr).toContain('internal-smoke-conversion: response does not begin with PNG signature');

    const wrongDim = await startCanaryServer({
      internalConversionStatus: 200,
      internalConversionBody: makePng(2, 2),
    });
    const resDim = await runCli(['--base-url', wrongDim.baseUrl, '--mode', 'internal', '--retries', '1']);
    expect(resDim.code).toBe(1);
    expect(resDim.stderr).toContain('internal-smoke-conversion: expected 1x1 PNG, got 2x2');
  });

  it('fails closed on degraded health, latency SLO breach, auth fail-open, and exposed internal probe', async () => {
    const degraded = await startCanaryServer({ healthStatus: 503, healthBody: { status: 'degraded' } });
    const resDegraded = await runCli(['--base-url', degraded.baseUrl, '--mode', 'public', '--allow-http', '--retries', '1']);
    expect(resDegraded.code).toBe(1);
    expect(resDegraded.stderr).toContain('health: expected HTTP 200, got 503');

    const slow = await startCanaryServer({ healthDelayMs: 120 });
    const resSlow = await runCli([
      '--base-url',
      slow.baseUrl,
      '--mode',
      'public',
      '--allow-http',
      '--retries',
      '1',
      '--max-latency-ms',
      '40',
    ]);
    expect(resSlow.code).toBe(1);
    expect(resSlow.stderr).toContain('exceeded maxLatencyMs (40ms)');

    const authFailOpen = await startCanaryServer({ v1UnauthStatus: 200 });
    const resAuth = await runCli(['--base-url', authFailOpen.baseUrl, '--mode', 'public', '--allow-http', '--retries', '1']);
    expect(resAuth.code).toBe(1);
    expect(resAuth.stderr).toContain('v1-auth-fail-closed: expected HTTP 401 without API key, got 200');

    const leakedInternal = await startCanaryServer({ internalConversionStatus: 200 });
    const resLeaked = await runCli(['--base-url', leakedInternal.baseUrl, '--mode', 'public', '--allow-http', '--retries', '1']);
    expect(resLeaked.code).toBe(1);
    expect(resLeaked.stderr).toContain('internal-probe-isolated: expected HTTP 404');
  });

  it('recovers cleanly across transient failures within bounded retries', async () => {
    const { baseUrl, getHealthHits } = await startCanaryServer({ healthFailFirst: 1 });
    const res = await runCli([
      '--base-url',
      baseUrl,
      '--mode',
      'public',
      '--allow-http',
      '--retries',
      '2',
      '--retry-delay-ms',
      '10',
    ]);
    expect(res.code).toBe(0);
    expect(getHealthHits()).toBe(2);
    expect(res.stdout).toContain('attempt=2/2');
  });

  it('runs optional authenticated CSV->JSON canary and scrubs the API key from failure diagnostics', async () => {
    const secret = 'ec_canary_secret_9876543210';
    const okServer = await startCanaryServer({ expectedApiKey: secret });
    const okRes = await runCli(
      ['--base-url', okServer.baseUrl, '--mode', 'public', '--allow-http', '--retries', '1', '--api-key-env', 'TEST_CANARY_KEY'],
      { TEST_CANARY_KEY: secret }
    );
    expect(okRes.code).toBe(0);
    expect(okRes.stdout).toContain('auth=true');
    expect(okRes.stdout).toContain('authenticated-csv-to-json=200(');
    expect(okRes.stdout).not.toContain(secret);

    const echoFailServer = await startCanaryServer({
      authConvertStatus: 500,
      authConvertBody: `upstream error echoing ${secret}`,
    });
    const failRes = await runCli(
      ['--base-url', echoFailServer.baseUrl, '--mode', 'public', '--allow-http', '--retries', '1', '--api-key-env', 'TEST_CANARY_KEY'],
      { TEST_CANARY_KEY: secret }
    );
    expect(failRes.code).toBe(1);
    expect(failRes.stderr).toContain('[REDACTED]');
    expect(failRes.stderr).not.toContain(secret);
  });

  it('exits 2 when public mode receives http:// without --allow-http, embedded URL credentials, or an unset --api-key-env', async () => {
    const httpRes = await runCli(['--base-url', 'http://127.0.0.1:9999', '--mode', 'public']);
    expect(httpRes.code).toBe(2);
    expect(httpRes.stderr).toContain('public mode requires https:// unless --allow-http is set');

    const credRes = await runCli(['--base-url', 'https://user:pass@convert.aquilaxk.site', '--mode', 'public']);
    expect(credRes.code).toBe(2);
    expect(credRes.stderr).toContain('--base-url must not include embedded credentials');

    const { baseUrl } = await startCanaryServer({ internalConversionStatus: 404 });
    const missingEnvRes = await runCli(
      ['--base-url', baseUrl, '--mode', 'public', '--allow-http', '--retries', '1', '--api-key-env', 'MISSING_CANARY_KEY_VAR'],
      { MISSING_CANARY_KEY_VAR: '   ' }
    );
    expect(missingEnvRes.code).toBe(2);
    expect(missingEnvRes.stderr).toContain('CanaryUsageError: --api-key-env MISSING_CANARY_KEY_VAR is unset or empty');
  });

  it('wraps mid-body timeouts with the failing probe name and refuses redirects fail-closed', async () => {
    const stallServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"status":');
      // Leave stream open so AbortSignal.timeout fires inside readBoundedBytes.
    });
    servers.push(stallServer);
    await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', () => resolve()));
    const stallAddr = stallServer.address();
    if (!stallAddr || typeof stallAddr === 'string') throw new Error('failed to bind stall server');

    try {
      const stallRes = await runCli([
        '--base-url',
        `http://127.0.0.1:${stallAddr.port}`,
        '--mode',
        'public',
        '--allow-http',
        '--retries',
        '1',
        '--timeout-ms',
        '120',
      ]);
      expect(stallRes.code).toBe(1);
      expect(stallRes.stderr).toContain('[canary] FAIL health: network/timeout error:');
    } finally {
      stallServer.closeAllConnections();
    }

    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { location: 'https://evil.example.test/api/health' });
      res.end();
    });
    servers.push(redirectServer);
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', () => resolve()));
    const redirAddr = redirectServer.address();
    if (!redirAddr || typeof redirAddr === 'string') throw new Error('failed to bind redirect server');

    const redirRes = await runCli([
      '--base-url',
      `http://127.0.0.1:${redirAddr.port}`,
      '--mode',
      'public',
      '--allow-http',
      '--retries',
      '1',
    ]);
    expect(redirRes.code).toBe(1);
    expect(redirRes.stderr).toContain('health: expected HTTP 200, got 302');
  });
});
