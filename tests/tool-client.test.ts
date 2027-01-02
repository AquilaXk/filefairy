import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversionFailureError } from '../src/lib/conversion-failure';
import { SINGLE_REQUEST_FILE_MAX_BYTES } from '../src/lib/plan-limits';
import {
  releaseToolResult,
  resultNameOf,
  runToolRequest,
  toolInputProblem,
} from '../src/lib/tools/tool-client';
import { MAX_TOOL_FILES } from '../src/lib/tools/tool-names';
import { ConversionFailedError } from '../src/lib/types';

function makeLargeFile(name: string, virtualSize: number, type = 'application/pdf'): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: virtualSize });
  file.slice = (start = 0, end = virtualSize) => new Blob([`part:${start}-${end}`], { type });
  return file;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('toolInputProblem and resultNameOf', () => {
  it('detects empty files and file counts exceeding MAX_TOOL_FILES', () => {
    expect(toolInputProblem([])).toBeNull();
    expect(toolInputProblem(Array.from({ length: MAX_TOOL_FILES }, () => ({ size: 10 })))).toBeNull();
    expect(toolInputProblem(Array.from({ length: MAX_TOOL_FILES + 1 }, () => ({ size: 10 })))).toBe('tooMany');
    expect(toolInputProblem([{ size: 10 }, { size: 0 }])).toBe('empty');
  });

  it('derives the server download filename for every web tool', () => {
    expect(resultNameOf('merge', 'a.pdf', {})).toBe('merged.pdf');
    expect(resultNameOf('archive-create', 'a.txt', {})).toBe('archive.zip');
    expect(resultNameOf('archive-create', 'a.txt', { format: '7z' })).toBe('archive.7z');
    expect(resultNameOf('split', 'report.pdf', {})).toBe('report-split.zip');
    expect(resultNameOf('rotate', 'report.pdf', {})).toBe('report-rotated.pdf');
    expect(resultNameOf('archive-extract', 'bundle.zip', {})).toBe('bundle');
    expect(resultNameOf('protect', 'secret.pdf', {})).toBe('secret-protected.pdf');
    expect(resultNameOf('unlock', 'locked.pdf', {})).toBe('locked-unlocked.pdf');
    expect(resultNameOf('watermark', 'draft.pdf', {})).toBe('draft-watermarked.pdf');
    expect(resultNameOf('extract-pages', 'book.pdf', {})).toBe('book-extracted.pdf');
    expect(resultNameOf('delete-pages', 'book.pdf', {})).toBe('book-deleted.pdf');
    expect(resultNameOf('rotate', 'noext', {})).toBe('noext-rotated.pdf');
    expect(resultNameOf('page-numbers', 'book.pdf', {})).toBe('book-numbered.pdf');
    expect(resultNameOf('repair-pdf', 'broken.pdf', {})).toBe('broken-repaired.pdf');
    expect(resultNameOf('linearize-pdf', 'web.pdf', {})).toBe('web-linearized.pdf');
    expect(resultNameOf('flatten-pdf', 'form.pdf', {})).toBe('form-flattened.pdf');
    expect(resultNameOf('crop-pdf', 'scan.pdf', {})).toBe('scan-cropped.pdf');
    expect(resultNameOf('nup-pdf', 'slides.pdf', {})).toBe('slides-nup.pdf');
    expect(resultNameOf('verify-pdf-signature', 'signed.pdf', {})).toBe('signed-signature-report.json');
  });
});

describe('runToolRequest direct single-request path and releaseToolResult', () => {
  it('posts multipart FormData for small files, turns archive-extract base64 into blob URLs, and revokes only blob URLs', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-1');
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURL);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/tools/archive-extract') {
        return jsonResponse({
          entries: [
            { name: 'stored.txt', size: 5, mimeType: 'text/plain', key: 'k/stored.txt', url: '/api/storage/file/k' },
            { name: 'inline.txt', size: 2, mimeType: 'text/plain', data: Buffer.from('hi').toString('base64') },
          ],
        });
      }
      return new Response('pdf-bytes', { status: 200, headers: { 'content-type': 'application/pdf' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const extractRes = await runToolRequest('archive-extract', [new File(['zip'], 'bundle.zip')], {});
    expect(extractRes).toEqual({
      kind: 'entries',
      entries: [
        { name: 'stored.txt', size: 5, key: 'k/stored.txt', url: '/api/storage/file/k' },
        { name: 'inline.txt', size: 2, key: undefined, url: 'blob:mock-1' },
      ],
    });
    releaseToolResult(extractRes);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-1');

    const fileRes = await runToolRequest('watermark', [new File(['%PDF'], 'doc.pdf')], { watermark: { text: 'DRAFT' } });
    expect(fileRes).toEqual({
      kind: 'file',
      file: { name: 'doc-watermarked.pdf', size: 9, url: 'blob:mock-1' },
    });
    releaseToolResult(fileRes);
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('surfaces server refusal details on non-OK direct tool responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ code: 'invalid_options', detail: 'Bad watermark color.' }, 400))
    );

    await expect(
      runToolRequest('watermark', [new File(['%PDF'], 'doc.pdf')], { watermark: { fontColor: 'bogus' } })
    ).rejects.toMatchObject({
      name: 'ConversionFailureError',
      message: 'Bad watermark color.',
      failure: {
        code: 'server',
        problem: { code: 'invalid_options', detail: 'Bad watermark color.', status: 400 },
      },
    });
  });

  it('sends large watermark images as a separate watermarkImage multipart part and strips base64 from options JSON', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:wm-out');
    const largeImageBytes = Buffer.alloc(1.7 * 1024 * 1024, 0x42);
    const dataUri = `data:image/png;base64,${largeImageBytes.toString('base64')}`;

    let capturedForm: FormData | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedForm = init?.body as FormData;
        return new Response('%PDF-1.4', { status: 200, headers: { 'content-type': 'application/pdf' } });
      })
    );

    const out = await runToolRequest('watermark', [new File(['%PDF'], 'doc.pdf')], {
      watermark: { type: 'image', image: dataUri, imageType: 'png', scale: 0.75, opacity: 0.5 },
    });
    expect(out.kind).toBe('file');
    expect(capturedForm).not.toBeNull();
    const rawOptions = capturedForm!.get('options');
    expect(typeof rawOptions).toBe('string');
    expect((rawOptions as string).length).toBeLessThan(256);
    const parsedOpts = JSON.parse(rawOptions as string) as { watermark?: Record<string, unknown> };
    expect(parsedOpts.watermark?.type).toBe('image');
    expect(parsedOpts.watermark?.image).toBeUndefined();
    expect(parsedOpts.watermark?.scale).toBe(0.75);

    const wmPart = capturedForm!.get('watermarkImage');
    expect(wmPart).toBeInstanceOf(Blob);
    expect((wmPart as Blob).size).toBe(largeImageBytes.length);
  });

  it('returns kind=json for sync verify-pdf-signature responses and treats releaseToolResult as a no-op', async () => {
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);
    const report = { valid: false, signatureCount: 0, signatures: [] };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(report)));

    const res = await runToolRequest('verify-pdf-signature', [new File(['%PDF'], 'unsigned.pdf')], {});
    expect(res).toEqual({ kind: 'json', payload: report });
    releaseToolResult(res);
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe('runToolRequest multipart direct upload, fallback, cleanup, and polling recovery', () => {
  const PART_SIZE = 35 * 1024 * 1024;
  const LARGE_SIZE = SINGLE_REQUEST_FILE_MAX_BYTES + 1; // 64 MiB + 1 byte -> 2 parts at 35 MiB

  it('uploads every part via presigned PUT when ETag is returned and skips proxy chunk endpoint', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body });

      if (url === '/api/storage/multipart?action=initiate') {
        return jsonResponse({
          uploadId: 'up-direct-1',
          partSize: PART_SIZE,
          presignedPartUrls: {
            '1': 'https://storage.example/put/part-1',
            '2': 'https://storage.example/put/part-2',
          },
        });
      }
      if (url === 'https://storage.example/put/part-1') {
        return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
      }
      if (url === 'https://storage.example/put/part-2') {
        return new Response(null, { status: 200, headers: { etag: '"etag-2"' } });
      }
      if (url === '/api/storage/multipart?action=complete') {
        expect(JSON.parse(String(init?.body))).toEqual({
          uploadId: 'up-direct-1',
          parts: [
            { partNumber: 1, etag: '"etag-1"' },
            { partNumber: 2, etag: '"etag-2"' },
          ],
        });
        return jsonResponse({ key: 'uploads/direct-1.pdf' });
      }
      if (url === '/api/tools/jobs') {
        expect(JSON.parse(String(init?.body))).toEqual({
          tool: 'rotate',
          files: [{ key: 'uploads/direct-1.pdf', name: 'huge.pdf' }],
          options: { rotate: { rotation: 90 } },
        });
        return jsonResponse({
          toolResult: {
            kind: 'file',
            file: { name: 'huge-rotated.pdf', size: LARGE_SIZE, url: '/api/storage/file/out-1', key: 'out/1' },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await runToolRequest('rotate', [makeLargeFile('huge.pdf', LARGE_SIZE)], { rotate: { rotation: 90 } });
    expect(res).toEqual({
      kind: 'file',
      file: { name: 'huge-rotated.pdf', size: LARGE_SIZE, url: '/api/storage/file/out-1', key: 'out/1' },
    });
    expect(calls.some((c) => c.url.includes('action=chunk'))).toBe(false);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
  });

  it('falls back to proxy chunk upload when presigned PUT fails and disables direct presign for all subsequent parts', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(`${init?.method ?? 'GET'} ${url}`);

      if (url === '/api/storage/multipart?action=initiate') {
        return jsonResponse({
          uploadId: 'up-fallback-1',
          partSize: PART_SIZE,
          presignedPartUrls: {
            '1': 'https://storage.example/put/part-1',
            '2': 'https://storage.example/put/part-2',
            '3': 'https://storage.example/put/part-3',
          },
        });
      }
      // Part 1 presigned PUT fails with 403 (CORS/expired signature) -> must fall back and set allowDirectPresign = false.
      if (url === 'https://storage.example/put/part-1') {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.startsWith('/api/storage/multipart?action=chunk')) {
        const partNumber = new URL(`http://localhost${url}`).searchParams.get('partNumber');
        return jsonResponse({ etag: `"proxy-etag-${partNumber}"` });
      }
      if (url === '/api/storage/multipart?action=complete') {
        expect(JSON.parse(String(init?.body))).toEqual({
          uploadId: 'up-fallback-1',
          parts: [
            { partNumber: 1, etag: '"proxy-etag-1"' },
            { partNumber: 2, etag: '"proxy-etag-2"' },
            { partNumber: 3, etag: '"proxy-etag-3"' },
          ],
        });
        return jsonResponse({ key: 'uploads/fallback-1.pdf' });
      }
      if (url === '/api/tools/jobs') {
        return jsonResponse({
          result: { name: 'big-rotated.pdf', size: 100, url: '/api/storage/file/out-fb' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    // 3 parts at 35 MiB each (80 MiB total).
    const res = await runToolRequest('rotate', [makeLargeFile('big.pdf', 80 * 1024 * 1024)], { rotate: { rotation: 90 } });
    expect(res).toEqual({
      kind: 'file',
      file: { name: 'big-rotated.pdf', size: 100, url: '/api/storage/file/out-fb' },
    });
    // Presigned PUT was attempted only once (part 1); parts 2 and 3 never touched storage.example.
    expect(urls.filter((entry) => entry.includes('storage.example'))).toEqual(['PUT https://storage.example/put/part-1']);
    expect(urls.filter((entry) => entry.includes('action=chunk'))).toHaveLength(3);
  });

  it('also falls back to proxy chunk when presigned PUT returns 200 without ETag or rejects with a network error', async () => {
    for (const mode of ['missing-etag', 'network-error'] as const) {
      const urls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          urls.push(url);
          if (url === '/api/storage/multipart?action=initiate') {
            return jsonResponse({
              uploadId: `up-${mode}`,
              partSize: PART_SIZE,
              presignedPartUrls: { '1': 'https://storage.example/p1', '2': 'https://storage.example/p2' },
            });
          }
          if (url === 'https://storage.example/p1') {
            if (mode === 'missing-etag') return new Response(null, { status: 200 });
            throw new TypeError('Failed to fetch');
          }
          if (url.startsWith('/api/storage/multipart?action=chunk')) {
            return jsonResponse({ etag: '"proxy"' });
          }
          if (url === '/api/storage/multipart?action=complete') {
            return jsonResponse({ key: `uploads/${mode}.pdf` });
          }
          if (url === '/api/tools/jobs') {
            return jsonResponse({ result: { name: 'ok.pdf', size: 10, url: '/api/storage/file/ok' } });
          }
          throw new Error(`Unexpected fetch (${mode}): ${url}`);
        })
      );

      const res = await runToolRequest('rotate', [makeLargeFile('doc.pdf', LARGE_SIZE)], { rotate: { rotation: 180 } });
      expect(res.kind).toBe('file');
      expect(urls.filter((u) => u.includes('storage.example'))).toEqual(['https://storage.example/p1']);
      expect(urls.filter((u) => u.includes('action=chunk'))).toHaveLength(2);
    }
  });

  it('aborts active multipart upload (?action=abort) on chunk failure and discards completed files (?action=discard) when job creation fails', async () => {
    // Case 1: Part 2 chunk fails -> aborts uploadId, no discard (nothing completed yet).
    const cleanup1: Array<{ url: string; body: unknown; keepalive?: boolean }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/storage/multipart?action=initiate') {
          return jsonResponse({ uploadId: 'up-abort-1', partSize: PART_SIZE });
        }
        if (url.includes('action=chunk') && url.includes('partNumber=1')) {
          return jsonResponse({ etag: '"e1"' });
        }
        if (url.includes('action=chunk') && url.includes('partNumber=2')) {
          return jsonResponse({ code: 'storage_unavailable', detail: 'Disk full' }, 503);
        }
        if (url === '/api/storage/multipart?action=abort' || url === '/api/storage/multipart?action=discard') {
          cleanup1.push({ url, body: JSON.parse(String(init?.body)), keepalive: init?.keepalive });
          return jsonResponse({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    await expect(
      runToolRequest('rotate', [makeLargeFile('fail.pdf', LARGE_SIZE)], { rotate: { rotation: 90 } })
    ).rejects.toBeInstanceOf(ConversionFailureError);
    expect(cleanup1).toEqual([
      { url: '/api/storage/multipart?action=abort', body: { uploadId: 'up-abort-1' }, keepalive: true },
    ]);

    // Case 2: Two files uploaded, then /api/tools/jobs returns 429 -> discards both uploaded keys, does NOT abort completed uploads.
    const cleanup2: Array<{ url: string; body: unknown; keepalive?: boolean }> = [];
    let fileIndex = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/storage/multipart?action=initiate') {
          fileIndex += 1;
          return jsonResponse({ uploadId: `up-file-${fileIndex}`, partSize: LARGE_SIZE });
        }
        if (url.includes('action=chunk')) {
          return jsonResponse({ etag: '"e1"' });
        }
        if (url === '/api/storage/multipart?action=complete') {
          const parsed = JSON.parse(String(init?.body)) as { uploadId: string };
          return jsonResponse({ key: `uploads/${parsed.uploadId}.pdf` });
        }
        if (url === '/api/tools/jobs') {
          return jsonResponse({ code: 'rate_limited', detail: 'Too many tool jobs.' }, 429);
        }
        if (url === '/api/storage/multipart?action=abort' || url === '/api/storage/multipart?action=discard') {
          cleanup2.push({ url, body: JSON.parse(String(init?.body)), keepalive: init?.keepalive });
          return jsonResponse({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    await expect(
      runToolRequest(
        'merge',
        [makeLargeFile('first.pdf', LARGE_SIZE), makeLargeFile('second.pdf', 1024)],
        {}
      )
    ).rejects.toMatchObject({ message: 'Too many tool jobs.' });
    expect(cleanup2).toEqual([
      { url: '/api/storage/multipart?action=discard', body: { key: 'uploads/up-file-1.pdf' }, keepalive: true },
      { url: '/api/storage/multipart?action=discard', body: { key: 'uploads/up-file-2.pdf' }, keepalive: true },
    ]);

    // Case 3: Signal aborted during direct presigned PUT rethrows directly without falling back to chunk and aborts active upload.
    const ac = new AbortController();
    const cleanup3: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/storage/multipart?action=initiate') {
          return jsonResponse({
            uploadId: 'up-signal-1',
            partSize: PART_SIZE,
            presignedPartUrls: { '1': 'https://storage.example/p1' },
          });
        }
        if (url === 'https://storage.example/p1') {
          ac.abort(new DOMException('Cancelled', 'AbortError'));
          throw new DOMException('Cancelled', 'AbortError');
        }
        cleanup3.push(url);
        return jsonResponse({ ok: true });
      })
    );

    await expect(
      runToolRequest('rotate', [makeLargeFile('cancel.pdf', LARGE_SIZE)], { rotate: { rotation: 90 } }, ac.signal)
    ).rejects.toThrow(/Cancelled/);
    expect(cleanup3).toEqual(['/api/storage/multipart?action=abort']);
  });

  it('polls async tool jobs with capped exponential backoff and sends DELETE on abort', async () => {
    vi.useFakeTimers();

    const delays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      delays.push(Number(ms ?? 0));
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);

    let pollCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/storage/multipart?action=initiate') {
          return jsonResponse({ uploadId: 'up-poll-1', partSize: LARGE_SIZE });
        }
        if (url.includes('action=chunk')) return jsonResponse({ etag: '"e1"' });
        if (url === '/api/storage/multipart?action=complete') return jsonResponse({ key: 'uploads/poll-1.zip' });
        if (url === '/api/tools/jobs') return jsonResponse({ id: 'job/poll 1' });
        if (url === '/api/tools/jobs/job%2Fpoll%201') {
          pollCount += 1;
          if (pollCount < 8) return jsonResponse({ status: 'processing' });
          return jsonResponse({
            status: 'completed',
            toolResult: {
              kind: 'entries',
              entries: [{ name: 'a.txt', size: 4, mimeType: 'text/plain', key: 'out/a', url: '/api/storage/file/out-a' }],
            },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    const runPromise = runToolRequest('archive-extract', [makeLargeFile('big.zip', LARGE_SIZE)], {});
    await vi.runAllTimersAsync();
    const polledResult = await runPromise;

    expect(polledResult).toEqual({
      kind: 'entries',
      entries: [{ name: 'a.txt', size: 4, key: 'out/a', url: '/api/storage/file/out-a' }],
    });
    // Backoff starts at 100 ms, multiplies by 1.5 each poll, and caps at 1000 ms.
    expect(delays).toEqual([100, 150, 225, 337.5, 506.25, 759.375, 1000, 1000]);

    // Abort mid-poll triggers DELETE /api/tools/jobs/<id> without calling ?action=discard.
    const ac = new AbortController();
    const deleteCalls: Array<{ url: string; method?: string; keepalive?: boolean }> = [];
    const discardCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/storage/multipart?action=initiate') {
          return jsonResponse({ uploadId: 'up-poll-abort', partSize: LARGE_SIZE });
        }
        if (url.includes('action=chunk')) return jsonResponse({ etag: '"e1"' });
        if (url === '/api/storage/multipart?action=complete') return jsonResponse({ key: 'uploads/poll-abort.pdf' });
        if (url === '/api/tools/jobs') return jsonResponse({ id: 'job-abort-1' });
        if (url === '/api/tools/jobs/job-abort-1' && method === 'GET') {
          ac.abort();
          return jsonResponse({ status: 'processing' });
        }
        if (url === '/api/tools/jobs/job-abort-1' && method === 'DELETE') {
          deleteCalls.push({ url, method, keepalive: init?.keepalive });
          return jsonResponse({ ok: true });
        }
        if (url === '/api/storage/multipart?action=discard') {
          discardCalls.push(String(init?.body));
          return jsonResponse({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      })
    );

    const abortPromise = runToolRequest('rotate', [makeLargeFile('abort.pdf', LARGE_SIZE)], { rotate: { rotation: 90 } }, ac.signal);
    const abortExpectation = expect(abortPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof ConversionFailedError && err.message === 'Tool job cancelled.'
    );
    await vi.runAllTimersAsync();
    await abortExpectation;

    expect(deleteCalls).toEqual([{ url: '/api/tools/jobs/job-abort-1', method: 'DELETE', keepalive: true }]);
    // Once /api/tools/jobs accepted the job, job cancellation owns cleanup rather than ?action=discard.
    expect(discardCalls).toEqual([]);

    // Abort rejecting an in-flight poll fetch also sends DELETE /api/tools/jobs/<id> and rethrows the AbortError.
    const ac2 = new AbortController();
    const inFlightDeleteCalls: Array<{ url: string; method?: string; keepalive?: boolean }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/storage/multipart?action=initiate') {
          return jsonResponse({ uploadId: 'up-poll-abort-2', partSize: LARGE_SIZE });
        }
        if (url.includes('action=chunk')) return jsonResponse({ etag: '"e1"' });
        if (url === '/api/storage/multipart?action=complete') return jsonResponse({ key: 'uploads/poll-abort-2.pdf' });
        if (url === '/api/tools/jobs') return jsonResponse({ id: 'job-abort-2' });
        if (url === '/api/tools/jobs/job-abort-2' && method === 'GET') {
          ac2.abort(new DOMException('Poll aborted', 'AbortError'));
          throw new DOMException('Poll aborted', 'AbortError');
        }
        if (url === '/api/tools/jobs/job-abort-2' && method === 'DELETE') {
          inFlightDeleteCalls.push({ url, method, keepalive: init?.keepalive });
          return jsonResponse({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      })
    );

    const inFlightAbortPromise = runToolRequest(
      'rotate',
      [makeLargeFile('abort2.pdf', LARGE_SIZE)],
      { rotate: { rotation: 90 } },
      ac2.signal
    );
    const inFlightAbortExpectation = expect(inFlightAbortPromise).rejects.toThrow(/Poll aborted/);
    await vi.runAllTimersAsync();
    await inFlightAbortExpectation;
    expect(inFlightDeleteCalls).toEqual([{ url: '/api/tools/jobs/job-abort-2', method: 'DELETE', keepalive: true }]);
  });

  it('throws ConversionFailedError when polled tool job finishes as failed or cancelled', async () => {
    vi.useFakeTimers();

    for (const terminal of [
      { status: 'failed', error: 'qpdf crashed' },
      { status: 'cancelled' },
    ]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === '/api/storage/multipart?action=initiate') {
            return jsonResponse({ uploadId: 'up-term', partSize: LARGE_SIZE });
          }
          if (url.includes('action=chunk')) return jsonResponse({ etag: '"e1"' });
          if (url === '/api/storage/multipart?action=complete') return jsonResponse({ key: 'uploads/term.pdf' });
          if (url === '/api/tools/jobs') return jsonResponse({ id: 'job-term' });
          if (url === '/api/tools/jobs/job-term') return jsonResponse(terminal);
          if (url === '/api/storage/multipart?action=discard') return jsonResponse({ ok: true });
          throw new Error(`Unexpected fetch: ${url}`);
        })
      );

      const p = runToolRequest('rotate', [makeLargeFile('t.pdf', LARGE_SIZE)], { rotate: { rotation: 90 } });
      const check = expect(p).rejects.toSatisfy(
        (err: unknown) => err instanceof ConversionFailedError && err.message === (terminal.error ?? 'Tool job failed.')
      );
      await vi.runAllTimersAsync();
      await check;
    }
  });

  it('preserves toolResult.kind=json when verify-pdf-signature runs through async multipart tool jobs', async () => {
    const report = {
      valid: true,
      signatureCount: 1,
      signatures: [{ byteRangeValid: true, integrityValid: true, signer: 'CN=Test', issuer: null, validFrom: null, validTo: null, subFilter: 'adbe.pkcs7.detached', coversWholeDocument: true, reason: null }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/storage/multipart?action=initiate') {
          return jsonResponse({ uploadId: 'up-sig-1', partSize: LARGE_SIZE });
        }
        if (url.includes('action=chunk')) return jsonResponse({ etag: '"e1"' });
        if (url === '/api/storage/multipart?action=complete') return jsonResponse({ key: 'uploads/sig.pdf' });
        if (url === '/api/tools/jobs') {
          return jsonResponse({ toolResult: { kind: 'json', payload: report } });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    const res = await runToolRequest('verify-pdf-signature', [makeLargeFile('signed.pdf', LARGE_SIZE)], {});
    expect(res).toEqual({ kind: 'json', payload: report });
  });
});
