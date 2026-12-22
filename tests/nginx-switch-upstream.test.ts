import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'deploy', 'oci', 'nginx-switch-upstream.sh');
const sandboxes: string[] = [];

afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'nginx-switch-'));
  sandboxes.push(dir);
  const bin = path.join(dir, 'bin');
  const file = path.join(dir, 'nginx', 'upstream.conf');
  const log = path.join(dir, 'calls.log');
  spawnSync('mkdir', ['-p', bin, path.dirname(file)]);
  writeFileSync(log, '');
  writeFileSync(
    path.join(bin, 'nginx'),
    `#!/usr/bin/env bash\necho "nginx $*" >> "$STUB_LOG"\n[ -n "\${STUB_NGINX_FAIL:-}" ] && { echo "nginx: test failed" >&2; exit 1; }\nexit 0\n`
  );
  chmodSync(path.join(bin, 'nginx'), 0o755);
  writeFileSync(
    path.join(bin, 'curl'),
    `#!/usr/bin/env bash\necho "curl $*" >> "$STUB_LOG"\nif [ -n "\${STUB_CURL_COUNT:-}" ]; then n="$(cat "$STUB_CURL_COUNT" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" > "$STUB_CURL_COUNT"; [ "$n" -gt "\${STUB_HEALTHY_CALLS:-1}" ] && exit 1; fi\n[ -n "\${STUB_UNHEALTHY:-}" ] && exit 22\nexit 0\n`
  );
  chmodSync(path.join(bin, 'curl'), 0o755);
  writeFileSync(path.join(bin, 'sleep'), 'exit 0\n');
  chmodSync(path.join(bin, 'sleep'), 0o755);
  return { dir, bin, file, log };
}

function run(ctx: ReturnType<typeof setup>, args: string[], extra: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: {
      PATH: `${ctx.bin}:${process.env.PATH ?? ''}`,
      HOME: process.env.HOME ?? '',
      UPSTREAM_FILE: ctx.file,
      STUB_LOG: ctx.log,
      HEALTH_ATTEMPTS: '2',
      HEALTH_INTERVAL: '0',
      ...extra,
    } as unknown as NodeJS.ProcessEnv,
  });
}

const calls = (ctx: ReturnType<typeof setup>): string[] => readFileSync(ctx.log, 'utf-8').split('\n').filter(Boolean);

describe('deploy/oci/nginx-switch-upstream.sh', () => {
  it('writes the upstream block for a healthy candidate, tests and reloads nginx', () => {
    const ctx = setup();
    writeFileSync(ctx.file, 'upstream easyconvert_web {\n    server 127.0.0.1:8090;\n    keepalive 16;\n}\n');

    const result = run(ctx, ['8091']);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(ctx.file, 'utf-8')).toBe('upstream easyconvert_web {\n    server 127.0.0.1:8091;\n    keepalive 16;\n}\n');
    expect(calls(ctx)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('curl --fail --silent --max-time 5 -o /dev/null http://127.0.0.1:8091/api/health'),
        'nginx -t',
        'nginx -s reload',
      ])
    );
    expect(readdirSync(path.dirname(ctx.file))).toEqual(['upstream.conf']);
  });

  it('refuses an unhealthy candidate before touching the upstream file or nginx', () => {
    const ctx = setup();
    const before = 'upstream easyconvert_web {\n    server 127.0.0.1:8090;\n}\n';
    writeFileSync(ctx.file, before);

    const result = run(ctx, ['8091'], { STUB_UNHEALTHY: '1' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is not healthy');
    expect(readFileSync(ctx.file, 'utf-8')).toBe(before);
    expect(calls(ctx).some((call) => call.startsWith('nginx '))).toBe(false);
  });

  it('restores the previous upstream and reloads again when nginx rejects or the new target stops answering', () => {
    const ctx = setup();
    const before = 'upstream easyconvert_web {\n    server 127.0.0.1:8090;\n}\n';
    writeFileSync(ctx.file, before);

    const result = run(ctx, ['8091'], { STUB_NGINX_FAIL: '1' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('restoring the previous upstream');
    expect(readFileSync(ctx.file, 'utf-8')).toBe(before);
    expect(readdirSync(path.dirname(ctx.file))).toEqual(['upstream.conf']);
  });

  it('refuses a malformed port before running any command', () => {
    const ctx = setup();
    for (const bad of ['', '0', '65536', '80a', '-1']) {
      const result = run(ctx, bad ? [bad] : []);
      expect(result.status).not.toBe(0);
    }
    expect(calls(ctx)).toEqual([]);
  });
});
