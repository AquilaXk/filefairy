import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const directSpy = vi.hoisted(() => ({
  failWithEnomem: false,
  directCalls: 0,
}));

vi.mock('../src/lib/security/process-sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/security/process-sandbox')>();
  return {
    ...actual,
    executeSandboxedBinary: async (...args: Parameters<typeof actual.executeSandboxedBinary>) => {
      directSpy.directCalls++;
      if (directSpy.failWithEnomem) {
        const err = new Error('spawn ENOMEM') as NodeJS.ErrnoException;
        err.code = 'ENOMEM';
        throw err;
      }
      return actual.executeSandboxedBinary(...args);
    },
  };
});

import {
  ENOMEM_RETRY_DELAYS_MS,
  launchSandboxedBinary,
  retryTransientSpawnEnomem,
  sandboxLauncherState,
  startSandboxLauncher,
  stopSandboxLauncher,
} from '../src/lib/security/sandbox-launcher';

describe('sandbox launcher ENOMEM fallback', () => {
  beforeAll(async () => {
    expect(await startSandboxLauncher({ idleMs: 0 })).toBe(true);
  }, 60_000);

  afterAll(() => {
    directSpy.failWithEnomem = false;
    vi.restoreAllMocks();
    stopSandboxLauncher();
  });

  it('retries via the pre-warmed helper when direct fork throws ENOMEM under modest RSS or large expectedOutputBytes', async () => {
    const helperPid = sandboxLauncherState().pid;
    expect(helperPid).toBeGreaterThan(0);

    // 1. Modest RSS below BASELINE_RESIDENT_BYTES (launchPays = false) while virtual memory pressure causes direct ENOMEM.
    const rssSpy = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(64 * 1024 * 1024);
    directSpy.failWithEnomem = true;
    directSpy.directCalls = 0;
    try {
      const resLowRss = await launchSandboxedBinary('/bin/sh', ['-c', 'echo $PPID'], {
        networkIsolated: false,
        expectedOutputBytes: 0,
      });
      expect(directSpy.directCalls).toBe(1);
      expect(Number.parseInt(resLowRss.stdout.toString('utf8').trim(), 10)).toBe(helperPid);

      // 2. High RSS with large expectedOutputBytes (launchPays = false) still falls back to the helper on ENOMEM.
      rssSpy.mockReturnValue(512 * 1024 * 1024);
      const resLargeOut = await launchSandboxedBinary('/bin/sh', ['-c', 'echo $PPID'], {
        networkIsolated: false,
        expectedOutputBytes: 512 * 1024 * 1024,
        autoStart: false,
      });
      expect(directSpy.directCalls).toBe(2);
      expect(Number.parseInt(resLargeOut.stdout.toString('utf8').trim(), 10)).toBe(helperPid);
    } finally {
      directSpy.failWithEnomem = false;
      rssSpy.mockRestore();
    }
  });

  it('rethrows ENOMEM fail-closed when the launcher is turned off or stopped with autoStart: false', async () => {
    const rssSpy = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(64 * 1024 * 1024);
    directSpy.failWithEnomem = true;
    try {
      vi.stubEnv('SANDBOX_LAUNCHER', 'off');
      await expect(
        launchSandboxedBinary('/bin/sh', ['-c', 'echo never'], { networkIsolated: false, expectedOutputBytes: 0 })
      ).rejects.toMatchObject({ code: 'ENOMEM', message: 'spawn ENOMEM' });
      vi.unstubAllEnvs();

      stopSandboxLauncher();
      await expect(
        launchSandboxedBinary('/bin/sh', ['-c', 'echo never'], {
          networkIsolated: false,
          expectedOutputBytes: 0,
          autoStart: false,
        })
      ).rejects.toMatchObject({ code: 'ENOMEM', message: 'spawn ENOMEM' });
    } finally {
      vi.unstubAllEnvs();
      directSpy.failWithEnomem = false;
      rssSpy.mockRestore();
      await startSandboxLauncher({ idleMs: 0 });
    }
  });

  it('recovers preferDirect engine and AVIF version probes through the ready helper when direct fork throws ENOMEM', async () => {
    const { installedEngineVersion, resetEngineVersionProbes } = await import('../src/worker/engine-registry');
    const { resetNativeBinaryCache } = await import('../src/worker/engines');
    const { findAvifenc } = await import('../src/lib/conversions/avif-cli');

    const helperPid = sandboxLauncherState().pid;
    expect(helperPid).toBeGreaterThan(0);

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-probe-enomem-'));
    const pdftoppmShim = path.join(scratch, 'pdftoppm');
    const avifencShim = path.join(scratch, 'avifenc');
    const popplerPpidFile = path.join(scratch, 'poppler.ppid');
    const avifPpidFile = path.join(scratch, 'avif.ppid');
    fs.writeFileSync(pdftoppmShim, `#!/bin/sh\nprintf "%s" "$PPID" > '${popplerPpidFile}'\necho "pdftoppm version 24.02.0" >&2\n`, { mode: 0o755 });
    fs.writeFileSync(avifencShim, `#!/bin/sh\nprintf "%s" "$PPID" > '${avifPpidFile}'\necho "Version: 1.4.2 (dav1d [dec], aom [enc])"\n`, { mode: 0o755 });

    const rssSpy = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(1024 * 1024 * 1024);
    const prevPpm = process.env.PDFTOPPM_PATH;
    vi.stubEnv('SANDBOX_CONFINE_FILES', 'false');
    process.env.PDFTOPPM_PATH = pdftoppmShim;
    resetNativeBinaryCache();
    resetEngineVersionProbes();

    try {
      // Without ENOMEM, preferDirect runs in the parent and does not increment launched.
      directSpy.failWithEnomem = false;
      directSpy.directCalls = 0;
      const beforeDirect = sandboxLauncherState().launched;
      const directRes = await launchSandboxedBinary('/bin/sh', ['-c', 'echo $PPID'], {
        networkIsolated: false,
        expectedOutputBytes: 0,
        autoStart: false,
        preferDirect: true,
      });
      expect(directSpy.directCalls).toBe(1);
      expect(sandboxLauncherState().launched).toBe(beforeDirect);
      expect(Number.parseInt(directRes.stdout.toString('utf8').trim(), 10)).toBe(process.pid);

      // With ENOMEM on direct fork, both version probes retry via the pre-warmed helper and succeed.
      directSpy.failWithEnomem = true;
      directSpy.directCalls = 0;
      const beforeEnomem = sandboxLauncherState().launched;

      expect(await installedEngineVersion('poppler')).toBe('24.02.0');
      expect(await findAvifenc({ ...process.env, AVIFENC_PATH: avifencShim })).toBe(avifencShim);

      expect(directSpy.directCalls).toBe(2);
      expect(sandboxLauncherState().launched).toBe(beforeEnomem + 2);
      const popplerPpid = Number.parseInt(fs.readFileSync(popplerPpidFile, 'utf8').trim(), 10);
      const avifPpid = Number.parseInt(fs.readFileSync(avifPpidFile, 'utf8').trim(), 10);
      expect(popplerPpid).not.toBe(process.pid);
      expect(avifPpid).not.toBe(process.pid);
      if (process.platform !== 'linux') {
        expect(popplerPpid).toBe(helperPid);
        expect(avifPpid).toBe(helperPid);
      }
    } finally {
      directSpy.failWithEnomem = false;
      rssSpy.mockRestore();
      vi.unstubAllEnvs();
      if (prevPpm === undefined) delete process.env.PDFTOPPM_PATH;
      else process.env.PDFTOPPM_PATH = prevPpm;
      resetNativeBinaryCache();
      resetEngineVersionProbes();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('retries transient helper ENOMEM with bounded backoff and fails closed on exhaustion, non-ENOMEM, abort, or tight timeout', async () => {
    expect(ENOMEM_RETRY_DELAYS_MS).toEqual([150, 350, 700]);
    const makeEnomem = (): NodeJS.ErrnoException => Object.assign(new Error('spawn ENOMEM'), { code: 'ENOMEM' });

    // 1. Recovers after two transient ENOMEM errors with shrinking remaining timeout.
    const seenTimeouts: number[] = [];
    let calls = 0;
    const recovered = await retryTransientSpawnEnomem(
      async (remainingTimeoutMs) => {
        seenTimeouts.push(remainingTimeoutMs);
        calls++;
        if (calls < 3) throw makeEnomem();
        return 'ok';
      },
      { timeoutMs: 2_000, delaysMs: [5, 10, 20] }
    );
    expect(recovered).toBe('ok');
    expect(calls).toBe(3);
    expect(seenTimeouts[0]).toBe(2_000);
    expect(seenTimeouts[2]).toBeLessThanOrEqual(2_000);

    // 2. Fails closed once retries are exhausted.
    let exhaustedCalls = 0;
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          exhaustedCalls++;
          throw makeEnomem();
        },
        { timeoutMs: 2_000, delaysMs: [2, 4] }
      )
    ).rejects.toMatchObject({ code: 'ENOMEM', message: 'spawn ENOMEM' });
    expect(exhaustedCalls).toBe(3);

    // 3. Does not retry non-ENOMEM errors.
    let nonEnomemCalls = 0;
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          nonEnomemCalls++;
          throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
        },
        { timeoutMs: 2_000, delaysMs: [5, 10] }
      )
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(nonEnomemCalls).toBe(1);

    // 4. Aborts immediately during backoff when AbortSignal fires.
    const ac = new AbortController();
    const abortReason = new Error('job cancelled');
    setTimeout(() => ac.abort(abortReason), 10);
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          throw makeEnomem();
        },
        { timeoutMs: 5_000, delaysMs: [500], signal: ac.signal }
      )
    ).rejects.toBe(abortReason);

    // 5. Fails closed without sleeping when remaining timeout budget cannot cover the delay.
    let tightCalls = 0;
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          tightCalls++;
          throw makeEnomem();
        },
        { timeoutMs: 10, delaysMs: [50] }
      )
    ).rejects.toMatchObject({ code: 'ENOMEM' });
    expect(tightCalls).toBe(1);

    // 6. Fails closed when beforeRetry reports no helper is available.
    let unavailableCalls = 0;
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          unavailableCalls++;
          throw makeEnomem();
        },
        { timeoutMs: 2_000, delaysMs: [2], beforeRetry: async () => false }
      )
    ).rejects.toMatchObject({ code: 'ENOMEM' });
    expect(unavailableCalls).toBe(1);

    // 7. Fails closed without launching a doomed attempt when beforeRetry consumes the remaining timeout budget.
    let slowBeforeRetryCalls = 0;
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          slowBeforeRetryCalls++;
          throw makeEnomem();
        },
        {
          timeoutMs: 30,
          delaysMs: [5],
          beforeRetry: async () => {
            await new Promise((resolve) => setTimeout(resolve, 45));
            return true;
          },
        }
      )
    ).rejects.toMatchObject({ code: 'ENOMEM' });
    expect(slowBeforeRetryCalls).toBe(1);

    // 8. Aborts immediately if AbortSignal fires while beforeRetry is waiting.
    const abortDuringBeforeRetry = new AbortController();
    const beforeRetryReason = new Error('cancelled during restart');
    let abortBeforeRetryCalls = 0;
    await expect(
      retryTransientSpawnEnomem(
        async () => {
          abortBeforeRetryCalls++;
          throw makeEnomem();
        },
        {
          timeoutMs: 2_000,
          delaysMs: [2],
          signal: abortDuringBeforeRetry.signal,
          beforeRetry: async () => {
            abortDuringBeforeRetry.abort(beforeRetryReason);
            return true;
          },
        }
      )
    ).rejects.toBe(beforeRetryReason);
    expect(abortBeforeRetryCalls).toBe(1);
  });

  it('retries helper-routed launchSandboxedBinary through real protocol frames on transient ENOMEM without inflating launchedCount', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-helper-enomem-'));
    const distDir = path.join(scratch, 'dist');
    const helperPath = path.join(distDir, 'sandbox-launcher-child.js');
    fs.mkdirSync(distDir, { recursive: true });
    // Minimal protocol helper that returns ENOMEM twice per key and then succeeds, or always ENOMEM for "exhaust".
    const helperCode = `
      const counts = new Map();
      function writeFrame(header, payload) {
        const json = Buffer.from(JSON.stringify(header), 'utf8');
        const body = payload || Buffer.alloc(0);
        const prefix = Buffer.allocUnsafe(8 + json.length);
        prefix.writeUInt32BE(json.length, 0);
        prefix.writeUInt32BE(body.length, 4);
        json.copy(prefix, 8);
        process.stdout.write(prefix);
        if (body.length > 0) process.stdout.write(body);
      }
      let buf = Buffer.alloc(0);
      process.stdin.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 8) {
          const hLen = buf.readUInt32BE(0);
          const pLen = buf.readUInt32BE(4);
          if (buf.length < 8 + hLen + pLen) break;
          const req = JSON.parse(buf.subarray(8, 8 + hLen).toString('utf8'));
          buf = buf.subarray(8 + hLen + pLen);
          if (req.type !== 'run') continue;
          const key = req.args[0] || 'default';
          const n = (counts.get(key) || 0) + 1;
          counts.set(key, n);
          if (key === 'exhaust' || n < 3) {
            writeFrame({ type: 'error', id: req.id, error: { kind: 'other', message: 'spawn ENOMEM', errorCode: 'ENOMEM' } });
          } else {
            const out = Buffer.from('ok:' + key + ':' + n, 'utf8');
            writeFrame({ type: 'result', id: req.id, exitCode: 0, durationMs: 1, sandboxed: false, sandboxType: 'host', stdoutBytes: out.length }, out);
          }
        }
      });
      process.stdin.on('end', () => process.exit(0));
      writeFrame({ type: 'ready' });
    `;
    fs.writeFileSync(helperPath, helperCode);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(helperPath, future, future);

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(scratch);
    const rssSpy = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(1024 * 1024 * 1024);
    vi.resetModules();
    let freshLauncher: typeof import('../src/lib/security/sandbox-launcher') | undefined;
    try {
      freshLauncher = await import('../src/lib/security/sandbox-launcher');
      expect(await freshLauncher.startSandboxLauncher({ idleMs: 0 })).toBe(true);
      const before = freshLauncher.sandboxLauncherState().launched;
      const res = await freshLauncher.launchSandboxedBinary('/bin/echo', ['recover'], {
        networkIsolated: false,
        expectedOutputBytes: 0,
      });
      expect(res.stdout.toString('utf8')).toBe('ok:recover:3');
      // Retries belong to a single helper-routed launch and must not inflate launchedCount by attempt count.
      expect(freshLauncher.sandboxLauncherState().launched).toBe(before + 1);

      await expect(
        freshLauncher.launchSandboxedBinary('/bin/echo', ['exhaust'], {
          networkIsolated: false,
          expectedOutputBytes: 0,
        })
      ).rejects.toMatchObject({ code: 'ENOMEM', message: 'spawn ENOMEM' });
    } finally {
      freshLauncher?.stopSandboxLauncher();
      cwdSpy.mockRestore();
      rssSpy.mockRestore();
      vi.resetModules();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
