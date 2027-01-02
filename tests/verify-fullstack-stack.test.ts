import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeValidPngBuffer, runFullstackChecks } from '../scripts/verify-fullstack-http.mjs';

const ROOT = path.resolve(__dirname, '..');
const WEBP_SAMPLE = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP', 'ascii'), Buffer.from('VP8 ', 'ascii')]);
const JPEG_SAMPLE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

interface MockServerOptions {
  cspHeader?: string;
  v1NonMultipartStatus?: number;
  convertWebpBytes?: Buffer;
  jobJpegBytes?: Buffer;
  deductOnCorrupt?: boolean;
  unlimitedQuota?: boolean;
  pricingStatus?: number;
}

async function withMockFullstackServer<T>(
  opts: MockServerOptions,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  let quota = 10;
  let corruptSubmitted = false;
  let polls = 0;

  const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readBody(req) : Buffer.alloc(0);

    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy' }));
      return;
    }
    if (url.pathname === '/api/health/conversion') {
      if (req.headers['x-forwarded-for']) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(makeValidPngBuffer(1, 1));
      return;
    }
    if (url.pathname === '/api/formats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, count: 311, formats: Array.from({ length: 311 }, (_, i) => ({ id: `f${i}` })) }));
      return;
    }
    if (url.pathname === '/') {
      const headers: Record<string, string> = { 'content-type': 'text/html' };
      if (opts.cspHeader !== '') headers['content-security-policy'] = opts.cspHeader ?? "default-src 'self'; script-src 'nonce-abc'";
      res.writeHead(200, headers);
      res.end('<html><body>Home</body></html>');
      return;
    }
    if (url.pathname === '/definitely-nonexistent-fullstack-probe') {
      res.writeHead(404, { 'content-type': 'text/html', 'x-robots-tag': 'noindex' });
      res.end('<html><head><meta name="robots" content="noindex"></head><body>404</body></html>');
      return;
    }
    if (url.pathname === '/api/billing/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, enabled: opts.unlimitedQuota === false }));
      return;
    }
    if (url.pathname === '/pricing') {
      res.writeHead(opts.pricingStatus ?? (opts.unlimitedQuota === false ? 200 : 404), { 'content-type': 'text/html' });
      res.end('<html><body>Pricing</body></html>');
      return;
    }
    if (url.pathname === '/api/keys/usage') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const unlimited = opts.unlimitedQuota ?? false;
      res.end(JSON.stringify({ success: true, usage: unlimited ? { unlimited: true } : { remaining: quota } }));
      return;
    }
    if (url.pathname === '/api/convert' && req.method === 'POST') {
      if (body.toString('utf8').includes('{not-valid-json')) {
        res.writeHead(400, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify({ status: 400, code: 'invalid_options' }));
        return;
      }
      const out = opts.convertWebpBytes ?? WEBP_SAMPLE;
      res.writeHead(200, { 'content-type': 'image/webp' });
      res.end(out);
      return;
    }
    if (url.pathname === '/api/v1/convert' && req.method === 'POST') {
      if (!req.headers['x-api-key']) {
        res.writeHead(401, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify({ status: 401 }));
        return;
      }
      const ct = String(req.headers['content-type'] || '');
      if (!ct.includes('multipart/form-data')) {
        const status = opts.v1NonMultipartStatus ?? 415;
        res.writeHead(status, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify({ status }));
        return;
      }
      quota -= 1;
      res.writeHead(200, { 'content-type': 'image/jpeg', 'ratelimit-remaining': String(quota) });
      res.end(JPEG_SAMPLE);
      return;
    }
    if (url.pathname === '/api/v1/jobs' && req.method === 'GET') {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (!opts.unlimitedQuota) headers['ratelimit-remaining'] = String(quota);
      res.writeHead(200, headers);
      res.end(JSON.stringify({ success: true, total: 0, jobs: [] }));
      return;
    }
    if (url.pathname === '/api/v1/jobs' && req.method === 'POST') {
      const isCorrupt = body.toString('utf8').includes('corrupt.png');
      if (isCorrupt) {
        corruptSubmitted = true;
        if (opts.deductOnCorrupt) quota -= 1;
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, jobId: 'job-bad', status: 'waiting' }));
        return;
      }
      quota -= 1;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, jobId: 'job-ok', status: 'waiting' }));
      return;
    }
    if (url.pathname === '/api/v1/jobs/job-ok' && req.method === 'GET') {
      polls += 1;
      const status = polls >= 2 ? 'completed' : 'active';
      res.writeHead(200, { 'content-type': 'application/json', 'ratelimit-remaining': String(quota) });
      res.end(
        JSON.stringify({
          success: true,
          jobId: 'job-ok',
          status,
          result: status === 'completed' ? { downloadUrl: '/api/storage/file/conversions%2Fu1%2Fout.jpg' } : undefined,
        })
      );
      return;
    }
    if (url.pathname === '/api/v1/jobs/job-bad' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', 'ratelimit-remaining': String(quota) });
      res.end(JSON.stringify({ success: true, jobId: 'job-bad', status: corruptSubmitted ? 'failed' : 'waiting' }));
      return;
    }
    if (url.pathname.startsWith('/api/storage/file/')) {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(opts.jobJpegBytes ?? JPEG_SAMPLE);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Server failed to bind ephemeral loopback port');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('scripts/verify-fullstack-http.mjs', () => {
  it('generates a PNG header with valid signature and runs public + authenticated flows cleanly', async () => {
    const png = makeValidPngBuffer(8, 8);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const result = await withMockFullstackServer({}, (baseUrl) =>
      runFullstackChecks({ baseUrl, apiKey: 'ec_live_test_key', pollAttempts: 5, pollIntervalMs: 1 })
    );
    expect(result).toEqual({ ok: true, authenticatedChecked: true });

    const unlimitedResult = await withMockFullstackServer({ unlimitedQuota: true }, (baseUrl) =>
      runFullstackChecks({ baseUrl, apiKey: 'ec_live_test_key', pollAttempts: 5, pollIntervalMs: 1 })
    );
    expect(unlimitedResult).toEqual({ ok: true, authenticatedChecked: true });
  });

  it('fails closed when the stack returns 500 on non-multipart v1 conversion, corrupt image output, quota leak on failed job, or missing CSP nonce', async () => {
    await expect(
      withMockFullstackServer({ v1NonMultipartStatus: 500 }, (baseUrl) =>
        runFullstackChecks({ baseUrl, apiKey: 'ec_live_test_key', pollAttempts: 5, pollIntervalMs: 1 })
      )
    ).rejects.toThrow(/expected 4xx/);

    await expect(
      withMockFullstackServer({ convertWebpBytes: Buffer.from('NOT-A-WEBP!!') }, (baseUrl) =>
        runFullstackChecks({ baseUrl, apiKey: 'ec_live_test_key', pollAttempts: 5, pollIntervalMs: 1 })
      )
    ).rejects.toThrow(/missing RIFF signature/);

    await expect(
      withMockFullstackServer({ jobJpegBytes: Buffer.from('NOT-JPEG') }, (baseUrl) =>
        runFullstackChecks({ baseUrl, apiKey: 'ec_live_test_key', pollAttempts: 5, pollIntervalMs: 1 })
      )
    ).rejects.toThrow(/missing JPEG SOI/);

    await expect(
      withMockFullstackServer({ deductOnCorrupt: true }, (baseUrl) =>
        runFullstackChecks({ baseUrl, apiKey: 'ec_live_test_key', pollAttempts: 5, pollIntervalMs: 1 })
      )
    ).rejects.toThrow(/expected quota not to decrease/);

    await expect(
      withMockFullstackServer({ cspHeader: '' }, (baseUrl) =>
        runFullstackChecks({ baseUrl, pollAttempts: 5, pollIntervalMs: 1 })
      )
    ).rejects.toThrow(/missing nonce/);
  });
});

describe('scripts/verify-fullstack-stack.sh against stand-ins for docker and curl', { timeout: 30_000 }, () => {
  const HOST_PORT = '49211';
  const sandboxes: string[] = [];
  let bin: string;
  let log: string;

  beforeEach(() => {
    const sandbox = mkdtempSync(path.join(os.tmpdir(), 'verify-fullstack-stack-'));
    sandboxes.push(sandbox);
    bin = path.join(sandbox, 'bin');
    log = path.join(sandbox, 'calls.log');
    mkdirSync(bin);
    writeFileSync(log, '');
    const stub = (name: string, body: string): void => {
      writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    stub(
      'docker',
      `echo "docker $*" >> "$STUB_LOG"
case "$1" in
  network)
    if [ "$2" = "inspect" ]; then
      printf '172.30.241.1\\n'
    fi
    exit 0 ;;
  volume) exit 0 ;;
  create|run|start) exit 0 ;;
  port) echo "127.0.0.1:${HOST_PORT}" ;;
  exec)
    case "$*" in
      *redis-cli*) printf 'PONG\\n' ;;
      *worker-healthcheck*) exit 0 ;;
      *confirm-account-email*) exit 0 ;;
    esac ;;
  inspect)
    case "$*" in
      *State.Running*) [ -n "\${STUB_DEAD_SERVICE:-}" ] && echo false || echo true ;;
      *ExitCode*) echo 1 ;;
    esac ;;
  logs) echo 'Worker daemon online and listening for jobs' ;;
  rm) exit 0 ;;
esac`
    );
    stub(
      'curl',
      `echo "curl $*" >> "$STUB_LOG"
dump_headers=""
out_file=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  case "\${args[$i]}" in
    -D) dump_headers="\${args[$((i + 1))]}" ;;
    --output) out_file="\${args[$((i + 1))]}" ;;
    -K|--config) echo "CONFIG_USED=\${args[$((i + 1))]}" >> "$STUB_LOG" ;;
  esac
done
case "$*" in
  */api/health*) printf '%s' '200' ;;
  */api/auth/register*)
    [ -n "$out_file" ] && printf '{}' > "$out_file"
    printf '%s' '202' ;;
  */api/auth/login*)
    [ -n "$out_file" ] && printf '{"success":true}' > "$out_file"
    [ -n "$dump_headers" ] && printf 'HTTP/1.1 200 OK\\r\\nSet-Cookie: __Host-easyconvert_session=test.jwt.token; Path=/; HttpOnly; SameSite=Lax; Secure\\r\\n\\r\\n' > "$dump_headers"
    printf '%s' '200' ;;
  */api/keys*)
    [ -n "$out_file" ] && printf '{"secretKey":"ec_live_stub_key"}' > "$out_file"
    printf '%s' '201' ;;
esac`
    );
    stub(
      'node',
      `if [[ "$*" == *verify-fullstack-http.mjs* ]]; then
  echo "verify-fullstack-http $*" >> "$STUB_LOG"
  echo "HTTP_ENV_KEY=\${FULLSTACK_API_KEY:-} HTTP_ENV_ORIGIN=\${FULLSTACK_ORIGIN:-}" >> "$STUB_LOG"
  exit "\${STUB_HTTP_EXIT:-0}"
fi
exec "${process.execPath}" "$@"`
    );
    stub('sleep', 'exit 0');
  });

  afterAll(() => {
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
  });

  const runScript = (env: Record<string, string> = {}) =>
    spawnSync('bash', [path.join(ROOT, 'scripts', 'verify-fullstack-stack.sh'), 'web:arm64', 'worker:arm64'], {
      encoding: 'utf-8',
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, STUB_LOG: log, FULLSTACK_ATTEMPTS: '3', ...env } as unknown as NodeJS.ProcessEnv,
    });

  const calls = (): string[] => readFileSync(log, 'utf-8').split('\n').filter(Boolean);
  const cleanedUp = () =>
    calls().some((call) => /^docker rm -f easyconvert-fullstack-web-\d+ easyconvert-fullstack-worker-\d+ easyconvert-fullstack-redis-\d+$/.test(call)) &&
    calls().some((call) => /^docker network rm easyconvert-fullstack-net-\d+ easyconvert-fullstack-edge-\d+$/.test(call)) &&
    calls().some((call) => /^docker volume rm -f easyconvert-fullstack-storage-\d+$/.test(call));

  it('starts hardened Redis (uid 999), worker, and web (queue-only + Trusted Proxies), passes session cookie via config, runs HTTP verifier, and cleans up', () => {
    const result = runScript();

    expect(result.status, result.stderr).toBe(0);
    const all = calls();
    const internalNet = all.find((c) => /^docker network create --internal easyconvert-fullstack-net-\d+$/.test(c));
    const edgeNet = all.find((c) => /^docker network create --opt com\.docker\.network\.bridge\.enable_icc=false easyconvert-fullstack-edge-\d+$/.test(c));
    const redisRun = all.find((c) => c.startsWith('docker run') && c.includes('redis-server'));
    const workerRun = all.find((c) => c.startsWith('docker run') && c.includes('worker:arm64'));
    const webCreate = all.find((c) => c.startsWith('docker create') && c.includes('web:arm64'));
    const connectIdx = all.findIndex((c) => /^docker network connect easyconvert-fullstack-net-\d+ easyconvert-fullstack-web-\d+$/.test(c));
    const startIdx = all.findIndex((c) => /^docker start easyconvert-fullstack-web-\d+$/.test(c));

    expect(internalNet).toMatch(/^docker network create --internal /);
    expect(edgeNet).toMatch(/^docker network create --opt com\.docker\.network\.bridge\.enable_icc=false easyconvert-fullstack-edge-\d+$/);
    expect(redisRun).toContain('--user 999:1000');
    expect(workerRun).toContain('--read-only');
    expect(workerRun).toContain('--cap-drop ALL');
    expect(workerRun).toContain('--user 10001:10001');
    expect(workerRun).toContain('seccomp=');
    expect(webCreate).toContain('--network easyconvert-fullstack-edge-');
    expect(webCreate).toContain('--publish 127.0.0.1::3000');
    expect(webCreate).toContain('--read-only');
    expect(webCreate).not.toContain('seccomp-worker.json');
    expect(webCreate).toContain('WEB_EXECUTION_MODE=queue-only');
    expect(webCreate).toContain('TRUSTED_PROXIES=127.0.0.1/32,172.30.241.1/32');
    expect(webCreate).toContain('/app/.next/cache:size=128m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750');
    expect(connectIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeGreaterThan(connectIdx);
    expect(all.some((c) => c.startsWith('CONFIG_USED='))).toBe(true);
    expect(all).toContain('HTTP_ENV_KEY=ec_live_stub_key HTTP_ENV_ORIGIN=http://127.0.0.1:3000');
    expect(cleanedUp()).toBe(true);
  });

  it('cleans up containers, network, and storage volume when the HTTP verifier or a service fails', () => {
    const httpFail = runScript({ STUB_HTTP_EXIT: '1' });
    expect(httpFail.status).not.toBe(0);
    expect(cleanedUp()).toBe(true);

    writeFileSync(log, '');
    const deadService = runScript({ STUB_DEAD_SERVICE: '1' });
    expect(deadService.status).not.toBe(0);
    expect(cleanedUp()).toBe(true);
  });

  it.each(['0', 'many'])('refuses invalid FULLSTACK_ATTEMPTS %j before calling docker', (attempts) => {
    const result = runScript({ FULLSTACK_ATTEMPTS: attempts });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('FULLSTACK_ATTEMPTS must be a whole number');
    expect(calls()).toEqual([]);
  });
});
