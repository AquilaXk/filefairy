import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigVar } from '../config';
import {
  getProcessRssMb,
  getSanitizedEnvironment,
  killProcessGroup,
  memoryWatchPid,
  resolveSandboxedCommand,
  rethrowSandboxUnavailable,
} from '../security/process-sandbox';
import { OcrEngineUnavailableError } from '../types';
import { availableCpus, availableMemoryBytes } from '../workers/available-cpus';
import { Semaphore } from '../workers/semaphore';
import type { DlaBlockType } from './dla-engine';
import { ocrQueue } from './ocr-cli';
import {
  ONNX_LAYOUT_CONFIG_FILE,
  ONNX_LAYOUT_DEFAULT_MODEL_DIR,
  ONNX_LAYOUT_MAX_DETECTIONS,
  ONNX_LAYOUT_MODEL_DIR_ENV,
  ONNX_LAYOUT_MODEL_FILE,
  ONNX_LAYOUT_PREPROCESSOR_FILE,
  prepareOnnxLayoutInput,
  type LearnedLayoutRegion,
  type OnnxLayoutPageInput,
  type OnnxLayoutPrepareOptions,
  type OnnxLayoutResult,
} from './ocr-layout-onnx';
import type { OnnxLayoutReply, OnnxLayoutRunRequest } from './ocr-layout-onnx-child';
import {
  onnxHelperPlan,
  onnxHelperReadScope,
  onnxHelperThreadLimit,
  onnxRuntimePresent,
  resolveOnnxChildEntry,
  type ChildEntry,
  type OnnxHelperPlan,
} from './ocr-onnx-helper';
import { encodeFrame, FrameReader } from './ocr-onnx-protocol';
import { createLogger } from '../logger';

const log = createLogger('conversions/ocr-layout-onnx-helper');

/**
 * Sandboxed helper pool for the optional learned OCR layout tier (`docling-layout-heron-onnx`,
 * policy decision 548). Disabled by default (`EASYCONVERT_OCR_LAYOUT_ONNX=off`); set to `auto`
 * after installing the pinned model with `scripts/install-onnx-layout-model.sh`.
 *
 * Isolates native `onnxruntime-node` inference inside `ocr-layout-onnx-child` via
 * `resolveSandboxedCommand` (network/user/PID namespaces, Landlock read scope, rlimits, RSS cap)
 * and re-validates every region returned by the child before DLA fusion consumes it.
 */

export const ONNX_LAYOUT_SWITCH_ENV = 'EASYCONVERT_OCR_LAYOUT_ONNX';
export const ONNX_LAYOUT_THREADS_ENV = 'EASYCONVERT_OCR_LAYOUT_ONNX_THREADS';

export type OnnxLayoutUnavailableReason =
  | 'switched-off'
  | 'models-missing'
  | 'runtime-missing'
  | 'helper-missing'
  | 'helper-not-starting';

export type OnnxLayoutFailureReason = 'helper-lost' | 'timeout' | 'memory' | 'rejected';

export class OnnxLayoutUnavailableError extends OcrEngineUnavailableError {
  constructor(
    readonly reason: OnnxLayoutUnavailableReason,
    message: string
  ) {
    super(message);
    this.name = 'OnnxLayoutUnavailableError';
  }
}

export class OnnxLayoutFailedError extends OcrEngineUnavailableError {
  constructor(
    readonly reason: OnnxLayoutFailureReason,
    message: string
  ) {
    super(message);
    this.name = 'OnnxLayoutFailedError';
  }
}

const CHILD_FILE = 'ocr-layout-onnx-child';
export const ONNX_LAYOUT_HELPER_RSS_LIMIT_MB = 1536;
export const ONNX_LAYOUT_HELPER_ADDRESS_SPACE_MB = 10_240;
export const ONNX_LAYOUT_PAGE_TIMEOUT_MS = 60_000;
export const ONNX_LAYOUT_HELPER_IDLE_TTL_MS = 60_000;
export const ONNX_LAYOUT_HELPER_MAX_PAGES = 50;
const CPU_SECONDS_PER_PAGE = 90;
const BOOT_TIMEOUT_MS = 45_000;
const RESTART_BACKOFF_MS = 30_000;
const MEMORY_POLL_MS = 200;
const STOP_GRACE_MS = 2000;
const MAX_QUEUED_PAGES = 32;
const MAX_HELPER_MESSAGE_CHARS = 300;
const MAX_STDERR_BYTES = 2048;
const MAX_LABEL_CHARS = 64;

const REQUIRED_MODEL_FILES = [
  ONNX_LAYOUT_MODEL_FILE,
  ONNX_LAYOUT_CONFIG_FILE,
  ONNX_LAYOUT_PREPROCESSOR_FILE,
] as const;

const VALID_BLOCK_TYPES: ReadonlySet<string> = new Set<DlaBlockType>([
  'header',
  'footer',
  'heading',
  'paragraph',
  'list_item',
  'table',
  'figure',
  'caption',
]);

export function onnxLayoutModelDirectory(): string {
  return readConfigVar(ONNX_LAYOUT_MODEL_DIR_ENV)?.trim() || ONNX_LAYOUT_DEFAULT_MODEL_DIR;
}

/** Opt-in gate: returns true only when `EASYCONVERT_OCR_LAYOUT_ONNX` is explicitly set to `auto`. */
export function onnxLayoutEnabled(): boolean {
  return readConfigVar(ONNX_LAYOUT_SWITCH_ENV) === 'auto';
}

export function resolveLayoutChildEntry(): ChildEntry | null {
  return resolveOnnxChildEntry(CHILD_FILE);
}

/** Reports why the learned layout tier cannot run here, or null when ready to spawn a helper. */
export function onnxLayoutUnavailableReason(
  modelDir: string = onnxLayoutModelDirectory()
): { reason: OnnxLayoutUnavailableReason; message: string } | null {
  if (!onnxLayoutEnabled()) {
    return { reason: 'switched-off', message: `The ONNX layout tier is switched off (${ONNX_LAYOUT_SWITCH_ENV}=off by default).` };
  }
  const missing = REQUIRED_MODEL_FILES.filter((name) => !fs.existsSync(path.join(modelDir, name)));
  if (missing.length > 0) {
    return { reason: 'models-missing', message: `The ONNX layout model files (${missing.join(', ')}) are not in '${modelDir}'.` };
  }
  if (!onnxRuntimePresent()) {
    return { reason: 'runtime-missing', message: "The ONNX layout tier needs the 'onnxruntime-node' package, which is not installed." };
  }
  if (!resolveLayoutChildEntry()) {
    return { reason: 'helper-missing', message: `The ONNX layout helper (${CHILD_FILE}.js) is not built; run "npm run build:ocr-layout-onnx-child".` };
  }
  return null;
}

class LayoutHelperEnded extends Error {}

function sanitizeHelperLine(text: string): string {
  return text.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_HELPER_MESSAGE_CHARS);
}

function parseLayoutReply(header: unknown): OnnxLayoutReply | null {
  if (typeof header !== 'object' || header === null || Array.isArray(header)) return null;
  const { type, id, kind, message, result } = header as Record<string, unknown>;
  if (type === 'ready') return { type: 'ready' };
  if (typeof id !== 'number' || !Number.isInteger(id)) return null;
  if (type === 'result') return { type: 'result', id, result: result as OnnxLayoutResult };
  if (type === 'error' && (kind === 'unavailable' || kind === 'failed') && typeof message === 'string') {
    return { type: 'error', id, kind, message: sanitizeHelperLine(message) };
  }
  return null;
}

interface LayoutWaiting {
  id: number;
  resolve(reply: OnnxLayoutReply): void;
  reject(error: unknown): void;
}

class OnnxLayoutHelper {
  private readonly process: ChildProcess;
  private readonly reader = new FrameReader<OnnxLayoutReply>(1024);
  private waiting: LayoutWaiting | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private memoryTimer: NodeJS.Timeout | null = null;
  private readonly levelsAboveProgram: number;
  private nextId = 1;
  private stderr: Buffer = Buffer.alloc(0);
  pages = 0;
  ended = false;
  busy = false;
  private bootWaiters: Array<(ready: boolean) => void> = [];
  private ready = false;
  onEnd: () => void = () => undefined;

  private readonly scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-onnx-layout-'));

  constructor(entry: ChildEntry, modelDir: string, threads: number) {
    const cpuSeconds = ONNX_LAYOUT_HELPER_MAX_PAGES * CPU_SECONDS_PER_PAGE * threads;
    const scope = onnxHelperReadScope(entry, modelDir);
    let command: ReturnType<typeof resolveSandboxedCommand>;
    try {
      command = resolveSandboxedCommand(entry.binary, [...entry.args, '--', `--models=${modelDir}`, `--threads=${threads}`], {
        networkIsolated: true,
        rlimits: {
          asBytes: ONNX_LAYOUT_HELPER_ADDRESS_SPACE_MB * 1024 * 1024,
          cpuSeconds,
          fsizeBytes: 1024 * 1024,
          coreBytes: 0,
        },
        workDir: this.scratch,
        readDirs: scope.readDirs,
      });
    } catch (error) {
      fs.rmSync(this.scratch, { recursive: true, force: true });
      throw error;
    }
    this.levelsAboveProgram = command.levelsAboveProgram;
    this.process = spawn(command.binary, command.args, {
      cwd: this.scratch,
      env: getSanitizedEnvironment(scope.env, true, this.scratch),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });
    this.process.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderr.length < MAX_STDERR_BYTES) this.stderr = Buffer.concat([this.stderr, chunk]).subarray(0, MAX_STDERR_BYTES);
    });
    this.process.stdin?.on('error', () => undefined);
    this.process.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
    this.process.once('exit', () => this.end(new LayoutHelperEnded('the ONNX layout helper ended')));
    this.process.once('error', () => this.end(new LayoutHelperEnded('the ONNX layout helper could not be started')));
    const boot = setTimeout(() => this.kill(new LayoutHelperEnded('the ONNX layout helper did not become ready in time')), BOOT_TIMEOUT_MS);
    boot.unref();
    this.bootWaiters.push(() => clearTimeout(boot));
  }

  get stderrText(): string {
    return sanitizeHelperLine(this.stderr.toString('utf8'));
  }

  get isReady(): boolean {
    return this.ready;
  }

  private setStreamRef(keepAlive: boolean): void {
    if (keepAlive) this.process.ref();
    else this.process.unref();
    for (const stream of [this.process.stdout, this.process.stdin, this.process.stderr] as readonly unknown[]) {
      if (typeof stream !== 'object' || stream === null) continue;
      const handle = stream as { ref?: () => void; unref?: () => void };
      if (keepAlive) handle.ref?.();
      else handle.unref?.();
    }
  }

  whenReady(signal?: AbortSignal): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    if (this.ended) return Promise.resolve(false);
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('The operation was aborted'));
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = (): void => reject(signal?.reason ?? new Error('The operation was aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.bootWaiters.push((ready) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(ready);
      });
    });
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.reader.push(chunk);
    } catch {
      this.kill(new LayoutHelperEnded('the ONNX layout helper sent a malformed frame'));
      return;
    }
    for (const frame of frames) {
      const header = parseLayoutReply(frame.header);
      if (!header) {
        this.kill(new LayoutHelperEnded('the ONNX layout helper sent an invalid reply'));
        return;
      }
      if (header.type === 'ready') {
        if (this.ready) {
          this.kill(new LayoutHelperEnded('the ONNX layout helper sent ready twice'));
          return;
        }
        this.ready = true;
        const waiters = this.bootWaiters;
        this.bootWaiters = [];
        for (const wake of waiters) wake(true);
        if (!this.busy) this.armIdle();
      } else if (this.waiting && header.id === this.waiting.id) {
        const waiting = this.waiting;
        this.waiting = null;
        waiting.resolve(header);
      } else {
        this.kill(new LayoutHelperEnded('the ONNX layout helper answered an unknown request id'));
      }
    }
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.kill(new LayoutHelperEnded('the ONNX layout helper was idle')), ONNX_LAYOUT_HELPER_IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  async detect(
    input: OnnxLayoutPageInput,
    options: { scoreThreshold?: number; iouThreshold?: number; timeoutMs: number; signal?: AbortSignal }
  ): Promise<OnnxLayoutReply> {
    if (this.ended) throw new OnnxLayoutFailedError('helper-lost', 'The ONNX layout helper ended before the page was sent.');
    this.busy = true;
    this.setStreamRef(true);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const id = this.nextId++;
    const request: OnnxLayoutRunRequest = {
      type: 'run',
      id,
      width: input.width,
      height: input.height,
      inputWidth: input.inputWidth,
      inputHeight: input.inputHeight,
      scoreThreshold: options.scoreThreshold,
      iouThreshold: options.iouThreshold,
    };
    const payload = Buffer.from(input.rgb.buffer, input.rgb.byteOffset, input.rgb.byteLength);
    let onAbort: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      options.signal?.throwIfAborted();
      return await new Promise<OnnxLayoutReply>((resolve, reject) => {
        this.waiting = { id, resolve, reject };
        timer = setTimeout(() => {
          this.kill(new OnnxLayoutFailedError('timeout', `The ONNX layout helper did not finish within ${options.timeoutMs} ms.`));
        }, options.timeoutMs);
        onAbort = () => this.kill(options.signal?.reason ?? new Error('The operation was aborted'));
        options.signal?.addEventListener('abort', onAbort, { once: true });
        this.memoryTimer = setInterval(() => {
          const pid = this.process.pid;
          if (!pid) return;
          const rssMb = getProcessRssMb(memoryWatchPid(pid, this.levelsAboveProgram));
          if (rssMb !== null && rssMb > ONNX_LAYOUT_HELPER_RSS_LIMIT_MB) {
            this.kill(new OnnxLayoutFailedError('memory', `The ONNX layout helper exceeded ${ONNX_LAYOUT_HELPER_RSS_LIMIT_MB} MB.`));
          }
        }, MEMORY_POLL_MS);
        for (const part of encodeFrame(request, payload)) this.process.stdin?.write(part);
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      if (this.memoryTimer) clearInterval(this.memoryTimer);
      this.memoryTimer = null;
      this.waiting = null;
      this.busy = false;
      this.pages++;
      if (!this.ended) {
        this.armIdle();
        this.setStreamRef(false);
      }
    }
  }

  private end(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    fs.rmSync(this.scratch, { recursive: true, force: true });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.memoryTimer) clearInterval(this.memoryTimer);
    const waiters = this.bootWaiters;
    this.bootWaiters = [];
    for (const wake of waiters) wake(false);
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error instanceof LayoutHelperEnded ? new OnnxLayoutFailedError('helper-lost', `${error.message}.`) : error);
    this.onEnd();
  }

  kill(error: Error): void {
    this.end(error);
    killProcessGroup(this.process.pid, 'SIGKILL');
    try {
      this.process.kill('SIGKILL');
    } catch {
      // already exited
    }
  }

  stop(): void {
    this.end(new LayoutHelperEnded('the ONNX layout helper was stopped'));
    try {
      this.process.stdin?.end();
    } catch {
      // already closed
    }
    const stopped = this.process;
    setTimeout(() => {
      if (stopped.exitCode === null && stopped.signalCode === null) killProcessGroup(stopped.pid, 'SIGKILL');
    }, STOP_GRACE_MS).unref();
  }
}

export interface OnnxLayoutPoolOptions {
  plan?: OnnxHelperPlan;
  modelDir?: string;
  entry?: ChildEntry;
  maxPagesPerHelper?: number;
  pageTimeoutMs?: number;
}

export class OnnxLayoutPool {
  private readonly helpers = new Set<OnnxLayoutHelper>();
  private readonly slots: Semaphore;
  private readonly plan: OnnxHelperPlan;
  private retryAfter = 0;

  constructor(private readonly options: OnnxLayoutPoolOptions = {}) {
    const configuredThreads = readConfigVar(ONNX_LAYOUT_THREADS_ENV);
    this.plan =
      options.plan ??
      onnxHelperPlan(
        availableCpus(),
        availableMemoryBytes(),
        configuredThreads === undefined ? undefined : onnxHelperThreadLimit(String(configuredThreads))
      );
    this.slots = new Semaphore(this.plan.helpers, ocrQueue(MAX_QUEUED_PAGES, 'ONNX layout pages'));
  }

  get size(): number {
    return this.helpers.size;
  }

  private modelDir(): string {
    return this.options.modelDir ?? onnxLayoutModelDirectory();
  }

  private async waitForReadyHelper(helper: OnnxLayoutHelper, signal?: AbortSignal): Promise<OnnxLayoutHelper> {
    let ready: boolean;
    try {
      ready = await helper.whenReady(signal);
    } catch (error) {
      helper.busy = false;
      throw error;
    }
    if (!ready) {
      this.retryAfter = Date.now() + RESTART_BACKOFF_MS;
      const said = helper.stderrText;
      throw new OnnxLayoutUnavailableError(
        'helper-not-starting',
        `The ONNX layout helper exited before ready${said ? `: ${said}` : ''}.`
      );
    }
    return helper;
  }

  private async acquire(signal?: AbortSignal): Promise<OnnxLayoutHelper> {
    const maxPages = this.options.maxPagesPerHelper ?? ONNX_LAYOUT_HELPER_MAX_PAGES;
    for (const helper of this.helpers) {
      if (!helper.busy && !helper.ended && helper.pages >= maxPages) helper.stop();
    }
    for (const helper of this.helpers) {
      if (helper.busy || helper.ended) continue;
      helper.busy = true;
      return helper.isReady ? helper : this.waitForReadyHelper(helper, signal);
    }
    if (Date.now() < this.retryAfter) {
      throw new OnnxLayoutUnavailableError('helper-not-starting', 'The ONNX layout helper failed to start recently; backing off.');
    }
    const entry = this.options.entry ?? resolveLayoutChildEntry();
    if (!entry) throw new OnnxLayoutUnavailableError('helper-missing', `The ONNX layout helper (${CHILD_FILE}.js) is not built.`);
    const helper = new OnnxLayoutHelper(entry, this.modelDir(), this.plan.threads);
    helper.busy = true;
    this.helpers.add(helper);
    helper.onEnd = () => this.helpers.delete(helper);
    return this.waitForReadyHelper(helper, signal);
  }

  async detect(
    input: OnnxLayoutPageInput,
    options: { scoreThreshold?: number; iouThreshold?: number; signal?: AbortSignal } = {}
  ): Promise<OnnxLayoutResult> {
    return this.slots.run(async () => {
      options.signal?.throwIfAborted();
      const helper = await this.acquire(options.signal);
      const reply = await helper.detect(input, {
        scoreThreshold: options.scoreThreshold,
        iouThreshold: options.iouThreshold,
        timeoutMs: this.options.pageTimeoutMs ?? ONNX_LAYOUT_PAGE_TIMEOUT_MS,
        signal: options.signal,
      });
      if (reply.type === 'error') {
        if (reply.kind === 'unavailable') {
          throw new OnnxLayoutUnavailableError('helper-not-starting', `The ONNX layout helper could not run: ${reply.message}`);
        }
        throw new OnnxLayoutFailedError('rejected', `The ONNX layout helper rejected the page: ${reply.message}`);
      }
      if (reply.type !== 'result') throw new OnnxLayoutFailedError('helper-lost', 'The ONNX layout helper sent an unexpected reply.');
      return checkedLayoutResult(reply.result, input.width, input.height);
    }, options.signal);
  }

  shutdown(): void {
    for (const helper of [...this.helpers]) helper.stop();
    this.helpers.clear();
  }
}

let sharedLayoutPool: OnnxLayoutPool | null = null;

export function getSharedOnnxLayoutPool(): OnnxLayoutPool {
  sharedLayoutPool ??= new OnnxLayoutPool();
  return sharedLayoutPool;
}

/** Stops all shared ONNX layout helper processes; call during worker shutdown. */
export function shutdownOnnxLayoutHelpers(): void {
  sharedLayoutPool?.shutdown();
  sharedLayoutPool = null;
}

function rejectReply(reason: string): never {
  throw new OnnxLayoutFailedError('rejected', `The ONNX layout helper returned an invalid result (${reason}).`);
}

function checkFinite(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) rejectReply(what);
  return value;
}

/** Rebuilds and strictly validates a layout reply returned by the sandboxed child process. */
export function checkedLayoutResult(raw: unknown, width: number, height: number): OnnxLayoutResult {
  const obj = raw as { regions?: unknown } | null;
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.regions)) rejectReply('missing regions');
  if (obj.regions.length > ONNX_LAYOUT_MAX_DETECTIONS) rejectReply('too many regions');

  const regions: LearnedLayoutRegion[] = obj.regions.map((entry: unknown) => {
    const item = entry as Partial<LearnedLayoutRegion> | null;
    if (!item || typeof item !== 'object') rejectReply('a region');
    if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > MAX_LABEL_CHARS) rejectReply('a label');
    if (typeof item.blockType !== 'string' || !VALID_BLOCK_TYPES.has(item.blockType)) rejectReply('a block type');
    const score = checkFinite(item.score, 'a score');
    if (score < 0 || score > 1) rejectReply('score out of range');
    const rawBox = item.bbox as Partial<LearnedLayoutRegion['bbox']> | null;
    if (!rawBox || typeof rawBox !== 'object') rejectReply('a box');
    const x = checkFinite(rawBox.x, 'box.x');
    const y = checkFinite(rawBox.y, 'box.y');
    const w = checkFinite(rawBox.width, 'box.width');
    const h = checkFinite(rawBox.height, 'box.height');
    if (x < 0 || y < 0 || w < 0 || h < 0 || x + w > width + 1 || y + h > height + 1) rejectReply('box outside page');
    return {
      label: item.label.trim(),
      blockType: item.blockType as DlaBlockType,
      score,
      bbox: { x, y, width: w, height: h },
    };
  });

  return { width, height, regions };
}

export interface OnnxLayoutPageOptions extends OnnxLayoutPrepareOptions {
  scoreThreshold?: number;
  iouThreshold?: number;
  signal?: AbortSignal;
}

/** Detects semantic document layout regions for one encoded image through the sandboxed helper pool. */
export async function detectPageLayoutWithOnnxHelper(
  imageBuffer: Buffer,
  options: OnnxLayoutPageOptions = {},
  pool: OnnxLayoutPool = getSharedOnnxLayoutPool()
): Promise<OnnxLayoutResult> {
  const modelDir = options.modelDir ?? onnxLayoutModelDirectory();
  const unavailable = onnxLayoutUnavailableReason(modelDir);
  if (unavailable) throw new OnnxLayoutUnavailableError(unavailable.reason, unavailable.message);
  const input = await prepareOnnxLayoutInput(imageBuffer, { ...options, modelDir });
  options.signal?.throwIfAborted();
  return pool.detect(input, options);
}

const LAYOUT_ERROR_LOG_WINDOW_MS = 60_000;
const LAYOUT_ERROR_LOG_MAX_PER_WINDOW = 5;
const LAYOUT_ERROR_LOG_MAX_CHARS = 200;
const PATH_REDACT_PATTERN = /(?:[A-Za-z]:\\|\/)[^\s:'",;)\]]+/g;

let layoutErrorWindowStartMs = 0;
let layoutErrorWindowCount = 0;

function redactLayoutErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = raw.replace(PATH_REDACT_PATTERN, '<path>').replace(/\s+/g, ' ').trim();
  return redacted.length > LAYOUT_ERROR_LOG_MAX_CHARS
    ? `${redacted.slice(0, LAYOUT_ERROR_LOG_MAX_CHARS)}...`
    : redacted;
}

function layoutErrorReason(error: unknown): string {
  if (error instanceof OnnxLayoutUnavailableError || error instanceof OnnxLayoutFailedError) {
    return error.reason;
  }
  return error instanceof Error ? error.name : 'unknown';
}

function logLayoutHelperFallback(error: unknown): void {
  const now = Date.now();
  if (now - layoutErrorWindowStartMs >= LAYOUT_ERROR_LOG_WINDOW_MS) {
    layoutErrorWindowStartMs = now;
    layoutErrorWindowCount = 0;
  }
  layoutErrorWindowCount++;
  if (layoutErrorWindowCount > LAYOUT_ERROR_LOG_MAX_PER_WINDOW) return;
  log.warn(`[ocr-layout-onnx] layout probe failed (${layoutErrorReason(error)}): ${redactLayoutErrorMessage(error)}`);
}

/** Resets rate-limit state for layout helper warning logs (for tests). */
export function resetOnnxLayoutErrorLogLimiter(): void {
  layoutErrorWindowStartMs = 0;
  layoutErrorWindowCount = 0;
}

/**
 * Best-effort learned layout probe for the OCR/DLA pipeline: returns `null` when switched off (default),
 * unavailable, or when a helper fails on a page. Logs failures rate-limited with paths redacted.
 * Never swallows `SandboxUnavailableError` or abort errors.
 */
export async function tryDetectPageLayoutWithOnnx(
  imageBuffer: Buffer,
  options: OnnxLayoutPageOptions = {},
  pool: OnnxLayoutPool = getSharedOnnxLayoutPool()
): Promise<LearnedLayoutRegion[] | null> {
  if (!onnxLayoutEnabled()) return null;
  try {
    const result = await detectPageLayoutWithOnnxHelper(imageBuffer, options, pool);
    return result.regions;
  } catch (error) {
    rethrowSandboxUnavailable(error);
    if (options.signal?.aborted) throw error;
    logLayoutHelperFallback(error);
    return null;
  }
}
