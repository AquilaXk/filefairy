import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { waitUntilStopped } from './helpers/process-state';
import { skipUnless } from './helpers/strict-skip';

/**
 * .github/actions/ci-setup/install-tools.sh runs the independent parts of the tool setup at once. A part that
 * hangs must not hold the runner until the job timeout, and a part that fails must say which one and show its log.
 * The script is sourced into a bash process here so its functions run for real: the limits are exercised with tasks
 * that sleep past them, and the S3 test server task runs against stub `docker` and `curl` binaries that record
 * what they were asked to do.
 */

const ROOT = path.resolve(__dirname, '..');
const ACTION_DIR = path.join(ROOT, '.github', 'actions', 'ci-setup');
const SCRIPT = path.join(ACTION_DIR, 'install-tools.sh');
const IMAGE_PIN = path.join(ACTION_DIR, 's3-test-server-image.txt');

const bash4 = spawnSync('bash', ['-c', '(( BASH_VERSINFO[0] >= 4 ))']).status === 0;
const gnuTimeout = spawnSync('timeout', ['--version'], { encoding: 'utf-8' }).stdout?.includes('GNU coreutils') ?? false;
const sha256sum = spawnSync('sha256sum', ['--version'], { encoding: 'utf-8' }).status === 0;
const canRunSetup = bash4 && gnuTimeout && sha256sum;
const NEEDS = 'bash 4 or newer, GNU timeout and sha256sum';

/** Longest a limit test may take: the sleeping task is cut after 2 s, so anything near its 30 s sleep is a failure. */
const FAST_FAIL_BUDGET_MS = 15_000;
const SLEEP_PAST_LIMIT_SECONDS = 31;
const CHILD_STOP_BOUND_MS = 10_000;
const MAX_TASK_LIMIT_SECONDS = 600;
const EXPECTED_TASKS = ['apt', 'pip', 'verapdf', 'epubcheck', 'calibre', 'cadkit', 'libraw', 'ghostxps', 'vtracer', 'oxipng', 'pandoc', 'vmaf', 'quantizr', 'avifenc', 'onnxocr', 'raw'];
/** The tasks that need what the others install, run once those are done. */
const DEPENDENT_TASKS = ['djvulibre', 'cjpegli'];
/** Heavy source builds that run after the parallel set, one stage later, so parallel setup load cannot starve them. */
const LATE_TASKS = ['libredwg'];
/** The tasks only a job that asks for them runs: the S3 test server, and the office suite of the worker image. */
const OPT_IN_TASKS = ['s3', 'libreoffice'];
const SUITE_PIN = path.join(ACTION_DIR, 'libreoffice-suite.env');

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-setup-tasks-'));
  temps.push(dir);
  return dir;
}

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

/** Sources install-tools.sh (which does not run its main flow when sourced) and runs `snippet` after it. */
function runSourced(snippet: string, env: Record<string, string> = {}, extraPath = ''): Outcome {
  const started = Date.now();
  const result = spawnSync('bash', ['-c', `source "$SCRIPT_UNDER_TEST"\n${snippet}`], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...(extraPath ? { PATH: `${extraPath}:${process.env.PATH ?? ''}` } : {}),
      SCRIPT_UNDER_TEST: SCRIPT,
      ACTION_PATH: ACTION_DIR,
      APT_DEBS: '/nonexistent/apt-debs',
      PIP_WHEELS: '/nonexistent/pip-wheels',
      // The messages of bash itself are asserted, so they must not be translated.
      LC_ALL: 'C',
      ...env,
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, elapsedMs: Date.now() - started };
}

describe('the bound on every setup task', () => {
  it.skipIf(skipUnless(NEEDS, canRunSetup))('stops a task that outlives its limit and fails the step naming it, with its log', () => {
    const outcome = runSourced(`
      task_slow() { echo "slow task started"; sleep ${SLEEP_PAST_LIMIT_SECONDS}; echo "never reached"; }
      export -f task_slow
      task_limit_seconds[slow]=2
      run_tasks slow
    `);
    expect(outcome.status).toBe(1);
    expect(outcome.elapsedMs).toBeLessThan(FAST_FAIL_BUDGET_MS);
    expect(outcome.stdout).toContain('::error::tool setup failed: slow');
    expect(outcome.stdout).toContain('task slow exceeded its limit of 2s and was stopped');
    expect(outcome.stdout).toContain('slow task started');
    expect(outcome.stdout).not.toContain('never reached');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('stops the processes the task started as well, not only the task shell', async () => {
    const pidFile = path.join(scratch(), 'child.pid');
    runSourced(`
      task_slow() { sleep ${SLEEP_PAST_LIMIT_SECONDS} & echo $! > "$PID_FILE"; wait; }
      export -f task_slow
      task_limit_seconds[slow]=2
      run_tasks slow > /dev/null
    `, { PID_FILE: pidFile });
    expect(existsSync(pidFile)).toBe(true);
    expect(await waitUntilStopped(Number(readFileSync(pidFile, 'utf-8')), CHILD_STOP_BOUND_MS)).toBe(true);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('lets the other tasks finish and shows their logs when one task fails', () => {
    const outcome = runSourced(`
      task_good() { echo "good output"; }
      task_bad() { echo "bad output" >&2; return 3; }
      export -f task_good task_bad
      task_limit_seconds[good]=20
      task_limit_seconds[bad]=20
      run_tasks good bad
    `);
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toContain('::group::good (ok)');
    expect(outcome.stdout).toContain('good output');
    expect(outcome.stdout).toContain('::error::tool setup failed: bad');
    expect(outcome.stdout).toContain('task bad failed with status 3');
    expect(outcome.stdout).toContain('bad output');
    expect(outcome.stdout).not.toContain('::group::bad');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('passes when every task succeeds and reports how long each took', () => {
    const outcome = runSourced(`
      task_good() { echo "good output"; }
      export -f task_good
      task_limit_seconds[good]=20
      run_tasks good
    `);
    expect(outcome.status).toBe(0);
    expect(outcome.stdout).toMatch(/task good finished with status 0 after \d+s/);
    expect(outcome.stdout).not.toContain('::error::');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('runs a task with unset variables as an error, as the whole script does', () => {
    const outcome = runSourced(`
      task_unbound() { echo "value: $NO_SUCH_VARIABLE_FOR_THE_TEST"; }
      export -f task_unbound
      task_limit_seconds[unbound]=20
      run_tasks unbound
    `);
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toContain('NO_SUCH_VARIABLE_FOR_THE_TEST: unbound variable');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('refuses a task that has no time limit', () => {
    const outcome = runSourced(`
      task_free() { echo "unbounded"; }
      export -f task_free
      run_tasks free
    `);
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toContain('no time limit for task free');
    expect(outcome.stdout).not.toContain('unbounded');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('prints the logs and stops everything when the job is cancelled', () => {
    const dir = scratch();
    const wrapper = path.join(dir, 'cancelled.sh');
    writeFileSync(
      wrapper,
      `source "$SCRIPT_UNDER_TEST"
task_slow() { echo "slow task started"; sleep ${SLEEP_PAST_LIMIT_SECONDS}; }
export -f task_slow
task_limit_seconds[slow]=120
run_tasks slow
`
    );
    const started = Date.now();
    const result = spawnSync('bash', ['-c', `bash "${wrapper}" & pid=$!; sleep 2; kill -TERM $pid; wait $pid; echo "exit=$?"`], {
      encoding: 'utf-8',
      env: { ...process.env, SCRIPT_UNDER_TEST: SCRIPT, ACTION_PATH: ACTION_DIR, APT_DEBS: '/nonexistent/apt-debs' },
    });
    expect(Date.now() - started).toBeLessThan(FAST_FAIL_BUDGET_MS);
    expect(result.stdout).toContain('::error::tool setup interrupted');
    expect(result.stdout).toContain('slow task started');
    expect(result.stdout).toContain('exit=143');
  });
});

describe('the task list and its limits', () => {
  it.skipIf(skipUnless(NEEDS, canRunSetup))('hands every task to the shell that runs it: each task function is exported', () => {
    const tasks = [...EXPECTED_TASKS, ...OPT_IN_TASKS, ...DEPENDENT_TASKS, ...LATE_TASKS];
    const outcome = runSourced(`for task in ${tasks.join(' ')}; do bash -c "declare -F task_$task > /dev/null" || echo "missing $task"; done`);
    expect(outcome.status, outcome.stderr).toBe(0);
    expect(outcome.stdout.trim()).toBe('');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('runs the dependent tasks by name and then the late builds, leaving the job task list as it was', () => {
    const outcome = runSourced('configure; select_tasks; run_tasks() { echo "ran $*"; }; run_dependent_tasks; echo "tasks ${tasks[*]}"', { S3_TEST_SERVER: 'false' });
    expect(outcome.status, outcome.stderr).toBe(0);
    expect(outcome.stdout.trim().split('\n')).toEqual([`ran ${DEPENDENT_TASKS.join(' ')}`, `ran ${LATE_TASKS.join(' ')}`, `tasks ${EXPECTED_TASKS.join(' ')}`]);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('leaves the S3 test server out unless the job asked for it', () => {
    const without = runSourced('configure; select_tasks; echo "${tasks[*]}"', { S3_TEST_SERVER: 'false' });
    expect(without.status, without.stderr).toBe(0);
    expect(without.stdout.trim()).toBe(EXPECTED_TASKS.join(' '));
    const withServer = runSourced('configure; select_tasks; echo "${tasks[*]}"', {
      S3_TEST_SERVER: 'true',
      STORAGE_TEST_S3_ENDPOINT: 'http://127.0.0.1:9000',
      STORAGE_TEST_S3_ACCESS_KEY_ID: 'id',
      STORAGE_TEST_S3_SECRET_ACCESS_KEY: 'secret',
      STORAGE_TEST_S3_BUCKET: 'bucket',
      S3_IMAGE_CACHE_DIR: '/nonexistent/image-cache',
    });
    expect(withServer.status, withServer.stderr).toBe(0);
    expect(withServer.stdout.trim()).toBe([...EXPECTED_TASKS, 's3'].join(' '));
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('installs the office suite of the worker image only in a job that asked for it, after the other tasks and before the optional S3 server', () => {
    const without = runSourced('configure; select_tasks; echo "${tasks[*]}"', { S3_TEST_SERVER: 'false', LIBREOFFICE_SUITE: 'false' });
    expect(without.status, without.stderr).toBe(0);
    expect(without.stdout.trim()).toBe(EXPECTED_TASKS.join(' '));
    const unset = runSourced('configure; select_tasks; echo "${tasks[*]}"', { S3_TEST_SERVER: 'false' });
    expect(unset.stdout.trim()).toBe(EXPECTED_TASKS.join(' '));
    const withSuite = runSourced('configure; select_tasks; echo "${tasks[*]}"', { S3_TEST_SERVER: 'false', LIBREOFFICE_SUITE: 'true' });
    expect(withSuite.status, withSuite.stderr).toBe(0);
    expect(withSuite.stdout.trim()).toBe([...EXPECTED_TASKS, 'libreoffice'].join(' '));
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('refuses an office suite switch that is neither true nor false, before any task starts', () => {
    for (const value of ['', 'yes', 'TRUE', '1']) {
      const outcome = runSourced('configure', { S3_TEST_SERVER: 'false', LIBREOFFICE_SUITE: value });
      expect(outcome.status, value).not.toBe(0);
      expect(outcome.stderr, value).toContain('LIBREOFFICE_SUITE must be true or false');
    }
  });

  it('pins the release of the version the worker image installs, by a permanent archive URL and a SHA-256', () => {
    const pins = Object.fromEntries(
      readFileSync(SUITE_PIN, 'utf-8').split('\n').filter((line) => /^[A-Z_0-9]+=/.test(line)).map((line) => line.split('=') as [string, string])
    );
    expect(Object.keys(pins).sort()).toEqual(['LIBREOFFICE_SHA256', 'LIBREOFFICE_URL', 'LIBREOFFICE_VERSION']);
    expect(pins.LIBREOFFICE_SHA256).toMatch(/^[0-9a-f]{64}$/);
    // The version of Dockerfile.worker (`4:26.8.3.1-3~bpo13+1`, entry 383) without the Debian epoch and revision.
    const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile.worker'), 'utf-8');
    const image = /ARG LIBREOFFICE_VERSION=\d+:([0-9.]+)-/.exec(dockerfile)?.[1];
    expect(pins.LIBREOFFICE_VERSION).toBe(image);
    // The `old/` archive keeps every release; the `stable/` mirror drops one when the next is out.
    expect(pins.LIBREOFFICE_URL).toBe(`https://downloadarchive.documentfoundation.org/libreoffice/old/${image}/deb/x86_64/LibreOffice_${image}_Linux_x86-64_deb.tar.gz`);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('refuses an archive whose SHA-256 is not the pinned one, before anything is unpacked or installed', () => {
    const dir = scratch();
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'curl'), '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then printf "not the archive" > "$2"; fi; shift; done\n');
    chmodSync(path.join(bin, 'curl'), 0o755);
    // A `sudo` that records its use makes an install before the check visible.
    writeFileSync(path.join(bin, 'sudo'), `#!/usr/bin/env bash\necho "sudo $*" >> "${dir}/sudo.log"\n`);
    chmodSync(path.join(bin, 'sudo'), 0o755);
    const outcome = runSourced('configure; libreoffice_dir="$SUITE_DIR"; task_libreoffice', { S3_TEST_SERVER: 'false', SUITE_DIR: path.join(dir, 'suite') }, bin);
    expect(outcome.status).not.toBe(0);
    expect(outcome.stdout + outcome.stderr).toContain('FAILED');
    expect(existsSync(path.join(dir, 'sudo.log'))).toBe(false);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('refuses an S3 switch that is neither true nor false, before any task starts', () => {
    for (const value of ['', 'yes', 'TRUE', '1']) {
      const outcome = runSourced('configure', { S3_TEST_SERVER: value });
      expect(outcome.status, value).not.toBe(0);
      expect(outcome.stderr, value).toContain('S3_TEST_SERVER must be true or false');
    }
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('requires the server settings of the job when the S3 test server is on', () => {
    const all = {
      S3_TEST_SERVER: 'true',
      STORAGE_TEST_S3_ENDPOINT: 'http://127.0.0.1:9000',
      STORAGE_TEST_S3_ACCESS_KEY_ID: 'id',
      STORAGE_TEST_S3_SECRET_ACCESS_KEY: 'secret',
      STORAGE_TEST_S3_BUCKET: 'bucket',
      S3_IMAGE_CACHE_DIR: '/nonexistent/image-cache',
    };
    for (const missing of ['STORAGE_TEST_S3_ENDPOINT', 'STORAGE_TEST_S3_ACCESS_KEY_ID', 'STORAGE_TEST_S3_SECRET_ACCESS_KEY', 'STORAGE_TEST_S3_BUCKET', 'S3_IMAGE_CACHE_DIR']) {
      const env: Record<string, string> = { ...all };
      delete env[missing];
      const outcome = runSourced(`unset ${missing}; configure`, env);
      expect(outcome.status, missing).not.toBe(0);
      expect(outcome.stderr, missing).toContain(missing);
    }
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('gives every task a limit that is positive and below ten minutes', () => {
    const outcome = runSourced(`for task in ${[...EXPECTED_TASKS, ...OPT_IN_TASKS, ...DEPENDENT_TASKS, ...LATE_TASKS].join(' ')}; do echo "$task=\${task_limit_seconds[$task]:-missing}"; done`);
    expect(outcome.status, outcome.stderr).toBe(0);
    const limits = Object.fromEntries(outcome.stdout.trim().split('\n').map((line) => line.split('=')));
    expect(Object.keys(limits).sort()).toEqual([...EXPECTED_TASKS, ...OPT_IN_TASKS, ...DEPENDENT_TASKS, ...LATE_TASKS].sort());
    for (const [task, value] of Object.entries(limits)) {
      const seconds = Number(value);
      expect(Number.isInteger(seconds), `${task}: ${value}`).toBe(true);
      expect(seconds, task).toBeGreaterThan(0);
      expect(seconds, task).toBeLessThanOrEqual(MAX_TASK_LIMIT_SECONDS);
    }
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('keeps the worst case of the S3 task inside its own limit', () => {
    const outcome = runSourced(
      'for name in S3_PULL_ATTEMPTS S3_PULL_TIMEOUT_SECONDS S3_PULL_BACKOFF_SECONDS S3_RUN_TIMEOUT_SECONDS S3_HEALTH_ATTEMPTS S3_HEALTH_INTERVAL_SECONDS S3_HEALTH_CURL_TIMEOUT_SECONDS S3_SIGV4_CURL_TIMEOUT_SECONDS; do echo "$name=${!name}"; done; echo "limit=${task_limit_seconds[s3]}"'
    );
    expect(outcome.status, outcome.stderr).toBe(0);
    const value = Object.fromEntries(outcome.stdout.trim().split('\n').map((line) => line.split('=')).map(([key, raw]) => [key, Number(raw)]));
    const backoff = value.S3_PULL_BACKOFF_SECONDS * ((value.S3_PULL_ATTEMPTS * (value.S3_PULL_ATTEMPTS - 1)) / 2);
    const worstPull = value.S3_PULL_ATTEMPTS * value.S3_PULL_TIMEOUT_SECONDS + backoff;
    const worstHealth = value.S3_HEALTH_ATTEMPTS * (value.S3_HEALTH_CURL_TIMEOUT_SECONDS + value.S3_HEALTH_INTERVAL_SECONDS);
    const worstSignature = 2 * value.S3_SIGV4_CURL_TIMEOUT_SECONDS;
    expect(worstPull + value.S3_RUN_TIMEOUT_SECONDS + worstHealth + worstSignature).toBeLessThanOrEqual(value.limit);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('gives the S3 image load, save and container start enough headroom for parallel setup contention', () => {
    const outcome = runSourced(
      'for name in S3_PULL_ATTEMPTS S3_PULL_TIMEOUT_SECONDS S3_PULL_BACKOFF_SECONDS S3_LOAD_TIMEOUT_SECONDS S3_SAVE_TIMEOUT_SECONDS S3_RUN_TIMEOUT_SECONDS S3_HEALTH_ATTEMPTS S3_HEALTH_INTERVAL_SECONDS S3_HEALTH_CURL_TIMEOUT_SECONDS S3_SIGV4_CURL_TIMEOUT_SECONDS; do echo "$name=${!name}"; done; echo "limit=${task_limit_seconds[s3]}"'
    );
    expect(outcome.status, outcome.stderr).toBe(0);
    const value = Object.fromEntries(outcome.stdout.trim().split('\n').map((line) => line.split('=')).map(([key, raw]) => [key, Number(raw)]));
    expect(value.S3_RUN_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(90);
    expect(value.S3_LOAD_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(45);
    expect(value.S3_SAVE_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(45);
    const backoff = value.S3_PULL_BACKOFF_SECONDS * ((value.S3_PULL_ATTEMPTS * (value.S3_PULL_ATTEMPTS - 1)) / 2);
    const worstPull = value.S3_PULL_ATTEMPTS * value.S3_PULL_TIMEOUT_SECONDS + backoff;
    const worstHealth = value.S3_HEALTH_ATTEMPTS * (value.S3_HEALTH_CURL_TIMEOUT_SECONDS + value.S3_HEALTH_INTERVAL_SECONDS);
    const worstSignature = 2 * value.S3_SIGV4_CURL_TIMEOUT_SECONDS;
    expect(worstPull + value.S3_LOAD_TIMEOUT_SECONDS + value.S3_SAVE_TIMEOUT_SECONDS + value.S3_RUN_TIMEOUT_SECONDS + worstHealth + worstSignature).toBeLessThanOrEqual(value.limit);
  });

  it('keeps the work of every task behind the same bounded runner', () => {
    const script = readFileSync(SCRIPT, 'utf-8');
    expect(script).toMatch(/timeout --kill-after="\$\{KILL_GRACE_SECONDS\}s" "\$\{task_limit_seconds\[\$task\]\}s" bash -uo pipefail -c "task_\$task"/);
    expect(script).toContain('"$task_logs/$task.log"');
    expect(script).toContain('::error::tool setup failed:');
    expect(script).toContain('trap on_interrupt INT TERM');
    // The loops are counted, never open ended.
    expect(script).not.toMatch(/\bwhile\b|\buntil\b/);
  });
});

describe('the S3 test server task', () => {
  const STUB_DOCKER = `#!/bin/sh
echo "docker $*" >> "$STUB_LOG"
case "$1" in
  pull) if [ -n "\${STUB_PULL_FAILS:-}" ]; then echo "toomanyrequests" >&2; exit 1; fi; exit 0 ;;
  load) if [ -n "\${STUB_LOAD_FAILS:-}" ]; then echo "load failed" >&2; exit 1; fi; exit 0 ;;
  save)
    shift
    while [ $# -gt 0 ]; do if [ "$1" = -o ]; then printf 'image-bytes' > "$2"; fi; shift; done
    if [ -n "\${STUB_SAVE_STATUS:-}" ]; then exit "$STUB_SAVE_STATUS"; fi
    exit 0 ;;
  image) exit 0 ;;
  tag) exit 0 ;;
  run)
    if [ -n "\${STUB_RUN_HANG_SECONDS:-}" ]; then /bin/sleep "$STUB_RUN_HANG_SECONDS"; exit 0; fi
    if [ -n "\${STUB_RUN_STATUS:-}" ]; then
      if [ -n "\${STUB_RUN_STDERR:-}" ]; then echo "$STUB_RUN_STDERR" >&2; fi
      exit "$STUB_RUN_STATUS"
    fi
    echo container-id
    exit 0 ;;
  ps) echo "stub ps output"; exit 0 ;;
  rm) exit 0 ;;
  logs) echo "stub server log"; exit 0 ;;
esac
exit 0
`;
  const STUB_CURL = `#!/bin/sh
echo "curl $*" >> "$STUB_LOG"
case "$*" in
  *minio/health/live*) if [ -n "\${STUB_HEALTH_FAILS:-}" ]; then exit 22; fi; exit 0 ;;
  *wrong-*) printf 403; exit 0 ;;
  *) printf 200; exit 0 ;;
esac
`;
  const STUB_SLEEP = `#!/bin/sh
echo "sleep $*" >> "$STUB_LOG"
exit 0
`;

  function stubBin(): { bin: string; log: string; cache: string } {
    const dir = scratch();
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, body] of [['docker', STUB_DOCKER], ['curl', STUB_CURL], ['sleep', STUB_SLEEP]] as const) {
      writeFileSync(path.join(bin, name), body);
      chmodSync(path.join(bin, name), 0o755);
    }
    return { bin, log: path.join(dir, 'calls.log'), cache: path.join(dir, 'image-cache') };
  }

  function runTask(stub: ReturnType<typeof stubBin>, extra: Record<string, string> = {}): Outcome & { calls: string[] } {
    writeFileSync(stub.log, '');
    const outcome = runSourced(
      'configure; task_s3',
      {
        S3_TEST_SERVER: 'true',
        STORAGE_TEST_S3_ENDPOINT: 'http://127.0.0.1:9000',
        STORAGE_TEST_S3_ACCESS_KEY_ID: 'test-id',
        STORAGE_TEST_S3_SECRET_ACCESS_KEY: 'test-secret',
        STORAGE_TEST_S3_BUCKET: 'test-bucket',
        S3_IMAGE_CACHE_DIR: stub.cache,
        STUB_LOG: stub.log,
        ...extra,
      },
      stub.bin
    );
    return { ...outcome, calls: readFileSync(stub.log, 'utf-8').split('\n').filter(Boolean) };
  }

  const pin = readFileSync(IMAGE_PIN, 'utf-8').trim();

  it.skipIf(skipUnless(NEEDS, canRunSetup))('pulls the pinned image once, stores it for the next job and starts the server on the local tag', () => {
    const stub = stubBin();
    const outcome = runTask(stub);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    const pulls = outcome.calls.filter((call) => call.startsWith('docker pull'));
    expect(pulls).toEqual([`docker pull ${pin}`]);
    expect(outcome.calls.some((call) => call.startsWith('docker tag ') && call.includes(pin))).toBe(true);
    expect(outcome.calls.some((call) => call.startsWith('docker save '))).toBe(true);
    expect(readFileSync(path.join(stub.cache, 'image.tar'), 'utf-8')).toBe('image-bytes');
    const checksum = readFileSync(path.join(stub.cache, 'image.tar.sha256'), 'utf-8');
    expect(checksum).toMatch(/^[0-9a-f]{64} {2}image\.tar\n$/);
    const run = outcome.calls.find((call) => call.startsWith('docker run '));
    expect(run).toContain('--name s3-test-server');
    expect(run).not.toContain(pin);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('loads the stored image on a cache hit and never contacts the registry', () => {
    const stub = stubBin();
    expect(runTask(stub).status).toBe(0);
    const second = runTask(stub);
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(second.calls.filter((call) => call.startsWith('docker load'))).toHaveLength(1);
    expect(second.calls.filter((call) => call.startsWith('docker pull'))).toEqual([]);
    expect(second.calls.find((call) => call.startsWith('docker run '))).toBeDefined();
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('ignores a cached tarball whose checksum no longer matches and pulls again', () => {
    const stub = stubBin();
    expect(runTask(stub).status).toBe(0);
    writeFileSync(path.join(stub.cache, 'image.tar'), 'truncated');
    const second = runTask(stub);
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(second.stdout).toContain('cached image is unusable');
    expect(readFileSync(path.join(stub.cache, 'image.tar'), 'utf-8')).toBe('image-bytes');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('retries a failed pull a bounded number of times, then fails with the pull error', () => {
    const stub = stubBin();
    const outcome = runTask(stub, { STUB_PULL_FAILS: '1' });
    expect(outcome.status).toBe(1);
    expect(outcome.calls.filter((call) => call.startsWith('docker pull'))).toHaveLength(3);
    expect(outcome.stderr + outcome.stdout).toContain('could not pull');
    expect(outcome.stderr + outcome.stdout).toContain('toomanyrequests');
    expect(outcome.calls.some((call) => call.startsWith('docker run '))).toBe(false);
    expect(existsSync(path.join(stub.cache, 'image.tar'))).toBe(false);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('gives up waiting for the server after a fixed number of probes and shows the server log', () => {
    const stub = stubBin();
    const outcome = runTask(stub, { STUB_HEALTH_FAILS: '1' });
    expect(outcome.status).toBe(1);
    expect(outcome.calls.filter((call) => call.includes('minio/health/live'))).toHaveLength(20);
    expect(outcome.stderr + outcome.stdout).toContain('S3 test server did not become live after 20 attempts');
    expect(outcome.stderr + outcome.stdout).toContain('stub server log');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('proves the server refuses a wrong secret and creates the bucket with the right one', () => {
    const stub = stubBin();
    const outcome = runTask(stub);
    expect(outcome.status).toBe(0);
    const signed = outcome.calls.filter((call) => call.includes('--aws-sigv4'));
    expect(signed).toHaveLength(2);
    expect(signed[0]).toContain('test-id:wrong-test-secret');
    expect(signed[0]).toContain('/signature-check');
    expect(signed[1]).toContain('test-id:test-secret');
    expect(signed[1]).toContain('/test-bucket');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('starts the container with --pull=never and exports s3_start_container', () => {
    const exported = runSourced('bash -c "declare -F s3_start_container > /dev/null"');
    expect(exported.status, exported.stderr).toBe(0);
    const stub = stubBin();
    const outcome = runTask(stub);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    const run = outcome.calls.find((call) => call.startsWith('docker run '));
    expect(run).toContain('--pull=never');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('logs timeout diagnostics, cleans up the container, and returns 1 when docker run times out', () => {
    const stub = stubBin();
    const outcome = runTask(stub, { STUB_RUN_STATUS: '124' });
    expect(outcome.status).toBe(1);
    expect(outcome.stderr + outcome.stdout).toContain('docker run for s3-test-server timed out after');
    expect(outcome.stderr + outcome.stdout).toContain('stub ps output');
    expect(outcome.stderr + outcome.stdout).toContain('stub server log');
    expect(outcome.calls.some((call) => call.startsWith('docker ps -a '))).toBe(true);
    expect(outcome.calls.some((call) => call === 'docker logs s3-test-server')).toBe(true);
    expect(outcome.calls.some((call) => call === 'docker rm -f s3-test-server')).toBe(true);
    expect(outcome.calls.some((call) => call.includes('minio/health/live'))).toBe(false);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('falls back to pulling when loading the cached image fails or times out', () => {
    const stub = stubBin();
    expect(runTask(stub).status).toBe(0);
    const second = runTask(stub, { STUB_LOAD_FAILS: '1' });
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(second.stderr + second.stdout).toContain('docker load for cached S3 image failed with status 1');
    expect(second.stdout).toContain('cached image is unusable');
    expect(second.calls.filter((call) => call.startsWith('docker pull'))).toEqual([`docker pull ${pin}`]);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('logs diagnostics and cleans up partial cache when docker save times out', () => {
    const stub = stubBin();
    const outcome = runTask(stub, { STUB_SAVE_STATUS: '124' });
    expect(outcome.status).toBe(1);
    expect(outcome.stderr + outcome.stdout).toContain('docker save for easyconvert-s3-test-server:pinned timed out after');
    expect(existsSync(path.join(stub.cache, 'image.tar.partial'))).toBe(false);
    expect(existsSync(path.join(stub.cache, 'image.tar'))).toBe(false);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('cuts a hanging docker run via real timeout inside run_bounded and reports status 1 without misreporting the outer task limit', () => {
    const RUN_TIMEOUT_HANG_GUARD_MS = 15_000;
    const stub = stubBin();
    expect(runTask(stub).status).toBe(0);
    writeFileSync(stub.log, '');
    const outcome = runSourced(
      'configure; S3_RUN_TIMEOUT_SECONDS=1; KILL_GRACE_SECONDS=1; run_bounded s3',
      {
        S3_TEST_SERVER: 'true',
        STORAGE_TEST_S3_ENDPOINT: 'http://127.0.0.1:9000',
        STORAGE_TEST_S3_ACCESS_KEY_ID: 'test-id',
        STORAGE_TEST_S3_SECRET_ACCESS_KEY: 'test-secret',
        STORAGE_TEST_S3_BUCKET: 'test-bucket',
        S3_IMAGE_CACHE_DIR: stub.cache,
        STUB_LOG: stub.log,
        STUB_RUN_HANG_SECONDS: String(SLEEP_PAST_LIMIT_SECONDS),
      },
      stub.bin
    );
    expect(outcome.status).toBe(1);
    expect(outcome.elapsedMs).toBeLessThan(RUN_TIMEOUT_HANG_GUARD_MS);
    expect(outcome.stderr + outcome.stdout).toContain('docker run for s3-test-server timed out after 1s');
    expect(outcome.stdout).toContain('task s3 failed with status 1');
    expect(outcome.stdout).not.toContain('exceeded its limit');
    const calls = readFileSync(stub.log, 'utf-8').split('\n').filter(Boolean);
    expect(calls).toContain('docker rm -f s3-test-server');
  });
});

describe('the XPS renderer task', () => {
  const STUB_SUDO = `#!/bin/sh
echo "sudo $*" >> "$STUB_LOG"
if [ "$1" = ln ]; then exit 0; fi
exec "$@"
`;
  const STUB_GXPS = `#!/bin/sh
echo "gxps $*" >> "$STUB_LOG"
echo 10.08.0
`;
  /** The install script of the repository, replaced by one that records that it ran and writes a program in place of the build. */
  const STUB_INSTALL = `#!/bin/sh
echo "build $*" >> "$STUB_LOG"
mkdir -p "$1/bin"
printf 'built program' > "$1/bin/gxps"
chmod 755 "$1/bin/gxps"
`;

  interface Setup {
    dir: string;
    cacheDir: string;
    work: string;
    bin: string;
    log: string;
  }

  function setup(): Setup {
    const dir = scratch();
    const work = path.join(dir, 'work');
    const bin = path.join(dir, 'bin');
    const cacheDir = path.join(dir, 'ghostxps');
    mkdirSync(path.join(work, 'scripts'), { recursive: true });
    mkdirSync(bin);
    mkdirSync(path.join(cacheDir, 'bin'), { recursive: true });
    for (const [file, body] of [[path.join(bin, 'sudo'), STUB_SUDO], [path.join(bin, 'gxps'), STUB_GXPS], [path.join(work, 'scripts', 'install-ghostxps.sh'), STUB_INSTALL]] as const) {
      writeFileSync(file, body);
      chmodSync(file, 0o755);
    }
    return { dir, cacheDir, work, bin, log: path.join(dir, 'calls.log') };
  }

  function runTask(stub: Setup, cacheHit: boolean): Outcome & { calls: string[] } {
    writeFileSync(stub.log, '', { flag: 'a' });
    const outcome = runSourced(`configure; ghostxps_dir="$GHOSTXPS_DIR"; cd "$WORK"; task_ghostxps`, {
      S3_TEST_SERVER: 'false',
      GHOSTXPS_CACHE_HIT: String(cacheHit),
      GHOSTXPS_DIR: stub.cacheDir,
      WORK: stub.work,
      STUB_LOG: stub.log,
    }, stub.bin);
    return { ...outcome, calls: readFileSync(stub.log, 'utf-8').split('\n').filter(Boolean) };
  }

  const digestOf = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

  /** What a cached build holds: the program and the digest that the build wrote beside it. */
  function cacheABuild(stub: Setup): void {
    const outcome = runTask(stub, false);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    writeFileSync(stub.log, '');
  }

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program and writes its SHA-256 beside it when nothing is cached', () => {
    const stub = setup();
    const outcome = runTask(stub, false);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    expect(readFileSync(path.join(stub.cacheDir, 'gxps.sha256'), 'utf-8')).toBe(`${digestOf(path.join(stub.cacheDir, 'bin', 'gxps'))}  ${path.join(stub.cacheDir, 'bin', 'gxps')}\n`);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('uses the cached program without building it when its digest is the one written at the build', () => {
    const stub = setup();
    cacheABuild(stub);
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([]);
    expect(outcome.calls).toContain('gxps -v');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program again when the cached one is not the one that was built', () => {
    const stub = setup();
    cacheABuild(stub);
    writeFileSync(path.join(stub.cacheDir, 'bin', 'gxps'), 'replaced program', { mode: 0o755 });
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.stdout).toContain('does not match its recorded digest');
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    expect(readFileSync(path.join(stub.cacheDir, 'gxps.sha256'), 'utf-8')).toContain(digestOf(path.join(stub.cacheDir, 'bin', 'gxps')));
    expect(readFileSync(path.join(stub.cacheDir, 'bin', 'gxps'), 'utf-8')).toBe('built program');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program again when the cache holds it without a digest', () => {
    const stub = setup();
    writeFileSync(path.join(stub.cacheDir, 'bin', 'gxps'), 'older cache entry', { mode: 0o755 });
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    expect(existsSync(path.join(stub.cacheDir, 'gxps.sha256'))).toBe(true);
  });
});

describe('the AVIF encoder task', () => {
  const STUB_SUDO = `#!/bin/sh
echo "sudo $*" >> "$STUB_LOG"
if [ "$1" = ln ]; then exit 0; fi
exec "$@"
`;
  const STUB_AVIFENC = `#!/bin/sh
echo "avifenc-pinned $*" >> "$STUB_LOG"
echo "Version: 1.2.1"
`;
  /** The install script of the repository, replaced by one that records that it ran and writes a program in place of the build. */
  const STUB_INSTALL = `#!/bin/sh
echo "build $*" >> "$STUB_LOG"
mkdir -p "$1/bin"
printf 'built program' > "$1/bin/avifenc"
chmod 755 "$1/bin/avifenc"
`;

  function setup(): { cacheDir: string; work: string; bin: string; log: string } {
    const dir = scratch();
    const work = path.join(dir, 'work');
    const bin = path.join(dir, 'bin');
    const cacheDir = path.join(dir, 'avifenc');
    mkdirSync(path.join(work, 'scripts'), { recursive: true });
    mkdirSync(bin);
    mkdirSync(path.join(cacheDir, 'bin'), { recursive: true });
    for (const [file, body] of [[path.join(bin, 'sudo'), STUB_SUDO], [path.join(bin, 'avifenc-pinned'), STUB_AVIFENC], [path.join(work, 'scripts', 'install-avifenc.sh'), STUB_INSTALL]] as const) {
      writeFileSync(file, body);
      chmodSync(file, 0o755);
    }
    return { cacheDir, work, bin, log: path.join(dir, 'calls.log') };
  }

  function runTask(stub: ReturnType<typeof setup>, cacheHit: boolean): Outcome & { calls: string[] } {
    writeFileSync(stub.log, '', { flag: 'a' });
    const outcome = runSourced(`configure; avifenc_dir="$AVIFENC_DIR"; cd "$WORK"; task_avifenc`, {
      S3_TEST_SERVER: 'false',
      AVIFENC_CACHE_HIT: String(cacheHit),
      AVIFENC_DIR: stub.cacheDir,
      WORK: stub.work,
      STUB_LOG: stub.log,
    }, stub.bin);
    return { ...outcome, calls: readFileSync(stub.log, 'utf-8').split('\n').filter(Boolean) };
  }

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program and writes its SHA-256 beside it when nothing is cached', () => {
    const stub = setup();
    const outcome = runTask(stub, false);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    const program = path.join(stub.cacheDir, 'bin', 'avifenc');
    expect(readFileSync(path.join(stub.cacheDir, 'avifenc.sha256'), 'utf-8')).toBe(`${createHash('sha256').update(readFileSync(program)).digest('hex')}  ${program}\n`);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('links the cached program without building it when its digest is the one written at the build', () => {
    const stub = setup();
    expect(runTask(stub, false).status).toBe(0);
    writeFileSync(stub.log, '');
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([]);
    expect(outcome.calls).toContain(`sudo ln -sf ${path.join(stub.cacheDir, 'bin', 'avifenc')} /usr/local/bin/avifenc-pinned`);
    expect(outcome.calls).toContain('avifenc-pinned --version');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program again when the cached one is not the one that was built', () => {
    const stub = setup();
    expect(runTask(stub, false).status).toBe(0);
    writeFileSync(path.join(stub.cacheDir, 'bin', 'avifenc'), 'replaced program', { mode: 0o755 });
    writeFileSync(stub.log, '');
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.stdout).toContain('does not match its recorded digest');
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    expect(readFileSync(path.join(stub.cacheDir, 'bin', 'avifenc'), 'utf-8')).toBe('built program');
  });
});

describe('the JPEG encoder task', () => {
  const STUB_SUDO = `#!/bin/sh
echo "sudo $*" >> "$STUB_LOG"
if [ "$1" = ln ]; then exit 0; fi
exec "$@"
`;
  const STUB_CJPEGLI = `#!/bin/sh
echo "cjpegli-pinned $*" >> "$STUB_LOG"
`;
  /** The install script of the repository, replaced by one that records that it ran and writes a program in place of the build. */
  const STUB_INSTALL = `#!/bin/sh
echo "build $*" >> "$STUB_LOG"
mkdir -p "$1/bin"
printf 'built program' > "$1/bin/cjpegli"
chmod 755 "$1/bin/cjpegli"
`;

  function setup(): { cacheDir: string; work: string; bin: string; log: string } {
    const dir = scratch();
    const work = path.join(dir, 'work');
    const bin = path.join(dir, 'bin');
    const cacheDir = path.join(dir, 'cjpegli');
    mkdirSync(path.join(work, 'scripts'), { recursive: true });
    mkdirSync(bin);
    mkdirSync(path.join(cacheDir, 'bin'), { recursive: true });
    for (const [file, body] of [[path.join(bin, 'sudo'), STUB_SUDO], [path.join(bin, 'cjpegli-pinned'), STUB_CJPEGLI], [path.join(work, 'scripts', 'install-cjpegli.sh'), STUB_INSTALL]] as const) {
      writeFileSync(file, body);
      chmodSync(file, 0o755);
    }
    return { cacheDir, work, bin, log: path.join(dir, 'calls.log') };
  }

  function runTask(stub: ReturnType<typeof setup>, cacheHit: boolean): Outcome & { calls: string[] } {
    writeFileSync(stub.log, '', { flag: 'a' });
    const outcome = runSourced(`configure; cjpegli_dir="$CJPEGLI_DIR"; cd "$WORK"; task_cjpegli`, {
      S3_TEST_SERVER: 'false',
      CJPEGLI_CACHE_HIT: String(cacheHit),
      CJPEGLI_DIR: stub.cacheDir,
      WORK: stub.work,
      STUB_LOG: stub.log,
    }, stub.bin);
    return { ...outcome, calls: readFileSync(stub.log, 'utf-8').split('\n').filter(Boolean) };
  }

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program and writes its SHA-256 beside it when nothing is cached', () => {
    const stub = setup();
    const outcome = runTask(stub, false);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    const program = path.join(stub.cacheDir, 'bin', 'cjpegli');
    expect(readFileSync(path.join(stub.cacheDir, 'cjpegli.sha256'), 'utf-8')).toBe(`${createHash('sha256').update(readFileSync(program)).digest('hex')}  ${program}\n`);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('links the cached program without building it when its digest is the one written at the build', () => {
    const stub = setup();
    expect(runTask(stub, false).status).toBe(0);
    writeFileSync(stub.log, '');
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([]);
    expect(outcome.calls).toContain(`sudo ln -sf ${path.join(stub.cacheDir, 'bin', 'cjpegli')} /usr/local/bin/cjpegli-pinned`);
    expect(outcome.calls).toContain('cjpegli-pinned -h');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('builds the program again when the cached one is not the one that was built', () => {
    const stub = setup();
    expect(runTask(stub, false).status).toBe(0);
    writeFileSync(path.join(stub.cacheDir, 'bin', 'cjpegli'), 'replaced program', { mode: 0o755 });
    writeFileSync(stub.log, '');
    const outcome = runTask(stub, true);
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(outcome.stdout).toContain('does not match its recorded digest');
    expect(outcome.calls.filter((call) => call.startsWith('build '))).toEqual([`build ${stub.cacheDir}`]);
    expect(readFileSync(path.join(stub.cacheDir, 'bin', 'cjpegli'), 'utf-8')).toBe('built program');
  });
});

describe('the benchmark Python module check', () => {
  /** A python3 that succeeds silently for every call, except `-I -c 'import pytz'` when `pytzImports` is false. */
  function stubPython(pytzImports: boolean): string {
    const bin = path.join(scratch(), 'bin');
    mkdirSync(bin);
    const python = path.join(bin, 'python3');
    const body = pytzImports
      ? 'exit 0'
      : `if [ "$3" = "import pytz" ]; then echo "ModuleNotFoundError: No module named 'pytz'" >&2; exit 1; fi\nexit 0`;
    writeFileSync(python, `#!/bin/sh\n${body}\n`);
    chmodSync(python, 0o755);
    return bin;
  }

  it.skipIf(skipUnless(NEEDS, canRunSetup))('fails the step with an error line when pytz cannot be imported', () => {
    const outcome = runSourced('verify_bench_python_modules', {}, stubPython(false));
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toContain('::error::');
    expect(outcome.stdout).toContain("No module named 'pytz'");
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('passes when pytz imports', () => {
    const outcome = runSourced('verify_bench_python_modules', {}, stubPython(true));
    expect(outcome.status).toBe(0);
    expect(outcome.stdout).not.toContain('::error::');
    expect(outcome.stdout).toContain('python3 with pytz');
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('fails main with status 1 when every earlier step passes and pytz cannot be imported', () => {
    const outcome = runSourced('configure() { return 0; }; select_tasks() { return 0; }; run_tasks() { return 0; }; verify_cad_tools() { return 0; }; main', {}, stubPython(false));
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toContain("No module named 'pytz'");
  });
});

describe('main stops at the first step that fails', () => {
  const STEPS = ['configure', 'select_tasks', 'run_tasks', 'run_dependent_tasks', 'verify_cad_tools', 'verify_bench_python_modules'];

  /** `configure` ends the process itself with `exit 1` and `select_tasks` cannot fail; these two return their status. */
  it.skipIf(skipUnless(NEEDS, canRunSetup)).each(['run_tasks', 'run_dependent_tasks', 'verify_cad_tools'])('returns 1 and runs no later step when %s fails', (failing) => {
    const log = path.join(scratch(), 'steps.log');
    const stubs = STEPS.map((step) => `${step}() { echo ${step} >> "$STEP_LOG"; return ${step === failing ? 1 : 0}; }`).join('\n');
    const outcome = runSourced(`${stubs}\nmain`, { STEP_LOG: log });
    expect(outcome.status, outcome.stderr).toBe(1);
    const ran = readFileSync(log, 'utf-8').trim().split('\n');
    expect(ran).toEqual(STEPS.slice(0, STEPS.indexOf(failing) + 1));
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('runs every step and returns 0 when none fails', () => {
    const log = path.join(scratch(), 'steps.log');
    const stubs = STEPS.map((step) => `${step}() { echo ${step} >> "$STEP_LOG"; return 0; }`).join('\n');
    const outcome = runSourced(`${stubs}\nmain`, { STEP_LOG: log });
    expect(outcome.status, outcome.stderr).toBe(0);
    expect(readFileSync(log, 'utf-8').trim().split('\n')).toEqual(STEPS);
  });
});

describe('split release-download cache directories', () => {
  it.skipIf(skipUnless(NEEDS, canRunSetup))('uses CALIBRE_DOWNLOADS when set and falls back to RELEASE_DOWNLOADS when unset', () => {
    const dir = scratch();
    const bin = path.join(dir, 'bin');
    const calibreDir = path.join(dir, 'calibre-only');
    const sharedDir = path.join(dir, 'shared-downloads');
    mkdirSync(bin);
    mkdirSync(calibreDir);
    mkdirSync(sharedDir);

    const payload = 'stub-calibre-archive-split-cache';
    const digest = createHash('sha256').update(payload).digest('hex');
    const version = readFileSync(SCRIPT, 'utf-8').match(/^CALIBRE_VERSION=(.+)$/m)?.[1]?.trim();
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    writeFileSync(path.join(calibreDir, `calibre-${version}-x86_64.txz`), payload);

    writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\necho "curl should not run" >&2\nexit 99\n');
    writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexit 0\n');
    writeFileSync(path.join(bin, 'ebook-convert'), '#!/bin/sh\necho "ebook-convert 0.0"\n');
    for (const name of ['curl', 'sudo', 'ebook-convert']) chmodSync(path.join(bin, name), 0o755);

    const isolated = runSourced(
      'configure; CALIBRE_SHA256="$TEST_SHA"; task_calibre',
      {
        S3_TEST_SERVER: 'false',
        RELEASE_DOWNLOADS: sharedDir,
        CALIBRE_DOWNLOADS: calibreDir,
        TEST_SHA: digest,
      },
      bin
    );
    expect(isolated.status, isolated.stderr + isolated.stdout).toBe(0);

    // Without CALIBRE_DOWNLOADS, task_calibre falls back to RELEASE_DOWNLOADS.
    writeFileSync(path.join(sharedDir, `calibre-${version}-x86_64.txz`), payload);
    const fallback = runSourced(
      'configure; unset CALIBRE_DOWNLOADS; CALIBRE_SHA256="$TEST_SHA"; task_calibre',
      {
        S3_TEST_SERVER: 'false',
        RELEASE_DOWNLOADS: sharedDir,
        TEST_SHA: digest,
      },
      bin
    );
    expect(fallback.status, fallback.stderr + fallback.stdout).toBe(0);
  });

  it.skipIf(skipUnless(NEEDS, canRunSetup))('uses LIBREDWG_DOWNLOADS when set and falls back to RELEASE_DOWNLOADS when unset', () => {
    const dir = scratch();
    const bin = path.join(dir, 'bin');
    const libredwgDir = path.join(dir, 'libredwg-downloads');
    const sharedDir = path.join(dir, 'shared-downloads');
    const log = path.join(dir, 'sudo.log');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\necho "$*" >> "$SUDO_LOG"\nexit 0\n');
    chmodSync(path.join(bin, 'sudo'), 0o755);

    const isolated = runSourced('configure; task_libredwg', {
      S3_TEST_SERVER: 'false',
      LIBREDWG_CACHE_HIT: 'false',
      RELEASE_DOWNLOADS: sharedDir,
      LIBREDWG_DOWNLOADS: libredwgDir,
      SUDO_LOG: log,
    }, bin);
    expect(isolated.status, isolated.stderr + isolated.stdout).toBe(0);
    expect(existsSync(libredwgDir)).toBe(true);
    expect(readFileSync(log, 'utf-8')).toContain(`LIBREDWG_DOWNLOADS=${libredwgDir} scripts/install-libredwg.sh /opt/libredwg`);

    const fallback = runSourced('configure; unset LIBREDWG_DOWNLOADS; task_libredwg', {
      S3_TEST_SERVER: 'false',
      LIBREDWG_CACHE_HIT: 'false',
      RELEASE_DOWNLOADS: sharedDir,
      SUDO_LOG: log,
    }, bin);
    expect(fallback.status, fallback.stderr + fallback.stdout).toBe(0);
    expect(readFileSync(log, 'utf-8')).toContain(`LIBREDWG_DOWNLOADS=${sharedDir} scripts/install-libredwg.sh /opt/libredwg`);
  });
});
