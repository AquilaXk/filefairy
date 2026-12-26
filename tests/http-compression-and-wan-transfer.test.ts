import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DATA_URI_MAX_BYTES } from '../src/lib/api/file-size-limit';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import * as workerEngines from '../src/worker/engines';
import {
  bufferToBodyInit,
  buildJsonConversionResponse,
  buildRawConversionResponse,
  createStreamedBinaryResponse,
  type ConversionAnswer,
} from '../src/lib/api/v1/convert-response';
import { InMemoryIdempotencyStore } from '../src/lib/api/idempotency';
import { handleAcquireOutcome, storeCompletedResponse } from '../src/lib/api/with-idempotency';
import { GET as downloadRoute } from '../src/app/api/storage/file/[...key]/route';
import { storageProvider } from '../src/lib/storage';
import * as retentionService from '../src/lib/storage/retention-service';
import { userStore } from '../src/lib/auth/user-store';
import { createSessionToken } from '../src/lib/auth/session';
import { Worker } from '../src/lib/queue/bullmq-engine';
import { resourceQueues } from '../src/lib/queue/conversion-queue';
import { WAIT_POLL_INITIAL_MS, dispatchSyncRouteConversion } from '../src/lib/queue/wait-for-job';
import * as workerPresence from '../src/lib/queue/worker-presence';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

const BASE_URL = 'http://localhost:3000';
const ONE_HOUR_MS = 60 * 60 * 1000;
const createdKeys: string[] = [];

function generateSvgFixture(targetBytes = 69_000): Buffer {
  const header = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">\n';
  const row = '  <rect x="10" y="20" width="980" height="12" fill="#2563eb" opacity="0.85" rx="3" />\n';
  const count = Math.ceil(targetBytes / Buffer.byteLength(row));
  return Buffer.from(header + row.repeat(count) + '</svg>\n', 'utf8');
}

function generateCsvFixture(rows = 400): Buffer {
  const lines = ['id,name,category,amount,currency,status'];
  for (let i = 0; i < rows; i++) {
    lines.push(`${i},Item-${i},conversion-output,${(i * 1.25).toFixed(2)},USD,completed`);
  }
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

function makeConversionAnswer(buffer: Buffer, mimeType: string, outFileName: string): ConversionAnswer {
  return {
    conversionResult: {
      buffer,
      mimeType,
      filename: outFileName,
      size: buffer.byteLength,
      engineUsed: 'internal-fallback',
      executionTimeMs: 12,
    },
    outFileName,
    durationMs: 15,
    fileId: 'file_test_123',
    downloadUrl: '/api/storage/file/conversions%2Fu1%2Fout',
    sourceFormat: 'png',
    targetFormat: 'svg',
    rateLimitHeaders: { 'RateLimit-Remaining': '99' },
  };
}

async function storeTestObject(key: string, buf: Buffer, mimeType: string, filename: string): Promise<string> {
  await storageProvider.saveObject(key, buf, mimeType, filename, ONE_HOUR_MS);
  createdKeys.push(key);
  return key;
}

async function makeDownloadRequest(
  key: string,
  headers: Record<string, string>,
  method: 'GET' | 'HEAD' = 'GET'
): Promise<Response> {
  const encodedKey = encodeURIComponent(key);
  const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, {
    method,
    headers,
  });
  return downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });
}

function collectRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectRouteFiles(full));
    else if (entry.name === 'route.ts') out.push(full);
  }
  return out;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (createdKeys.length > 0) {
    const key = createdKeys.pop()!;
    await Promise.resolve(storageProvider.deleteObject(key)).catch(() => undefined);
  }
});

describe('Next.js 15 App Router Content-Encoding safety invariant', () => {
  it('never sets Content-Encoding inside any App Router API route (Next.js sendResponse strips FORBIDDEN_HEADERS)', () => {
    const routesDir = path.resolve(__dirname, '../src/app/api');
    const routeFiles = collectRouteFiles(routesDir);
    expect(routeFiles.length).toBeGreaterThan(20);
    for (const file of routeFiles) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src, `${path.relative(routesDir, file)} must not emit Content-Encoding`).not.toMatch(
        /['"]Content-Encoding['"]\s*:/i
      );
      expect(src, `${path.relative(routesDir, file)} must not set Content-Encoding header`).not.toMatch(
        /headers\.set\(\s*['"]content-encoding['"]/i
      );
    }
  });

  it('serves canonical uncompressed bytes with strong ETag and exact Content-Length on GET /api/storage/file even with Accept-Encoding', async () => {
    const svg = generateSvgFixture(69_000);
    const owner = await userStore.createUser({
      email: `no-ce-${crypto.randomBytes(4).toString('hex')}@example.com`,
      name: 'NoCE Owner',
      passwordHash: 'test-hash',
    });
    const key = await storeTestObject(
      `conversions/${owner.id}/tiger.svg`,
      svg,
      'image/svg+xml',
      'tiger.svg'
    );
    const recordServedSpy = vi.spyOn(retentionService, 'recordServed').mockResolvedValue(undefined);

    const res = await makeDownloadRequest(key, {
      'Accept-Encoding': 'zstd, br, gzip',
      Cookie: `easyconvert_session=${createSessionToken(owner)}`,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(svg.byteLength));
    expect(res.headers.get('etag')).toMatch(/^"[^"]+"$/);

    const wire = Buffer.from(await res.arrayBuffer());
    expect(wire.equals(svg)).toBe(true);
    expect(recordServedSpy).toHaveBeenCalledWith(key, {
      first: 0,
      last: svg.byteLength - 1,
      size: svg.byteLength,
    });
  });

  it('preserves 206 Partial Content byte ranges and HEAD semantics on GET /api/storage/file', async () => {
    const csv = generateCsvFixture(300);
    const key = await storeTestObject(
      `uploads/range_edge_${crypto.randomBytes(4).toString('hex')}.csv`,
      csv,
      'text/csv',
      'report.csv'
    );

    const partial = await makeDownloadRequest(key, {
      'Accept-Encoding': 'zstd, br, gzip',
      Range: 'bytes=0-127',
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-encoding')).toBeNull();
    expect(partial.headers.get('content-range')).toBe(`bytes 0-127/${csv.byteLength}`);
    expect(partial.headers.get('content-length')).toBe('128');
    expect(Buffer.from(await partial.arrayBuffer()).equals(csv.subarray(0, 128))).toBe(true);

    const headRes = await makeDownloadRequest(
      key,
      {
        'Accept-Encoding': 'br, gzip',
      },
      'HEAD'
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-encoding')).toBeNull();
    expect(headRes.headers.get('content-length')).toBe(String(csv.byteLength));
  });
});

describe('v1/convert zero-copy response, idempotency safety, and edge nginx gzip', () => {
  it('sets accurate Content-Length zero-copy on raw answers and leaves Content-Encoding unset for edge compression', async () => {
    const csv = generateCsvFixture(200);
    const rawAns = buildRawConversionResponse(makeConversionAnswer(csv, 'text/csv', 'report.csv'));
    expect(rawAns.headers.get('content-encoding')).toBeNull();
    expect(rawAns.headers.get('content-length')).toBe(String(csv.byteLength));
    expect(bufferToBodyInit(csv).buffer).toBe(csv.buffer);
    expect(Buffer.from(await rawAns.arrayBuffer()).equals(csv)).toBe(true);

    const jsonAns = buildJsonConversionResponse(makeConversionAnswer(csv, 'text/csv', 'report.csv'));
    expect(jsonAns.headers.get('content-encoding')).toBeNull();
    expect(jsonAns.headers.get('x-conversion-time-ms')).toBe(rawAns.headers.get('x-conversion-time-ms'));
    expect(jsonAns.headers.get('x-conversion-time-ms')).toMatch(/^\d+$/);
    const parsed = (await jsonAns.json()) as { success: boolean; fileName: string; size: number; durationMs: number };
    expect(parsed.success).toBe(true);
    expect(parsed.fileName).toBe('report.csv');
    expect(parsed.size).toBe(csv.byteLength);
    expect(jsonAns.headers.get('x-conversion-time-ms')).toBe(String(Math.max(0, Math.round(parsed.durationMs))));

    const clamped = buildJsonConversionResponse({ ...makeConversionAnswer(csv, 'text/csv', 'report.csv'), durationMs: -4.2 });
    expect(clamped.headers.get('x-conversion-time-ms')).toBe('0');
    const rounded = buildJsonConversionResponse({ ...makeConversionAnswer(csv, 'text/csv', 'report.csv'), durationMs: 12.6 });
    expect(rounded.headers.get('x-conversion-time-ms')).toBe('13');
  });

  it('keeps idempotency storage binary-safe when Content-Encoding is present and replays uncompressed bodies cleanly', async () => {
    const store = new InMemoryIdempotencyStore();
    const csv = generateCsvFixture(150);

    // Defense-in-depth: storing a pre-encoded payload never corrupts bytes via UTF-8 decoding
    const preCompressed = zlib.gzipSync(csv, { level: 5 });
    const preRes = new NextResponse(bufferToBodyInit(preCompressed), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv',
        'Content-Encoding': 'gzip',
        'Content-Length': String(preCompressed.byteLength),
      },
    });
    await store.acquire('idem:u1:pre', 'fp1', 60_000, 'tok1');
    expect(await storeCompletedResponse(store, 'idem:u1:pre', 'fp1', preRes, 'tok1')).toBe(true);
    const preReplay = handleAcquireOutcome(await store.acquire('idem:u1:pre', 'fp1', 60_000, 'tok2'), '/api/v1/convert')!;
    expect(preReplay.headers.get('idempotent-replayed')).toBe('true');
    expect(zlib.gunzipSync(Buffer.from(await preReplay.arrayBuffer())).equals(csv)).toBe(true);

    // Canonical uncompressed idempotency flow
    const canonical = buildRawConversionResponse(makeConversionAnswer(csv, 'text/csv', 'report.csv'));
    await store.acquire('idem:u1:canon', 'fp2', 60_000, 'tokA');
    expect(await storeCompletedResponse(store, 'idem:u1:canon', 'fp2', canonical, 'tokA')).toBe(true);
    const replay = handleAcquireOutcome(await store.acquire('idem:u1:canon', 'fp2', 60_000, 'tokB'), '/api/v1/convert')!;
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.headers.get('content-encoding')).toBeNull();
    expect(Buffer.from(await replay.arrayBuffer()).equals(csv)).toBe(true);
  });

  it('enables edge gzip compression and upstream keepalive in deploy/oci/nginx-easyconvert.conf while protecting multipart ETags', () => {
    const conf = fs.readFileSync(path.resolve(__dirname, '../deploy/oci/nginx-easyconvert.conf'), 'utf8');
    const withoutComments = conf.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
    expect(withoutComments).toContain('keepalive 32;');
    expect(withoutComments).toContain('keepalive_requests 1000;');
    expect(withoutComments).toContain('gzip on;');
    expect(withoutComments).toContain('gzip_vary on;');
    expect(withoutComments).toContain('gzip_proxied any;');
    expect(withoutComments).toContain('gzip_min_length 1024;');

    const gzipTypesMatch = /gzip_types\s+([^;]+);/.exec(withoutComments);
    expect(gzipTypesMatch).toBeTruthy();
    const types = gzipTypesMatch![1].trim().split(/\s+/);
    expect(new Set(types).size, 'gzip_types must not contain duplicate MIME types').toBe(types.length);
    expect(types).not.toContain('text/html');
    for (const mime of [
      'application/json',
      'application/x-yaml',
      'text/yaml',
      'text/vtt',
      'text/csv',
      'text/tab-separated-values',
      'application/x-subrip',
      'audio/wav',
      'audio/x-wav',
      'application/toml',
      'text/x-ass',
      'text/x-ssa',
      'application/x-ndjson',
      'application/xhtml+xml',
      'image/svg+xml',
      'image/vnd.dxf',
      'model/obj',
      'model/stl',
    ]) {
      expect(types, `missing gzip_types entry: ${mime}`).toContain(mime);
    }

    // Stock Debian nginx on oci-a1-staging lacks ngx_brotli/zstd/http_v3_module; non-stock directives would fail nginx -t.
    expect(withoutComments).not.toMatch(/\bbrotli(?:_types|_comp_level)?\b/);
    expect(withoutComments).not.toMatch(/\bzstd(?:_types|_comp_level)?\b/);
    expect(withoutComments).toMatch(/location \^~ \/api\/v1\/uploads \{[\s\S]*?gzip off;/);
    expect(withoutComments).toMatch(/location \^~ \/api\/storage\/multipart \{[\s\S]*?gzip off;/);
  });
});

describe('queue sync-wait poll & happy-path cleanup optimization', () => {
  it('uses 50ms initial fallback poll and skips redundant getJob HGETALL on happy-path completion cleanup', async () => {
    expect(WAIT_POLL_INITIAL_MS).toBe(50);

    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

    const outKey = `results/sync_opt_${crypto.randomBytes(4).toString('hex')}.txt`;
    await storeTestObject(outKey, Buffer.from('converted-ok', 'utf8'), 'text/plain', 'out.txt');
    const getJobSpy = vi.spyOn(resourceQueues.light, 'getJob');
    const removeSpy = vi.spyOn(resourceQueues.light, 'remove');

    const worker = new Worker<ConversionJobData, ConversionJobResult>(
      [resourceQueues.light],
      async (job) => ({
        jobId: job.id,
        status: 'completed',
        resultKey: outKey,
        downloadUrl: `/api/storage/file/${encodeURIComponent(outKey)}`,
        filename: 'out.txt',
        mimeType: 'text/plain',
        size: 12,
        durationMs: 2,
        engineUsed: 'internal-fallback',
      }),
      { concurrency: 1 }
    );

    try {
      const result = await dispatchSyncRouteConversion({
        inputBuffer: Buffer.from('hello world', 'utf8'),
        sourceFormat: 'txt',
        targetFormat: 'md',
        options: {},
        originalFilename: 'hello.txt',
        userId: 'user_sync_fast',
        tier: 'paid',
      });
      expect(result.buffer.toString('utf8')).toBe('converted-ok');
      expect(getJobSpy).not.toHaveBeenCalled();
      expect(removeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await worker.close();
    }
  });
});

describe('streaming large raw sync responses (> DATA_URI_MAX_BYTES)', () => {
  it('streams buildRawConversionResponse directly as uncompressed ReadableStream without buffering and cleans up on EOF and cancel', async () => {
    const line = 'col1,col2\n';
    const payload = Buffer.from(line.repeat(Math.ceil((DATA_URI_MAX_BYTES + 1024) / line.length)), 'utf8');
    expect(payload.byteLength).toBeGreaterThan(DATA_URI_MAX_BYTES);

    // 1) Plain uncompressed streaming path + EOF cleanup (never emits in-route Content-Encoding)
    let eofCleanups = 0;
    const rawAns = buildRawConversionResponse({
      conversionResult: {
        buffer: Buffer.alloc(0),
        mimeType: 'text/csv',
        filename: 'large.csv',
        size: payload.byteLength,
        engineUsed: 'internal-fallback',
        executionTimeMs: 5,
      },
      outFileName: 'large.csv',
      durationMs: 5,
      fileId: 'file_stream_eof',
      downloadUrl: '/api/storage/file/large',
      sourceFormat: 'xlsx',
      targetFormat: 'csv',
      rateLimitHeaders: {},
      rawStream: Readable.from([payload]),
      onRawStreamCleanup: () => {
        eofCleanups += 1;
      },
    });
    expect(rawAns.headers.get('content-encoding')).toBeNull();
    expect(rawAns.headers.get('content-length')).toBe(String(payload.byteLength));
    const body = Buffer.from(await rawAns.arrayBuffer());
    expect(body.equals(payload)).toBe(true);
    expect(eofCleanups).toBe(1);

    // 2) Uncompressed streaming path + cleanup on stream cancel
    let cancelCleanups = 0;
    const tmpFile = path.join(os.tmpdir(), `stream-cancel-${crypto.randomBytes(6).toString('hex')}.bin`);
    fs.writeFileSync(tmpFile, Buffer.alloc(DATA_URI_MAX_BYTES + 64, 0x41));
    const streamed = createStreamedBinaryResponse({
      source: fs.createReadStream(tmpFile),
      size: DATA_URI_MAX_BYTES + 64,
      headers: { 'Content-Type': 'application/octet-stream' },
      onCleanup: async () => {
        cancelCleanups += 1;
        await fs.promises.rm(tmpFile, { force: true });
      },
    });
    expect(streamed.headers.get('content-encoding')).toBeNull();
    expect(streamed.headers.get('content-length')).toBe(String(DATA_URI_MAX_BYTES + 64));
    const reader = streamed.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    await reader.cancel('client-disconnect');
    expect(cancelCleanups).toBe(1);
    expect(fs.existsSync(tmpFile)).toBe(false);
  });

  it('preserves default Buffer materialization on dispatchConversion while keepFileBacked retains > DATA_URI_MAX_BYTES outputs on disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-keep-file-'));
    const largeBytes = Buffer.alloc(DATA_URI_MAX_BYTES + 128, 0x25);
    const makeLazyDiskResult = (fileName: string) => {
      const filePath = path.join(dir, fileName);
      fs.writeFileSync(filePath, largeBytes);
      const getterSpy = vi.fn(() => fs.readFileSync(filePath));
      const res = {
        size: largeBytes.byteLength,
        mimeType: 'application/octet-stream',
        filename: fileName,
        engineUsed: 'native-7z' as const,
        filePath,
      };
      Object.defineProperty(res, 'buffer', { get: getterSpy, enumerable: true, configurable: true });
      return { filePath, getterSpy, res };
    };

    try {
      // 1) Opt-in keepFileBacked keeps large file on disk without invoking lazy getter
      const kept = makeLazyDiskResult('kept.tar');
      const spy = vi.spyOn(workerEngines, 'executeWorkerConversion').mockResolvedValueOnce(kept.res as never);
      const keptResult = await dispatchConversion(
        Buffer.from('dummy'),
        'zip',
        'tar',
        { engine: 'easyconvert' },
        'bundle.zip',
        { keepFileBacked: true }
      );
      expect(keptResult.filePath).toBe(kept.filePath);
      expect(kept.getterSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(kept.filePath)).toBe(true);
      fs.rmSync(kept.filePath, { force: true });

      // 2) Default dispatchConversion(Buffer, ...) still materializes into Buffer and removes temp file
      const materialized = makeLazyDiskResult('materialized.tar');
      spy.mockResolvedValueOnce(materialized.res as never);
      const defaultResult = await dispatchConversion(
        Buffer.from('dummy'),
        'zip',
        'tar',
        { engine: 'easyconvert' },
        'bundle.zip'
      );
      expect(defaultResult.filePath).toBeUndefined();
      expect(Buffer.isBuffer(defaultResult.buffer)).toBe(true);
      expect(defaultResult.buffer.byteLength).toBe(largeBytes.byteLength);
      expect(fs.existsSync(materialized.filePath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defers queue-only output buffer reads above DATA_URI_MAX_BYTES when deferOutputRead is above-data-uri', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
    const largeBytes = Buffer.alloc(DATA_URI_MAX_BYTES + 256, 0x62);
    const outKey = `results/sync_large_${crypto.randomBytes(4).toString('hex')}.bin`;
    await storeTestObject(outKey, largeBytes, 'application/octet-stream', 'large.bin');
    const getObjectSpy = vi.spyOn(storageProvider, 'getObject');

    const worker = new Worker<ConversionJobData, ConversionJobResult>(
      [resourceQueues.light],
      async (job) => ({
        jobId: job.id,
        status: 'completed',
        resultKey: outKey,
        downloadUrl: `/api/storage/file/${encodeURIComponent(outKey)}`,
        filename: 'large.bin',
        mimeType: 'application/octet-stream',
        size: largeBytes.byteLength,
        durationMs: 4,
        engineUsed: 'internal-fallback',
      }),
      { concurrency: 1 }
    );

    try {
      const result = await dispatchSyncRouteConversion({
        inputBuffer: Buffer.from('hello world', 'utf8'),
        sourceFormat: 'txt',
        targetFormat: 'md',
        options: {},
        originalFilename: 'hello.txt',
        userId: 'user_sync_large',
        tier: 'paid',
        deferOutputRead: 'above-data-uri',
      });
      expect(result.transientResultKey).toBe(outKey);
      expect(result.buffer.byteLength).toBe(0);
      expect(result.size).toBe(largeBytes.byteLength);
      expect(getObjectSpy).not.toHaveBeenCalled();
    } finally {
      await worker.close();
      await Promise.resolve(storageProvider.deleteObject(outKey)).catch(() => undefined);
    }
  });
});
