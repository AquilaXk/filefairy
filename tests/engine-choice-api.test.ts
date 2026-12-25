import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import JSZip from 'jszip';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { GET as getV1JobRoute } from '../src/app/api/v1/jobs/[id]/route';
import { GET as listV1Jobs, POST as createJob } from '../src/app/api/v1/jobs/route';
import { GET as getFormats } from '../src/app/api/formats/route';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { webhookDispatcher } from '../src/lib/api-keys/webhook-dispatcher';
import { userStore } from '../src/lib/auth/user-store';
import { graphScheduler } from '../src/lib/queue/graph';
import { Worker } from '../src/lib/queue/bullmq-engine';
import { allConversionQueues, attachJobLifecycleListeners, conversionQueue, processConversionJob } from '../src/lib/queue/conversion-queue';
import { processNodeJob } from '../src/lib/queue/node-processor';
import type { ConversionEnginePort } from '../src/lib/queue/engine-port';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { getLiveWorkerEngines, publishLiveWorkerEngines, resetLocalLiveWorkersForTests } from '../src/lib/queue/worker-presence';
import { installedEngineVersion } from '../src/worker/engine-registry';
import {
  DEFAULT_ENGINE_VERSIONS_ROOT,
  ENGINE_VERSION_BINARIES,
  resolveEngineVersionsRoot,
  versionDirectoryBinaries,
} from '../src/worker/engines-binary';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { oracleTest } from './helpers/oracle-test';

/**
 * The engine of a conversion over HTTP: `options.engine` and `options.engineVersion` of a convert request, a job, a pipeline task and
 * a graph node; the refusals with the engines of the pair; the engine and its version on the result and the job; and the formats API
 * that lists the engines of each pair. The oracle for the versions is the installed program or the release (read by the same probe the
 * worker uses, which tests/engine-registry.test.ts holds to the output of each program).
 */

const BASE_URL = 'http://localhost:3000';
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_UNPROCESSABLE = 422;
const WAIT_MS = 30_000;

let secretKey: string;
let userId: string;
let worker: Worker<ConversionJobData, ConversionJobResult> | undefined;

beforeEach(async () => {
  const user = await userStore.createUser({
    name: 'Engine Choice Tester',
    email: `engine_choice_${Date.now()}_${Math.random().toString(36).slice(2)}@easyconvert.local`,
    tier: 'paid',
  });
  userId = user.id;
  secretKey = (await redisKeyStore.generateApiKey(user.id, 'Engine Choice Key', { scopes: ['convert:write', 'convert:read'] })).secretKey;
});

afterEach(async () => {
  await worker?.close();
  worker = undefined;
  vi.restoreAllMocks();
});

async function zipBytes(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('hello.txt', 'hello engine choice');
  return zip.generateAsync({ type: 'nodebuffer' });
}

const CSV = 'name,score\nAlice,100\nBob,95\n';

async function convertRequest(options: Record<string, unknown> | undefined, headers: Record<string, string> = {}): Promise<NextRequest> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(await zipBytes())]), 'bundle.zip');
  form.append('targetFormat', 'tar');
  if (options) form.append('options', JSON.stringify(options));
  return new NextRequest(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: { Authorization: `Bearer ${secretKey}`, ...headers }, body: form });
}

const remaining = async (): Promise<number> => (await redisKeyStore.getQuotaUsage(userId)).remaining;

describe('POST /api/v1/convert with an engine', () => {
  it('converts with the in-process engine and names it, with its version', async () => {
    const res = await v1ConvertPost(await convertRequest({ engine: 'easyconvert' }));
    expect(res.status).toBe(HTTP_OK);
    const body = await res.json();
    expect(body.engine).toBe('easyconvert');
    expect(body.engineVersion).toBe(await installedEngineVersion('easyconvert'));
    expect(body.engineUsed).toBe('internal-fallback');
  });

  oracleTest('converts with the program of the pair and names it, with the installed version', ['7z'], async () => {
    const res = await v1ConvertPost(await convertRequest({ engine: '7zip', engineVersion: await installedEngineVersion('7zip') }));
    expect(res.status).toBe(HTTP_OK);
    const body = await res.json();
    expect(body).toMatchObject({ engine: '7zip', engineUsed: 'native-7z', engineVersion: await installedEngineVersion('7zip') });
  });

  it('reports the engine of a conversion that named none', async () => {
    const res = await v1ConvertPost(await convertRequest(undefined));
    expect(res.status).toBe(HTTP_OK);
    const body = await res.json();
    expect(['7zip', 'easyconvert']).toContain(body.engine);
    expect(body.engineVersion).toBe(await installedEngineVersion(body.engine));
  });

  it('sends the engine and its version as headers of a raw response', async () => {
    const res = await v1ConvertPost(await convertRequest({ engine: 'easyconvert' }, { Accept: 'application/octet-stream' }));
    expect(res.status).toBe(HTTP_OK);
    expect(res.headers.get('X-Engine')).toBe('easyconvert');
    expect(res.headers.get('X-Engine-Version')).toBe(await installedEngineVersion('easyconvert'));
  });

  it('refuses an engine the pair does not list with the code and the engines of the pair, and charges nothing', async () => {
    const before = await remaining();
    const res = await v1ConvertPost(await convertRequest({ engine: 'libreoffice' }));
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = await res.json();
    expect(body).toMatchObject({ status: 422, code: 'engine_not_offered', engines: ['7zip', 'easyconvert'] });
    expect(body.detail).toContain("'libreoffice'");
    expect(await remaining()).toBe(before);
  });

  it('refuses an engine nobody knows with the same code', async () => {
    const res = await v1ConvertPost(await convertRequest({ engine: 'word' }));
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(await res.json()).toMatchObject({ code: 'engine_not_offered', engines: ['7zip', 'easyconvert'] });
  });

  it('refuses a version other than the installed one, names the installed one, and charges nothing', async () => {
    const before = await remaining();
    const res = await v1ConvertPost(await convertRequest({ engine: 'easyconvert', engineVersion: '0.0.1' }));
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'engine_version_unavailable', engine: 'easyconvert', installedVersion: await installedEngineVersion('easyconvert') });
    expect(await remaining()).toBe(before);
  });

  it('refuses a version without an engine', async () => {
    const res = await v1ConvertPost(await convertRequest({ engineVersion: '1.0' }));
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(await res.json()).toMatchObject({ code: 'engine_not_offered' });
  });

  it('refuses an engine that is not a string by the options contract', async () => {
    const res = await v1ConvertPost(await convertRequest({ engine: 7 }));
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    const body = await res.json();
    expect(body.invalidParams?.map((p: { name: string }) => p.name)).toContain('engine');
  });
});

function runWorker(): ConversionJobResult[] {
  const results: ConversionJobResult[] = [];
  worker = new Worker<ConversionJobData, ConversionJobResult>([...allConversionQueues] as never, processConversionJob, { concurrency: 2 });
  attachJobLifecycleListeners(worker);
  worker.on('completed', (_job: unknown, result: ConversionJobResult) => results.push(result));
  return results;
}

async function submit(body: Record<string, unknown>): Promise<Response> {
  return createJob(
    new NextRequest(`${BASE_URL}/api/v1/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secretKey}` },
      body: JSON.stringify(body),
    })
  );
}

async function jobView(jobId: string): Promise<Record<string, any>> {
  const res = await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${secretKey}` } }), { params: Promise.resolve({ id: jobId }) });
  expect(res.status).toBe(HTTP_OK);
  return res.json();
}

describe('POST /api/v1/jobs with an engine', () => {
  it('runs the job with the engine and reports it on the job and its result', async () => {
    runWorker();
    const res = await submit({ filename: 'bundle.zip', inputBufferBase64: (await zipBytes()).toString('base64'), targetFormat: 'tar', options: { engine: 'easyconvert' } });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await jobView(jobId)).status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });
    const view = await jobView(jobId);
    const version = await installedEngineVersion('easyconvert');
    expect(view).toMatchObject({ engine: 'easyconvert', engineVersion: version, engineUsed: 'internal-fallback' });
    expect(view.result).toMatchObject({ engine: 'easyconvert', engineVersion: version });
  }, WAIT_MS + 10_000);

  it('refuses an engine the pair does not list before a job exists, with the engines of the pair', async () => {
    const before = await remaining();
    const enqueued = vi.spyOn(conversionQueue, 'add');
    const res = await submit({ filename: 'bundle.zip', inputBufferBase64: (await zipBytes()).toString('base64'), targetFormat: 'tar', options: { engine: 'poppler' } });
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(await res.json()).toMatchObject({ code: 'engine_not_offered', engines: ['7zip', 'easyconvert'] });
    expect(enqueued).not.toHaveBeenCalled();
    expect(await remaining()).toBe(before);
  });

  it('refuses an engine version that is not installed', async () => {
    const res = await submit({ filename: 'bundle.zip', inputBufferBase64: (await zipBytes()).toString('base64'), targetFormat: 'tar', options: { engine: 'easyconvert', engineVersion: '9.9.9' } });
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(await res.json()).toMatchObject({ code: 'engine_version_unavailable' });
  });
});

describe('a task of a pipeline with an engine', () => {
  const tasks = (engine: string) => [{ name: 'to-json', operation: 'convert', targetFormat: 'json', options: { engine } }];

  it('is checked against its own pair before anything is reserved', async () => {
    const res = await submit({ filename: 'scores.csv', inputBufferBase64: Buffer.from(CSV).toString('base64'), tasks: tasks('libreoffice') });
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(await res.json()).toMatchObject({ code: 'engine_not_offered', engines: ['easyconvert'] });
  });

  it('converts with the engine it names', async () => {
    const results = runWorker();
    const res = await submit({ filename: 'scores.csv', inputBufferBase64: Buffer.from(CSV).toString('base64'), tasks: tasks('easyconvert') });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId))?.status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });
    expect(results.map((r) => r.engine)).toContain('easyconvert');
  }, WAIT_MS + 10_000);
});

describe('a node of a graph with an engine', () => {
  const graph = (engine: string) => ({
    nodes: {
      source: { op: 'import.upload', storageKey: 'inline' },
      convert: { op: 'convert', input: 'source', targetFormat: 'json', options: { engine } },
      keep: { op: 'export.internal', input: 'convert' },
    },
  });

  it('runs the engine it names and reports it on both the node job record and the GET /api/v1/jobs/{id} graph view', async () => {
    const results = runWorker();
    const res = await submit({ filename: 'scores.csv', inputBufferBase64: Buffer.from(CSV).toString('base64'), graph: graph('easyconvert') });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId))?.status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });
    const version = await installedEngineVersion('easyconvert');
    const node = results.find((r) => r.engine !== undefined);
    expect(node).toMatchObject({ engine: 'easyconvert', engineVersion: version });
    const view = await jobView(jobId);
    expect(view.nodes.convert).toMatchObject({ status: 'completed', engine: 'easyconvert', engineVersion: version });
    expect(view.nodes.source).not.toHaveProperty('engine');
    expect(view.nodes.source).not.toHaveProperty('engineVersion');
    expect(view.nodes.keep).not.toHaveProperty('engine');
    expect(view.nodes.keep).not.toHaveProperty('engineVersion');
  }, WAIT_MS + 10_000);

  it('reports per-node engine and version on named-task graphs in job view, job list, and graph.completed webhook', async () => {
    runWorker();
    const dispatch = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'wh_graph_engine' } as never);
    const key = `uploads/named-engine-${Date.now()}-${Math.random().toString(36).slice(2)}/scores.csv`;
    await s3Storage.saveObject(key, Buffer.from(CSV), 'text/csv', 'scores.csv', 60 * 60 * 1000);
    const res = await submit({
      tasks: {
        up: { operation: 'import/upload', storage_key: key },
        'to-json': { operation: 'convert', input: 'up', output_format: 'json', options: { engine: 'easyconvert' } },
        out: { operation: 'export/url', input: 'to-json' },
      },
      webhookUrl: 'https://93.184.215.14/hook',
      webhookSecret: 'whsec_graph_engine_view',
    });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId))?.status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });

    const version = await installedEngineVersion('easyconvert');
    const view = await jobView(jobId);
    expect(view.nodes['to-json']).toMatchObject({ status: 'completed', engine: 'easyconvert', engineVersion: version });
    expect(view.tasks['to-json']).toMatchObject({ operation: 'convert', status: 'completed', engine: 'easyconvert', engineVersion: version });
    expect(view.tasks.up).not.toHaveProperty('engine');
    expect(view.tasks.out).not.toHaveProperty('engine');

    const listRes = await listV1Jobs(new NextRequest(`${BASE_URL}/api/v1/jobs?limit=20`, { headers: { Authorization: `Bearer ${secretKey}` } }));
    expect(listRes.status).toBe(HTTP_OK);
    const listed = ((await listRes.json()).jobs as Array<{ jobId: string; tasks?: Record<string, Record<string, unknown>> }>).find(
      (item) => item.jobId === jobId
    );
    expect(listed?.tasks?.['to-json']).toMatchObject({ engine: 'easyconvert', engineVersion: version });

    const hookCall = dispatch.mock.calls.find(([, event]) => event === 'graph.completed');
    expect(hookCall).toBeDefined();
    const hookPayload = hookCall?.[2] as {
      nodes: Record<string, Record<string, unknown>>;
      tasks: Record<string, Record<string, unknown>>;
    };
    expect(hookPayload.nodes['to-json']).toMatchObject({ engine: 'easyconvert', engineVersion: version });
    expect(hookPayload.tasks['to-json']).toMatchObject({ engine: 'easyconvert', engineVersion: version });
  }, WAIT_MS + 10_000);

  it('omits engine and engineVersion on a multi-input convert node when inputs ran on different engines', async () => {
    let callCount = 0;
    const mixedEngine: ConversionEnginePort = {
      name: 'mixed-stub',
      async convert(_input, _source, target, _options, filename) {
        callCount += 1;
        const buffer = Buffer.from(JSON.stringify({ file: filename, call: callCount }));
        return {
          buffer,
          size: buffer.length,
          mimeType: 'application/json',
          filename: `${filename.replace(/\.[^.]+$/, '')}.${target}`,
          engine: callCount === 1 ? 'libreoffice' : 'easyconvert',
          engineVersion: callCount === 1 ? '26.8.3.1' : '0.1.0',
        };
      },
    };
    worker = new Worker<ConversionJobData, ConversionJobResult>([...allConversionQueues] as never, (job) => processNodeJob(job, mixedEngine), { concurrency: 2 });
    attachJobLifecycleListeners(worker);

    const zip = new JSZip();
    zip.file('first.csv', CSV);
    zip.file('second.csv', CSV);
    const archiveBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const res = await submit({
      filename: 'two.zip',
      inputBufferBase64: archiveBuf.toString('base64'),
      graph: {
        nodes: {
          source: { op: 'import.upload', storageKey: 'inline' },
          unpack: { op: 'archive.extract', input: 'source' },
          convert: { op: 'convert', input: 'unpack', targetFormat: 'json' },
          keep: { op: 'export.internal', input: 'convert' },
        },
      },
    });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId))?.status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });

    const view = await jobView(jobId);
    expect(view.nodes.convert.status).toBe('completed');
    expect(view.nodes.convert).not.toHaveProperty('engine');
    expect(view.nodes.convert).not.toHaveProperty('engineVersion');
  }, WAIT_MS + 10_000);

  it('keeps engine when multi-input conversions use the same engine with empty vs absent version, and omits both when versions differ', async () => {
    let callCount = 0;
    const scenario = { mode: 'empty-vs-undef' as 'empty-vs-undef' | 'mixed-versions' };
    const stubEngine: ConversionEnginePort = {
      name: 'version-edge-stub',
      async convert(_input, _source, target, _options, filename) {
        callCount += 1;
        const buffer = Buffer.from(JSON.stringify({ file: filename, call: callCount }));
        if (scenario.mode === 'empty-vs-undef') {
          return {
            buffer,
            size: buffer.length,
            mimeType: 'application/json',
            filename: `${filename.replace(/\.[^.]+$/, '')}.${target}`,
            engine: 'libraw',
            engineVersion: callCount === 1 ? '' : undefined,
          };
        }
        return {
          buffer,
          size: buffer.length,
          mimeType: 'application/json',
          filename: `${filename.replace(/\.[^.]+$/, '')}.${target}`,
          engine: 'libreoffice',
          engineVersion: callCount === 1 ? '26.8.3.1' : '25.2.3.2',
        };
      },
    };
    worker = new Worker<ConversionJobData, ConversionJobResult>([...allConversionQueues] as never, (job) => processNodeJob(job, stubEngine), { concurrency: 2 });
    attachJobLifecycleListeners(worker);

    const makeZip = async () => {
      const zip = new JSZip();
      zip.file('first.csv', CSV);
      zip.file('second.csv', CSV);
      return (await zip.generateAsync({ type: 'nodebuffer' })).toString('base64');
    };
    const twoFileGraph = {
      nodes: {
        source: { op: 'import.upload', storageKey: 'inline' },
        unpack: { op: 'archive.extract', input: 'source' },
        convert: { op: 'convert', input: 'unpack', targetFormat: 'json' },
        keep: { op: 'export.internal', input: 'convert' },
      },
    };

    const res1 = await submit({ filename: 'two.zip', inputBufferBase64: await makeZip(), graph: twoFileGraph });
    expect(res1.status).toBe(HTTP_ACCEPTED);
    const { jobId: jobId1 } = await res1.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId1))?.status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });
    const view1 = await jobView(jobId1);
    expect(view1.nodes.convert).toMatchObject({ status: 'completed', engine: 'libraw' });
    expect(view1.nodes.convert).not.toHaveProperty('engineVersion');

    scenario.mode = 'mixed-versions';
    callCount = 0;
    const res2 = await submit({ filename: 'two.zip', inputBufferBase64: await makeZip(), graph: twoFileGraph });
    expect(res2.status).toBe(HTTP_ACCEPTED);
    const { jobId: jobId2 } = await res2.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId2))?.status).toBe('completed'), { timeout: WAIT_MS, interval: 100 });
    const view2 = await jobView(jobId2);
    expect(view2.nodes.convert.status).toBe('completed');
    expect(view2.nodes.convert).not.toHaveProperty('engine');
    expect(view2.nodes.convert).not.toHaveProperty('engineVersion');
  }, WAIT_MS + 10_000);

  it('carries completed node engine metadata alongside downstream failure in graph.failed webhook and job view', async () => {
    runWorker();
    const dispatch = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'wh_graph_failed' } as never);
    const key = `uploads/failed-engine-${Date.now()}-${Math.random().toString(36).slice(2)}/scores.csv`;
    await s3Storage.saveObject(key, Buffer.from(CSV), 'text/csv', 'scores.csv', 60 * 60 * 1000);
    const res = await submit({
      tasks: {
        up: { operation: 'import/upload', storage_key: key },
        'step-ok': { operation: 'convert', input: 'up', output_format: 'json', options: { engine: 'easyconvert' } },
        'step-fail': { operation: 'convert', input: 'step-ok', output_format: 'csv', options: { engine: 'libreoffice' } },
        out: { operation: 'export/url', input: 'step-fail' },
      },
      webhookUrl: 'https://93.184.215.14/hook',
      webhookSecret: 'whsec_graph_failed_engine',
    });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId))?.status).toBe('failed'), { timeout: WAIT_MS, interval: 100 });

    const version = await installedEngineVersion('easyconvert');
    const view = await jobView(jobId);
    expect(view.nodes['step-ok']).toMatchObject({ status: 'completed', engine: 'easyconvert', engineVersion: version });
    expect(view.nodes['step-fail'].status).toBe('failed');
    expect(view.nodes['step-fail']).not.toHaveProperty('engine');
    expect(view.tasks['step-ok']).toMatchObject({ status: 'completed', engine: 'easyconvert', engineVersion: version });
    expect(view.tasks['step-fail'].status).toBe('failed');

    const hookCall = dispatch.mock.calls.find(([, event]) => event === 'graph.failed');
    expect(hookCall).toBeDefined();
    const hookPayload = hookCall?.[2] as {
      nodes: Record<string, Record<string, unknown>>;
      tasks: Record<string, Record<string, unknown>>;
    };
    expect(hookPayload.nodes['step-ok']).toMatchObject({ status: 'completed', engine: 'easyconvert', engineVersion: version });
    expect(hookPayload.nodes['step-fail']).not.toHaveProperty('engine');
    expect(hookPayload.tasks['step-ok']).toMatchObject({ status: 'completed', engine: 'easyconvert', engineVersion: version });
  }, WAIT_MS + 10_000);

  it('refuses an engine id nobody knows when the graph is submitted', async () => {
    const res = await submit({ filename: 'scores.csv', inputBufferBase64: Buffer.from(CSV).toString('base64'), graph: graph('word') });
    expect(res.status).toBe(HTTP_UNPROCESSABLE);
    expect(await res.json()).toMatchObject({ code: 'engine_not_offered' });
  });

  it('fails the node, with the refusal, when the engine does not list the pair the node reads and writes', async () => {
    runWorker();
    const res = await submit({ filename: 'scores.csv', inputBufferBase64: Buffer.from(CSV).toString('base64'), graph: graph('libreoffice') });
    expect(res.status).toBe(HTTP_ACCEPTED);
    const { jobId } = await res.json();
    await vi.waitFor(async () => expect((await graphScheduler.getGraphState(jobId))?.status).toBe('failed'), { timeout: WAIT_MS, interval: 100 });
    const state = await graphScheduler.getGraphState(jobId);
    expect(state?.nodes.convert.error).toMatch(/Engine 'libreoffice' does not convert \.csv to \.json/);
  }, WAIT_MS + 10_000);
});

describe('GET /api/formats with engines', () => {
  const get = async (query = ''): Promise<Response> => getFormats(new NextRequest(`${BASE_URL}/api/formats${query}`));

  it('lists every engine of the deployment with its installed version and default/latest flags, and keeps the format catalogue', async () => {
    const body = await (await get()).json();
    expect(body.formats.length).toBeGreaterThan(100);
    expect(body).not.toHaveProperty('pairs');
    const easyconvertVersion = await installedEngineVersion('easyconvert');
    const easyconvert = body.engines.find((e: { id: string }) => e.id === 'easyconvert');
    expect(easyconvert).toMatchObject({
      name: 'FileFairy (built-in)',
      installed: true,
      version: easyconvertVersion,
      versions: [{ version: easyconvertVersion, default: true, latest: true }],
    });
    for (const engine of body.engines as Array<{ version?: string; versions: Array<{ version: string; default: boolean; latest: boolean }> }>) {
      expect(Array.isArray(engine.versions)).toBe(true);
      if (engine.version === undefined) {
        expect(engine.versions).toEqual([]);
      } else {
        expect(engine.versions).toEqual([{ version: engine.version, default: true, latest: true }]);
      }
    }
    expect(body.engines.map((e: { id: string }) => e.id)).toEqual(expect.arrayContaining(['libreoffice', 'ffmpeg', 'poppler', '7zip']));
  });

  it('lists the engines of one pair with the version, version flags, the default and whether the program is installed', async () => {
    const res = await get('?source=docx&target=pdf');
    expect(res.status).toBe(HTTP_OK);
    const { pairs } = await res.json();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ source: 'docx', target: 'pdf' });
    expect(pairs[0].engines.map((e: { id: string; default: boolean }) => [e.id, e.default])).toEqual([['libreoffice', true], ['easyconvert', false]]);
    const easyconvertVersion = await installedEngineVersion('easyconvert');
    expect(pairs[0].engines[1]).toMatchObject({
      version: easyconvertVersion,
      versions: [{ version: easyconvertVersion, default: true, latest: true }],
      available: true,
    });
    const libreOfficeVersion = await installedEngineVersion('libreoffice');
    expect(pairs[0].engines[0].available).toBe(libreOfficeVersion !== undefined);
    expect(pairs[0].engines[0].versions).toEqual(
      libreOfficeVersion === undefined ? [] : [{ version: libreOfficeVersion, default: true, latest: true }]
    );
  });

  it('lists one engine for a pair that one engine converts', async () => {
    const { pairs } = await (await get('?source=png&target=jpg')).json();
    expect(pairs[0].engines.map((e: { id: string }) => e.id)).toEqual(['easyconvert']);
  });

  it('lists every target of a source, and the pairs of an engine', async () => {
    const bySource = await (await get('?source=pdf')).json();
    expect(bySource.pairs.length).toBeGreaterThan(10);
    expect(bySource.pairs.every((p: { source: string }) => p.source === 'pdf')).toBe(true);
    const byEngine = await (await get('?engine=poppler&source=pdf')).json();
    expect(byEngine.pairs.length).toBeGreaterThan(0);
    expect(byEngine.pairs.every((p: { engines: Array<{ id: string }> }) => p.engines.some((e) => e.id === 'poppler'))).toBe(true);
    expect(byEngine.pairs.length).toBeLessThan(bySource.pairs.length);
  });

  it('refuses a format or an engine it does not know', async () => {
    expect((await get('?source=nope')).status).toBe(400);
    expect((await get('?source=docx&target=nope')).status).toBe(400);
    const unknown = await get('?engine=word');
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).engines).toContain('libreoffice');
  });

  it('marks readerless formats as available: false in both the catalogue and pair listings', async () => {
    const readerless: string[] = [];
    const catalogue = await (await get()).json();
    for (const id of readerless) {
      const def = catalogue.formats.find((f: { id: string }) => f.id === id);
      expect(def, `catalogue entry for ${id}`).toBeDefined();
      expect(def.available).toBe(false);
    }
    for (const id of ['pdf', 'zip', 'docx']) {
      const def = catalogue.formats.find((f: { id: string }) => f.id === id);
      expect(def?.available).not.toBe(false);
    }
    for (const id of readerless) {
      const { pairs } = await (await get(`?source=${id}`)).json();
      expect(pairs.length).toBeGreaterThan(0);
      for (const pair of pairs) {
        expect(pair.engines.every((e: { available: boolean }) => e.available === false)).toBe(true);
      }
    }
  });

  it('reports live worker fleet engine availability and versions in WEB_EXECUTION_MODE=queue-only even when web has no local native binaries', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    vi.stubEnv('SOFFICE_PATH', '/nonexistent/soffice-on-webslim');
    vi.stubEnv('FFMPEG_PATH', '/nonexistent/ffmpeg-on-webslim');
    resetLocalLiveWorkersForTests();
    try {
      const now = Date.now();
      await publishLiveWorkerEngines(
        [
          { id: 'easyconvert', installed: true, version: '0.1.0' },
          { id: 'libreoffice', installed: true, version: '26.8.3.1' },
          { id: 'ffmpeg', installed: true, version: '7.1.1' },
          { id: 'poppler', installed: false },
        ],
        'worker-arm64-1:100',
        now
      );
      await publishLiveWorkerEngines(
        [{ id: 'poppler', installed: true, version: '25.03.0' }],
        'worker-stale:99',
        now - 120_000
      );

      const catalogue = await (await get()).json();
      expect(catalogue.engines.find((e: { id: string }) => e.id === 'libreoffice')).toEqual({
        id: 'libreoffice',
        name: 'LibreOffice',
        installed: true,
        version: '26.8.3.1',
        versions: [{ version: '26.8.3.1', default: true, latest: true }],
      });
      expect(catalogue.engines.find((e: { id: string }) => e.id === 'ffmpeg')).toEqual({
        id: 'ffmpeg',
        name: 'FFmpeg',
        installed: true,
        version: '7.1.1',
        versions: [{ version: '7.1.1', default: true, latest: true }],
      });
      expect(catalogue.engines.find((e: { id: string }) => e.id === 'poppler')).toEqual({
        id: 'poppler',
        name: 'Poppler',
        installed: false,
        versions: [],
      });

      const { pairs } = await (await get('?source=docx&target=pdf')).json();
      expect(pairs).toHaveLength(1);
      expect(pairs[0].engines[0]).toEqual({
        id: 'libreoffice',
        name: 'LibreOffice',
        version: '26.8.3.1',
        versions: [{ version: '26.8.3.1', default: true, latest: true }],
        default: true,
        available: true,
        optionsSchema: expect.objectContaining({
          type: 'object',
          properties: expect.objectContaining({
            engine: expect.objectContaining({ const: 'libreoffice' }),
          }),
        }),
      });
    } finally {
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });

  it('disables caching on GET /api/formats in queue-only mode until a worker engine snapshot is published and prunes stale worker fields', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();
    try {
      const bootRes = await get();
      expect(bootRes.headers.get('cache-control')).toBe('no-store');

      const now = Date.now();
      const fakeHash: Record<string, string> = {};
      for (let i = 0; i < 70; i++) {
        fakeHash[`00-dead-worker-${String(i).padStart(2, '0')}:1`] = JSON.stringify({
          updatedAt: now - 120_000,
          engines: [{ id: 'poppler', installed: true, version: '25.03.0' }],
        });
      }
      fakeHash['zz-live-worker:99'] = JSON.stringify({
        updatedAt: now,
        engines: [{ id: 'libreoffice', installed: true, version: '26.8.3.1' }],
      });
      const hdelCalls: string[][] = [];
      const getClientSpy = vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
        hgetall: async () => ({ ...fakeHash }),
        hdel: async (_key: string, ...fields: string[]) => {
          hdelCalls.push(fields);
          for (const field of fields) delete fakeHash[field];
          return fields.length;
        },
      } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);
      try {
        const merged = await getLiveWorkerEngines(now);
        expect(merged?.get('libreoffice')).toEqual({
          id: 'libreoffice',
          name: 'LibreOffice',
          installed: true,
          version: '26.8.3.1',
        });
        expect(merged?.get('poppler')?.installed).toBe(false);
        expect(hdelCalls.flat()).toHaveLength(70);
        expect(Object.keys(fakeHash)).toEqual(['zz-live-worker:99']);

        const liveRes = await get();
        expect(liveRes.headers.get('cache-control')).toContain('s-maxage=300');
      } finally {
        getClientSpy.mockRestore();
      }
    } finally {
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });

  it('selects versions deterministically in queue-only mode across partial and multi-worker snapshots', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();
    try {
      const now = Date.now();
      await publishLiveWorkerEngines(
        [
          { id: 'libreoffice', installed: true },
          { id: 'ffmpeg', installed: true, version: '7.1.0' },
        ],
        'worker-a:10',
        now
      );
      await publishLiveWorkerEngines(
        [
          { id: 'libreoffice', installed: true, version: '26.8.3.1' },
          { id: 'ffmpeg', installed: true, version: '7.1.1' },
        ],
        'worker-b:20',
        now
      );

      const catalogue = await (await get('?source=docx&target=pdf')).json();
      expect(catalogue.engines.find((e: { id: string }) => e.id === 'libreoffice')).toEqual({
        id: 'libreoffice',
        name: 'LibreOffice',
        installed: true,
        version: '26.8.3.1',
        versions: [{ version: '26.8.3.1', default: true, latest: true }],
      });
      expect(catalogue.engines.find((e: { id: string }) => e.id === 'ffmpeg')).toEqual({
        id: 'ffmpeg',
        name: 'FFmpeg',
        installed: true,
        version: '7.1.1',
        versions: [
          { version: '7.1.1', default: true, latest: true },
          { version: '7.1.0', default: false, latest: false },
        ],
      });
      expect(catalogue.pairs[0].engines[0].versions).toEqual([
        { version: '26.8.3.1', default: true, latest: true },
      ]);
    } finally {
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });

  it('unions versions[] across multiple live workers, deduplicates, and recomputes default and latest accurately', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();
    try {
      const now = Date.now();
      await publishLiveWorkerEngines(
        [
          {
            id: 'libreoffice',
            installed: true,
            version: '25.2.3.2',
            versions: [
              { version: '25.2.3.2', default: true, latest: true },
              { version: '24.2.7.2', default: false, latest: false },
            ],
          },
        ],
        'worker-legacy:10',
        now
      );
      await publishLiveWorkerEngines(
        [
          {
            id: 'libreoffice',
            installed: true,
            version: '26.8.3.1',
            versions: [
              { version: '26.8.3.1', default: true, latest: true },
              { version: '25.2.3.2', default: false, latest: false },
            ],
          },
        ],
        'worker-modern:20',
        now
      );

      const merged = await getLiveWorkerEngines(now);
      expect(merged?.get('libreoffice')).toEqual({
        id: 'libreoffice',
        name: 'LibreOffice',
        installed: true,
        version: '26.8.3.1',
        versions: [
          { version: '26.8.3.1', default: true, latest: true },
          { version: '25.2.3.2', default: false, latest: false },
          { version: '24.2.7.2', default: false, latest: false },
        ],
      });
    } finally {
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });

  it('validates requested engineVersion against live worker snapshots in queue-only /api/v1/convert before reserving quota', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();
    try {
      const now = Date.now();
      await publishLiveWorkerEngines(
        [
          {
            id: '7zip',
            installed: true,
            version: '24.09',
            versions: [
              { version: '24.09', default: true, latest: true },
              { version: '23.01', default: false, latest: false },
            ],
          },
        ],
        'worker-7z:1',
        now
      );

      const before = await remaining();
      const refused = await v1ConvertPost(await convertRequest({ engine: '7zip', engineVersion: '99.99' }));
      expect(refused.status).toBe(HTTP_UNPROCESSABLE);
      const problem = await refused.json();
      expect(problem).toMatchObject({
        code: 'engine_version_unavailable',
        engine: '7zip',
        installedVersion: '24.09',
      });
      expect(await remaining()).toBe(before);

      // With zero live workers publishing engines, pinned engineVersion also fails closed before quota reservation.
      resetLocalLiveWorkersForTests();
      const noFleetRes = await v1ConvertPost(await convertRequest({ engine: '7zip', engineVersion: '24.09' }));
      expect(noFleetRes.status).toBe(HTTP_UNPROCESSABLE);
      expect(await noFleetRes.json()).toMatchObject({ code: 'engine_version_unavailable', engine: '7zip' });
      expect(await remaining()).toBe(before);
    } finally {
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });

  it('supports ENGINE_VERSIONS_ROOT env override and includes djvused alongside ddjvu in ENGINE_VERSION_BINARIES', () => {
    expect(resolveEngineVersionsRoot({})).toBe(DEFAULT_ENGINE_VERSIONS_ROOT);
    expect(resolveEngineVersionsRoot({ ENGINE_VERSIONS_ROOT: '/custom/engines' })).toBe('/custom/engines');
    expect(resolveEngineVersionsRoot({ ENGINE_VERSIONS_ROOT: 'relative/path' })).toBe(DEFAULT_ENGINE_VERSIONS_ROOT);

    const djvuReqs = ENGINE_VERSION_BINARIES.djvulibre;
    expect(djvuReqs?.flatMap((req) => req.names)).toEqual(['ddjvu', 'djvused']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'djvu-ver-bin-'));
    try {
      const ddjvu = path.join(dir, 'ddjvu');
      const djvused = path.join(dir, 'djvused');
      fs.writeFileSync(ddjvu, '#!/bin/sh\n', { mode: 0o755 });
      fs.writeFileSync(djvused, '#!/bin/sh\n', { mode: 0o755 });
      const resolved = versionDirectoryBinaries('djvulibre', dir);
      expect(resolved).toEqual({
        probeBinary: ddjvu,
        overrides: {
          DDJVU_PATH: ddjvu,
          DJVUSED_PATH: djvused,
        },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a worker co-installed version list in queue-only mode and on its pairs', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();
    try {
      await publishLiveWorkerEngines(
        [
          {
            id: 'libreoffice',
            installed: true,
            version: '26.8.3.1',
            versions: [
              { version: '26.8.3.1', default: true, latest: true },
              { version: '24.2.7.2', default: false, latest: false },
            ],
          },
        ],
        'worker-versions:30',
        Date.now()
      );
      const catalogue = await (await get('?source=docx&target=pdf')).json();
      const expected = [
        { version: '26.8.3.1', default: true, latest: true },
        { version: '24.2.7.2', default: false, latest: false },
      ];
      expect(catalogue.engines.find((engine: { id: string }) => engine.id === 'libreoffice').versions).toEqual(expected);
      expect(catalogue.pairs[0].engines[0].versions).toEqual(expected);
    } finally {
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });
});

describe('the OpenAPI document', () => {
  it('names the engine options, the engine fields of a result, the refusal codes and the formats parameters', async () => {
    const spec = await (await getOpenApiSpec()).json();
    const options = spec.components.schemas.ConversionOptions.properties;
    expect(options.engine).toMatchObject({ type: 'string' });
    expect(options.engineVersion).toMatchObject({ type: 'string' });
    expect(spec.components.schemas.ConversionResponse.properties.engine).toBeDefined();
    expect(spec.components.schemas.ConversionResponse.properties.engineVersion).toBeDefined();
    expect(spec.components.schemas.JobResource.properties.result.properties.engine).toBeDefined();
    expect(spec.components.schemas.GraphNodeReport.properties.engine).toBeDefined();
    expect(spec.components.schemas.GraphNodeReport.properties.engineVersion).toBeDefined();
    expect(spec.components.schemas.JobResource.properties.nodes.additionalProperties.$ref).toBe('#/components/schemas/GraphNodeReport');
    expect(spec.components.schemas.TaskReport.properties.engine).toBeDefined();
    expect(spec.components.schemas.TaskReport.properties.engineVersion).toBeDefined();
    expect(spec.webhooks['graph.completed'].post.requestBody.content['application/json'].schema.properties.data.properties.nodes.additionalProperties.$ref).toBe('#/components/schemas/GraphNodeReport');
    const problem = JSON.stringify(spec.paths['/api/v1/convert'].post.responses['422']);
    expect(problem).toContain('engine_not_offered');
    expect(problem).toContain('engine_version_unavailable');
    const formats = spec.paths['/api/formats'].get;
    expect(formats.parameters.map((p: { name: string }) => p.name)).toEqual(['category', 'source', 'target', 'engine']);
    expect(spec.components.schemas.Engine.properties.id.enum).toContain('libreoffice');
    expect(spec.components.schemas.EngineVersion).toMatchObject({
      type: 'object',
      required: ['version', 'default', 'latest'],
    });
    expect(spec.components.schemas.Engine.required).toContain('versions');
    expect(spec.components.schemas.Engine.properties.versions.items.$ref).toBe('#/components/schemas/EngineVersion');
    expect(spec.components.schemas.PairEngine.required).toContain('versions');
    expect(spec.components.schemas.PairEngine.properties.versions.items.$ref).toBe('#/components/schemas/EngineVersion');
    expect(Object.keys(spec.paths['/api/v1/convert'].post.responses['200'].headers)).toEqual(expect.arrayContaining(['X-Engine', 'X-Engine-Version']));
  });
});
