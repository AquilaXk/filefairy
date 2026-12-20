import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readBaseline } from '../bench/gate';
import { readGaps } from '../bench/parity-gaps';
import { skipUnless } from './helpers/strict-skip';

/**
 * The office rows of the benchmark run inside the worker image in the nightly workflow (docs/policy-decisions.md, entry 386), so both sides of
 * a row meet the LibreOffice of production. The container is not started by the test run: the script prints the command it would run, and
 * the workflow is read as YAML.
 */

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'bench-in-worker-image.sh');

function dryRun(args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync('bash', [SCRIPT, 'example/worker:main', ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', BENCH_IMAGE_DRY_RUN: '1', BENCH_IMAGE_PYTHON: '3.13', BENCH_IMAGE_ORACLES: '/tmp/oracles', ...env, NODE_ENV: 'test' },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe('scripts/bench-in-worker-image.sh', () => {
  it('starts the container with the flags of the worker service: no capabilities, no new privileges, the repository seccomp profile', () => {
    const command = dryRun(['--parity', '--family', 'document']);
    expect(command).toContain('--cap-drop ALL');
    expect(command).toContain('no-new-privileges:true');
    expect(command).toContain(`seccomp=${path.join(ROOT, 'docker', 'seccomp-worker.json')}`);
    expect(command).toMatch(/--user \d+:\d+/);
  });

  it('mounts the checkout, and the oracles over the dist-packages of the image Python', () => {
    const command = dryRun(['--family', 'data']);
    expect(command).toContain(`-v ${ROOT}:/work`);
    expect(command).toContain('-v /tmp/oracles:/usr/local/lib/python3.13/dist-packages:ro');
  });

  it('runs the benchmark with the image node and without the NODE_ENV the image sets, and hands on its arguments as they are', () => {
    const command = dryRun(['--parity', '--family', 'document,data,cad', '--baseline', 'bench/baseline-office-image.json']);
    expect(command).toContain('unset\\ NODE_ENV');
    expect(command).toContain('node_modules/.bin/tsx\\ bench/run.ts');
    expect(command.replace(/\\,/g, ',').endsWith('bench --parity --family document,data,cad --baseline bench/baseline-office-image.json')).toBe(true);
  });

  it('passes the strict mode and the run that a report names, and nothing else of the environment', () => {
    const command = dryRun(['--family', 'data'], { ORACLE_STRICT_MODE: '1', GITHUB_SHA: 'abc', GITHUB_REF_NAME: 'main', GITHUB_EVENT_NAME: 'schedule', SECRET_TOKEN: 'x' });
    const passed = [...command.matchAll(/ -e (\w+)=(\S+)/g)].map((match) => `${match[1]}=${match[2]}`).sort();
    expect(passed).toEqual(['GITHUB_EVENT_NAME=schedule', 'GITHUB_REF_NAME=main', 'GITHUB_SHA=abc', 'HOME=/home/easyconvert', 'ORACLE_STRICT_MODE=1']);
  });

  it('asks for the wheels of the oracles that the families run here read their outputs back with, at the versions the runner installs', () => {
    const script = fs.readFileSync(SCRIPT, 'utf-8');
    const pins = fs.readFileSync(path.join(ROOT, '.github', 'actions', 'ci-setup', 'pip-packages.txt'), 'utf-8');
    const pattern = /oracle_pattern='\^\(([^)]*)\)=='/.exec(script)?.[1] ?? '';
    const names = pattern.split('|');
    expect(names).toEqual(expect.arrayContaining(['pyarrow', 'duckdb', 'openpyxl', 'olefile', 'xlrd', 'ezdxf', 'pymupdf', 'pytz']));
    for (const name of names) expect(pins, name).toMatch(new RegExp(`^${name}==`, 'm'));
  });
});

describe('the nightly job of the office rows', () => {
  const nightly = parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'nightly.yml'), 'utf-8')) as {
    jobs: Record<string, { 'runs-on': string; permissions?: Record<string, string>; 'continue-on-error'?: boolean; env?: Record<string, string>; steps: Array<{ name?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, string> }> }>;
  };
  const job = nightly.jobs['bench-parity-office-image'];

  it('runs on the arm runner, logs in with the workflow token and pulls the image main names (private, arm64 only) and builds nothing', () => {
    const deploy = parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-oci.yml'), 'utf-8')) as {
      env?: Record<string, string>;
    };
    expect(job['runs-on']).toBe('ubuntu-24.04-arm');
    expect(job.permissions).toEqual({ contents: 'read', packages: 'read', actions: 'write' });
    expect(job.env?.WORKER_REPO).toBe(deploy.env?.WORKER_REPO);
    expect(job.env?.WEB_REPO).toBe(deploy.env?.WEB_REPO);
    const login = job.steps.find((step) => step.uses?.startsWith('docker/login-action@'));
    expect(login?.with).toEqual({ registry: 'ghcr.io', username: '${{ github.actor }}', password: '${{ secrets.GITHUB_TOKEN }}' });
    const pull = job.steps.find((step) => step.name === 'Pull the worker image of main');
    expect(pull?.run).toContain('docker pull');
    expect(pull?.run).toContain('-worker:main');
    expect(pull?.run).toContain('RepoDigests');
    expect(pull?.run).toContain('for attempt in 1 2 3');
    expect(pull?.run).not.toContain('pinned="$image"');
    expect(job.steps.indexOf(login as never)).toBeLessThan(job.steps.indexOf(pull as never));
    expect(job.steps.some((step) => step.uses?.startsWith('docker/build-push-action'))).toBe(false);
  });

  it('runs the families that the suite decides, never vector, under the strict mode, against its own baseline and gap file', () => {
    expect(job.env?.OFFICE_IMAGE_FAMILIES).toBe('document,data,cad');
    const run = job.steps.find((step) => step.name === 'Run the parity benchmark in the worker image');
    expect(run?.env?.ORACLE_STRICT_MODE).toBe('1');
    expect(run?.run).toContain('scripts/bench-in-worker-image.sh');
    expect(run?.run).toContain('--parity');
    expect(run?.run).toContain('--baseline bench/baseline-office-image.json');
    expect(run?.run).toContain('--gaps bench/parity-gaps-office-image.json');
  });

  it('enforces the baseline recorded from its worker-image report without continue-on-error', () => {
    expect(job['continue-on-error']).toBeUndefined();
    const entries = Object.keys(readBaseline(path.join(ROOT, 'bench', 'baseline-office-image.json')).entries);
    expect(entries.length).toBe(1037);
    expect(entries.every((id) => /^(document|data|cad)\//.test(id))).toBe(true);
    for (const family of ['document/', 'data/', 'cad/']) {
      expect(entries.some((id) => id.startsWith(family))).toBe(true);
    }
    const gaps = readGaps(path.join(ROOT, 'bench', 'parity-gaps-office-image.json'));
    expect(gaps.gaps).toEqual([]);
    expect(gaps.acceptedSlowdowns).toEqual([]);
  });

  it('uploads the report, so that --baseline-from-report has a file to read', () => {
    const upload = job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with).toMatchObject({ name: 'bench-office-image-results', path: 'bench-results/' });
  });

  it('checks out full history and covers every non-source COPY and bind mount of Dockerfile.worker in worker_runtime_paths', () => {
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(0);

    const pull = job.steps.find((step) => step.name === 'Pull the worker image of main');
    const block = /worker_runtime_paths=\(\n([\s\S]*?)\n\s*\)/.exec(pull?.run ?? '')?.[1] ?? '';
    const pathspecs = block
      .split('\n')
      .map((line) => line.trim().replace(/^'|'$/g, ''))
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    expect(pathspecs.length).toBeGreaterThanOrEqual(8);

    const COMPILED_OR_META = [
      /^package(-lock)?\.json$|^package\*\.json$/,
      /^tsconfig\.json$/,
      /^src\//,
      /^THIRD_PARTY_NOTICES\.md$/,
      /^scripts\/(build-bundles\.mjs|worker-healthcheck\.js|(erase-account|backfill-dlq-index|set-account-tier|confirm-account-email|grant-test-credits|set-account-suspension|cancel-job|count-accounts|grant-event-credits)\.ts)$/,
    ];
    const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile.worker'), 'utf-8');
    const copies = dockerfile
      .split('\n')
      .filter((line) => /^COPY\b/.test(line) && !line.includes('--from='))
      .flatMap((line) => line.replace(/^COPY\s+(--\S+\s+)*/, '').split(/\s+/).slice(0, -1));
    const bindMounts = [...dockerfile.matchAll(/--mount=type=bind,[^\\\n]*source=([^\s,\\]+)/g)].map((match) => match[1]);
    expect(copies.length).toBeGreaterThan(20);
    expect(bindMounts).toContain('docker/sharp-libvips');

    // Verify each COPY and bind-mount source (including nested files inside copied directories) with real git diff --quiet.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dockerfile-pathspec-check-'));
    try {
      const git = (...args: string[]) =>
        spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
          encoding: 'utf-8',
        });
      expect(git('init', '-q').status).toBe(0);
      fs.writeFileSync(path.join(repo, '.keep'), 'init\n');
      expect(git('add', '.keep').status).toBe(0);
      expect(git('commit', '-q', '-m', 'init').status).toBe(0);
      const base = git('rev-parse', 'HEAD').stdout.trim();

      const runtimeSources = [...new Set([...copies, ...bindMounts])].filter(
        (source) => !COMPILED_OR_META.some((pattern) => pattern.test(source))
      );
      const probes: Array<{ source: string; probe: string }> = [];
      for (const source of runtimeSources) {
        const normalized = source.replace(/\/$/, '');
        const fullOnHost = path.join(ROOT, normalized);
        const candidates =
          source.endsWith('/') || (fs.existsSync(fullOnHost) && fs.statSync(fullOnHost).isDirectory())
            ? [`${normalized}/probe.txt`, `${normalized}/nested/probe.txt`]
            : [normalized];
        for (const probe of candidates) {
          const target = path.join(repo, probe);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, `probe ${probe}\n`);
          probes.push({ source, probe });
        }
      }
      expect(git('add', '--', ...probes.map((entry) => entry.probe)).status).toBe(0);
      expect(git('commit', '-q', '-m', 'add runtime probes').status).toBe(0);
      const diff = git('diff', '--name-only', base, 'HEAD', '--', ...pathspecs);
      expect(diff.status, diff.stderr).toBe(0);
      const matched = new Set(diff.stdout.split('\n').map((line) => line.trim()).filter(Boolean));
      for (const { source, probe } of probes) {
        expect(matched.has(probe), `Dockerfile.worker source ${source} (probe ${probe}) is not matched by worker_runtime_paths`).toBe(true);
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('the worker image pull step', () => {
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
  const nightly = parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'nightly.yml'), 'utf-8')) as {
    jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
  };
  const pull = nightly.jobs['bench-parity-office-image'].steps.find((step) => step.name === 'Pull the worker image of main');
  const temps: string[] = [];

  afterAll(() => {
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  });

  function runPull(options: { failPulls?: number; inspectFails?: boolean; digest?: string; repository?: string; workerRepo?: string; nocasematch?: boolean } = {}) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-'));
    temps.push(work);
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    const callsLog = path.join(work, 'calls.log');
    const attemptCount = path.join(work, 'attempts');
    fs.writeFileSync(callsLog, '');
    fs.writeFileSync(attemptCount, '0');
    const dockerStub = `#!/bin/bash
echo "docker $*" >> "$STUB_CALLS"
case "$1" in
  pull)
    n=$(cat "$STUB_ATTEMPTS")
    n=$((n + 1))
    echo "$n" > "$STUB_ATTEMPTS"
    if [ "$n" -le "\${STUB_FAIL_PULLS:-0}" ]; then
      echo "transient registry error" >&2
      exit 1
    fi
    # Real docker pull --quiet writes the pulled reference to stdout; the pull helper must not capture it into pinned.
    printf '%s\\n' "$3"
    exit 0 ;;
  image)
    if [ -n "\${STUB_INSPECT_FAILS:-}" ]; then
      echo "docker daemon error" >&2
      exit 1
    fi
    case "$*" in
      *RepoDigests*) if [ -n "\${STUB_DIGEST:-}" ]; then printf '%s\\n' "\$STUB_DIGEST"; fi ;;
      *revision*) echo "deadbeef" ;;
    esac
    exit 0 ;;
  run)
    echo "LibreOffice 26.8.2.2"
    exit 0 ;;
esac
exit 1
`;
    const sleepStub = `#!/bin/bash
echo "sleep $*" >> "$STUB_CALLS"
exit 0
`;
    fs.writeFileSync(path.join(bin, 'docker'), dockerStub, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), sleepStub, { mode: 0o755 });
    const output = path.join(work, 'github_output');
    const summary = path.join(work, 'github_summary');
    fs.writeFileSync(output, '');
    fs.writeFileSync(summary, '');
    const script = `${options.nocasematch ? 'shopt -s nocasematch\n' : ''}${pull?.run ?? 'false'}`;
    const result = spawnSync('bash', ['-c', script], {
      cwd: work,
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GITHUB_REPOSITORY: options.repository ?? 'AquilaXk/easyconvert',
        WORKER_REPO: options.workerRepo ?? '',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        STUB_CALLS: callsLog,
        STUB_ATTEMPTS: attemptCount,
        STUB_FAIL_PULLS: String(options.failPulls ?? 0),
        STUB_INSPECT_FAILS: options.inspectFails ? '1' : '',
        STUB_DIGEST: options.digest ?? 'ghcr.io/aquilaxk/easyconvert-worker@sha256:' + 'a'.repeat(64),
      },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      output: fs.readFileSync(output, 'utf-8').trim(),
      summary: fs.readFileSync(summary, 'utf-8').trim(),
      calls: fs.readFileSync(callsLog, 'utf-8').trim().split('\n').filter(Boolean),
    };
  }

  it.skipIf(skipUnless('bash', bash.status === 0))('retries transient pulls, pins the pulled digest, and records it in outputs and summary', () => {
    const pinned = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'b'.repeat(64)}`;
    const res = runPull({ failPulls: 2, digest: pinned });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${pinned}`);
    expect(res.summary).toContain(pinned);
    expect(res.summary).toContain('deadbeef');
    expect(res.summary).toContain('LibreOffice 26.8.2.2');
    expect(res.calls.filter((c) => c.startsWith('docker pull'))).toHaveLength(3);
    expect(res.calls.filter((c) => c.startsWith('sleep '))).toEqual(['sleep 10', 'sleep 20']);
    expect(res.calls.some((c) => c.includes('org.opencontainers.image.revision') && c.endsWith(pinned))).toBe(true);
    expect(res.calls.some((c) => c.includes(`--entrypoint soffice ${pinned}`))).toBe(true);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('selects the matching repository digest from multi-entry RepoDigests and lowercases the repository prefix', () => {
    const pinned = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'c'.repeat(64)}`;
    const res = runPull({
      repository: 'AquilaXk/EasyConvert',
      digest: [`ghcr.io/other/repo@sha256:${'d'.repeat(64)}`, 'ghcr.io/aquilaxk/easyconvert-worker@sha256:bad', pinned].join('\n'),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${pinned}`);
    expect(res.calls.some((c) => c.includes('org.opencontainers.image.revision') && c.endsWith(pinned))).toBe(true);
    expect(res.calls.some((c) => c.includes(`--entrypoint soffice ${pinned}`))).toBe(true);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('pulls WORKER_REPO when configured even if GITHUB_REPOSITORY was renamed', () => {
    const pinned = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'f'.repeat(64)}`;
    const res = runPull({
      repository: 'AquilaXk/filefairy',
      workerRepo: 'ghcr.io/aquilaxk/easyconvert-worker',
      digest: pinned,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${pinned}`);
    expect(res.calls.some((c) => c === 'docker pull --quiet ghcr.io/aquilaxk/easyconvert-worker:main')).toBe(true);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('matches dots in the repository name literally rather than as regex wildcards', () => {
    const fakeMatch = `ghcr.io/myXorg/myXrepo-worker@sha256:${'e'.repeat(64)}`;
    const rejected = runPull({ repository: 'my.org/my.repo', digest: fakeMatch });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('::error::');
    expect(rejected.output).toBe('');

    const exact = `ghcr.io/my.org/my.repo-worker@sha256:${'e'.repeat(64)}`;
    const accepted = runPull({ repository: 'my.org/my.repo', digest: exact });
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(accepted.output).toBe(`image=${exact}`);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails closed on uppercase sha256 even when nocasematch was previously enabled', () => {
    const upper = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'A'.repeat(64)}`;
    const res = runPull({ digest: upper, nocasematch: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('::error::');
    expect(res.output).toBe('');
    expect(res.summary).toBe('');
    expect(res.calls.some((c) => c.startsWith('docker run'))).toBe(false);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails closed after three failed pulls, when docker image inspect errors, and when RepoDigests is empty', () => {
    const failedPull = runPull({ failPulls: 3 });
    expect(failedPull.status).toBe(1);
    expect(failedPull.stderr).toContain('could not pull');
    expect(failedPull.calls.filter((c) => c.startsWith('docker pull'))).toHaveLength(3);

    const failedInspect = runPull({ inspectFails: true });
    expect(failedInspect.status).not.toBe(0);
    expect(failedInspect.output).toBe('');

    const emptyDigests = runPull({ digest: '' });
    expect(emptyDigests.status).toBe(1);
    expect(emptyDigests.stderr).toContain('::error::');
    expect(emptyDigests.output).toBe('');
    expect(emptyDigests.summary).toBe('');
    expect(emptyDigests.calls.some((c) => c.startsWith('docker run'))).toBe(false);
  });

  it.skipIf(skipUnless('bash', bash.status === 0)).each([
    ['non-digest string', 'invalid'],
    ['mutable tag instead of digest', 'ghcr.io/aquilaxk/easyconvert-worker:main'],
    ['wrong repository prefix', `ghcr.io/other/repo@sha256:${'a'.repeat(64)}`],
    ['web repository instead of worker', `ghcr.io/aquilaxk/easyconvert-web@sha256:${'a'.repeat(64)}`],
    ['wrong registry host', `docker.io/aquilaxk/easyconvert-worker@sha256:${'a'.repeat(64)}`],
    ['non-sha256 algorithm', `ghcr.io/aquilaxk/easyconvert-worker@sha512:${'a'.repeat(64)}`],
    ['short sha256 hex', `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'a'.repeat(63)}`],
    ['overlong sha256 hex', `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'a'.repeat(65)}`],
    ['non-hex character in sha256', `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'g'.repeat(64)}`],
    ['uppercase hex in sha256', `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'A'.repeat(64)}`],
    ['trailing whitespace or token', `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'a'.repeat(64)} extra`],
    ['leading whitespace', ` ghcr.io/aquilaxk/easyconvert-worker@sha256:${'a'.repeat(64)}`],
  ])('fails closed without falling back to mutable :main for %s', (_label, badDigest) => {
    const res = runPull({ digest: badDigest });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('::error::');
    expect(res.output).toBe('');
    expect(res.summary).toBe('');
    expect(res.calls.some((c) => c.startsWith('docker run'))).toBe(false);
  });
});

describe('the worker image freshness check against git history', () => {
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
  const gitCheck = spawnSync('git', ['--version'], { encoding: 'utf-8' });
  const nightly = parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'nightly.yml'), 'utf-8')) as {
    jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
  };
  const pull = nightly.jobs['bench-parity-office-image'].steps.find((step) => step.name === 'Pull the worker image of main');
  const temps: string[] = [];

  afterAll(() => {
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  });

  function gitIn(dir: string, ...args: string[]): string {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf-8',
    });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  }

  function commitFile(dir: string, rel: string, content: string): string {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    gitIn(dir, 'add', '--', rel);
    gitIn(dir, 'commit', '-q', '-m', `update ${rel}`);
    return gitIn(dir, 'rev-parse', 'HEAD');
  }

  interface RepoPullOptions {
    repoDir: string;
    mainRevision: string;
    mainDigest?: string;
    workerRepo?: string;
    webRepo?: string;
    /** Map of `<repo>:<tag>` to `{ digest, revision }` for manifest inspect + pull + image inspect. */
    registry: Record<string, { digest?: string; revision?: string }>;
    /** Map of `<repo>:<tag>` to `{ error, failCount? }` for simulating transient or persistent manifest inspect errors. */
    manifestErrors?: Record<string, { error: string; failCount?: number }>;
  }

  function runPullInRepo(options: RepoPullOptions) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-git-'));
    temps.push(work);
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    const callsLog = path.join(work, 'calls.log');
    const regDir = path.join(work, 'registry');
    fs.mkdirSync(regDir);
    const output = path.join(work, 'github_output');
    const summary = path.join(work, 'github_summary');
    fs.writeFileSync(callsLog, '');
    fs.writeFileSync(output, '');
    fs.writeFileSync(summary, '');

    const workerRepo = options.workerRepo ?? 'ghcr.io/aquilaxk/easyconvert-worker';
    const mainDigest = options.mainDigest ?? `${workerRepo}@sha256:${'1'.repeat(64)}`;
    const registry: Record<string, { digest?: string; revision?: string }> = {
      [`${workerRepo}:main`]: { digest: mainDigest, revision: options.mainRevision },
      ...options.registry,
    };
    const keyFile = (ref: string) => ref.replace(/[/:@]/g, '_');
    for (const [ref, entry] of Object.entries(registry)) {
      fs.writeFileSync(path.join(regDir, `${keyFile(ref)}.exists`), '1');
      if (entry.digest !== undefined) {
        fs.writeFileSync(path.join(regDir, `${keyFile(ref)}.digest`), `${entry.digest}\n`);
        fs.writeFileSync(path.join(regDir, `${keyFile(entry.digest)}.exists`), '1');
        fs.writeFileSync(path.join(regDir, `${keyFile(entry.digest)}.digest`), `${entry.digest}\n`);
      }
      if (entry.revision !== undefined) {
        fs.writeFileSync(path.join(regDir, `${keyFile(ref)}.revision`), `${entry.revision}\n`);
        if (entry.digest !== undefined) {
          fs.writeFileSync(path.join(regDir, `${keyFile(entry.digest)}.revision`), `${entry.revision}\n`);
        }
      }
    }
    for (const [ref, err] of Object.entries(options.manifestErrors ?? {})) {
      const k = keyFile(ref);
      fs.writeFileSync(path.join(regDir, `${k}.merr`), `${err.error}\n`);
      fs.writeFileSync(path.join(regDir, `${k}.mfail`), `${err.failCount ?? 99}\n`);
      fs.writeFileSync(path.join(regDir, `${k}.mcount`), '0\n');
    }

    const dockerStub = `#!/bin/bash
echo "docker $*" >> "$STUB_CALLS"
key_of() { printf '%s' "$1" | tr '/:@' '___'; }
case "$1" in
  pull)
    ref="$3"
    [ -f "$STUB_REGISTRY/$(key_of "$ref").exists" ] || { echo "manifest unknown: $ref" >&2; exit 1; }
    # Real docker pull --quiet writes the pulled reference to stdout.
    printf '%s\\n' "$ref"
    exit 0 ;;
  manifest)
    [ "$2" = "inspect" ] || exit 1
    k="$(key_of "$3")"
    if [ -f "$STUB_REGISTRY/$k.merr" ]; then
      n=$(cat "$STUB_REGISTRY/$k.mcount")
      n=$((n + 1))
      echo "$n" > "$STUB_REGISTRY/$k.mcount"
      max=$(cat "$STUB_REGISTRY/$k.mfail")
      if [ "$n" -le "$max" ]; then
        cat "$STUB_REGISTRY/$k.merr" >&2
        exit 1
      fi
    fi
    [ -f "$STUB_REGISTRY/$k.exists" ] || { echo "no such manifest: $3" >&2; exit 1; }
    echo '{"schemaVersion":2}'
    exit 0 ;;
  image)
    ref="$5"
    k="$(key_of "$ref")"
    case "$*" in
      *RepoDigests*) [ -f "$STUB_REGISTRY/$k.digest" ] && cat "$STUB_REGISTRY/$k.digest" ;;
      *revision*) [ -f "$STUB_REGISTRY/$k.revision" ] && cat "$STUB_REGISTRY/$k.revision" ;;
      *) exit 1 ;;
    esac
    exit 0 ;;
  run)
    echo "LibreOffice 26.8.2.2"
    exit 0 ;;
esac
exit 1
`;
    fs.writeFileSync(path.join(bin, 'docker'), dockerStub, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/bash\necho "sleep $*" >> "$STUB_CALLS"\nexit 0\n', { mode: 0o755 });

    const result = spawnSync('bash', ['-c', pull?.run ?? 'false'], {
      cwd: options.repoDir,
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GITHUB_REPOSITORY: 'AquilaXk/filefairy',
        WORKER_REPO: workerRepo,
        WEB_REPO: options.webRepo ?? 'ghcr.io/aquilaxk/easyconvert-web',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        STUB_CALLS: callsLog,
        STUB_REGISTRY: regDir,
      },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: fs.readFileSync(output, 'utf-8').trim(),
      summary: fs.readFileSync(summary, 'utf-8').trim(),
      calls: fs.readFileSync(callsLog, 'utf-8').trim().split('\n').filter(Boolean),
    };
  }

  const ready = bash.status === 0 && gitCheck.status === 0;
  const GIT_PULL_TIMEOUT_MS = 15_000;

  it.skipIf(skipUnless('bash and git', ready))('keeps :main without extra registry lookups when only app or test files changed since :main', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const base = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    commitFile(repo, 'src/lib/conversions/cad-dgn.ts', 'export const ok = true;\n');
    commitFile(repo, 'tests/cad-dgn-reader.test.ts', 'export const t = 1;\n');

    const mainDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'2'.repeat(64)}`;
    const res = runPullInRepo({ repoDir: repo, mainRevision: base, mainDigest, registry: {} });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${mainDigest}`);
    expect(res.calls.some((c) => c.startsWith('docker manifest'))).toBe(false);
    expect(res.calls.filter((c) => c.startsWith('docker pull'))).toHaveLength(1);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('switches from stale :main to the newest verified sha-<commit> matching HEAD worker-runtime files (reproducing the cadkit miss after test-only commits)', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    commitFile(repo, 'scripts/install-cadkit.sh', '#!/bin/bash\necho cadkit\n');
    const buildCommit = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\nCOPY scripts/install-cadkit.sh /tmp/\n');
    commitFile(repo, 'tests/alias.test.ts', 'export const fix1 = 1;\n');
    commitFile(repo, 'tests/jobs.test.ts', 'export const fix2 = 2;\n');

    const freshDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'3'.repeat(64)}`;
    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      registry: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${buildCommit}`]: { digest: freshDigest, revision: buildCommit },
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${buildCommit}`]: { digest: `ghcr.io/aquilaxk/easyconvert-web@sha256:${'4'.repeat(64)}`, revision: buildCommit },
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${freshDigest}`);
    expect(res.summary).toContain(`sha-${buildCommit}`);
    expect(res.summary).toContain(freshDigest);
    expect(res.calls.some((c) => c === `docker pull --quiet ghcr.io/aquilaxk/easyconvert-worker:sha-${buildCommit}`)).toBe(true);
    expect(res.calls.some((c) => c.includes(`--entrypoint soffice ${freshDigest}`))).toBe(true);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('skips a worker sha-<commit> whose companion web image was never pushed (unverified build)', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    const goodBuild = commitFile(repo, 'scripts/install-cadkit.sh', '#!/bin/bash\necho v1\n');
    const brokenBuild = commitFile(repo, 'src/lib/worker.ts', 'export const x = 1;\n');

    const goodDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'5'.repeat(64)}`;
    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      registry: {
        // brokenBuild pushed worker only (boot/hardening/Trivy failed before web push)
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${brokenBuild}`]: { digest: `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'9'.repeat(64)}`, revision: brokenBuild },
        // goodBuild pushed both worker and web
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${goodBuild}`]: { digest: goodDigest, revision: goodBuild },
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${goodBuild}`]: { digest: `ghcr.io/aquilaxk/easyconvert-web@sha256:${'6'.repeat(64)}`, revision: goodBuild },
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${goodDigest}`);
    expect(res.calls.some((c) => c.includes(`sha-${brokenBuild}`) && c.startsWith('docker pull'))).toBe(false);
    expect(res.calls.some((c) => c === `docker pull --quiet ghcr.io/aquilaxk/easyconvert-worker:sha-${goodBuild}`)).toBe(true);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('fails closed when a candidate sha-<commit> tag carries a mismatched revision label', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    const headCommit = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\nRUN true\n');

    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      registry: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${headCommit}`]: { digest: `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'7'.repeat(64)}`, revision: oldMain },
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${headCommit}`]: { digest: `ghcr.io/aquilaxk/easyconvert-web@sha256:${'8'.repeat(64)}`, revision: headCommit },
      },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('::error::');
    expect(res.stderr).toContain('expected');
    expect(res.output).toBe('');
    expect(res.calls.some((c) => c.startsWith('docker run'))).toBe(false);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('stops searching past the latest worker-runtime change instead of picking an outdated sha-<commit>', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    const intermediateBuild = commitFile(repo, 'scripts/install-cadkit.sh', '#!/bin/bash\necho v1\n');
    commitFile(repo, 'scripts/install-cadkit.sh', '#!/bin/bash\necho v2\n');

    const mainDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'d'.repeat(64)}`;
    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      mainDigest,
      registry: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${intermediateBuild}`]: { digest: `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'e'.repeat(64)}`, revision: intermediateBuild },
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${intermediateBuild}`]: { digest: `ghcr.io/aquilaxk/easyconvert-web@sha256:${'f'.repeat(64)}`, revision: intermediateBuild },
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('::warning::');
    expect(res.output).toBe(`image=${mainDigest}`);
    expect(res.calls.some((c) => c.includes(`sha-${intermediateBuild}`))).toBe(false);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('warns and keeps the pinned :main digest when :main is stale and no verified sha-<commit> exists yet', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\nRUN echo new\n');

    const mainDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'a'.repeat(64)}`;
    const res = runPullInRepo({ repoDir: repo, mainRevision: oldMain, mainDigest, registry: {} });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('::warning::');
    expect(res.output).toBe(`image=${mainDigest}`);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('switches to a verified sha-<commit> when :main names an orphaned revision absent from history', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const headCommit = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');

    const freshDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'b'.repeat(64)}`;
    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: '0'.repeat(40),
      registry: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${headCommit}`]: { digest: freshDigest, revision: headCommit },
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${headCommit}`]: { digest: `ghcr.io/aquilaxk/easyconvert-web@sha256:${'c'.repeat(64)}`, revision: headCommit },
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${freshDigest}`);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('retries transient manifest inspect failures with backoff and does not retry genuine missing manifests', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    const buildCommit = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\nRUN true\n');
    const testFixCommit = commitFile(repo, 'tests/foo.test.ts', 'export const ok = true;\n');

    const freshDigest = `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'4'.repeat(64)}`;
    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      registry: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${buildCommit}`]: { digest: freshDigest, revision: buildCommit },
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${buildCommit}`]: { digest: `ghcr.io/aquilaxk/easyconvert-web@sha256:${'5'.repeat(64)}`, revision: buildCommit },
      },
      manifestErrors: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${buildCommit}`]: { error: '503 Service Unavailable', failCount: 2 },
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`image=${freshDigest}`);
    // Missing tag on testFixCommit must return immediately with zero retries; transient 503 on buildCommit retries twice.
    expect(res.calls.filter((c) => c === `docker manifest inspect ghcr.io/aquilaxk/easyconvert-worker:sha-${testFixCommit}`)).toHaveLength(1);
    expect(res.calls.filter((c) => c === `docker manifest inspect ghcr.io/aquilaxk/easyconvert-worker:sha-${buildCommit}`)).toHaveLength(3);
    expect(res.calls.filter((c) => c.startsWith('sleep '))).toEqual(['sleep 5', 'sleep 10']);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('fails closed on persistent registry auth errors instead of silently falling back to stale :main', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    const buildCommit = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\nRUN true\n');

    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      registry: {
        [`ghcr.io/aquilaxk/easyconvert-worker:sha-${buildCommit}`]: { digest: `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'6'.repeat(64)}`, revision: buildCommit },
      },
      manifestErrors: {
        [`ghcr.io/aquilaxk/easyconvert-web:sha-${buildCommit}`]: { error: 'denied: permission_denied' },
      },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('::error::');
    expect(res.stderr).toContain('permission_denied');
    expect(res.output).toBe('');
    expect(res.calls.some((c) => c.startsWith('docker run'))).toBe(false);
  }, GIT_PULL_TIMEOUT_MS);

  it.skipIf(skipUnless('bash and git', ready))('honors explicit WEB_REPO even when WORKER_REPO does not end with -worker', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pull-repo-'));
    temps.push(repo);
    gitIn(repo, 'init', '-q');
    const oldMain = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\n');
    const unverifiedHead = commitFile(repo, 'Dockerfile.worker', 'FROM debian:trixie\nRUN true\n');

    const customWorker = 'ghcr.io/aquilaxk/custom-engine';
    const customWeb = 'ghcr.io/aquilaxk/custom-frontend';
    const mainDigest = `${customWorker}@sha256:${'1'.repeat(64)}`;
    const res = runPullInRepo({
      repoDir: repo,
      mainRevision: oldMain,
      mainDigest,
      workerRepo: customWorker,
      webRepo: customWeb,
      registry: {
        // Worker tag exists, companion customWeb tag does not: must NOT pull unverified worker.
        [`${customWorker}:sha-${unverifiedHead}`]: { digest: `${customWorker}@sha256:${'2'.repeat(64)}`, revision: unverifiedHead },
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('::warning::');
    expect(res.output).toBe(`image=${mainDigest}`);
    expect(res.calls).toContain(`docker manifest inspect ${customWeb}:sha-${unverifiedHead}`);
    expect(res.calls.some((c) => c.startsWith(`docker pull --quiet ${customWorker}:sha-`))).toBe(false);
  }, GIT_PULL_TIMEOUT_MS);
});
