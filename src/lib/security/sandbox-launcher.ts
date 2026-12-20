import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { readConfigVar } from '../config';
import { olderThanSource } from '../workers/compiled-worker';
import { HelperHost, HelperSlot } from './helper-process';
import { SERVER_PATH_ROOTS } from './server-paths';
import {
  canSpoolStdout,
  executeSandboxedBinary,
  fileConfinementDisabled,
  readStdoutSpool,
  resolveSandboxedCommand,
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  sandboxUnavailable,
  stdoutSpoolLimit,
  strictSandboxEnabled,
  tryOpenStdoutSpool,
  type SandboxedExecutionOptions,
  type SandboxedExecutionResult,
} from './process-sandbox';
import {
  encodeFrame,
  FrameReader,
  helperFilePath,
  isBadFrame,
  type LauncherErrorDetail,
  type LauncherReply,
  type LauncherRequest,
  type LaunchedRunOptions,
} from './sandbox-launcher-protocol';

/**
 * Starts sandboxed programs from a small helper process instead of from this one.
 *
 * Node starts a program with fork(), which copies the page tables of the whole process: on a Linux host the start of
 * a program takes about 4 ms per gigabyte the process has mapped, on top of the roughly 2 ms a small PDF tool needs to
 * run. A worker that holds a few hundred megabytes of documents, fonts and models therefore spends more time starting
 * qpdf than qpdf spends working. The helper (sandbox-launcher-child.ts) stays small, and its fork costs the same
 * whatever this process holds. It starts every program through executeSandboxedBinary, so the environment, the network
 * namespace, the resource limits, the time limit and the output limit are the ones the caller asked for.
 *
 * The helper starts on first use, in the background: until it has said it is ready a program runs directly, as it did
 * before, so no request waits for a process to boot. A helper that dies fails the requests it held (the programs
 * it had started die with it) and the next request runs directly while a new helper starts.
 *
 * The helper is not free: a request and its reply cross two pipes, which adds wake-ups, and the output is copied once
 * more. So a program is started through it only when the fork it saves costs more than that: the saving grows with the
 * memory this process has mapped, the copy with the size of the output (see launchPays). A run that spools its output
 * (`spoolStdout`) has no copy to pay: its output and input are files of this process that the helper opens by path
 * (see runWithFiles), and only the small request and reply cross the pipes.
 *
 * `SANDBOX_LAUNCHER=off` turns the helper off.
 */

export const SANDBOX_LAUNCHER_ENV = 'SANDBOX_LAUNCHER';

const CHILD_FILE = 'sandbox-launcher-child';
const TSX_REGISTER_SPECIFIER = ['tsx', 'cjs', 'api'].join('/');
/** The helper holds no document of its own: pipes and a few buffers. */
const CHILD_HEAP_MB = 128;
/**
 * Cost model of the choice between starting a program here and through the helper, fitted to runs of qpdf on small PDFs
 * on a 4-core Linux VM (a worker's memory was varied from 110 to 430 MB, and PDFs from 20 to 445 KB):
 *  - a fork costs 4.2 ms per gigabyte of resident memory above BASELINE_RESIDENT_BYTES. The first part of a process is
 *    code and read-only data that a fork does not copy, and the helper's own wake-ups cost about as much as the fork of
 *    that part, so the two cancel: at the baseline the helper and the direct start take the same time;
 *  - the helper moves the output once more on its way back, through a pipe that holds 64 KB at a time: the copies and
 *    the wake-ups of the many reads cost up to 2.5 ms per megabyte, measured on 150 and 445 KB outputs in the parity
 *    run, where the break-even was lower than a copy alone would give.
 */
const FORK_MS_PER_BYTE = 4.2e-9;
const BASELINE_RESIDENT_BYTES = 112 * 1024 * 1024;
const COPY_MS_PER_BYTE = 2.5e-6;
const DEFAULT_RUN_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 50 * 1024 * 1024;
/** Without a hint the output is taken to be a quarter of the limit (the callers size the limit as a multiple of the input). */
const DEFAULT_OUTPUT_SHARE = 4;
/** Longest the helper may take to boot and say it is ready. */
const BOOT_TIMEOUT_MS = 30_000;

export type LaunchedExecutionOptions = Pick<
  SandboxedExecutionOptions,
  'timeoutMs' | 'maxBuffer' | 'env' | 'cwd' | 'networkIsolated' | 'strictIsolation' | 'sandboxOptions' | 'memoryLimitMb' | 'maxFileSize' | 'rlimits' | 'signal' | 'workDir' | 'writeDirs' | 'readDirs' | 'socketDirs' | 'fileConfinementOff' | 'spoolStdout' | 'stdoutHeadroomBytes' | 'stdoutTailroomBytes'
> & {
  stdin?: Buffer | null;
  /** About how many bytes the program prints; what the helper has to copy back. Defaults to a quarter of `maxBuffer`. */
  expectedOutputBytes?: number;
  /** Whether a call may lazily start a helper when none is running (default true). Pass false to only use an already-ready helper. */
  autoStart?: boolean;
  /** Whether a call runs directly first and uses the helper only after a direct-fork ENOMEM (default false). */
  preferDirect?: boolean;
};

export function sandboxLauncherEnabled(): boolean {
  return readConfigVar(SANDBOX_LAUNCHER_ENV) !== 'off';
}

type ChildEntry = { binary: string; args: string[] };

let childEntry: ChildEntry | null | undefined;

/** How the helper is started (the command and arguments), or null when it cannot be; exported for the tests that run the helper on its own. */
export function sandboxLauncherChildEntry(): ChildEntry | null {
  return resolveChildEntry();
}

/** The command that runs the helper from the source through tsx, or null when tsx cannot be found. */
function sourceEntry(source: string, heap: string, searchFrom: readonly string[]): ChildEntry | null {
  let tsxApi: string | null = null;
  try {
    tsxApi = createRequire(path.join(searchFrom[0], 'package.json')).resolve(TSX_REGISTER_SPECIFIER, { paths: [...searchFrom] });
  } catch {
    tsxApi = null;
  }
  if (!tsxApi) return null;
  return { binary: process.execPath, args: [heap, '-e', `require(${JSON.stringify(tsxApi)}).register(); require(${JSON.stringify(source)});`] };
}

/**
 * How to start the helper, or null when it cannot be:
 *  1. the bundled file next to this module or under `dist/` of the working directory, unless a source entry exists
 *     and `olderThanSource` reports the bundle is stale against its entry or bundled imports;
 *  2. the source beside this module or under `src/` of the working directory, through tsx.
 */
export function resolveLauncherChildEntry(moduleDir: string, cwd: string): ChildEntry | null {
  const heap = `--max-old-space-size=${CHILD_HEAP_MB}`;
  const searchFrom = [cwd, moduleDir, __dirname];
  const source = [path.join(moduleDir, `${CHILD_FILE}.ts`), path.join(cwd, 'src', 'lib', 'security', `${CHILD_FILE}.ts`)].find((candidate) =>
    fs.existsSync(candidate)
  );
  const tsxEntry = source ? sourceEntry(source, heap, searchFrom) : null;
  const compiled = [path.join(moduleDir, `${CHILD_FILE}.js`), path.join(cwd, 'dist', `${CHILD_FILE}.js`)].find(
    (candidate) => fs.existsSync(candidate) && !(tsxEntry && olderThanSource(candidate, source))
  );
  if (compiled) return { binary: process.execPath, args: [heap, compiled] };
  return tsxEntry;
}

function resolveChildEntry(): ChildEntry | null {
  if (childEntry === undefined) childEntry = resolveLauncherChildEntry(__dirname, process.cwd());
  return childEntry;
}

/** The helper could not open the files of this process that a run named (see runWithFiles); the run is started here instead. */
class HelperFilesUnavailableError extends Error {}

function toError(detail: LauncherErrorDetail, payload: Buffer): Error {
  switch (detail.kind) {
    case 'files':
      return new HelperFilesUnavailableError(detail.message);
    case 'process': {
      const stdoutBytes = detail.stdoutBytes ?? 0;
      const failure = new SandboxedProcessError(
        detail.message,
        detail.exitCode ?? null,
        payload.toString('utf8', stdoutBytes),
        detail.signal ?? null,
        payload.toString('utf8', 0, stdoutBytes)
      );
      if (detail.spawnErrorCode !== undefined) failure.spawnErrorCode = detail.spawnErrorCode;
      return failure;
    }
    case 'timeout':
      return new SandboxedTimeoutError(detail.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
    case 'buffer':
      return new SandboxedBufferLimitError(detail.limitBytes ?? 0, detail.limitKind);
    case 'memory':
      return new SandboxedMemoryLimitError(detail.limitMb ?? 0, detail.signal ?? undefined);
    case 'unavailable':
      return sandboxUnavailable(detail.message);
    default: {
      const err = new Error(detail.message) as NodeJS.ErrnoException;
      if (detail.errorCode !== undefined) err.code = detail.errorCode;
      return err;
    }
  }
}

/** One running helper. */
class LauncherHost extends HelperHost {
  private readonly reader = new FrameReader<LauncherReply>();

  constructor(entry: ChildEntry) {
    super(entry, 'the launcher', (reason) => new SandboxedProcessError(`Sandboxed execution error: ${reason}`, null, reason));
    this.send({ type: 'config', pathRoots: SERVER_PATH_ROOTS });
  }

  run(binary: string, args: string[], options: LaunchedExecutionOptions & Pick<LaunchedRunOptions, 'stdoutPath' | 'stdinPath'>): Promise<SandboxedExecutionResult> {
    return new Promise<SandboxedExecutionResult>((resolve, reject) => {
      const id = this.allocateId();
      const { stdin, signal, ...rest } = options;
      const runOptions: LaunchedRunOptions = { ...rest, strictIsolation: options.strictIsolation ?? strictSandboxEnabled(), fileConfinementOff: fileConfinementDisabled() };
      const request: LauncherRequest = { type: 'run', id, binary, args, hasStdin: Boolean(stdin), options: runOptions };
      this.enroll({ id, timeoutMs: options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS, signal, cancel: () => this.send({ type: 'cancel', id }), resolve, reject, extra: {} });
      this.send(request, stdin ?? undefined);
    });
  }

  private send(header: LauncherRequest, payload?: Buffer): void {
    this.write(encodeFrame(header, ...(payload ? [payload] : [])));
  }

  protected onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.reader.push(chunk);
    } catch {
      this.stop(true);
      return;
    }
    for (const frame of frames) {
      if (isBadFrame(frame)) {
        // A reply that can be attributed fails its own request; one that cannot leaves nothing to trust.
        if (frame.id === undefined || !this.pending.has(frame.id)) {
          this.stop(true);
          return;
        }
        this.fail(frame.id, new SandboxedProcessError(`Sandboxed execution error: the launcher sent a reply that could not be read (${frame.reason})`, null, frame.reason));
        continue;
      }
      const { header, payload } = frame;
      if (header.type === 'ready') {
        this.markReady();
      } else if (this.pending.get(header.id)?.aborted) {
        // Answered after the caller aborted (the program ended on its own, or was killed): the caller aborted.
        this.fail(header.id, this.pending.get(header.id)?.aborted?.reason);
      } else if (header.type === 'result') {
        this.settle(header.id)?.resolve({
          stdout: payload.subarray(0, header.stdoutBytes),
          stderr: payload.subarray(header.stdoutBytes),
          exitCode: header.exitCode,
          durationMs: header.durationMs,
          sandboxed: header.sandboxed,
          sandboxType: header.sandboxType,
        });
      } else {
        this.fail(header.id, toError(header.error, payload));
      }
    }
  }
}

const slot = new HelperSlot<LauncherHost>(
  sandboxLauncherEnabled,
  () => {
    const entry = resolveChildEntry();
    return entry ? new LauncherHost(entry) : null;
  },
  BOOT_TIMEOUT_MS
);
let launchedCount = 0;
let directCount = 0;

/** Starts the helper if there is none and resolves true once it is ready; false when it is turned off, missing or could not start. Pass `{ idleMs: 0 }` to keep a pre-warmed helper pinned across long non-launcher jobs. */
export function startSandboxLauncher(options?: { idleMs?: number }): Promise<boolean> {
  return slot.start(options);
}

/** Ends the helper and the programs it still runs. */
export function stopSandboxLauncher(): void {
  slot.stop();
}

export function sandboxLauncherState(): { ready: boolean; pid: number | undefined; launched: number; direct: number } {
  const ready = slot.ready;
  return { ready: ready !== null, pid: ready?.pid, launched: launchedCount, direct: directCount };
}

/** Whether the fork saved by the helper costs more than the helper does, for a process of this size and an output of this size. */
export function launchPays(residentBytes: number, expectedOutputBytes: number): boolean {
  return (residentBytes - BASELINE_RESIDENT_BYTES) * FORK_MS_PER_BYTE > expectedOutputBytes * COPY_MS_PER_BYTE;
}

const closeQuietly = (fd: number): void => {
  try {
    fs.closeSync(fd);
  } catch {
    // The file was only read from, or its content has been taken already.
  }
};

/** The most written to a file in one call, so that the event loop is free between the writes of a large input. */
const INPUT_WRITE_CHUNK_BYTES = 8 * 1024 * 1024;
const writeToFile = promisify(fs.write);

/** Writes `data` to the start of the file `fd`. */
async function fillFile(fd: number, data: Buffer): Promise<void> {
  for (let written = 0; written < data.length; ) {
    written += (await writeToFile(fd, data, written, Math.min(INPUT_WRITE_CHUNK_BYTES, data.length - written), written)).bytesWritten;
  }
}

/**
 * A run whose output (and input) are files of this process that the helper opens by path (`/proc/<pid>/fd/<n>`), so no byte of
 * either goes through the pipes of the helper: the program writes its output to the file, and it is read from there once, into a
 * buffer of its exact size with the head and tail room asked for. The files are anonymous (made in a private directory and
 * unlinked at once, as the spool of executeSandboxedBinary is); the helper opens them as they stand, empty or with the input in
 * them. Returns null when the files cannot be made or the helper cannot open them, and the caller runs the program itself.
 */
async function runWithFiles(host: LauncherHost, binary: string, args: string[], options: LaunchedExecutionOptions): Promise<SandboxedExecutionResult | null> {
  const { stdin, stdoutHeadroomBytes: headroom = 0, stdoutTailroomBytes: tailroom = 0, ...rest } = options;
  const output = tryOpenStdoutSpool();
  const input = output !== null && stdin ? tryOpenStdoutSpool() : null;
  try {
    if (output === null || (stdin && input === null)) return null;
    if (input !== null) {
      // A file that cannot take the input (a full temporary directory) is no reason to fail the run: it runs here, through a pipe.
      if (!(await fillFile(input, stdin as Buffer).then(() => true, () => false))) return null;
      // An abort during the write has no run to stop yet, and the helper would never hear of it.
      options.signal?.throwIfAborted();
      // The helper may have ended while the input was written; a request to it would then wait out its timeout.
      if (slot.ready !== host) return null;
    }
    const run = await host.run(binary, args, {
      ...rest,
      stdoutPath: helperFilePath(process.pid, output),
      stdinPath: input === null ? undefined : helperFilePath(process.pid, input),
    });
    const spool = readStdoutSpool(output, stdoutSpoolLimit(options), headroom, tailroom);
    if ('error' in spool) throw spool.error;
    if ('boundHit' in spool) throw new SandboxedBufferLimitError(stdoutSpoolLimit(options));
    const framed = headroom > 0 || tailroom > 0;
    return { ...run, stdout: framed ? spool.frame.subarray(headroom, spool.frame.length - tailroom) : spool.frame, stdoutFrame: framed ? spool.frame : undefined };
  } catch (error) {
    if (error instanceof HelperFilesUnavailableError) return null;
    throw error;
  } finally {
    for (const fd of [output, input]) if (fd !== null) closeQuietly(fd);
  }
}

/** Backoff steps (ms) when a launcher helper spawn hits transient Linux overcommit ENOMEM during concurrent jobs. */
export const ENOMEM_RETRY_DELAYS_MS: readonly number[] = [150, 350, 700];

function isSpawnEnomem(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOMEM';
}

function waitForEnomemRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('The operation was aborted'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason || new Error('The operation was aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Retries a helper spawn on transient `ENOMEM` with bounded backoff while honoring `signal` and `timeoutMs`.
 * Fails closed with the last `ENOMEM` error once delays or remaining timeout budget are exhausted.
 */
export async function retryTransientSpawnEnomem<T>(
  attemptRun: (remainingTimeoutMs: number, attempt: number) => Promise<T>,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    delaysMs?: readonly number[];
    beforeRetry?: () => Promise<boolean>;
  } = {}
): Promise<T> {
  const startedAt = Date.now();
  const baseTimeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const delays = options.delaysMs ?? ENOMEM_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    const remainingMs = Math.max(1, baseTimeoutMs - (Date.now() - startedAt));
    try {
      return await attemptRun(attempt === 0 ? baseTimeoutMs : remainingMs, attempt);
    } catch (error) {
      if (!isSpawnEnomem(error) || attempt >= delays.length || options.signal?.aborted) {
        throw error;
      }
      const delayMs = delays[attempt];
      if (baseTimeoutMs - (Date.now() - startedAt) - delayMs <= 0) {
        throw error;
      }
      await waitForEnomemRetry(delayMs, options.signal);
      if (options.signal?.aborted) throw options.signal.reason || new Error('The operation was aborted');
      if (options.beforeRetry && !(await options.beforeRetry())) {
        throw error;
      }
      if (options.signal?.aborted) throw options.signal.reason || new Error('The operation was aborted');
      if (baseTimeoutMs - (Date.now() - startedAt) <= 0) {
        throw error;
      }
    }
  }
}

async function runViaHelperWithRetry(
  initialHost: LauncherHost,
  binary: string,
  args: string[],
  options: LaunchedExecutionOptions,
  files: boolean,
  autoStart: boolean
): Promise<SandboxedExecutionResult | null> {
  let host: LauncherHost = initialHost;
  launchedCount++;
  const result = await retryTransientSpawnEnomem(
    (remainingTimeoutMs, attempt) => {
      const attemptOptions = attempt === 0 ? options : { ...options, timeoutMs: remainingTimeoutMs };
      return files ? runWithFiles(host, binary, args, attemptOptions) : host.run(binary, args, attemptOptions);
    },
    {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      beforeRetry: async () => {
        let next = slot.ready;
        if (!next && autoStart && (await slot.start())) next = slot.ready;
        if (!next) return false;
        host = next;
        return true;
      },
    }
  );
  if (result === null) launchedCount--;
  return result;
}

async function retryViaHelperOnEnomem(
  binary: string,
  args: string[],
  forwarded: LaunchedExecutionOptions,
  files: boolean,
  autoStart: boolean
): Promise<SandboxedExecutionResult | null> {
  let helper = slot.ready;
  if (!helper && autoStart && (await slot.start())) helper = slot.ready;
  if (!helper || forwarded.signal?.aborted) return null;
  return runViaHelperWithRetry(helper, binary, args, forwarded, files, autoStart);
}

/**
 * Like executeSandboxedBinary, started from the helper when one is ready and it pays. The result and the errors are the same.
 * Standard input is a Buffer or nothing. A run that collects its output through a spool (`spoolStdout`, where the host can bound
 * one) keeps it in a file the helper opens by path, so the helper copies nothing back and the run pays whenever the fork it
 * saves is not nothing; a run that asks for room around its output and cannot spool is started here.
 */
export async function launchSandboxedBinary(binary: string, args: string[], options: LaunchedExecutionOptions = {}): Promise<SandboxedExecutionResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason || new Error('The operation was aborted');
  }
  // Fail closed on strict sandbox unavailability in this process before booting or forwarding to the helper.
  resolveSandboxedCommand(binary, args, {
    networkIsolated: options.networkIsolated,
    sandboxOptions: options.sandboxOptions,
    strictIsolation: options.strictIsolation,
    memoryLimitMb: options.memoryLimitMb,
    maxFileSize: options.maxFileSize,
    rlimits: options.rlimits,
    workDir: options.workDir,
    writeDirs: options.writeDirs,
    readDirs: options.readDirs,
    socketDirs: options.socketDirs,
    fileConfinementOff: options.fileConfinementOff,
  });
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;
  const { expectedOutputBytes = maxBuffer / DEFAULT_OUTPUT_SHARE, autoStart = true, preferDirect = false, ...forwarded } = options;
  const current = slot.ready;
  if (!current && autoStart) void slot.start();
  const files = canSpoolStdout(options);
  const rooms = (options.stdoutHeadroomBytes ?? 0) > 0 || (options.stdoutTailroomBytes ?? 0) > 0;
  const helperEligible = !options.signal?.aborted && sandboxLauncherEnabled() && (files || !rooms);
  if (!preferDirect && current && helperEligible && launchPays(process.memoryUsage.rss(), files ? 0 : expectedOutputBytes)) {
    const result = await runViaHelperWithRetry(current, binary, args, forwarded, files, autoStart);
    if (result !== null) return result;
  }
  directCount++;
  try {
    return await executeSandboxedBinary(binary, args, forwarded);
  } catch (error) {
    // A direct parent fork() can fail with ENOMEM on Linux overcommit_memory=0 even when RSS is modest
    // (large virtual mappings) or expectedOutputBytes exceeded the speed break-even; offload to the small helper.
    if (isSpawnEnomem(error) && helperEligible) {
      const retried = await retryViaHelperOnEnomem(binary, args, forwarded, files, autoStart);
      if (retried !== null) return retried;
    }
    throw error;
  }
}
