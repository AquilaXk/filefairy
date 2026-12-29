/**
 * One job of a run: upload through the synchronous route (the queued route for a file over its size limit, or when asked, or when
 * the server answers 202), read the result back, check it, score it and delete it from the server. Each step is timed apart.
 *
 * Verdicts follow bench/realworld/verdict.ts (refusal, crash, hang, bad output) with the HTTP status for what a client sees:
 * 4xx is a typed refusal, 5xx or no answer is a server error, 504 is a timeout, and an output that fails the check is bad output.
 */
import fs from 'node:fs';
import { SYNC_CONVERSION_MAX_BYTES } from '../../src/lib/api/file-size-limit';
import { baseCredits, minuteSurcharge } from '../../src/lib/billing/credits';
import { JOB_POLL_INTERVAL_MS, JOB_POLL_TIMEOUT_MS, MAX_BUSY_RETRIES } from './config';
import { type ProbeClient, type Reply, TransportError } from './client';
import { type Governor, systemClock, type Clock } from './protect';
import { scoreOutput } from './quality';
import type { Deletion, JobRecord, PlannedJob, Quality, Timing, Validation, Verdict } from './types';
import { makeWorkDir, type ProbeTools, validateOutput } from './validate';

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const DETAIL_CHARS = 240;

export interface ExecuteDeps {
  client: ProbeClient;
  governor: Governor;
  tools: ProbeTools;
  categoryOf: (format: string) => string;
  family: string;
  /** Use the queued route even for a file the synchronous route would take. */
  forceAsync: boolean;
  /** Request single-RTT inline binary bytes (`Accept: application/octet-stream`) on synchronous conversions. */
  rawSync?: boolean;
  clock?: Clock;
  pollIntervalMs?: number;
}

/** What the server stored: where to read it and what it says it is. */
interface Stored {
  downloadUrl: string;
  size: number | null;
  mimeType: string | null;
  serverMs: number | null;
}

/** Inline binary bytes returned directly by a synchronous `Accept: application/octet-stream` conversion. */
interface InlineOutput {
  bytes: Buffer;
  mimeType: string | null;
  expectedSize: number | null;
}

type Converted =
  | { ok: true; kind: 'stored'; stored: Stored; timing: Pick<Timing, 'uploadMs' | 'convertMs'>; status: number; credits: number | null; attempts: number }
  | { ok: true; kind: 'inline'; inline: InlineOutput; timing: Timing; status: number; credits: number | null; attempts: number }
  | { ok: false; verdict: Verdict; status: number | null; detail: string; attempts: number; credits: number | null };

const parseJson = (reply: Reply): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(reply.body.toString('utf8'));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const creditsOf = (reply: Reply): number | null => {
  const value = reply.headers.get('x-ratelimit-remaining');
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
};

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const headerNumberOrNull = (reply: Reply, name: string): number | null => {
  const value = reply.headers.get(name)?.trim();
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const contentTypeOf = (reply: Reply): string | null => {
  const raw = reply.headers.get('content-type');
  if (raw === null) return null;
  const media = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return media === '' ? null : media;
};

function describe(reply: Reply, deps: ExecuteDeps): string {
  const body = parseJson(reply);
  const text = typeof body?.detail === 'string' ? body.detail : typeof body?.title === 'string' ? body.title : reply.body.toString('utf8');
  const code = typeof body?.code === 'string' ? `${body.code}: ` : '';
  return deps.client.scrub(`HTTP ${reply.status} ${code}${text.replace(/\s+/g, ' ').slice(0, DETAIL_CHARS)}`);
}

/** The verdict of a status that is neither a success nor a wait: 4xx is a refusal with a reason, 504 a timeout, the rest a server error. */
function verdictOfStatus(status: number): Verdict {
  if (status === 504) return 'timeout';
  return status >= 400 && status < 500 ? 'refused' : 'server-error';
}

function isEngineRefusal(reply: Reply): boolean {
  return reply.status === 503 && parseJson(reply)?.code === 'engine_unavailable';
}

function storedOf(body: Record<string, unknown> | null): Stored | null {
  if (body === null || typeof body.downloadUrl !== 'string') return null;
  return { downloadUrl: body.downloadUrl, size: numberOrNull(body.size), mimeType: typeof body.mimeType === 'string' ? body.mimeType : null, serverMs: numberOrNull(body.durationMs) };
}

/** Sends the upload, waiting out a 429 or a 503 as often as MAX_BUSY_RETRIES allows. Returns the final reply and how many requests it took. */
async function sendUpload(
  job: PlannedJob,
  bytes: Buffer,
  async: boolean,
  rawSync: boolean,
  cost: number,
  deps: ExecuteDeps
): Promise<{ reply: Reply | null; failure?: string; attempts: number; reserved: boolean }> {
  const { client, governor } = deps;
  let reserved = false;
  try {
    for (let attempts = 1; ; attempts++) {
      await governor.admit(cost, { retry: attempts > 1 });
      if (attempts === 1) reserved = true;
      let reply: Reply;
      try {
        reply = await client.convert({ bytes, filename: `sample.${job.source}`, sourceFormat: job.source, targetFormat: job.target, respondAsync: async, rawSync });
      } catch (error) {
        if (!(error instanceof TransportError)) throw error;
        governor.serverFailed(error.message);
        return { reply: null, failure: error.message, attempts, reserved };
      }
      if (reply.status === 401 || reply.status === 403) governor.rejectedKey(reply.status);
      const waits = reply.status === 429 || (reply.status === 503 && !isEngineRefusal(reply));
      if (!waits) return { reply, attempts, reserved };
      if (attempts > MAX_BUSY_RETRIES) return { reply, attempts, reserved };
      governor.busy(reply.status, reply.headers.get('retry-after'), attempts - 1);
    }
  } catch (error) {
    if (reserved) governor.settle(cost, false);
    throw error;
  }
}

/** Waits for a queued job to finish; the stored result and the time it took, or why it did not. */
async function awaitJob(jobId: string, deps: ExecuteDeps): Promise<{ stored: Stored; waitedMs: number } | { verdict: Verdict; detail: string; status: number | null }> {
  const clock = deps.clock ?? systemClock;
  const started = clock.now();
  while (clock.now() - started < JOB_POLL_TIMEOUT_MS) {
    await clock.sleep(deps.pollIntervalMs ?? JOB_POLL_INTERVAL_MS);
    const reply = await deps.client.job(jobId).catch((error: unknown) => (error instanceof TransportError ? error : Promise.reject(error)));
    if (reply instanceof TransportError) return { verdict: 'server-error', detail: reply.message, status: null };
    if (reply.status === 429) {
      deps.governor.busy(reply.status, reply.headers.get('retry-after'), 0);
      continue;
    }
    const body = parseJson(reply);
    if (reply.status !== HTTP_OK || body === null) return { verdict: verdictOfStatus(reply.status), detail: describe(reply, deps), status: reply.status };
    if (body.status === 'completed') {
      const stored = storedOf((body.result ?? null) as Record<string, unknown> | null);
      return stored === null ? { verdict: 'bad-output', detail: 'the finished job names no result', status: HTTP_OK } : { stored, waitedMs: clock.now() - started };
    }
    if (body.status === 'failed' || body.status === 'cancelled') {
      const failed = numberOrNull(body.failedStatus);
      return { verdict: failed !== null && failed < 500 ? 'refused' : 'server-error', detail: deps.client.scrub(`job ${String(body.status)}: ${String(body.failedReason ?? '').slice(0, DETAIL_CHARS)}`), status: failed };
    }
  }
  return { verdict: 'timeout', detail: `the job did not finish in ${JOB_POLL_TIMEOUT_MS / 1000} s`, status: null };
}

async function convertSample(job: PlannedJob, bytes: Buffer, deps: ExecuteDeps): Promise<Converted> {
  const async = deps.forceAsync || bytes.length > SYNC_CONVERSION_MAX_BYTES;
  const useRawSync = deps.rawSync === true && !async;
  const cost = baseCredits(job.source, job.target);
  const sent = await sendUpload(job, bytes, async, useRawSync, cost, deps);
  let chargedCredits = 0;
  try {
    if (sent.reply === null) return { ok: false, verdict: 'server-error', status: null, detail: sent.failure ?? 'no answer', attempts: sent.attempts, credits: null };
    const { reply, attempts } = sent;
    const credits = creditsOf(reply);
    const fail = (verdict: Verdict, detail: string, status: number | null = reply.status): Converted => ({ ok: false, verdict, status, detail, attempts, credits });
    if (reply.status === 429) return fail('throttled', describe(reply, deps));
    if (reply.status >= 500 && !isEngineRefusal(reply)) {
      deps.governor.serverFailed(`HTTP ${reply.status}`);
      return fail(verdictOfStatus(reply.status), describe(reply, deps));
    }
    deps.governor.succeeded(credits);
    if (reply.status === HTTP_ACCEPTED) {
      const jobId = parseJson(reply)?.jobId;
      if (typeof jobId !== 'string') return fail('bad-output', 'the 202 answer names no job');
      const awaited = await awaitJob(jobId, deps);
      if (!('stored' in awaited)) return fail(awaited.verdict, awaited.detail, awaited.status);
      const processingMs = awaited.stored.serverMs ?? awaited.waitedMs;
      chargedCredits = cost + minuteSurcharge(processingMs);
      return { ok: true, kind: 'stored', stored: awaited.stored, timing: { uploadMs: reply.ms, convertMs: awaited.waitedMs }, status: HTTP_ACCEPTED, credits, attempts };
    }
    if (isEngineRefusal(reply)) return fail('refused', describe(reply, deps));
    if (reply.status !== HTTP_OK) return fail(verdictOfStatus(reply.status), describe(reply, deps));
    if (useRawSync) {
      const rawServerMs = headerNumberOrNull(reply, 'x-conversion-time-ms');
      const expectedSize = headerNumberOrNull(reply, 'content-length');
      const mimeType = contentTypeOf(reply);
      const serverMs = Math.min(rawServerMs ?? reply.ms, reply.ms);
      chargedCredits = cost + minuteSurcharge(rawServerMs ?? reply.ms);
      return {
        ok: true,
        kind: 'inline',
        inline: { bytes: reply.body, mimeType, expectedSize },
        timing: { uploadMs: reply.ms - serverMs, convertMs: serverMs, downloadMs: 0, totalMs: reply.ms },
        status: HTTP_OK,
        credits,
        attempts,
      };
    }
    const stored = storedOf(parseJson(reply));
    if (stored === null) return fail('bad-output', 'the answer names no download path');
    const serverMs = Math.min(stored.serverMs ?? reply.ms, reply.ms);
    chargedCredits = cost + minuteSurcharge(stored.serverMs ?? reply.ms);
    return { ok: true, kind: 'stored', stored, timing: { uploadMs: reply.ms - serverMs, convertMs: serverMs }, status: HTTP_OK, credits, attempts };
  } finally {
    if (sent.reserved) deps.governor.settle(cost, chargedCredits);
  }
}

async function removeResult(downloadUrl: string, deps: ExecuteDeps): Promise<Deletion> {
  try {
    return (await deps.client.deleteResult(downloadUrl)).status === HTTP_OK ? 'deleted' : 'kept';
  } catch (error) {
    if (error instanceof TransportError) return 'kept';
    throw error;
  }
}

type RecordBase = Omit<JobRecord, 'verdict' | 'httpStatus' | 'attempts' | 'creditsRemaining'>;

/** A record with nothing measured yet: the pair, the sample, the family and the transport. */
function recordBase(job: PlannedJob, deps: ExecuteDeps, transport: JobRecord['transport']): RecordBase {
  return {
    pair: job.pair, source: job.source, target: job.target, family: deps.family, input: job.sample, transport,
    timing: null, outputBytes: null, mimeType: null, validation: null, quality: null, deletion: 'not-attempted',
  };
}

type OutputInspection = Pick<JobRecord, 'verdict' | 'timing' | 'outputBytes' | 'mimeType' | 'validation' | 'quality' | 'deletion' | 'detail'>;

async function inspectOutputBytes(params: {
  job: PlannedJob;
  sourceBytes: Buffer;
  outputBytes: Buffer;
  expectedSize: number | null;
  mimeType: string | null;
  timing: Timing;
  deletion: Deletion;
  status: number;
  deps: ExecuteDeps;
}): Promise<OutputInspection> {
  const { job, sourceBytes, outputBytes, expectedSize, mimeType, timing, deletion, status, deps } = params;
  const common = { timing, outputBytes: outputBytes.length, mimeType, deletion };
  if (job.sample.expectOutcome === 'typed-error') {
    const expected = job.expectedHttpStatuses?.join('/') ?? '4xx';
    const problem = `corrupt input accepted with HTTP ${status} instead of a typed ${expected} refusal`;
    return { ...common, verdict: 'bad-output', validation: { problem }, quality: null, detail: problem };
  }
  if (expectedSize !== null && expectedSize !== outputBytes.length) {
    return { ...common, verdict: 'bad-output', validation: { problem: `the download is ${outputBytes.length} bytes, the answer said ${expectedSize}` }, quality: null };
  }
  const workDir = makeWorkDir();
  try {
    const validation: Validation = await validateOutput({ buffer: outputBytes, target: job.target, mimeType, emptyInput: job.emptyInput }, deps.tools, workDir);
    if (validation.problem !== null) return { ...common, verdict: 'bad-output', validation, quality: null, detail: validation.problem };
    const quality: Quality | null = await scoreOutput(
      { source: job.source, target: job.target, sourceCategory: deps.categoryOf(job.source), targetCategory: deps.categoryOf(job.target), sourceBytes, outputBytes, archive: mimeType === 'application/zip' },
      deps.tools,
      workDir
    );
    return { ...common, verdict: 'ok', validation, quality };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** Reads the result back, checks and scores it, then removes it from the server. */
async function readBack(job: PlannedJob, bytes: Buffer, done: Extract<Converted, { ok: true; kind: 'stored' }>, deps: ExecuteDeps): Promise<OutputInspection> {
  const { stored } = done;
  let downloaded: Reply;
  try {
    downloaded = await deps.client.download(stored.downloadUrl, { expectedSize: stored.size });
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    deps.governor.serverFailed(error.message);
    return { verdict: 'server-error', timing: null, outputBytes: null, mimeType: stored.mimeType, validation: null, quality: null, deletion: await removeResult(stored.downloadUrl, deps), detail: `download: ${error.message}` };
  }
  const deletion = await removeResult(stored.downloadUrl, deps);
  if (downloaded.status === 401 || downloaded.status === 403) deps.governor.rejectedKey(downloaded.status);
  const timing: Timing = { ...done.timing, downloadMs: downloaded.ms, totalMs: done.timing.uploadMs + done.timing.convertMs + downloaded.ms };
  if (downloaded.status !== HTTP_OK) {
    return {
      timing,
      outputBytes: downloaded.body.length,
      mimeType: stored.mimeType,
      deletion,
      verdict: verdictOfStatus(downloaded.status) === 'server-error' ? 'server-error' : 'bad-output',
      validation: null,
      quality: null,
      detail: `download ${describe(downloaded, deps)}`,
    };
  }
  return inspectOutputBytes({
    job,
    sourceBytes: bytes,
    outputBytes: downloaded.body,
    expectedSize: stored.size,
    mimeType: stored.mimeType,
    timing,
    deletion,
    status: done.status,
    deps,
  });
}

/** Runs one planned job and records everything the report and the gate read of it. Throws StopRun when the run must end. */
export async function executeJob(job: PlannedJob, bytes: Buffer, deps: ExecuteDeps): Promise<JobRecord> {
  let plannedTransport: JobRecord['transport'] = 'sync';
  if (deps.forceAsync || bytes.length > SYNC_CONVERSION_MAX_BYTES) plannedTransport = 'async';
  else if (deps.rawSync === true) plannedTransport = 'sync-raw';
  const base = recordBase(job, deps, plannedTransport);
  const converted = await convertSample(job, bytes, deps);
  if (!converted.ok) return { ...base, verdict: converted.verdict, httpStatus: converted.status, attempts: converted.attempts, creditsRemaining: converted.credits, detail: converted.detail };
  if (converted.kind === 'inline') {
    const back = await inspectOutputBytes({
      job,
      sourceBytes: bytes,
      outputBytes: converted.inline.bytes,
      expectedSize: converted.inline.expectedSize,
      mimeType: converted.inline.mimeType,
      timing: converted.timing,
      deletion: 'not-attempted',
      status: converted.status,
      deps,
    });
    return { ...base, transport: 'sync-raw', ...back, httpStatus: converted.status, attempts: converted.attempts, creditsRemaining: converted.credits };
  }
  const back = await readBack(job, bytes, converted, deps);
  const actualTransport: JobRecord['transport'] = converted.status === HTTP_ACCEPTED ? 'async' : 'sync';
  return { ...base, transport: actualTransport, ...back, httpStatus: converted.status, attempts: converted.attempts, creditsRemaining: converted.credits };
}
