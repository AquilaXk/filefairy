import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureServerLogs } from './helpers/log-capture';
import JSZip from 'jszip';
import { NextRequest } from 'next/server';
import { POST as convertRoute } from '../src/app/api/convert/route';
import { POST as batchConvertPost } from '../src/app/api/convert/batch/route';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { POST as v1JobsPost } from '../src/app/api/v1/jobs/route';
import { GET as getV1JobRoute } from '../src/app/api/v1/jobs/[id]/route';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { Worker } from '../src/lib/queue/bullmq-engine';
import { allConversionQueues, attachJobLifecycleListeners, conversionQueue, processConversionJob } from '../src/lib/queue/conversion-queue';
import { webhookDispatcher } from '../src/lib/api-keys/webhook-dispatcher';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import {
  CONVERSION_WARNINGS_HEADER,
  MAX_CONVERSION_WARNINGS,
  MAX_CONVERSION_WARNING_CHARS,
  conversionWarningsFields,
  conversionWarningsHeaders,
  parseConversionWarningsHeader,
} from '../src/lib/api/conversion-warnings';
import { overrideImageFetchRules } from '../src/lib/conversions/html-image-fetch';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { craftDocx } from './helpers/docx-craft';
import { withMissingBinary } from './helpers/native-tools';

/**
 * A conversion that leaves part of the document out says so on every surface that reports its result: the v1 convert
 * JSON and headers, the internal convert headers, the job view and its result, and the OpenAPI document. The page
 * below has two images that cannot be loaded (a relative reference, and a host that does not resolve: no test reaches a
 * real network) and one that is embedded.
 */

const BASE_URL = 'http://localhost:3000';
const HTTP_OK = 200;
const PAGE = '<html><body><p>Quarterly summary text.</p><img src="Images/EIC012-1.GIF"><img src="https://example.com/logo.png"></body></html>';
const EXPECTED_WARNINGS = [
  'Left out the image "Images/EIC012-1.GIF": only absolute http and https images are loaded.',
  'Left out the image "https://example.com/logo.png": the host could not be resolved.',
];

const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
const EMPTY_OUTPUT_WARNINGS = ['emptyOutput'];

/** A workbook whose sheet data is empty, written from ECMA-376, with one option for a cell of content. */
async function workbookWithRows(rows: string[][] = []): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="${TYPES_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SHEET_TYPE}"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${SHEET_NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  const body = rows.map((row, r) => `<row r="${r + 1}">${row.map((text, c) => `<c r="${'ABC'[c]}${r + 1}" t="inlineStr"><is><t>${text}</t></is></c>`).join('')}</row>`).join('');
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${SHEET_NS}"><sheetData>${body}</sheetData></worksheet>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

function v1EmptyForm(buffer: Buffer, filename: string, targetFormat: string): FormData {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)]), filename);
  form.append('targetFormat', targetFormat);
  return form;
}

function v1FormRequest(form: FormData, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: { Authorization: `Bearer ${secretKey}`, ...headers }, body: form });
}

function webFormRequest(buffer: Buffer, filename: string, targetFormat: string): NextRequest {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(buffer)], filename));
  form.append('targetFormat', targetFormat);
  return new NextRequest(`${BASE_URL}/api/convert`, { method: 'POST', body: form });
}

function batchFormRequest(files: Array<{ buffer: Buffer; filename: string }>): FormData {
  const form = new FormData();
  for (const file of files) {
    form.append('files', new Blob([new Uint8Array(file.buffer)]), file.filename);
  }
  form.append('targetFormats', JSON.stringify({ default: 'csv' }));
  return form;
}

async function batchWarningsOf(res: Response): Promise<Array<{ filename: string; warnings: string[]; emptyOutput: boolean }>> {
  const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
  const entry = zip.file('_warnings.json');
  expect(entry).not.toBeNull();
  return JSON.parse(await entry!.async('string')) as Array<{ filename: string; warnings: string[]; emptyOutput: boolean }>;
}

function emptyDocx(): Promise<Buffer> {
  return craftDocx({ body: '<w:p/>' });
}

function waitForCompleted(worker: Worker<ConversionJobData, ConversionJobResult>, work: () => Promise<unknown>): Promise<unknown> {
  const done = new Promise<void>((resolve) => {
    worker.on('completed', () => resolve());
    worker.on('failed', () => resolve());
  });
  return work().then(async (value) => {
    await done;
    return value;
  });
}

let secretKey: string;
let apiKeyId: string;
let userId: string;
let restoreFetchEnvironment: (() => void) | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  restoreFetchEnvironment?.();
});

beforeEach(async () => {
  restoreFetchEnvironment = overrideImageFetchRules({ hosts: {} });
  const user = await userStore.createUser({
    name: 'Warnings Tester',
    email: `warnings_${Date.now()}_${Math.random().toString(36).slice(2)}@easyconvert.local`,
    tier: 'paid',
  });
  userId = user.id;
  const created = await redisKeyStore.generateApiKey(user.id, 'Warnings Key', { scopes: ['convert:write', 'convert:read'] });
  secretKey = created.secretKey;
  apiKeyId = created.key.id;
});

function v1Request(page: string, headers: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  form.append('file', new Blob([page], { type: 'text/html' }), 'report.html');
  form.append('targetFormat', 'pdf');
  return new NextRequest(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: { Authorization: `Bearer ${secretKey}`, ...headers }, body: form });
}

describe('POST /api/v1/convert reports conversion warnings', () => {
  it('lists each omitted image in the JSON body', async () => {
    const res = await withMissingBinary('SOFFICE_PATH', () => v1ConvertPost(v1Request(PAGE)));
    expect(res.status).toBe(HTTP_OK);
    expect((await res.json()).warnings).toEqual(EXPECTED_WARNINGS);
  });

  it('sends them percent-encoded in a header on a raw response', async () => {
    const res = await withMissingBinary('SOFFICE_PATH', () => v1ConvertPost(v1Request(PAGE, { Accept: 'application/octet-stream' })));
    expect(res.status).toBe(HTTP_OK);
    const header = res.headers.get(CONVERSION_WARNINGS_HEADER) ?? '';
    expect(header.split(',').map(decodeURIComponent)).toEqual(EXPECTED_WARNINGS);
  });

  it('sends no warnings for a page without external images', async () => {
    const res = await withMissingBinary('SOFFICE_PATH', () => v1ConvertPost(v1Request('<html><body><p>Plain page.</p></body></html>')));
    expect(await res.json()).not.toHaveProperty('warnings');
  });
});

describe('POST /api/convert reports conversion warnings', () => {
  it('sends the header on the inline response', async () => {
    const form = new FormData();
    form.append('file', new File([PAGE], 'report.html', { type: 'text/html' }));
    form.append('targetFormat', 'pdf');
    const res = await withMissingBinary('SOFFICE_PATH', () => convertRoute(new NextRequest(`${BASE_URL}/api/convert`, { method: 'POST', body: form })));
    expect(res.status).toBe(HTTP_OK);
    expect((res.headers.get(CONVERSION_WARNINGS_HEADER) ?? '').split(',').map(decodeURIComponent)).toEqual(EXPECTED_WARNINGS);
  });
});

describe('POST /api/convert/batch reports conversion warnings per file in the ZIP', () => {
  it('lists emptyOutput and an empty list for a file without warnings in _warnings.json', async () => {
    const empty = await workbookWithRows();
    const cells = await workbookWithRows([['Region', 'Units'], ['North', '12']]);
    const res = await batchConvertPost(
      new NextRequest(`${BASE_URL}/api/convert/batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}` },
        body: batchFormRequest([
          { buffer: empty, filename: 'empty.xlsx' },
          { buffer: cells, filename: 'cells.xlsx' },
        ]),
      })
    );
    expect(res.status).toBe(HTTP_OK);
    expect(await batchWarningsOf(res)).toEqual([
      { filename: 'empty.csv', warnings: EMPTY_OUTPUT_WARNINGS, emptyOutput: true },
      { filename: 'cells.csv', warnings: [], emptyOutput: false },
    ]);
  });

  it('leaves _warnings.json out when no file has warnings', async () => {
    const cells = await workbookWithRows([['Region', 'Units'], ['North', '12']]);
    const res = await batchConvertPost(
      new NextRequest(`${BASE_URL}/api/convert/batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}` },
        body: batchFormRequest([{ buffer: cells, filename: 'cells.xlsx' }]),
      })
    );
    expect(res.status).toBe(HTTP_OK);
    const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
    expect(zip.file('_warnings.json')).toBeNull();
  });
});

describe('GET /api/v1/jobs/{id} reports conversion warnings', () => {
  it('carries the list in the job view and in its result', async () => {
    const worker = new Worker(conversionQueue, processConversionJob, { concurrency: 1 });
    const done = new Promise<void>((resolve) => {
      worker.on('completed', () => resolve());
      worker.on('failed', () => resolve());
    });
    const page = Buffer.from(PAGE, 'utf-8');
    const job = await withMissingBinary('SOFFICE_PATH', async () => {
      const added = await conversionQueue.add('convert', {
        jobId: '',
        originalFilename: 'report.html',
        sourceFormat: 'html',
        targetFormat: 'pdf',
        fileSize: page.length,
        options: {},
        inputBufferBase64: page.toString('base64'),
        userId,
      });
      await done;
      return added;
    });
    await worker.close();
    const res = await getV1JobRoute(new NextRequest(`${BASE_URL}/api/v1/jobs/${job.id}`, { headers: { Authorization: `Bearer ${secretKey}` } }), {
      params: Promise.resolve({ id: job.id }),
    });
    const body = await res.json();
    expect(body.status).toBe('completed');
    expect(body.warnings).toEqual(EXPECTED_WARNINGS);
    expect(body.result.warnings).toEqual(EXPECTED_WARNINGS);
  });
});

describe('GET /api/v1/jobs/{id} reports graph conversion warnings by node and for the graph', () => {
  it('carries node warnings under nodes and the combined list on the graph and its result', async () => {
    const input = await workbookWithRows();
    const res = await v1JobsPost(
      new NextRequest(`${BASE_URL}/api/v1/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secretKey}` },
        body: JSON.stringify({
          graph: {
            failurePolicy: 'fail_fast',
            nodes: {
              src: { op: 'import.base64', file: input.toString('base64'), filename: 'empty.xlsx' },
              conv: { op: 'convert', input: 'src', targetFormat: 'csv' },
              out: { op: 'export.internal', input: 'conv' },
            },
          },
        }),
      })
    );
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const worker = new Worker(allConversionQueues as never, processConversionJob, { concurrency: 1 });
    attachJobLifecycleListeners(worker);
    try {
      await vi.waitFor(async () => {
        const view = await getV1JobRoute(
          new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${secretKey}` } }),
          { params: Promise.resolve({ id: jobId }) }
        );
        expect((await view.json()).status).toBe('completed');
      }, { timeout: 20_000, interval: 100 });
    } finally {
      await worker.close();
      info.mockRestore();
    }
    const view = await getV1JobRoute(
      new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${secretKey}` } }),
      { params: Promise.resolve({ id: jobId }) }
    );
    const body = await view.json();
    expect(body.status).toBe('completed');
    expect(body.warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
    expect(body.nodes.conv.warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
    expect(body.nodes.src).not.toHaveProperty('warnings');
    expect(body.result.warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
  });
});

describe('conversionWarningsFields', () => {
  it('reads the list from the result metadata or from a stored job result', () => {
    expect(conversionWarningsFields({ metadata: { warnings: ['a'] } })).toEqual({ warnings: ['a'] });
    expect(conversionWarningsFields({ warnings: ['b'] })).toEqual({ warnings: ['b'] });
  });

  it('promotes metadata.emptyOutput to a single warning, including beside other warnings and at the cap', () => {
    expect(conversionWarningsFields({ metadata: { emptyOutput: true } })).toEqual({ warnings: EMPTY_OUTPUT_WARNINGS });
    expect(conversionWarningsFields({ metadata: { emptyOutput: false } })).toEqual({});
    expect(conversionWarningsFields({ metadata: { emptyOutput: 'true' } })).toEqual({});
    expect(conversionWarningsFields({ metadata: { warnings: ['a'], emptyOutput: true } })).toEqual({ warnings: ['emptyOutput', 'a'] });
    expect(conversionWarningsFields({ metadata: { warnings: ['a', 'emptyOutput'], emptyOutput: true } })).toEqual({ warnings: ['emptyOutput', 'a'] });
    const many = Array.from({ length: MAX_CONVERSION_WARNINGS }, (_, i) => `w${i}`);
    const fields = conversionWarningsFields({ warnings: many, metadata: { emptyOutput: true } });
    expect(fields.warnings).toHaveLength(MAX_CONVERSION_WARNINGS);
    expect(fields.warnings?.[0]).toBe('emptyOutput');
    expect(fields.warnings?.at(-1)).toBe(`w${MAX_CONVERSION_WARNINGS - 2}`);
    expect(conversionWarningsHeaders({ metadata: { emptyOutput: true } })).toEqual({ [CONVERSION_WARNINGS_HEADER]: 'emptyOutput' });
  });

  it('sends nothing for an empty or malformed value', () => {
    expect(conversionWarningsFields({})).toEqual({});
    expect(conversionWarningsFields({ metadata: { warnings: [] } })).toEqual({});
    expect(conversionWarningsFields({ metadata: { warnings: 'left out' } })).toEqual({});
    expect(conversionWarningsFields({ warnings: [1, null, {}, '  '] })).toEqual({});
  });

  it('keeps strings only, strips control characters and bounds the text and the count', () => {
    const fields = conversionWarningsFields({ warnings: [7, `a\u0000b\nc${'x'.repeat(MAX_CONVERSION_WARNING_CHARS * 2)}`, 'ok'] });
    expect(fields.warnings).toHaveLength(2);
    expect(fields.warnings?.[0].startsWith('a b c')).toBe(true);
    expect([...(fields.warnings?.[0] ?? '')]).toHaveLength(MAX_CONVERSION_WARNING_CHARS);
    expect(fields.warnings?.[1]).toBe('ok');
    const many = Array.from({ length: MAX_CONVERSION_WARNINGS + 9 }, (_, i) => `w${i}`);
    expect(conversionWarningsFields({ warnings: many }).warnings).toHaveLength(MAX_CONVERSION_WARNINGS);
  });

  it('writes a header of percent-encoded entries, printable ASCII, cut at an entry boundary', () => {
    expect(conversionWarningsHeaders({ warnings: ['Left out "é", 1'] })).toEqual({ [CONVERSION_WARNINGS_HEADER]: encodeURIComponent('Left out "é", 1') });
    expect(conversionWarningsHeaders({})).toEqual({});
    const long = Array.from({ length: MAX_CONVERSION_WARNINGS }, () => 'y'.repeat(MAX_CONVERSION_WARNING_CHARS));
    const value = conversionWarningsHeaders({ warnings: long })[CONVERSION_WARNINGS_HEADER];
    expect(value.length).toBeLessThanOrEqual(2048);
    expect(value).toMatch(/^[\x20-\x7e]+$/);
    expect(value.split(',').every((entry) => entry.length === MAX_CONVERSION_WARNING_CHARS)).toBe(true);
  });

  it('parses a header of percent-encoded entries, skipping malformed ones and duplicates', () => {
    expect(parseConversionWarningsHeader(`${encodeURIComponent('Left out "é", 1')},ok,ok`)).toEqual(['Left out "é", 1', 'ok']);
    expect(parseConversionWarningsHeader('%E0%A4%A,ok')).toEqual(['ok']);
    expect(parseConversionWarningsHeader(null)).toEqual([]);
    expect(parseConversionWarningsHeader('')).toEqual([]);
  });
});

describe('empty documents report the emptyOutput warning on every conversion surface', () => {
  it('reports an empty xlsx to csv in the v1 JSON, the v1 raw header and the web header', async () => {
    const input = await workbookWithRows();
    const json = await v1ConvertPost(v1FormRequest(v1EmptyForm(input, 'empty.xlsx', 'csv')));
    expect(json.status).toBe(HTTP_OK);
    expect((await json.json()).warnings).toEqual(EMPTY_OUTPUT_WARNINGS);

    const raw = await v1ConvertPost(v1FormRequest(v1EmptyForm(input, 'empty.xlsx', 'csv'), { Accept: 'application/octet-stream' }));
    expect(raw.status).toBe(HTTP_OK);
    expect(raw.headers.get(CONVERSION_WARNINGS_HEADER)).toBe('emptyOutput');

    const web = await convertRoute(webFormRequest(input, 'empty.xlsx', 'csv'));
    expect(web.status).toBe(HTTP_OK);
    expect(web.headers.get(CONVERSION_WARNINGS_HEADER)).toBe('emptyOutput');
  });

  it('reports an empty docx to txt on the v1 and web routes', async () => {
    const input = await emptyDocx();
    const json = await v1ConvertPost(v1FormRequest(v1EmptyForm(input, 'empty.docx', 'txt')));
    expect(json.status).toBe(HTTP_OK);
    expect((await json.json()).warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
    const web = await convertRoute(webFormRequest(input, 'empty.docx', 'txt'));
    expect(web.status).toBe(HTTP_OK);
    expect(web.headers.get(CONVERSION_WARNINGS_HEADER)).toBe('emptyOutput');
  });

  it('sends no warnings for a workbook with content', async () => {
    const input = await workbookWithRows([['Region', 'Units'], ['North', '12']]);
    const json = await v1ConvertPost(v1FormRequest(v1EmptyForm(input, 'cells.xlsx', 'csv')));
    expect(json.status).toBe(HTTP_OK);
    const body = await json.json();
    expect(body).not.toHaveProperty('warnings');
    const raw = await v1ConvertPost(v1FormRequest(v1EmptyForm(input, 'cells.xlsx', 'csv'), { Accept: 'application/octet-stream' }));
    expect(raw.headers.get(CONVERSION_WARNINGS_HEADER)).toBeNull();
  });

  it('carries the worker return warnings through /api/v1/jobs to the job view, its result and its charge', async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    const input = await workbookWithRows();
    const res = await v1JobsPost(
      new NextRequest(`${BASE_URL}/api/v1/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secretKey}` },
        body: JSON.stringify({ filename: 'empty.xlsx', targetFormat: 'csv', inputBufferBase64: input.toString('base64') }),
      })
    );
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    const logs = captureServerLogs();
    const worker = new Worker(allConversionQueues as never, processConversionJob, { concurrency: 1 });
    attachJobLifecycleListeners(worker);
    try {
      await vi.waitFor(async () => {
        const job = await conversionQueue.getJob(jobId).catch(() => undefined);
        const finished = job ?? (await Promise.all(allConversionQueues.map((queue) => queue.getJob(jobId)))).find(Boolean);
        expect(finished?.returnvalue?.warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
      }, { timeout: 15_000, interval: 50 });
      await vi.waitFor(async () => {
        const charges = await redisKeyStore.recentCharges(userId);
        expect(charges[0]).toMatchObject({ apiKeyId, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), credits: 1, from: 'xlsx', to: 'csv' });
        const charged = logs.byLevel('info').find((rec) => rec.component === 'billing' && rec.event === 'billing-charged');
        expect(charged).toBeDefined();
        expect(charged).toMatchObject({
          requestId: charges[0].requestId,
          ownerUserId: userId,
          apiKeyId,
          amount: 1,
          source: 'xlsx',
          target: 'csv',
        });
      }, { timeout: 5_000, interval: 50 });
    } finally {
      await worker.close();
      logs.restore();
    }
    const view = await getV1JobRoute(
      new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${secretKey}` } }),
      { params: Promise.resolve({ id: jobId }) }
    );
    const body = await view.json();
    expect(body.status).toBe('completed');
    expect(body.warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
    expect(body.result.warnings).toEqual(EMPTY_OUTPUT_WARNINGS);
    expect((body.logs ?? []).some((line: string) => line.includes('Warning: emptyOutput'))).toBe(true);
  });

  it('includes warnings in the job.completed webhook payload returned by the worker', async () => {
    const input = await workbookWithRows();
    const worker = new Worker(conversionQueue, processConversionJob, { concurrency: 1 });
    attachJobLifecycleListeners(worker);
    const delivered = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'wh_empty_output' } as never);
    try {
      await waitForCompleted(worker, () =>
        conversionQueue.add('convert', {
          jobId: '',
          originalFilename: 'empty.xlsx',
          sourceFormat: 'xlsx',
          targetFormat: 'csv',
          fileSize: input.length,
          options: {},
          inputBufferBase64: input.toString('base64'),
          userId,
          webhookUrl: 'https://hooks.example.com/job',
          webhookSecret: 'whsec_empty_output',
        })
      );
      await vi.waitFor(() => expect(delivered).toHaveBeenCalled());
      expect(delivered).toHaveBeenCalledWith(
        'https://hooks.example.com/job',
        'job.completed',
        expect.objectContaining({ warnings: EMPTY_OUTPUT_WARNINGS }),
        'whsec_empty_output',
        expect.objectContaining({ ownerUserId: userId })
      );
    } finally {
      delivered.mockRestore();
      await worker.close();
    }
  });
});

describe('OpenAPI document', () => {
  it('documents warnings on the convert response, the job view, its result and the header', async () => {
    const spec = await (await getOpenApiSpec()).json();
    const response = spec.components.schemas.ConversionResponse.properties.warnings;
    expect(response.type).toBe('array');
    expect(response.maxItems).toBe(MAX_CONVERSION_WARNINGS);
    expect(response.items).toMatchObject({ type: 'string', maxLength: MAX_CONVERSION_WARNING_CHARS });
    expect(response.description).toContain('emptyOutput');
    expect(spec.paths['/api/v1/convert'].post.responses['200'].headers[CONVERSION_WARNINGS_HEADER].description).toContain('emptyOutput');
    const job = spec.components.schemas.JobResource.properties;
    expect(job.warnings.type).toBe('array');
    expect(job.result.properties.warnings.type).toBe('array');
    expect(spec.paths['/api/v1/convert'].post.responses['200'].headers[CONVERSION_WARNINGS_HEADER].schema.type).toBe('string');
    expect(spec.paths['/api/convert'].post.responses['200'].headers[CONVERSION_WARNINGS_HEADER].schema.type).toBe('string');
    expect(JSON.stringify(spec.webhooks['job.completed'])).toContain('warnings');
  });
});
