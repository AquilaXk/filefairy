import fs from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * How the worker thread that reads a PDF's text layer fails. Hostile input (a deadline overrun, running out
 * of memory, a document the reader rejects) is the caller's fault and a typed 400; an environment that
 * cannot start the thread, or a thread that dies on its own, is the service's and a typed 503.
 */

const fake = vi.hoisted(() => {
  class FakeWorker {
    readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    terminated = false;
    readonly posted: unknown[] = [];
    constructor(...args: unknown[]) {
      state.calls.push(args);
      state.events.push('worker');
      if (state.construct) state.construct();
      state.instances.push(this);
    }
    once(event: string, handler: (...args: unknown[]) => void): this {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      return this;
    }
    off(event: string, handler: (...args: unknown[]) => void): this {
      this.handlers.set(event, (this.handlers.get(event) ?? []).filter((candidate) => candidate !== handler));
      return this;
    }
    emit(event: string, ...args: unknown[]): void {
      // `once`: a handler runs for the first event only.
      const handlers = this.handlers.get(event) ?? [];
      this.handlers.delete(event);
      for (const handler of handlers) handler(...args);
    }
    postMessage(message: unknown): void {
      this.posted.push(message);
    }
    ref(): void {
      this.refCount++;
    }
    unref(): void {
      this.unrefCount++;
    }
    refCount = 0;
    unrefCount = 0;
    terminate(): Promise<number> {
      this.terminated = true;
      // A stopped thread ends with an `exit` event, a moment later (or when the test says, to put a reply before it).
      if (!state.holdExit) queueMicrotask(() => this.emit('exit', 1));
      return Promise.resolve(0);
    }
  }
  /** What the threads the host started were given, and whether starting one should fail. */
  const state = {
    instances: [] as FakeWorker[],
    construct: null as (() => void) | null,
    /** Whether a stopped thread waits for the test to emit its `exit`. */
    holdExit: false,
    calls: [] as unknown[][],
    /** What the host did, in order: the V8 flags it set and the threads it started. */
    events: [] as string[],
  };
  return { FakeWorker, state };
});

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return { ...actual, Worker: fake.FakeWorker };
});

vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return { ...actual, setFlagsFromString: (flags: string) => void fake.state.events.push(`flag ${flags}`) };
});

import { convertFile } from '../src/lib/conversions/index';
import {
  defaultPdfTextPoolLimit,
  PDF_TEXT_MAX_RESIDENT_RESPAWNS,
  runPdfTextJobInThread,
  shutdownPdfTextThreads,
  warmPdfTextHost,
} from '../src/lib/conversions/pdf-text-host';
import type { PdfTextJob } from '../src/lib/conversions/pdf-text-types';
import { inspectPdfPagesTextDensity } from '../src/lib/conversions/ocr';
import { extractPdfTextLayerPages, PdfTextGeometryError } from '../src/lib/conversions/pdf-text-geometry';
import { EngineUnavailableError, typedFailureOf } from '../src/lib/types';
import { rawPdf, run } from './helpers/raw-pdf';

const DEADLINE_ENV = 'EASYCONVERT_PDF_TEXT_DEADLINE_MS';
const SHORT_DEADLINE_MS = 50;
const OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';
const CRASH_EXIT_CODE = 1;
const THREAD_STARTED_POLL_MS = 5;
const THREAD_STARTED_TIMEOUT_MS = 2_000;

const pdf = (): Buffer => rawPdf([{ width: 200, height: 100, content: run('Hello world', 10, 50, 12) }]);

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (err: unknown) => err
  );
}

/** The thread the host started, once it has. */
async function startedThread(): Promise<InstanceType<typeof fake.FakeWorker>> {
  await vi.waitFor(
    () => {
      if (fake.state.instances.length === 0) throw new Error('the thread has not started');
    },
    { timeout: THREAD_STARTED_TIMEOUT_MS, interval: THREAD_STARTED_POLL_MS }
  );
  return fake.state.instances[0];
}

beforeEach(() => {
  fake.state.instances = [];
  fake.state.calls = [];
  fake.state.events = [];
  fake.state.construct = null;
  fake.state.holdExit = false;
});

afterEach(() => {
  delete process.env[DEADLINE_ENV];
  vi.restoreAllMocks();
  // Threads are kept between jobs; every test starts without any. A thread held in its ending is let go.
  fake.state.holdExit = false;
  shutdownPdfTextThreads();
  for (const thread of fake.state.instances) thread.emit('exit', 1);
});

describe('worker thread failures', () => {
  it('maps a thread that cannot be started to an unavailable engine', async () => {
    fake.state.construct = () => {
      throw new Error('resource exhausted');
    };
    const err = await failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect((err as EngineUnavailableError).engineName).toBe('pdf-text-thread');
    expect((err as Error).message).toContain('resource exhausted');
  });

  it('maps an error the thread raises on its own to an unavailable engine', async () => {
    const pending = failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    (await startedThread()).emit('error', Object.assign(new Error('segmentation fault'), { code: 'ERR_WORKER_UNSERIALIZABLE_ERROR' }));
    const err = await pending;
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect((err as Error).message).toBe("Engine 'pdf-text-thread' is unavailable: the thread failed: segmentation fault");
  });

  it('maps a thread that exits without a reply to an unavailable engine', async () => {
    const pending = failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    (await startedThread()).emit('exit', CRASH_EXIT_CODE);
    const err = await pending;
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect((err as Error).message).toContain(`code ${CRASH_EXIT_CODE}`);
  });

  it('keeps running out of memory on a document a typed 400', async () => {
    const pending = failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    (await startedThread()).emit('error', Object.assign(new Error('out of memory'), { code: OUT_OF_MEMORY }));
    const err = await pending;
    expect(err).toBeInstanceOf(PdfTextGeometryError);
    expect((err as PdfTextGeometryError).status).toBe(400);
    expect((err as Error).message).toBe('PDF text extraction exceeded its memory limit.');
  });

  it('keeps the deadline a typed 400 and stops the thread', async () => {
    process.env[DEADLINE_ENV] = String(SHORT_DEADLINE_MS);
    const err = await failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    expect(err).toBeInstanceOf(PdfTextGeometryError);
    expect((err as Error).message).toBe(`PDF text extraction exceeded its ${SHORT_DEADLINE_MS} ms limit.`);
    expect((await startedThread()).terminated).toBe(true);
  });

  it('ends a job at its own deadline when that is shorter than the limit of the host', async () => {
    const err = await failure(runPdfTextJobInThread(pdf(), { geometry: [1], deadlineMs: SHORT_DEADLINE_MS }));
    expect(err).toBeInstanceOf(PdfTextGeometryError);
    expect((err as Error).message).toBe(`PDF text extraction exceeded its ${SHORT_DEADLINE_MS} ms limit.`);
    expect((await startedThread()).terminated).toBe(true);
  });

  it('does not let a job lengthen the limit of the host', async () => {
    process.env[DEADLINE_ENV] = String(SHORT_DEADLINE_MS);
    const err = await failure(runPdfTextJobInThread(pdf(), { geometry: [1], deadlineMs: 600_000 }));
    expect((err as Error).message).toBe(`PDF text extraction exceeded its ${SHORT_DEADLINE_MS} ms limit.`);
  });

  it('keeps a document the reader rejects a typed 400', async () => {
    const pending = failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    (await startedThread()).emit('message', { ok: false, message: 'PDF page 1 has more than 100000 text items.' });
    const err = await pending;
    expect(err).toBeInstanceOf(PdfTextGeometryError);
    expect((err as Error).message).toBe('PDF page 1 has more than 100000 text items.');
  });
});

/** A reply a thread sends for a finished job. */
const OK_REPLY = { ok: true, result: { content: [], fonts: [], geometry: new Map(), analyses: [] } };
const WAITING_JOBS_LIMIT = 64;
const MIB = 1024 * 1024;

describe('a job that ends before its thread replies', () => {
  it('does not take a thread that overran its deadline back into the pool when its reply comes late', async () => {
    process.env[DEADLINE_ENV] = String(SHORT_DEADLINE_MS);
    fake.state.holdExit = true;
    const overrun = await failure(runPdfTextJobInThread(pdf(), { geometry: [1] }));
    expect(overrun).toBeInstanceOf(PdfTextGeometryError);
    const stopped = await startedThread();
    expect(stopped.terminated).toBe(true);

    // The thread answered just before it was stopped; its reply is delivered while it is ending.
    stopped.emit('message', OK_REPLY);
    delete process.env[DEADLINE_ENV];
    const next = runPdfTextJobInThread(pdf(), { geometry: [1] });
    await vi.waitFor(() => expect(fake.state.instances).toHaveLength(2), { timeout: THREAD_STARTED_TIMEOUT_MS, interval: THREAD_STARTED_POLL_MS });
    expect(stopped.posted).toHaveLength(1);

    stopped.emit('exit', 1);
    fake.state.instances[1].emit('message', OK_REPLY);
    await expect(next).resolves.toBe(OK_REPLY.result);
  });

  it('leaves no listener on a thread that overran its deadline', async () => {
    process.env[DEADLINE_ENV] = String(SHORT_DEADLINE_MS);
    fake.state.holdExit = true;
    await failure(runPdfTextJobInThread(pdf(), { geometry: [1] }));
    expect(((await startedThread()).handlers.get('message') ?? []).length).toBe(0);
  });
});

describe('the jobs that wait for a thread', () => {
  it(`refuses a job past ${WAITING_JOBS_LIMIT} waiting with an unavailable engine, and keeps the others`, async () => {
    const poolCap = defaultPdfTextPoolLimit();
    const totalSubmitted = poolCap + WAITING_JOBS_LIMIT + 1;
    const jobs: Array<Promise<unknown>> = [];
    for (let at = 0; at < totalSubmitted; at++) jobs.push(failure(runPdfTextJobInThread(pdf(), { geometry: [1] })));
    const threads = fake.state.instances.length;
    const refused = totalSubmitted - threads - WAITING_JOBS_LIMIT;
    const early = await Promise.race([Promise.all(jobs.slice(-refused)), new Promise((resolve) => setTimeout(() => resolve('pending'), THREAD_STARTED_TIMEOUT_MS))]);
    expect(early).not.toBe('pending');
    for (const err of early as unknown[]) {
      expect(err).toBeInstanceOf(EngineUnavailableError);
      expect(typedFailureOf(err)).toEqual({ status: 503, code: 'engine_unavailable' });
      expect((err as Error).message).toContain(`limit ${WAITING_JOBS_LIMIT}`);
    }
    // The ones before are still waiting for a thread.
    expect(await Promise.race([jobs[0], Promise.resolve('waiting')])).toBe('waiting');
  });

  it('does not copy the document of a job that waits', async () => {
    const big = Buffer.alloc(40 * MIB, 1);
    big.write('%PDF-1.7\n');
    const before = process.memoryUsage().arrayBuffers;
    const jobs: Array<Promise<unknown>> = [];
    for (let at = 0; at < 20; at++) jobs.push(failure(runPdfTextJobInThread(big, { geometry: [1] })));
    const copied = (process.memoryUsage().arrayBuffers - before) / MIB;
    const threads = fake.state.instances.length;
    // One copy for each thread that took a job, none for the jobs behind them.
    expect(copied).toBeLessThan((threads + 1) * 40 + 20);
    shutdownPdfTextThreads();
    await Promise.all(jobs);
  });

  it('removes a waiting job whose signal aborts, and never gives it a thread', async () => {
    const controller = new AbortController();
    const poolCap = defaultPdfTextPoolLimit();
    const filler: Array<Promise<unknown>> = [];
    for (let at = 0; at < poolCap; at++) filler.push(failure(runPdfTextJobInThread(pdf(), { geometry: [1] })));
    const threads = fake.state.instances.length;
    const waiting = failure(runPdfTextJobInThread(pdf(), { geometry: [1] }, controller.signal));
    const reason = new Error('the caller gave up');
    controller.abort(reason);
    await expect(waiting).resolves.toBe(reason);
    // A thread that finishes now takes the next job, not the aborted one.
    fake.state.instances[0].emit('message', OK_REPLY);
    await vi.waitFor(() => expect(fake.state.instances[0].posted.length).toBeGreaterThanOrEqual(1));
    expect(fake.state.instances.flatMap((instance) => instance.posted)).toHaveLength(threads);
    shutdownPdfTextThreads();
    await Promise.all(filler);
  });

  it('stops the thread of a running job whose signal aborts', async () => {
    const controller = new AbortController();
    const running = failure(runPdfTextJobInThread(pdf(), { geometry: [1] }, controller.signal));
    const thread = await startedThread();
    const reason = new Error('the caller gave up');
    controller.abort(reason);
    await expect(running).resolves.toBe(reason);
    expect(thread.terminated).toBe(true);
  });

  it('refuses a job whose signal has already aborted without starting a thread', async () => {
    const reason = new Error('already gone');
    const err = await failure(runPdfTextJobInThread(pdf(), { geometry: [1] }, AbortSignal.abort(reason)));
    expect(err).toBe(reason);
    expect(fake.state.instances).toHaveLength(0);
  });
});

describe('without a worker entry', () => {
  it('reports an unavailable engine instead of reading the document without a deadline', async () => {
    const real = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => (String(candidate).includes('pdf-text-worker') ? false : real(candidate)));
    const err = await failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect((err as EngineUnavailableError).engineName).toBe('pdf-text-thread');
    expect((err as Error).message).toContain('npm run build:pdf-text-worker');
    expect(fake.state.instances).toHaveLength(0);
  });
});

describe('the entry of the thread', () => {
  const startedWith = async (existing: (candidate: string) => boolean): Promise<[unknown, { execArgv?: string[] }]> => {
    const real = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => (String(candidate).includes('pdf-text-worker') ? existing(String(candidate)) : real(candidate)));
    void failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    await startedThread();
    const [entry, options] = fake.state.calls[0] as [unknown, { execArgv?: string[] }];
    return [entry, options];
  };

  it('starts the bundle without the execArgv of its parent, so a loader of the parent does not load the bundle', async () => {
    const [entry, options] = await startedWith((candidate) => candidate.endsWith('pdf-text-worker.js'));
    expect(String(entry)).toMatch(/pdf-text-worker\.js$/);
    expect(options.execArgv).toEqual([]);
  });

  it('starts the source through the loader it registers itself, with the execArgv of its parent', async () => {
    const [entry, options] = await startedWith((candidate) => candidate.endsWith('pdf-text-worker.ts'));
    expect(String(entry)).toContain('.register()');
    expect(options).not.toHaveProperty('execArgv');
  });
});

describe('the heap of a new thread', () => {
  const SET = 'flag --initial-old-space-size=128';
  const RESTORED = 'flag --initial-old-space-size=0';

  it('starts with an old-generation threshold of 128 MB, set before the thread is made, and keeps the heap limit', async () => {
    void failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    await startedThread();
    expect(fake.state.events).toEqual([SET, 'worker']);
    const options = fake.state.calls[0][1] as { resourceLimits: { maxOldGenerationSizeMb: number } };
    expect(options.resourceLimits.maxOldGenerationSizeMb).toBe(1024);
  });

  it('gives the default threshold back once the thread is online, so threads of other modules do not inherit it', async () => {
    void failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    const thread = await startedThread();
    thread.emit('online');
    expect(fake.state.events).toEqual([SET, 'worker', RESTORED]);
    thread.emit('exit', 0);
    expect(fake.state.events).toEqual([SET, 'worker', RESTORED]);
  });

  it('gives it back when the thread fails before it is online, and when it cannot be made', async () => {
    void failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    (await startedThread()).emit('error', Object.assign(new Error('segmentation fault'), { code: 'ERR_WORKER_UNSERIALIZABLE_ERROR' }));
    expect(fake.state.events).toEqual([SET, 'worker', RESTORED]);
    fake.state.events = [];
    fake.state.construct = () => {
      throw new Error('resource exhausted');
    };
    await failure(extractPdfTextLayerPages(pdf(), new Set([1])));
    // The stand-in records the start before it fails, as a real constructor that throws has begun to make the thread.
    expect(fake.state.events).toEqual([SET, 'worker', RESTORED]);
  });

  it('keeps the threshold while any thread is still starting, and gives it back once for the last one', async () => {
    vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    const first = runPdfTextJobInThread(pdf(), { geometry: 'none', content: true });
    const second = runPdfTextJobInThread(pdf(), { geometry: 'none', content: true });
    void failure(first);
    void failure(second);
    const [one, two] = fake.state.instances;
    expect(fake.state.events).toEqual([SET, 'worker', 'worker']);
    one.emit('online');
    expect(fake.state.events).toEqual([SET, 'worker', 'worker']);
    two.emit('online');
    expect(fake.state.events).toEqual([SET, 'worker', 'worker', RESTORED]);
  });
});

describe('density analysis', () => {
  it('reads the text density on the worker thread, under the same deadline', async () => {
    const pending = inspectPdfPagesTextDensity(pdf(), 15);
    const thread = await startedThread();
    expect((thread.posted[0] as { job: unknown }).job).toEqual({ densityThreshold: 15, geometry: 'none' });
    const analysis = { pageNumber: 1, width: 200, height: 100, charCount: 10, wordCount: 2, hasTextLayer: false, text: 'Hello world' };
    thread.emit('message', { ok: true, result: { analyses: [analysis], geometry: new Map(), content: [], fonts: [] } });
    await expect(pending).resolves.toEqual([analysis]);
  });

  it('does not hide an unavailable engine behind the best-effort reading of a PDF source', async () => {
    fake.state.construct = () => {
      throw new Error('resource exhausted');
    };
    const err = await failure(convertFile(pdf(), 'pdf', 'txt', {}, 'doc.pdf'));
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect((err as EngineUnavailableError).engineName).toBe('pdf-text-thread');
    expect((err as Error).message).toBe("Engine 'pdf-text-thread' is unavailable: the thread could not be started: resource exhausted");
  });

  it('refuses a PDF whose text layer the reader rejects with a typed 400, not a guess', async () => {
    const pending = failure(convertFile(pdf(), 'pdf', 'txt', {}, 'doc.pdf'));
    (await startedThread()).emit('message', { ok: false, message: 'PDF text geometry could not be read: damaged' });
    const err = await pending;
    expect(err).toBeInstanceOf(PdfTextGeometryError);
    expect((err as PdfTextGeometryError).status).toBe(400);
    expect((err as Error).message).toBe('PDF text geometry could not be read: damaged');
  });
});

/**
 * A thread that nears its retirement starts its replacement ahead, so the job after the retirement does not wait for a
 * thread to start (about 200 ms against 5 ms for a document): the old thread is retired when the replacement has said it
 * is ready, and the replacement takes no job before that.
 */
describe('replacing a thread that has read many documents', () => {
  type Thread = InstanceType<typeof fake.FakeWorker>;
  const REPLACEMENT_STARTS_AFTER_JOBS = 80;
  const RETIRED_AFTER_JOBS = 100;
  const RETIRED_AT_LATEST_AFTER_JOBS = 200;
  const reply = { ok: true, result: { analyses: [], geometry: new Map(), content: [], fonts: [] } };
  const textJob = { geometry: 'none', content: true } as const;
  const imageJob = { geometry: 'none', content: true, images: true } as const;

  /** Reads `count` documents on `thread`, answering each one. */
  async function readDocuments(thread: Thread, count: number, job: PdfTextJob = textJob): Promise<void> {
    for (let read = 0; read < count; read++) {
      const pending = runPdfTextJobInThread(pdf(), job);
      thread.emit('message', reply);
      await pending;
    }
  }

  const workerDataOf = (thread: Thread): { warmUp: boolean; images: boolean } =>
    (fake.state.calls[fake.state.instances.indexOf(thread)][1] as { workerData: { warmUp: boolean; images: boolean } }).workerData;
  const warmUpOf = (thread: Thread): boolean => workerDataOf(thread).warmUp;

  /** The first thread, with the documents it must read before the replacement starts already read. */
  async function oldThreadNearingRetirement(): Promise<Thread> {
    const first = runPdfTextJobInThread(pdf(), textJob);
    const old = await startedThread();
    old.emit('message', reply);
    await first;
    await readDocuments(old, REPLACEMENT_STARTS_AFTER_JOBS - 2);
    expect(fake.state.instances).toHaveLength(1);
    return old;
  }

  it('starts the replacement as a warm-up thread once the old thread has read most of its documents', async () => {
    const old = await oldThreadNearingRetirement();
    await readDocuments(old, 1);
    expect(fake.state.instances).toHaveLength(2);
    expect(warmUpOf(old)).toBe(false);
    expect(warmUpOf(fake.state.instances[1])).toBe(true);
    expect(old.terminated).toBe(false);
  });

  it('does not have the replacement load the image reader when the old thread has read no document that asks for images', async () => {
    const old = await oldThreadNearingRetirement();
    await readDocuments(old, 1);
    expect(workerDataOf(fake.state.instances[1])).toMatchObject({ warmUp: true, images: false });
  });

  it('has the replacement load the image reader when the old thread has read a document that asks for images', async () => {
    const first = runPdfTextJobInThread(pdf(), imageJob);
    const old = await startedThread();
    old.emit('message', reply);
    await first;
    await readDocuments(old, REPLACEMENT_STARTS_AFTER_JOBS - 1);
    expect(fake.state.instances).toHaveLength(2);
    expect(workerDataOf(old).images).toBe(false);
    expect(workerDataOf(fake.state.instances[1])).toMatchObject({ warmUp: true, images: true });
  });

  it('gives a replacement that is still warming no document, and keeps the old thread until it is ready', async () => {
    const old = await oldThreadNearingRetirement();
    await readDocuments(old, RETIRED_AFTER_JOBS - REPLACEMENT_STARTS_AFTER_JOBS + 2);
    const replacement = fake.state.instances[1];
    expect(old.terminated).toBe(false);
    expect(replacement.posted).toHaveLength(0);
    await readDocuments(old, 1);
    expect(old.posted).toHaveLength(RETIRED_AFTER_JOBS + 2);
    expect(replacement.posted).toHaveLength(0);
  });

  it('retires the old thread when the replacement is ready, and gives the next document to the replacement', async () => {
    const old = await oldThreadNearingRetirement();
    await readDocuments(old, RETIRED_AFTER_JOBS - REPLACEMENT_STARTS_AFTER_JOBS + 2);
    const replacement = fake.state.instances[1];
    replacement.emit('message', { ready: true });
    await readDocuments(old, 1);
    expect(old.terminated).toBe(true);
    const pending = runPdfTextJobInThread(pdf(), textJob);
    expect(replacement.posted).toHaveLength(1);
    replacement.emit('message', reply);
    await pending;
    expect(fake.state.instances).toHaveLength(2);
  });

  it('retires the old thread at its limit when the replacement never gets ready', async () => {
    const old = await oldThreadNearingRetirement();
    await readDocuments(old, RETIRED_AT_LATEST_AFTER_JOBS - REPLACEMENT_STARTS_AFTER_JOBS + 1);
    expect(old.terminated).toBe(true);
    expect(old.posted).toHaveLength(RETIRED_AT_LATEST_AFTER_JOBS);
  });

  it('retires the old thread after its limit when no replacement could be started', async () => {
    const old = await oldThreadNearingRetirement();
    fake.state.construct = () => {
      throw new Error('resource exhausted');
    };
    await readDocuments(old, RETIRED_AFTER_JOBS - REPLACEMENT_STARTS_AFTER_JOBS + 1);
    expect(old.terminated).toBe(true);
    expect(old.posted).toHaveLength(RETIRED_AFTER_JOBS);
    expect(fake.state.instances).toHaveLength(1);
  });

  it('does not count a warming replacement against the pool, and stops it with the pool', async () => {
    const old = await oldThreadNearingRetirement();
    await readDocuments(old, 1);
    const replacement = fake.state.instances[1];
    shutdownPdfTextThreads();
    expect(replacement.terminated).toBe(true);
    expect(old.terminated).toBe(true);
  });

  it('scrubs secret environment variables from spawned PDF text worker threads while preserving runtime vars', async () => {
    vi.stubEnv('JOB_SECRET_KEK', 'test-job-kek-placeholder');
    vi.stubEnv('WEBHOOK_SECRET_KEK', 'test-webhook-kek-placeholder');
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379/0');
    vi.stubEnv('STORAGE_SIGNING_SECRET', 'test-storage-signing-placeholder');
    try {
      const pending = runPdfTextJobInThread(pdf(), textJob);
      const thread = await startedThread();
      const [, options] = fake.state.calls[0] as [string, { env?: Record<string, string | undefined> }];
      expect(options.env).toBeDefined();
      expect(options.env).not.toHaveProperty('JOB_SECRET_KEK');
      expect(options.env).not.toHaveProperty('WEBHOOK_SECRET_KEK');
      expect(options.env).not.toHaveProperty('REDIS_URL');
      expect(options.env).not.toHaveProperty('STORAGE_SIGNING_SECRET');
      expect(options.env?.NODE_ENV).toBeTruthy();
      expect(options.env?.PATH).toBeTruthy();
      expect(options.env?.TMPDIR).toBeTruthy();
      thread.emit('message', reply);
      await pending;
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('warmPdfTextHost resident pre-warm (P1-2)', () => {
  const reply = { ok: true, result: { analyses: [], geometry: new Map(), content: [], fonts: [] } };
  const textJob = { geometry: 'none', content: true } as const;

  it('starts one unrefed warm thread with image reader preloaded and resolves true when ready', async () => {
    const warming = warmPdfTextHost();
    expect(fake.state.instances).toHaveLength(1);
    const thread = fake.state.instances[0];
    expect(thread.unrefCount).toBeGreaterThanOrEqual(1);
    const options = fake.state.calls[0][1] as { workerData: { warmUp: boolean; images: boolean } };
    expect(options.workerData).toEqual({ warmUp: true, images: true });

    thread.emit('message', { ready: true });
    await expect(warming).resolves.toBe(true);
    expect(thread.terminated).toBe(false);
  });

  it('keeps the resident idle thread past IDLE_MS while still expiring extra burst threads', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
      const warming = warmPdfTextHost({ resident: true });
      const resident = fake.state.instances[0];
      resident.emit('message', { ready: true });
      await expect(warming).resolves.toBe(true);

      // Two concurrent jobs use the resident thread plus one extra burst thread.
      const job1 = runPdfTextJobInThread(pdf(), textJob);
      const job2 = runPdfTextJobInThread(pdf(), textJob);
      expect(fake.state.instances).toHaveLength(2);
      const burst = fake.state.instances[1];

      resident.emit('message', reply);
      burst.emit('message', reply);
      await Promise.all([job1, job2]);

      await vi.advanceTimersByTimeAsync(65_000);
      expect(resident.terminated).toBe(false);
      expect(burst.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires the warmed thread after IDLE_MS when resident mode is disabled', async () => {
    vi.useFakeTimers();
    try {
      const warming = warmPdfTextHost({ resident: false });
      const thread = fake.state.instances[0];
      thread.emit('message', { ready: true });
      await expect(warming).resolves.toBe(true);

      await vi.advanceTimersByTimeAsync(65_000);
      expect(thread.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds consecutive crash respawns and stops respawning after shutdown', async () => {
    const warming = warmPdfTextHost({ resident: true });
    const first = fake.state.instances[0];
    first.emit('exit', 1);
    await expect(warming).resolves.toBe(false);

    // Crash each respawn until the cap is hit; the pool must not spin-loop.
    for (let attempt = 1; attempt <= PDF_TEXT_MAX_RESIDENT_RESPAWNS; attempt++) {
      expect(fake.state.instances).toHaveLength(attempt + 1);
      fake.state.instances[attempt].emit('exit', 1);
    }
    expect(fake.state.instances).toHaveLength(PDF_TEXT_MAX_RESIDENT_RESPAWNS + 1);

    // Shutdown resets resident mode and terminates any active warm-up without respawning.
    const nextWarm = warmPdfTextHost({ resident: true });
    const beforeShutdown = fake.state.instances.length;
    shutdownPdfTextThreads();
    await expect(nextWarm).resolves.toBe(false);
    expect(fake.state.instances).toHaveLength(beforeShutdown);
  });
});
