import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Worker as TesseractWorker } from 'tesseract.js';
import { OcrEngineUnavailableError } from '../types';
import { availableCpus, availableMemoryBytes } from '../workers/available-cpus';
import { TRAINEDDATA_HEADER_PROBE_BYTES, isValidTraineddataHeader } from './ocr-language-data';

/**
 * Workers kept per language set. Each holds a WebAssembly heap of roughly 100-300 MB (about 50 MB for English
 * alone). Four let one page's bands (see ocr-bands.ts) be read side by side.
 */
export const OCR_POOL_MAX_WORKERS_PER_KEY = 4;
/** Minimum workers kept across language sets; high-core, high-memory hosts scale up to `OCR_POOL_MAX_WORKERS_CEILING`. */
export const OCR_POOL_MAX_WORKERS_TOTAL = 4;
export const OCR_POOL_MAX_WORKERS_CEILING = 16;
export const OCR_POOL_MEMORY_PER_WORKER_BYTES = 512 * 1024 * 1024;

export function defaultOcrPoolMaxWorkersTotal(
  cores: number = availableCpus(),
  memoryBytes: number = availableMemoryBytes()
): number {
  const memoryBound = Math.max(1, Math.floor(memoryBytes / OCR_POOL_MEMORY_PER_WORKER_BYTES));
  return Math.max(OCR_POOL_MAX_WORKERS_TOTAL, Math.min(OCR_POOL_MAX_WORKERS_CEILING, cores, memoryBound));
}
/** An idle worker is terminated after this long without a job. */
export const OCR_POOL_IDLE_TTL_MS = 60_000;
/** Jobs allowed to queue for a free worker before further requests are rejected. */
export const OCR_POOL_MAX_WAITERS = 64;
/** A worker is replaced after this many jobs to bound WebAssembly heap growth. */
export const OCR_POOL_MAX_JOBS_PER_WORKER = 50;
/** Process RSS ceiling (MiB) above which a completed OCR worker is recycled on release to reclaim WASM linear memory. */
export const OCR_POOL_DEFAULT_MAX_RSS_MB = 1536;

export function resolveOcrPoolMaxRssMb(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.OCR_POOL_MAX_RSS_MB?.trim();
  if (!raw) return OCR_POOL_DEFAULT_MAX_RSS_MB;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : OCR_POOL_DEFAULT_MAX_RSS_MB;
}
/** A job that has not finished in this time is failed and its worker discarded. */
export const OCR_POOL_JOB_TIMEOUT_MS = 120_000;

/** A worker that has not finished loading its language data in this time is abandoned. */
export const OCR_POOL_CREATE_TIMEOUT_MS = 60_000;
/** Shutdown stops waiting for worker termination after this long. */
export const OCR_POOL_SHUTDOWN_TIMEOUT_MS = 5_000;

const LANGUAGE_SEPARATOR = '+';
const TESSERACT_SILENT_CONFIG = 'debug_file /dev/null';
const OCR_OEM_LSTM_ONLY = 1;
/**
 * Diagnostic lines that Tesseract and Leptonica WASM print directly to stdout/stderr during normal
 * recognition and OSD runs on scanned images without embedded DPI metadata or sparse text regions.
 */
export const NOISY_TESSERACT_WASM_LOG_PATTERN =
  /^(?:Estimating resolution as \d+|Warning[.:]\s*Invalid resolution \d+ dpi\.|Invalid resolution \d+ dpi\.|Too few characters\. Skipping this page|Empty page!!)/;

/** Whether `line` is one of the routine Tesseract WASM diagnostic lines suppressed from worker stdout/stderr. */
export function isNoisyTesseractWasmLog(line: unknown): boolean {
  return typeof line === 'string' && NOISY_TESSERACT_WASM_LOG_PATTERN.test(line.trim());
}

let cachedQuietWorkerUrl: URL | null | undefined;
let cachedLstmCorePath: Promise<string | null> | undefined;

/**
 * Resolves the verified local LSTM-only `tesseract.js-core` JS loader (matching CPU WASM SIMD support)
 * so LSTM workers bypass the `tesseract.js` Node `getCore.js` bug that always loads the larger legacy+LSTM core.
 */
export function resolveLstmCorePath(): Promise<string | null> {
  if (cachedLstmCorePath !== undefined) return cachedLstmCorePath;
  cachedLstmCorePath = (async (): Promise<string | null> => {
    try {
      const req = createRequire(path.join(process.cwd(), 'package.json'));
      const tesseractPkg = req.resolve('tesseract.js/package.json');
      const corePkg = req.resolve('tesseract.js-core/package.json');
      const coreDir = path.dirname(corePkg);
      const tesseractReq = createRequire(tesseractPkg);
      const detect = tesseractReq('wasm-feature-detect') as {
        simd: () => Promise<boolean>;
        relaxedSimd: () => Promise<boolean>;
      };
      const [hasSimd, hasRelaxedSimd] = await Promise.all([detect.simd(), detect.relaxedSimd()]);
      const candidates: string[] = [];
      if (hasRelaxedSimd) candidates.push('tesseract-core-relaxedsimd-lstm.js');
      if (hasSimd) candidates.push('tesseract-core-simd-lstm.js');
      candidates.push('tesseract-core-lstm.js');
      for (const filename of candidates) {
        const jsPath = path.join(coreDir, filename);
        const wasmPath = jsPath.replace(/\.js$/, '.wasm');
        if (fs.existsSync(jsPath) && fs.existsSync(wasmPath)) {
          return jsPath;
        }
      }
      return null;
    } catch {
      return null;
    }
  })();
  return cachedLstmCorePath;
}

/**
 * Resolves an in-memory ESM `data:` URL wrapper around tesseract.js's Node worker script that:
 * 1. Filters noisy Emscripten `print`/`printErr` diagnostic lines before `tesseract-core` binds `console.log`/`console.error`.
 * 2. Honors explicit LSTM-only `corePath` and fixes `tesseract.js` Node `getCore.js` passing boolean `lstmOnly` where OEM is expected.
 * Unexpected errors and real worker rejections pass through untouched.
 */
function resolveQuietTesseractWorkerUrl(): URL | null {
  if (cachedQuietWorkerUrl !== undefined) return cachedQuietWorkerUrl;
  try {
    const req = createRequire(path.join(process.cwd(), 'package.json'));
    const pkgPath = req.resolve('tesseract.js/package.json');
    const workerScriptDir = path.join(path.dirname(pkgPath), 'src', 'worker-script');
    const workerIndex = path.join(workerScriptDir, 'index.js');
    const workerEntry = path.join(workerScriptDir, 'node', 'index.js');
    if (!fs.existsSync(workerEntry) || !fs.existsSync(workerIndex)) {
      cachedQuietWorkerUrl = null;
      return null;
    }
    const wrapperSource = [
      'import { createRequire } from "node:module";',
      `const NOISY = ${NOISY_TESSERACT_WASM_LOG_PATTERN.toString()};`,
      'const wrap = (orig) => (...args) => {',
      '  if (typeof args[0] === "string" && NOISY.test(args[0].trim())) return;',
      '  return orig(...args);',
      '};',
      'console.log = wrap(console.log.bind(console));',
      'console.error = wrap(console.error.bind(console));',
      `const req = createRequire(${JSON.stringify(workerEntry)});`,
      `const workerMod = req(${JSON.stringify(workerIndex)});`,
      'const origSetAdapter = workerMod.setAdapter;',
      'let pinnedCore = null;',
      'workerMod.setAdapter = (adapter) => {',
      '  const origGetCore = adapter.getCore;',
      '  adapter.getCore = async (lstmOnly, corePath, res) => {',
      '    if (lstmOnly === true && typeof corePath === "string" && corePath.length > 0) {',
      '      if (pinnedCore === null) {',
      '        res.progress({ status: "loading tesseract core", progress: 0 });',
      '        pinnedCore = req(corePath);',
      '        res.progress({ status: "loading tesseract core", progress: 1 });',
      '      }',
      '      return pinnedCore;',
      '    }',
      '    return origGetCore(lstmOnly === true ? 1 : lstmOnly, corePath, res);',
      '  };',
      '  return origSetAdapter(adapter);',
      '};',
      `req(${JSON.stringify(workerEntry)});`,
    ].join('\n');
    cachedQuietWorkerUrl = new URL(`data:text/javascript,${encodeURIComponent(wrapperSource)}`);
  } catch {
    cachedQuietWorkerUrl = null;
  }
  return cachedQuietWorkerUrl;
}

export type OcrRecognizeResult = Awaited<ReturnType<TesseractWorker['recognize']>>;
export type OcrRecognizeFn = TesseractWorker['recognize'];
/** Orientation and script detection; needs a worker started with the legacy engine and `osd` data. */
export type OcrDetectFn = TesseractWorker['detect'];
/** Recognizes with temporary parameter overrides; the job's own parameters are restored afterwards. */
export type OcrRecognizeWithFn = (
  overrides: Record<string, string>,
  ...args: Parameters<OcrRecognizeFn>
) => ReturnType<OcrRecognizeFn>;

/** The subset of a Tesseract worker the pool relies on. */
export interface OcrPooledWorker {
  setParameters(params: Record<string, string>): Promise<unknown>;
  recognize: OcrRecognizeFn;
  /** Present on real workers; a worker without it cannot run a detection job. */
  detect?: OcrDetectFn;
  terminate(): Promise<unknown>;
  /** The underlying thread, when available; it is ref'd only while a job runs. */
  worker?: { ref?: () => void; unref?: () => void };
}

/** Set by the worker's error handler; a failed worker is never handed out again. */
export interface OcrWorkerHealth {
  failed: boolean;
}

export interface OcrWorkerSpec {
  /** Tesseract language set, e.g. `eng` or `eng+deu`. */
  langs: string;
  langPath: string;
  gzip: boolean;
  engineMode: number;
  /** Part of the worker key and re-applied before every job; the only settings a job can change. */
  parameters: Record<string, string>;
}

export interface OcrWorkerPoolOptions {
  maxWorkersPerKey?: number;
  maxWorkersTotal?: number;
  idleTtlMs?: number;
  maxWaiters?: number;
  maxJobsPerWorker?: number;
  maxRssMb?: number;
  readRssMb?: () => number;
  jobTimeoutMs?: number;
  createTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

interface PoolEntry {
  key: string;
  worker: OcrPooledWorker;
  health: OcrWorkerHealth;
  jobs: number;
  busy: boolean;
  idleTimer: NodeJS.Timeout | null;
  abort: ((reason: Error) => void) | null;
  parametersReady?: boolean;
}

/** Workers are only shared between jobs that need the same data, engine mode and parameters. */
function keyFor(spec: OcrWorkerSpec): string {
  const parameters = Object.entries(spec.parameters).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([spec.langs, spec.langPath, spec.gzip, spec.engineMode, parameters]);
}

function unreadableData(lang: string): OcrEngineUnavailableError {
  return new OcrEngineUnavailableError(`OCR language data for '${lang}' is unreadable.`);
}

/**
 * tesseract.js neither rejects `createWorker` for broken language data nor stops its worker
 * thread, and the failed start later throws from the message handler. A traineddata file starts
 * with a component count and one 64-bit offset per component; a truncated file has offsets past
 * its end. Checking that first turns the common corruption into an error before any thread starts.
 */
function assertTraineddataIntact(spec: OcrWorkerSpec): void {
  if (spec.gzip) return;
  for (const lang of spec.langs.split(LANGUAGE_SEPARATOR)) {
    let header: Buffer;
    let size: number;
    const file = path.join(spec.langPath, `${lang}.traineddata`);
    try {
      const fd = fs.openSync(file, 'r');
      try {
        size = fs.fstatSync(fd).size;
        header = Buffer.alloc(TRAINEDDATA_HEADER_PROBE_BYTES);
        const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
        header = header.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      throw unreadableData(lang);
    }
    if (!isValidTraineddataHeader(header, size)) {
      throw unreadableData(lang);
    }
  }
}

/**
 * Bounded pool of Tesseract workers, one set per language configuration and parameter set.
 * Jobs only see a `recognize` function and cannot change worker settings. The spec's parameters
 * are part of the worker key and are re-applied before every job, so a job never runs with
 * parameters other than the ones it asked for. A worker that fails, times out or hangs is
 * terminated and replaced lazily.
 *
 * Latency: reuse only helps warm workers. A page that has to start a worker pays the full start
 * (about the same as before pooling, 1.0-1.08x); later pages on that worker are roughly 0.75x.
 */
interface QueuedWaiter {
  key: string;
  signal?: AbortSignal;
  wake: () => void;
}

export type OcrWorkerPoolLimits = Required<Omit<OcrWorkerPoolOptions, 'readRssMb'>>;

const defaultReadRssMb = (): number => process.memoryUsage().rss / (1024 * 1024);

export class OcrWorkerPool {
  readonly limits: OcrWorkerPoolLimits;
  private readonly readRssMb: () => number;
  private readonly entries = new Set<PoolEntry>();
  private readonly creating = new Map<string, number>();
  private readonly pendingStarts = new Set<(reason: Error) => void>();
  private waiters: QueuedWaiter[] = [];
  private closing = false;

  constructor(options: OcrWorkerPoolOptions = {}) {
    this.limits = {
      maxWorkersPerKey: options.maxWorkersPerKey ?? OCR_POOL_MAX_WORKERS_PER_KEY,
      maxWorkersTotal: options.maxWorkersTotal ?? defaultOcrPoolMaxWorkersTotal(),
      idleTtlMs: options.idleTtlMs ?? OCR_POOL_IDLE_TTL_MS,
      maxWaiters: options.maxWaiters ?? OCR_POOL_MAX_WAITERS,
      maxJobsPerWorker: options.maxJobsPerWorker ?? OCR_POOL_MAX_JOBS_PER_WORKER,
      maxRssMb: options.maxRssMb ?? resolveOcrPoolMaxRssMb(),
      jobTimeoutMs: options.jobTimeoutMs ?? OCR_POOL_JOB_TIMEOUT_MS,
      createTimeoutMs: options.createTimeoutMs ?? OCR_POOL_CREATE_TIMEOUT_MS,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? OCR_POOL_SHUTDOWN_TIMEOUT_MS,
    };
    this.readRssMb = options.readRssMb ?? defaultReadRssMb;
  }

  /** Live workers, including those still starting. */
  get size(): number {
    let starting = 0;
    for (const count of this.creating.values()) starting += count;
    return this.entries.size + starting;
  }

  /**
   * How many idle, healthy workers could take a job for `spec` this instant. Zero while jobs are queued or the pool
   * is closing, so a page that wants several workers never takes them from other requests.
   */
  idleWorkers(spec: OcrWorkerSpec): number {
    if (this.closing || this.waiters.length > 0) return 0;
    const key = keyFor(spec);
    let idle = 0;
    for (const entry of this.entries) {
      if (entry.key === key && !entry.busy && !entry.health.failed) idle++;
    }
    return idle;
  }

  /**
   * Starts workers for `spec` in the background until `count` of them exist (at most the per-set and pool limits),
   * and leaves them idle. A page cut into bands can only use workers that are already running: starting one costs
   * more than the band it would read. A start that fails is dropped; the next job that needs a worker starts its own
   * and reports the failure. Nothing is started while jobs are queued.
   */
  warm(spec: OcrWorkerSpec, count: number): void {
    if (this.closing || this.waiters.length > 0) return;
    const key = keyFor(spec);
    const missing = Math.min(count, this.limits.maxWorkersPerKey) - this.countFor(key);
    const room = this.limits.maxWorkersTotal - this.size;
    for (let started = 0; started < Math.min(missing, room); started++) {
      this.startEntry(key, spec).then(
        (entry) => this.registerIdle(entry),
        () => undefined
      );
    }
  }

  /**
   * Starts one worker. Overridable seam: tests wrap or replace it to count creations. A start
   * whose language data fails to load is reported through the error handler, so it fails here
   * instead of hanging.
   */
  async createWorker(spec: OcrWorkerSpec, health: OcrWorkerHealth): Promise<OcrPooledWorker> {
    assertTraineddataIntact(spec);
    const Tesseract = await import('tesseract.js');
    let failStart: (reason: Error) => void = () => undefined;
    const startFailed = new Promise<never>((_, reject) => {
      failStart = reject;
    });
    const quietWorkerUrl = resolveQuietTesseractWorkerUrl();
    const lstmCorePath = spec.engineMode === OCR_OEM_LSTM_ONLY ? await resolveLstmCorePath() : null;
    const workerOptions: Partial<Parameters<typeof Tesseract.createWorker>[2]> = {
      langPath: spec.langPath,
      cacheMethod: 'none',
      gzip: spec.gzip,
      // A worker failure already rejects the pending job; without a handler it is also rethrown
      // from the message listener as an uncaught exception. The pool retires the worker instead.
      errorHandler: () => {
        health.failed = true;
        failStart(new OcrEngineUnavailableError(`OCR worker for '${spec.langs}' failed to start.`));
      },
    };
    if (quietWorkerUrl) {
      Object.assign(workerOptions, { workerPath: quietWorkerUrl });
    }
    if (lstmCorePath) {
      Object.assign(workerOptions, { corePath: lstmCorePath });
    }
    const started = Tesseract.createWorker(spec.langs, spec.engineMode, workerOptions, TESSERACT_SILENT_CONFIG);
    const worker = await Promise.race([started, startFailed]);
    // Boundary cast: tesseract.js Worker typings differ across versions from the minimal OcrPooledWorker interface.
    return worker as unknown as OcrPooledWorker;
  }

  /**
   * Runs `job` on a worker for `spec`. When `signal` fires the job ends with the signal's reason: a job still waiting
   * for a worker gives up its place and never starts, and a running one is interrupted and its worker terminated and
   * replaced, since the engine cannot cancel a single reading.
   */
  async run<T>(
    spec: OcrWorkerSpec,
    job: (recognize: OcrRecognizeFn, recognizeWith: OcrRecognizeWithFn, detect: OcrDetectFn) => Promise<T>,
    signal?: AbortSignal,
    runOptions?: { skipRepeatedParameters?: boolean }
  ): Promise<T> {
    signal?.throwIfAborted();
    const entry = await this.acquire(spec, signal);
    if (signal?.aborted) {
      // The signal fired while the worker was being handed out; it is idle again for the next job.
      this.registerIdle(entry);
      throw signal.reason;
    }
    if (!this.entries.has(entry)) {
      // A shutdown retired the worker between hand-out and start.
      throw new OcrEngineUnavailableError('The OCR worker pool was shut down.');
    }
    let aborted: ((reason: Error) => void) | null = null;
    const interrupted = new Promise<never>((_, reject) => {
      aborted = reject;
    });
    entry.abort = aborted;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new OcrEngineUnavailableError(`OCR job exceeded ${this.limits.jobTimeoutMs} ms.`)),
        this.limits.jobTimeoutMs
      );
    });
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([
        this.execute(entry, spec, job, runOptions?.skipRepeatedParameters === true),
        interrupted,
        timedOut,
        cancelled,
      ]);
      this.release(entry);
      return outcome;
    } catch (err) {
      await this.discard(entry);
      throw err;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      entry.abort = null;
    }
  }

  /** Terminates every worker, fails queued, starting and running jobs, and leaves the pool reusable. */
  async shutdown(): Promise<void> {
    this.closing = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const shutdownError = new OcrEngineUnavailableError('The OCR worker pool was shut down.');
      this.wakeAll();
      // A start that finishes later is terminated by startEntry, so none is waited for.
      for (const abort of [...this.pendingStarts]) abort(shutdownError);
      const live = [...this.entries];
      for (const entry of live) entry.abort?.(shutdownError);
      const terminated = Promise.all(live.map((entry) => this.discard(entry)));
      const gaveUp = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.limits.shutdownTimeoutMs);
      });
      await Promise.race([terminated, gaveUp]);
    } finally {
      clearTimeout(timer);
      this.closing = false;
    }
  }

  private async execute<T>(
    entry: PoolEntry,
    spec: OcrWorkerSpec,
    job: (recognize: OcrRecognizeFn, recognizeWith: OcrRecognizeWithFn, detect: OcrDetectFn) => Promise<T>,
    skipRepeatedParameters = false
  ): Promise<T> {
    const { worker } = entry;
    // A job that outlives its run (the timeout, the abort signal or a shutdown ended the run and terminated the worker)
    // must not call the worker again: tesseract.js drops its thread handle on terminate, and a call then posts to null,
    // which surfaces as an unhandled rejection that fails the whole process.
    const live = (): void => {
      if (!this.entries.has(entry)) throw new OcrEngineUnavailableError('The OCR worker was terminated.');
    };
    live();
    if (!skipRepeatedParameters || !entry.parametersReady) {
      await worker.setParameters(spec.parameters);
      entry.parametersReady = true;
    }
    const recognizeWith: OcrRecognizeWithFn = async (overrides, image, options, output, jobId) => {
      live();
      entry.parametersReady = false;
      await worker.setParameters({ ...spec.parameters, ...overrides });
      try {
        live();
        return await worker.recognize(image, options, output, jobId);
      } finally {
        // Put the job's own parameters back whether or not the recognition worked, while the worker is still there.
        if (this.entries.has(entry)) {
          await worker.setParameters(spec.parameters).then(
            () => {
              entry.parametersReady = true;
            },
            () => undefined
          );
        }
      }
    };
    const detect: OcrDetectFn = (image, jobId) => {
      live();
      if (!worker.detect) throw new OcrEngineUnavailableError('This OCR worker cannot detect orientation.');
      return worker.detect(image, jobId);
    };
    return job(
      (image, options, output, jobId) => {
        live();
        return worker.recognize(image, options, output, jobId);
      },
      recognizeWith,
      detect
    );
  }

  private async acquire(spec: OcrWorkerSpec, signal?: AbortSignal): Promise<PoolEntry> {
    const key = keyFor(spec);
    let queued = false;
    let wokenByPool = false;
    for (;;) {
      if (signal?.aborted) {
        if (wokenByPool) this.wake();
        throw signal.reason;
      }
      if (this.closing) {
        throw new OcrEngineUnavailableError('The OCR worker pool is shutting down.');
      }
      const idle = this.takeIdle(key);
      if (idle) return idle;

      if (this.countFor(key) < this.limits.maxWorkersPerKey) {
        if (this.size >= this.limits.maxWorkersTotal) {
          const victim = this.findIdleOtherKey(key);
          if (victim) await this.discard(victim, false);
        }
        if (this.size < this.limits.maxWorkersTotal) {
          return this.startEntry(key, spec);
        }
      }

      if (!queued && this.waiters.length >= this.limits.maxWaiters) {
        throw new OcrEngineUnavailableError(
          `OCR is saturated: ${this.limits.maxWaiters} jobs are already waiting for a worker.`
        );
      }
      queued = true;
      wokenByPool = await new Promise<boolean>((resolve) => {
        const entry: QueuedWaiter = {
          key,
          signal,
          wake: () => {
            signal?.removeEventListener('abort', leave);
            resolve(true);
          },
        };
        const leave = (): void => {
          signal?.removeEventListener('abort', leave);
          const index = this.waiters.indexOf(entry);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve(false);
        };
        this.waiters.push(entry);
        signal?.addEventListener('abort', leave, { once: true });
      });
    }
  }

  private async startEntry(key: string, spec: OcrWorkerSpec): Promise<PoolEntry> {
    this.creating.set(key, (this.creating.get(key) ?? 0) + 1);
    const health: OcrWorkerHealth = { failed: false };
    let abort: (reason: Error) => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      abort = reject;
    });
    this.pendingStarts.add(abort);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new OcrEngineUnavailableError(`OCR worker did not start within ${this.limits.createTimeoutMs} ms.`)),
        this.limits.createTimeoutMs
      );
    });
    const started = this.createWorker(spec, health);
    let claimed = false;
    try {
      const worker = await Promise.race([started, aborted, timedOut]);
      const entry: PoolEntry = { key, worker, health, jobs: 0, busy: true, idleTimer: null, abort: null };
      if (this.closing) {
        await this.terminateQuietly(worker);
        throw new OcrEngineUnavailableError('The OCR worker pool is shutting down.');
      }
      this.entries.add(entry);
      entry.worker.worker?.ref?.();
      claimed = true;
      return entry;
    } catch (err) {
      // An abandoned start may still finish; its worker must not outlive the request.
      void started.then(
        (late) => this.terminateQuietly(late),
        () => undefined
      );
      throw err;
    } finally {
      clearTimeout(timer);
      this.pendingStarts.delete(abort);
      const remaining = (this.creating.get(key) ?? 1) - 1;
      if (remaining > 0) this.creating.set(key, remaining);
      else this.creating.delete(key);
      if (!claimed) this.wake();
    }
  }

  private takeIdle(key: string): PoolEntry | undefined {
    for (const entry of this.entries) {
      if (entry.key !== key || entry.busy) continue;
      if (entry.health.failed) {
        void this.discard(entry);
        continue;
      }
      this.clearIdleTimer(entry);
      entry.busy = true;
      entry.worker.worker?.ref?.();
      return entry;
    }
    return undefined;
  }

  private findIdleOtherKey(key: string): PoolEntry | undefined {
    for (const entry of this.entries) {
      if (entry.key !== key && !entry.busy) return entry;
    }
    return undefined;
  }

  private countFor(key: string): number {
    let count = this.creating.get(key) ?? 0;
    for (const entry of this.entries) {
      if (entry.key === key) count++;
    }
    return count;
  }

  /** Parks a healthy worker in the idle set without incrementing `jobs` or applying post-job RSS eviction. */
  private registerIdle(entry: PoolEntry): void {
    if (entry.health.failed || this.closing) {
      void this.discard(entry);
      return;
    }
    entry.busy = false;
    // An idle thread must not keep the process alive.
    entry.worker.worker?.unref?.();
    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => void this.discard(entry), this.limits.idleTtlMs);
    entry.idleTimer.unref();
    this.wake();
  }

  private release(entry: PoolEntry): void {
    entry.jobs++;
    const rssExceeded = this.limits.maxRssMb > 0 && this.readRssMb() >= this.limits.maxRssMb;
    if (entry.health.failed || entry.jobs >= this.limits.maxJobsPerWorker || rssExceeded || this.closing) {
      void this.discard(entry);
      return;
    }
    this.registerIdle(entry);
  }

  private async discard(entry: PoolEntry, wakeWaiter = true): Promise<void> {
    this.clearIdleTimer(entry);
    const known = this.entries.delete(entry);
    if (known) await this.terminateQuietly(entry.worker);
    if (wakeWaiter) this.wake();
  }

  private async terminateQuietly(worker: OcrPooledWorker): Promise<void> {
    try {
      await worker.terminate();
    } catch {
      // The worker is already gone; nothing else holds it.
    }
  }

  private clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private canServeKey(key: string): boolean {
    for (const entry of this.entries) {
      if (entry.key === key && !entry.busy && !entry.health.failed) return true;
    }
    if (this.countFor(key) >= this.limits.maxWorkersPerKey) return false;
    return this.size < this.limits.maxWorkersTotal || this.findIdleOtherKey(key) !== undefined;
  }

  private wakeAll(): void {
    const woken = this.waiters.splice(0);
    for (const waiter of woken) waiter.wake();
  }

  private wake(): void {
    if (this.closing) {
      this.wakeAll();
      return;
    }
    let idx = 0;
    while (idx < this.waiters.length) {
      const candidate = this.waiters[idx];
      if (candidate.signal?.aborted) {
        this.waiters.splice(idx, 1);
        candidate.wake();
        continue;
      }
      if (this.canServeKey(candidate.key)) {
        this.waiters.splice(idx, 1);
        candidate.wake();
        return;
      }
      idx++;
    }
  }
}

let sharedPool: OcrWorkerPool | null = null;

/** Process-wide pool used by `performOcr`. */
export function getSharedOcrWorkerPool(): OcrWorkerPool {
  sharedPool ??= new OcrWorkerPool();
  return sharedPool;
}

/** Terminates every pooled worker. Safe to call repeatedly; the pool restarts workers on demand. */
export async function shutdownSharedOcrWorkerPool(): Promise<void> {
  if (sharedPool) await sharedPool.shutdown();
}
