import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { skipUnless } from './helpers/strict-skip';

/**
 * .github/actions/ci-setup/install-apt-tools.sh decides between installing the cached .deb files and downloading
 * them. It is run here with `sudo` replaced by a recorder (the package manager itself is not available to a test),
 * so what is asserted is which commands the script issues and in which order, for each state of the cache.
 */

const ROOT = path.resolve(__dirname, '..');
const ACTION_DIR = path.join(ROOT, '.github', 'actions', 'ci-setup');
const SCRIPT = path.join(ACTION_DIR, 'install-apt-tools.sh');
const VERAPDF_SCRIPT = path.join(ROOT, 'scripts', 'install-verapdf.sh');
const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
const available = bash.status === 0;
const sha256sumAvailable = spawnSync('sha256sum', ['--version'], { encoding: 'utf-8' }).status === 0;
const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/**
 * A `sudo` that records the command line and runs only what is safe in a test: file commands run for real,
 * `apt-get install` drops one .deb into the archive directory it was given, `dpkg -i` can be made to fail.
 */
const SUDO_STUB = `#!/bin/bash
echo "$*" >> "$STUB_LOG"
case "$1" in
  dpkg) if [ -n "\${STUB_DPKG_FAILS:-}" ]; then echo "dpkg: error" >&2; exit 1; fi; exit 0 ;;
  chown) exit 0 ;;
  apt-get)
    if [ "$2" = install ]; then
      for arg in "$@"; do
        case "$arg" in Dir::Cache::archives=*) dir="\${arg#Dir::Cache::archives=}"; mkdir -p "$dir/partial"; touch "$dir/lock" "$dir/fetched.deb" ;; esac
      done
    fi
    exit 0 ;;
  *) exec "$@" ;;
esac
`;

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
  commands: string[];
  debs: string;
}

function runScript(options: { hit: boolean; cached?: string[]; list?: string; dpkgFails?: boolean }): Outcome {
  const work = mkdtempSync(path.join(tmpdir(), 'ci-apt-'));
  temps.push(work);
  const bin = path.join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'sudo'), SUDO_STUB);
  chmodSync(path.join(bin, 'sudo'), 0o755);
  const debs = path.join(work, 'apt-debs');
  if (options.cached) {
    mkdirSync(debs);
    for (const name of options.cached) writeFileSync(path.join(debs, name), 'deb');
  }
  const list = path.join(work, 'apt-packages.txt');
  writeFileSync(list, options.list ?? '# comment\nffmpeg\n\n  # indented comment\n7zip\nlibreoffice-calc\n');
  const log = path.join(work, 'sudo.log');
  writeFileSync(log, '');
  const result = spawnSync('bash', [SCRIPT, debs, list, String(options.hit)], {
    encoding: 'utf-8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, STUB_DPKG_FAILS: options.dpkgFails ? '1' : '' },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    commands: readFileSync(log, 'utf-8').split('\n').filter(Boolean),
    debs,
  };
}

const APT_FLAGS = '-o Acquire::Retries=3 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 -o DPkg::Lock::Timeout=60';

describe('install-apt-tools.sh', () => {
  it.skipIf(skipUnless('bash', available))('installs the cached files and never touches the network on a cache hit', () => {
    const outcome = runScript({ hit: true, cached: ['a_1.deb', 'b_2.deb'] });
    expect(outcome.status).toBe(0);
    expect(outcome.commands).toEqual([`dpkg -i ${outcome.debs}/a_1.deb ${outcome.debs}/b_2.deb`]);
  });

  it.skipIf(skipUnless('bash', available))('downloads on a miss: update, then one install of every listed package into the cache directory', () => {
    const outcome = runScript({ hit: false });
    expect(outcome.status).toBe(0);
    expect(outcome.commands).toEqual([
      `rm -rf ${outcome.debs}`,
      `mkdir -p ${outcome.debs}`,
      `apt-get update ${APT_FLAGS}`,
      `apt-get install -y --no-install-recommends ${APT_FLAGS} -o Dir::Cache::archives=${outcome.debs} ffmpeg 7zip libreoffice-calc`,
      `rm -rf ${outcome.debs}/partial ${outcome.debs}/lock`,
      expect.stringMatching(/^chown -R \d+:\d+ /),
    ]);
    expect(readdirSync(outcome.debs)).toEqual(['fetched.deb']);
  });

  it.skipIf(skipUnless('bash', available))('discards stale files left in the directory when it has to download', () => {
    const outcome = runScript({ hit: false, cached: ['stale_0.deb'] });
    expect(outcome.status).toBe(0);
    expect(readdirSync(outcome.debs)).toEqual(['fetched.deb']);
  });

  it.skipIf(skipUnless('bash', available))('downloads when the cache was reported as a hit but holds no package files', () => {
    const outcome = runScript({ hit: true, cached: [] });
    expect(outcome.status).toBe(0);
    expect(outcome.commands).toContain(`apt-get update ${APT_FLAGS}`);
    expect(outcome.commands.some((command) => command.startsWith('dpkg'))).toBe(false);
  });

  it.skipIf(skipUnless('bash', available))('falls back to repairing dpkg state and downloading packages, with a warning, when cached files fail to install', () => {
    const outcome = runScript({ hit: true, cached: ['a_1.deb'], dpkgFails: true });
    expect(outcome.status).toBe(0);
    expect(outcome.stdout).toContain('::warning::the cached packages could not be installed');
    expect(outcome.commands).toEqual([
      `dpkg -i ${outcome.debs}/a_1.deb`,
      `rm -rf ${outcome.debs}`,
      `mkdir -p ${outcome.debs}`,
      `apt-get update ${APT_FLAGS}`,
      `apt-get install -y -f --no-install-recommends ${APT_FLAGS} -o Dir::Cache::archives=${outcome.debs}`,
      `apt-get install -y --no-install-recommends ${APT_FLAGS} -o Dir::Cache::archives=${outcome.debs} ffmpeg 7zip libreoffice-calc`,
      `rm -rf ${outcome.debs}/partial ${outcome.debs}/lock`,
      expect.stringMatching(/^chown -R \d+:\d+ /),
    ]);
    expect(readdirSync(outcome.debs)).toEqual(['fetched.deb']);
  });

  it.skipIf(skipUnless('bash', available))('fails when the package list has no packages', () => {
    const outcome = runScript({ hit: false, list: '# nothing\n\n' });
    expect(outcome.status).toBe(1);
    expect(outcome.stderr).toContain('no packages in');
    expect(outcome.commands).toEqual([]);
  });

  it.skipIf(skipUnless('bash', available))('requires its three arguments', () => {
    const result = spawnSync('bash', [SCRIPT], { encoding: 'utf-8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('deb directory');
  });
});

describe('the committed package list and scripts', () => {
  const names = readFileSync(path.join(ACTION_DIR, 'apt-packages.txt'), 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));

  it('holds unique Debian package names, one per line', () => {
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name, name).toMatch(/^[a-z0-9][a-z0-9+.-]+$/);
  });

  it('still installs every tool family the oracle suites call', () => {
    for (const required of ['ffmpeg', '7zip', 'poppler-utils', 'zstd', 'libreoffice-writer', 'imagemagick', 'tesseract-ocr', 'qpdf', 'unrar', 'flac', 'libraw-bin', 'python3-fitz', 'zip', 'unzip', 'bzip2', 'woff-tools']) {
      expect(names, required).toContain(required);
    }
  });

  it.skipIf(skipUnless('bash', available))('parses with bash -n', () => {
    for (const script of [
      path.join(ACTION_DIR, 'install-apt-tools.sh'),
      path.join(ACTION_DIR, 'install-tools.sh'),
      path.join(ROOT, 'scripts', 'install-verapdf.sh'),
    ]) {
      const result = spawnSync('bash', ['-n', script], { encoding: 'utf-8' });
      expect(result.stderr, script).toBe('');
      expect(result.status, script).toBe(0);
    }
  });

  it('starts every part of the setup in the background and fails the step when any part failed', () => {
    const script = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    expect(script).toContain('tasks=(apt pip verapdf epubcheck calibre cadkit libraw ghostxps vtracer oxipng pandoc vmaf quantizr avifenc onnxocr raw)');
    expect(script).toContain('tasks+=(s3)');
    expect(script).toContain('run_bounded "$task" > "$task_logs/$task.log" 2>&1 &');
    expect(script).toContain('failed+=("$task")');
    expect(script).toMatch(/if \[ "\$\{#failed\[@\]\}" -gt 0 \]; then[\s\S]*tool setup failed: \$\{failed\[\*\]\}[\s\S]*return 1/);
    expect(existsSync(path.join(ROOT, 'scripts', 'install-verapdf.sh'))).toBe(true);
  });

  it('installs the EPUB validator from a pinned archive over HTTPS only and checks its digest first', () => {
    const script = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    expect(script).toMatch(/^EPUBCHECK_VERSION=5\.2\.1$/m);
    expect(script).toMatch(/^EPUBCHECK_SHA256=[0-9a-f]{64}$/m);
    expect(script).toContain('curl -fsSL --proto =https --proto-redir =https');
    const check = script.indexOf('sha256sum -c -');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(script.indexOf('unzip -q "$archive"'));
  });

  it('builds the DWG reader from a pinned release archive over HTTPS only, checks its digest before unpacking it, keeps its cold build short, and caches the build and download', () => {
    const tools = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    const install = readFileSync(path.join(ROOT, 'scripts', 'install-libredwg.sh'), 'utf-8');
    expect(install).toMatch(/^LIBREDWG_VERSION="\d+\.\d+(?:\.\d+)?"$/m);
    expect(install).toMatch(/^LIBREDWG_SHA256="[0-9a-f]{64}"$/m);
    // The two programs do not use the JSON/GeoJSON modules; reduce the generated-C compile work while keeping hardening.
    for (const flag of ['--disable-json', '--disable-dependency-tracking', '--disable-libtool-lock']) {
      expect(install, flag).toContain(flag);
    }
    expect(install).toContain('CFLAGS="-O1 -D_FORTIFY_SOURCE=2 -fstack-protector-strong"');
    expect(install).toContain("--proto '=https'");
    expect(install).toContain("--proto-redir '=https'");
    expect(install).toContain('--max-filesize "$MAX_DOWNLOAD_BYTES"');
    expect(install).toContain('--connect-timeout 15');
    expect(install).toContain('--max-time "$attempt_max"');
    expect(install).toContain('--speed-limit 10240');
    expect(install).toContain('--speed-time 20');
    expect(install).toContain('FETCH_BUDGET_SECONDS=');
    expect(install).toContain('FETCH_ATTEMPTS=');
    expect(install).toContain('LIBREDWG_DOWNLOADS');
    expect(install).toContain('cached_fetch');
    const check = install.indexOf('sha256sum --check --strict');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(install.indexOf('tar -xJf'));
    const task = tools.slice(tools.indexOf('task_libredwg() {'));
    expect(task).toContain('LIBREDWG_DOWNLOADS');
    expect(task).toContain('scripts/install-libredwg.sh');
    const action = readFileSync(path.join(ACTION_DIR, 'action.yml'), 'utf-8');
    expect(action).toMatch(/key: libredwg-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ hashFiles\('scripts\/install-libredwg\.sh'\) \}\}/);
    expect(action).toContain('LIBREDWG_CACHE_HIT: ${{ steps.libredwg-cache.outputs.cache-hit }}');
    expect(action).toContain('LIBREDWG_DOWNLOADS: ${{ runner.temp }}/release-downloads/libredwg');
    expect(action).toMatch(/key: libredwg-downloads-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ steps\.release-pins\.outputs\.libredwg \}\}/);
    expect(action).toContain("grep -E '^LIBREDWG_(VERSION|SHA256)=' \"$ACTION_PATH/../../../scripts/install-libredwg.sh\"");
  });

  it('installs veraPDF from a pinned HTTPS archive with bounded timeouts, byte limits, and pre-unpack digest verification', () => {
    const install = readFileSync(VERAPDF_SCRIPT, 'utf-8');
    expect(install).toMatch(/^VERAPDF_VERSION="\d+\.\d+\.\d+"$/m);
    expect(install).toMatch(/^VERAPDF_SHA256="[0-9a-f]{64}"$/m);
    expect(install).toMatch(/^FETCH_BUDGET_SECONDS=180$/m);
    expect(install).toMatch(/^ATTEMPT_MAX_TIME_SECONDS=60$/m);
    expect(install).toContain("--proto '=https' --proto-redir '=https' --tlsv1.2");
    expect(install).toContain('--max-filesize "$MAX_DOWNLOAD_BYTES"');
    expect(install).toContain('--connect-timeout ');
    expect(install).toContain('--max-time ');
    expect(install).toContain('--speed-limit ');
    expect(install).toContain('--speed-time ');
    const check = install.indexOf('sha256sum --check --strict');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(install.indexOf('unzip -q'));
  });

  it('builds cad-convert from native/cad-convert after the Open CASCADE development packages are installed, and fails the apt task when it does not start', () => {
    const tools = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    const names = readFileSync(path.join(ACTION_DIR, 'apt-packages.txt'), 'utf-8');
    for (const pkg of ['libocct-data-exchange-dev', 'libocct-ocaf-dev', 'libocct-modeling-algorithms-dev', 'libocct-modeling-data-dev', 'libocct-foundation-dev']) {
      expect(names, pkg).toContain(pkg);
    }
    const task = tools.slice(tools.indexOf('task_apt() {'), tools.indexOf('task_verapdf() {'));
    const install = task.indexOf('install-apt-tools.sh');
    const build = task.indexOf('native/cad-convert/build.sh');
    expect(install).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(install);
    expect(task).toContain('/usr/local/bin/cad-convert || return 1');
    expect(task).toContain("does not start");
    expect(existsSync(path.join(ROOT, 'native', 'cad-convert', 'build.sh'))).toBe(true);
    expect(existsSync(path.join(ROOT, 'native', 'cad-convert', 'cad-convert.cpp'))).toBe(true);
  });

  it('verifies cad-convert and the trimesh import by name after all parts are done, so a missing one fails the setup with its own message', () => {
    const tools = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    const verify = tools.slice(tools.indexOf('verify_cad_tools() {'), tools.indexOf('main() {'));
    // trimesh imports the distro scipy that sits on the image, which fails against the NumPy 2 of pip: pip's scipy is installed with it.
    expect(readFileSync(path.join(ACTION_DIR, 'pip-packages.txt'), 'utf-8')).toMatch(/^trimesh==5\.1\.1\nscipy==\d+\.\d+\.\d+$/m);
    expect(verify).toContain('command -v cad-convert');
    expect(verify).toContain("::error::cad-convert is not on the PATH");
    expect(verify).toContain("'usage: cad-convert'");
    expect(verify).toContain("python3 -I -c 'import trimesh'");
    expect(verify).toContain('cannot import trimesh');
  });

  it('pins pytz and checks its import by name, since DuckDB needs it for a TIMESTAMPTZ value and declares no dependency on it', () => {
    const tools = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    const verify = tools.slice(tools.indexOf('verify_bench_python_modules() {'), tools.indexOf('main() {'));
    expect(readFileSync(path.join(ACTION_DIR, 'pip-packages.txt'), 'utf-8')).toMatch(/^pytz==\d+(\.\d+)+(\.post\d+)?$/m);
    expect(verify).toContain("python3 -I -c 'import pytz'");
    expect(verify).toContain('cannot import pytz');
  });

  it('installs the ebook converter from a pinned archive over HTTPS only and checks its digest before unpacking it', () => {
    const script = readFileSync(path.join(ACTION_DIR, 'install-tools.sh'), 'utf-8');
    expect(script).toMatch(/^CALIBRE_VERSION=\d+\.\d+\.\d+$/m);
    expect(script).toMatch(/^CALIBRE_SHA256=[0-9a-f]{64}$/m);
    expect(script).toMatch(/^CALIBRE_URL="https:\/\/github\.com\/kovidgoyal\/calibre\/releases\/download\/v\$CALIBRE_VERSION\/calibre-\$CALIBRE_VERSION-x86_64\.txz"$/m);
    const task = script.slice(script.indexOf('task_calibre() {'), script.indexOf('task_raw() {'));
    expect(task).toContain('curl -fsSL --proto =https --proto-redir =https');
    expect(task).toContain('"$CALIBRE_URL"');
    expect(task.indexOf('sha256sum -c -')).toBeGreaterThan(-1);
    expect(task.indexOf('sha256sum -c -')).toBeLessThan(task.indexOf('tar -xJf "$archive"'));
    expect(task).toContain('ebook-convert --version');
  });
});

type VerapdfCurlMode = 'retry-then-ok' | 'status-63' | 'oversized-stream' | 'exact-ceiling' | 'all-fail' | 'bad-digest';

const VERAPDF_CURL_STUB = `#!/usr/bin/env bash
echo "curl $*" >> "$STUB_LOG"
n=0
[ -f "$STUB_COUNT" ] && n="$(cat "$STUB_COUNT")"
n=$((n + 1))
echo "$n" > "$STUB_COUNT"
case "$STUB_MODE" in
  retry-then-ok)
    if [ "$n" -eq 1 ]; then
      printf 'partial-corrupt-bytes'
      echo "curl: (28) Operation timed out" >&2
      exit 28
    fi
    printf 'clean-archive'
    exit 0 ;;
  status-63)
    echo "curl: (63) Maximum file size exceeded" >&2
    exit 63 ;;
  oversized-stream)
    head -c 67108865 /dev/zero
    exit 0 ;;
  exact-ceiling)
    head -c 67108864 /dev/zero
    exit 0 ;;
  all-fail)
    echo "curl: (28) Operation timed out" >&2
    exit 28 ;;
  bad-digest)
    printf 'tampered-archive'
    exit 0 ;;
esac
exit 1
`;

const VERAPDF_SHA256_STUB = `#!/usr/bin/env bash
echo "sha256sum $*" >> "$STUB_LOG"
line="$(cat)"
file="\${line#*  }"
size="$(wc -c < "$file" | tr -d ' ')"
echo "sha256sum-bytes=$size" >> "$STUB_LOG"
if [ "$size" -lt 64 ]; then
  printf 'sha256sum-payload=%s\\n' "$(cat "$file")" >> "$STUB_LOG"
fi
exit 0
`;

function runVerapdfScript(options: { mode: VerapdfCurlMode; realSha256?: boolean }): {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[];
} {
  const work = mkdtempSync(path.join(tmpdir(), 'ci-verapdf-'));
  temps.push(work);
  const bin = path.join(work, 'bin');
  const installDir = path.join(work, 'install');
  mkdirSync(bin);
  mkdirSync(installDir);
  const stubs: Record<string, string> = {
    curl: VERAPDF_CURL_STUB,
    sleep: '#!/usr/bin/env bash\necho "sleep $*" >> "$STUB_LOG"\nexit 0\n',
    unzip: '#!/usr/bin/env bash\necho "unzip $*" >> "$STUB_LOG"\nexit 0\n',
    java: '#!/usr/bin/env bash\necho "java $*" >> "$STUB_LOG"\nexit 0\n',
    ln: '#!/usr/bin/env bash\necho "ln $*" >> "$STUB_LOG"\nexit 0\n',
    verapdf: '#!/usr/bin/env bash\necho "verapdf $*" >> "$STUB_LOG"\necho "veraPDF 1.30.4"\nexit 0\n',
  };
  if (!options.realSha256) stubs.sha256sum = VERAPDF_SHA256_STUB;
  for (const [name, content] of Object.entries(stubs)) {
    const file = path.join(bin, name);
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  }
  const log = path.join(work, 'calls.log');
  writeFileSync(log, '');
  const result = spawnSync('bash', [VERAPDF_SCRIPT, installDir], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      STUB_LOG: log,
      STUB_COUNT: path.join(work, 'count'),
      STUB_MODE: options.mode,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: readFileSync(log, 'utf-8').split('\n').filter(Boolean),
  };
}

describe('scripts/install-verapdf.sh', () => {
  it.skipIf(skipUnless('bash', available))('retries after a transient timeout, discards partial bytes, and passes required TLS and timeout flags', () => {
    const outcome = runVerapdfScript({ mode: 'retry-then-ok' });
    expect(outcome.status, outcome.stderr).toBe(0);
    const curlCalls = outcome.calls.filter((line) => line.startsWith('curl '));
    expect(curlCalls).toHaveLength(2);
    for (const call of curlCalls) {
      expect(call).toContain('--proto =https --proto-redir =https --tlsv1.2');
      expect(call).toContain('--max-filesize 67108864');
      expect(call).toContain('--connect-timeout 15 --max-time 60 --speed-limit 10240 --speed-time 15');
    }
    expect(outcome.calls.filter((line) => line.startsWith('sleep '))).toEqual(['sleep 5']);
    expect(outcome.calls).toContain('sha256sum --check --strict -');
    expect(outcome.calls).toContain('sha256sum-payload=clean-archive');
    expect(outcome.calls.some((line) => line.startsWith('unzip -q '))).toBe(true);
    expect(outcome.calls.some((line) => line.startsWith('java -jar '))).toBe(true);
    expect(outcome.calls).toContain('verapdf --version');
  });

  it.skipIf(skipUnless('bash', available))('fails closed immediately on curl status 63 without retrying or unpacking', () => {
    const outcome = runVerapdfScript({ mode: 'status-63' });
    expect(outcome.status).toBe(1);
    expect(outcome.stderr).toContain('curl status 63');
    expect(outcome.calls.filter((line) => line.startsWith('curl '))).toHaveLength(1);
    expect(outcome.calls.filter((line) => line.startsWith('sleep '))).toEqual([]);
    expect(outcome.calls.some((line) => line.startsWith('sha256sum') || line.startsWith('unzip'))).toBe(false);
  });

  it.skipIf(skipUnless('bash', available))('fails closed immediately when a stream exceeds the 64 MiB ceiling by one byte', () => {
    const outcome = runVerapdfScript({ mode: 'oversized-stream' });
    expect(outcome.status).toBe(1);
    expect(outcome.stderr).toContain('larger than 67108864 bytes');
    expect(outcome.calls.filter((line) => line.startsWith('curl '))).toHaveLength(1);
    expect(outcome.calls.filter((line) => line.startsWith('sleep '))).toEqual([]);
    expect(outcome.calls.some((line) => line.startsWith('sha256sum') || line.startsWith('unzip'))).toBe(false);
  });

  it.skipIf(skipUnless('bash', available))('accepts a stream at the exact 64 MiB ceiling and hands it to digest verification', () => {
    const outcome = runVerapdfScript({ mode: 'exact-ceiling' });
    expect(outcome.status, outcome.stderr).toBe(0);
    expect(outcome.calls).toContain('sha256sum-bytes=67108864');
  });

  it.skipIf(skipUnless('bash', available))('stops after four failed attempts and never runs unpack or install', () => {
    const outcome = runVerapdfScript({ mode: 'all-fail' });
    expect(outcome.status).toBe(1);
    expect(outcome.stderr).toContain('failed to download');
    expect(outcome.stderr).toContain('after 4 attempts (status 28)');
    expect(outcome.calls.filter((line) => line.startsWith('curl '))).toHaveLength(4);
    expect(outcome.calls.filter((line) => line.startsWith('sleep '))).toEqual(['sleep 5', 'sleep 5', 'sleep 5']);
    expect(outcome.calls.some((line) => line.startsWith('sha256sum') || line.startsWith('unzip'))).toBe(false);
  });

  it.skipIf(skipUnless('bash and sha256sum', available && sha256sumAvailable))('fails closed on a SHA-256 mismatch before unzip or java runs', () => {
    const outcome = runVerapdfScript({ mode: 'bad-digest', realSha256: true });
    expect(outcome.status).not.toBe(0);
    expect(outcome.calls.filter((line) => line.startsWith('curl '))).toHaveLength(1);
    expect(outcome.calls.some((line) => line.startsWith('unzip') || line.startsWith('java'))).toBe(false);
  });
});
