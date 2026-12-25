import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { readConfigVar } from '../config';
import {
  getProcessRssMb,
  getSanitizedEnvironment,
  killProcessGroup,
  memoryWatchPid,
  resolveSandboxedCommand,
} from '../security/process-sandbox';
import { ConversionFailedError } from '../types';
import { availableCpus } from '../workers/available-cpus';
import { olderThanSource } from '../workers/compiled-worker';
import { Semaphore } from '../workers/semaphore';
import {
  checkedMetadataReply,
  checkedOutputInfo,
  encodeSharpFrame,
  executeSharpOperationInProcess,
  sanitizeHelperMessage,
  SharpFrameReader,
  type SharpInputOptions,
  type SharpMetadataResult,
  type SharpOutputInfo,
  type SharpSandboxReply,
  type SharpSandboxRequest,
  type SharpTranscodeSpec,
} from './sharp-sandbox-protocol';

export type {
  SharpInputOptions,
  SharpMetadataResult,
  SharpOutputInfo,
  SharpResizeSpec,
  SharpTargetFormat,
  SharpTranscodeSpec,
} from './sharp-sandbox-protocol';

/**
 * Sandboxed child-process runner for untrusted `sharp` (libvips) metadata and decode/transcode operations.
 *
 * Reuses `resolveSandboxedCommand` (user/net/PID namespaces + Landlock read confinement + rlimits) and
 * `getSanitizedEnvironment()` with `MALLOC_ARENA_MAX=2` so native image parsers never share address space
 * or secrets with the worker process. Enforces an RSS watchdog, max-jobs-per-helper recycling, idle TTL
 * eviction, and hard per-job timeouts.
 *
 * Gated via `SANDBOX_SHARP_HELPER` (`auto` | `on` | `off`):
 * - `off`: always executes `sharp` in-process.
 * - `on`: runs untrusted `sharp` calls in the sandboxed child process.
 * - `auto` (default): isolates on Linux production containers when the compiled bundle exists, and falls
 *   back cleanly to in-process `sharp` in tests and non-Linux development environments.
 */

export const SHARP_SANDBOX_ENV = 'SANDBOX_SHARP_HELPER';
const CHILD_FILE = 'sharp-sandbox-child';
const TSX_REGISTER_SPECIFIER = ['tsx', 'cjs', 'api'].join('/');

const CHILD_HEAP_MB = 192;
export const SHARP_HELPER_RSS_LIMIT_MB = 1024;
export const SHARP_HELPER_ADDRESS_SPACE_MB = 4096;
export const SHARP_HELPER_MAX_JOBS = 100;
export const SHARP_HELPER_TIMEOUT_MS = 60_000;
export const SHARP_HELPER_IDLE_TTL_MS = 60_000;
const BOOT_TIMEOUT_MS = 15_000;
const CPU_SECONDS_PER_JOB = 60;
const MEMORY_POLL_MS = 200;
const STOP_GRACE_MS = 2000;
const RESTART_BACKOFF_MS = 15_000;
const MAX_STDERR_BYTES = 2048;
const MAX_CONCURRENT_HELPERS = 4;

export type SharpSandboxMode = 'sandbox' | 'in-process';
export type SharpSandboxFailureReason = 'helper-lost' | 'timeout' | 'memory' | 'rejected' | 'unavailable';

export class SharpSandboxFailedError extends ConversionFailedError {
  constructor(
    readonly reason: SharpSandboxFailureReason,
    message: string
  ) {
    super(message);
    this.name = 'SharpSandboxFailedError';
  }
}

export interface SharpChildEntry {
  binary: string;
  args: string[];
  compiled: boolean;
  readDirs?: readonly string[];
  env?: Readonly<Record<string, string>>;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function matchesEntryKind(targetPath: string, kind: 'file' | 'dir'): boolean {
  try {
    const stat = fs.statSync(targetPath);
    return kind === 'file' ? stat.isFile() : stat.isDirectory();
  } catch {
    return false;
  }
}

function findUpwards(starts: readonly string[], targetName: string, kind: 'file' | 'dir'): string | null {
  const visited = new Set<string>();
  const tmpRoot = path.resolve(os.tmpdir());
  for (const start of starts) {
    let dir = path.resolve(start);
    for (;;) {
      if (visited.has(dir)) break;
      visited.add(dir);
      const fsRoot = path.parse(dir).root;
      if (dir === fsRoot || dir === tmpRoot) break;
      const candidate = path.join(dir, targetName);
      if (matchesEntryKind(candidate, kind)) return safeRealpath(candidate);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function dedupePaths(paths: readonly string[]): string[] {
  return [...new Set(paths)];
}

function resolveWorkspacePaths(starts: readonly string[]): {
  nodeModules: string | null;
  packageJson: string | null;
  tsconfigJson: string | null;
} {
  const searchStarts = [...starts, __dirname, process.cwd()];
  return {
    nodeModules: findUpwards(searchStarts, 'node_modules', 'dir'),
    packageJson: findUpwards(searchStarts, 'package.json', 'file'),
    tsconfigJson: findUpwards(searchStarts, 'tsconfig.json', 'file'),
  };
}

let cachedEntry: SharpChildEntry | null | undefined;

export function resetSharpChildEntryCache(): void {
  cachedEntry = undefined;
}

/** Resolves the compiled `dist/sharp-sandbox-child.js` bundle, or falls back to source via `tsx` when present. */
export function resolveSharpChildEntry(): SharpChildEntry | null {
  if (cachedEntry !== undefined) return cachedEntry;
  const heap = `--max-old-space-size=${CHILD_HEAP_MB}`;
  const compiled = [
    path.join(__dirname, `${CHILD_FILE}.js`),
    path.join(process.cwd(), 'dist', `${CHILD_FILE}.js`),
  ].find((candidate) => fs.existsSync(candidate));
  const source = [
    path.join(__dirname, `${CHILD_FILE}.ts`),
    path.join(process.cwd(), 'src', 'lib', 'conversions', `${CHILD_FILE}.ts`),
  ].find((candidate) => fs.existsSync(candidate));

  let tsxApi: string | null = null;
  try {
    tsxApi = createRequire(path.join(process.cwd(), 'package.json')).resolve(TSX_REGISTER_SPECIFIER);
  } catch {
    tsxApi = null;
  }

  let resolved: SharpChildEntry | null = null;
  if (compiled && !(tsxApi && olderThanSource(compiled, source))) {
    const realCompiled = safeRealpath(compiled);
    const runtime = resolveWorkspacePaths([path.dirname(realCompiled)]);
    resolved = {
      binary: process.execPath,
      args: [heap, compiled],
      compiled: true,
      readDirs: dedupePaths([
        realCompiled,
        ...(runtime.nodeModules ? [runtime.nodeModules] : []),
        ...(runtime.packageJson ? [runtime.packageJson] : []),
      ]),
      env: runtime.nodeModules ? { NODE_PATH: runtime.nodeModules } : {},
    };
  } else if (source && tsxApi) {
    const realSource = safeRealpath(source);
    const realTsxApi = safeRealpath(tsxApi);
    const srcRoot = path.dirname(path.dirname(path.dirname(realSource)));
    const workspacePackagesRoot = path.join(path.dirname(srcRoot), 'packages');
    const runtime = resolveWorkspacePaths([path.dirname(realSource)]);
    resolved = {
      binary: process.execPath,
      args: [heap, '-e', `require(${JSON.stringify(tsxApi)}).register(); require(${JSON.stringify(source)});`],
      compiled: false,
      readDirs: dedupePaths([
        fs.existsSync(srcRoot) ? srcRoot : path.dirname(realSource),
        ...(matchesEntryKind(workspacePackagesRoot, 'dir') ? [safeRealpath(workspacePackagesRoot)] : []),
        ...(runtime.tsconfigJson ? [runtime.tsconfigJson] : []),
        ...(runtime.nodeModules ? [runtime.nodeModules] : []),
        realTsxApi,
        ...(runtime.packageJson ? [runtime.packageJson] : []),
      ]),
      env: runtime.nodeModules ? { NODE_PATH: runtime.nodeModules } : {},
    };
  }
  cachedEntry = resolved;
  return resolved;
}

export function hasCompiledSharpSandboxBundle(): boolean {
  const entry = resolveSharpChildEntry();
  return entry?.compiled === true;
}

/**
 * Decides whether untrusted `sharp` operations run in a sandboxed child process or in-process.
 * Explicit `on`/`off` always wins; `auto` (default) enables child isolation on Linux production
 * containers with a compiled bundle, while safely falling back in-process in tests and local dev.
 */
export function resolveSharpSandboxMode(options?: {
  envValue?: string;
  platform?: NodeJS.Platform;
  nodeEnv?: string;
  hasCompiledBundle?: boolean;
}): SharpSandboxMode {
  const raw = (options?.envValue ?? readConfigVar(SHARP_SANDBOX_ENV) ?? 'auto').trim().toLowerCase();
  if (raw === 'off') return 'in-process';
  if (raw === 'on') return 'sandbox';
  const platform = options?.platform ?? process.platform;
  const nodeEnv = options?.nodeEnv ?? (readConfigVar('NODE_ENV') || 'development');
  const compiled = options?.hasCompiledBundle ?? hasCompiledSharpSandboxBundle();
  return platform === 'linux' && nodeEnv === 'production' && compiled ? 'sandbox' : 'in-process';
}

/** Builds the secret-free child environment with `MALLOC_ARENA_MAX=2` to bound native allocator arenas. */
export function buildSharpSandboxEnvironment(
  extraEnv: Readonly<Record<string, string>> = {},
  scratchDir?: string
): NodeJS.ProcessEnv {
  return getSanitizedEnvironment(
    {
      MALLOC_ARENA_MAX: '2',
      ...extraEnv,
    },
    true,
    scratchDir
  );
}

class HelperEnded extends Error {}

interface WaitingJob {
  id: number;
  resolve: (result: { header: SharpSandboxReply; payload: Buffer }) => void;
  reject: (err: unknown) => void;
}

interface SharpHelperRuntimeDeps {
  rssLimitMb: number;
  maxJobsPerHelper: number;
  idleTtlMs: number;
  memoryPollMs: number;
  bootTimeoutMs: number;
  getRssMb: (pid: number) => number | null;
  resolveCommand: typeof resolveSandboxedCommand;
}

function parseReplyHeader(raw: unknown): SharpSandboxReply | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'ready') return { type: 'ready' };
  if (typeof obj.id !== 'number' || !Number.isInteger(obj.id)) return null;
  if (obj.type === 'metadata') {
    const metadata = checkedMetadataReply(obj.metadata);
    return metadata ? { type: 'metadata', id: obj.id, metadata } : null;
  }
  if (obj.type === 'buffer') {
    return { type: 'buffer', id: obj.id, info: obj.info as SharpOutputInfo };
  }
  if (obj.type === 'error' && (obj.kind === 'invalid-input' || obj.kind === 'failed') && typeof obj.message === 'string') {
    return { type: 'error', id: obj.id, kind: obj.kind, message: sanitizeHelperMessage(obj.message) };
  }
  return null;
}

class SharpHelperProcess {
  private readonly child: ChildProcess;
  private readonly reader = new SharpFrameReader<SharpSandboxReply>();
  private readonly scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-sharp-helper-'));
  private readonly levelsAboveProgram: number;
  private waiting: WaitingJob | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private memoryTimer: NodeJS.Timeout | null = null;
  private bootWaiters: Array<(ready: boolean) => void> = [];
  private stderr = Buffer.alloc(0);
  private nextId = 1;
  private ready = false;
  jobs = 0;
  busy = false;
  ended = false;
  onEnd: () => void = () => undefined;

  constructor(
    entry: SharpChildEntry,
    private readonly deps: SharpHelperRuntimeDeps
  ) {
    const cpuSeconds = Math.max(60, deps.maxJobsPerHelper * CPU_SECONDS_PER_JOB);
    let command: ReturnType<typeof resolveSandboxedCommand>;
    try {
      command = deps.resolveCommand(entry.binary, [...entry.args], {
        networkIsolated: true,
        rlimits: {
          asBytes: SHARP_HELPER_ADDRESS_SPACE_MB * 1024 * 1024,
          cpuSeconds,
          fsizeBytes: 1024 * 1024,
          coreBytes: 0,
        },
        workDir: this.scratch,
        readDirs: entry.readDirs ? [...entry.readDirs] : [],
      });
    } catch (err) {
      fs.rmSync(this.scratch, { recursive: true, force: true });
      throw err;
    }

    this.levelsAboveProgram = command.levelsAboveProgram;
    this.child = spawn(command.binary, command.args, {
      cwd: this.scratch,
      env: buildSharpSandboxEnvironment(entry.env ?? {}, this.scratch),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderr.length < MAX_STDERR_BYTES) {
        this.stderr = Buffer.concat([this.stderr, chunk]).subarray(0, MAX_STDERR_BYTES);
      }
    });
    this.child.stdin?.on('error', () => undefined);
    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.once('exit', () => this.finish(new HelperEnded('the sharp sandbox helper exited unexpectedly')));
    this.child.once('error', () => this.finish(new HelperEnded('the sharp sandbox helper failed to spawn')));

    const boot = setTimeout(
      () => this.kill(new HelperEnded('the sharp sandbox helper did not become ready in time')),
      deps.bootTimeoutMs
    );
    boot.unref();
    this.bootWaiters.push(() => clearTimeout(boot));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get stderrText(): string {
    return sanitizeHelperMessage(this.stderr.toString('utf8'));
  }

  private setHandlesReferenced(referenced: boolean): void {
    const handles: Array<{ ref?: () => void; unref?: () => void } | null | undefined> = [
      this.child,
      this.child.stdin as unknown as { ref?: () => void; unref?: () => void },
      this.child.stdout as unknown as { ref?: () => void; unref?: () => void },
      this.child.stderr as unknown as { ref?: () => void; unref?: () => void },
    ];
    for (const handle of handles) {
      if (referenced) handle?.ref?.();
      else handle?.unref?.();
    }
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.deps.idleTtlMs <= 0) return;
    this.idleTimer = setTimeout(
      () => this.stop(),
      this.deps.idleTtlMs
    );
    this.idleTimer.unref();
  }

  whenReady(signal?: AbortSignal): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    if (this.ended) return Promise.resolve(false);
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('The operation was aborted'));
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = (): void => reject(signal?.reason ?? new Error('The operation was aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.bootWaiters.push((isReady) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(isReady);
      });
    });
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.reader.push(chunk);
    } catch {
      this.kill(new HelperEnded('the sharp sandbox helper emitted an invalid protocol frame'));
      return;
    }
    for (const frame of frames) {
      const header = parseReplyHeader(frame.header);
      if (!header) {
        this.kill(new HelperEnded('the sharp sandbox helper emitted a malformed reply header'));
        return;
      }
      if (header.type === 'ready') {
        if (this.ready) {
          this.kill(new HelperEnded('the sharp sandbox helper signaled ready twice'));
          return;
        }
        this.ready = true;
        const waiters = this.bootWaiters;
        this.bootWaiters = [];
        for (const wake of waiters) wake(true);
        if (!this.busy) {
          this.armIdle();
          this.setHandlesReferenced(false);
        }
      } else if (this.waiting && header.id === this.waiting.id) {
        const waiting = this.waiting;
        this.waiting = null;
        waiting.resolve({ header, payload: frame.payload });
      } else {
        this.kill(new HelperEnded('the sharp sandbox helper replied to an unknown request id'));
        return;
      }
    }
  }

  checkRssLimit(): boolean {
    const pid = this.child.pid;
    if (!pid) return true;
    const rssMb = this.deps.getRssMb(memoryWatchPid(pid, this.levelsAboveProgram));
    if (rssMb !== null && rssMb > this.deps.rssLimitMb) {
      this.kill(new SharpSandboxFailedError('memory', `The sharp sandbox helper exceeded ${this.deps.rssLimitMb} MB RSS.`));
      return false;
    }
    return true;
  }

  async run(
    requestFactory: (id: number) => SharpSandboxRequest,
    payload: Buffer,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ header: SharpSandboxReply; payload: Buffer }> {
    if (this.ended) {
      throw new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper ended before running the request.');
    }
    this.busy = true;
    this.setHandlesReferenced(true);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const id = this.nextId++;
    const request = requestFactory(id);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    try {
      signal?.throwIfAborted();
      if (!this.checkRssLimit()) {
        throw new SharpSandboxFailedError('memory', `The sharp sandbox helper exceeded ${this.deps.rssLimitMb} MB RSS.`);
      }
      return await new Promise<{ header: SharpSandboxReply; payload: Buffer }>((resolve, reject) => {
        this.waiting = { id, resolve, reject };
        timer = setTimeout(() => {
          this.kill(new SharpSandboxFailedError('timeout', `The sharp sandbox helper timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
        onAbort = () => this.kill(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        this.memoryTimer = setInterval(() => {
          this.checkRssLimit();
        }, this.deps.memoryPollMs);
        this.memoryTimer.unref();

        const stdin = this.child.stdin;
        if (!stdin) {
          this.kill(new HelperEnded('the sharp sandbox helper stdin is unavailable'));
          return;
        }
        stdin.cork();
        for (const part of encodeSharpFrame(request, payload)) {
          stdin.write(part);
        }
        stdin.uncork();
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (this.memoryTimer) {
        clearInterval(this.memoryTimer);
        this.memoryTimer = null;
      }
      this.waiting = null;
      this.busy = false;
      this.jobs++;
      if (!this.ended) {
        this.armIdle();
        this.setHandlesReferenced(false);
      }
    }
  }

  private finish(error: Error): void {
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
    waiting?.reject(error instanceof HelperEnded ? new SharpSandboxFailedError('helper-lost', `${error.message}.`) : error);
    this.onEnd();
  }

  kill(error: Error): void {
    this.finish(error);
    killProcessGroup(this.child.pid, 'SIGKILL');
    try {
      this.child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }

  stop(): void {
    this.finish(new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper was stopped.'));
    try {
      this.child.stdin?.end();
    } catch {
      // already closed
    }
    const stopped = this.child;
    setTimeout(() => {
      if (stopped.exitCode === null && stopped.signalCode === null) {
        killProcessGroup(stopped.pid, 'SIGKILL');
      }
    }, STOP_GRACE_MS).unref();
  }
}

export interface SharpSandboxPoolOptions {
  maxHelpers?: number;
  maxJobsPerHelper?: number;
  rssLimitMb?: number;
  timeoutMs?: number;
  idleTtlMs?: number;
  memoryPollMs?: number;
  bootTimeoutMs?: number;
  entry?: SharpChildEntry | null;
  getRssMb?: (pid: number) => number | null;
  resolveCommand?: typeof resolveSandboxedCommand;
}

export interface SharpSandboxCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SharpSandboxPoolStats {
  activeHelpers: number;
  totalJobs: number;
  recycledCount: number;
  lastHelperPid: number | undefined;
}

export class SharpSandboxPool {
  private readonly helpers = new Set<SharpHelperProcess>();
  private readonly slots: Semaphore;
  private readonly deps: SharpHelperRuntimeDeps;
  private readonly timeoutMs: number;
  private readonly customEntry?: SharpChildEntry | null;
  private closed = false;
  private retryAfter = 0;
  private totalJobs = 0;
  private recycledCount = 0;
  private lastHelperPid: number | undefined;

  constructor(options: SharpSandboxPoolOptions = {}) {
    const maxHelpers = options.maxHelpers ?? Math.max(1, Math.min(MAX_CONCURRENT_HELPERS, Math.floor(availableCpus() / 2)));
    this.slots = new Semaphore(maxHelpers);
    this.timeoutMs = options.timeoutMs ?? SHARP_HELPER_TIMEOUT_MS;
    this.customEntry = options.entry;
    this.deps = {
      rssLimitMb: options.rssLimitMb ?? SHARP_HELPER_RSS_LIMIT_MB,
      maxJobsPerHelper: options.maxJobsPerHelper ?? SHARP_HELPER_MAX_JOBS,
      idleTtlMs: options.idleTtlMs ?? SHARP_HELPER_IDLE_TTL_MS,
      memoryPollMs: options.memoryPollMs ?? MEMORY_POLL_MS,
      bootTimeoutMs: options.bootTimeoutMs ?? BOOT_TIMEOUT_MS,
      getRssMb: options.getRssMb ?? getProcessRssMb,
      resolveCommand: options.resolveCommand ?? resolveSandboxedCommand,
    };
  }

  getStats(): SharpSandboxPoolStats {
    return {
      activeHelpers: this.helpers.size,
      totalJobs: this.totalJobs,
      recycledCount: this.recycledCount,
      lastHelperPid: this.lastHelperPid,
    };
  }

  private async acquire(signal?: AbortSignal): Promise<SharpHelperProcess> {
    if (this.closed) {
      throw new SharpSandboxFailedError('unavailable', 'The sharp sandbox pool was shut down.');
    }
    for (const helper of [...this.helpers]) {
      if (!helper.busy && !helper.ended && helper.jobs >= this.deps.maxJobsPerHelper) {
        this.recycledCount++;
        helper.stop();
      }
    }
    for (const helper of this.helpers) {
      if (!helper.busy && !helper.ended && helper.isReady) {
        helper.busy = true;
        return helper;
      }
    }
    if (Date.now() < this.retryAfter) {
      throw new SharpSandboxFailedError('unavailable', 'The sharp sandbox helper failed to start recently.');
    }
    const entry = this.customEntry !== undefined ? this.customEntry : resolveSharpChildEntry();
    if (!entry) {
      throw new SharpSandboxFailedError('unavailable', `The sharp sandbox helper (${CHILD_FILE}.js) is not available.`);
    }
    const helper = new SharpHelperProcess(entry, this.deps);
    helper.busy = true;
    this.helpers.add(helper);
    helper.onEnd = () => this.helpers.delete(helper);

    const ready = await helper.whenReady(signal);
    if (this.closed) {
      helper.stop();
      throw new SharpSandboxFailedError('unavailable', 'The sharp sandbox pool was shut down.');
    }
    if (!ready) {
      this.retryAfter = Date.now() + RESTART_BACKOFF_MS;
      const said = helper.stderrText;
      throw new SharpSandboxFailedError(
        'unavailable',
        `The sharp sandbox helper ended before becoming ready${said ? `: ${said}` : ''}.`
      );
    }
    return helper;
  }

  private async execute(
    requestFactory: (id: number) => SharpSandboxRequest,
    inputBuffer: Buffer,
    callOptions?: SharpSandboxCallOptions
  ): Promise<{ header: SharpSandboxReply; payload: Buffer }> {
    if (this.closed) {
      throw new SharpSandboxFailedError('unavailable', 'The sharp sandbox pool was shut down.');
    }
    return this.slots.run(async () => {
      callOptions?.signal?.throwIfAborted();
      const helper = await this.acquire(callOptions?.signal);
      this.lastHelperPid = helper.pid;
      const timeoutMs = callOptions?.timeoutMs ?? this.timeoutMs;
      const result = await helper.run(requestFactory, inputBuffer, timeoutMs, callOptions?.signal);
      this.totalJobs++;
      if (!helper.ended && helper.jobs >= this.deps.maxJobsPerHelper) {
        this.recycledCount++;
        helper.stop();
      }
      return result;
    }, callOptions?.signal);
  }

  async metadata(
    inputBuffer: Buffer,
    inputOptions?: SharpInputOptions,
    callOptions?: SharpSandboxCallOptions
  ): Promise<SharpMetadataResult> {
    const { header } = await this.execute(
      (id) => ({ type: 'metadata', id, inputOptions }),
      inputBuffer,
      callOptions
    );
    if (header.type === 'error') {
      throw new SharpSandboxFailedError('rejected', `Image metadata decode failed: ${header.message}`);
    }
    if (header.type !== 'metadata') {
      throw new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper returned an unexpected reply.');
    }
    return header.metadata;
  }

  async decodeRaw(
    inputBuffer: Buffer,
    options?: { inputOptions?: SharpInputOptions; ensureAlpha?: boolean; toSrgb?: boolean } & SharpSandboxCallOptions
  ): Promise<{ data: Buffer; info: SharpOutputInfo }> {
    const { header, payload } = await this.execute(
      (id) => ({
        type: 'decodeRaw',
        id,
        inputOptions: options?.inputOptions,
        ensureAlpha: options?.ensureAlpha,
        toSrgb: options?.toSrgb,
      }),
      inputBuffer,
      options
    );
    if (header.type === 'error') {
      throw new SharpSandboxFailedError('rejected', `Image raw decode failed: ${header.message}`);
    }
    if (header.type !== 'buffer') {
      throw new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper returned an unexpected reply.');
    }
    const info = checkedOutputInfo(header.info, payload.length);
    if (!info) {
      throw new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper returned malformed output metadata.');
    }
    return { data: payload, info };
  }

  async transcode(
    inputBuffer: Buffer,
    transcode: SharpTranscodeSpec,
    inputOptions?: SharpInputOptions,
    callOptions?: SharpSandboxCallOptions
  ): Promise<{ data: Buffer; info: SharpOutputInfo }> {
    const { header, payload } = await this.execute(
      (id) => ({ type: 'transcode', id, inputOptions, transcode }),
      inputBuffer,
      callOptions
    );
    if (header.type === 'error') {
      throw new SharpSandboxFailedError('rejected', `Image transcode failed: ${header.message}`);
    }
    if (header.type !== 'buffer') {
      throw new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper returned an unexpected reply.');
    }
    const info = checkedOutputInfo(header.info, payload.length);
    if (!info) {
      throw new SharpSandboxFailedError('helper-lost', 'The sharp sandbox helper returned malformed output metadata.');
    }
    return { data: payload, info };
  }

  shutdown(): void {
    this.closed = true;
    for (const helper of [...this.helpers]) {
      helper.stop();
    }
    this.helpers.clear();
  }
}

let sharedPool: SharpSandboxPool | null = null;

export function getSharedSharpSandboxPool(): SharpSandboxPool {
  sharedPool ??= new SharpSandboxPool();
  return sharedPool;
}

export function shutdownSharpSandboxHelpers(): void {
  sharedPool?.shutdown();
  sharedPool = null;
}

/** Reads untrusted image metadata via the sandboxed helper when enabled, falling back cleanly in-process otherwise. */
export async function sandboxedSharpMetadata(
  inputBuffer: Buffer,
  inputOptions?: SharpInputOptions,
  callOptions?: SharpSandboxCallOptions & { mode?: SharpSandboxMode; pool?: SharpSandboxPool }
): Promise<SharpMetadataResult> {
  const mode = callOptions?.mode ?? resolveSharpSandboxMode();
  if (mode === 'in-process') {
    const outcome = await executeSharpOperationInProcess({ type: 'metadata', id: 1, inputOptions }, inputBuffer);
    if (outcome.kind !== 'metadata') throw new SharpSandboxFailedError('helper-lost', 'Unexpected metadata outcome.');
    return outcome.metadata;
  }
  const pool = callOptions?.pool ?? getSharedSharpSandboxPool();
  return pool.metadata(inputBuffer, inputOptions, callOptions);
}

/** Decodes an untrusted image to raw pixels via the sandboxed helper when enabled, falling back in-process otherwise. */
export async function sandboxedSharpDecodeRaw(
  inputBuffer: Buffer,
  options?: {
    inputOptions?: SharpInputOptions;
    ensureAlpha?: boolean;
    toSrgb?: boolean;
    mode?: SharpSandboxMode;
    pool?: SharpSandboxPool;
  } & SharpSandboxCallOptions
): Promise<{ data: Buffer; info: SharpOutputInfo }> {
  const mode = options?.mode ?? resolveSharpSandboxMode();
  if (mode === 'in-process') {
    const outcome = await executeSharpOperationInProcess(
      {
        type: 'decodeRaw',
        id: 1,
        inputOptions: options?.inputOptions,
        ensureAlpha: options?.ensureAlpha,
        toSrgb: options?.toSrgb,
      },
      inputBuffer
    );
    if (outcome.kind !== 'buffer') throw new SharpSandboxFailedError('helper-lost', 'Unexpected decodeRaw outcome.');
    return { data: outcome.data, info: outcome.info };
  }
  const pool = options?.pool ?? getSharedSharpSandboxPool();
  return pool.decodeRaw(inputBuffer, options);
}

/** Transcodes an untrusted image via the sandboxed helper when enabled, falling back in-process otherwise. */
export async function sandboxedSharpTranscode(
  inputBuffer: Buffer,
  transcode: SharpTranscodeSpec,
  inputOptions?: SharpInputOptions,
  callOptions?: SharpSandboxCallOptions & { mode?: SharpSandboxMode; pool?: SharpSandboxPool }
): Promise<{ data: Buffer; info: SharpOutputInfo }> {
  const mode = callOptions?.mode ?? resolveSharpSandboxMode();
  if (mode === 'in-process') {
    const outcome = await executeSharpOperationInProcess(
      { type: 'transcode', id: 1, inputOptions, transcode },
      inputBuffer
    );
    if (outcome.kind !== 'buffer') throw new SharpSandboxFailedError('helper-lost', 'Unexpected transcode outcome.');
    return { data: outcome.data, info: outcome.info };
  }
  const pool = callOptions?.pool ?? getSharedSharpSandboxPool();
  return pool.transcode(inputBuffer, transcode, inputOptions, callOptions);
}
