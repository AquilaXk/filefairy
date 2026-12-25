import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DATA_URI_MAX_BYTES } from '../src/lib/api/file-size-limit';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import * as workerEngines from '../src/worker/engines';
import {
  MIN_COMPRESS_BYTES,
  appendVaryHeader,
  bufferToBodyInit,
  compressBuffer,
  compressReadableStream,
  compressResponse,
  hasNoTransformDirective,
  isCompressibleMimeType,
  negotiateContentEncoding,
  parseAcceptEncoding,
  weakEncodingEtag,
  type ContentEncoding,
} from '../src/lib/api/http-compression';
import {
  buildJsonConversionResponse,
  buildRawConversionResponse,
  compressConversionResponse,
  createStreamedBinaryResponse,
  isStreamedRawResponse,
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

function decompressByEncoding(buf: Buffer, encoding: ContentEncoding): Buffer {
  if (encoding === 'zstd') return zlib.zstdDecompressSync(buf);
  if (encoding === 'br') return zlib.brotliDecompressSync(buf);
  return zlib.gunzipSync(buf);
}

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

function generateAltoXmlFixture(lines = 250): Buffer {
  const chunks = ['<?xml version="1.0" encoding="UTF-8"?><alto xmlns="http://www.loc.gov/standards/alto/ns-v4#"><Layout><Page ID="P1">'];
  for (let i = 0; i < lines; i++) {
    chunks.push(`<TextLine ID="L${i}" HPOS="100" VPOS="${100 + i * 24}" WIDTH="600" HEIGHT="20"><String CONTENT="EasyConvert" WC="0.98"/></TextLine>`);
  }
  chunks.push('</Page></Layout></alto>');
  return Buffer.from(chunks.join('\n'), 'utf8');
}

function generateUncompressedBmpFixture(width = 128, height = 64): Buffer {
  const rowBytes = width * 3;
  const pixelBytes = rowBytes * height;
  const header = Buffer.alloc(54);
  header.write('BM', 0, 'ascii');
  header.writeUInt32LE(54 + pixelBytes, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  const pixels = Buffer.alloc(pixelBytes, 0x7f);
  return Buffer.concat([header, pixels]);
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  workerPresence.resetLocalLiveWorkersForTests();
  for (const key of createdKeys.splice(0)) {
    storageProvider.deleteObject(key);
  }
});

describe('http-compression RFC 9110 Accept-Encoding negotiation', () => {
  it('prefers zstd > br > gzip for equal quality weights', () => {
    expect(negotiateContentEncoding('gzip, deflate, br, zstd')).toBe('zstd');
    expect(negotiateContentEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateContentEncoding('gzip, deflate')).toBe('gzip');
    expect(negotiateContentEncoding('x-gzip')).toBe('gzip');
    expect(negotiateContentEncoding(null)).toBeNull();
    expect(negotiateContentEncoding('')).toBeNull();
  });

  it('respects q-values, explicit q=0 exclusions, wildcards, and identity;q=0', () => {
    expect(negotiateContentEncoding('zstd;q=0.3, br;q=0.5, gzip;q=0.9')).toBe('gzip');
    expect(negotiateContentEncoding('zstd;q=0.2, br;q=1.0, gzip;q=0.8')).toBe('br');
    expect(negotiateContentEncoding('zstd;q=0, br;q=0, gzip;q=0.5')).toBe('gzip');
    expect(negotiateContentEncoding('zstd;q=0, br;q=0, gzip;q=0')).toBeNull();
    expect(negotiateContentEncoding('*')).toBe('gzip');
    expect(negotiateContentEncoding('gzip;q=0, *')).toBeNull();
    expect(negotiateContentEncoding('identity;q=1.0, gzip;q=0.5')).toBeNull();

    const gzipNoIdentity = parseAcceptEncoding('gzip;q=0.2, identity;q=0');
    expect(gzipNoIdentity).toEqual({ encoding: 'gzip', identityAcceptable: false });

    const wildcardNoIdentity = parseAcceptEncoding('identity;q=0, *');
    expect(wildcardNoIdentity).toEqual({ encoding: 'gzip', identityAcceptable: false });

    const unsupportedNoIdentity = parseAcceptEncoding('deflate, identity;q=0');
    expect(unsupportedNoIdentity).toEqual({ encoding: null, identityAcceptable: false });

    const rejectAll = parseAcceptEncoding('*;q=0');
    expect(rejectAll).toEqual({ encoding: null, identityAcceptable: false });
  });

  it('fails closed to identity on oversized or malformed Accept-Encoding headers', () => {
    expect(negotiateContentEncoding('gzip, '.repeat(300))).toBeNull();
    expect(negotiateContentEncoding(Array.from({ length: 40 }, () => 'gzip').join(','))).toBeNull();
    expect(negotiateContentEncoding('gzip;q=invalid, br;q=1.5, zstd;q=-0.1')).toBeNull();
  });

  it('computes RFC 9110 weak encoding-aware ETags and deduplicated Vary headers', () => {
    expect(weakEncodingEtag('"abc123"', 'br')).toBe('W/"abc123-br"');
    expect(weakEncodingEtag('W/"abc123"', 'gzip')).toBe('W/"abc123-gzip"');
    expect(weakEncodingEtag('"deadbeef"', 'zstd')).toBe('W/"deadbeef-zstd"');

    expect(appendVaryHeader(null, 'Accept-Encoding')).toBe('Accept-Encoding');
    expect(appendVaryHeader('Accept-Language', 'Accept-Encoding')).toBe('Accept-Language, Accept-Encoding');
    expect(appendVaryHeader('accept-encoding, Cookie', 'Accept-Encoding')).toBe('accept-encoding, Cookie');
    expect(appendVaryHeader('*', 'Accept-Encoding')).toBe('*');

    expect(hasNoTransformDirective('private, no-store, no-transform')).toBe(true);
    expect(hasNoTransformDirective('private, no-store')).toBe(false);
  });
});

describe('http-compression MIME compressibility classification', () => {
  it.each([
    'text/plain',
    'text/plain; charset=utf-8',
    'text/csv',
    'text/html',
    'application/json',
    'application/json; charset=utf-8',
    'application/problem+json',
    'application/xml',
    'application/alto+xml',
    'image/svg+xml',
    'image/bmp',
    'audio/wav',
    'image/x-portable-bitmap',
    'image/x-portable-graymap',
    'image/x-portable-pixmap',
    'image/x-portable-anymap',
    'model/obj',
    'model/stl',
    'image/vnd.dxf',
    'application/postscript',
    'application/rtf',
    'font/ttf',
    'font/otf',
  ])('marks compressible format %s as true', (mime) => {
    expect(isCompressibleMimeType(mime)).toBe(true);
  });

  it.each([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/avif',
    'image/gif',
    'video/mp4',
    'video/webm',
    'audio/mpeg',
    'audio/aac',
    'audio/ogg',
    'audio/flac',
    'application/zip',
    'application/x-7z-compressed',
    'application/gzip',
    'application/zstd',
    'font/woff2',
    'font/woff',
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/epub+zip',
    'application/octet-stream',
    '',
  ])('skips already-compressed or opaque binary format %s', (mime) => {
    expect(isCompressibleMimeType(mime)).toBe(false);
  });
});

describe('GET /api/storage/file streaming compression and RFC 9110 safeguards', () => {
  it.each<ContentEncoding>(['zstd', 'br', 'gzip'])(
    'streams compressed %s for a 69 KB SVG with >80% wire reduction, Vary, weak ETag, and byte-exact round-trip',
    async (encoding) => {
      const svg = generateSvgFixture(69_000);
      const key = await storeTestObject(
        `uploads/comp_${encoding}_${crypto.randomBytes(4).toString('hex')}.svg`,
        svg,
        'image/svg+xml',
        'diagram.svg'
      );
      const encodedKey = encodeURIComponent(key);
      const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, {
        headers: { 'Accept-Encoding': encoding },
      });
      const res = await downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding')).toBe(encoding);
      expect(res.headers.get('vary')).toContain('Accept-Encoding');
      expect(res.headers.get('content-length')).toBeNull();
      const origEtag = (await storageProvider.stat(key))!.etag;
      expect(res.headers.get('etag')).toBe(weakEncodingEtag(origEtag, encoding));

      const wireBytes = Buffer.from(await res.arrayBuffer());
      expect(wireBytes.byteLength).toBeLessThan(svg.byteLength * 0.15);
      const decoded = decompressByEncoding(wireBytes, encoding);
      expect(decoded.equals(svg)).toBe(true);
    }
  );

  it('sets Vary: Accept-Encoding on uncompressed full downloads of compressible files above threshold', async () => {
    const csv = generateCsvFixture(200);
    const key = await storeTestObject(
      `uploads/vary_${crypto.randomBytes(4).toString('hex')}.csv`,
      csv,
      'text/csv',
      'data.csv'
    );
    const encodedKey = encodeURIComponent(key);
    const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`);
    const res = await downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    expect(res.headers.get('content-length')).toBe(String(csv.byteLength));
    expect(Buffer.from(await res.arrayBuffer()).equals(csv)).toBe(true);
  });

  it('skips compression completely on incompressible binary formats (PNG, JPEG, MP4, ZIP) with 0 byte mutation', async () => {
    const payload = crypto.randomBytes(16_384);
    for (const [mime, ext] of [
      ['image/png', 'png'],
      ['image/jpeg', 'jpg'],
      ['video/mp4', 'mp4'],
      ['application/zip', 'zip'],
    ] as const) {
      const key = await storeTestObject(
        `uploads/incomp_${ext}_${crypto.randomBytes(4).toString('hex')}.${ext}`,
        payload,
        mime,
        `file.${ext}`
      );
      const encodedKey = encodeURIComponent(key);
      const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, {
        headers: { 'Accept-Encoding': 'zstd, br, gzip' },
      });
      const res = await downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });

      expect(res.status, mime).toBe(200);
      expect(res.headers.get('content-encoding'), mime).toBeNull();
      expect(res.headers.get('vary'), mime).toBeNull();
      expect(res.headers.get('content-length'), mime).toBe(String(payload.byteLength));
      expect(res.headers.get('etag'), mime).toBe((await storageProvider.stat(key))!.etag);
      expect(Buffer.from(await res.arrayBuffer()).equals(payload), mime).toBe(true);
    }
  });

  it('NEVER compresses 206 Partial Content Range requests, HEAD requests, or payloads below MIN_COMPRESS_BYTES', async () => {
    const svg = generateSvgFixture(20_000);
    const key = await storeTestObject(
      `uploads/bypass_${crypto.randomBytes(4).toString('hex')}.svg`,
      svg,
      'image/svg+xml',
      'bypass.svg'
    );
    const encodedKey = encodeURIComponent(key);

    // 206 Partial Content
    const rangeReq = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, {
      headers: { Range: 'bytes=0-4095', 'Accept-Encoding': 'zstd, br, gzip' },
    });
    const rangeRes = await downloadRoute(rangeReq, { params: Promise.resolve({ key: [encodedKey] }) });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-encoding')).toBeNull();
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-4095/${svg.byteLength}`);
    expect(rangeRes.headers.get('content-length')).toBe('4096');
    expect(rangeRes.headers.get('etag')).toBe((await storageProvider.stat(key))!.etag);
    expect(Buffer.from(await rangeRes.arrayBuffer()).equals(svg.subarray(0, 4096))).toBe(true);

    // HEAD request
    const headReq = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'zstd, br, gzip' },
    });
    const headRes = await downloadRoute(headReq, { params: Promise.resolve({ key: [encodedKey] }) });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-encoding')).toBeNull();
    expect(headRes.headers.get('content-length')).toBe(String(svg.byteLength));

    // Tiny payload (< 1024 bytes)
    const tiny = Buffer.from('<svg></svg>'.repeat(10), 'utf8');
    expect(tiny.byteLength).toBeLessThan(MIN_COMPRESS_BYTES);
    const tinyKey = await storeTestObject(
      `uploads/tiny_${crypto.randomBytes(4).toString('hex')}.svg`,
      tiny,
      'image/svg+xml',
      'tiny.svg'
    );
    const encodedTiny = encodeURIComponent(tinyKey);
    const tinyReq = new NextRequest(`${BASE_URL}/api/storage/file/${encodedTiny}`, {
      headers: { 'Accept-Encoding': 'zstd, br, gzip' },
    });
    const tinyRes = await downloadRoute(tinyReq, { params: Promise.resolve({ key: [encodedTiny] }) });
    expect(tinyRes.status).toBe(200);
    expect(tinyRes.headers.get('content-encoding')).toBeNull();
    expect(tinyRes.headers.get('content-length')).toBe(String(tiny.byteLength));
    expect(Buffer.from(await tinyRes.arrayBuffer()).equals(tiny)).toBe(true);
  });

  it('records full uncompressed delivery on retained keys after compressed stream EOF and destroys source on cancel', async () => {
    const owner = userStore.sanitizeUser(
      await userStore.createUser({
        email: `comp_retain_${crypto.randomBytes(4).toString('hex')}@test.local`,
        name: 'Retain Tester',
        tier: 'paid',
      })
    );
    const alto = generateAltoXmlFixture(200);
    const key = await storeTestObject(
      `conversions/${owner.id}/${Date.now()}_ocr.alto.xml`,
      alto,
      'application/alto+xml',
      'ocr.alto.xml'
    );
    const recordServedSpy = vi.spyOn(retentionService, 'recordServed').mockResolvedValue(undefined);

    const encodedKey = encodeURIComponent(key);
    const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, {
      headers: {
        Cookie: `easyconvert_session=${createSessionToken(owner)}`,
        'Accept-Encoding': 'br',
      },
    });
    const res = await downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('br');

    const decoded = zlib.brotliDecompressSync(Buffer.from(await res.arrayBuffer()));
    expect(decoded.equals(alto)).toBe(true);
    expect(recordServedSpy).toHaveBeenCalledWith(key, {
      first: 0,
      last: alto.byteLength - 1,
      size: alto.byteLength,
    });

    // Cancellation destroys underlying Node stream and does not fire onComplete
    const source = Readable.from([Buffer.alloc(64 * 1024, 0x41), Buffer.alloc(64 * 1024, 0x42)]);
    const onComplete = vi.fn(async () => undefined);
    const stream = compressReadableStream(source, 'gzip', { onComplete });
    const reader = stream.getReader();
    await reader.cancel('client disconnected');
    expect(onComplete).not.toHaveBeenCalled();
    expect(source.destroyed).toBe(true);
  });
});

describe('v1/convert response compression, zero-copy body, and idempotency safety', () => {
  it('sets accurate Content-Length zero-copy on raw answers and compresses compressible raw & JSON answers', async () => {
    const bmp = generateUncompressedBmpFixture();
    const rawAns = buildRawConversionResponse(makeConversionAnswer(bmp, 'image/bmp', 'frame.bmp'));
    expect(rawAns.headers.get('content-length')).toBe(String(bmp.byteLength));
    expect(bufferToBodyInit(bmp).buffer).toBe(bmp.buffer);

    const compressedRaw = await compressConversionResponse(
      rawAns,
      new Request(`${BASE_URL}/api/v1/convert`, {
        method: 'POST',
        headers: { 'Accept-Encoding': 'br, gzip' },
      })
    );
    expect(compressedRaw.headers.get('content-encoding')).toBe('br');
    expect(compressedRaw.headers.get('vary')).toBe('Accept-Encoding');
    const rawWire = Buffer.from(await compressedRaw.arrayBuffer());
    expect(compressedRaw.headers.get('content-length')).toBe(String(rawWire.byteLength));
    expect(rawWire.byteLength).toBeLessThan(bmp.byteLength * 0.05);
    expect(zlib.brotliDecompressSync(rawWire).equals(bmp)).toBe(true);

    // JSON response with inline SVG dataUri also compresses cleanly
    const svg = generateSvgFixture(8_000);
    const jsonAns = buildJsonConversionResponse(makeConversionAnswer(svg, 'image/svg+xml', 'inline.svg'));
    const compressedJson = await compressConversionResponse(
      jsonAns,
      new Request(`${BASE_URL}/api/v1/convert`, {
        method: 'POST',
        headers: { 'Accept-Encoding': 'zstd, br, gzip' },
      })
    );
    expect(compressedJson.headers.get('content-encoding')).toBe('zstd');
    const jsonWire = Buffer.from(await compressedJson.arrayBuffer());
    const parsed = JSON.parse(zlib.zstdDecompressSync(jsonWire).toString('utf8')) as {
      success: boolean;
      dataUri: string;
    };
    expect(parsed.success).toBe(true);
    expect(parsed.dataUri.startsWith('data:image/svg+xml;base64,')).toBe(true);
  });

  it('never inflates incompressible high-entropy data or violates Cache-Control: no-transform', async () => {
    const randomText = crypto.randomBytes(4096);
    const raw = new NextResponse(bufferToBodyInit(randomText), {
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Length': String(randomText.byteLength) },
    });
    const out = await compressResponse(
      raw,
      new Request(`${BASE_URL}/api/v1/convert`, { headers: { 'Accept-Encoding': 'gzip' } })
    );
    expect(out.headers.get('content-encoding')).toBeNull();
    expect(Buffer.from(await out.arrayBuffer()).equals(randomText)).toBe(true);

    const noTransformBody = generateCsvFixture(200);
    const protectedRes = new NextResponse(bufferToBodyInit(noTransformBody), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-transform',
        ETag: '"strong-part-etag"',
      },
    });
    const outProtected = await compressResponse(
      protectedRes,
      new Request(`${BASE_URL}/api/v1/uploads/direct/part`, { headers: { 'Accept-Encoding': 'br, gzip' } })
    );
    expect(outProtected.headers.get('content-encoding')).toBeNull();
    expect(outProtected.headers.get('etag')).toBe('"strong-part-etag"');
  });

  it('keeps idempotency storage binary-safe when Content-Encoding is present and re-negotiates encoding on replay', async () => {
    const store = new InMemoryIdempotencyStore();
    const csv = generateCsvFixture(150);

    // 1) Defense-in-depth: storing an already-compressed text/csv response keeps raw binary intact (no UTF-8 corruption)
    const preCompressed = await compressBuffer(csv, 'gzip');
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
    const preReplayAcquire = await store.acquire('idem:u1:pre', 'fp1', 60_000, 'tok2');
    const preReplay = handleAcquireOutcome(preReplayAcquire, '/api/v1/convert')!;
    expect(preReplay.headers.get('idempotent-replayed')).toBe('true');
    expect(zlib.gunzipSync(Buffer.from(await preReplay.arrayBuffer())).equals(csv)).toBe(true);

    // 2) Canonical route flow: store uncompressed, compress per-request (br on req 1, gzip on replay 2, identity on replay 3)
    const canonical = buildRawConversionResponse(makeConversionAnswer(csv, 'text/csv', 'report.csv'));
    await store.acquire('idem:u1:canon', 'fp2', 60_000, 'tokA');
    expect(await storeCompletedResponse(store, 'idem:u1:canon', 'fp2', canonical, 'tokA')).toBe(true);

    const first = await compressConversionResponse(
      canonical,
      new Request(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: { 'Accept-Encoding': 'br' } })
    );
    expect(first.headers.get('content-encoding')).toBe('br');
    expect(zlib.brotliDecompressSync(Buffer.from(await first.arrayBuffer())).equals(csv)).toBe(true);

    const replayAcquire2 = await store.acquire('idem:u1:canon', 'fp2', 60_000, 'tokB');
    const replay2 = await compressConversionResponse(
      handleAcquireOutcome(replayAcquire2, '/api/v1/convert')!,
      new Request(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: { 'Accept-Encoding': 'gzip' } })
    );
    expect(replay2.headers.get('idempotent-replayed')).toBe('true');
    expect(replay2.headers.get('content-encoding')).toBe('gzip');
    expect(zlib.gunzipSync(Buffer.from(await replay2.arrayBuffer())).equals(csv)).toBe(true);

    const replayAcquire3 = await store.acquire('idem:u1:canon', 'fp2', 60_000, 'tokC');
    const replay3 = await compressConversionResponse(
      handleAcquireOutcome(replayAcquire3, '/api/v1/convert')!,
      new Request(`${BASE_URL}/api/v1/convert`, { method: 'POST' })
    );
    expect(replay3.headers.get('idempotent-replayed')).toBe('true');
    expect(replay3.headers.get('content-encoding')).toBeNull();
    expect(Buffer.from(await replay3.arrayBuffer()).equals(csv)).toBe(true);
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
  it('streams buildRawConversionResponse through compressReadableStream without buffering and cleans up on EOF and cancel', async () => {
    const line = 'col1,col2\n';
    const payload = Buffer.from(line.repeat(Math.ceil((DATA_URI_MAX_BYTES + 1024) / line.length)), 'utf8');
    expect(payload.byteLength).toBeGreaterThan(DATA_URI_MAX_BYTES);

    // 1) Compressed streaming path (gzip) + EOF cleanup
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
    expect(isStreamedRawResponse(rawAns)).toBe(true);
    const compressed = await compressConversionResponse(
      rawAns,
      new Request(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: { 'Accept-Encoding': 'gzip' } })
    );
    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    expect(compressed.headers.get('content-length')).toBeNull();
    expect(compressed.headers.get('vary')).toContain('Accept-Encoding');
    const body = Buffer.from(await compressed.arrayBuffer());
    expect(zlib.gunzipSync(body).equals(payload)).toBe(true);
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
