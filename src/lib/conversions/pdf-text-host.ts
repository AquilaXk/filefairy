import fs from 'node:fs';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { readConfigVar } from '../config';
import { getSanitizedEnvironment } from '../security/process-sandbox';
import { EngineUnavailableError } from '../types';
import { availableCpus, availableMemoryBytes } from '../workers/available-cpus';
import { olderThanSource } from '../workers/compiled-worker';
import {
  PDF_TEXT_DEADLINE_ENV,
  PdfTextGeometryError,
  pdfTextFailure,
  type PdfTextFailureKind,
  type PdfTextJob,
  type PdfTextJobResult,
} from './pdf-text-types';

/**
 * Runs a PDF text job (see pdf-text-geometry.ts) on a worker thread with a wall-clock deadline, so a document that
 * makes pdfjs run for ever is stopped by terminating the thread rather than blocking the process. The thread runs
 * the bundled `pdf-text-worker.js` next to this module or under `dist/`, otherwise the TypeScript source through
 * tsx; with neither available the engine is reported unavailable rather than reading the document in this thread
 * without a deadline.
 *
 * Threads are kept between jobs (up to POOL_LIMIT of them, one job at a time each) because loading pdfjs costs far
 * more than reading a page. A thread is retired after RECYCLE_AFTER_JOBS jobs, after IDLE_MS without work, and as
 * soon as a job overruns its deadline, runs it out of memory or kills it, so a hostile document never leaves a
 * damaged thread behind. An idle thread does not keep the process alive.
 *
 * A new thread costs the job that waits for it its start-up (loading pdfjs, then a cold engine: about 200 ms against
 * 5 ms for a document), which is a spike once in RECYCLE_AFTER_JOBS jobs. A thread that nears its retirement therefore
 * starts its replacement ahead (REPLACEMENT_LEAD_JOBS jobs before): the replacement reads a fixed page of this
 * repository once (pdf-text-warmup.ts), which loads pdfjs and its font data, and only then joins the pool; the old thread
 * is retired when the replacement is ready, or after RECYCLE_LIMIT_JOBS jobs. The replacement has read no user document,
 * so retiring the old thread still ends everything a document left in it; only the delay of starting a thread is hidden.
 *
 * What a thread loads at start-up is kept short, because the replacement's start competes with the thread that reads: the image
 * reader's pdf-lib (27 ms) is loaded by the first page with images, or by the replacement of a thread that read one.
 *
 * Failures are typed by whose fault they are. A document that overruns the deadline, exhausts the thread's memory or
 * is rejected by the reader is a PdfTextGeometryError (400), or the typed error the thread names (an encrypted
 * document, a document with too many pages). A thread that cannot be started, dies on its own, or has no entry is
 * the service's: an EngineUnavailableError (503).
 */

/** V8 heap ceiling of an extraction thread. */
const THREAD_HEAP_LIMIT_MB = 1024;
const THREAD_YOUNG_LIMIT_MB = 64;
/**
 * Size of the old generation at which a new thread first collects it. V8 derives that from the thread's heap limit, and a
 * thread of 1 GB collected the old generation every 23 documents (13 full collections in 300 documents against 3 with the limit
 * at 4 GB), which made a document 15 percent slower. The flag is read when a thread's heap is made and is process-wide, so it is
 * set from before a text thread is created until that thread is online (its heap exists) and then set back to 0, which gives the
 * size V8 computes. A thread of another module started after that has the default; one started while a text thread is starting
 * (a few milliseconds) shares the threshold, which is harmless. It is a threshold, not a limit; the heap limit above is unchanged.
 */
const THREAD_INITIAL_OLD_SPACE_FLAG = '--initial-old-space-size=128';
const DEFAULT_INITIAL_OLD_SPACE_FLAG = '--initial-old-space-size=0';
/** Text threads that are created and not yet online; the threshold stays set while there is one. */
let startsAwaitingOnline = 0;

function holdInitialOldSpace(): void {
  if (startsAwaitingOnline++ === 0) setFlagsFromString(THREAD_INITIAL_OLD_SPACE_FLAG);
}

function releaseInitialOldSpace(): void {
  if (--startsAwaitingOnline === 0) setFlagsFromString(DEFAULT_INITIAL_OLD_SPACE_FLAG);
}
const WORKER_FILE = 'pdf-text-worker';
/** Name the unavailable-engine error carries. */
const ENGINE_NAME = 'pdf-text-thread';
/** Built at run time so the Next.js bundler does not follow it: only the source-mode thread needs tsx. */
const TSX_REGISTER_SPECIFIER = ['tsx', 'cjs', 'api'].join('/');
/** Most threads at once on high-core hosts (bounded by 1 GiB per isolate); further jobs wait for one. */
export const PDF_TEXT_MAX_POOL = 16;
/** A thread that has read this many documents is replaced, which bounds what a leak in the reader can accumulate. */
const RECYCLE_AFTER_JOBS = 100;
/** The replacement of a thread is started this many jobs before the thread is due, to be warm when it is. */
const REPLACEMENT_LEAD_JOBS = 20;
/** A thread whose replacement is still starting at RECYCLE_AFTER_JOBS reads on, but never beyond this many documents. */
const RECYCLE_LIMIT_JOBS = 2 * RECYCLE_AFTER_JOBS;
/** A thread idle this long is stopped (aligned with helper-process and edge-ocr warm retention). */
const IDLE_MS = 60_000;
/** Maximum consecutive crash respawns for the resident warm thread before stopping automatic respawn. */
export const PDF_TEXT_MAX_RESIDENT_RESPAWNS = 3;
/**
 * Jobs that may wait for a thread. Every thread is busy when a job waits, so a queue that grows is a service that is behind; a job past
 * this many is refused at once with an unavailable engine (503), which a caller or a queue worker retries, instead of holding its document.
 */
export const PDF_TEXT_MAX_QUEUED_JOBS = 64;

export interface WarmPdfTextHostOptions {
  /** Keeps one warmed thread resident across idle periods instead of retiring it after IDLE_MS. Default true. */
  resident?: boolean;
  /** Preloads the embedded-image reader (pdf-lib) during warm-up. Default true. */
  images?: boolean;
}

type WorkerEntry = { kind: 'compiled'; file: string } | { kind: 'source'; bootstrap: string };

interface WorkerReply {
  ok: boolean;
  result?: PdfTextJobResult;
  message?: string;
  kind?: PdfTextFailureKind;
}

interface ActiveJob {
  resolve(result: PdfTextJobResult): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  queued: QueuedJob;
  /** Stops listening to the thread for this job's reply: a reply that comes after the job ended is not its. */
  detach(): void;
}

interface PooledThread {
  worker: Worker;
  active: ActiveJob | null;
  jobs: number;
  idleTimer: NodeJS.Timeout | null;
  /** The thread started to take over from this one; it has read no user document. */
  replacement: PooledThread | null;
  /** Whether the thread has read a document that asks for images, so that its replacement loads the image reader too. */
  readImages: boolean;
  /** Callers waiting for this warming thread to report ready or terminate. */
  readyWaiters: Array<(ready: boolean) => void>;
}

interface QueuedJob {
  /** The caller's document; it is copied when a thread takes the job, so a waiting job holds no second copy. */
  pdf: Buffer;
  job: PdfTextJob;
  resolve(result: PdfTextJobResult): void;
  reject(error: unknown): void;
}

/** The deadline in milliseconds: the validated environment override or default from CONFIG_SCHEMA. */
export function pdfTextDeadlineMs(): number {
  return readConfigVar(PDF_TEXT_DEADLINE_ENV);
}

export function defaultPdfTextPoolLimit(
  cores: number = availableCpus(),
  memoryBytes: number = availableMemoryBytes()
): number {
  const memoryBound = Math.max(1, Math.floor(memoryBytes / (THREAD_HEAP_LIMIT_MB * 1024 * 1024)));
  return Math.max(1, Math.min(PDF_TEXT_MAX_POOL, cores, memoryBound));
}

function poolLimit(): number {
  return defaultPdfTextPoolLimit();
}

function resolveWorkerEntry(): WorkerEntry {
  const compiledCandidates = [path.join(__dirname, `${WORKER_FILE}.js`), path.join(process.cwd(), 'dist', `${WORKER_FILE}.js`)];
  const compiled = compiledCandidates.find((candidate) => fs.existsSync(candidate));

  const sourceCandidates = [
    path.join(__dirname, `${WORKER_FILE}.ts`),
    path.join(process.cwd(), 'src', 'lib', 'conversions', `${WORKER_FILE}.ts`),
  ];
  const source = sourceCandidates.find((candidate) => fs.existsSync(candidate));
  let tsxApi: string | null = null;
  try {
    tsxApi = createRequire(path.join(process.cwd(), 'package.json')).resolve(TSX_REGISTER_SPECIFIER);
  } catch {
    tsxApi = null;
  }
  if (compiled && !(tsxApi && olderThanSource(compiled, source))) return { kind: 'compiled', file: compiled };
  if (source && tsxApi) {
    return { kind: 'source', bootstrap: `require(${JSON.stringify(tsxApi)}).register(); require(${JSON.stringify(source)});` };
  }
  throw new EngineUnavailableError(
    ENGINE_NAME,
    `build ${WORKER_FILE}.js with "npm run build:pdf-text-worker" or install the development dependencies`
  );
}

/** Gives the threshold back when the thread's heap exists (it is online) or it never will be (it failed or ended). */
function releaseWhenHeapExists(worker: Worker): void {
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseInitialOldSpace();
  };
  for (const event of ['online', 'error', 'exit'] as const) worker.once(event, release);
}

function startWorker(entry: WorkerEntry, warmUp: boolean, images: boolean): Worker {
  const options = {
    resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_LIMIT_MB, maxYoungGenerationSizeMb: THREAD_YOUNG_LIMIT_MB },
    workerData: { warmUp, images },
    env: getSanitizedEnvironment(),
  };
  holdInitialOldSpace();
  let worker: Worker;
  try {
    // The bundle needs no loader: a thread inherits its parent's `--import`, and under the TypeScript loader of a development or
    // benchmark process the bundle's own modules would be loaded through it (450 ms to start instead of 125 ms).
    worker = entry.kind === 'compiled' ? new Worker(entry.file, { ...options, execArgv: [] }) : new Worker(entry.bootstrap, { eval: true, ...options });
  } catch (error) {
    releaseInitialOldSpace();
    throw new EngineUnavailableError(ENGINE_NAME, `the thread could not be started: ${error instanceof Error ? error.message : String(error)}`);
  }
  releaseWhenHeapExists(worker);
  return worker;
}

/** The error for a failure the thread reported through its `error` event. */
function threadFailure(error: Error & { code?: string }): Error {
  if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') return new PdfTextGeometryError('PDF text extraction exceeded its memory limit.');
  return new EngineUnavailableError(ENGINE_NAME, `the thread failed: ${error.message}`);
}

const threads = new Set<PooledThread>();
const idleThreads: PooledThread[] = [];
/** Replacements that are still warming up: they take no job, and do not count against the pool limit. */
const warming = new Set<PooledThread>();
const queue: QueuedJob[] = [];
let residentEnabled = false;
let residentImages = true;
let residentCrashRespawns = 0;

function resolveReadyWaiters(thread: PooledThread, ready: boolean): void {
  const waiters = thread.readyWaiters.splice(0);
  for (const notify of waiters) notify(ready);
}

function retire(thread: PooledThread): boolean {
  if (thread.idleTimer) clearTimeout(thread.idleTimer);
  thread.idleTimer = null;
  const wasTracked = threads.delete(thread);
  warming.delete(thread);
  const at = idleThreads.indexOf(thread);
  if (at >= 0) idleThreads.splice(at, 1);
  resolveReadyWaiters(thread, false);
  void thread.worker.terminate();
  return wasTracked;
}

function settle(thread: PooledThread, action: (job: ActiveJob) => void): void {
  const job = thread.active;
  if (!job) return;
  thread.active = null;
  clearTimeout(job.timer);
  job.detach();
  action(job);
}

function hasResidentIdleThread(excluding?: PooledThread): boolean {
  return idleThreads.some((candidate) => candidate !== excluding && candidate.idleTimer === null);
}

function promoteIdleToResident(): boolean {
  if (!residentEnabled || hasResidentIdleThread()) return false;
  const candidate = idleThreads[0];
  if (!candidate) return false;
  if (candidate.idleTimer) clearTimeout(candidate.idleTimer);
  candidate.idleTimer = null;
  return true;
}

function ensureResidentThread(fromCrash: boolean): void {
  if (!residentEnabled || queue.length > 0) return;
  if (promoteIdleToResident() || threads.size > 0) return;
  if (fromCrash) {
    if (residentCrashRespawns >= PDF_TEXT_MAX_RESIDENT_RESPAWNS) return;
    residentCrashRespawns++;
  }
  try {
    createThread(true, residentImages);
  } catch {
    // A thread that cannot start is reported by the job that needs it.
  }
}

/** An idle thread must not keep the process alive; non-resident threads stop after IDLE_MS without a job. */
function markIdle(thread: PooledThread): void {
  thread.worker.unref?.();
  if (residentEnabled && !hasResidentIdleThread(thread)) {
    thread.idleTimer = null;
    return;
  }
  thread.idleTimer = setTimeout(() => retire(thread), IDLE_MS);
  thread.idleTimer.unref?.();
}

/** Whether the replacement of `thread` is still starting, so that retiring the thread now would leave the next job a cold start. */
function awaitsReplacement(thread: PooledThread): boolean {
  const replacement = thread.replacement;
  return replacement !== null && threads.has(replacement) && warming.has(replacement);
}

/** Starts the thread that takes over from `thread`, unless one is on its way. A thread that cannot start is reported by the job that needs it. */
function startReplacement(thread: PooledThread): void {
  if (thread.replacement && threads.has(thread.replacement)) return;
  try {
    thread.replacement = createThread(true, thread.readImages);
  } catch {
    thread.replacement = null;
  }
}

function release(thread: PooledThread): void {
  // A thread that was retired (its job overran, or it was stopped) is ending: a reply that still reaches here must not put it back.
  if (!threads.has(thread)) return;
  residentCrashRespawns = 0;
  thread.jobs++;
  if (thread.jobs >= RECYCLE_AFTER_JOBS - REPLACEMENT_LEAD_JOBS) startReplacement(thread);
  const due = thread.jobs >= RECYCLE_LIMIT_JOBS || (thread.jobs >= RECYCLE_AFTER_JOBS && !awaitsReplacement(thread));
  if (due) {
    retire(thread);
  } else {
    markIdle(thread);
    idleThreads.push(thread);
  }
  startQueued();
  if (due) ensureResidentThread(false);
}

/** A warm replacement joins the pool behind the idle threads, so the thread it replaces keeps the jobs until it is retired. */
function joinPool(thread: PooledThread): void {
  if (!threads.has(thread)) return;
  residentCrashRespawns = 0;
  warming.delete(thread);
  markIdle(thread);
  idleThreads.unshift(thread);
  resolveReadyWaiters(thread, true);
  startQueued();
}

function createThread(replacement = false, loadImageReader = false): PooledThread {
  const worker = startWorker(resolveWorkerEntry(), replacement, loadImageReader);
  const thread: PooledThread = { worker, active: null, jobs: 0, idleTimer: null, replacement: null, readImages: loadImageReader, readyWaiters: [] };
  worker.once('error', (error: Error & { code?: string }) => {
    const failure = threadFailure(error);
    const removed = retire(thread);
    settle(thread, (job) => job.reject(failure));
    startQueued();
    if (removed) ensureResidentThread(true);
  });
  worker.once('exit', (code) => {
    const removed = retire(thread);
    settle(thread, (job) => job.reject(new EngineUnavailableError(ENGINE_NAME, `the thread exited without a result (code ${code})`)));
    startQueued();
    if (removed) ensureResidentThread(true);
  });
  threads.add(thread);
  if (replacement) {
    warming.add(thread);
    worker.unref?.();
    worker.once('message', () => joinPool(thread));
  }
  return thread;
}

function dispatch(thread: PooledThread, queued: QueuedJob): void {
  if (thread.idleTimer) clearTimeout(thread.idleTimer);
  thread.idleTimer = null;
  const deadlineMs = Math.min(pdfTextDeadlineMs(), queued.job.deadlineMs ?? Infinity);
  const timer = setTimeout(() => {
    const removed = retire(thread);
    settle(thread, (job) => job.reject(new PdfTextGeometryError(`PDF text extraction exceeded its ${deadlineMs} ms limit.`)));
    startQueued();
    if (removed) ensureResidentThread(true);
  }, deadlineMs);
  const onReply = (reply: WorkerReply): void => {
    settle(thread, (job) => {
      if (reply.ok && reply.result) job.resolve(reply.result);
      else job.reject(pdfTextFailure(reply.kind, reply.message ?? 'PDF text extraction failed.'));
    });
    release(thread);
  };
  thread.active = { resolve: queued.resolve, reject: queued.reject, timer, queued, detach: () => thread.worker.off('message', onReply) };
  if (queued.job.images === true) thread.readImages = true;
  thread.worker.ref?.();
  thread.worker.once('message', onReply);
  // A private copy, made now that a thread takes the job: transferring the caller's (possibly pooled or shared) memory would detach it.
  const bytes = new Uint8Array(queued.pdf.byteLength);
  bytes.set(queued.pdf);
  thread.worker.postMessage({ bytes, job: queued.job }, [bytes.buffer]);
}

/** Starts as many waiting jobs as there are threads for. */
function startQueued(): void {
  while (queue.length > 0) {
    let thread = idleThreads.pop();
    if (!thread && threads.size - warming.size < poolLimit()) {
      const next = queue[0];
      try {
        thread = createThread();
      } catch (error) {
        queue.shift();
        next.reject(error);
        continue;
      }
    }
    if (!thread) return;
    const queued = queue.shift() as QueuedJob;
    dispatch(thread, queued);
  }
}

function awaitThreadReady(thread: PooledThread): Promise<boolean> {
  if (!warming.has(thread)) return Promise.resolve(threads.has(thread));
  return new Promise<boolean>((resolve) => {
    thread.readyWaiters.push(resolve);
  });
}

/**
 * Starts one warm PDF text worker thread ahead of the first request and optionally keeps one
 * idle thread resident for long-lived worker daemons. The warming and idle thread stays unrefed
 * so CLI scripts and test runners can exit without waiting, and `shutdownPdfTextThreads` stops it.
 */
export function warmPdfTextHost(options: WarmPdfTextHostOptions = {}): Promise<boolean> {
  const resident = options.resident !== false;
  const images = options.images !== false;
  residentEnabled = resident;
  residentImages = images;
  residentCrashRespawns = 0;
  if (resident) promoteIdleToResident();
  if (idleThreads.length > 0) return Promise.resolve(true);
  const existingWarming = [...warming][0];
  if (existingWarming) return awaitThreadReady(existingWarming);
  if (threads.size > 0) return Promise.resolve(true);
  let thread: PooledThread;
  try {
    thread = createThread(true, images);
  } catch {
    return Promise.resolve(false);
  }
  return awaitThreadReady(thread);
}

/** Stops every thread, idle or busy; a busy thread's job fails. Used when the process shuts down and between tests. */
export function shutdownPdfTextThreads(): void {
  residentEnabled = false;
  residentCrashRespawns = 0;
  for (const thread of [...threads]) {
    retire(thread);
    settle(thread, (job) => job.reject(new EngineUnavailableError(ENGINE_NAME, 'the thread was stopped')));
  }
  for (const queued of queue.splice(0)) queued.reject(new EngineUnavailableError(ENGINE_NAME, 'the thread was stopped'));
}

/** Ends a job its caller gave up on: a waiting job leaves the queue, a running one stops its thread (the thread's state is then unknown). */
function abortJob(queued: QueuedJob, reason: unknown): void {
  const waiting = queue.indexOf(queued);
  if (waiting >= 0) {
    queue.splice(waiting, 1);
    queued.reject(reason);
    return;
  }
  const running = [...threads].find((thread) => thread.active?.queued === queued);
  if (!running) return;
  const removed = retire(running);
  settle(running, (job) => job.reject(reason));
  startQueued();
  if (removed) ensureResidentThread(false);
}

/**
 * @returns the job result.
 * @throws PdfTextGeometryError when the document is rejected, runs out of memory or exceeds the deadline.
 * @throws EncryptedOfficeDocumentError when the document needs a password.
 * @throws PayloadLimitError when the document has more pages than can be read.
 * @throws EngineUnavailableError when the thread cannot run: no entry exists, it cannot be started, it dies, or PDF_TEXT_MAX_QUEUED_JOBS jobs already wait.
 * @throws the reason of `signal` when it aborts before the job ends; a running job's thread is stopped.
 */
export function runPdfTextJobInThread(pdf: Buffer, job: PdfTextJob, signal?: AbortSignal): Promise<PdfTextJobResult> {
  return new Promise<PdfTextJobResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    // Jobs are started as they arrive, so a waiting job means that every thread is busy.
    if (queue.length >= PDF_TEXT_MAX_QUEUED_JOBS) {
      reject(new EngineUnavailableError(ENGINE_NAME, `${queue.length} jobs are already waiting for a thread (limit ${PDF_TEXT_MAX_QUEUED_JOBS})`));
      return;
    }
    const queued: QueuedJob = { pdf, job, resolve, reject };
    if (signal) {
      const onAbort = (): void => abortJob(queued, signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      const settled = (): void => signal.removeEventListener('abort', onAbort);
      queued.resolve = (result) => {
        settled();
        resolve(result);
      };
      queued.reject = (error) => {
        settled();
        reject(error);
      };
    }
    queue.push(queued);
    startQueued();
  });
}
