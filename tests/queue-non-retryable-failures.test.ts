import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { Queue, Worker } from '../src/lib/queue/bullmq-engine';
import { conversionQueue, processConversionJob } from '../src/lib/queue/conversion-queue';
import { bombPng } from './helpers/image-bombs';
import { InputPixelLimitError } from '../src/lib/conversions/image-input-limits';
import { OcrTextLayerLimitError } from '../src/lib/conversions/ocr-text-layer';
import {
  CadGeometryUnavailableError,
  ComplexScriptRequiresNativeEngineError,
  EngineUnavailableError,
  OcrEngineUnavailableError,
  OcrLanguageDataMissingError,
  OcrLanguageUnknownError,
  PdfAValidationError,
  PdfPostprocessError,
  RawEngineRequiredError,
  UnsupportedOptionError,
} from '../src/lib/types';
import type { ConversionJobData } from '../src/lib/types';
import { GET as getV1JobRoute } from '../src/app/api/v1/jobs/[id]/route';
import { GET as listV1JobsRoute } from '../src/app/api/v1/jobs/route';
import { GET as getQueueJobRoute } from '../src/app/api/queue/jobs/[id]/route';
import { GET as listQueueJobsRoute } from '../src/app/api/queue/jobs/route';
import { WorkerOutputMissingError, JobTimeoutError } from '../src/lib/types';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';

const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNPROCESSABLE_ENTITY = 422;
const HTTP_SERVICE_UNAVAILABLE = 503;
const RETRY_DELAY_MS = 20;
const ATTEMPTS = 3;
const BASE_URL = 'http://localhost:3000';
const OVER_LIMIT_SIDE = 15_000;
const INPUT_LIMIT = 100_000_000;

interface RunResult {
  calls: number;
  job: Awaited<ReturnType<Queue<{ n: number }, string>['add']>>;
}

/** Runs one job that always throws `error` and waits until the queue gives up on it. */
async function runFailingJob(name: string, error: Error): Promise<RunResult> {
  const queue = new Queue<{ n: number }, string>(name);
  let calls = 0;
  const worker = new Worker(
    queue,
    async () => {
      calls++;
      throw error;
    },
    { concurrency: 1 }
  );
  const failed = new Promise<void>((resolve) => worker.on('failed', () => resolve()));
  const job = await queue.add('convert', { n: 1 }, { attempts: ATTEMPTS, backoff: { type: 'fixed', delay: RETRY_DELAY_MS } });
  await failed;
  await worker.close();
  await queue.close();
  return { calls, job };
}

describe('jobs that fail on their input are not retried', () => {
  it('runs a job refused for its pixel count once and records the typed 413', async () => {
    const { calls, job } = await runFailingJob('nonretry-pixels', new InputPixelLimitError(INPUT_LIMIT, OVER_LIMIT_SIDE, OVER_LIMIT_SIDE));
    expect(calls).toBe(1);
    expect(job.state).toBe('failed');
    expect(job.attemptsMade).toBe(1);
    expect(job.failedStatus).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(job.failedCode).toBe('InputPixelLimitError');
    expect(job.failedReason).toContain(`over the input limit of ${INPUT_LIMIT} pixels`);
  });

  it('does not retry any other typed input rejection and records its 400', async () => {
    const { calls, job } = await runFailingJob('nonretry-option', new UnsupportedOptionError('Unsupported width "x"'));
    expect(calls).toBe(1);
    expect(job.attemptsMade).toBe(1);
    expect(job.failedStatus).toBe(HTTP_BAD_REQUEST);
    expect(job.failedCode).toBe('UnsupportedOptionError');
  });

  it.each([
    ['OcrTextLayerLimitError', new OcrTextLayerLimitError('The page has more than 50000 words.')],
    ['OcrLanguageUnknownError', new OcrLanguageUnknownError('Unsupported or unrecognized OCR language')],
  ])('does not retry %s, a verdict on the page or the request that no other worker changes', async (name, error) => {
    const { calls, job } = await runFailingJob(`nonretry-${name}`, error);
    expect(calls).toBe(1);
    expect(job.attemptsMade).toBe(1);
    expect(job.failedStatus).toBe(HTTP_BAD_REQUEST);
    expect(job.failedCode).toBe(name);
  });

  it.each([
    ['PdfPostprocessError', new PdfPostprocessError('Deleting the pages failed: the specification names every page, and a PDF needs at least one.')],
    ['PdfAValidationError', new PdfAValidationError('pdfa-1b', ['6.2.11.4.1-1'])],
  ])('does not retry %s, a verdict on the document that no other worker changes, and records its 422', async (name, error) => {
    const { calls, job } = await runFailingJob(`nonretry-${name}`, error);
    expect(calls).toBe(1);
    expect(job.attemptsMade).toBe(1);
    expect(job.failedStatus).toBe(HTTP_UNPROCESSABLE_ENTITY);
    expect(job.failedCode).toBe(name);
  });

  it('still retries a missing engine, which another worker may have', async () => {
    const { calls, job } = await runFailingJob('retry-engine', new EngineUnavailableError('soffice'));
    expect(calls).toBe(ATTEMPTS);
    expect(job.attemptsMade).toBe(ATTEMPTS);
    expect(job.failedStatus).toBe(HTTP_SERVICE_UNAVAILABLE);
    expect(job.failedCode).toBe('EngineUnavailableError');
  });

  it.each([
    ['OcrEngineUnavailableError', new OcrEngineUnavailableError('tesseract missing')],
    ['OcrLanguageDataMissingError', new OcrLanguageDataMissingError('traineddata missing')],
    ['RawEngineRequiredError', new RawEngineRequiredError('native RAW decoder required')],
    ['CadGeometryUnavailableError', new CadGeometryUnavailableError('CAD kernel missing')],
    ['ComplexScriptRequiresNativeEngineError', new ComplexScriptRequiresNativeEngineError()],
  ])('retries %s, since a mixed worker pool may have the engine', async (name, error) => {
    const { calls, job } = await runFailingJob(`retry-${name}`, error);
    expect(calls).toBe(ATTEMPTS);
    expect(job.attemptsMade).toBe(ATTEMPTS);
    expect(job.failedCode).toBe(name);
  });

  it('still retries an untyped failure, which says nothing about the input', async () => {
    const { calls, job } = await runFailingJob('retry-untyped', new Error('socket hang up'));
    expect(calls).toBe(ATTEMPTS);
    expect(job.failedStatus).toBeUndefined();
    expect(job.failedCode).toBeUndefined();
  });
});

describe('job status responses carry the typed failure', () => {
  async function failedJob(): Promise<{ jobId: string; headers: Record<string, string> }> {
    const user = await userStore.createUser({
      name: 'Failure Reader',
      email: `failure_reader_${Date.now()}_${Math.random().toString(36).slice(2)}@queue.test`,
      tier: 'paid',
    });
    const key = await redisKeyStore.generateApiKey(user.id, 'Failure key', { scopes: ['convert:read', 'convert:write'] });
    const data: ConversionJobData = {
      jobId: '',
      originalFilename: 'bomb.png',
      sourceFormat: 'png',
      targetFormat: 'jpg',
      fileSize: 123,
      options: {},
      inputBufferBase64: Buffer.from('x').toString('base64'),
      userId: user.id,
    };
    const job = await conversionQueue.add('convert', data);
    const error = new InputPixelLimitError(INPUT_LIMIT, OVER_LIMIT_SIDE, OVER_LIMIT_SIDE);
    job.state = 'failed';
    job.failedReason = error.message;
    job.failedCode = error.name;
    job.failedStatus = error.status;
    return { jobId: job.id, headers: { Authorization: `Bearer ${key.secretKey}` } };
  }

  it('GET /api/v1/jobs/{id} exposes failedStatus and failedCode next to failedReason', async () => {
    const { jobId, headers } = await failedJob();
    const res = await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}`, { headers }), { params: Promise.resolve({ id: jobId }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'failed', failedStatus: HTTP_PAYLOAD_TOO_LARGE, failedCode: 'InputPixelLimitError' });
    expect(body.failedReason).toContain(`${INPUT_LIMIT} pixels`);
  });

  it('GET /api/queue/jobs/{id} exposes the same fields', async () => {
    const { jobId, headers } = await failedJob();
    const res = await getQueueJobRoute(new NextRequest(`${BASE_URL}/api/queue/jobs/${jobId}`, { headers }), { params: Promise.resolve({ id: jobId }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ failedStatus: HTTP_PAYLOAD_TOO_LARGE, failedCode: 'InputPixelLimitError' });
  });

  it('reports the typed failure of a worker end to end: a bomb PNG fails once and the status route says 413', async () => {
    const user = await userStore.createUser({
      name: 'End To End Reader',
      email: `e2e_reader_${Date.now()}_${Math.random().toString(36).slice(2)}@queue.test`,
      tier: 'paid',
    });
    const key = await redisKeyStore.generateApiKey(user.id, 'E2E key', { scopes: ['convert:read', 'convert:write'] });
    const headers = { Authorization: `Bearer ${key.secretKey}` };
    const worker = new Worker(conversionQueue, processConversionJob, { concurrency: 1 });
    const failed = new Promise<void>((resolve) => worker.on('failed', () => resolve()));
    const job = await conversionQueue.add(
      'convert',
      {
        jobId: '',
        originalFilename: 'bomb.png',
        sourceFormat: 'png',
        targetFormat: 'jpg',
        fileSize: 123,
        options: {},
        inputBufferBase64: bombPng(OVER_LIMIT_SIDE, OVER_LIMIT_SIDE).toString('base64'),
        userId: user.id,
      },
      { attempts: ATTEMPTS, backoff: { type: 'fixed', delay: RETRY_DELAY_MS } }
    );
    await failed;
    await worker.close();

    const res = await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${job.id}`, { headers }), { params: Promise.resolve({ id: job.id }) });
    const body = await res.json();
    expect(body).toMatchObject({ status: 'failed', attemptsMade: 1, failedStatus: HTTP_PAYLOAD_TOO_LARGE, failedCode: 'InputPixelLimitError' });
    expect(body.failedReason).toContain(`over the input limit of ${INPUT_LIMIT} pixels`);
  });

  it('withholds raw failedReason on unclassified (failedStatus undefined) and 500 server faults across job status routes and SSE, while preserving 503, 504 and cancelled reasons', async () => {
    const user = await userStore.createUser({
      name: 'Unclassified Failure Reader',
      email: `unclassified_reader_${Date.now()}_${Math.random().toString(36).slice(2)}@queue.test`,
      tier: 'paid',
    });
    const key = await redisKeyStore.generateApiKey(user.id, 'Unclassified key', { scopes: ['convert:read', 'convert:write'] });
    const headers = { Authorization: `Bearer ${key.secretKey}` };
    const leakyBanner = 'ffmpeg version 7.1.5 configuration: --enable-gpl age/.staging/easyconvert-ffmpeg-abc/input.mp4';

    const makeJob = async (patch: Partial<{ state: 'failed' | 'delayed' | 'cancelled'; failedReason: string; failedCode: string; failedStatus: number; attemptsMade: number }>) => {
      const job = await conversionQueue.add('convert', {
        jobId: '',
        originalFilename: 'zero_stream.mp4',
        sourceFormat: 'mp4',
        targetFormat: 'mkv',
        fileSize: 132,
        options: {},
        userId: user.id,
      });
      Object.assign(job, patch);
      return job;
    };

    const unclassified = await makeJob({ state: 'failed', failedReason: leakyBanner, attemptsMade: 3 });
    const retrying = await makeJob({ state: 'delayed', failedReason: leakyBanner, attemptsMade: 1 });
    const fault500 = await makeJob({
      state: 'failed',
      failedReason: new WorkerOutputMissingError('/shared/storage/out.mkv').message,
      failedCode: 'WorkerOutputMissingError',
      failedStatus: 500,
      attemptsMade: 1,
    });
    const timeout504 = await makeJob({
      state: 'failed',
      failedReason: new JobTimeoutError(5000).message,
      failedCode: 'JobTimeoutError',
      failedStatus: 504,
      attemptsMade: 1,
    });
    const unavailable503 = await makeJob({
      state: 'failed',
      failedReason: 'Engine ffmpeg is unavailable at /opt/ffmpeg/bin/ffmpeg',
      failedCode: 'EngineUnavailableError',
      failedStatus: 503,
      attemptsMade: 3,
    });
    const cancelled = await makeJob({ state: 'cancelled', failedReason: 'Cancelled by user', attemptsMade: 0 });

    for (const hidden of [unclassified, retrying, fault500]) {
      const v1Res = await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${hidden.id}`, { headers }), { params: Promise.resolve({ id: hidden.id }) });
      const v1Body = (await v1Res.json()) as { failedReason?: string };
      expect(v1Body.failedReason).toBe('Internal conversion error');
      expect(JSON.stringify(v1Body)).not.toContain('ffmpeg version');
      expect(JSON.stringify(v1Body)).not.toContain('age/.staging');

      const queueRes = await getQueueJobRoute(new NextRequest(`${BASE_URL}/api/queue/jobs/${hidden.id}`, { headers }), { params: Promise.resolve({ id: hidden.id }) });
      const queueBody = (await queueRes.json()) as { failedReason?: string };
      expect(queueBody.failedReason).toBe('Internal conversion error');
    }

    // SSE initial snapshot must also withhold unclassified failedReason
    const sseRes = await getQueueJobRoute(
      new NextRequest(`${BASE_URL}/api/queue/jobs/${unclassified.id}?stream=true`, { headers }),
      { params: Promise.resolve({ id: unclassified.id }) }
    );
    const sseText = await sseRes.text();
    expect(sseText).toContain('Internal conversion error');
    expect(sseText).not.toContain('ffmpeg version');
    expect(sseText).not.toContain('age/.staging');

    // List endpoints must apply the same rule
    const v1List = (await (await listV1JobsRoute(new NextRequest(`${BASE_URL}/api/v1/jobs?status=failed`, { headers }))).json()) as { jobs: Array<{ jobId: string; failedReason?: string }> };
    expect(v1List.jobs.find((j) => j.jobId === unclassified.id)?.failedReason).toBe('Internal conversion error');
    expect(v1List.jobs.find((j) => j.jobId === fault500.id)?.failedReason).toBe('Internal conversion error');
    expect(v1List.jobs.find((j) => j.jobId === timeout504.id)?.failedReason).toBe('Job timed out after 5000ms');

    const queueList = (await (await listQueueJobsRoute(new NextRequest(`${BASE_URL}/api/queue/jobs?status=failed`, { headers }))).json()) as { jobs: Array<{ id: string; failedReason?: string }> };
    expect(queueList.jobs.find((j) => j.id === unclassified.id)?.failedReason).toBe('Internal conversion error');

    // 503 masks server path, 504 keeps timeout, cancelled keeps cancellation reason
    const body503 = (await (await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${unavailable503.id}`, { headers }), { params: Promise.resolve({ id: unavailable503.id }) })).json()) as { failedReason?: string };
    expect(body503.failedReason).toBe('Engine ffmpeg is unavailable at ***');

    const body504 = (await (await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${timeout504.id}`, { headers }), { params: Promise.resolve({ id: timeout504.id }) })).json()) as { failedReason?: string };
    expect(body504.failedReason).toBe('Job timed out after 5000ms');

    const bodyCancelled = (await (await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${cancelled.id}`, { headers }), { params: Promise.resolve({ id: cancelled.id }) })).json()) as { failedReason?: string };
    expect(bodyCancelled.failedReason).toBe('Cancelled by user');

    // Live SSE telemetry events: stringified numeric 4xx keeps refusal text, unclassified hides banner, cancelled masks paths.
    const liveFailed400 = await makeJob({});
    const sse400Res = await getQueueJobRoute(
      new NextRequest(`${BASE_URL}/api/queue/jobs/${liveFailed400.id}?stream=true`, { headers }),
      { params: Promise.resolve({ id: liveFailed400.id }) }
    );
    const reader400 = sse400Res.body!.getReader();
    await reader400.read();
    conversionQueue.emit(`telemetry:${liveFailed400.id}`, {
      event: 'failed',
      data: {
        jobId: liveFailed400.id,
        state: 'failed',
        error: 'Malformed input at /shared/storage/in.pdf',
        failedStatus: '400',
        failedCode: 'MalformedInputError',
      },
    });
    const chunk400 = new TextDecoder().decode((await reader400.read()).value);
    expect(chunk400).toContain('Malformed input at ***');
    expect(chunk400).not.toContain('Internal conversion error');
    expect(chunk400).not.toContain('/shared/storage');

    const liveFailed500 = await makeJob({});
    const sse500Res = await getQueueJobRoute(
      new NextRequest(`${BASE_URL}/api/queue/jobs/${liveFailed500.id}?stream=true`, { headers }),
      { params: Promise.resolve({ id: liveFailed500.id }) }
    );
    const reader500 = sse500Res.body!.getReader();
    await reader500.read();
    conversionQueue.emit(`telemetry:${liveFailed500.id}`, {
      event: 'failed',
      data: { jobId: liveFailed500.id, state: 'failed', error: leakyBanner },
    });
    const chunk500 = new TextDecoder().decode((await reader500.read()).value);
    expect(chunk500).toContain('Internal conversion error');
    expect(chunk500).not.toContain('ffmpeg version');
    expect(chunk500).not.toContain('age/.staging');

    const liveCancelled = await makeJob({});
    const sseCancelRes = await getQueueJobRoute(
      new NextRequest(`${BASE_URL}/api/queue/jobs/${liveCancelled.id}?stream=true`, { headers }),
      { params: Promise.resolve({ id: liveCancelled.id }) }
    );
    const readerCancel = sseCancelRes.body!.getReader();
    await readerCancel.read();
    conversionQueue.emit(`telemetry:${liveCancelled.id}`, {
      event: 'cancelled',
      data: { jobId: liveCancelled.id, state: 'cancelled', error: 'Cancelled reading /shared/storage/.staging/in.mp4' },
    });
    const chunkCancel = new TextDecoder().decode((await readerCancel.read()).value);
    expect(chunkCancel).toContain('Cancelled reading ***');
    expect(chunkCancel).not.toContain('/shared/storage');
  });
});
