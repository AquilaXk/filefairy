import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spyOnServerLog } from './helpers/log-capture';
import { NextRequest } from 'next/server';
import { POST as createSignedUrl, GET as listSignedUrls } from '../src/app/api/v1/signed-urls/route';
import { DELETE as deleteSignedUrl } from '../src/app/api/v1/signed-urls/[id]/route';
import { GET as listV1Jobs } from '../src/app/api/v1/jobs/route';
import { DELETE as cancelOrDeleteV1Job } from '../src/app/api/v1/jobs/[id]/route';
import { GET as listKeys, POST as createKey } from '../src/app/api/keys/route';
import { PATCH as patchKey } from '../src/app/api/keys/[id]/route';
import { POST as rotateKey } from '../src/app/api/keys/[id]/rotate/route';
import { GET as keyUsage } from '../src/app/api/keys/usage/route';
import { GET as listDlq } from '../src/app/api/webhooks/dlq/route';
import { GET as getDlqEntry, DELETE as deleteDlqEntry } from '../src/app/api/webhooks/dlq/[id]/route';
import { POST as replayDlqEntry } from '../src/app/api/webhooks/dlq/[id]/replay/route';
import { POST as directUploadInit } from '../src/app/api/v1/uploads/direct/route';
import { POST as uploadsPost } from '../src/app/api/v1/uploads/[[...id]]/route';
import { POST as v1Convert } from '../src/app/api/v1/convert/route';
import { POST as createStorageCredential } from '../src/app/api/v1/storage/credentials/route';
import { GET as listAccountFilesRoute } from '../src/app/api/account/files/route';
import { DELETE as deleteAccountFileRoute } from '../src/app/api/account/files/[id]/route';
import * as retentionService from '../src/lib/storage/retention-service';
import { buildPublicOpenApiDocument } from '../src/lib/api/openapi';
import { keyStore } from '../src/lib/api-keys/key-store';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { allocatedBytesUnder, diskUsageProbe } from '../src/lib/storage/result-capacity';
import { fetchJsonSafe, isAbortError, reportClientFetchError } from '../src/lib/client-fetch';
import { verifyWebConfiguration } from '../src/lib/config/web-startup';
import { FileFairyClient } from '../sdk/typescript/src/client';
import { resolvePythonGeneratorVenv } from '../scripts/lib/sdk-venv';
import { BUNDLE_MANIFEST } from '../scripts/build-bundles.mjs';
import * as smellRulesModule from '../scripts/lib/smell-rules.mjs';
import { asWarningRules, SMELL_RULES } from '../scripts/lib/smell-rules.mjs';
import * as guardCodeSmellsModule from '../scripts/guard-code-smells';
import { SMELL_RULES as GUARD_SMELL_RULES } from '../scripts/guard-code-smells';

const ROOT_DIR = path.resolve(__dirname, '..');

async function makeCaller(label: string, scopes: Array<'*' | 'convert:read' | 'convert:write' | 'storage:download'> = ['*']) {
  const email = `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@p1a.test`;
  const user = userStore.sanitizeUser(
    await userStore.createUser({ email, name: label, tier: 'paid', emailVerified: true })
  );
  const { secretKey } = await redisKeyStore.generateApiKey(user.id, `${label}-key`, { scopes });
  return {
    user,
    secretKey,
    headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
    authHeaders: { Authorization: `Bearer ${secretKey}` },
  };
}

describe('Deep Review 2 — P1-01 through P1-12 fixes', () => {
  beforeEach(() => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    userStore.resetStore();
    keyStore.resetStore();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('P1-01: signed-urls origin & OpenAPI status alignment', () => {
    it('prefers configured APP_ORIGIN over internal req.nextUrl.origin and returns maxBases/warning', async () => {
      vi.stubEnv('APP_ORIGIN', 'https://public.filefairy.example/');
      const caller = await makeCaller('p101');
      const createRes = await createSignedUrl(
        new NextRequest('http://localhost:8090/api/v1/signed-urls', {
          method: 'POST',
          headers: caller.headers,
          body: JSON.stringify({ name: 'Proxy Test' }),
        })
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        signedUrl: { id: string };
        baseUrl: string;
        warning?: string;
      };
      expect(created.baseUrl).toBe(`https://public.filefairy.example/api/v1/signed-urls/${created.signedUrl.id}/run`);
      expect(typeof created.warning).toBe('string');

      const listRes = await listSignedUrls(
        new NextRequest('http://localhost:8090/api/v1/signed-urls', { headers: caller.authHeaders })
      );
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { maxBases?: number; signedUrls: unknown[] };
      expect(listed.maxBases).toBeGreaterThanOrEqual(1);
      expect(listed.signedUrls).toHaveLength(1);

      await deleteSignedUrl(
        new NextRequest(`http://localhost:8090/api/v1/signed-urls/${created.signedUrl.id}`, {
          method: 'DELETE',
          headers: caller.authHeaders,
        }),
        { params: Promise.resolve({ id: created.signedUrl.id }) }
      );
    });

    it('documents 400 ssrf_blocked on /run and 413 on POST /signed-urls in OpenAPI', () => {
      const spec = buildPublicOpenApiDocument() as {
        paths: Record<string, Record<string, { responses: Record<string, { description?: string }> }>>;
      };
      const run400 = spec.paths['/api/v1/signed-urls/{id}/run'].get.responses['400'].description ?? '';
      expect(run400.includes('ssrf_blocked')).toBe(true);
      expect(Object.keys(spec.paths['/api/v1/signed-urls'].post.responses).includes('413')).toBe(true);
    });
  });

  describe('P1-02: strict query and payload validation', () => {
    it('rejects unknown status or invalid limit on GET /api/v1/jobs and accepts running alias', async () => {
      const caller = await makeCaller('p102-jobs', ['convert:read']);

      const badStatus = await listV1Jobs(
        new NextRequest('http://localhost/api/v1/jobs?status=not-a-state', { headers: caller.authHeaders })
      );
      expect(badStatus.status).toBe(400);
      const badStatusBody = (await badStatus.json()) as { code?: string; invalidParams?: Array<{ name: string }> };
      expect(badStatusBody.code).toBe('invalid_status');
      expect(badStatusBody.invalidParams?.[0]?.name).toBe('status');

      const emptyStatus = await listV1Jobs(
        new NextRequest('http://localhost/api/v1/jobs?status=', { headers: caller.authHeaders })
      );
      expect(emptyStatus.status).toBe(400);

      const runningRes = await listV1Jobs(
        new NextRequest('http://localhost/api/v1/jobs?status=running&limit=10', { headers: caller.authHeaders })
      );
      expect(runningRes.status).toBe(200);

      for (const badLimit of ['abc', '0', '-5', '101', '1.5']) {
        const res = await listV1Jobs(
          new NextRequest(`http://localhost/api/v1/jobs?limit=${badLimit}`, { headers: caller.authHeaders })
        );
        expect(res.status, `limit=${badLimit}`).toBe(400);
        const body = (await res.json()) as { code?: string };
        expect(body.code).toBe('invalid_limit');
      }
    });

    it('rejects non-numeric expiresAt on POST /api/keys instead of creating a permanent key', async () => {
      const caller = await makeCaller('p102-keys');
      for (const badExpiresAt of ['2027-01-01T00:00:00Z', null, true, {}]) {
        const res = await createKey(
          new NextRequest('http://localhost/api/keys', {
            method: 'POST',
            headers: caller.headers,
            body: JSON.stringify({
              acceptedTermsVersion: TERMS_VERSION,
              name: 'Bad Expiry Key',
              expiresAt: badExpiresAt,
            }),
          })
        );
        expect(res.status, `expiresAt=${JSON.stringify(badExpiresAt)}`).toBe(400);
        const body = (await res.json()) as { code?: string };
        expect(body.code).toBe('invalid_key_settings');
      }
    });

    it('rejects invalid limit and offset on GET /api/webhooks/dlq', async () => {
      const caller = await makeCaller('p102-dlq', ['convert:read']);
      for (const qs of ['limit=abc', 'limit=0', 'limit=99999', 'offset=-1', 'offset=abc']) {
        const res = await listDlq(
          new NextRequest(`http://localhost/api/webhooks/dlq?${qs}`, { headers: caller.authHeaders })
        );
        expect(res.status, qs).toBe(400);
      }
    });
  });

  describe('P1-03 & P1-04: OpenAPI alignment, unified upload responses, quotaRollback, RateLimit & structured errors', () => {
    it('aligns OpenAPI bounds and schemas for uploads, storage credentials, and archives/inspect', () => {
      const spec = buildPublicOpenApiDocument() as {
        paths: Record<string, Record<string, Record<string, unknown>>>;
      };
      const uploadsPostParams = spec.paths['/api/v1/uploads'].post.parameters as Array<{
        name: string;
        schema: { minimum?: number; enum?: string[] };
      }>;
      const uploadLength = uploadsPostParams.find((p) => p.name === 'Upload-Length');
      const actionParam = uploadsPostParams.find((p) => p.name === 'action');
      expect(uploadLength?.schema.minimum).toBe(1);
      expect(actionParam?.schema.enum).toContain('presign');

      const directReqProps = (
        spec.paths['/api/v1/uploads/direct'].post.requestBody as {
          content: { 'application/json': { schema: { properties: { totalSize: { minimum: number } } } } };
        }
      ).content['application/json'].schema.properties;
      expect(directReqProps.totalSize.minimum).toBe(1);

      const credReqProps = (
        spec.paths['/api/v1/storage/credentials'].post.requestBody as {
          content: { 'application/json': { schema: { properties: { ttlSeconds: { minimum: number; maximum: number } } } } };
        }
      ).content['application/json'].schema.properties;
      expect(credReqProps.ttlSeconds.minimum).toBe(60);
      expect(credReqProps.ttlSeconds.maximum).toBe(7776000);

      const inspectPost = spec.paths['/api/v1/archives/inspect'].post as {
        requestBody: { content: Record<string, unknown> };
        responses: Record<string, unknown>;
      };
      expect(inspectPost.requestBody.content['application/octet-stream']).toBeDefined();
      expect(inspectPost.responses['429']).toBeDefined();
      expect(inspectPost.responses['503']).toBeDefined();
      expect(inspectPost.responses['504']).toBeDefined();
    });

    it('unifies success, storageKey, and parts across /uploads/direct and /uploads?action=initiate', async () => {
      const caller = await makeCaller('p103-upload', ['convert:write']);

      const directRes = await directUploadInit(
        new NextRequest('http://localhost/api/v1/uploads/direct', {
          method: 'POST',
          headers: caller.headers,
          body: JSON.stringify({ filename: 'sample.txt', totalSize: 16 }),
        })
      );
      expect(directRes.status).toBe(200);
      const directJson = (await directRes.json()) as { success?: boolean; key?: string; storageKey?: string; parts?: unknown[] };
      expect(directJson.success).toBe(true);
      expect(directJson.storageKey).toBe(directJson.key);
      expect(Array.isArray(directJson.parts)).toBe(true);

      const actionRes = await uploadsPost(
        new NextRequest('http://localhost/api/v1/uploads?action=initiate', {
          method: 'POST',
          headers: caller.headers,
          body: JSON.stringify({ filename: 'sample2.txt', totalSize: 16 }),
        }),
        { params: Promise.resolve({ id: undefined }) }
      );
      expect(actionRes.status).toBe(200);
      const actionJson = (await actionRes.json()) as {
        success?: boolean;
        key?: string;
        storageKey?: string;
        parts?: unknown[];
        presignedUrls?: unknown[];
      };
      expect(actionJson.success).toBe(true);
      expect(actionJson.storageKey).toBe(actionJson.key);
      expect(Array.isArray(actionJson.parts)).toBe(true);
      expect(Array.isArray(actionJson.presignedUrls)).toBe(true);
    });

    it('returns quotaRollback on DELETE /api/v1/jobs/{id}', async () => {
      const caller = await makeCaller('p103-cancel', ['convert:write']);
      const job = await conversionQueue.add('convert', {
        jobId: 'job_p103_cancel',
        userId: caller.user.id,
        sourceFormat: 'txt',
        targetFormat: 'pdf',
        originalFilename: 'a.txt',
        fileSize: 10,
        options: {},
      });

      const cancelRes = await cancelOrDeleteV1Job(
        new NextRequest(`http://localhost/api/v1/jobs/${job.id}`, {
          method: 'DELETE',
          headers: caller.authHeaders,
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(cancelRes.status).toBe(200);
      const cancelled = (await cancelRes.json()) as { cancelled: boolean; quotaRollback: boolean };
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.quotaRollback).toBe(true);

      const delRes = await cancelOrDeleteV1Job(
        new NextRequest(`http://localhost/api/v1/jobs/${job.id}`, {
          method: 'DELETE',
          headers: caller.authHeaders,
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(delRes.status).toBe(200);
      const deleted = (await delRes.json()) as { deleted: boolean; quotaRollback: boolean };
      expect(deleted.deleted).toBe(true);
      expect(deleted.quotaRollback).toBe(false);
    });

    it('attaches RateLimit headers to dashboard API key routes and structured code/invalidParams to v1 validation errors', async () => {
      const caller = await makeCaller('p104');

      const keysRes = await listKeys(new NextRequest('http://localhost/api/keys', { headers: caller.authHeaders }));
      expect(keysRes.status).toBe(200);
      expect(keysRes.headers.get('RateLimit-Limit')).toBeTruthy();

      const usageRes = await keyUsage(new NextRequest('http://localhost/api/keys/usage', { headers: caller.authHeaders }));
      expect(usageRes.status).toBe(200);
      expect(usageRes.headers.get('RateLimit-Limit')).toBeTruthy();

      const dlqRes = await listDlq(new NextRequest('http://localhost/api/webhooks/dlq', { headers: caller.authHeaders }));
      expect(dlqRes.status).toBe(200);
      expect(dlqRes.headers.get('RateLimit-Limit')).toBeTruthy();

      const patchBadKey = await patchKey(
        new NextRequest('http://localhost/api/keys/key_missing', {
          method: 'PATCH',
          headers: caller.headers,
          body: JSON.stringify({ name: '' }),
        }),
        { params: Promise.resolve({ id: 'key_missing' }) }
      );
      expect(patchBadKey.status).toBe(400);
      expect(patchBadKey.headers.get('RateLimit-Limit')).toBeTruthy();

      const rotateMissing = await rotateKey(
        new NextRequest('http://localhost/api/keys/key_missing/rotate', {
          method: 'POST',
          headers: caller.headers,
          body: JSON.stringify({ gracePeriodSeconds: 60 }),
        }),
        { params: Promise.resolve({ id: 'key_missing' }) }
      );
      expect(rotateMissing.status).toBe(404);
      expect(rotateMissing.headers.get('RateLimit-Limit')).toBeTruthy();

      const dlqMissing = await getDlqEntry(
        new NextRequest('http://localhost/api/webhooks/dlq/dlq_missing', { headers: caller.authHeaders }),
        { params: Promise.resolve({ id: 'dlq_missing' }) }
      );
      expect(dlqMissing.status).toBe(404);
      expect(dlqMissing.headers.get('RateLimit-Limit')).toBeTruthy();

      const dlqDeleteMissing = await deleteDlqEntry(
        new NextRequest('http://localhost/api/webhooks/dlq/dlq_missing', {
          method: 'DELETE',
          headers: caller.authHeaders,
        }),
        { params: Promise.resolve({ id: 'dlq_missing' }) }
      );
      expect(dlqDeleteMissing.status).toBe(404);
      expect(dlqDeleteMissing.headers.get('RateLimit-Limit')).toBeTruthy();

      const dlqReplayMissing = await replayDlqEntry(
        new NextRequest('http://localhost/api/webhooks/dlq/dlq_missing/replay', {
          method: 'POST',
          headers: caller.authHeaders,
        }),
        { params: Promise.resolve({ id: 'dlq_missing' }) }
      );
      expect(dlqReplayMissing.status).toBe(404);
      expect(dlqReplayMissing.headers.get('RateLimit-Limit')).toBeTruthy();

      const fileDeleteMissing = await deleteAccountFileRoute(
        new NextRequest('http://localhost/api/account/files/file_missing', {
          method: 'DELETE',
          headers: caller.authHeaders,
        }),
        { params: Promise.resolve({ id: 'file_missing' }) }
      );
      expect(fileDeleteMissing.status).toBe(404);
      expect(fileDeleteMissing.headers.get('RateLimit-Limit')).toBeTruthy();

      const form = new FormData();
      form.append('targetFormat', 'png');
      const convertRes = await v1Convert(
        new NextRequest('http://localhost/api/v1/convert', {
          method: 'POST',
          headers: caller.authHeaders,
          body: form,
        })
      );
      expect(convertRes.status).toBe(400);
      const convertBody = (await convertRes.json()) as { code?: string; invalidParams?: Array<{ name: string }> };
      expect(convertBody.code).toBe('malformed_input');
      expect(convertBody.invalidParams?.[0]?.name).toBe('file');

      const credRes = await createStorageCredential(
        new NextRequest('http://localhost/api/v1/storage/credentials', {
          method: 'POST',
          headers: caller.headers,
          body: JSON.stringify({ providerType: 's3', credentials: { type: 's3' }, ttlSeconds: 10 }),
        })
      );
      expect(credRes.status).toBe(400);
      const credBody = (await credRes.json()) as { code?: string; invalidParams?: Array<{ name: string }> };
      expect(credBody.code).toBe('invalid_ttl');
      expect(credBody.invalidParams?.[0]?.name).toBe('ttlSeconds');

      const directBad = await directUploadInit(
        new NextRequest('http://localhost/api/v1/uploads/direct', {
          method: 'POST',
          headers: caller.headers,
          body: JSON.stringify({ filename: 'a.txt', totalSize: 0 }),
        })
      );
      expect(directBad.status).toBe(400);
      const directBadBody = (await directBad.json()) as { code?: string; invalidParams?: Array<{ name: string }> };
      expect(directBadBody.code).toBe('invalid_total_size');
      expect(directBadBody.invalidParams?.[0]?.name).toBe('totalSize');
    });
  });

  describe('P1-05: webhook whsec_ signing documentation', () => {
    it('documents whsec_ secret handling in OpenAPI webhook headers and matches SDK verification', async () => {
      const spec = buildPublicOpenApiDocument() as {
        webhooks: Record<string, { post: { parameters: Array<{ name: string; description: string }> } }>;
      };
      const sigHeader = spec.webhooks['job.completed'].post.parameters.find((p) => p.name === 'Webhook-Signature');
      expect(sigHeader?.name).toBe('Webhook-Signature');
      expect(sigHeader?.description.includes('whsec_')).toBe(true);
      expect(sigHeader?.description.includes('base64-decoded')).toBe(true);

      const { generateWebhookSecret } = await import('../src/lib/api-keys/webhook-secret-store');
      const secret = generateWebhookSecret();
      expect(secret).toMatch(/^whsec_[a-f0-9]{64}$/);
      const now = Math.floor(Date.now() / 1000);
      const body = '{"event":"job.completed"}';
      const { WebhookDispatcher } = await import('../src/lib/api-keys/webhook-dispatcher');
      const sig = WebhookDispatcher.signStandardPayload('msg_p105', now, body, secret);
      const verified = await FileFairyClient.verifyWebhookSignature(body, sig, now, secret, { deliveryId: 'msg_p105' });
      expect(verified).toBe(true);
    });
  });

  describe('P1-06: TypeScript & Python SDK TUS offset validation and retry routing', () => {
    it('rejects stalled, regressive, overflow, and non-numeric TUS Upload-Offset in TS SDK', async () => {
      for (const badOffset of ['0', '999', 'not-a-number']) {
        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
          if (method === 'POST') {
            return new Response(null, {
              status: 201,
              headers: { Location: '/api/v1/uploads/tus_1', 'Tus-Resumable': '1.0.0' },
            });
          }
          return new Response(null, {
            status: 204,
            headers: { 'Upload-Offset': badOffset, 'Tus-Resumable': '1.0.0' },
          });
        });

        const client = new FileFairyClient({
          apiKey: 'ec_live_test_key',
          baseUrl: 'https://api.example.test',
          fetch: fetchMock as unknown as typeof fetch,
        });

        await expect(client.uploadTus(new Blob(['hello world']), { chunkSize: 5 })).rejects.toThrow(
          /Invalid TUS Upload-Offset/
        );
      }
    });

    it('retries transient 503 on TUS PATCH, waitForJobServer, download, inspectArchive, listCredentials, and deletePreset in TS SDK', async () => {
      const seenCalls = new Map<string, number>();
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        const key = `${method} ${new URL(url).pathname}`;
        const count = (seenCalls.get(key) ?? 0) + 1;
        seenCalls.set(key, count);

        if (count === 1 && method !== 'POST') {
          return new Response(JSON.stringify({ detail: 'retry me' }), { status: 503 });
        }
        if (key === 'POST /api/v1/archives/inspect' && count === 1) {
          return new Response(JSON.stringify({ detail: 'retry me' }), { status: 503 });
        }
        if (key === 'POST /api/v1/uploads') {
          return new Response(null, { status: 201, headers: { Location: '/api/v1/uploads/tus_retry/' } });
        }
        if (key === 'PATCH /api/v1/uploads/tus_retry/') {
          return new Response(null, {
            status: 204,
            headers: { 'Upload-Offset': '5', 'EasyConvert-Storage-Key': 'uploads/u/tus_retry' },
          });
        }
        if (key === 'DELETE /api/v1/jobs/job_1') {
          return new Response(JSON.stringify({ jobId: 'job_1', status: 'cancelled', quotaRollback: true }), { status: 200 });
        }
        if (key === 'POST /api/v1/uploads/direct') {
          return new Response(
            JSON.stringify({
              success: true,
              uploadId: 'up_1',
              key: 'uploads/u/part.bin',
              storageKey: 'uploads/u/part.bin',
              partSize: 5 * 1024 * 1024,
              totalParts: 1,
              parts: [{ partNumber: 1, uploadUrl: '/api/v1/uploads/direct/part?uploadId=up_1&partNumber=1' }],
            }),
            { status: 200 }
          );
        }
        if (key === 'PUT /api/v1/uploads/direct/part') {
          return new Response(null, { status: 200, headers: { ETag: '"etag-1"' } });
        }
        if (key === 'POST /api/v1/uploads/direct/complete') {
          return new Response(JSON.stringify({ success: true, storageKey: 'uploads/u/part.bin' }), { status: 200 });
        }
        if (key === 'GET /api/v1/jobs/job_1/wait') {
          return new Response(JSON.stringify({ jobId: 'job_1', status: 'completed' }), { status: 200 });
        }
        if (key === 'GET /api/storage/file/k1') {
          return new Response('bytes', { status: 200 });
        }
        if (key === 'POST /api/v1/archives/inspect') {
          return new Response(JSON.stringify({ format: 'zip', entries: [] }), { status: 200 });
        }
        if (key === 'GET /api/v1/storage/credentials') {
          return new Response(JSON.stringify({ credentials: [] }), { status: 200 });
        }
        if (key === 'DELETE /api/v1/presets/pre_1') {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      });

      const client = new FileFairyClient({
        apiKey: 'ec_live_test_key',
        baseUrl: 'https://api.example.test',
        fetch: fetchMock as unknown as typeof fetch,
        maxRetries: 2,
        retryBaseDelayMs: 0,
      });

      const tus = await client.uploadTus(new Blob(['hello']), { chunkSize: 5 });
      expect(tus.uploadId).toBe('tus_retry');
      expect(tus.storageKey).toBe('uploads/u/tus_retry');
      expect((await client.cancelJob('job_1')).status).toBe('cancelled');
      expect((await client.uploadMultipart(new Blob(['hello']), { filename: 'part.bin' })).storageKey).toBe(
        'uploads/u/part.bin'
      );
      expect((await client.waitForJobServer('job_1')).status).toBe('completed');
      expect(new TextDecoder().decode(await client.download('/api/storage/file/k1'))).toBe('bytes');
      expect((await client.inspectArchive({ storageKey: 'uploads/u/a.zip' })).format).toBe('zip');
      expect((await client.listCredentials()).credentials).toEqual([]);
      await client.deletePreset('pre_1');

      expect(seenCalls.get('PATCH /api/v1/uploads/tus_retry/')).toBe(2);
      expect(seenCalls.get('DELETE /api/v1/jobs/job_1')).toBe(2);
      expect(seenCalls.get('PUT /api/v1/uploads/direct/part')).toBe(2);
      expect(seenCalls.get('GET /api/v1/jobs/job_1/wait')).toBe(2);
      expect(seenCalls.get('GET /api/storage/file/k1')).toBe(2);
      expect(seenCalls.get('POST /api/v1/archives/inspect')).toBe(2);
      expect(seenCalls.get('GET /api/v1/storage/credentials')).toBe(2);
      expect(seenCalls.get('DELETE /api/v1/presets/pre_1')).toBe(2);
    });

    it('enforces TUS Upload-Offset progression and max_retries in Python SDK', () => {
      const { binDir } = resolvePythonGeneratorVenv(ROOT_DIR);
      const python = path.join(binDir, 'python');
      if (!fs.existsSync(python)) return;

      const script = `
import sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT_DIR, 'sdk', 'python'))})
import httpx2
from filefairy import FileFairyClient

# 1. Stalled / invalid TUS offset must raise ValueError
for bad_offset in ("0", "999", "not-a-num"):
    def bad_handler(req: httpx2.Request, off=bad_offset) -> httpx2.Response:
        if req.method == "POST":
            return httpx2.Response(201, headers={"Location": "/api/v1/uploads/tus_bad"})
        return httpx2.Response(204, headers={"Upload-Offset": off})
    c = FileFairyClient("ec_live_test", base_url="https://api.example.test", max_retries=0)
    c.generated.set_httpx_client(httpx2.Client(base_url="https://api.example.test", transport=httpx2.MockTransport(bad_handler)))
    try:
        c.upload_tus(b"hello world", chunk_size=5)
        raise AssertionError(f"expected ValueError for offset {bad_offset}")
    except ValueError:
        pass

# 2. Retry transient 503 on TUS PATCH, wait_for_job_server, download, list_credentials, delete_preset
counts = {}
def retry_handler(req: httpx2.Request) -> httpx2.Response:
    key = f"{req.method} {req.url.path}"
    counts[key] = counts.get(key, 0) + 1
    if counts[key] == 1 and key != "POST /api/v1/uploads":
        return httpx2.Response(503, json={"detail": "transient"})
    if key == "POST /api/v1/uploads":
        return httpx2.Response(201, headers={"Location": "/api/v1/uploads/tus_ok"})
    if key == "PATCH /api/v1/uploads/tus_ok":
        return httpx2.Response(204, headers={"Upload-Offset": "5", "EasyConvert-Storage-Key": "uploads/u/tus_ok"})
    if key == "GET /api/v1/jobs/j1":
        return httpx2.Response(200, json={"jobId": "j1", "status": "completed"})
    if key == "GET /api/v1/jobs":
        return httpx2.Response(200, json={"success": True, "jobs": [], "total": 0, "nextCursor": None})
    if key == "DELETE /api/v1/jobs/j1":
        return httpx2.Response(200, json={"jobId": "j1", "status": "cancelled"})
    if key == "GET /api/v1/jobs/j1/wait":
        return httpx2.Response(200, json={"jobId": "j1", "status": "completed"})
    if key == "GET /api/storage/file/k1":
        return httpx2.Response(200, content=b"ok-bytes")
    if key == "GET /api/v1/storage/credentials":
        return httpx2.Response(200, json={"credentials": []})
    if key == "DELETE /api/v1/presets/p1":
        return httpx2.Response(204)
    return httpx2.Response(404)

c2 = FileFairyClient("ec_live_test", base_url="https://api.example.test", max_retries=2, retry_base_delay=0.0)
c2.generated.set_httpx_client(httpx2.Client(base_url="https://api.example.test", transport=httpx2.MockTransport(retry_handler)))
assert c2.upload_tus(b"hello", chunk_size=5)["storageKey"] == "uploads/u/tus_ok"
assert c2.get_job("j1").job_id == "j1"
assert c2.list_jobs().total == 0
assert c2.cancel_job("j1").status == "cancelled"
assert c2.wait_for_job_server("j1")["status"] == "completed"
assert c2.download("/api/storage/file/k1") == b"ok-bytes"
assert c2.list_credentials()["credentials"] == []
c2.delete_preset("p1")
for k in ("PATCH /api/v1/uploads/tus_ok", "GET /api/v1/jobs/j1", "GET /api/v1/jobs", "DELETE /api/v1/jobs/j1", "GET /api/v1/jobs/j1/wait", "GET /api/storage/file/k1", "GET /api/v1/storage/credentials", "DELETE /api/v1/presets/p1"):
    assert counts[k] == 2, f"expected 2 attempts for {k}, got {counts.get(k)}"

# 3. download_stream must NOT retry or duplicate chunks after a mid-stream TransportError
stream_attempts = 0
class BrokenMidStream(httpx2.SyncByteStream):
    def __iter__(self):
        yield b"part1234"
        raise httpx2.ReadError("mid-stream disconnect")
def broken_stream_handler(req: httpx2.Request) -> httpx2.Response:
    global stream_attempts
    stream_attempts += 1
    return httpx2.Response(200, stream=BrokenMidStream())
c3 = FileFairyClient("ec_live_test", base_url="https://api.example.test", max_retries=2, retry_base_delay=0.0)
c3.generated.set_httpx_client(httpx2.Client(base_url="https://api.example.test", transport=httpx2.MockTransport(broken_stream_handler)))
received = []
try:
    for chunk in c3.download_stream("/api/storage/file/k2", chunk_size=4):
        received.append(chunk)
    raise AssertionError("expected ReadError on mid-stream disconnect")
except httpx2.ReadError:
    pass
assert stream_attempts == 1, f"download_stream must not retry after yielding bytes, got {stream_attempts} attempts"
assert received == [b"part", b"1234"], f"unexpected chunks: {received}"
print("PY_OK")
`;
      const out = execFileSync(python, ['-I', '-c', script], { encoding: 'utf8' });
      expect(out.trim()).toBe('PY_OK');
    });
  });

  describe('P1-07, P1-08, P1-09, P1-10: internal DX scripts, shared smell rules, client fetch, local startup', () => {
    it('shares SMELL_RULES cleanly between smell-rules.mjs and guard-code-smells.ts', () => {
      expect(GUARD_SMELL_RULES).toEqual(SMELL_RULES);
      expect('ADVISORY_SMELL_RULES' in smellRulesModule).toBe(false);
      expect('ADVISORY_SMELL_RULES' in guardCodeSmellsModule).toBe(false);
      expect('max-lines' in SMELL_RULES).toBe(false);
      expect('max-lines-per-function' in SMELL_RULES).toBe(false);
      const warnings = asWarningRules(SMELL_RULES) as Record<string, unknown>;
      expect(warnings.complexity).toEqual(['warn', 30]);
      expect(warnings['no-nested-ternary']).toBe('warn');
      expect('max-lines' in warnings).toBe(false);
      expect('max-lines-per-function' in warnings).toBe(false);
    });

    it('verifies worktree-setup.sh checks all manifest bundles and ci-setup-isolated-check.sh has shasum fallback', () => {
      const worktreePath = path.join(ROOT_DIR, 'scripts', 'worktree-setup.sh');
      const isolatedPath = path.join(ROOT_DIR, 'scripts', 'ci-setup-isolated-check.sh');
      const worktreeScript = fs.readFileSync(worktreePath, 'utf8');
      expect(worktreeScript.includes('BUNDLE_MANIFEST')).toBe(true);
      expect(worktreeScript.includes('dist/ocr-layout-onnx-child.js')).toBe(true);
      expect(worktreeScript.includes('dist/worker.js')).toBe(true);

      const allBundles = Object.values(BUNDLE_MANIFEST).map((spec) => spec.outfile);
      expect(allBundles.length).toBeGreaterThanOrEqual(18);
      // Guard: fallback bundle list inside worktree-setup.sh must stay in sync with every entry in BUNDLE_MANIFEST.
      for (const bundle of allBundles) {
        expect(worktreeScript, `worktree-setup.sh fallback missing ${bundle}`).toContain(`"${bundle}"`);
      }

      const isolatedScript = fs.readFileSync(isolatedPath, 'utf8');
      expect(isolatedScript.includes('shasum -a 256')).toBe(true);

      const syntaxOut = execFileSync('bash', ['-n', worktreePath], { encoding: 'utf8' });
      expect(syntaxOut).toBe('');
      // Root checkout may not have built dist/ yet (e.g. clean CI tests job), so verify node_modules check only there.
      const skipBundlesOut = execFileSync('bash', [worktreePath, '--check', '--skip-bundles'], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
      });
      expect(skipBundlesOut).toMatch(/node_modules/);

      // Hermetically test full --check against ALL BUNDLE_MANIFEST entries in a temp git repo so CI does not depend on prebuilt dist/.
      const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-setup-manifest-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: tempRepo });
        fs.copyFileSync(path.join(ROOT_DIR, 'package-lock.json'), path.join(tempRepo, 'package-lock.json'));
        fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(tempRepo, 'node_modules'));
        fs.mkdirSync(path.join(tempRepo, 'scripts'), { recursive: true });
        fs.copyFileSync(path.join(ROOT_DIR, 'scripts', 'build-bundles.mjs'), path.join(tempRepo, 'scripts', 'build-bundles.mjs'));
        fs.mkdirSync(path.join(tempRepo, 'dist'), { recursive: true });

        // Having only web bundles (missing worker/admin bundles) must fail --check.
        const webBundles = Object.values(BUNDLE_MANIFEST)
          .filter((spec) => spec.groups.includes('web'))
          .map((spec) => spec.outfile);
        for (const bundle of webBundles) {
          fs.writeFileSync(path.join(tempRepo, bundle), '// bundle\n');
        }
        let webOnlyErr: Error | undefined;
        try {
          execFileSync('bash', [worktreePath, '--check'], {
            cwd: tempRepo,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          webOnlyErr = err as Error;
        }
        expect(webOnlyErr).toBeDefined();
        expect(String((webOnlyErr as { stderr?: string }).stderr ?? webOnlyErr?.message)).toMatch(/dist\/ worker bundles are missing/);

        for (const bundle of allBundles.slice(0, -1)) {
          fs.writeFileSync(path.join(tempRepo, bundle), '// bundle\n');
        }
        let partialErr: Error | undefined;
        try {
          execFileSync('bash', [worktreePath, '--check'], {
            cwd: tempRepo,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          partialErr = err as Error;
        }
        expect(partialErr).toBeDefined();
        expect(String((partialErr as { stderr?: string }).stderr ?? partialErr?.message)).toMatch(/dist\/ worker bundles are missing/);

        fs.writeFileSync(path.join(tempRepo, allBundles[allBundles.length - 1]), '// bundle\n');
        const checkOut = execFileSync('bash', [worktreePath, '--check'], { cwd: tempRepo, encoding: 'utf8' });
        expect(checkOut.includes(`${allBundles.length} verified`)).toBe(true);
      } finally {
        fs.rmSync(tempRepo, { recursive: true, force: true });
      }
    });

    it('provides AbortError-aware fetchJsonSafe and reportClientFetchError helpers', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const abortErr = new DOMException('Aborted', 'AbortError');
      expect(isAbortError(abortErr)).toBe(true);
      expect(reportClientFetchError('Ignored abort', abortErr)).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();

      expect(reportClientFetchError('Network failure', new Error('boom'))).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      vi.stubGlobal('fetch', vi.fn(async () => new Response('not-json', { status: 502 })));
      const res = await fetchJsonSafe('/api/test');
      expect(res).toEqual({ ok: false, status: 502, data: null });
      vi.unstubAllGlobals();
    });

    it('logs local in-memory mode in verifyWebConfiguration when Redis is unset in development', () => {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('REDIS_URL', '');
      vi.stubEnv('REDIS_HOST', '');
      vi.stubEnv('REDIS_MODE', '');
      const infoSpy = spyOnServerLog('info');
      verifyWebConfiguration();
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('REDIS_HOST=127.0.0.1'));
    });

    it('loads .env.local in every operator CLI script', () => {
      const cliScripts = [
        'scripts/erase-account.ts',
        'scripts/backfill-dlq-index.ts',
        'scripts/set-account-tier.ts',
        'scripts/confirm-account-email.ts',
        'scripts/grant-test-credits.ts',
        'scripts/set-account-suspension.ts',
        'scripts/cancel-job.ts',
        'scripts/count-accounts.ts',
        'scripts/grant-event-credits.ts',
      ];
      for (const relPath of cliScripts) {
        const firstLine = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8').split('\n')[0]?.trim();
        expect(firstLine, relPath).toBe("import '../src/lib/config/load-local-env';");
      }
    });
  });

  describe('P1-11: paginated account file history', () => {
    it('paginates GET /api/account/files with limit/offset/hasMore and rejects invalid pagination params', async () => {
      const caller = await makeCaller('p111-files', ['storage:download']);
      for (let i = 0; i < 5; i++) {
        await redisKeyStore.recordUserFile({
          userId: caller.user.id,
          fileName: `doc-${i}.pdf`,
          fromFormat: 'docx',
          toFormat: 'pdf',
          size: 100 + i,
          downloadUrl: `/api/storage/file/results%2Fdoc-${i}.pdf`,
          storageKey: `results/doc-${i}.pdf`,
        });
        await new Promise((r) => setTimeout(r, 2));
      }

      const page1Res = await listAccountFilesRoute(
        new NextRequest('http://localhost/api/account/files?limit=2&offset=0', { headers: caller.authHeaders })
      );
      expect(page1Res.status).toBe(200);
      expect(page1Res.headers.get('RateLimit-Limit')).toBeTruthy();
      const page1 = (await page1Res.json()) as {
        files: Array<{ fileName: string }>;
        limit: number;
        offset: number;
        hasMore: boolean;
      };
      expect(page1.files).toHaveLength(2);
      expect(page1.limit).toBe(2);
      expect(page1.offset).toBe(0);
      expect(page1.hasMore).toBe(true);
      expect(page1.files[0].fileName).toBe('doc-4.pdf');

      const page3Res = await listAccountFilesRoute(
        new NextRequest('http://localhost/api/account/files?limit=2&offset=4', { headers: caller.authHeaders })
      );
      expect(page3Res.status).toBe(200);
      const page3 = (await page3Res.json()) as { files: Array<{ fileName: string }>; hasMore: boolean };
      expect(page3.files).toHaveLength(1);
      expect(page3.hasMore).toBe(false);

      const badLimit = await listAccountFilesRoute(
        new NextRequest('http://localhost/api/account/files?limit=abc', { headers: caller.authHeaders })
      );
      expect(badLimit.status).toBe(400);
    });

    it('backfills deleted retention entries so hasMore is accurate and next page has no duplicates', async () => {
      const caller = await makeCaller('p111-deleted-gap', ['storage:download']);
      for (let i = 1; i <= 5; i++) {
        await redisKeyStore.recordUserFile({
          userId: caller.user.id,
          fileName: `f-${i}.pdf`,
          fromFormat: 'docx',
          toFormat: 'pdf',
          size: 100 + i,
          downloadUrl: `/api/storage/file/results%2Ff-${i}.pdf`,
          storageKey: `results/f-${i}.pdf`,
        });
        await new Promise((r) => setTimeout(r, 2));
      }

      // Simulate f-4.pdf already deleted by retention while f-5, f-3, f-2, f-1 remain available
      vi.spyOn(retentionService, 'resultAvailabilities').mockImplementation(async (keys) =>
        keys.map((key) => (key === 'results/f-4.pdf' ? { state: 'deleted' as const, reason: 'capacity' as const } : undefined))
      );

      const page1Res = await listAccountFilesRoute(
        new NextRequest('http://localhost/api/account/files?limit=2&offset=0', { headers: caller.authHeaders })
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as { files: Array<{ fileName: string }>; hasMore: boolean };
      expect(page1.files.map((f) => f.fileName)).toEqual(['f-5.pdf', 'f-3.pdf']);
      expect(page1.hasMore).toBe(true);

      const page2Res = await listAccountFilesRoute(
        new NextRequest('http://localhost/api/account/files?limit=2&offset=2', { headers: caller.authHeaders })
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as { files: Array<{ fileName: string }>; hasMore: boolean };
      expect(page2.files.map((f) => f.fileName)).toEqual(['f-2.pdf', 'f-1.pdf']);
      expect(page2.hasMore).toBe(false);
    });
  });

  describe('P1-12: concurrent allocatedBytesUnder and batched excluded-directory rescanning', () => {
    it('measures allocatedBytesUnder accurately across nested files and batches excluded rescans inside diskUsageProbe', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p112-cap-'));
      try {
        const excludedDir = path.join(root, '.parts');
        const nested = path.join(excludedDir, 'up_1');
        fs.mkdirSync(nested, { recursive: true });
        for (let i = 0; i < 40; i++) {
          fs.writeFileSync(path.join(nested, `part-${i}.bin`), Buffer.alloc(4096, i));
        }

        const measured = await allocatedBytesUnder(excludedDir);
        expect(measured).toBeGreaterThanOrEqual(40 * 4096);

        const readdirSpy = vi.spyOn(fs.promises, 'readdir');
        let freeBlocks = 10; // starts at 90% used before excluding
        vi.spyOn(fs.promises, 'statfs').mockImplementation(
          async () => ({ blocks: 1000, bfree: freeBlocks, bavail: freeBlocks, bsize: 1024 * 1024 }) as unknown as fs.StatsFs
        );

        const probe = diskUsageProbe([root], [excludedDir], {
          excludedRescanEvery: 4,
          excludedRescanNearPercent: 82,
        });

        await probe(); // call 1: scans excludedDir fresh
        expect(readdirSpy).toHaveBeenCalledTimes(1);

        await probe(); // call 2: reuses excludedDir snapshot (usage still ~99% > 82%)
        await probe(); // call 3: reuses excludedDir snapshot
        expect(readdirSpy).toHaveBeenCalledTimes(1);

        // Now simulate disk dropping near lowPercent (freeBlocks = 200 -> ~80% <= 82%): forces fresh excluded rescan!
        freeBlocks = 200;
        await probe();
        expect(readdirSpy).toHaveBeenCalledTimes(2);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
