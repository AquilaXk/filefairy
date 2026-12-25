import { OFFICE_STAGE, sizedStageTimeoutMs, stageTimeoutMs } from '../lib/conversions/job-time';
import { ARCHIVE_SECURITY_LIMITS } from '../lib/conversions/archive';
import { CustomFontError, stageCustomFonts, type StagedCustomFonts } from '../lib/conversions/custom-fonts';
import { safeOutputStem } from '../lib/conversions/page-range';
import { runWithDirectoryGrowthWatch } from './directory-growth-watch';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createWorkerSandboxDir } from './sandbox';
import { readPersistedOutput } from './persisted-output';
import { assertRegularFileSync, stagedOutputPath } from '../lib/storage/temp-file';
import { readSandboxOutputIfPresent } from '../lib/security/sandbox-output';
import { findOfficeOutput, getMimeType, resolveOfficeInputContext } from './worker-output';
import {
  libreOfficeSandboxPipeScope,
  rethrowSandboxUnavailable,
  SandboxedExecutionOptions,
  SandboxedExecutionResult,
  SandboxedTimeoutError,
} from '../lib/security/process-sandbox';
import { launchSandboxedBinary } from '../lib/security/sandbox-launcher';
import { EngineUnavailableError } from '../lib/types';
import {
  ALLOWED_LIBREOFFICE_FILTERS,
  ALLOWED_LIBREOFFICE_FILTERS_BY_TARGET,
  assertAllowedLibreOfficeFilter,
  buildPdfExportFilterData,
} from '../lib/conversions/pdf-export-options';
import { readZipUncompressedTotalFromFile } from '../lib/conversions/archive-zip-tail';
import { officeInputFilterArgs } from '../lib/conversions/office/legacy-import-filter';
import { officeSuiteApplication, type OfficeSuiteApplication } from '../lib/conversions/office/office-suite-sources';
import { availableCpus, availableMemoryBytes } from '../lib/workers/available-cpus';
import { withCpuThreadBudget } from '../lib/workers/cpu-thread-budget';
import { writeOfficeProfile } from './libreoffice-profile';
import type { WorkerEngineOptions, WorkerConversionResult } from './engines';
import { createLogger } from '../lib/logger';

const log = createLogger('worker/libreoffice-pool');

export { ALLOWED_LIBREOFFICE_FILTERS, ALLOWED_LIBREOFFICE_FILTERS_BY_TARGET };

/** Engine name reported by the typed error when the pool cannot serve conversions. */
export const LIBREOFFICE_POOL_ENGINE_NAME = 'libreoffice-pool';

/**
 * Default upper bound for the one-time readiness probe. A cold profile plus a PDF export can take
 * several seconds on a slow CI host; anything beyond this means the UNO listener or the sandbox is
 * broken, and the pool must report that instead of letting every job wait for its full timeout.
 */
export const LIBREOFFICE_READINESS_TIMEOUT_MS = 30_000;

/** Environment variable that overrides the readiness probe budget (milliseconds). */
export const LIBREOFFICE_READINESS_TIMEOUT_ENV = 'LIBREOFFICE_POOL_READINESS_TIMEOUT_MS';

/** Bounds for the override; the maximum stays below the 45 s default job timeout. */
export const LIBREOFFICE_READINESS_TIMEOUT_MIN_MS = 5_000;
export const LIBREOFFICE_READINESS_TIMEOUT_MAX_MS = 40_000;

/** How long a failed readiness probe is remembered before the next job may probe again. */
export const LIBREOFFICE_READINESS_FAILURE_TTL_MS = 60_000;

/**
 * Elastic ceiling and per-slot memory budget on high-core hosts, with idle shutdown supervision for extra slots above `minWorkers`.
 */
export const LIBREOFFICE_POOL_MAX_WORKERS_CEILING = 12;
/** What a slot is sized for: the memory of a typical run, which decides how many slots a host fits (`defaultLibreOfficeMaxWorkers`). */
export const LIBREOFFICE_SLOT_MEMORY_BYTES = 1536 * 1024 * 1024;
/**
 * What one run of LibreOffice may hold, counted as the proportional set size of its process tree (entry 330 of `docs/policy-decisions.md`).
 * LibreOffice itself needs it: on the real-world corpus one `soffice.bin` holds nearly all of it (its resident, proportional and unique
 * sizes differ by under 4 %). Nine of the eleven office jobs that failed at 1,536 MB complete with 879 to 3,008 MB (`govdocs1-003052.pdf`
 * to PPT, `govdocs1-002608.pdf` to PPT), and `gd-739713.pdf` and `cc-0000888.pdf` to PPT grow past 4.4 GB until the kernel ends the run.
 * 3 GiB holds the nine (the largest with 2 % headroom) and four runs at it (the 4 jobs of the 14 GB worker container of
 * `docker-compose.prod.yml`) stay at 12 GB. A run over it is refused as an input over the limit (`withMemoryRefusal`).
 */
export const LIBREOFFICE_MEMORY_LIMIT_MB = 3328;
/** Wide virtual address space cap so LibreOffice UNO/JVM arenas do not abort while the RSS monitor enforces `LIBREOFFICE_MEMORY_LIMIT_MB`. */
export const LIBREOFFICE_ADDRESS_SPACE_BYTES = 16 * 1024 * 1024 * 1024;
export const LIBREOFFICE_MAX_FILE_SIZE = ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE;
/** What the suite writes next to the document and the output: lock files, thumbnails, the settings it writes back. */
const LIBREOFFICE_DISK_SLACK_BYTES = 64 * 1024 * 1024;
/**
 * What one run of LibreOffice may hold in its job directory at any moment (entry 377 of `docs/policy-decisions.md`). A filter does not write
 * its output to the output path directly: it builds the document in a temporary stream file under `TMPDIR` (`lu*.tmp`) and copies it to the
 * output path at the end, so the temporary file and the growing output are both there. Each is bounded by `LIBREOFFICE_MAX_FILE_SIZE`
 * (RLIMIT_FSIZE), so the directory holds the input and two files of that size at most. `gd-374166.doc` to RTF writes 363,085,505 bytes
 * of output and peaked at 717,662,526 bytes in the directory on the Linux test VM, past the 592,144,896 bytes that one file allowed.
 */
export function libreOfficeDiskBudgetBytes(inputBytes: number): number {
  return inputBytes + 2 * LIBREOFFICE_MAX_FILE_SIZE + LIBREOFFICE_DISK_SLACK_BYTES;
}
export const LIBREOFFICE_IDLE_SHUTDOWN_TIMEOUT_MS = 5 * 60_000;

export function defaultLibreOfficeMaxWorkers(
  cores: number = availableCpus(),
  memoryBytes: number = availableMemoryBytes()
): number {
  const memoryBound = Math.max(1, Math.floor(memoryBytes / LIBREOFFICE_SLOT_MEMORY_BYTES));
  return Math.max(1, Math.min(LIBREOFFICE_POOL_MAX_WORKERS_CEILING, cores, memoryBound));
}

const DECIMAL_INTEGER_REGEX = /^\d+$/;

/**
 * Resolves the readiness probe budget from the environment. A malformed or out-of-range override
 * fails closed with a typed error instead of silently using the default.
 */
export function resolveReadinessTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[LIBREOFFICE_READINESS_TIMEOUT_ENV];
  if (raw === undefined || raw === '') return LIBREOFFICE_READINESS_TIMEOUT_MS;
  const value = DECIMAL_INTEGER_REGEX.test(raw) ? Number(raw) : Number.NaN;
  if (
    !Number.isSafeInteger(value) ||
    value < LIBREOFFICE_READINESS_TIMEOUT_MIN_MS ||
    value > LIBREOFFICE_READINESS_TIMEOUT_MAX_MS
  ) {
    throw new EngineUnavailableError(
      LIBREOFFICE_POOL_ENGINE_NAME,
      `${LIBREOFFICE_READINESS_TIMEOUT_ENV} must be an integer between ${LIBREOFFICE_READINESS_TIMEOUT_MIN_MS} and ${LIBREOFFICE_READINESS_TIMEOUT_MAX_MS} milliseconds`
    );
  }
  return value;
}

const READINESS_PROBE_INPUT_NAME = 'probe.txt';
const READINESS_PROBE_OUTPUT_NAME = 'probe.pdf';
const READINESS_PROBE_TEXT = 'FileFairy LibreOffice pool readiness probe\n';
const PDF_MAGIC = '%PDF-';

export type WorkerLifecycleState = 'INITIALIZING' | 'READY' | 'BUSY' | 'RECYCLING' | 'DEAD';

export type SandboxedProcessRunner = (
  binaryPath: string,
  args: string[],
  options?: SandboxedExecutionOptions
) => Promise<SandboxedExecutionResult>;

/**
 * Default office runner: starts `soffice` via the small sandbox-launcher helper when ready (so multi-GB workers
 * do not pay or hit ENOMEM on a large parent fork()) and falls back to executeSandboxedBinary otherwise.
 * Office conversions write output files under `--outdir`, not stdout (`expectedOutputBytes: 0`).
 */
const defaultLibreOfficeExecutor: SandboxedProcessRunner = (binaryPath, args, options = {}) => {
  const { stdin, ...rest } = options;
  return launchSandboxedBinary(binaryPath, args, {
    ...rest,
    stdin: Buffer.isBuffer(stdin) ? stdin : undefined,
    expectedOutputBytes: 0,
  });
};

export interface LibreOfficeWorker {
  id: string;
  state: WorkerLifecycleState;
  userProfileDir: string;
  workDir: string;
  jobCount: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface LibreOfficePoolOptions {
  maxWorkers?: number;
  minWorkers?: number;
  maxJobsPerWorker?: number;
  acquireTimeoutMs?: number;
  /** Idle time (ms) after which extra READY slots above `minWorkers` are reclaimed (`0` disables). */
  idleShutdownTimeoutMs?: number;
  sofficePath?: string | null;
  enabled?: boolean;
  executor?: SandboxedProcessRunner;
  /**
   * Run a bounded end-to-end conversion once before the first job and throw EngineUnavailableError
   * when it fails. Defaults to true for the real sandboxed executor and false for injected runners.
   */
  readinessProbe?: boolean;
}

export interface LibreOfficePoolStats {
  totalWorkers: number;
  readyWorkers: number;
  busyWorkers: number;
  recyclingWorkers: number;
  deadWorkers: number;
  queueLength: number;
  totalJobsProcessed: number;
  maxJobsPerWorker?: number;
}

export class LibreOfficePoolTimeoutError extends Error {
  constructor(message = 'Timed out waiting for an available LibreOffice worker in the pool.') {
    super(message);
    this.name = 'LibreOfficePoolTimeoutError';
  }
}

const SAFE_ALPHANUMERIC_REGEX = /^[a-zA-Z0-9.-]{1,16}$/;

function validateFormat(format: string): string {
  const sanitized = format.trim().toLowerCase();
  if (!SAFE_ALPHANUMERIC_REGEX.test(sanitized)) {
    throw new Error(`Invalid format identifier: "${format}"`);
  }
  return sanitized;
}

/** The PDF export filter of each application of the office suite. */
const PDF_EXPORT_FILTER_OF_APPLICATION: Readonly<Record<OfficeSuiteApplication, string>> = {
  writer: 'writer_pdf_Export',
  calc: 'calc_pdf_Export',
  impress: 'impress_pdf_Export',
  draw: 'draw_pdf_Export',
};
/**
 * The writer's encoded text export in UTF-8, with LF line ends and no byte order mark: the filter options are the character
 * set, the line end, the font, the language and whether to write the mark (which the filter writes unless told not to,
 * while the in-process text engine never does).
 */
const LIBREOFFICE_UTF8_TEXT_FILTER = 'txt:Text (encoded):UTF8,LF,,,false';
/** Formats LibreOffice writes under another name: an OpenDocument drawing template is its `otg` export, and plain text its UTF-8 text export. */
const LIBREOFFICE_TARGET_NAMES: Readonly<Record<string, string>> = { odd: 'otg', txt: LIBREOFFICE_UTF8_TEXT_FILTER };

/** PDF export filter of the LibreOffice component that opens a source format (the word processor for a format no component is named for). */
function pdfExportFilterName(sourceFormat: string): string {
  return PDF_EXPORT_FILTER_OF_APPLICATION[officeSuiteApplication(sourceFormat) ?? 'writer'];
}

/** `PK\x03\x04`, the first four bytes of a ZIP package. */
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** The first `length` bytes of a file. */
function readFileHead(file: string, length: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(length);
    fs.readSync(fd, head, 0, length, 0);
    return head;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The size the office suite's work follows: the bytes of the file it reads (which a staged input may reach by a link), or, for a ZIP package
 * (docx, xlsx, pptx, odt), the bytes its entries declare when that is more, because a text package is a fraction of the XML the suite parses.
 */
export function officeInputBytes(inputPath: string): number {
  const file = fs.realpathSync(inputPath);
  const fileBytes = fs.statSync(file).size;
  if (fileBytes < ZIP_SIGNATURE.length || !readFileHead(file, ZIP_SIGNATURE.length).equals(ZIP_SIGNATURE)) return fileBytes;
  try {
    return Math.max(fileBytes, readZipUncompressedTotalFromFile(file, fileBytes));
  } catch {
    return fileBytes;
  }
}

/**
 * Resolves compliant LibreOffice --convert-to filter specification according to
 * source document domain and output parameters (PDF/A profiles, lossless compression).
 */
export function resolveLibreOfficeFilter(
  targetFormat: string,
  sourceFormat: string,
  options: WorkerEngineOptions = {}
): string {
  const tgt = targetFormat.toLowerCase();
  const src = sourceFormat.toLowerCase();

  if (options.libreOfficeFilter !== undefined && options.libreOfficeFilter !== '') {
    const validFilter = assertAllowedLibreOfficeFilter(tgt, options.libreOfficeFilter);
    return `${tgt}:${validFilter}`;
  }

  if (tgt === 'pdf') {
    return `${tgt}:${pdfExportFilterName(src)}:${JSON.stringify(buildPdfExportFilterData(options, options.pdfExportPageRange))}`;
  }

  return LIBREOFFICE_TARGET_NAMES[tgt] ?? tgt;
}

/**
 * The `-env:UserInstallation` argument of a run in the temporary directory `tempDir`, followed by the import filter of the declared source
 * format and generation (none for a format the suite detects itself), with the profile written first: the settings of every
 * run, and for a run that keeps embedded Excel objects that setting too (such a run is never a run of the pool, whose profiles other jobs share). The
 * run's temporary files go into the same directory (`TMPDIR`, where the run is started), which is removed with it, so a run that is killed
 * leaves nothing in the shared temporary directory.
 */
export function standaloneProfileArguments(tempDir: string, options: WorkerEngineOptions, sourceFormat: string, inputPath: string): string[] {
  writeOfficeProfile(`${tempDir}/user`, {
    keepEmbeddedExcelObjects: options.keepEmbeddedExcelObjects,
    allowFlatOdfEmbeddedObjects: options.allowFlatOdfEmbeddedObjects,
  });
  return [`-env:UserInstallation=file://${tempDir}/user`, ...officeInputFilterArgs(sourceFormat, inputPath, options.officeImportFilter)];
}

/**
 * Pool of pre-warmed LibreOffice worker slots. Each slot keeps its own user profile and work
 * directory; every job runs one short-lived sandboxed `soffice --convert-to` process in a slot.
 * Jobs wait in a FIFO queue, a slot is recycled every N jobs, and failures are fail-closed.
 */
export class LibreOfficePoolManager {
  private workers: LibreOfficeWorker[] = [];
  private queue: Array<{
    resolve: (worker: LibreOfficeWorker) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private maxWorkers: number;
  private minWorkers: number;
  private maxJobsPerWorker: number;
  private acquireTimeoutMs: number;
  private idleShutdownTimeoutMs: number;
  private sofficePath: string | null;
  private enabled: boolean;
  private executor: SandboxedProcessRunner;
  private readinessProbe: boolean;
  private readinessCheck: { sofficePath: string; promise: Promise<void>; failedAt: number | null } | null = null;
  private idleTimers = new Map<string, NodeJS.Timeout>();
  /**
   * The profile the readiness probe left after its conversion of a fixed text: initialised by the suite itself and never opened by a
   * job, so it holds nothing of any document. Every job starts from a copy of it (`resetProfile`).
   */
  private profileTemplate: { sofficePath: string; dir: string } | null = null;

  private isShuttingDown = false;
  private totalJobsProcessed = 0;
  private spawningWorkers = 0;

  constructor(options: LibreOfficePoolOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? defaultLibreOfficeMaxWorkers();
    this.minWorkers = options.minWorkers ?? Math.min(1, this.maxWorkers);
    this.maxJobsPerWorker = options.maxJobsPerWorker ?? 150;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 30000;
    this.idleShutdownTimeoutMs = options.idleShutdownTimeoutMs ?? LIBREOFFICE_IDLE_SHUTDOWN_TIMEOUT_MS;
    this.sofficePath = options.sofficePath ?? null;
    this.enabled = options.enabled ?? (this.sofficePath !== null);
    this.executor = options.executor ?? defaultLibreOfficeExecutor;
    this.readinessProbe = options.readinessProbe ?? this.usesDefaultExecutor();
  }

  private usesDefaultExecutor(): boolean {
    return this.executor === defaultLibreOfficeExecutor;
  }

  private clearIdleTimer(workerId: string): void {
    const timer = this.idleTimers.get(workerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.idleTimers.delete(workerId);
    }
  }

  private armIdleTimer(worker: LibreOfficeWorker): void {
    this.clearIdleTimer(worker.id);
    if (this.idleShutdownTimeoutMs <= 0 || this.isShuttingDown || this.workers.length <= this.minWorkers) {
      return;
    }
    const timer = setTimeout(() => {
      this.idleTimers.delete(worker.id);
      if (this.isShuttingDown || worker.state !== 'READY' || this.queue.length > 0 || this.workers.length <= this.minWorkers) {
        return;
      }
      const idx = this.workers.findIndex((candidate) => candidate.id === worker.id);
      if (idx !== -1) {
        this.workers.splice(idx, 1);
      }
      void this.destroyWorker(worker);
    }, this.idleShutdownTimeoutMs);
    timer.unref?.();
    this.idleTimers.set(worker.id, timer);
  }

  public isEnabled(): boolean {
    return this.enabled && !this.isShuttingDown;
  }

  public enable(): void {
    if (this.sofficePath) {
      this.enabled = true;
    }
  }

  public disable(): void {
    this.enabled = false;
  }

  public setSofficePath(path: string | null): void {
    if (path !== this.sofficePath) {
      this.readinessCheck = null;
      this.discardProfileTemplate();
    }
    this.sofficePath = path;
    this.enabled = path !== null;
  }

  /**
   * Initializes the pool by pre-warming the profiles of the minimum number of worker slots.
   */
  public async init(): Promise<void> {
    if (!this.enabled || this.isShuttingDown) return;

    while (
      !this.isShuttingDown &&
      this.workers.length + this.spawningWorkers < this.minWorkers &&
      this.workers.length + this.spawningWorkers < this.maxWorkers
    ) {
      this.spawningWorkers++;
      let spawnFailure: unknown;
      try {
        const worker = await this.createWorker();
        if (this.isShuttingDown) {
          await this.destroyWorker(worker);
          return;
        }
        this.workers.push(worker);
        if (this.queue.length > 0) {
          const next = this.queue.shift()!;
          clearTimeout(next.timer);
          worker.state = 'BUSY';
          next.resolve(worker);
        }
      } catch (err) {
        log.warn('[LibreOfficePoolManager] Warning: failed to pre-warm initial worker:', { error: err });
        spawnFailure = err;
        break;
      } finally {
        this.spawningWorkers--;
        if (spawnFailure !== undefined) {
          this.rejectQueuedWaitersOnSpawnFailure(spawnFailure);
        }
      }
    }
  }

  /**
   * Creates an isolated worker environment with pre-warmed user profile.
   */
  public async createWorker(): Promise<LibreOfficeWorker> {
    const id = `worker-${crypto.randomUUID().slice(0, 8)}`;
    const userProfileDir = createWorkerSandboxDir(`libreoffice_profile_${id}_`);
    const workDir = createWorkerSandboxDir(`libreoffice_work_${id}_`);
    // The profile every job of the slot shares holds the fixed settings from its first start (the pre-warm below).
    writeOfficeProfile(userProfileDir);

    const worker: LibreOfficeWorker = {
      id,
      state: 'INITIALIZING',
      userProfileDir,
      workDir,
      jobCount: 0,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };

    // Pre-warm user profile only when needed:
    // 1. Once a readiness-probe profileTemplate exists, convert() copies it into every slot.
    // 2. With the default executor and readinessProbe enabled, the first convert() runs the readiness probe
    //    to build profileTemplate and resetProfile() immediately deletes any pre-warmed slot profile, so
    //    spawning `--help` during init() is wasted work.
    const hasReusableProfileTemplate =
      this.profileTemplate !== null && this.profileTemplate.sofficePath === this.sofficePath;
    const willBeReplacedByReadinessProbe = this.readinessProbe && this.usesDefaultExecutor();
    if (
      !hasReusableProfileTemplate &&
      !willBeReplacedByReadinessProbe &&
      this.sofficePath &&
      (fs.existsSync(this.sofficePath) || !this.usesDefaultExecutor())
    ) {
      try {
        const warmArgs = [
          '--headless',
          '--norestore',
          '--nofirststartwizard',
          '--nologo',
          `-env:UserInstallation=file://${userProfileDir}`,
          '--help',
        ];

        const pipeScope = libreOfficeSandboxPipeScope(workDir, {
          usesDefaultExecutor: this.usesDefaultExecutor(),
        });
        await this.executor(
          this.sofficePath,
          warmArgs,
          {
            cwd: workDir,
            workDir,
            writeDirs: [userProfileDir],
            readDirs: pipeScope.readDirs,
            timeoutMs: 15000,
            memoryLimitMb: LIBREOFFICE_MEMORY_LIMIT_MB,
            maxFileSize: LIBREOFFICE_MAX_FILE_SIZE,
            rlimits: { asBytes: LIBREOFFICE_ADDRESS_SPACE_BYTES },
            env: { HOME: workDir, SAL_USE_VCLPLUGIN: 'svp', ...pipeScope.env },
            networkIsolated: true,
          }
        );
      } catch {
        // Fall through; profile directory was created
      }
    }

    worker.state = 'READY';
    return worker;
  }

  /**
   * Runs one bounded conversion with the exact one-shot arguments and sandbox the jobs use, so a
   * broken profile or sandbox namespace surfaces as a typed error right away. The outcome is shared per
   * soffice binary: success is kept, a failure is kept for LIBREOFFICE_READINESS_FAILURE_TTL_MS so
   * a broken pool does not make every job re-pay the probe budget, then the next job probes again.
   */
  private ensureReady(): Promise<void> {
    const sofficePath = this.sofficePath;
    if (!this.readinessProbe || !sofficePath) return Promise.resolve();
    const current = this.readinessCheck;
    if (current?.sofficePath === sofficePath) {
      const failureExpired =
        current.failedAt !== null && Date.now() - current.failedAt >= LIBREOFFICE_READINESS_FAILURE_TTL_MS;
      if (!failureExpired) {
        return current.promise;
      }
    }
    const promise = this.runReadinessProbe(sofficePath);
    const check = { sofficePath, promise, failedAt: null as number | null };
    this.readinessCheck = check;
    promise.catch(() => {
      check.failedAt = Date.now();
    });
    return promise;
  }

  /** Waits for a shared promise without tying it to one caller's abort signal. */
  private waitUnlessAborted(shared: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return shared;
    if (signal.aborted) {
      return Promise.reject(signal.reason || new Error('The operation was aborted'));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason || new Error('The operation was aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      shared.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  private async runReadinessProbe(sofficePath: string): Promise<void> {
    const timeoutMs = resolveReadinessTimeoutMs();
    const probeId = crypto.randomUUID().slice(0, 8);
    let profileDir: string | undefined;
    let workDir: string | undefined;

    try {
      profileDir = createWorkerSandboxDir(`libreoffice_probe_profile_${probeId}_`);
      workDir = createWorkerSandboxDir(`libreoffice_probe_work_${probeId}_`);
      writeOfficeProfile(profileDir);
      const inputPath = path.join(workDir, READINESS_PROBE_INPUT_NAME);
      const outputPath = path.join(workDir, READINESS_PROBE_OUTPUT_NAME);
      const args = [
        '--headless',
        '--norestore',
        '--nofirststartwizard',
        '--nologo',
        `-env:UserInstallation=file://${profileDir}`,
        '--convert-to',
        'pdf',
        '--outdir',
        workDir,
        inputPath,
      ];

      fs.writeFileSync(inputPath, READINESS_PROBE_TEXT);
      try {
        const pipeScope = libreOfficeSandboxPipeScope(workDir, {
          usesDefaultExecutor: this.usesDefaultExecutor(),
        });
        await this.executor(sofficePath, args, {
          cwd: workDir,
          workDir,
          writeDirs: [profileDir],
          readDirs: pipeScope.readDirs,
          timeoutMs,
          memoryLimitMb: LIBREOFFICE_MEMORY_LIMIT_MB,
          maxFileSize: LIBREOFFICE_MAX_FILE_SIZE,
          rlimits: { asBytes: LIBREOFFICE_ADDRESS_SPACE_BYTES },
          env: { HOME: workDir, SAL_USE_VCLPLUGIN: 'svp', ...pipeScope.env },
          networkIsolated: true,
        });
      } catch (err) {
        rethrowSandboxUnavailable(err);
        if (err instanceof SandboxedTimeoutError) {
          throw new EngineUnavailableError(
            LIBREOFFICE_POOL_ENGINE_NAME,
            `readiness probe did not finish within ${timeoutMs}ms`
          );
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw new EngineUnavailableError(LIBREOFFICE_POOL_ENGINE_NAME, `readiness probe failed: ${detail}`);
      }
      const produced = readSandboxOutputIfPresent(outputPath);
      if (produced?.subarray(0, PDF_MAGIC.length).toString('latin1') !== PDF_MAGIC) {
        throw new EngineUnavailableError(
          LIBREOFFICE_POOL_ENGINE_NAME,
          'readiness probe exited without producing a PDF document'
        );
      }
      this.discardProfileTemplate();
      this.profileTemplate = { sofficePath, dir: profileDir };
      profileDir = undefined;
    } finally {
      if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
      if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  private discardProfileTemplate(): void {
    if (this.profileTemplate !== null) fs.rmSync(this.profileTemplate.dir, { recursive: true, force: true });
    this.profileTemplate = null;
  }

  /**
   * Puts the profile of a slot back to what a first job finds: removed whole, then copied from the template (about 0.3 MB in 100 files, 0.6 ms
   * where a first start of the suite on an empty profile takes 0.07 to 0.35 s more), then the fixed settings. Jobs of different accounts share a
   * slot and its profile is a directory the suite may write to, so nothing one job left in it (a changed setting, a file, a link that
   * the host's next write would follow) reaches the next. `rmSync` unlinks a link and never follows it, and the copy keeps links as
   * links. A slot without a template (an injected runner, no probe) starts from the fixed settings alone.
   */
  private async resetProfile(profileDir: string): Promise<void> {
    await fs.promises.rm(profileDir, { recursive: true, force: true });
    const template = this.profileTemplate;
    if (template !== null && template.sofficePath === this.sofficePath) {
      const hasTemplate = await fs.promises.access(template.dir).then(() => true, () => false);
      if (hasTemplate) {
        // Synchronous on purpose: the template is about 100 files and 0.2 MB, `cpSync` copies it in 0.6 ms where `fs.promises.cp` takes 20 ms
        // (one round trip to the thread pool per file and per directory), and a job that waits for the copy has nothing else to run first.
        fs.cpSync(template.dir, profileDir, {
          recursive: true,
          dereference: false,
          verbatimSymlinks: true,
        });
      }
    }
    writeOfficeProfile(profileDir);
  }

  /**
   * Acquires a ready worker from the pool or enqueues FIFO request.
   */
  public async acquireWorker(timeoutMs = this.acquireTimeoutMs, signal?: AbortSignal): Promise<LibreOfficeWorker> {
    if (this.isShuttingDown) {
      throw new Error('LibreOfficePoolManager is shutting down.');
    }
    if (signal?.aborted) {
      throw signal.reason || new Error('The operation was aborted');
    }

    // 1. Look for already READY worker
    const readyWorker = this.workers.find((w) => w.state === 'READY');
    if (readyWorker) {
      this.clearIdleTimer(readyWorker.id);
      readyWorker.state = 'BUSY';
      readyWorker.lastUsedAt = Date.now();
      return readyWorker;
    }

    // 2. Spawn a new worker if under maxWorkers limit
    if (this.workers.length + this.spawningWorkers < this.maxWorkers) {
      this.spawningWorkers++;
      let spawnFailure: unknown;
      try {
        const newWorker = await this.createWorker();
        if (this.isShuttingDown) {
          await this.destroyWorker(newWorker);
          throw new Error('LibreOfficePoolManager has been shut down.');
        }
        newWorker.state = 'BUSY';
        this.workers.push(newWorker);
        return newWorker;
      } catch (err) {
        spawnFailure = err;
        throw err;
      } finally {
        this.spawningWorkers--;
        if (spawnFailure !== undefined && this.workers.length === 0 && this.spawningWorkers === 0) {
          this.rejectQueuedWaitersOnSpawnFailure(spawnFailure);
        }
      }
    }

    // 3. Enqueue FIFO request
    return new Promise<LibreOfficeWorker>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = setTimeout(() => {
        cleanup();
        const idx = this.queue.findIndex((q) => q.resolve === resolve);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        reject(new LibreOfficePoolTimeoutError());
      }, timeoutMs);

      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          cleanup();
          const idx = this.queue.findIndex((q) => q.resolve === resolve);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          reject(signal.reason || new Error('The operation was aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push({
        resolve: (w) => {
          cleanup();
          resolve(w);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });
    });
  }

  /**
   * Releases worker back to pool or recycles if limit reached / error occurred.
   */
  public async releaseWorker(worker: LibreOfficeWorker, hasError = false): Promise<void> {
    if (this.isShuttingDown) {
      await this.destroyWorker(worker);
      return;
    }

    worker.jobCount++;
    this.totalJobsProcessed++;

    const needsRecycle = hasError || worker.jobCount >= this.maxJobsPerWorker;
    if (needsRecycle) {
      await this.recycleWorker(worker);
      return;
    }

    worker.state = 'READY';
    worker.lastUsedAt = Date.now();

    // Dispatch next queued job if available
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      clearTimeout(next.timer);
      this.clearIdleTimer(worker.id);
      worker.state = 'BUSY';
      next.resolve(worker);
      return;
    }
    this.armIdleTimer(worker);
  }

  /**
   * Recycles a worker by safely cleaning up its resources and replacing it.
   */
  public async recycleWorker(worker: LibreOfficeWorker): Promise<void> {
    this.clearIdleTimer(worker.id);
    worker.state = 'RECYCLING';
    await this.destroyWorker(worker);

    // Remove from workers array
    const idx = this.workers.findIndex((w) => w.id === worker.id);
    if (idx !== -1) {
      this.workers.splice(idx, 1);
    }

    if (this.isShuttingDown) return;

    // Only spawn an immediate replacement when below minWorkers or when jobs are queued;
    // otherwise let demand scale back up organically under idle shutdown supervision.
    if (this.workers.length + this.spawningWorkers >= this.minWorkers && this.queue.length === 0) {
      return;
    }

    // Spawn a fresh replacement worker
    this.spawningWorkers++;
    let spawnFailure: unknown;
    try {
      const replacement = await this.createWorker();
      if (this.isShuttingDown) {
        await this.destroyWorker(replacement);
        return;
      }
      this.workers.push(replacement);

      if (this.queue.length > 0) {
        const next = this.queue.shift()!;
        clearTimeout(next.timer);
        replacement.state = 'BUSY';
        next.resolve(replacement);
      } else {
        this.armIdleTimer(replacement);
      }
    } catch (err) {
      log.warn('[LibreOfficePoolManager] Warning: failed to spawn replacement worker:', { error: err });
      spawnFailure = err;
    } finally {
      this.spawningWorkers--;
      if (spawnFailure !== undefined) {
        this.rejectQueuedWaitersOnSpawnFailure(spawnFailure);
      }
    }
  }

  private rejectQueuedWaitersOnSpawnFailure(err: unknown): void {
    const failure = err instanceof Error ? err : new Error(String(err));
    if (this.queue.length === 0) return;
    const drainAll = this.workers.length === 0 && this.spawningWorkers === 0;
    do {
      const next = this.queue.shift()!;
      clearTimeout(next.timer);
      next.reject(failure);
    } while (drainAll && this.queue.length > 0);
  }

  /**
   * Cleans up directories and marks worker DEAD.
   */
  private async destroyWorker(worker: LibreOfficeWorker): Promise<void> {
    this.clearIdleTimer(worker.id);
    worker.state = 'DEAD';
    try {
      await fs.promises.rm(worker.userProfileDir, { recursive: true, force: true });
    } catch { /* Best-effort temporary file/directory cleanup. */ }
    try {
      await fs.promises.rm(worker.workDir, { recursive: true, force: true });
    } catch { /* Best-effort temporary file/directory cleanup. */ }
  }

  private buildPersistedResult(
    tempOutputPath: string,
    targetFormat: string,
    baseName: string,
    startTime: number,
    input: Buffer | { outputPath?: string } | null | undefined,
    options: WorkerEngineOptions & { outputPath?: string }
  ): WorkerConversionResult {
    // Without a path from the caller the output goes where every other engine stages one: the staging folder, whose sweep
    // removes what no consumer took. A folder of its own under the system temp directory was never swept.
    const inputOutputPath = input && !Buffer.isBuffer(input) ? input.outputPath : undefined;
    const persistedPath = inputOutputPath || options?.outputPath || stagedOutputPath(targetFormat);
    assertRegularFileSync(tempOutputPath);
    try {
      fs.renameSync(tempOutputPath, persistedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'EACCES') {
        fs.copyFileSync(tempOutputPath, persistedPath);
      } else {
        throw err;
      }
    }

    const stat = fs.statSync(persistedPath);
    let cachedBuffer: Buffer | null = null;
    return {
      filePath: persistedPath,
      mimeType: getMimeType(targetFormat),
      filename: `${baseName}.${targetFormat}`,
      size: stat.size,
      engineUsed: 'native-soffice-pool',
      executionTimeMs: Date.now() - startTime,
      get buffer(): Buffer {
        cachedBuffer ??= readPersistedOutput(persistedPath, stat.size);
        return cachedBuffer;
      },
      set buffer(b: Buffer) {
        cachedBuffer = b;
      },
    };
  }

  /**
   * Runs one document conversion as a one-shot soffice process in a pre-warmed worker slot.
   */
  public async convert(
    input: Buffer | { inputPath?: string; outputPath?: string; inputBuffer?: Buffer },
    sourceFormat: string,
    targetFormat: string,
    options: WorkerEngineOptions = {},
    originalFilename = 'file'
  ): Promise<WorkerConversionResult | null> {
    const src = validateFormat(sourceFormat);
    const tgt = validateFormat(targetFormat);
    const filterSpec = resolveLibreOfficeFilter(tgt, src, options);

    if (options.signal?.aborted) {
      throw options.signal.reason || new Error('The operation was aborted');
    }

    if (!this.sofficePath || (!fs.existsSync(this.sofficePath) && this.usesDefaultExecutor())) {
      return null;
    }

    await this.waitUnlessAborted(this.ensureReady(), options.signal);

    const worker = await this.acquireWorker(stageTimeoutMs(options, this.acquireTimeoutMs), options.signal);
    let hasError = false;
    const startTime = Date.now();
    const baseName = safeOutputStem(originalFilename);
    const jobSubdir = path.join(worker.workDir, `job_${crypto.randomUUID().slice(0, 8)}`);
    let stagedFonts: StagedCustomFonts | null = null;

    try {
      await fs.promises.mkdir(jobSubdir, { recursive: true, mode: 0o700 });
      if (options.customFonts && options.customFonts.length > 0) {
        stagedFonts = await stageCustomFonts(options.customFonts, {
          cacheDir: path.join(jobSubdir, 'fc-cache'),
        });
      }
      const { inputPath } = resolveOfficeInputContext(input, src, jobSubdir);
      // The slot's profile is shared by its jobs, and the suite writes its settings back when it ends: it is made again before every job, so
      // what one job changed in the profile (or a macro or link setting a document managed to set) does not reach the next.
      await this.resetProfile(worker.userProfileDir);

      const inputBytes = officeInputBytes(inputPath);
      const timeout = sizedStageTimeoutMs(options, inputBytes, OFFICE_STAGE);
      const maxBuffer = Math.min(options.maxBufferBytes || 100 * 1024 * 1024, 500 * 1024 * 1024);

      const convertArgs = [
        '--headless',
        '--norestore',
        '--nofirststartwizard',
        '--nologo',
        `-env:UserInstallation=file://${worker.userProfileDir}`,
        ...officeInputFilterArgs(src, inputPath, options.officeImportFilter),
        '--convert-to',
        filterSpec,
        '--outdir',
        jobSubdir,
        inputPath,
      ];

      const diskBudgetBytes = libreOfficeDiskBudgetBytes(inputBytes);
      const pipeScope = libreOfficeSandboxPipeScope(jobSubdir, {
        usesDefaultExecutor: this.usesDefaultExecutor(),
      });
      await runWithDirectoryGrowthWatch(
        { root: jobSubdir, limits: { maxBytes: diskBudgetBytes, maxEntries: ARCHIVE_SECURITY_LIMITS.MAX_FILES }, label: 'LibreOffice', callerSignal: options.signal },
        (watchSignal) =>
          withCpuThreadBudget(1, () =>
            this.executor(
              this.sofficePath!,
              convertArgs,
              {
                cwd: jobSubdir,
                // The directory of this job alone, and the profile of the slot: the other jobs of the slot keep theirs.
                workDir: jobSubdir,
                writeDirs: [worker.userProfileDir],
                // The input of a file of the store is a link to it, which the ruleset reads through to the file.
                readDirs: [
                  fs.realpathSync(inputPath),
                  ...pipeScope.readDirs,
                  ...(stagedFonts ? [stagedFonts.fontsDir] : []),
                ],
                timeoutMs: timeout,
                maxBuffer,
                memoryLimitMb: LIBREOFFICE_MEMORY_LIMIT_MB,
                maxFileSize: LIBREOFFICE_MAX_FILE_SIZE,
                rlimits: { asBytes: LIBREOFFICE_ADDRESS_SPACE_BYTES },
                env: {
                  HOME: jobSubdir,
                  SAL_USE_VCLPLUGIN: 'svp',
                  ...pipeScope.env,
                  ...(stagedFonts ? { FONTCONFIG_FILE: stagedFonts.fontconfigFile } : {}),
                },
                networkIsolated: true,
                signal: watchSignal,
              }
            )
          )
      );

      const produced = findOfficeOutput(jobSubdir);
      if (produced === undefined) {
        hasError = true;
        throw new Error(
          `LibreOffice execution completed without producing expected output file for target format "${tgt}"`
        );
      }

      return this.buildPersistedResult(
        produced,
        tgt,
        baseName,
        startTime,
        input,
        options
      );
    } catch (err) {
      if (!(err instanceof CustomFontError)) {
        hasError = true;
      }
      throw err;
    } finally {
      await stagedFonts?.cleanup().catch(() => undefined);
      try {
        await fs.promises.rm(jobSubdir, { recursive: true, force: true });
      } catch { /* Best-effort temporary file/directory cleanup. */ }
      await this.releaseAfterRun(worker, hasError);
    }
  }

  /**
   * Gives the slot of a finished run back. A slot whose run failed is replaced after the run has answered: the replacement pre-warms the
   * suite (up to 15 s), and a run that ended at the job deadline has no time left to wait for that. The supervisor replaces the worker
   * asynchronously after the killed process exits.
   */
  private releaseAfterRun(worker: LibreOfficeWorker, hasError: boolean): Promise<void> {
    const released = this.releaseWorker(worker, hasError);
    if (!hasError) return released;
    released.catch((err: unknown) => log.warn('[LibreOfficePoolManager] Warning: failed to replace a worker after a failed run:', { error: err }));
    return Promise.resolve();
  }

  /**
   * Shuts down pool, cleans up all worker sandboxes, and rejects pending requests.
   */
  public async shutdown(): Promise<void> {
    this.isShuttingDown = true;
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();

    const queued = this.queue.splice(0, this.queue.length);
    for (const item of queued) {
      clearTimeout(item.timer);
    }

    this.discardProfileTemplate();
    // Destroy all workers before rejecting queued promises so callers awaiting shutdown() attach handlers in the same microtask turn.
    const destroyPromises = this.workers.map((w) => this.destroyWorker(w));
    await Promise.all(destroyPromises);
    this.workers = [];

    for (const item of queued) {
      item.reject(new Error('LibreOfficePoolManager has been shut down.'));
    }
  }

  /**
   * Introspects pool statistics for monitoring and health checking.
   */
  public getStats(): LibreOfficePoolStats {
    let ready = 0;
    let busy = 0;
    let recycling = 0;
    let dead = 0;

    for (const w of this.workers) {
      switch (w.state) {
        case 'READY':
          ready++;
          break;
        case 'BUSY':
          busy++;
          break;
        case 'RECYCLING':
          recycling++;
          break;
        case 'DEAD':
          dead++;
          break;
        default:
          break;
      }
    }

    return {
      totalWorkers: this.workers.length,
      readyWorkers: ready,
      busyWorkers: busy,
      recyclingWorkers: recycling,
      deadWorkers: dead,
      queueLength: this.queue.length,
      totalJobsProcessed: this.totalJobsProcessed,
      maxJobsPerWorker: this.maxJobsPerWorker,
    };
  }
}
