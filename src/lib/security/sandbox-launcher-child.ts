import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigVar } from '../config';
import {
  canSpoolStdout,
  executeSandboxedBinary,
  SANDBOX_DEFAULT_PATH,
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
} from './process-sandbox';
import { redactFailureText, STANDARD_PATH_ROOTS } from './redact';
import { SandboxUnavailableError } from '../types';
import {
  capStream,
  encodeFrame,
  ERROR_MESSAGE_HEAD_BYTES,
  ERROR_MESSAGE_TAIL_BYTES,
  ERROR_STREAM_HEAD_BYTES,
  ERROR_STREAM_TAIL_BYTES,
  FrameReader,
  isBadFrame,
  isHelperFilePath,
  type LauncherErrorDetail,
  type LauncherReply,
  type LauncherRequest,
} from './sandbox-launcher-protocol';

/**
 * The launcher helper: a small process that starts the programs of the worker.
 *
 * Starting a program forks the starting process, and a fork costs time in proportion to the memory the parent has
 * mapped (a worker that holds a few hundred megabytes spends longer in the fork than a small PDF tool spends running).
 * This process stays small, so the fork it makes is cheap. Every program still starts through executeSandboxedBinary,
 * with the environment, the namespaces, the limits, the time limit and the output limit the worker asked for.
 *
 * It reads frames on stdin (see sandbox-launcher-protocol.ts), answers on stdout, and ends when the worker closes
 * stdin, taking the programs still running with it.
 */

const running = new Map<number, AbortController>();

interface Described {
  detail: LauncherErrorDetail;
  /** What the program printed, capped to its ends; sent as the payload. */
  stdout: Buffer;
  stderr: Buffer;
}

const NO_TEXT = Buffer.alloc(0);
const MAX_CONFIG_PATH_ROOTS = 256;

function installPrefixOf(directory: string): string[] {
  return path.basename(directory) === 'bin' ? [path.dirname(directory)] : [];
}

function addResolvedRoot(unique: Set<string>, candidate: unknown): void {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return;
  const resolved = path.resolve(candidate);
  if (resolved !== path.sep) unique.add(resolved);
  try {
    const real = fs.realpathSync(resolved);
    if (real !== path.sep) unique.add(real);
  } catch {
    // Missing or unreadable candidate keeps its lexical root only.
  }
}

function normalizeRoots(candidates: Iterable<string>, base?: Iterable<string>): string[] {
  const unique = new Set<string>(base);
  for (const candidate of candidates) {
    addResolvedRoot(unique, candidate);
  }
  return [...unique];
}

function defaultChildRoots(): string[] {
  const pathDirs = (readConfigVar('PATH') || SANDBOX_DEFAULT_PATH).split(':').filter(Boolean);
  return normalizeRoots([
    ...STANDARD_PATH_ROOTS,
    os.tmpdir(),
    ...pathDirs,
    ...pathDirs.flatMap(installPrefixOf),
  ]);
}

const DEFAULT_CHILD_ROOTS: readonly string[] = Object.freeze(defaultChildRoots());
let configuredRoots: readonly string[] = DEFAULT_CHILD_ROOTS;

function applyConfigRoots(roots: readonly string[]): void {
  if (!Array.isArray(roots)) return;
  const bounded = roots.slice(0, MAX_CONFIG_PATH_ROOTS);
  configuredRoots = normalizeRoots(bounded, DEFAULT_CHILD_ROOTS);
}

function requestPathRoots(request: Extract<LauncherRequest, { type: 'run' }>): string[] {
  const { cwd, workDir, readDirs, writeDirs, socketDirs, stdinPath, stdoutPath, env: childEnv } = request.options;
  const binaryDirs = path.isAbsolute(request.binary) ? [path.dirname(request.binary), ...installPrefixOf(path.dirname(request.binary))] : [];
  const extras: string[] = [...binaryDirs];
  if (typeof cwd === 'string') extras.push(cwd);
  if (typeof workDir === 'string') extras.push(workDir);
  if (typeof stdinPath === 'string' && path.isAbsolute(stdinPath)) extras.push(path.dirname(stdinPath));
  if (typeof stdoutPath === 'string' && path.isAbsolute(stdoutPath)) extras.push(path.dirname(stdoutPath));
  if (typeof childEnv?.TMPDIR === 'string') extras.push(childEnv.TMPDIR);
  if (typeof childEnv?.HOME === 'string') extras.push(childEnv.HOME);
  if (Array.isArray(readDirs)) extras.push(...readDirs);
  if (Array.isArray(writeDirs)) extras.push(...writeDirs);
  if (Array.isArray(socketDirs)) extras.push(...socketDirs);
  return extras.length === 0 ? [...configuredRoots] : normalizeRoots(extras, configuredRoots);
}

/** Redacts server paths and credentials before capping so middle truncation never slices an absolute path prefix. */
function shortMessage(message: string, pathRoots: readonly string[]): string {
  const redacted = redactFailureText(message, pathRoots);
  return capStream(Buffer.from(redacted, 'utf8'), ERROR_MESSAGE_HEAD_BYTES, ERROR_MESSAGE_TAIL_BYTES).toString('utf8');
}

function capStreamForWire(text: string, pathRoots: readonly string[]): Buffer {
  const raw = Buffer.from(text, 'utf8');
  if (raw.length <= ERROR_STREAM_HEAD_BYTES + ERROR_STREAM_TAIL_BYTES) return raw;
  const redacted = redactFailureText(text, pathRoots);
  return capStream(Buffer.from(redacted, 'utf8'), ERROR_STREAM_HEAD_BYTES, ERROR_STREAM_TAIL_BYTES);
}

function describe(error: unknown, pathRoots: readonly string[]): Described {
  if (error instanceof SandboxedProcessError) {
    const stdout = capStreamForWire(error.stdout, pathRoots);
    const stderr = capStreamForWire(error.stderr, pathRoots);
    return {
      detail: {
        kind: 'process',
        message: shortMessage(error.message, pathRoots),
        exitCode: error.exitCode,
        signal: error.signal,
        ...(error.spawnErrorCode !== undefined ? { spawnErrorCode: error.spawnErrorCode } : {}),
        stdoutBytes: stdout.length,
      },
      stdout,
      stderr,
    };
  }
  const plain = (detail: LauncherErrorDetail): Described => ({ detail, stdout: NO_TEXT, stderr: NO_TEXT });
  if (error instanceof SandboxedTimeoutError) return plain({ kind: 'timeout', message: shortMessage(error.message, pathRoots), timeoutMs: error.timeoutMs });
  if (error instanceof SandboxedBufferLimitError) return plain({ kind: 'buffer', message: shortMessage(error.message, pathRoots), limitBytes: error.limitBytes, limitKind: error.kind });
  if (error instanceof SandboxedMemoryLimitError) return plain({ kind: 'memory', message: shortMessage(error.message, pathRoots), limitMb: error.limitMb, signal: error.signal });
  if (error instanceof SandboxUnavailableError) return plain({ kind: 'unavailable', message: shortMessage(error.reason, pathRoots) });
  const errorCode =
    error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
      ? (error as NodeJS.ErrnoException).code
      : undefined;
  return plain({
    kind: 'other',
    message: shortMessage(error instanceof Error ? error.message : String(error), pathRoots),
    ...(errorCode !== undefined ? { errorCode } : {}),
  });
}

function send(header: LauncherReply, ...payload: Buffer[]): void {
  process.stdout.cork();
  for (const part of encodeFrame(header, ...payload)) process.stdout.write(part);
  process.stdout.uncork();
}

/** The worker's files cannot be used from here: the worker runs the program itself. */
class FilesUnavailableError extends Error {}

/** Opens a file of the worker by the path it named. Only `/proc/<worker pid>/fd/<n>` is opened, and only a regular file (a path that is not the worker's, or not a file, is the failure the worker falls back from). */
function openWorkerFile(candidate: string, flags: number): number {
  if (!isHelperFilePath(candidate, process.ppid)) throw new FilesUnavailableError(`the path ${candidate} is not a file of the worker`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(candidate, flags);
    if (!fs.fstatSync(fd).isFile()) throw new FilesUnavailableError('the file of the worker is not a regular file');
    return fd;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    throw error instanceof FilesUnavailableError ? error : new FilesUnavailableError(`the file of the worker could not be opened (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function run(request: Extract<LauncherRequest, { type: 'run' }>, stdin: Buffer): Promise<void> {
  const controller = new AbortController();
  running.set(request.id, controller);
  const { stdoutPath, stdinPath, ...options } = request.options;
  const opened: number[] = [];
  try {
    if (stdoutPath !== undefined && !canSpoolStdout({ ...options, spoolStdout: true })) throw new FilesUnavailableError('this host cannot bound a spooled output');
    const stdoutFd = stdoutPath === undefined ? undefined : openWorkerFile(stdoutPath, fs.constants.O_RDWR);
    if (stdoutFd !== undefined) opened.push(stdoutFd);
    const stdinFd = stdinPath === undefined ? undefined : openWorkerFile(stdinPath, fs.constants.O_RDONLY);
    if (stdinFd !== undefined) opened.push(stdinFd);
    const result = await executeSandboxedBinary(request.binary, request.args, {
      ...options,
      stdin: request.hasStdin ? stdin : undefined,
      stdoutFd,
      stdinFd,
      signal: controller.signal,
    });
    send(
      { type: 'result', id: request.id, exitCode: result.exitCode, durationMs: result.durationMs, sandboxed: result.sandboxed, sandboxType: result.sandboxType, stdoutBytes: result.stdout.length },
      result.stdout,
      result.stderr
    );
  } catch (error) {
    const pathRoots = requestPathRoots(request);
    if (error instanceof FilesUnavailableError) {
      send({ type: 'error', id: request.id, error: { kind: 'files', message: shortMessage(error.message, pathRoots) } });
      return;
    }
    if (controller.signal.aborted) {
      send({ type: 'error', id: request.id, error: { kind: 'aborted', message: 'cancelled' } });
    } else {
      const { detail, stdout, stderr } = describe(error, pathRoots);
      send({ type: 'error', id: request.id, error: detail }, stdout, stderr);
    }
  } finally {
    for (const fd of opened) fs.closeSync(fd);
    running.delete(request.id);
  }
}

/** Stops every program still running, each in its own process group; the kill is made before this returns. */
function abortAll(): void {
  for (const controller of running.values()) controller.abort();
}

function assertNever(value: never): never {
  throw new Error(`Unhandled launcher request: ${JSON.stringify(value)}`);
}

function handleRequest(header: LauncherRequest, payload: Buffer): void {
  switch (header.type) {
    case 'cancel':
      running.get(header.id)?.abort();
      return;
    case 'config':
      applyConfigRoots(header.pathRoots);
      return;
    case 'run':
      void run(header, payload);
      return;
    default:
      assertNever(header);
  }
}

function main(): void {
  const reader = new FrameReader<LauncherRequest>();
  process.stdin.on('data', (chunk: Buffer) => {
    try {
      for (const frame of reader.push(chunk)) {
        // A request the helper cannot read is a worker that is out of step with it: nothing is left to trust.
        if (isBadFrame(frame)) process.exit(1);
        handleRequest(frame.header, frame.payload);
      }
    } catch {
      process.exit(1);
    }
  });
  // Whichever way the helper ends (input closed, a request it cannot read, a signal, a crash), the programs it started
  // go with it: they run in their own process groups, so nothing else would stop them or hold them to a limit. Only a
  // kill the process cannot handle (SIGKILL, the out-of-memory killer) leaves them running.
  process.on('exit', abortAll);
  process.stdin.on('end', () => process.exit(0));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => process.exit(0));
  process.on('uncaughtException', () => process.exit(1));
  process.on('unhandledRejection', () => process.exit(1));
  send({ type: 'ready' });
}

main();
