import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'deploy', 'oci', 'host-metrics.sh');
const sandboxes: string[] = [];

afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'host-metrics-'));
  sandboxes.push(dir);
  const bin = path.join(dir, 'bin');
  const metricsDir = path.join(dir, 'metrics');
  const metricsFile = path.join(metricsDir, 'host-metrics.prom');
  writeFileSync(path.join(dir, 'placeholder'), '');
  return { dir, bin, metricsDir, metricsFile };
}

function stubDf(bin: string, body: string): void {
  writeFileSync(path.join(bin, 'df'), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path.join(bin, 'df'), 0o755);
}

function run(dir: string, bin: string, metricsFile: string, extra: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf-8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: process.env.HOME ?? '',
      HOST_METRICS_FILE: metricsFile,
      DATA_ROOT: '/var/lib/filefairy-data',
      SCRATCH_DIR: '/var/lib/filefairy-data/easyconvert/scratch',
      ROOT_MOUNT: '/',
      ...extra,
    } as unknown as NodeJS.ProcessEnv,
  });
}

describe('deploy/oci/host-metrics.sh', () => {
  it('writes root and scratch percentages atomically as a mode 0644 Prometheus textfile', () => {
    const { dir, bin, metricsDir, metricsFile } = sandbox();
    writeFileSync(path.join(dir, '.keep'), '');
    spawnSync('mkdir', ['-p', bin]);
    stubDf(
      bin,
      `case "\${@: -1}" in
        /) printf 'Use%%\\n 41%%\\n' ;;
        */scratch) printf 'Use%%\\n 77%%\\n' ;;
        *) exit 1 ;;
      esac`
    );

    const result = run(dir, bin, metricsFile);

    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(metricsFile, 'utf-8');
    expect(text).toContain('easyconvert_host_disk_used_percent{mount="/"} 41');
    expect(text).toContain('easyconvert_host_disk_used_percent{mount="/var/lib/filefairy-data/easyconvert/scratch"} 77');
    expect(statSync(metricsFile).mode & 0o777).toBe(0o644);
    expect(statSync(metricsDir).mode & 0o777).toBe(0o755);
    expect(readdirSync(metricsDir)).toEqual(['host-metrics.prom']);
  });

  it('keeps the previous metric file and exits non-zero when df cannot read a mount', () => {
    const { dir, bin, metricsDir, metricsFile } = sandbox();
    spawnSync('mkdir', ['-p', bin, metricsDir]);
    writeFileSync(metricsFile, 'previous 1\n');
    stubDf(
      bin,
      `case "\${@: -1}" in
        /) printf 'Use%%\\n 41%%\\n' ;;
        *) printf 'df: cannot read\\n' >&2; exit 1 ;;
      esac`
    );

    const result = run(dir, bin, metricsFile);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('cannot read disk usage');
    expect(readFileSync(metricsFile, 'utf-8')).toBe('previous 1\n');
    expect(readdirSync(metricsDir)).toEqual(['host-metrics.prom']);
  });

  it('escapes quotes and backslashes in the mount label', () => {
    const { dir, bin, metricsFile } = sandbox();
    spawnSync('mkdir', ['-p', bin]);
    stubDf(bin, `printf 'Use%%\\n 12%%\\n'`);
    const odd = '/mnt/a"b\\c';
    const result = run(dir, bin, metricsFile, { SCRATCH_DIR: odd });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(metricsFile, 'utf-8')).toContain('easyconvert_host_disk_used_percent{mount="/mnt/a\\"b\\\\c"} 12');
  });
});
