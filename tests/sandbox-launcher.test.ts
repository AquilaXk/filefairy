import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  launchPays,
  resolveLauncherChildEntry,
  sandboxLauncherChildEntry,
  launchSandboxedBinary,
  sandboxLauncherState,
  startSandboxLauncher,
  stopSandboxLauncher,
} from '../src/lib/security/sandbox-launcher';
import { encodeFrame, FrameReader, isBadFrame, type LauncherReply, type LauncherRequest } from '../src/lib/security/sandbox-launcher-protocol';
import {
  getUnshareCapability,
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
} from '../src/lib/security/process-sandbox';
import { SandboxUnavailableError } from '../src/lib/types';
import { isProcessRunning } from './helpers/process-state';

/**
 * The launcher runs a sandboxed binary from a small helper process, so the fork that starts it does not copy the
 * address space of a large worker. The oracle for "it ran in the helper" is the parent process id the program reports
 * about itself (`$PPID`), which no code of this module sets.
 */

const SH = '/bin/sh';

/** Whether this host lets an unprivileged process create a user and network namespace, which is what the network isolation of a program needs. */
const canIsolateNetwork = process.platform === 'linux' && spawnSync('unshare', ['-r', '-n', '--', 'true'], { stdio: 'ignore' }).status === 0;

/** These tests are about the helper, so they say the output is small: that is the case in which it pays. */
const launch: typeof launchSandboxedBinary = (binary, args, options = {}) => launchSandboxedBinary(binary, args, { expectedOutputBytes: 0, ...options });

function shell(script: string): string[] {
  return ['-c', script];
}

describe('sandbox launcher', () => {
  beforeAll(async () => {
    // A worker's size, so that the helper is judged worth it whatever this test process holds.
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(1024 * 1024 * 1024);
    expect(await startSandboxLauncher()).toBe(true);
  }, 60_000);

  afterEach(async () => {
    // A test that stopped the helper, or killed it, leaves the next one a running one.
    if (!sandboxLauncherState().ready) {
      stopSandboxLauncher();
      await startSandboxLauncher();
    }
  });

  afterAll(() => {
    vi.restoreAllMocks();
    stopSandboxLauncher();
  });

  it('starts the program from the helper process, not from this one', async () => {
    const result = await launch(SH, shell('echo $PPID'), { networkIsolated: false });
    const parent = Number.parseInt(result.stdout.toString('utf8').trim(), 10);
    const state = sandboxLauncherState();
    expect(state.pid).toBeDefined();
    expect(parent).toBe(state.pid);
    expect(parent).not.toBe(process.pid);
  });

  it('returns standard output, standard error and the exit status of a program that succeeds', async () => {
    const result = await launch(SH, shell('printf out; printf err >&2'), { networkIsolated: false });
    expect(result.stdout.toString('utf8')).toBe('out');
    expect(result.stderr.toString('utf8')).toBe('err');
    expect(result.exitCode).toBe(0);
  });

  it('hands standard input to the program', async () => {
    const result = await launch('/bin/cat', [], { networkIsolated: false, stdin: Buffer.from('through the pipe') });
    expect(result.stdout.toString('utf8')).toBe('through the pipe');
  });

  it('keeps a large output intact (checked against the hash of the bytes the program was asked to write)', async () => {
    const size = 6 * 1024 * 1024;
    const result = await launch('/usr/bin/head', ['-c', String(size), '/dev/zero'], { networkIsolated: false, maxBuffer: size + 1024 });
    expect(result.stdout.length).toBe(size);
    expect(crypto.createHash('sha256').update(result.stdout).digest('hex')).toBe(crypto.createHash('sha256').update(Buffer.alloc(size)).digest('hex'));
  });

  it('reports a failing program as SandboxedProcessError with its status, stderr and stdout', async () => {
    const error = await launch(SH, shell('printf partial; printf boom >&2; exit 3'), { networkIsolated: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxedProcessError);
    const failure = error as SandboxedProcessError;
    expect(failure.exitCode).toBe(3);
    expect(failure.stderr).toBe('boom');
    expect(failure.stdout).toBe('partial');
  });

  it('carries the signal of a program stopped under its memory limit back from the helper', async () => {
    for (const signal of ['SIGSEGV', 'SIGKILL'] as const) {
      const error = await launch(SH, shell(`kill -${signal.slice(3)} $$`), { networkIsolated: false, memoryLimitMb: 64 }).catch((e: unknown) => e);
      expect(error, signal).toBeInstanceOf(SandboxedMemoryLimitError);
      expect((error as SandboxedMemoryLimitError).signal).toBe(signal);
    }
  });

  it('keeps a failing program\'s long stderr whole at both ends, and its neighbours unharmed', async () => {
    // 2 MiB of stderr between a recognisable head and tail, then a failure: far past the 1 MiB a frame header may hold.
    const noisy = launch(SH, shell("printf HEAD-MARK >&2; head -c 2097152 /dev/zero | tr '\\0' x >&2; printf TAIL-MARK >&2; exit 3"), { networkIsolated: false });
    const neighbour = launch(SH, shell('sleep 0.3; echo neighbour-done'), { networkIsolated: false });
    const [failure, fine] = await Promise.all([noisy.catch((e: unknown) => e), neighbour]);
    expect(fine.stdout.toString('utf8').trim()).toBe('neighbour-done');
    const error = failure as SandboxedProcessError;
    expect(error).toBeInstanceOf(SandboxedProcessError);
    expect(error.exitCode).toBe(3);
    expect(error.stderr.startsWith('HEAD-MARK')).toBe(true);
    expect(error.stderr.endsWith('TAIL-MARK')).toBe(true);
    expect(error.stderr.length).toBeLessThan(1024 * 1024);
    // The helper stayed up for the next request.
    expect(sandboxLauncherState().ready).toBe(true);
    const next = await launch(SH, shell('echo after-noise'), { networkIsolated: false });
    expect(next.stdout.toString('utf8').trim()).toBe('after-noise');
  });

  it('keeps the text a caller matches on in a short stderr exactly as the program wrote it', async () => {
    const error = (await launch(SH, shell("printf 'qpdf: in.pdf: invalid password' >&2; exit 2"), { networkIsolated: false }).catch((e: unknown) => e)) as SandboxedProcessError;
    expect(error.stderr).toBe('qpdf: in.pdf: invalid password');
    expect(error.message).toBe('qpdf: in.pdf: invalid password');
  });

  it('redacts server paths and credentials before capping message and oversized stderr so middle truncation never leaks a path tail', async () => {
    // Position an absolute server path right across the 512-byte tail boundary of error.message:
    // without pre-cap redaction, capStream(..., 512, 512) cuts `/shared/stor` off and leaves `age/.staging/...`.
    const secretPath = '/shared/storage/.staging/easyconvert-ffmpeg-deadbeef/input.mp4';
    const tailPadding = 'z'.repeat(455);
    const script = `printf '%s' "${'A'.repeat(600)} Bearer topsecret-tok ${secretPath} ${tailPadding}" >&2; exit 1`;
    const failure = (await launch(SH, shell(script), { networkIsolated: false }).catch((e: unknown) => e)) as SandboxedProcessError;
    expect(failure).toBeInstanceOf(SandboxedProcessError);
    expect(failure.exitCode).toBe(1);
    expect(failure.message.slice(0, 512)).toBe('A'.repeat(512));
    expect(failure.message.slice(-(tailPadding.length + 12))).toBe(`Bearer *** *** ${tailPadding}`.slice(-(tailPadding.length + 12)));
    expect(failure.message).not.toContain('/shared/storage');
    expect(failure.message).not.toContain('age/.staging');
    expect(failure.message).not.toContain('easyconvert-ffmpeg-deadbeef');
    expect(failure.message).not.toContain('topsecret-tok');

    // Oversized stderr (> 64 KiB) with a server path spanning the 32 KiB tail cut must also redact before capping.
    const bigTailPath = '/shared/storage/.staging/easyconvert-ffmpeg-cafebabe/input.mp4';
    const bigScript = `node -e 'require("node:fs").writeSync(2, "H".repeat(40000) + " ${bigTailPath} " + "T".repeat(32720)); process.exit(1);'`;
    const bigFailure = (await launch(SH, shell(bigScript), { networkIsolated: false }).catch((e: unknown) => e)) as SandboxedProcessError;
    expect(bigFailure).toBeInstanceOf(SandboxedProcessError);
    expect(bigFailure.exitCode).toBe(1);
    expect(bigFailure.stderr).toContain('[...');
    expect(bigFailure.stderr.slice(-32725)).toBe(` *** ${'T'.repeat(32720)}`);
    expect(bigFailure.stderr).not.toContain('/shared/storage');
    expect(bigFailure.stderr).not.toContain('age/.staging');
    expect(bigFailure.stderr).not.toContain('easyconvert-ffmpeg-cafebabe');

    // Per-request symlinked workDir realpath (e.g. /var/folders -> /private/var/folders on macOS, or symlinked storage volume)
    // and a per-request root outside DEFAULT_CHILD_ROOTS are both redacted before truncation.
    const customScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-custom-root-'));
    const realScratch = fs.realpathSync(customScratch);
    const nonDefaultRoot = '/custom-storage-vol/job-99';
    try {
      const realNestedPath = path.join(realScratch, 'nested', 'secret-input.mp4');
      const nonDefaultPath = `${nonDefaultRoot}/raw-input.mkv`;
      const customScript = `node -e 'require("node:fs").writeSync(2, "P".repeat(600) + " ${realNestedPath} ${nonDefaultPath} " + "Q".repeat(460)); process.exit(1);'`;
      const customFailure = (await launch(SH, shell(customScript), {
        networkIsolated: false,
        workDir: customScratch,
        readDirs: [nonDefaultRoot],
      }).catch((e: unknown) => e)) as SandboxedProcessError;
      expect(customFailure).toBeInstanceOf(SandboxedProcessError);
      expect(customFailure.exitCode).toBe(1);
      expect(customFailure.message.slice(-469)).toBe(` *** *** ${'Q'.repeat(460)}`);
      expect(customFailure.message).not.toContain('secret-input.mp4');
      expect(customFailure.message).not.toContain('launcher-custom-root-');
      expect(customFailure.message).not.toContain('custom-storage-vol');
      expect(customFailure.message).not.toContain('raw-input.mkv');
    } finally {
      fs.rmSync(customScratch, { recursive: true, force: true });
    }
  });

  it('reports a program that does not exist as the typed 127 failure', async () => {
    const error = await launch('/nonexistent/program', [], { networkIsolated: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxedProcessError);
    expect((error as SandboxedProcessError).exitCode).toBe(127);
  });

  it('stops a program that runs past its time limit and reports SandboxedTimeoutError', async () => {
    const started = Date.now();
    const error = await launch(SH, shell('sleep 30'), { networkIsolated: false, timeoutMs: 300 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxedTimeoutError);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('stops a program whose output passes the buffer limit and reports SandboxedBufferLimitError', async () => {
    const error = await launch('/usr/bin/head', ['-c', '2000000', '/dev/zero'], { networkIsolated: false, maxBuffer: 100_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxedBufferLimitError);
    expect((error as SandboxedBufferLimitError).limitBytes).toBe(100_000);
    expect((error as SandboxedBufferLimitError).kind).toBe('stdio');
  });

  it('reports a program stopped by its file-size limit as a file-size overrun, apart from the output limit', async () => {
    const error = await launch(SH, shell('kill -XFSZ $$'), { networkIsolated: false, maxBuffer: 100_000, maxFileSize: 4096 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxedBufferLimitError);
    expect((error as SandboxedBufferLimitError).kind).toBe('file-size');
    expect((error as SandboxedBufferLimitError).limitBytes).toBe(4096);
  });

  it('kills the program and rejects with the signal reason when the caller aborts', async () => {
    const controller = new AbortController();
    const marker = `launcher-abort-${crypto.randomUUID()}`;
    const running = launch(SH, shell(`sleep 30; echo ${marker}`), { networkIsolated: false, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort(new Error('job cancelled'));
    await expect(running).rejects.toThrow('job cancelled');
    // As on the direct path, the caller hears of the abort after the program is dead: a `finally` that removes the files
    // the program reads must not run while it is still alive. `pgrep -f` matches the command line, which carries the marker.
    expect(spawnSync('/usr/bin/pgrep', ['-f', marker]).status).toBe(1);
  });

  it('rejects an abort within two seconds when the helper does not answer the cancel', async () => {
    const controller = new AbortController();
    const running = launch(SH, shell('sleep 30'), { networkIsolated: false, signal: controller.signal, timeoutMs: 60_000 });
    running.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pid = sandboxLauncherState().pid as number;
    process.kill(pid, 'SIGSTOP');
    const started = Date.now();
    controller.abort(new Error('job cancelled'));
    try {
      await expect(running).rejects.toThrow('job cancelled');
      expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      process.kill(pid, 'SIGKILL');
      while (sandboxLauncherState().ready) await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }, 20_000);

  it('rejects at once for a signal that is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    await expect(launch(SH, shell('echo never'), { networkIsolated: false, signal: controller.signal })).rejects.toThrow('already cancelled');
  });

  it('serves requests that overlap, each with its own output', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => launch(SH, shell(`sleep 0.0${index % 3}; echo job-${index}`), { networkIsolated: false })));
    expect(results.map((result) => result.stdout.toString('utf8').trim())).toEqual(Array.from({ length: 12 }, (_, index) => `job-${index}`));
  });

  it('gives the program the sanitized environment, without the secrets of this process', async () => {
    process.env.LAUNCHER_TEST_SECRET_TOKEN = 'must-not-reach-the-program';
    try {
      const result = await launch('/usr/bin/env', [], { networkIsolated: false, env: { LAUNCHER_VISIBLE: 'yes', LAUNCHER_API_KEY: 'dropped-too' } });
      const lines = result.stdout.toString('utf8').split('\n');
      expect(lines).toContain('LAUNCHER_VISIBLE=yes');
      expect(lines.filter((line) => line.includes('must-not-reach-the-program') || line.includes('dropped-too'))).toEqual([]);
    } finally {
      delete process.env.LAUNCHER_TEST_SECRET_TOKEN;
    }
  });

  it('runs the program in the working directory it is given', async () => {
    const result = await launch('/bin/pwd', [], { networkIsolated: false, cwd: '/' });
    expect(result.stdout.toString('utf8').trim()).toBe('/');
  });

  it('preserves spawnErrorCode on SandboxedProcessError and errno code on plain spawn errors across the helper', async () => {
    const missing = await launch('/nonexistent/launcher-binary-check', [], { networkIsolated: false }).catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(SandboxedProcessError);
    expect((missing as SandboxedProcessError).spawnErrorCode).toBe('ENOENT');

    const notDir = await launch('/etc/hosts/identify', [], { networkIsolated: false }).catch((err: unknown) => err);
    expect(notDir).toBeInstanceOf(Error);
    expect(notDir).not.toBeInstanceOf(SandboxedProcessError);
    expect((notDir as NodeJS.ErrnoException).code).toBe('ENOTDIR');
  });

  it('keeps the helper alive across idle periods when started with idleMs: 0 and evicts it when a finite idleMs expires', async () => {
    stopSandboxLauncher();
    expect(await startSandboxLauncher({ idleMs: 0 })).toBe(true);
    const pinnedPid = sandboxLauncherState().pid;
    expect(pinnedPid).toBeGreaterThan(0);
    // Run one job and confirm no idle eviction fires after returning to idle.
    expect((await launch('/bin/pwd', [], { networkIsolated: false, cwd: '/' })).stdout.toString('utf8').trim()).toBe('/');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(sandboxLauncherState()).toMatchObject({ ready: true, pid: pinnedPid });

    // Switching to a short finite idleMs evicts the idle helper cleanly.
    expect(await startSandboxLauncher({ idleMs: 40 })).toBe(true);
    await vi.waitFor(() => {
      expect(sandboxLauncherState().ready).toBe(false);
    }, { timeout: 2_000 });
    stopSandboxLauncher();
    expect(await startSandboxLauncher()).toBe(true);
  });

  // The interfaces of the network namespace of the process that reads /proc/net/dev (not /sys/class/net, which shows the namespace sysfs was mounted in).
  // Shell built-ins only: /proc/net is a link into /proc/self, and under the /proc rule of policy 208 a forked child
  // (tail, cut) cannot read its own /proc entries, so the shell that the sandbox started reads the file itself.
  const INTERFACES_SCRIPT = '{ read -r _; read -r _; while read -r line; do set -- $line; echo "${1%%:*}"; done; } < /proc/net/dev';

  it('keeps the isolation of the network: an empty namespace where the host can make one, the typed refusal under strict isolation where it cannot', async () => {
    const hostInterfaces = spawnSync(SH, shell(INTERFACES_SCRIPT), { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    const listed = (stdout: Buffer): string[] => stdout.toString('utf8').split('\n').filter(Boolean);
    if (canIsolateNetwork) {
      // The oracle: this host has an interface besides the loopback; a fresh namespace has the loopback alone.
      expect(hostInterfaces.length).toBeGreaterThan(1);
      const isolated = await launch(SH, shell(INTERFACES_SCRIPT), { networkIsolated: true, strictIsolation: true, workDir: null });
      expect(listed(isolated.stdout)).toEqual(['lo']);
      const open = await launch(SH, shell(INTERFACES_SCRIPT), { networkIsolated: false });
      expect(listed(open.stdout)).toEqual(hostInterfaces);
    } else {
      const error = (await launch(SH, shell('echo must-not-run'), { networkIsolated: true, strictIsolation: true }).catch((e: unknown) => e)) as Error;
      expect({ name: error.name, message: error.message }).toEqual({
        name: 'SandboxUnavailableError',
        message: expect.stringContaining('Strict network isolation failed'),
      });
    }
  });

  it('applies STRICT_SANDBOX of this process, which the helper does not inherit', async () => {
    process.env.STRICT_SANDBOX = 'true';
    try {
      const outcome = await launch(SH, shell(INTERFACES_SCRIPT), { networkIsolated: true, workDir: null }).then(
        (result) => ({ ran: true, interfaces: result.stdout.toString('utf8').split('\n').filter(Boolean) }),
        (error: Error) => ({ ran: false, name: error.name })
      );
      expect(outcome).toEqual(canIsolateNetwork ? { ran: true, interfaces: ['lo'] } : { ran: false, name: 'SandboxUnavailableError' });
    } finally {
      delete process.env.STRICT_SANDBOX;
    }
  });

  // skip-ok: the confinement needs Landlock version 3 and pid-init; the helper test of the files is skipped where a host cannot confine (the confinement itself is tested in sandbox-file-confinement.test.ts).
  it.skipIf(!canIsolateNetwork || !getUnshareCapability().confinesFiles)('confines the files of a run in the helper, and follows the SANDBOX_CONFINE_FILES of the worker, which the helper does not inherit', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-confine-'));
    try {
      const own = path.join(scratch, 'own');
      const other = path.join(scratch, 'other');
      fs.mkdirSync(own);
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'secret'), 'secret');
      const readOther = (): Promise<string> =>
        launch(SH, shell(`cat '${path.join(other, 'secret')}' 2>/dev/null || echo refused`), { networkIsolated: true, workDir: own }).then((result) => result.stdout.toString('utf8').trim());
      // The helper is running already: its environment is the one it was started with.
      expect(await readOther()).toBe('refused');
      vi.stubEnv('SANDBOX_CONFINE_FILES', 'false');
      expect(await readOther()).toBe('secret');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('fails the requests in flight when the helper dies, and serves the next one', async () => {
    const running = launch(SH, shell('sleep 30'), { networkIsolated: false, timeoutMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pid = sandboxLauncherState().pid as number;
    process.kill(pid, 'SIGKILL');
    await expect(running).rejects.toBeInstanceOf(SandboxedProcessError);
    expect(sandboxLauncherState().ready).toBe(false);
    // A helper that ended by itself is not replaced at once: until the backoff is over (or the launcher is reset),
    // programs run directly and no new helper starts.
    expect(await startSandboxLauncher()).toBe(false);
    const launchedBefore = sandboxLauncherState().launched;
    const next = await launch(SH, shell('echo $PPID'), { networkIsolated: false });
    expect(Number.parseInt(next.stdout.toString('utf8').trim(), 10)).toBe(process.pid);
    expect(sandboxLauncherState()).toMatchObject({ ready: false, pid: undefined, launched: launchedBefore });
    stopSandboxLauncher();
    expect(await startSandboxLauncher()).toBe(true);
    expect(sandboxLauncherState().pid).not.toBe(pid);
  });

  it('ends the helper when it is stopped, and the program it still runs with it', async () => {
    const marker = `launcher-stop-${crypto.randomUUID()}`;
    const running = launch(SH, shell(`sleep 30; echo ${marker}`), { networkIsolated: false, timeoutMs: 60_000 });
    running.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pid = sandboxLauncherState().pid as number;
    stopSandboxLauncher();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(isProcessRunning(pid)).toBe(false);
    const { spawnSync } = await import('node:child_process');
    expect(spawnSync('/usr/bin/pgrep', ['-f', marker]).status).toBe(1);
  });

  it('runs a program directly while no helper is ready, with the same result', async () => {
    stopSandboxLauncher();
    expect(sandboxLauncherState().ready).toBe(false);
    const result = await launch(SH, shell('echo $PPID'), { networkIsolated: false });
    expect(Number.parseInt(result.stdout.toString('utf8').trim(), 10)).toBe(process.pid);
  });

  it('runs every program directly when the launcher is turned off', async () => {
    process.env.SANDBOX_LAUNCHER = 'off';
    try {
      expect(await startSandboxLauncher()).toBe(false);
      const result = await launch(SH, shell('echo $PPID'), { networkIsolated: false });
      expect(Number.parseInt(result.stdout.toString('utf8').trim(), 10)).toBe(process.pid);
    } finally {
      delete process.env.SANDBOX_LAUNCHER;
    }
  });

  it('runs a program with a large output directly, where the copy through the helper would cost more than the fork', async () => {
    const result = await launchSandboxedBinary(SH, shell('echo $PPID'), { networkIsolated: false, maxBuffer: 512 * 1024 * 1024 });
    expect(Number.parseInt(result.stdout.toString('utf8').trim(), 10)).toBe(process.pid);
  });

  it('starts a program through the helper only when the fork it saves costs more than the helper does', () => {
    const MIB = 1024 * 1024;
    // A worker of 300 MB forks about 0.8 ms slower than one at the baseline: a small PDF is worth sending to the helper, a 5 MB one is not.
    expect(launchPays(300 * MIB, 20 * 1024)).toBe(true);
    expect(launchPays(300 * MIB, 5 * MIB)).toBe(false);
    // At or below the baseline the helper saves nothing, however small the output.
    expect(launchPays(112 * MIB, 0)).toBe(false);
    expect(launchPays(60 * MIB, 0)).toBe(false);
    // A 445 KB output costs about 1 ms to bring back: it pays from about 370 MB.
    expect(launchPays(250 * MIB, 445 * 1024)).toBe(false);
    expect(launchPays(450 * MIB, 445 * 1024)).toBe(true);
    // The larger the process, the larger the output that still pays.
    expect(launchPays(4096 * MIB, 5 * MIB)).toBe(true);
  });

  it('counts the programs it started through the helper and those it started directly', async () => {
    const before = sandboxLauncherState();
    await launch(SH, shell('true'), { networkIsolated: false });
    await launchSandboxedBinary(SH, shell('true'), { networkIsolated: false, expectedOutputBytes: 1024 * 1024 * 1024 });
    const after = sandboxLauncherState();
    expect(after.launched - before.launched).toBe(1);
    expect(after.direct - before.direct).toBe(1);
  });

  it('respects autoStart: false when stopped yet still offloads when a helper is already ready', async () => {
    const readyState = sandboxLauncherState();
    expect(readyState.ready).toBe(true);
    const viaHelper = await launchSandboxedBinary(SH, shell('echo $PPID'), { networkIsolated: false, expectedOutputBytes: 0, autoStart: false });
    expect(Number.parseInt(viaHelper.stdout.toString('utf8').trim(), 10)).toBe(readyState.pid);

    stopSandboxLauncher();
    expect(sandboxLauncherState().ready).toBe(false);
    const direct = await launchSandboxedBinary(SH, shell('echo $PPID'), { networkIsolated: false, expectedOutputBytes: 0, autoStart: false });
    expect(Number.parseInt(direct.stdout.toString('utf8').trim(), 10)).toBe(process.pid);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sandboxLauncherState().ready).toBe(false);
  });

  it('offloads pdf->txt (pdftotext) through the ready helper while keeping one-time version probes direct until ENOMEM', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const { convertWithNativePoppler, resetNativeBinaryCache } = await import('../src/worker/engines');
    const { installedEngineVersion, resetEngineVersionProbes } = await import('../src/worker/engine-registry');
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    const pdf = Buffer.from(await doc.save());

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-poppler-'));
    const pdftotextShim = path.join(scratch, 'pdftotext');
    const pdftoppmShim = path.join(scratch, 'pdftoppm');
    const probePpidFile = path.join(scratch, 'probe.ppid');
    fs.writeFileSync(pdftotextShim, '#!/bin/sh\nlast=""; for a in "$@"; do last="$a"; done\nprintf "%s" "$PPID" > "$last"\n', { mode: 0o755 });
    fs.writeFileSync(pdftoppmShim, `#!/bin/sh\nprintf "%s" "$PPID" > '${probePpidFile}'\necho "pdftoppm version 24.02.0" >&2\n`, { mode: 0o755 });
    const prevText = process.env.PDFTOTEXT_PATH;
    const prevPpm = process.env.PDFTOPPM_PATH;
    vi.stubEnv('SANDBOX_CONFINE_FILES', 'false');
    process.env.PDFTOTEXT_PATH = pdftotextShim;
    process.env.PDFTOPPM_PATH = pdftoppmShim;
    resetNativeBinaryCache();
    resetEngineVersionProbes();
    try {
      const beforeText = sandboxLauncherState();
      expect(beforeText.pid).toBeGreaterThan(0);

      const res = await convertWithNativePoppler(pdf, 'pdf', 'txt', { throwOnUnavailable: true }, 'cc-6800518.pdf');
      expect(res).not.toBeNull();
      const afterText = sandboxLauncherState();
      expect(afterText.launched).toBe(beforeText.launched + 1);
      expect(afterText.direct).toBe(beforeText.direct);
      const textPpid = Number.parseInt(res!.buffer.toString('utf8').trim(), 10);
      expect(textPpid).not.toBe(process.pid);
      if (process.platform !== 'linux') expect(textPpid).toBe(beforeText.pid);

      const version = await installedEngineVersion('poppler');
      expect(version).toBe('24.02.0');
      const afterProbe = sandboxLauncherState();
      expect(afterProbe.launched).toBe(afterText.launched);
      expect(afterProbe.direct).toBe(afterText.direct + 1);
      const probePpid = Number.parseInt(fs.readFileSync(probePpidFile, 'utf8').trim(), 10);
      if (process.platform !== 'linux') expect(probePpid).toBe(process.pid);
    } finally {
      vi.unstubAllEnvs();
      if (prevText === undefined) delete process.env.PDFTOTEXT_PATH;
      else process.env.PDFTOTEXT_PATH = prevText;
      if (prevPpm === undefined) delete process.env.PDFTOPPM_PATH;
      else process.env.PDFTOPPM_PATH = prevPpm;
      resetNativeBinaryCache();
      resetEngineVersionProbes();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  describe('a helper that ends without its input closing', () => {
    /** The helper on its own, with a program running through it that would run for 30 seconds. */
    async function startHelperWithProgram(marker: string): Promise<{ child: ChildProcess; exited: Promise<number | null> }> {
      const entry = sandboxLauncherChildEntry();
      expect(entry).not.toBeNull();
      const child = spawn(entry!.binary, entry!.args, { stdio: ['pipe', 'pipe', 'ignore'], cwd: process.cwd() });
      const reader = new FrameReader<LauncherReply>();
      const ready = new Promise<void>((resolve) => {
        child.stdout!.on('data', (chunk: Buffer) => {
          for (const frame of reader.push(chunk)) if (!isBadFrame(frame) && frame.header.type === 'ready') resolve();
        });
      });
      const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
      await ready;
      const request: LauncherRequest = {
        type: 'run',
        id: 1,
        binary: SH,
        args: shell(`sleep 30; echo ${marker}`),
        hasStdin: false,
        options: { strictIsolation: false, networkIsolated: false, timeoutMs: 60_000 },
      };
      for (const part of encodeFrame(request)) child.stdin!.write(part);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(spawnSync('/usr/bin/pgrep', ['-f', marker]).status).toBe(0);
      return { child, exited };
    }

    const gone = (marker: string): boolean => spawnSync('/usr/bin/pgrep', ['-f', marker]).status === 1;

    it('takes the program with it when it is terminated', async () => {
      const marker = `launcher-term-${crypto.randomUUID()}`;
      const { child, exited } = await startHelperWithProgram(marker);
      child.kill('SIGTERM');
      await exited;
      expect(gone(marker)).toBe(true);
    }, 30_000);

    it('takes the program with it when it meets a request it cannot read', async () => {
      const marker = `launcher-protocol-${crypto.randomUUID()}`;
      const { child, exited } = await startHelperWithProgram(marker);
      const prefix = Buffer.alloc(8);
      prefix.writeUInt32BE(4, 0);
      child.stdin!.write(Buffer.concat([prefix, Buffer.from('nope')]));
      expect(await exited).toBe(1);
      expect(gone(marker)).toBe(true);
    }, 30_000);
  });

  describe('which build of the helper is started', () => {
    const SECURITY_DIR = path.join(process.cwd(), 'src', 'lib', 'security');
    const CHILD = 'sandbox-launcher-child';
    let scratch: string;

    beforeAll(() => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-entry-'));
    });
    afterAll(() => {
      fs.rmSync(scratch, { recursive: true, force: true });
    });

    const place = (relative: string, mtime: Date): string => {
      const file = path.join(scratch, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '// stand-in\n');
      fs.utimesSync(file, mtime, mtime);
      return file;
    };
    const bootstrapped = (entry: { args: string[] } | null, source: string): boolean => (entry?.args.find((arg) => arg.includes('register()')) ?? '').includes(JSON.stringify(source));

    it('runs the source beside the module through tsx, not a build under dist that may be older', () => {
      const cwd = path.join(scratch, 'with-dist');
      const stale = place('with-dist/dist/sandbox-launcher-child.js', new Date(2020, 0, 1));
      const entry = resolveLauncherChildEntry(SECURITY_DIR, cwd);
      expect(bootstrapped(entry, path.join(SECURITY_DIR, `${CHILD}.ts`))).toBe(true);
      expect(entry?.args).not.toContain(stale);
    });

    it('prefers a fresh compiled dist bundle over the source beside the module so helper RSS stays minimal', () => {
      const cwd = path.join(scratch, 'with-fresh-dist');
      const fresh = place(`with-fresh-dist/dist/${CHILD}.js`, new Date(Date.now() + 60_000));
      const entry = resolveLauncherChildEntry(SECURITY_DIR, cwd);
      expect(entry?.args.at(-1)).toBe(fresh);
      expect(bootstrapped(entry, path.join(SECURITY_DIR, `${CHILD}.ts`))).toBe(false);
    });

    it('skips a stale compiled bundle beside the module when a fresh dist bundle exists under cwd', () => {
      const moduleDir = path.join(scratch, 'stale-beside-module');
      const cwd = path.join(scratch, 'stale-beside-cwd');
      place(`stale-beside-module/${CHILD}.ts`, new Date());
      place(`stale-beside-module/${CHILD}.js`, new Date(2020, 0, 1));
      const fresh = place(`stale-beside-cwd/dist/${CHILD}.js`, new Date(Date.now() + 60_000));
      const entry = resolveLauncherChildEntry(moduleDir, cwd);
      expect(entry?.args.at(-1)).toBe(fresh);
      expect(bootstrapped(entry, path.join(moduleDir, `${CHILD}.ts`))).toBe(false);
    });

    it('runs the build next to the module, or under dist, when there is no source beside it', () => {
      const moduleDir = path.join(scratch, 'bundle');
      const beside = place(`bundle/${CHILD}.js`, new Date());
      expect(resolveLauncherChildEntry(moduleDir, path.join(scratch, 'elsewhere'))?.args.at(-1)).toBe(beside);
      const cwd = path.join(scratch, 'only-dist');
      const dist = place(`only-dist/dist/${CHILD}.js`, new Date());
      expect(resolveLauncherChildEntry(path.join(scratch, 'empty'), cwd)?.args.at(-1)).toBe(dist);
    });

    it('ignores a build under dist that is older than the source under src of the working directory', () => {
      const cwd = path.join(scratch, 'checkout');
      const source = place(`checkout/src/lib/security/${CHILD}.ts`, new Date());
      place(`checkout/dist/${CHILD}.js`, new Date(2020, 0, 1));
      expect(bootstrapped(resolveLauncherChildEntry(path.join(scratch, 'empty'), cwd), source)).toBe(true);
      const fresh = place(`checkout/dist/${CHILD}.js`, new Date(Date.now() + 60_000));
      expect(resolveLauncherChildEntry(path.join(scratch, 'empty'), cwd)?.args.at(-1)).toBe(fresh);
    });

    it('starts nothing when neither a build nor a source can be found', () => {
      expect(resolveLauncherChildEntry(path.join(scratch, 'empty'), path.join(scratch, 'nowhere'))).toBeNull();
    });
  });
});
