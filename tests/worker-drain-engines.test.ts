import { afterEach, describe, expect, it, vi } from 'vitest';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { isWorkerRecycling, resetLocalLiveWorkersForTests } from '../src/lib/queue/worker-presence';
import * as qpdfRunner from '../src/lib/conversions/pdf-postprocess/qpdf-runner';
import * as pdfTextHost from '../src/lib/conversions/pdf-text-host';
import * as ocrMod from '../src/lib/conversions/ocr';
import * as ocrOnnxHelper from '../src/lib/conversions/ocr-onnx-helper';
import * as ocrWorkerPool from '../src/lib/conversions/ocr-worker-pool';
import { libreOfficePool } from '../src/worker/engines';
import {
  drainWorker,
  ENGINE_SHUTDOWN_TIMEOUT_MS,
  resetWorkerLifecycleState,
  shutdownEngines,
  startWorkerEngineVersionProbe,
} from '../src/worker/index';

/**
 * The drain of a recycled or stopped worker stops the engines that outlive a job (docs/policy-decisions.md, entry 244): the LibreOffice
 * pool removes its profile directories only when it is shut down, and the qpdf runner and the PDF text threads are child processes and
 * threads of this process.
 */

/** The wait for a hung engine ends at its own 50 ms timeout; this only catches a wait that never ends. */
const ENGINE_HANG_GUARD_MS = 10_000;

afterEach(() => {
  resetWorkerLifecycleState();
  vi.restoreAllMocks();
});

function spyOnEngines() {
  return {
    pool: vi.spyOn(libreOfficePool, 'shutdown').mockResolvedValue(undefined),
    runner: vi.spyOn(qpdfRunner, 'stopQpdfRunner').mockImplementation(() => undefined),
    threads: vi.spyOn(pdfTextHost, 'shutdownPdfTextThreads').mockImplementation(() => undefined),
  };
}

describe('drainWorker', () => {
  it('stops the LibreOffice pool, the qpdf runner, the PDF text threads, and the OCR pool with ONNX helpers', async () => {
    const engines = spyOnEngines();
    const ocrShutdownSpy = vi.spyOn(ocrMod, 'shutdownOcrWorkerPool');
    const onnxHelperShutdownSpy = vi.spyOn(ocrOnnxHelper, 'shutdownOnnxOcrHelpers').mockImplementation(() => undefined);
    const sharedPoolShutdownSpy = vi.spyOn(ocrWorkerPool, 'shutdownSharedOcrWorkerPool').mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await drainWorker('RECYCLE', 50);
    expect(engines.pool).toHaveBeenCalledTimes(1);
    expect(engines.runner).toHaveBeenCalledTimes(1);
    expect(engines.threads).toHaveBeenCalledTimes(1);
    expect(ocrShutdownSpy).toHaveBeenCalledTimes(1);
    expect(onnxHelperShutdownSpy).toHaveBeenCalledTimes(1);
    expect(sharedPoolShutdownSpy).toHaveBeenCalledTimes(1);
    resetLocalLiveWorkersForTests();
  });

  it('publishes the recycle marker before removing live heartbeat on RECYCLE, and does not publish it on SIGTERM', async () => {
    spyOnEngines();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const prevRedis = redisKeyStore.getRedisClient();
    const ops: string[] = [];
    const fakeRedis = {
      set: vi.fn(async (key: string) => {
        ops.push(`set:${key}`);
        return 'OK';
      }),
      zrem: vi.fn(async (key: string) => {
        ops.push(`zrem:${key}`);
        return 1;
      }),
      hdel: vi.fn(async () => 1),
      get: vi.fn(async () => 'worker'),
    } as unknown as NonNullable<ReturnType<typeof redisKeyStore.getRedisClient>>;

    try {
      redisKeyStore.setRedisClient(fakeRedis);
      resetLocalLiveWorkersForTests();
      await drainWorker('RECYCLE', 50);
      expect(await isWorkerRecycling()).toBe(true);
      const firstSetIdx = ops.findIndex((op) => op.startsWith('set:') && op.endsWith('workers:recycling'));
      const firstZremIdx = ops.findIndex((op) => op.startsWith('zrem:') && op.endsWith('workers:live'));
      expect(firstSetIdx).toBeGreaterThanOrEqual(0);
      expect(firstZremIdx).toBeGreaterThan(firstSetIdx);

      ops.length = 0;
      resetWorkerLifecycleState();
      resetLocalLiveWorkersForTests();
      await drainWorker('SIGTERM', 50);
      expect(ops.some((op) => op.endsWith('workers:recycling'))).toBe(false);
    } finally {
      redisKeyStore.setRedisClient(prevRedis);
      resetLocalLiveWorkersForTests();
    }
  });
});

describe('shutdownEngines', () => {
  it('stops the other engines when one throws, and says which one', async () => {
    const engines = spyOnEngines();
    engines.pool.mockRejectedValue(new Error('soffice is stuck'));
    engines.runner.mockImplementation(() => {
      throw new Error('no runner');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await shutdownEngines();
    expect(engines.threads).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('The LibreOffice pool did not stop cleanly: soffice is stuck'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('The qpdf runner did not stop cleanly: no runner'));
  });

  it('gives up waiting after the timeout, so an engine that hangs cannot keep a recycled worker alive', async () => {
    const engines = spyOnEngines();
    engines.pool.mockImplementation(() => new Promise<void>(() => {}));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    await shutdownEngines(50);
    expect(Date.now() - started).toBeLessThan(ENGINE_HANG_GUARD_MS);
    expect(engines.runner).toHaveBeenCalledTimes(1);
    expect(engines.threads).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('still stopping after 50ms'));
  });

  it('waits for an engine that finishes within the timeout', async () => {
    const engines = spyOnEngines();
    let finished = false;
    engines.pool.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      finished = true;
    });
    await shutdownEngines(5000);
    expect(finished).toBe(true);
  });

  it('is bounded well below the stop grace period of the production worker container', () => {
    expect(ENGINE_SHUTDOWN_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
  });
});

describe('startWorkerEngineVersionProbe', () => {
  afterEach(() => {
    resetWorkerLifecycleState();
    resetLocalLiveWorkersForTests();
    vi.restoreAllMocks();
  });

  it('publishes probed engine versions to Redis when connected and tolerates publish errors', async () => {
    const published: Array<[string, string, string]> = [];
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
      hset: async (key: string, field: string, value: string) => {
        published.push([key, field, value]);
        return 1;
      },
      pexpire: async () => 1,
    } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);

    const report = await startWorkerEngineVersionProbe({
      checkInstalled: (id) => id === 'easyconvert' || id === 'libreoffice',
      probeVersion: async (id) => (id === 'libreoffice' ? '26.8.3.1' : '0.1.0'),
      logger: { info: () => {}, warn: () => {} },
    });
    expect(report.timedOut).toBe(false);
    expect(report.probedVersionCount).toBe(2);
    expect(published).toHaveLength(1);
    expect(published[0][2]).toContain('"26.8.3.1"');

    // A failing Redis write must never reject the startup probe.
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
      hset: async () => {
        throw new Error('redis down');
      },
    } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);
    await expect(
      startWorkerEngineVersionProbe({
        checkInstalled: (id) => id === 'easyconvert',
        probeVersion: async () => '0.1.0',
        logger: { info: () => {}, warn: () => {} },
      })
    ).resolves.toMatchObject({ probedVersionCount: 1, timedOut: false });
  });

  it('skips publishing to Redis if the worker begins draining before the startup probe settles', async () => {
    const hsetSpy = vi.fn(async () => 1);
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
      hset: hsetSpy,
      pexpire: async () => 1,
      zrem: async () => 1,
      hdel: async () => 1,
    } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);
    vi.spyOn(libreOfficePool, 'shutdown').mockResolvedValue();
    vi.spyOn(qpdfRunner, 'stopQpdfRunner').mockResolvedValue();
    vi.spyOn(pdfTextHost, 'shutdownPdfTextThreads').mockResolvedValue();

    let releaseProbe!: (value: string | undefined) => void;
    const inFlight = startWorkerEngineVersionProbe({
      checkInstalled: (id) => id === 'libreoffice',
      probeVersion: () => new Promise<string | undefined>((resolve) => {
        releaseProbe = resolve;
      }),
      logger: { info: () => {}, warn: () => {} },
    });

    await drainWorker('SIGTERM', 50);
    releaseProbe('26.8.3.1');
    const report = await inFlight;
    expect(report.probedVersionCount).toBe(1);
    expect(hsetSpy).not.toHaveBeenCalled();
  });

  it('completes cleanly without Redis in local in-memory mode', async () => {
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(null);
    const report = await startWorkerEngineVersionProbe({
      checkInstalled: (id) => id === 'easyconvert',
      probeVersion: async () => '0.1.0',
      logger: { info: () => {}, warn: () => {} },
    });
    expect(report.installedCount).toBe(1);
    expect(report.engines.find((e) => e.id === 'easyconvert')?.versions).toEqual([
      { version: '0.1.0', default: true, latest: true },
    ]);
  });
});
