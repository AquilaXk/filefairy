import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API_KEY_ENV, MAX_BUSY_RETRIES, MAX_CONSECUTIVE_5XX, MAX_RESPONSE_BYTES } from '../bench/production/config';
import { MissingApiKeyError, ProbeClient, readApiKey, scrubSecret, TransportError } from '../bench/production/client';
import { evaluateGate, emptyBaseline } from '../bench/production/gate';
import { type ProbeOptions, runProbe } from '../bench/production/probe';
import { renderMarkdown } from '../bench/production/report';
import type { SampleCandidate } from '../bench/production/samples';
import type { ProbeTools } from '../bench/production/validate';
import { CONVERT_MS, type ConvertContext, type FakeFormat, type FakeReply, type FakeService, startFakeService } from './helpers/probe-fake-service';

/**
 * The probe against a local stand-in for the service: what it sends and with which key, what it records, how it behaves when the
 * service refuses, fails or asks it to wait, and that the key never reaches a report. No network; sleeps run on a fake clock.
 */

const KEY = 'ec_live_probe_secret_0123456789';
const NO_TOOLS: ProbeTools = { pdfinfo: '', identify: '', magick: '', pdftotext: '', ffmpeg: '', ffprobe: '' };
const FORMATS: FakeFormat[] = [
  { id: 'png', category: 'image', targetFormats: ['jpg', 'pdf'] },
  { id: 'jpg', category: 'image', targetFormats: ['png'] },
  { id: 'pdf', category: 'document', targetFormats: [] },
  { id: 'jpg2', category: 'image', targetFormats: [] },
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-test-'));
let candidates: SampleCandidate[] = [];
let service: FakeService | null = null;

beforeAll(async () => {
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#aa5500' } }).png().toBuffer();
  const jpg = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#0055aa' } }).jpeg().toBuffer();
  fs.writeFileSync(path.join(dir, 'a.png'), png);
  fs.writeFileSync(path.join(dir, 'b.jpg'), jpg);
  candidates = [
    { id: 'a.png', origin: 'fixture', bytes: png.length, format: 'png', emptyInput: false, path: path.join(dir, 'a.png') },
    { id: 'b.jpg', origin: 'fixture', bytes: jpg.length, format: 'jpg', emptyInput: false, path: path.join(dir, 'b.jpg') },
  ];
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  await service?.close();
  service = null;
});

/** A clock whose sleeps return at once and add up, so a test reads how long the probe waited. */
function fakeClock() {
  const clock = { time: 0, now: () => clock.time, sleep: async (ms: number) => void (clock.time += ms) };
  return clock;
}

const OPTIONS: ProbeOptions = { mode: 'manual', concurrency: 1, forceAsync: false, cacheDir: dir, creditReserve: 5, timeCapMs: 60 * 60_000, pollIntervalMs: 1000 };

async function probe(onConvert: ((context: ConvertContext) => FakeReply | undefined) | undefined, extra: Partial<ProbeOptions> = {}, extraService: { health?: (call: number) => number; credits?: number; deleteStatus?: number; formats?: FakeFormat[] } = {}) {
  service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert, ...extraService });
  const clock = fakeClock();
  const lines: string[] = [];
  const sources = (extraService.formats ?? FORMATS).filter((format) => format.targetFormats.length > 0);
  const known = sources.map((format): SampleCandidate => ({ ...candidates[0], id: `${format.id}.sample`, format: format.id }));
  const report = await runProbe({ ...OPTIONS, ...extra }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates: extraService.formats === undefined ? candidates : known, commit: 'abc', clock, log: (line) => lines.push(line) });
  return { report, clock, lines, service };
}

describe('the API key', () => {
  it('is required: without it the probe refuses to start and names only the variable', () => {
    expect(() => readApiKey({})).toThrow(MissingApiKeyError);
    expect(() => readApiKey({ [API_KEY_ENV]: '  ' })).toThrow(new RegExp(API_KEY_ENV));
    expect(readApiKey({ [API_KEY_ENV]: ` ${KEY} ` })).toBe(KEY);
  });

  it('is refused at the command line with exit 2, before anything is sent', () => {
    const env = { ...process.env };
    delete (env as Record<string, unknown>)[API_KEY_ENV];
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'bench/production/run.ts', '--pairs', 'png->jpg', '--base-url', 'http://127.0.0.1:9'], { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8', timeout: 120_000 });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain(API_KEY_ENV);
  }, 130_000);

  it('is scrubbed out of every message the client raises', () => {
    expect(scrubSecret(`fetch failed for ${KEY} twice ${KEY}`, KEY)).toBe('fetch failed for [REDACTED] twice [REDACTED]');
    expect(scrubSecret('nothing', '')).toBe('nothing');
  });

  it('goes to the convert, job and storage routes only, never to the catalogue or the readiness route', async () => {
    const { service: seen } = await probe(undefined, { pairs: ['png->jpg'] });
    const withKey = seen.requests.filter((request) => request.apiKey !== null).map((request) => `${request.method} ${request.path.split('/').slice(0, 4).join('/')}`);
    expect(new Set(withKey)).toEqual(new Set(['POST /api/v1/convert', 'GET /api/storage/file', 'DELETE /api/storage/file']));
    expect(seen.requests.filter((request) => request.path === '/api/formats' || request.path === '/api/health').every((request) => request.apiKey === null)).toBe(true);
  });

  it('never appears in the report, the summary or the log, also when the service echoes it', async () => {
    const echo = (): FakeReply => ({ status: 422, json: { title: 'Unprocessable', detail: `the key ${KEY} is not allowed here`, code: 'unprocessable' } });
    const { report, lines } = await probe(echo, { pairs: ['png->jpg'] });
    const gate = evaluateGate(report, emptyBaseline());
    const everything = [JSON.stringify(report), JSON.stringify(gate), renderMarkdown(report, gate, emptyBaseline()), lines.join('\n')].join('\n');
    expect(everything).not.toContain(KEY);
    expect(report.jobs[0].detail).toContain('[REDACTED]');
  });

  it('is not sent to a download path outside the storage route', async () => {
    service = await startFakeService({ formats: FORMATS, apiKey: KEY });
    const client = new ProbeClient(service.url, KEY);
    for (const bad of ['https://elsewhere.example/api/storage/file/x', '/api/v1/convert', '/api/storage/file/../health', '/api/storage/file/a?x=1']) {
      expect(() => client.download(bad)).toThrow(TransportError);
    }
    expect(service.requests).toEqual([]);
  });

  it('is sent over https or to a loopback host, nowhere else', () => {
    expect(() => new ProbeClient('http://convert.example', KEY)).toThrow(/https/);
    expect(() => new ProbeClient('https://user:pw@convert.example', KEY)).toThrow(/credentials/);
    expect(new ProbeClient('http://localhost:3000', KEY).baseUrl).toBe('http://localhost:3000');
  });
});

describe('a job that works', () => {
  it('is timed in three parts, checked, and deleted on the server after the download', async () => {
    const { report, service: seen } = await probe(undefined, { pairs: ['png->jpg', 'png->pdf', 'jpg->png'] });
    expect(report.jobs.map((job) => [job.pair, job.verdict])).toEqual([['png->jpg', 'ok'], ['png->pdf', 'ok'], ['jpg->png', 'ok']]);
    const [first] = report.jobs;
    expect(first).toMatchObject({ httpStatus: 200, transport: 'sync', attempts: 1, deletion: 'deleted', mimeType: 'image/jpeg', family: 'image>image', input: { id: 'a.png', origin: 'fixture' } });
    expect(first.timing!.convertMs).toBe(CONVERT_MS);
    expect(first.timing!.uploadMs).toBeGreaterThanOrEqual(5);
    expect(first.timing!.downloadMs).toBeGreaterThan(0);
    expect(first.timing!.totalMs).toBeCloseTo(first.timing!.uploadMs + first.timing!.convertMs + first.timing!.downloadMs, 5);
    expect(first.outputBytes).toBeGreaterThan(0);
    expect(seen.deleted).toHaveLength(3);
    expect(seen.stored.size).toBe(0);
    expect(report.stopped).toBeNull();
    expect(report.jobs[0].creditsRemaining).toBe(1000);
  });

  it('is a bad output when the bytes are not of the target format or the download is not the size announced', async () => {
    const wrongBytes = (c: ConvertContext): FakeReply | undefined =>
      c.target === 'jpg' ? { status: 200, json: { size: 5, durationMs: 1, mimeType: 'image/jpeg', downloadUrl: '/api/storage/file/missing' } } : undefined;
    const { report } = await probe(wrongBytes, { pairs: ['png->jpg', 'png->pdf'] });
    expect(report.jobs[0].verdict).toBe('bad-output');
    expect(report.jobs[0].httpStatus).toBe(200);
    expect(report.jobs[1].verdict).toBe('ok');
  });

  it('is judged by the output check of the real-world judge: a PDF that is not one is bad output', async () => {
    const garbage = (): FakeReply => ({ status: 200, json: { size: 24, mimeType: 'application/pdf', durationMs: 3, downloadUrl: '/api/storage/file/k1' } });
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert: garbage });
    service.stored.set('k1', { bytes: Buffer.from('this is not a pdf at all'), mimeType: 'application/pdf' });
    const report = await runProbe({ ...OPTIONS, pairs: ['png->pdf'] }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc', clock: fakeClock() });
    expect(report.jobs[0]).toMatchObject({ verdict: 'bad-output' });
    expect(report.jobs[0].validation?.problem).toMatch(/do not match pdf/);
  });

  it('keeps the result for the retention sweep when the delete route refuses, and says so', async () => {
    const { report } = await probe(undefined, { pairs: ['png->jpg'] }, { deleteStatus: 403 });
    expect(report.jobs[0]).toMatchObject({ verdict: 'ok', deletion: 'kept' });
  });

  it('follows a 202 to the finished job and reads the result from there', async () => {
    const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).jpeg().toBuffer();
    service = await startFakeService({
      formats: FORMATS,
      apiKey: KEY,
      onConvert: () => ({ status: 202, headers: { location: '/api/v1/jobs/job_1' }, json: { success: true, status: 'accepted', jobId: 'job_1' } }),
    });
    service.stored.set('queued', { bytes, mimeType: 'image/jpeg' });
    service.jobs.set('job_1', { status: 200, json: { status: 'active' } });
    let polls = 0;
    const jobs = service.jobs;
    const read = jobs.get.bind(jobs);
    jobs.get = (id: string) => {
      polls += 1;
      if (polls === 2) jobs.set(id, { status: 200, json: { status: 'completed', result: { downloadUrl: '/api/storage/file/queued', size: bytes.length, mimeType: 'image/jpeg' } } });
      return read(id);
    };
    const clock = fakeClock();
    const report = await runProbe({ ...OPTIONS, pairs: ['png->jpg'], forceAsync: true }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc', clock });
    expect(report.jobs[0]).toMatchObject({ verdict: 'ok', transport: 'async', httpStatus: 202, deletion: 'deleted' });
    expect(report.jobs[0].timing!.convertMs).toBe(2000);
    expect(service.requests.find((request) => request.method === 'POST')?.prefer).toBe('respond-async');
    expect(service.deleted).toEqual(['queued']);
  });

  it('reports a queued job that fails with the status the service gave it', async () => {
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert: () => ({ status: 202, json: { jobId: 'job_2' } }) });
    service.jobs.set('job_2', { status: 200, json: { status: 'failed', failedStatus: 422, failedReason: 'encrypted' } });
    const report = await runProbe({ ...OPTIONS, pairs: ['png->jpg'] }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc', clock: fakeClock() });
    expect(report.jobs[0]).toMatchObject({ verdict: 'refused', httpStatus: 422 });
  });

  it('completes a synchronous conversion in a single RTT with --raw-sync (Accept: application/octet-stream)', async () => {
    const { report, service: seen } = await probe(undefined, { pairs: ['png->jpg', 'png->pdf'], rawSync: true });
    expect(report.jobs.map((job) => [job.pair, job.verdict])).toEqual([['png->jpg', 'ok'], ['png->pdf', 'ok']]);
    const [first] = report.jobs;
    expect(first).toMatchObject({
      httpStatus: 200,
      transport: 'sync-raw',
      attempts: 1,
      deletion: 'not-attempted',
      mimeType: 'image/jpeg',
      family: 'image>image',
    });
    expect(first.timing!.convertMs).toBe(CONVERT_MS);
    expect(first.timing!.downloadMs).toBe(0);
    expect(first.timing!.uploadMs).toBeGreaterThanOrEqual(5);
    expect(first.timing!.totalMs).toBeCloseTo(first.timing!.uploadMs + first.timing!.convertMs, 5);
    expect(first.outputBytes).toBeGreaterThan(0);
    const convertReqs = seen.requests.filter((request) => request.path === '/api/v1/convert');
    expect(convertReqs).toHaveLength(2);
    expect(convertReqs.every((request) => request.accept === 'application/octet-stream')).toBe(true);
    expect(seen.requests.filter((request) => request.path.startsWith('/api/storage/file/'))).toHaveLength(0);
    expect(seen.deleted).toHaveLength(0);
  });

  it('validates inline binary bytes identically in --raw-sync mode and rejects corrupt outputs', async () => {
    const garbageRaw = (): FakeReply => ({
      status: 200,
      headers: { 'content-type': 'application/pdf; charset=binary', 'x-conversion-time-ms': '12' },
      body: Buffer.from('not a pdf payload at all'),
    });
    const { report, service: seen } = await probe(garbageRaw, { pairs: ['png->pdf'], rawSync: true });
    expect(report.jobs[0]).toMatchObject({ verdict: 'bad-output', transport: 'sync-raw', httpStatus: 200, mimeType: 'application/pdf', deletion: 'not-attempted' });
    expect(report.jobs[0].validation?.problem).toMatch(/do not match pdf/);
    expect(seen.requests.filter((request) => request.path.startsWith('/api/storage/file/'))).toHaveLength(0);
  });

  it('keeps JSON Accept when --async and --raw-sync are both set, and handles 202 fallback cleanly', async () => {
    const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).jpeg().toBuffer();
    service = await startFakeService({
      formats: FORMATS,
      apiKey: KEY,
      onConvert: () => ({ status: 202, headers: { location: '/api/v1/jobs/job_raw_202' }, json: { success: true, status: 'accepted', jobId: 'job_raw_202' } }),
    });
    service.stored.set('queued_raw', { bytes, mimeType: 'image/jpeg' });
    service.jobs.set('job_raw_202', { status: 200, json: { status: 'completed', result: { downloadUrl: '/api/storage/file/queued_raw', size: bytes.length, mimeType: 'image/jpeg' } } });
    const report = await runProbe({ ...OPTIONS, pairs: ['png->jpg'], rawSync: true }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc', clock: fakeClock() });
    expect(report.jobs[0]).toMatchObject({ verdict: 'ok', transport: 'async', httpStatus: 202, deletion: 'deleted' });
    expect(service.requests.find((request) => request.method === 'POST')?.accept).toBe('application/octet-stream');
    expect(service.deleted).toEqual(['queued_raw']);
  });
});

describe('a service that refuses or fails', () => {
  it('answers 4xx: a typed refusal, which does not count toward the 5xx stop', async () => {
    const refuse = (): FakeReply => ({ status: 422, json: { title: 'Unprocessable', detail: 'encrypted', code: 'password_protected' } });
    const { report } = await probe(refuse, { pairs: ['png->jpg', 'png->pdf', 'jpg->png'] });
    expect(report.jobs.map((job) => job.verdict)).toEqual(['refused', 'refused', 'refused']);
    expect(report.jobs[0].detail).toContain('password_protected');
    expect(report.stopped).toBeNull();
  });

  it('answers 503 for an engine that is not installed: a refusal, not a server failure', async () => {
    const engine = (): FakeReply => ({ status: 503, headers: { 'retry-after': '5' }, json: { code: 'engine_unavailable', detail: 'no engine' } });
    const { report, clock } = await probe(engine, { pairs: ['png->jpg'] });
    expect(report.jobs[0]).toMatchObject({ verdict: 'refused', httpStatus: 503, attempts: 1 });
    expect(clock.time).toBe(0);
  });

  it('answers 504: a timeout', async () => {
    const { report } = await probe(() => ({ status: 504, json: { title: 'Gateway Timeout' } }), { pairs: ['png->jpg'] });
    expect(report.jobs[0].verdict).toBe('timeout');
  });

  it('waits out a 429 for as long as Retry-After says and then converts', async () => {
    const limited = (c: ConvertContext): FakeReply | undefined => (c.count === 1 ? { status: 429, headers: { 'retry-after': '20' }, json: { title: 'Too Many Requests' } } : undefined);
    const { report, clock } = await probe(limited, { pairs: ['png->jpg'] });
    expect(report.jobs[0]).toMatchObject({ verdict: 'ok', attempts: 2 });
    expect(clock.time).toBeGreaterThanOrEqual(20_000);
  });

  it(`gives up on a 429 that does not clear after ${MAX_BUSY_RETRIES} waits: throttled, and the run goes on`, async () => {
    const limited = (c: ConvertContext): FakeReply | undefined => (c.pair === 'png->jpg' ? { status: 429, headers: { 'retry-after': '3' }, json: { title: 'Too Many Requests' } } : undefined);
    const { report, service: seen } = await probe(limited, { pairs: ['png->jpg', 'png->pdf'] });
    expect(report.jobs.map((job) => [job.pair, job.verdict, job.attempts])).toEqual([['png->jpg', 'throttled', MAX_BUSY_RETRIES + 1], ['png->pdf', 'ok', 1]]);
    expect(seen.requests.filter((request) => request.path === '/api/v1/convert')).toHaveLength(MAX_BUSY_RETRIES + 2);
    expect(report.stopped).toBeNull();
  });

  it('stops the run on a Retry-After that is longer than a run waits (credits used up until tomorrow)', async () => {
    const exhausted = (): FakeReply => ({ status: 429, headers: { 'retry-after': '40000' }, json: { title: 'Credits used up' } });
    const { report } = await probe(exhausted, { pairs: ['png->jpg', 'png->pdf'] });
    expect(report.stopped).toMatchObject({ reason: 'rate-limit-too-long' });
    expect(report.notRun).toEqual(['png->jpg', 'png->pdf']);
  });

  it(`stops after ${MAX_CONSECUTIVE_5XX} answers of 5xx in a row and lists the pairs it did not run`, async () => {
    const formats: FakeFormat[] = [...Array.from({ length: MAX_CONSECUTIVE_5XX + 2 }, (_, i) => ({ id: `s${i}`, category: 'image', targetFormats: ['jpg'] })), { id: 'jpg', category: 'image', targetFormats: [] }];
    const pairs = formats.slice(0, -1).map((format) => `${format.id}->jpg`);
    const { report } = await probe(() => ({ status: 500, json: { title: 'Internal Server Error' } }), { pairs }, { formats });
    expect(report.jobs).toHaveLength(MAX_CONSECUTIVE_5XX);
    expect(report.jobs.every((job) => job.verdict === 'server-error' && job.httpStatus === 500)).toBe(true);
    expect(report.stopped).toMatchObject({ reason: 'consecutive-5xx' });
    expect(report.notRun).toEqual(pairs.slice(MAX_CONSECUTIVE_5XX));
  });

  it('stops when the key is refused, as every later job would be too', async () => {
    service = await startFakeService({ formats: FORMATS, apiKey: 'another key' });
    const report = await runProbe({ ...OPTIONS, pairs: ['png->jpg', 'png->pdf'] }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc', clock: fakeClock() });
    expect(report.stopped).toMatchObject({ reason: 'auth' });
    expect(report.jobs).toEqual([]);
    expect(report.stopped?.message).not.toContain(KEY);
  });

  it('stops when the credits fall to the reserve, so the run never spends the account to nothing', async () => {
    const { report } = await probe(undefined, { pairs: ['png->jpg', 'png->pdf', 'jpg->png'], creditReserve: 5 }, { credits: 5 });
    expect(report.jobs.map((job) => job.pair)).toEqual(['png->jpg']);
    expect(report.stopped).toMatchObject({ reason: 'credits' });
    expect(report.notRun).toEqual(['png->pdf', 'jpg->png']);
  });

  it('waits and checks again when the readiness route is not healthy, then goes on', async () => {
    const { report, clock } = await probe(undefined, { pairs: ['png->jpg'] }, { health: (call) => (call < 3 ? 503 : 200) });
    expect(report.jobs[0].verdict).toBe('ok');
    expect(clock.time).toBe(30_000 + 60_000);
  });

  it('stops when the readiness route stays unhealthy', async () => {
    const { report } = await probe(undefined, { pairs: ['png->jpg'] }, { health: () => 503 });
    expect(report.stopped).toMatchObject({ reason: 'unhealthy' });
    expect(report.jobs).toEqual([]);
  });

  it('stops at the time cap, leaving the pairs it did not reach', async () => {
    service = await startFakeService({ formats: FORMATS, apiKey: KEY });
    const clock = fakeClock();
    const log = (line: string): void => {
      if (line.startsWith('[1/')) clock.time += 11 * 60_000;
    };
    const report = await runProbe({ ...OPTIONS, pairs: ['png->jpg', 'png->pdf'], timeCapMs: 10 * 60_000 }, { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc', clock, log });
    expect(report.stopped).toMatchObject({ reason: 'time-cap' });
    expect(report.notRun).toEqual(['png->pdf']);
  });
});

const MAX_CLI_DIAGNOSTIC_CHARS = 64 * 1024;
const CLI_TERMINATE_GRACE_MS = 2_000;
const CLI_FORCE_KILL_WAIT_MS = 2_000;
const CLI_ESRCH_FLUSH_MS = 200;

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_CLI_DIAGNOSTIC_CHARS ? combined : combined.slice(-MAX_CLI_DIAGNOSTIC_CHARS);
}

function signalProcessTree(proc: ChildProcess, signal: NodeJS.Signals, detached: boolean): boolean {
  if (proc.pid === undefined) return false;
  if (detached) {
    try {
      process.kill(-proc.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    }
  }
  try {
    return proc.kill(signal);
  } catch {
    return false;
  }
}

async function runCliProcess(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const detached = process.platform !== 'win32';
  const proc = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached });
  let stdout = '';
  let stderr = '';
  let closed = false;
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => { stdout = appendTail(stdout, chunk); });
  proc.stderr.on('data', (chunk: string) => { stderr = appendTail(stderr, chunk); });

  const waitClose = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (closed) {
        resolve(true);
        return;
      }
      let done = false;
      const onClose = (): void => {
        if (done) return;
        done = true;
        clearTimeout(waitTimer);
        resolve(true);
      };
      const waitTimer = setTimeout(() => {
        if (done) return;
        done = true;
        proc.off('close', onClose);
        resolve(false);
      }, ms);
      waitTimer.unref();
      proc.once('close', onClose);
    });

  let onError: ((err: Error) => void) | null = null;
  proc.once('close', () => {
    closed = true;
    if (onError !== null) proc.off('error', onError);
  });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off('close', onClose);
        fn();
      };
      const onClose = (exitCode: number | null): void => finish(() => resolve(exitCode));
      onError = (err: Error): void => finish(() => reject(err));
      const timer = setTimeout(() => {
        const label = [path.basename(command), ...args.slice(0, 3)].join(' ');
        finish(() => reject(new Error(`${label} timed out\n${[stderr, stdout].filter(Boolean).join('\n')}`)));
      }, options.timeoutMs);
      timer.unref();
      proc.on('error', onError);
      proc.once('close', onClose);
    });
    return { code, stdout, stderr };
  } finally {
    if (!closed) {
      if (proc.pid === undefined) {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
      } else {
        const signaled = signalProcessTree(proc, 'SIGTERM', detached);
        const exitedGracefully = await waitClose(signaled ? CLI_TERMINATE_GRACE_MS : CLI_ESRCH_FLUSH_MS);
        if (!exitedGracefully && !closed) {
          const killed = signalProcessTree(proc, 'SIGKILL', detached);
          const exitedAfterKill = await waitClose(killed ? CLI_FORCE_KILL_WAIT_MS : CLI_ESRCH_FLUSH_MS);
          if (!exitedAfterKill && !closed) {
            proc.stdout?.destroy();
            proc.stderr?.destroy();
          }
        }
      }
    }
  }
}

describe('the pairs of a run', () => {
  it('lists a pair the catalogue does not advertise instead of sending it, and a pair with no sample as such', async () => {
    const { report, service: seen } = await probe(undefined, { pairs: ['png->jpg', 'png->gif', 'jpg2->png'] });
    expect(report.notAdvertised).toEqual(['png->gif', 'jpg2->png']);
    expect(report.jobs.map((job) => job.pair)).toEqual(['png->jpg']);
    expect(seen.requests.filter((request) => request.path === '/api/v1/convert')).toHaveLength(1);
  });

  it('applies --limit after the selection', async () => {
    const { report } = await probe(undefined, { pairs: ['png->jpg', 'png->pdf', 'jpg->png'], limit: 2 });
    expect(report.jobs.map((job) => job.pair)).toEqual(['png->jpg', 'png->pdf']);
  });

  it('runs bench/production/run.ts end-to-end against a loopback service with merged fixture and exclusion selection', async () => {
    const cliFormats: FakeFormat[] = [
      { id: 'jpeg', category: 'image', targetFormats: ['png'] },
      { id: 'm2ts', category: 'video', targetFormats: ['jpg'] },
      { id: 'pcd', category: 'image', targetFormats: ['png'] },
      { id: 'azw4', category: 'ebook', targetFormats: ['pdf'] },
      { id: 'png', category: 'image', targetFormats: [] },
      { id: 'jpg', category: 'image', targetFormats: [] },
      { id: 'pdf', category: 'document', targetFormats: [] },
    ];
    service = await startFakeService({ formats: cliFormats, apiKey: KEY });
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-cli-out-'));
    try {
      const { code, stdout, stderr } = await runCliProcess(
        process.execPath,
        [
          '--import',
          'tsx',
          'bench/production/run.ts',
          '--pairs',
          'jpeg->png,m2ts->jpg,pcd->png,azw4->pdf',
          '--base-url',
          service.url,
          '--out',
          outDir,
          '--baseline',
          path.join(outDir, 'baseline.json'),
          '--cache',
          path.join(outDir, 'cache'),
        ],
        { cwd: path.resolve(__dirname, '..'), env: { ...process.env, [API_KEY_ENV]: KEY }, timeoutMs: 120_000 }
      );
      expect(code, [stderr, stdout].filter(Boolean).join('\n')).toBe(0);
      const saved = JSON.parse(fs.readFileSync(path.join(outDir, 'production-probe.json'), 'utf8')) as {
        gate: { pass: boolean };
        report: { jobs: Array<{ pair: string; verdict: string; input: { id: string } }> };
      };
      expect(saved.gate.pass).toBe(true);
      expect(saved.report.jobs.map((job) => [job.pair, job.verdict, job.input.id])).toEqual([
        ['jpeg->png', 'ok', 'bench/corpus/scan.jpeg'],
        ['m2ts->jpg', 'ok', 'bench/corpus/clip.m2ts'],
        ['pcd->png', 'ok', 'tests/fixtures/golden/media/photo-cd.pcd'],
        ['azw4->pdf', 'ok', 'tests/fixtures/golden/document/print-replica.azw4'],
      ]);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 130_000);
});

describe('ranged and resumable large downloads (Policy 650)', () => {
  async function startRangeServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, call: number) => void
  ): Promise<{ url: string; calls: () => number; close: () => Promise<void> }> {
    let calls = 0;
    const server = http.createServer((req, res) => {
      calls += 1;
      handler(req, res, calls);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      calls: () => calls,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  it('downloads large payloads in verified HTTP 206 chunks and recovers from mid-chunk socket resets', async () => {
    const payload = crypto.randomBytes(4096);
    const seenRanges: string[] = [];
    const srv = await startRangeServer((req, res, call) => {
      const rangeHeader = String(req.headers.range ?? '');
      seenRanges.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) {
        res.writeHead(400);
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = Math.min(payload.length - 1, Number(match[2]));
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'content-type': 'image/vnd.adobe.photoshop',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-length': String(slice.length),
        etag: '"psd-v1"',
      });
      if (call === 2) {
        // Flush partial bytes so the client reads 400 bytes before the socket drops mid-chunk.
        res.flushHeaders();
        res.write(slice.subarray(0, 400), () => {
          setTimeout(() => res.destroy(), 15);
        });
        return;
      }
      res.end(slice);
    });
    try {
      const client = new ProbeClient(srv.url, KEY);
      const reply = await client.download('/api/storage/file/large.psd', {
        expectedSize: payload.length,
        rangeThresholdBytes: 2048,
        chunkBytes: 1024,
        maxRetries: 3,
        retryDelayMs: 0,
      });
      expect(reply.status).toBe(200);
      expect(reply.body.equals(payload)).toBe(true);
      expect(reply.headers.get('content-length')).toBe(String(payload.length));
      expect(reply.headers.get('content-range')).toBeNull();
      // Chunk 2 resumed from byte 1024+400 = 1424 without re-fetching already received bytes.
      expect(seenRanges).toEqual([
        'bytes=0-1023',
        'bytes=1024-2047',
        'bytes=1424-2047',
        'bytes=2048-3071',
        'bytes=3072-4095',
      ]);
    } finally {
      await srv.close();
    }
  });

  it('resumes a single GET via HTTP 206 Range after a mid-stream transport drop', async () => {
    const payload = crypto.randomBytes(3000);
    const seenRanges: Array<string | undefined> = [];
    const srv = await startRangeServer((req, res, call) => {
      seenRanges.push(typeof req.headers.range === 'string' ? req.headers.range : undefined);
      if (call === 1) {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'accept-ranges': 'bytes',
          'content-length': String(payload.length),
          etag: '"stream-v1"',
        });
        res.flushHeaders();
        res.write(payload.subarray(0, 1200), () => {
          setTimeout(() => res.destroy(), 15);
        });
        return;
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      const start = Number(match?.[1] ?? 0);
      const end = Math.min(payload.length - 1, Number(match?.[2] ?? payload.length - 1));
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-length': String(slice.length),
        etag: '"stream-v1"',
      });
      res.end(slice);
    });
    try {
      const client = new ProbeClient(srv.url, KEY);
      const reply = await client.download('/api/storage/file/resume.bin', {
        chunkBytes: 1024,
        maxRetries: 2,
        retryDelayMs: 0,
      });
      expect(reply.status).toBe(200);
      expect(reply.body.equals(payload)).toBe(true);
      expect(seenRanges).toEqual([undefined, 'bytes=1200-2223', 'bytes=2224-2999']);
    } finally {
      await srv.close();
    }
  });

  it('fails closed immediately on 410/404/500 without retrying, and rejects ETag/Content-Range/size-cap violations', async () => {
    for (const status of [404, 410, 500] as const) {
      const srv = await startRangeServer((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `status ${status}` }));
      });
      try {
        const client = new ProbeClient(srv.url, KEY);
        const reply = await client.download('/api/storage/file/gone.psd', {
          expectedSize: 4096,
          rangeThresholdBytes: 1024,
          chunkBytes: 1024,
          maxRetries: 3,
          retryDelayMs: 0,
        });
        expect(reply.status).toBe(status);
        expect(srv.calls()).toBe(1);
      } finally {
        await srv.close();
      }
    }

    // ETag change between chunks fails closed immediately without retry.
    const etagSrv = await startRangeServer((req, res, call) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/2048`,
        'content-length': String(end - start + 1),
        etag: call === 1 ? '"etag-a"' : '"etag-b"',
      });
      res.end(Buffer.alloc(end - start + 1, 7));
    });
    try {
      const client = new ProbeClient(etagSrv.url, KEY);
      await expect(
        client.download('/api/storage/file/mutated.psd', {
          expectedSize: 2048,
          rangeThresholdBytes: 1024,
          chunkBytes: 1024,
          maxRetries: 3,
          retryDelayMs: 0,
        })
      ).rejects.toThrow(/ETag changed/);
      expect(etagSrv.calls()).toBe(2);
    } finally {
      await etagSrv.close();
    }

    // Oversized expectedSize fails closed before issuing any request.
    const client = new ProbeClient('http://127.0.0.1:9', KEY);
    await expect(
      client.download('/api/storage/file/too-big.psd', { expectedSize: MAX_RESPONSE_BYTES + 1 })
    ).rejects.toThrow(/exceeded/);
  });
});
