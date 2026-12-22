import { describe, it, expect, vi } from 'vitest';
import {
  EasyConvertClient,
  FileFairyApiError,
  FileFairyClient,
  parseRetryAfterHeaderMs,
  parseRetryAfterMs,
} from '../sdk/typescript/src/client';
import { verifySignedUrlSignature } from '../src/lib/signed-urls/verify';
import crypto from 'node:crypto';

describe('SDK Ergonomic Helpers', () => {
  const API_KEY = 'ec_live_testapikey1234567890';
  const BASE_URL = 'https://api.easyconvert.test';

  describe('verifyWebhookSignature', () => {
    const SECRET = 'whsec_test_secret_abc123';
    const PAYLOAD = JSON.stringify({ event: 'job.completed', jobId: 'job_123' });
    const NOW = Math.floor(Date.now() / 1000);

    function computeSignature(payload: string, secret: string, timestamp: number): string {
      return crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
    }

    it('verifies valid signature successfully', async () => {
      const sig = computeSignature(PAYLOAD, SECRET, NOW);
      const valid = await EasyConvertClient.verifyWebhookSignature(PAYLOAD, sig, NOW, SECRET);
      expect(valid).toBe(true);
    });

    it('handles sha256= prefix', async () => {
      const sig = `sha256=${computeSignature(PAYLOAD, SECRET, NOW)}`;
      const valid = await EasyConvertClient.verifyWebhookSignature(PAYLOAD, sig, NOW, SECRET);
      expect(valid).toBe(true);
    });

    it('rejects expired timestamp (replay attack prevention)', async () => {
      const oldTime = NOW - 600; // 10 minutes ago
      const sig = computeSignature(PAYLOAD, SECRET, oldTime);
      const valid = await EasyConvertClient.verifyWebhookSignature(PAYLOAD, sig, oldTime, SECRET, 300);
      expect(valid).toBe(false);
    });

    it('rejects wrong secret', async () => {
      const sig = computeSignature(PAYLOAD, 'wrong_secret', NOW);
      const valid = await EasyConvertClient.verifyWebhookSignature(PAYLOAD, sig, NOW, SECRET);
      expect(valid).toBe(false);
    });

    it('rejects tampered payload', async () => {
      const sig = computeSignature(PAYLOAD, SECRET, NOW);
      const tampered = JSON.stringify({ event: 'job.completed', jobId: 'job_tampered' });
      const valid = await EasyConvertClient.verifyWebhookSignature(tampered, sig, NOW, SECRET);
      expect(valid).toBe(false);
    });
  });

  describe('createGraphJob', () => {
    it('sends graph payload as JSON to /api/v1/jobs', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ jobId: 'job_graph_123', statusUrl: '/api/v1/jobs/job_graph_123' }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const graph = {
        nodes: {
          n1: { op: 'convert', targetFormat: 'pdf' },
        },
      };

      const result = await client.createGraphJob({ graph, webhookUrl: 'https://example.com/webhook', webhookSecret: 'secret' });
      expect(result.jobId).toBe('job_graph_123');
      expect(result.statusUrl).toBe('/api/v1/jobs/job_graph_123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.objectContaining({ href: 'https://api.easyconvert.test/api/v1/jobs' }),
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: `Bearer ${API_KEY}`,
            'Content-Type': 'application/json',
          }),
        })
      );
    });
  });

  describe('uploadTus', () => {
    it('performs chunked upload with tus protocol', async () => {
      const uploadId = 'tus_session_456';
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 201,
            headers: {
              Location: `/api/v1/uploads/${uploadId}`,
              'Tus-Resumable': '1.0.0',
            },
          })
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 204,
            headers: {
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': '10',
              'Storage-Key': `uploads/${uploadId}/test.txt`,
            },
          })
        );

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob(['0123456789'], { type: 'text/plain' });

      const result = await client.uploadTus(file, { filename: 'test.txt', chunkSize: 10 });
      expect(result.uploadId).toBe(uploadId);
      expect(result.storageKey).toBe(`uploads/${uploadId}/test.txt`);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('uploadMultipart', () => {
    it('initiates, uploads parts, and completes direct multipart', async () => {
      const uploadId = 'mp_session_789';
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              uploadId,
              key: `uploads/${uploadId}/big.bin`,
              partSize: 5,
              parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/part1', expiresAt: 9999999999 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        .mockResolvedValueOnce(
          new Response(null, { status: 200, headers: { ETag: '"etag-1"' } })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ key: `uploads/${uploadId}/big.bin` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob(['12345'], { type: 'application/octet-stream' });

      const result = await client.uploadMultipart(file, { filename: 'big.bin' });
      expect(result.uploadId).toBe(uploadId);
      expect(result.storageKey).toBe(`uploads/${uploadId}/big.bin`);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('requests presigned URLs on demand when totalParts exceeds initial parts returned by /api/v1/uploads/direct', async () => {
      const uploadId = 'mp_session_paginated';
      const key = `uploads/${uploadId}/large.bin`;
      const uploadedChunks: string[] = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/uploads/direct')) {
          return new Response(
            JSON.stringify({
              uploadId,
              key,
              partSize: 4,
              totalParts: 3,
              parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/part1', expiresAt: 9999999999 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/v1/uploads?action=presign')) {
          const payload = JSON.parse(String(init?.body)) as { uploadId: string; key: string; partNumber: number };
          expect(payload.uploadId).toBe(uploadId);
          expect(payload.key).toBe(key);
          return new Response(
            JSON.stringify({ success: true, url: `https://storage.test/part${payload.partNumber}` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('https://storage.test/part')) {
          const partNum = url.slice('https://storage.test/part'.length);
          uploadedChunks.push(await (init?.body as Blob).text());
          return new Response(null, { status: 200, headers: { ETag: `"etag-${partNum}"` } });
        }
        if (url.endsWith('/api/v1/uploads/direct/complete')) {
          const completed = JSON.parse(String(init?.body)) as { parts: Array<{ partNumber: number; etag: string }> };
          expect(completed.parts).toEqual([
            { partNumber: 1, etag: '"etag-1"' },
            { partNumber: 2, etag: '"etag-2"' },
            { partNumber: 3, etag: '"etag-3"' },
          ]);
          return new Response(JSON.stringify({ key }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob(['AAAABBBBCC'], { type: 'application/octet-stream' });

      const result = await client.uploadMultipart(file, { filename: 'large.bin', partSize: 4 });
      expect(result).toEqual({ uploadId, storageKey: key });
      expect(uploadedChunks).toEqual(['AAAA', 'BBBB', 'CC']);
    });

    it('fetches parts 101..105 via action=presign when direct init caps initial parts at 100', async () => {
      const uploadId = 'mp_cap_105';
      const key = `uploads/${uploadId}/large105.bin`;
      const presignedParts: number[] = [];
      const futureMs = Date.now() + 900_000;
      const initialParts = Array.from({ length: 100 }, (_, idx) => ({
        partNumber: idx + 1,
        uploadUrl: `https://storage.test/part/${idx + 1}`,
        expiresAt: futureMs,
      }));
      let completedCount = 0;

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/uploads/direct')) {
          return new Response(
            JSON.stringify({ uploadId, key, partSize: 1, totalParts: 105, parts: initialParts }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/v1/uploads?action=presign')) {
          const payload = JSON.parse(String(init?.body)) as { partNumber: number };
          presignedParts.push(payload.partNumber);
          return new Response(
            JSON.stringify({ success: true, url: `https://storage.test/presigned/${payload.partNumber}` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('https://storage.test/')) {
          const partNum = url.split('/').pop();
          return new Response(null, { status: 200, headers: { ETag: `"etag-${partNum}"` } });
        }
        if (url.endsWith('/api/v1/uploads/direct/complete')) {
          const completed = JSON.parse(String(init?.body)) as { parts: Array<{ partNumber: number; etag: string }> };
          completedCount = completed.parts.length;
          return new Response(JSON.stringify({ key }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob([new Uint8Array(105).fill(65)], { type: 'application/octet-stream' });

      const result = await client.uploadMultipart(file, { filename: 'large105.bin', partSize: 1 });
      expect(result).toEqual({ uploadId, storageKey: key });
      expect(presignedParts).toEqual([101, 102, 103, 104, 105]);
      expect(completedCount).toBe(105);
    });

    it('refreshes initial presigned URLs via action=presign when expiresAt is expired or within leeway', async () => {
      const uploadId = 'mp_expired_initial';
      const key = `uploads/${uploadId}/refresh.bin`;
      const putUrls: string[] = [];
      const presignedParts: number[] = [];

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/uploads/direct')) {
          return new Response(
            JSON.stringify({
              uploadId,
              key,
              partSize: 4,
              totalParts: 2,
              parts: [
                { partNumber: 1, uploadUrl: 'https://storage.test/stale/1', expiresAt: Date.now() - 5_000 },
                { partNumber: 2, uploadUrl: 'https://storage.test/stale/2', expiresAt: Math.floor((Date.now() + 2_000) / 1000) },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/v1/uploads?action=presign')) {
          const payload = JSON.parse(String(init?.body)) as { partNumber: number };
          presignedParts.push(payload.partNumber);
          return new Response(
            JSON.stringify({ success: true, url: `https://storage.test/fresh/${payload.partNumber}` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('https://storage.test/')) {
          putUrls.push(url);
          const partNum = url.split('/').pop();
          return new Response(null, { status: 200, headers: { ETag: `"etag-${partNum}"` } });
        }
        if (url.endsWith('/api/v1/uploads/direct/complete')) {
          return new Response(JSON.stringify({ key }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob(['AAAABBBB'], { type: 'application/octet-stream' });

      await client.uploadMultipart(file, { filename: 'refresh.bin', partSize: 4 });
      expect(presignedParts).toEqual([1, 2]);
      expect(putUrls).toEqual(['https://storage.test/fresh/1', 'https://storage.test/fresh/2']);
    });

    it('fails closed on untrusted totalParts above 10_000 or non-positive partSize', async () => {
      for (const badInit of [
        { uploadId: 'mp_huge', key: 'k', partSize: 4, totalParts: 100_000_000, parts: [] },
        { uploadId: 'mp_zero', key: 'k', partSize: 4, totalParts: 0, parts: [] },
        { uploadId: 'mp_missing_size', key: 'k', totalParts: 1, parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1' }] },
        { uploadId: 'mp_bad_size', key: 'k', partSize: 0, totalParts: 1, parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1' }] },
        { uploadId: 'mp_decimal_size', key: 'k', partSize: 0.5, totalParts: 1, parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1' }] },
        { uploadId: 'mp_negative_size', key: 'k', partSize: -4, totalParts: 1, parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1' }] },
      ]) {
        const mockFetch = vi.fn(async () =>
          new Response(JSON.stringify(badInit), { status: 200, headers: { 'Content-Type': 'application/json' } })
        ) as unknown as typeof fetch;
        const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
        await expect(client.uploadMultipart(new Blob(['ABCD']), { filename: 'bad.bin' })).rejects.toThrow(
          /Invalid multipart/
        );
        expect(mockFetch).toHaveBeenCalledTimes(1);
      }

      for (const nonFiniteSize of [Number.NaN, Number.POSITIVE_INFINITY]) {
        const mockFetch = vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            uploadId: 'mp_nonfinite',
            key: 'k',
            partSize: nonFiniteSize,
            totalParts: 1,
            parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1' }],
          }),
        })) as unknown as typeof fetch;
        const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
        await expect(client.uploadMultipart(new Blob(['ABCD']), { filename: 'bad.bin' })).rejects.toThrow(
          /Invalid multipart partSize/
        );
        expect(mockFetch).toHaveBeenCalledTimes(1);
      }

      for (const badOptionSize of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const mockFetch = vi.fn() as unknown as typeof fetch;
        const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
        await expect(
          client.uploadMultipart(new Blob(['ABCD']), { filename: 'bad-opt.bin', partSize: badOptionSize })
        ).rejects.toThrow(/Invalid multipart partSize/);
        expect(mockFetch).toHaveBeenCalledTimes(0);
      }
    });

    it('rejects non-array parts, invalid/duplicate/out-of-range partNumbers, and gapped un-declared parts', async () => {
      const badPayloads: Array<{ init: unknown; message: RegExp }> = [
        { init: { uploadId: 'mp_str_parts', key: 'k', partSize: 4, totalParts: 1, parts: 'bad' }, message: /Invalid multipart parts list/ },
        { init: { uploadId: 'mp_obj_parts', key: 'k', partSize: 4, totalParts: 1, parts: { 1: {} } }, message: /Invalid multipart parts list/ },
        { init: { uploadId: 'mp_null_parturls', key: 'k', partSize: 4, totalParts: 1, parts: null, partUrls: 'bad' }, message: /Invalid multipart parts list/ },
        { init: { uploadId: 'mp_null_entry', key: 'k', partSize: 4, totalParts: 1, parts: [null] }, message: /Invalid multipart part entry/ },
        { init: { uploadId: 'mp_arr_entry', key: 'k', partSize: 4, totalParts: 1, parts: [[1]] }, message: /Invalid multipart part entry/ },
        { init: { uploadId: 'mp_zero_part', key: 'k', partSize: 4, totalParts: 1, parts: [{ partNumber: 0, uploadUrl: 'https://storage.test/0' }] }, message: /Invalid multipart partNumber/ },
        { init: { uploadId: 'mp_neg_part', key: 'k', partSize: 4, totalParts: 1, parts: [{ partNumber: -1, uploadUrl: 'https://storage.test/-1' }] }, message: /Invalid multipart partNumber/ },
        { init: { uploadId: 'mp_float_part', key: 'k', partSize: 4, totalParts: 1, parts: [{ partNumber: 1.5, uploadUrl: 'https://storage.test/1' }] }, message: /Invalid multipart partNumber/ },
        { init: { uploadId: 'mp_bool_part', key: 'k', partSize: 4, totalParts: 1, parts: [{ partNumber: true, uploadUrl: 'https://storage.test/1' }] }, message: /Invalid multipart partNumber/ },
        {
          init: {
            uploadId: 'mp_dup_equal_len',
            key: 'k',
            partSize: 2,
            totalParts: 2,
            parts: [
              { partNumber: 1, uploadUrl: 'https://storage.test/1' },
              { partNumber: 1, uploadUrl: 'https://storage.test/1b' },
            ],
          },
          message: /Duplicate multipart partNumber/,
        },
        {
          init: {
            uploadId: 'mp_dup_no_total',
            key: 'k',
            partSize: 2,
            parts: [
              { partNumber: 1, uploadUrl: 'https://storage.test/1' },
              { partNumber: 1, uploadUrl: 'https://storage.test/1b' },
            ],
          },
          message: /Duplicate multipart partNumber/,
        },
        {
          init: {
            uploadId: 'mp_gap_equal_len',
            key: 'k',
            partSize: 2,
            totalParts: 2,
            parts: [
              { partNumber: 1, uploadUrl: 'https://storage.test/1' },
              { partNumber: 3, uploadUrl: 'https://storage.test/3' },
            ],
          },
          message: /exceeds totalParts/,
        },
        {
          init: {
            uploadId: 'mp_gap_no_total',
            key: 'k',
            partSize: 2,
            parts: [
              { partNumber: 1, uploadUrl: 'https://storage.test/1' },
              { partNumber: 3, uploadUrl: 'https://storage.test/3' },
            ],
          },
          message: /missing contiguous partNumber 2/,
        },
        {
          init: {
            uploadId: 'mp_offset_no_total',
            key: 'k',
            partSize: 2,
            parts: [{ partNumber: 2, uploadUrl: 'https://storage.test/2' }],
          },
          message: /missing contiguous partNumber 1/,
        },
        {
          init: {
            uploadId: 'mp_exceeds_len',
            key: 'k',
            partSize: 2,
            totalParts: 1,
            parts: [
              { partNumber: 1, uploadUrl: 'https://storage.test/1' },
              { partNumber: 2, uploadUrl: 'https://storage.test/2' },
            ],
          },
          message: /exceeds totalParts/,
        },
        {
          init: {
            uploadId: 'mp_huge_part_no_total',
            key: 'k',
            partSize: 2,
            parts: [{ partNumber: 10_001, uploadUrl: 'https://storage.test/10001' }],
          },
          message: /Invalid multipart partNumber/,
        },
      ];

      for (const { init, message } of badPayloads) {
        const mockFetch = vi.fn(async () =>
          new Response(JSON.stringify(init), { status: 200, headers: { 'Content-Type': 'application/json' } })
        ) as unknown as typeof fetch;
        const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
        await expect(client.uploadMultipart(new Blob(['ABCD']), { filename: 'bad.bin' })).rejects.toThrow(message);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      }

      const emptyInitFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({ uploadId: 'mp_empty_parts', key: 'k', partSize: 4, parts: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;
      const emptyClient = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: emptyInitFetch });
      await expect(emptyClient.uploadMultipart(new Blob([]), { filename: 'empty.bin' })).rejects.toThrow(
        /Multipart upload initialization returned no parts/
      );
      expect(emptyInitFetch).toHaveBeenCalledTimes(1);

      for (const badCompleteBody of ['null', '[]']) {
        const badCompleteFetch = vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/api/v1/uploads/direct')) {
            return new Response(
              JSON.stringify({
                uploadId: 'mp_bad_complete',
                key: 'k',
                partSize: 4,
                totalParts: 1,
                parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1', expiresAt: 9999999999 }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.startsWith('https://storage.test/')) {
            return new Response(null, { status: 200, headers: { ETag: '"e1"' } });
          }
          return new Response(badCompleteBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as unknown as typeof fetch;
        const badCompleteClient = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: badCompleteFetch });
        await expect(badCompleteClient.uploadMultipart(new Blob(['ABCD']), { filename: 'bad-complete.bin' })).rejects.toThrow(
          /Invalid multipart upload completion response/
        );
      }

      const fallbackKeyFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/uploads/direct')) {
          return new Response(
            JSON.stringify({
              uploadId: 'mp_fallback_key',
              key: '',
              storageKey: 'uploads/safe/ts.bin',
              partSize: 4,
              totalParts: 1,
              parts: [{ partNumber: 1, uploadUrl: 'https://storage.test/1', expiresAt: 9999999999 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('https://storage.test/')) {
          return new Response(null, { status: 200, headers: { ETag: '"e1"' } });
        }
        return new Response(JSON.stringify({ storageKey: 999, key: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      const fallbackKeyClient = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fallbackKeyFetch });
      const fallbackKeyRes = await fallbackKeyClient.uploadMultipart(new Blob(['ABCD']), { filename: 'fallback-key.bin' });
      expect(fallbackKeyRes).toEqual({ storageKey: 'uploads/safe/ts.bin', uploadId: 'mp_fallback_key' });

      const nanMockFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          uploadId: 'mp_nan_part',
          key: 'k',
          partSize: 4,
          totalParts: 1,
          parts: [{ partNumber: Number.NaN, uploadUrl: 'https://storage.test/1' }],
        }),
      })) as unknown as typeof fetch;
      const nanClient = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: nanMockFetch });
      await expect(nanClient.uploadMultipart(new Blob(['ABCD']), { filename: 'nan.bin' })).rejects.toThrow(
        /Invalid multipart partNumber/
      );
      expect(nanMockFetch).toHaveBeenCalledTimes(1);
    });

    it('presigns gaps via 1..totalParts when declaredTotalParts is present and orders unordered contiguous parts', async () => {
      const presigned: number[] = [];
      let completedParts: Array<{ partNumber: number; etag: string }> = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/uploads/direct')) {
          return new Response(
            JSON.stringify({
              uploadId: 'mp_sparse_3',
              key: 'uploads/mp_sparse_3/sparse.bin',
              partSize: 2,
              totalParts: 3,
              parts: [
                { partNumber: 3, uploadUrl: 'https://storage.test/sparse/3', expiresAt: 9999999999 },
                { partNumber: 1, uploadUrl: 'https://storage.test/sparse/1', expiresAt: 9999999999 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/v1/uploads?action=presign')) {
          const payload = JSON.parse(String(init?.body)) as { partNumber: number };
          presigned.push(payload.partNumber);
          return new Response(JSON.stringify({ url: `https://storage.test/sparse/${payload.partNumber}` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('https://storage.test/sparse/')) {
          const partNum = url.split('/').pop();
          return new Response(null, { status: 200, headers: { ETag: `"etag-${partNum}"` } });
        }
        if (url.endsWith('/api/v1/uploads/direct/complete')) {
          completedParts = (JSON.parse(String(init?.body)) as { parts: Array<{ partNumber: number; etag: string }> }).parts;
          return new Response(JSON.stringify({ key: 'uploads/mp_sparse_3/sparse.bin' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const res = await client.uploadMultipart(new Blob(['AABBCC']), { filename: 'sparse.bin', partSize: 2 });
      expect(res.uploadId).toBe('mp_sparse_3');
      expect(presigned).toEqual([2]);
      expect(completedParts).toEqual([
        { partNumber: 1, etag: '"etag-1"' },
        { partNumber: 2, etag: '"etag-2"' },
        { partNumber: 3, etag: '"etag-3"' },
      ]);

      const uploadedOrder: number[] = [];
      const unorderedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/uploads/direct')) {
          return new Response(
            JSON.stringify({
              uploadId: 'mp_unordered_contiguous',
              key: 'uploads/mp_unordered/file.bin',
              partSize: 2,
              parts: [
                { partNumber: 2, uploadUrl: 'https://storage.test/u/2', expiresAt: 9999999999 },
                { partNumber: 1, uploadUrl: 'https://storage.test/u/1', expiresAt: 9999999999 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('https://storage.test/u/')) {
          const partNum = Number(url.split('/').pop());
          uploadedOrder.push(partNum);
          return new Response(null, { status: 200, headers: { ETag: `"u-${partNum}"` } });
        }
        if (url.endsWith('/api/v1/uploads/direct/complete')) {
          const body = JSON.parse(String(init?.body)) as { parts: Array<{ partNumber: number; etag: string }> };
          expect(body.parts).toEqual([
            { partNumber: 1, etag: '"u-1"' },
            { partNumber: 2, etag: '"u-2"' },
          ]);
          return new Response(JSON.stringify({ key: 'uploads/mp_unordered/file.bin' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const unorderedClient = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: unorderedFetch });
      const unorderedRes = await unorderedClient.uploadMultipart(new Blob(['AABB']), { filename: 'unordered.bin', partSize: 2 });
      expect(unorderedRes.uploadId).toBe('mp_unordered_contiguous');
      expect(uploadedOrder).toEqual([1, 2]);
    });
  });

  describe('inspectArchive', () => {
    it('sends multipart request when file is given', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ format: 'zip', entries: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob(['PK...'], { type: 'application/zip' });

      const result = await client.inspectArchive({ file });
      expect(result.format).toBe('zip');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.objectContaining({ href: 'https://api.easyconvert.test/api/v1/archives/inspect' }),
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('sends JSON request when storageKey is given', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ format: 'zip', entries: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const result = await client.inspectArchive({ storageKey: 'uploads/123/file.zip' });
      expect(result.format).toBe('zip');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.objectContaining({ href: 'https://api.easyconvert.test/api/v1/archives/inspect' }),
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        })
      );
    });
  });

  describe('credentials management', () => {
    it('creates, lists, and deletes storage credentials', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ credentialRef: 'cred_123', providerType: 's3' }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ credentials: [{ credentialRef: 'cred_123' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
        .mockResolvedValueOnce(
          new Response(null, { status: 204 })
        );

      const client = new EasyConvertClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });

      const created = await client.createCredential({
        providerType: 's3',
        credentials: { type: 's3', bucket: 'my-bucket', accessKeyId: 'key', secretAccessKey: 'sec' },
      });
      expect(created.credentialRef).toBe('cred_123');

      const list = await client.listCredentials();
      expect(list.credentials).toHaveLength(1);

      await expect(client.deleteCredential('cred_123')).resolves.toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });

  describe('Phase 3 hardening SDK convenience methods', () => {
    it('supports swift/http credentials, listJobs tag/cursor, named-task jobs, server wait, signed URLs, sandbox hashes, and OCR languages', async () => {
      const seen: Array<{ method: string; url: string; body?: string }> = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : input instanceof URL ? input.toString() : String(input);
        const method = (req ? req.method : init?.method ?? 'GET').toUpperCase();
        const body = typeof init?.body === 'string' ? init.body : undefined;
        seen.push({ method, url, body });

        const parsed = new URL(url);
        if (method === 'POST' && parsed.pathname === '/api/v1/storage/credentials') {
          return new Response(JSON.stringify({ credentialRef: 'cred_swift', providerType: 'swift' }), { status: 201 });
        }
        if (method === 'GET' && parsed.pathname === '/api/v1/jobs') {
          return new Response(
            JSON.stringify({ jobs: [{ jobId: 'job_t1', status: 'completed' }], count: 1, nextCursor: 'cur_next', hasMore: true }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (method === 'POST' && parsed.pathname === '/api/v1/jobs') {
          return new Response(JSON.stringify({ jobId: 'job_named_1', statusUrl: '/api/v1/jobs/job_named_1' }), { status: 202 });
        }
        if (method === 'GET' && parsed.pathname === '/api/v1/jobs/job_named_1/wait') {
          return new Response(JSON.stringify({ jobId: 'job_named_1', status: 'active', timedOut: true }), { status: 202 });
        }
        if (method === 'GET' && parsed.pathname === '/api/v1/signed-urls') {
          return new Response(JSON.stringify({ success: true, signedUrls: [{ id: 'su_1' }] }), { status: 200 });
        }
        if (method === 'POST' && parsed.pathname === '/api/v1/signed-urls') {
          return new Response(JSON.stringify({ success: true, signedUrl: { id: 'su_2' }, signingSecret: 'sec_1' }), { status: 201 });
        }
        if (method === 'DELETE' && parsed.pathname === '/api/v1/signed-urls/su_2') {
          return new Response(null, { status: 204 });
        }
        if (method === 'GET' && parsed.pathname === '/api/v1/sandbox/hashes') {
          return new Response(JSON.stringify({ success: true, hashes: [] }), { status: 200 });
        }
        if (method === 'POST' && parsed.pathname === '/api/v1/sandbox/hashes') {
          return new Response(JSON.stringify({ success: true, entry: { hash: 'd41d8cd98f00b204e9800998ecf8427e' } }), { status: 201 });
        }
        if (method === 'DELETE' && parsed.pathname.startsWith('/api/v1/sandbox/hashes/')) {
          return new Response(null, { status: 204 });
        }
        if (method === 'GET' && parsed.pathname === '/api/v1/ocr/languages') {
          return new Response(JSON.stringify({ success: true, languages: [{ code: 'eng' }] }), { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      });

      const client = new FileFairyClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });

      const swiftCred = await client.createCredential({ providerType: 'swift', credentials: { type: 'swift', container: 'c' } });
      expect(swiftCred.providerType).toBe('swift');

      const listed = await client.listJobs({ status: 'completed', tag: 'batch-1', cursor: 'cur_1', limit: 20 });
      expect(listed.nextCursor).toBe('cur_next');
      const listUrl = new URL(seen.find((r) => r.method === 'GET' && r.url.includes('/api/v1/jobs?'))!.url);
      expect(listUrl.searchParams.get('tag')).toBe('batch-1');
      expect(listUrl.searchParams.get('cursor')).toBe('cur_1');

      const named = await client.createNamedTasksJob({
        tasks: { src: { operation: 'import/url', url: 'https://example.org/a.png' } },
        tag: 'nightly',
      });
      expect(named.jobId).toBe('job_named_1');
      const postBody = JSON.parse(seen.find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/jobs'))!.body!);
      expect(postBody.tag).toBe('nightly');
      expect(postBody.tasks.src.operation).toBe('import/url');

      const waited = await client.waitForJobServer('job_named_1', { timeoutSeconds: 12 });
      expect(waited.timedOut).toBe(true);
      expect(seen.some((r) => r.url.endsWith('/api/v1/jobs/job_named_1/wait?timeout=12'))).toBe(true);

      expect((await client.listSignedUrls()).signedUrls).toEqual([{ id: 'su_1' }]);
      expect((await client.createSignedUrl({ name: 'Thumbnails' })).signingSecret).toBe('sec_1');
      await expect(client.deleteSignedUrl('su_2')).resolves.toBeUndefined();

      expect((await client.listSandboxHashes()).hashes).toEqual([]);
      expect((await client.registerSandboxHash({ hash: 'd41d8cd98f00b204e9800998ecf8427e', label: 'empty' })).success).toBe(true);
      await expect(client.deleteSandboxHash('d41d8cd98f00b204e9800998ecf8427e')).resolves.toBeUndefined();

      expect((await client.listOcrLanguages()).languages).toEqual([{ code: 'eng' }]);

      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const signed = await FileFairyClient.signUrl({
        baseUrl: BASE_URL,
        baseId: 'su_ts_1',
        secret: 'ts-signing-secret-xyz',
        job: { tasks: { src: { operation: 'import/url', url: 'https://example.org/a.png' } } },
        cacheKey: 'k1',
        exp: futureExp,
        inline: true,
      });
      const signedUrl = new URL(signed.url);
      const verified = verifySignedUrlSignature({
        baseId: 'su_ts_1',
        signingSecret: 'ts-signing-secret-xyz',
        rawJobParam: signedUrl.searchParams.get('job'),
        signature: signedUrl.searchParams.get('s'),
        cacheKey: signedUrl.searchParams.get('cache_key'),
        exp: signedUrl.searchParams.get('exp'),
      });
      expect(verified.ok).toBe(true);

      // Empty-string cacheKey / exp must normalize identically to omitted params so server verification passes.
      const signedEmpty = await FileFairyClient.signUrl({
        baseUrl: BASE_URL,
        baseId: 'su_ts_1',
        secret: 'ts-signing-secret-xyz',
        job: { tasks: { src: { operation: 'import/url', url: 'https://example.org/a.png' } } },
        cacheKey: '',
        exp: '',
      });
      const signedEmptyUrl = new URL(signedEmpty.url);
      expect(signedEmptyUrl.searchParams.has('cache_key')).toBe(false);
      expect(signedEmptyUrl.searchParams.has('exp')).toBe(false);
      expect(
        verifySignedUrlSignature({
          baseId: 'su_ts_1',
          signingSecret: 'ts-signing-secret-xyz',
          rawJobParam: signedEmptyUrl.searchParams.get('job'),
          signature: signedEmptyUrl.searchParams.get('s'),
          cacheKey: signedEmptyUrl.searchParams.get('cache_key'),
          exp: signedEmptyUrl.searchParams.get('exp'),
        }).ok
      ).toBe(true);
      await expect(
        FileFairyClient.signUrl({
          baseUrl: BASE_URL,
          baseId: 'su_ts_1',
          secret: 'ts-signing-secret-xyz',
          job: {},
          exp: 'not-a-timestamp',
        })
      ).rejects.toThrow(/epoch/i);
    });
  });

  describe('Retry-After backoff helper', () => {
    it('parses delta-seconds, HTTP-date, clamps to 30s, and falls back to capped exponential backoff', () => {
      expect(parseRetryAfterHeaderMs('3')).toBe(3000);
      expect(parseRetryAfterHeaderMs('999')).toBe(30_000);
      expect(parseRetryAfterHeaderMs('0')).toBe(0);
      expect(parseRetryAfterHeaderMs('not-a-date')).toBeUndefined();
      expect(parseRetryAfterHeaderMs(null)).toBeUndefined();
      const futureDelay = parseRetryAfterHeaderMs(new Date(Date.now() + 5_000).toUTCString());
      expect(futureDelay).toBeGreaterThan(0);
      expect(futureDelay).toBeLessThanOrEqual(30_000);
      expect(parseRetryAfterMs('2', 3, 250)).toBe(2000);
      expect(parseRetryAfterMs(null, 2, 250)).toBe(1000);
      expect(parseRetryAfterMs('bogus', 10, 250)).toBe(30_000);
    });

    it('honors Retry-After and exponential backoff when maxRetries is enabled', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ title: 'Too Many Requests', status: 429 }), {
            status: 429,
            headers: { 'content-type': 'application/problem+json', 'retry-after': '0' },
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true, usage: { tier: 'free' }, charges: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        );
      const client = new FileFairyClient({
        apiKey: API_KEY,
        baseUrl: BASE_URL,
        fetch: mockFetch,
        maxRetries: 2,
        retryBaseDelayMs: 0,
      });
      const usage = await client.getUsage();
      expect(usage.usage?.tier).toBe('free');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('retries transient 503 responses even without a Retry-After header', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ title: 'Unavailable', status: 503 }), { status: 503 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, total: 0, entries: [] }), { status: 200 }));
      const client = new FileFairyClient({
        apiKey: API_KEY,
        baseUrl: BASE_URL,
        fetch: mockFetch,
        maxRetries: 1,
        retryBaseDelayMs: 0,
      });
      const dlq = await client.listDlqEntries();
      expect(dlq.total).toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('Usage and webhook DLQ helpers', () => {
    it('calls usage and DLQ routes with method, query, encoding, and authorization', async () => {
      const calls: Array<{ method: string; url: string; auth: string | null }> = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input instanceof URL ? input.toString() : String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        calls.push({ method, url, auth: headers.get('authorization') });
        if (url === `${BASE_URL}/api/keys/usage` && method === 'GET') {
          return new Response(JSON.stringify({ success: true, usage: { tier: 'free', remaining: 7 }, charges: [] }), { status: 200 });
        }
        if (url === `${BASE_URL}/api/webhooks/dlq?limit=10&offset=5` && method === 'GET') {
          return new Response(JSON.stringify({ success: true, total: 1, entries: [{ id: 'dlq_1' }] }), { status: 200 });
        }
        if (url === `${BASE_URL}/api/webhooks/dlq/dlq%2F1` && method === 'GET') {
          return new Response(JSON.stringify({ success: true, entry: { id: 'dlq/1', status: 'failed' } }), { status: 200 });
        }
        if (url === `${BASE_URL}/api/webhooks/dlq/dlq%2F1/replay` && method === 'POST') {
          return new Response(JSON.stringify({ success: true, deliveryId: 'dlq/1', statusCode: 200 }), { status: 200 });
        }
        if (url === `${BASE_URL}/api/webhooks/dlq/dlq%2F1` && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url === `${BASE_URL}/api/webhooks/dlq` && method === 'DELETE') {
          return new Response(JSON.stringify({ success: true, message: 'cleared' }), { status: 200 });
        }
        return new Response(JSON.stringify({ title: 'Not Found', status: 404, detail: 'missing' }), { status: 404 });
      });

      const client = new FileFairyClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      expect((await client.getUsage()).usage?.remaining).toBe(7);
      expect((await client.listDlqEntries({ limit: 10, offset: 5 })).entries?.[0]?.id).toBe('dlq_1');
      expect((await client.getDlqEntry('dlq/1')).entry?.id).toBe('dlq/1');
      expect((await client.replayDlqEntry('dlq/1')).statusCode).toBe(200);
      await expect(client.deleteDlqEntry('dlq/1')).resolves.toBeUndefined();
      expect((await client.clearDlq()).message).toBe('cleared');

      expect(calls.map((entry) => `${entry.method} ${entry.url.replace(BASE_URL, '')}`)).toEqual([
        'GET /api/keys/usage',
        'GET /api/webhooks/dlq?limit=10&offset=5',
        'GET /api/webhooks/dlq/dlq%2F1',
        'POST /api/webhooks/dlq/dlq%2F1/replay',
        'DELETE /api/webhooks/dlq/dlq%2F1',
        'DELETE /api/webhooks/dlq',
      ]);
      expect(calls.every((entry) => entry.auth === `Bearer ${API_KEY}`)).toBe(true);

      await expect(client.listDlqEntries({ limit: 0 })).rejects.toThrow(/limit/i);
      await expect(client.listDlqEntries({ offset: -1 })).rejects.toThrow(/offset/i);
      await expect(client.getDlqEntry('missing')).rejects.toMatchObject({ name: 'FileFairyApiError', status: 404 });
      await expect(client.getDlqEntry('missing')).rejects.toBeInstanceOf(FileFairyApiError);
    });
  });

  describe('TUS Upload-Offset monotonic guard', () => {
    it('rejects non-positive chunk sizes and offsets that skip beyond the uploaded chunk', async () => {
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input instanceof URL ? input.toString() : String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.endsWith('/api/v1/uploads')) {
          return new Response(null, {
            status: 201,
            headers: { Location: '/api/v1/uploads/tus_skip', 'Tus-Resumable': '1.0.0' },
          });
        }
        if (method === 'PATCH' && url.endsWith('/api/v1/uploads/tus_skip')) {
          return new Response(null, {
            status: 204,
            headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '10' },
          });
        }
        return new Response(null, { status: 404 });
      });
      const client = new FileFairyClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: mockFetch });
      const file = new Blob(['0123456789']);

      await expect(client.uploadTus(file, { filename: 'bad.bin', chunkSize: 0 })).rejects.toThrow(/chunkSize/i);
      await expect(client.uploadTus(file, { filename: 'bad.bin', chunkSize: -1 })).rejects.toThrow(/chunkSize/i);
      await expect(client.uploadTus(file, { filename: 'skip.bin', chunkSize: 4 })).rejects.toThrow(/Upload-Offset progression/i);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });
});
