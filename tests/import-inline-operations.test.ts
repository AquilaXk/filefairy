import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { Job } from '../src/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { POST as createJob } from '../src/app/api/v1/jobs/route';
import { GET as getJob } from '../src/app/api/v1/jobs/[id]/route';
import { validateJobGraph } from '../src/lib/jobs/graph';
import { namedTasksToJobGraph } from '../src/lib/jobs/named-tasks';
import {
  MAX_INLINE_IMPORT_BYTES,
  checkBase64PayloadBounds,
  checkRawPayloadBounds,
  decodeInlineImportBuffer,
} from '../src/lib/jobs/inline-import';
import { graphNodeCharge } from '../src/lib/jobs/graph-operations';
import { processGraphNodeJob } from '../src/lib/queue/graph/node-executor';
import { graphScheduler } from '../src/lib/queue/graph';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { userStore } from '../src/lib/auth/user-store';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { redactForOutput } from '../src/lib/security/redact';
import type { User } from '../src/lib/auth/types';

const BASE_URL = 'https://easyconvert.app';

let seq = 0;

function makeNodeJob(graphNode: Record<string, unknown>, inputArtifacts: string[] = [], logs: string[] = []) {
  seq += 1;
  const graphId = `g_inline_${Date.now()}_${seq}`;
  return {
    id: `${graphId}:src`,
    data: {
      jobId: `${graphId}:src`,
      sourceFormat: 'txt',
      targetFormat: 'txt',
      fileSize: 0,
      options: {},
      graphId,
      graphNodeId: 'src',
      graphNode,
      inputArtifacts,
    },
    opts: { attempts: 1 },
    attemptsMade: 1,
    signal: new AbortController().signal,
    log: async (line: string) => {
      logs.push(line);
    },
    updateProgress: async () => {},
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
}

describe('inline import operations (import.base64 and import.raw)', () => {
  const prevMemLimit = process.env.MAX_IN_MEMORY_BYTES;
  const createdGraphIds: string[] = [];
  const createdStorageKeys: string[] = [];
  let user: User;
  let authHeaders: Record<string, string>;

  beforeEach(async () => {
    const email = `inline_${Date.now()}_${Math.random().toString(36).slice(2)}@inline.test`;
    user = userStore.sanitizeUser(await userStore.createUser({ email, name: 'inline', tier: 'paid' }));
    const { secretKey } = await redisKeyStore.generateApiKey(user.id, 'inline-key', { scopes: ['convert:read', 'convert:write'] });
    authHeaders = { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' };
  });

  afterEach(async () => {
    if (prevMemLimit === undefined) delete process.env.MAX_IN_MEMORY_BYTES;
    else process.env.MAX_IN_MEMORY_BYTES = prevMemLimit;

    for (const id of createdGraphIds.splice(0)) {
      await graphScheduler.cancelGraph(id, 'test cleanup').catch(() => undefined);
    }
    for (const key of createdStorageKeys.splice(0)) {
      try {
        await s3Storage.deleteObject(key);
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('charges zero credits for import.base64 and import.raw', () => {
    expect(graphNodeCharge('import.base64', { outputs: 1, optimizations: [] })).toBe(0);
    expect(graphNodeCharge('import.raw', { outputs: 1, optimizations: [] })).toBe(0);
  });

  it('validates and executes import.base64 -> convert -> export.internal pipeline', async () => {
    const rawCsv = 'name,score\nAlice,95\nBob,88\n';
    const b64 = Buffer.from(rawCsv, 'utf8').toString('base64');

    const translated = namedTasksToJobGraph({
      src: { operation: 'import/base64', file: b64, filename: 'scores.csv' },
      conv: { operation: 'convert', input: 'src', output_format: 'json' },
      out: { operation: 'export/url', input: 'conv' },
    });
    expect(translated.ok).toBe(true);
    if (!translated.ok) return;

    const validation = validateJobGraph(translated.graph);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.inferredOutputFormats?.src).toBe('csv');
    expect(validation.inferredOutputFormats?.conv).toBe('json');

    const logs: string[] = [];
    const importJob = makeNodeJob(translated.graph.nodes!.src as Record<string, unknown>, [], logs);
    const importResult = await processGraphNodeJob(importJob, undefined, s3Storage);
    expect(importResult.resultKey).toMatch(/^intermediate\/[^/]+\/src\/0\/scores\.csv$/);
    createdStorageKeys.push(importResult.resultKey);
    expect(logs.join('\n')).not.toContain(b64);

    const saved = await s3Storage.getObject(importResult.resultKey);
    expect(saved?.buffer?.toString('utf8')).toBe(rawCsv);
    expect(saved?.mimeType).toBe('text/csv');

    const convJobBase = makeNodeJob(translated.graph.nodes!.conv as Record<string, unknown>, [importResult.resultKey]);
    const convJob = {
      ...convJobBase,
      data: {
        ...convJobBase.data,
        graphId: importJob.data.graphId,
        graphNodeId: 'conv',
      },
    } as unknown as Job<ConversionJobData, ConversionJobResult>;
    const convResult = await processGraphNodeJob(convJob, undefined, s3Storage);
    expect(convResult.resultKey).toBeTruthy();
    createdStorageKeys.push(convResult.resultKey);

    const convertedObj = await s3Storage.getObject(convResult.resultKey);
    const parsedJson = JSON.parse(convertedObj!.buffer!.toString('utf8'));
    expect(parsedJson).toEqual([
      { name: 'Alice', score: '95' },
      { name: 'Bob', score: '88' },
    ]);
  });

  it('validates and executes import.raw UTF-8 payload -> convert -> export.internal', async () => {
    const markdown = '# Heading\n\nHello **world** with café!\n';

    const translated = namedTasksToJobGraph({
      src: { operation: 'import/raw', file: markdown, filename: 'readme.md' },
      conv: { operation: 'convert', input: 'src', output_format: 'html' },
      out: { operation: 'export/url', input: 'conv' },
    });
    expect(translated.ok).toBe(true);
    if (!translated.ok) return;

    const validation = validateJobGraph(translated.graph);
    expect(validation.valid).toBe(true);
    expect(validation.inferredOutputFormats?.src).toBe('md');
    expect(validation.inferredOutputFormats?.conv).toBe('html');

    const logs: string[] = [];
    const importJob = makeNodeJob(translated.graph.nodes!.src as Record<string, unknown>, [], logs);
    const importResult = await processGraphNodeJob(importJob, undefined, s3Storage);
    expect(importResult.resultKey).toMatch(/^intermediate\/[^/]+\/src\/0\/readme\.md$/);
    createdStorageKeys.push(importResult.resultKey);
    expect(logs.join('\n')).not.toContain('café');

    const saved = await s3Storage.getObject(importResult.resultKey);
    expect(saved?.buffer?.toString('utf8')).toBe(markdown);

    const convJobBase = makeNodeJob(translated.graph.nodes!.conv as Record<string, unknown>, [importResult.resultKey]);
    const convJob = {
      ...convJobBase,
      data: {
        ...convJobBase.data,
        graphId: importJob.data.graphId,
        graphNodeId: 'conv',
      },
    } as unknown as Job<ConversionJobData, ConversionJobResult>;
    const convResult = await processGraphNodeJob(convJob, undefined, s3Storage);
    expect(convResult.resultKey).toBeTruthy();
    createdStorageKeys.push(convResult.resultKey);

    const htmlObj = await s3Storage.getObject(convResult.resultKey);
    const htmlText = htmlObj!.buffer!.toString('utf8');
    expect(htmlText).toContain('Heading');
    expect(htmlText).toContain('world');
  });

  it('rejects malformed base64 fail-closed in validator, named tasks, decoder, and API', async () => {
    const malformedCases = [
      'not valid base64!',
      'SGVsbG8\n=', // embedded newline
      'SGVsb', // length not divisible by 4
      'YQ==YQ==', // padding in the middle
      'YR==', // non-zero unused padding bit
      '====', // all padding
    ];

    for (const bad of malformedCases) {
      const named = namedTasksToJobGraph({
        src: { operation: 'import/base64', file: bad, filename: 'bad.txt' },
        conv: { operation: 'convert', input: 'src', output_format: 'html' },
        out: { operation: 'export/url', input: 'conv' },
      });
      expect(named.ok).toBe(false);
      if (!named.ok) {
        expect(named.errors.some((e) => e.path === 'tasks.src.file')).toBe(true);
        expect(named.errors.map((e) => e.message).join(' ')).not.toContain(bad);
      }

      const graphRes = validateJobGraph({
        nodes: {
          src: { op: 'import.base64', file: bad, filename: 'bad.txt' },
          conv: { op: 'convert', input: 'src', targetFormat: 'html' },
          out: { op: 'export.internal', input: 'conv' },
        },
      });
      expect(graphRes.valid).toBe(false);
      expect(graphRes.errors.some((e) => e.path === 'nodes.src.file')).toBe(true);
      expect(graphRes.errors.map((e) => e.message).join(' ')).not.toContain(bad);

      expect(() => decodeInlineImportBuffer('src', 'import.base64', bad)).toThrow();
    }

    // Empty payload & missing filename also rejected fail-closed
    expect(validateJobGraph({
      nodes: {
        src: { op: 'import.base64', file: '', filename: 'a.txt' },
        conv: { op: 'convert', input: 'src', targetFormat: 'html' },
        out: { op: 'export.internal', input: 'conv' },
      },
    }).valid).toBe(false);

    expect(validateJobGraph({
      nodes: {
        src: { op: 'import.raw', file: 'hello', filename: '' },
        conv: { op: 'convert', input: 'src', targetFormat: 'html' },
        out: { op: 'export.internal', input: 'conv' },
      },
    }).valid).toBe(false);

    const apiRes = await createJob(
      new NextRequest(`${BASE_URL}/api/v1/jobs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          tasks: {
            src: { operation: 'import/base64', file: 'bad*chars!', filename: 'note.txt' },
            conv: { operation: 'convert', input: 'src', output_format: 'html' },
            out: { operation: 'export/url', input: 'conv' },
          },
        }),
      })
    );
    expect(apiRes.status).toBe(422);
    const problemText = await apiRes.text();
    expect(problemText).not.toContain('bad*chars!');
  });

  it('enforces MAX_INLINE_IMPORT_BYTES and getMaxInMemoryBytes caps fail-closed', () => {
    expect(MAX_INLINE_IMPORT_BYTES).toBe(10 * 1024 * 1024);

    // 1 byte over 10 MiB for raw UTF-8
    const overRaw = 'x'.repeat(MAX_INLINE_IMPORT_BYTES + 1);
    const rawOver = checkRawPayloadBounds('src', overRaw);
    expect(rawOver.ok).toBe(false);
    if (!rawOver.ok) expect(rawOver.code).toBe('INLINE_IMPORT_TOO_LARGE');

    // Multi-byte UTF-8 under char cap but over byte cap (each '가' is 3 UTF-8 bytes)
    const multiByteCharCount = Math.floor(MAX_INLINE_IMPORT_BYTES / 3) + 1;
    const multiByteOver = checkRawPayloadBounds('src', '가'.repeat(multiByteCharCount));
    expect(multiByteOver.ok).toBe(false);
    if (!multiByteOver.ok) expect(multiByteOver.code).toBe('INLINE_IMPORT_TOO_LARGE');

    // Decoded base64 1 byte over 10 MiB (10 MiB + 1 -> 10485761 bytes)
    const oversizedB64 = Buffer.alloc(MAX_INLINE_IMPORT_BYTES + 1, 0x61).toString('base64');
    const b64Over = checkBase64PayloadBounds('src', oversizedB64);
    expect(b64Over.ok).toBe(false);
    if (!b64Over.ok) expect(b64Over.code).toBe('INLINE_IMPORT_TOO_LARGE');

    // Also respects tighter MAX_IN_MEMORY_BYTES environment cap
    process.env.MAX_IN_MEMORY_BYTES = '64';
    const b64At65 = Buffer.alloc(65, 0x41).toString('base64');
    expect(checkBase64PayloadBounds('src', b64At65).ok).toBe(false);
    expect(checkRawPayloadBounds('src', 'a'.repeat(65)).ok).toBe(false);
    const b64At64 = Buffer.alloc(64, 0x41).toString('base64');
    expect(checkBase64PayloadBounds('src', b64At64)).toEqual({ ok: true, byteLength: 64 });
  });

  it('sanitizes path-traversal filenames and rejects unusable basenames', async () => {
    const payload = 'plain text content';
    const b64 = Buffer.from(payload, 'utf8').toString('base64');

    const traversal = validateJobGraph({
      nodes: {
        src: { op: 'import.base64', file: b64, filename: '../../etc/sub/hello.txt' },
        conv: { op: 'convert', input: 'src', targetFormat: 'html' },
        out: { op: 'export.internal', input: 'conv' },
      },
    });
    expect(traversal.valid).toBe(true);
    expect(traversal.normalizedNodes?.src.filename).toBe('hello.txt');
    expect(traversal.inferredOutputFormats?.src).toBe('txt');

    const result = await processGraphNodeJob(
      makeNodeJob(traversal.normalizedNodes!.src as unknown as Record<string, unknown>),
      undefined,
      s3Storage
    );
    expect(result.resultKey).toMatch(/^intermediate\/[^/]+\/src\/0\/hello\.txt$/);
    createdStorageKeys.push(result.resultKey);

    // Pure traversal with no basename fails closed
    const badFn = validateJobGraph({
      nodes: {
        src: { op: 'import.raw', file: payload, filename: '../../..' },
        conv: { op: 'convert', input: 'src', targetFormat: 'html' },
        out: { op: 'export.internal', input: 'conv' },
      },
    });
    expect(badFn.valid).toBe(false);
  });

  it('redacts raw inline file payloads from redactForOutput and POST/GET /api/v1/jobs responses', async () => {
    const rawSecretText = 'TOP_SECRET_INLINE_CONTENT_DO_NOT_ECHO_981273';
    const b64Secret = Buffer.from(rawSecretText, 'utf8').toString('base64');

    const redacted = redactForOutput({
      nodes: {
        in_raw: { op: 'import.raw', file: rawSecretText, filename: 'secret.txt' },
        in_b64: { op: 'import.base64', file: b64Secret, filename: 'secret2.txt' },
      },
    }) as { nodes: { in_raw: { file: string }; in_b64: { file: string } } };

    expect(redacted.nodes.in_raw.file).not.toContain(rawSecretText);
    expect(redacted.nodes.in_raw.file).toContain('redacted inline raw payload');
    expect(redacted.nodes.in_b64.file).not.toContain(b64Secret);
    expect(redacted.nodes.in_b64.file).toContain('redacted inline base64 payload');

    const postRes = await createJob(
      new NextRequest(`${BASE_URL}/api/v1/jobs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          tasks: {
            src: { operation: 'import/raw', file: rawSecretText, filename: 'secret.txt' },
            conv: { operation: 'convert', input: 'src', output_format: 'html' },
            out: { operation: 'export/url', input: 'conv' },
          },
        }),
      })
    );
    const postText = await postRes.text();
    expect(postRes.status, postText).toBe(202);
    expect(postText).not.toContain(rawSecretText);
    const postJson = JSON.parse(postText);
    createdGraphIds.push(postJson.jobId);
    expect(postJson.graph.nodes.src.file).toContain('redacted inline raw payload');

    const getRes = await getJob(
      new NextRequest(`${BASE_URL}/api/v1/jobs/${postJson.jobId}`, { headers: authHeaders }),
      { params: Promise.resolve({ id: postJson.jobId }) }
    );
    const getText = await getRes.text();
    expect(getRes.status, getText).toBe(200);
    expect(getText).not.toContain(rawSecretText);
    const getJson = JSON.parse(getText);
    expect(getJson.graph.nodes.src.file).toContain('redacted inline raw payload');
  });
});
