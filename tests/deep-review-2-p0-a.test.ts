import crypto from 'node:crypto';
import http from 'node:http';
import type Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as postV1Jobs } from '../src/app/api/v1/jobs/route';
import { POST as postV1Convert } from '../src/app/api/v1/convert/route';
import { POST as postConvert } from '../src/app/api/convert/route';
import { GET as waitV1Job } from '../src/app/api/v1/jobs/[id]/wait/route';
import { GET as getFullOpenApiJson } from '../src/app/api/openapi.json/route';
import { GET as getPublicOpenApiJson } from '../src/app/api/v1/openapi.json/route';
import { POST as postMultipart } from '../src/app/api/storage/multipart/route';
import { runCli } from '../sdk/cli/src/cli.mjs';
import { normalizeOpenApiForSdk } from '../scripts/lib/sdk-openapi';
import { buildOpenApiDocument, buildPublicOpenApiDocument } from '../src/lib/api/openapi';
import {
  V1_CORS_ALLOW_HEADERS,
  V1_CORS_EXPOSE_HEADERS,
  applyV1CorsHeaders,
  createV1PreflightResponse,
} from '../src/lib/api/v1-cors';
import { ConfigurationError, readConfigVar } from '../src/lib/config';
import { getAnonymousBurstLimit, reserveConversionUnit } from '../src/lib/api-keys/guard';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import {
  DEFAULT_CHARGE_HISTORY_LIMIT,
  MemoryReservationLedger,
  RedisReservationLedger,
  reservationIdOf,
} from '../src/lib/api-keys/reservation-ledger';
import {
  ACTIVE_PROMO_FIELD,
  EXTEND_QUOTA_LUA_SCRIPT,
  MAX_CHARGE_LOG_ENTRIES,
  MAX_RECLAIM_BATCH,
  MAX_RECLAIM_EXTRA_ROUNDS,
  PHOLDS_TOTAL_FIELD,
  RESERVE_QUOTA_LUA_SCRIPT,
  REVOKE_PACKAGE_LUA_SCRIPT,
  SETTLE_TO_QUOTA_LUA_SCRIPT,
} from '../src/lib/api-keys/quota-lua-scripts';
import { getAnonymousDailyLimit } from '../src/lib/plan-limits';
import { createConfiguredRedisClient, resolveRedisPort } from '../src/lib/redis/client-factory';
import { ClientIpConfigError } from '../src/lib/security/client-ip';
import { StorageConfigError } from '../src/lib/storage/errors';
import { resolveStorageConfig } from '../src/lib/storage/storage-config';
import { forgetUploadParts, receivePart, type PartStore } from '../src/lib/storage/part-admission';
import { userStore } from '../src/lib/auth/user-store';
import { subscriptionStore } from '../src/lib/billing/subscription-store';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { graphScheduler, RedisGraphScheduler } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { pollAuthorizedJobStatus, readAuthorizedJobStatus } from '../src/lib/api/job-status-view';
import { resolveJobPreset } from '../src/lib/presets/resolve-preset';
import { presetStore } from '../src/lib/presets/preset-store';

async function createAuthedApiKey(tag: string) {
  const user = await userStore.createUser({
    name: `P0-A ${tag}`,
    email: `p0a_${tag}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}@easyconvert.local`,
    tier: 'free',
    emailVerified: true,
  });
  const created = await redisKeyStore.generateApiKey(user.id, `key-${tag}`, { scopes: ['convert:read', 'convert:write'] });
  return { user, secretKey: created.secretKey };
}

describe('Deep Review 2 — P0-01..P0-09 fixes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('P0-01: top-level sourceUrl in POST /api/v1/jobs', () => {
    it('accepts top-level sourceUrl JSON payload and normalizes it into an import.url -> convert graph', async () => {
      const { user, secretKey } = await createAuthedApiKey('source-url');
      const res = await postV1Jobs(
        new NextRequest('http://localhost:3000/api/v1/jobs', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sourceUrl: 'https://example.com/report.md',
            targetFormat: 'html',
          }),
        })
      );
      const body = (await res.json()) as { jobId?: string; status?: string; sourceFormat?: string; targetFormat?: string };
      expect(res.status, JSON.stringify(body)).toBe(202);
      expect(body.jobId).toBeTruthy();
      expect(body.sourceFormat).toBe('md');
      expect(body.targetFormat).toBe('html');

      const graphState = await graphScheduler.getGraphState(body.jobId!);
      expect(graphState).toBeDefined();
      expect(graphState?.ownerUserId).toBe(user.id);
      const ops = Object.values(graphState!.graph.nodes).map((n) => n.op);
      expect(ops).toContain('import.url');
      expect(ops).toContain('convert');
    });

    it('supports extensionless sourceUrl when explicit sourceFormat is supplied', async () => {
      const { secretKey } = await createAuthedApiKey('source-url-extless');
      const res = await postV1Jobs(
        new NextRequest('http://localhost:3000/api/v1/jobs', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sourceUrl: 'https://example.com/download?id=42',
            sourceFormat: 'md',
            targetFormat: 'html',
          }),
        })
      );
      const body = (await res.json()) as { jobId?: string; sourceFormat?: string; targetFormat?: string };
      expect(res.status, JSON.stringify(body)).toBe(202);
      expect(body.sourceFormat).toBe('md');
      expect(body.targetFormat).toBe('html');
    });

    it('rejects non-HTTP(S) sourceUrl schemes, missing targetFormat, and conflicting inputs', async () => {
      const { secretKey } = await createAuthedApiKey('source-url-edge');
      const post = (payload: Record<string, unknown>) =>
        postV1Jobs(
          new NextRequest('http://localhost:3000/api/v1/jobs', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${secretKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          })
        );

      const badScheme = await post({ sourceUrl: 'ftp://example.com/a.md', targetFormat: 'html' });
      expect(badScheme.status).toBe(400);

      const fileScheme = await post({ sourceUrl: 'file:///etc/passwd', targetFormat: 'html' });
      expect(fileScheme.status).toBe(400);

      const missingTarget = await post({ sourceUrl: 'https://example.com/a.md' });
      expect(missingTarget.status).toBe(400);

      const conflictInput = await post({
        sourceUrl: 'https://example.com/a.md',
        inputBufferBase64: Buffer.from('# hi').toString('base64'),
        targetFormat: 'html',
      });
      expect(conflictInput.status).toBe(400);

      const conflictGraph = await post({
        sourceUrl: 'https://example.com/a.md',
        targetFormat: 'html',
        graph: {
          nodes: {
            a: { op: 'import.url', url: 'https://example.com/a.md' },
            b: { op: 'convert', input: 'a', targetFormat: 'html' },
            c: { op: 'export.internal', input: 'b' },
          },
        },
      });
      expect(conflictGraph.status).toBe(422);
    });

    it('binds sourceUrl cleanly into a tasks preset without explicit import', async () => {
      const { user } = await createAuthedApiKey('source-url-preset');
      const created = await presetStore.create(user.id, {
        name: 'md-to-html',
        kind: 'tasks',
        tasks: {
          convert: { operation: 'convert', input: 'import', output_format: 'html' },
        },
      });
      const resolved = await resolveJobPreset({
        presetId: created.id,
        userId: user.id,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        sourceUrl: 'https://example.com/doc.md',
        storageKey: undefined,
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec: undefined,
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      expect(resolved.namedTasks?.import).toEqual({ operation: 'import/url', url: 'https://example.com/doc.md' });
    });
  });

  describe('P0-02: CLI handles 204 No Content on DELETE without JSON parse crash', () => {
    let server: http.Server | undefined;

    afterEach(async () => {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = undefined;
      }
    });

    it('exits 0 and prints structured JSON for 204 responses on presets, watched-sources, and storage-credentials delete', async () => {
      const seenPaths: string[] = [];
      server = http.createServer((req, res) => {
        seenPaths.push(`${req.method} ${req.url}`);
        res.writeHead(204);
        res.end();
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${port}`;

      for (const cmd of [
        ['presets', 'delete', 'prs_123'],
        ['watched-sources', 'delete', 'ws_456'],
        ['storage-credentials', 'delete', 'cred_789'],
      ]) {
        let out = '';
        let err = '';
        const code = await runCli([...cmd, '--api-key', 'ec_live_testkey', '--base-url', baseUrl], {
          stdout: (s: string) => {
            out += s;
          },
          stderr: (s: string) => {
            err += s;
          },
          env: {},
        });
        expect(code, `cmd=${cmd.join(' ')} stderr=${err}`).toBe(0);
        expect(err).toBe('');
        expect(JSON.parse(out)).toEqual({ success: true, deleted: true });
      }
      expect(seenPaths).toEqual([
        'DELETE /api/v1/presets/prs_123',
        'DELETE /api/v1/watched-sources/ws_456',
        'DELETE /api/v1/storage/credentials/cred_789',
      ]);
    });
  });

  describe('P0-03: live /api/openapi.json and /api/v1/openapi.json are self-contained and normalized', () => {
    it('serves normalized full /api/openapi.json (zero easyconvert.local/$id, hoisted enums, no header const, retains x-internal)', async () => {
      const res = await getFullOpenApiJson();
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('easyconvert.local');
      expect(text).not.toContain('"$id"');

      const doc = JSON.parse(text) as {
        paths: Record<string, Record<string, { 'x-internal'?: boolean; parameters?: Array<{ in?: string; schema?: { const?: unknown } }> }>>;
        components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
      };
      expect(doc.components.schemas.AudioChannels).toBeDefined();
      expect(doc.components.schemas.ChannelsOfAudio).toBeDefined();
      expect(doc.components.schemas.AutocadVersion).toBeDefined();
      expect(Object.keys(doc.paths)).toContain('/api/auth/login');
      expect(doc.paths['/api/auth/login'].post?.['x-internal']).toBe(true);

      const headers = Object.values(doc.paths)
        .flatMap((item) => Object.values(item))
        .flatMap((op) => op.parameters ?? [])
        .filter((p) => p.in === 'header');
      expect(headers.some((h) => h.schema?.const !== undefined)).toBe(false);
    });

    it('serves zero easyconvert.local refs, zero $id, hoisted ConversionOptions enums, no header const, and matches SDK normalization', async () => {
      const res = await getPublicOpenApiJson();
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('easyconvert.local');
      expect(text).not.toContain('"$id"');

      const doc = JSON.parse(text) as {
        paths: Record<string, Record<string, { parameters?: Array<{ in?: string; schema?: { const?: unknown } }> }>>;
        components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
      };
      expect(doc.components.schemas.AudioChannels).toBeDefined();
      expect(doc.components.schemas.ChannelsOfAudio).toBeDefined();
      expect(doc.components.schemas.JobCreateRequest.properties?.sourceUrl).toMatchObject({ type: 'string', format: 'uri' });

      const headers = Object.values(doc.paths)
        .flatMap((item) => Object.values(item))
        .flatMap((op) => op.parameters ?? [])
        .filter((p) => p.in === 'header');
      expect(headers.some((h) => h.schema?.const !== undefined)).toBe(false);

      expect(buildPublicOpenApiDocument()).toEqual(normalizeOpenApiForSdk(buildOpenApiDocument()));
    });
  });

  describe('P0-04: CORS Idempotent-Replayed typo fix and 14 exposed/allowed headers', () => {
    it('exposes Idempotent-Replayed and all 12 missing response headers, and allows Prefer + X-Archive-* headers', () => {
      expect(V1_CORS_EXPOSE_HEADERS).not.toContain('Idempotency-Replayed');
      for (const header of [
        'Idempotent-Replayed',
        'Preference-Applied',
        'X-Conversion-Time-Ms',
        'X-Processing-Time-Ms',
        'X-File-Id',
        'X-Engine',
        'X-Engine-Version',
        'X-Engine-Used',
        'X-Fallback-Reason',
        'X-Conversion-Warnings',
        'X-Dropped-Streams',
        'X-Source-Frames',
        'X-Frame-Used',
        'Tus-Checksum-Algorithm',
      ]) {
        expect(V1_CORS_EXPOSE_HEADERS).toContain(header);
      }

      for (const header of ['Prefer', 'X-Archive-Filename', 'X-Archive-Password']) {
        expect(V1_CORS_ALLOW_HEADERS).toContain(header);
      }

      const preflight = createV1PreflightResponse('/api/v1/archives/inspect');
      expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('X-Archive-Filename');
      expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('X-Archive-Password');

      const resp = applyV1CorsHeaders(new Response('ok'));
      expect(resp.headers.get('Access-Control-Expose-Headers')).toContain('Idempotent-Replayed');
      expect(resp.headers.get('Access-Control-Expose-Headers')).toContain('X-Processing-Time-Ms');
      expect(resp.headers.get('Access-Control-Expose-Headers')).toContain('X-Engine-Version');
    });
  });

  describe('P0-05: fail-closed env parsing via readConfigVar & strict parsers (no silent NaN)', () => {
    it('rejects malformed ANONYMOUS_BURST_* values instead of returning NaN while allowing refillRate=0', () => {
      vi.stubEnv('ANONYMOUS_BURST_CAPACITY', 'abc');
      expect(() => getAnonymousBurstLimit()).toThrow(ClientIpConfigError);

      vi.stubEnv('ANONYMOUS_BURST_CAPACITY', '0');
      expect(() => getAnonymousBurstLimit()).toThrow(ClientIpConfigError);

      vi.stubEnv('ANONYMOUS_BURST_CAPACITY', '5');
      vi.stubEnv('ANONYMOUS_BURST_REFILL_RATE', '0');
      expect(getAnonymousBurstLimit()).toEqual({ capacity: 5, refillRate: 0 });

      vi.stubEnv('ANONYMOUS_BURST_REFILL_RATE', '-1');
      expect(() => getAnonymousBurstLimit()).toThrow(ClientIpConfigError);
    });

    it('rejects malformed ANONYMOUS_DAILY_LIMIT instead of silently falling back', () => {
      vi.stubEnv('ANONYMOUS_DAILY_LIMIT', 'not-a-number');
      expect(() => getAnonymousDailyLimit()).toThrow();

      vi.stubEnv('ANONYMOUS_DAILY_LIMIT', '0');
      expect(() => getAnonymousDailyLimit()).toThrow();

      vi.stubEnv('ANONYMOUS_DAILY_LIMIT', '25');
      expect(getAnonymousDailyLimit()).toBe(25);
    });

    it('validates REDIS_PORT via unified readConfigVar and fails closed on invalid ports', () => {
      expect(resolveRedisPort({})).toBe(6379);
      expect(resolveRedisPort({ REDIS_PORT: '6380' })).toBe(6380);
      expect(() => resolveRedisPort({ REDIS_PORT: 'abc' })).toThrow(ConfigurationError);
      expect(() => resolveRedisPort({ REDIS_PORT: '0' })).toThrow(ConfigurationError);
      expect(() => resolveRedisPort({ REDIS_PORT: '70000' })).toThrow(ConfigurationError);

      vi.stubEnv('REDIS_PORT', '6399');
      expect(readConfigVar('REDIS_PORT')).toBe(6399);
    });

    it('rejects malformed REDIS_TLS in createConfiguredRedisClient instead of silently disabling TLS', () => {
      expect(() =>
        createConfiguredRedisClient({ lazyConnect: true }, { REDIS_HOST: '127.0.0.1', REDIS_TLS: 'yes' })
      ).toThrow(ConfigurationError);
      expect(() =>
        createConfiguredRedisClient({ lazyConnect: true }, { REDIS_HOST: '127.0.0.1', REDIS_TLS: 'typo' })
      ).toThrow(ConfigurationError);
    });

    it('rejects malformed S3_FORCE_PATH_STYLE in resolveStorageConfig instead of silently coercing to true', () => {
      expect(() =>
        resolveStorageConfig({
          STORAGE_DRIVER: 's3',
          S3_ENDPOINT: 'https://s3.example.test',
          S3_REGION: 'us-east-1',
          S3_BUCKET: 'my-bucket',
          S3_ACCESS_KEY_ID: 'ak',
          S3_SECRET_ACCESS_KEY: 'sk',
          S3_FORCE_PATH_STYLE: 'bogus',
        })
      ).toThrow(StorageConfigError);
    });
  });

  describe('P0-06: eliminates redundant per-request getQuotaUsage and findByUser lookups', () => {
    beforeEach(() => {
      vi.stubEnv('PRICING_ENABLED', 'true');
    });

    it('calls getQuotaUsage once and subscriptionStore.findByUser once during POST /api/v1/jobs', async () => {
      const { secretKey } = await createAuthedApiKey('quota-dedupe-jobs');
      const quotaSpy = vi.spyOn(redisKeyStore, 'getQuotaUsage');
      const subSpy = vi.spyOn(subscriptionStore, 'findByUser');

      const res = await postV1Jobs(
        new NextRequest('http://localhost:3000/api/v1/jobs', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sourceUrl: 'https://example.com/doc.md',
            targetFormat: 'html',
          }),
        })
      );
      expect(res.status).toBe(202);
      expect(quotaSpy).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledTimes(1);
    });

    it('calls getQuotaUsage once and subscriptionStore.findByUser once during POST /api/v1/convert', async () => {
      const { secretKey } = await createAuthedApiKey('quota-dedupe-convert');
      const quotaSpy = vi.spyOn(redisKeyStore, 'getQuotaUsage');
      const subSpy = vi.spyOn(subscriptionStore, 'findByUser');

      const form = new FormData();
      form.append('file', new File(['# Hello\n'], 'hello.md', { type: 'text/markdown' }));
      form.append('targetFormat', 'html');

      const res = await postV1Convert(
        new NextRequest('http://localhost:3000/api/v1/convert', {
          method: 'POST',
          headers: { Authorization: `Bearer ${secretKey}` },
          body: form,
        })
      );
      expect([200, 202]).toContain(res.status);
      expect(quotaSpy).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledTimes(1);
    });

    it('reuses auth.rateLimit on reserveConversionUnit denial and POST /api/convert without redundant lookups', async () => {
      const { user, secretKey } = await createAuthedApiKey('quota-dedupe-refusal-and-convert');
      const rateLimit = await redisKeyStore.getQuotaUsage(user.id);
      const quotaSpy = vi.spyOn(redisKeyStore, 'getQuotaUsage');
      const subSpy = vi.spyOn(subscriptionStore, 'findByUser');

      // Request more units than available to force reservation refusal: must reuse rateLimit, 0 extra getQuotaUsage calls.
      const refused = await reserveConversionUnit(user, 999_999, { rateLimit });
      expect(refused.reserved).toBe(false);
      expect(quotaSpy).toHaveBeenCalledTimes(0);
      expect(subSpy).toHaveBeenCalledTimes(0);

      // POST /api/convert must also reuse auth.rateLimit so findByUser runs once (not twice).
      quotaSpy.mockClear();
      subSpy.mockClear();
      const form = new FormData();
      form.append('file', new File(['# Hello\n'], 'hello.md', { type: 'text/markdown' }));
      form.append('targetFormat', 'html');
      const res = await postConvert(
        new NextRequest('http://localhost:3000/api/convert', {
          method: 'POST',
          headers: { Authorization: `Bearer ${secretKey}` },
          body: form,
        })
      );
      expect([200, 202]).toContain(res.status);
      expect(quotaSpy).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledTimes(1);
    });

    it('reuses auth.rateLimit during POST /api/storage/multipart?action=initiate', async () => {
      const { secretKey } = await createAuthedApiKey('quota-dedupe-mp');
      const quotaSpy = vi.spyOn(redisKeyStore, 'getQuotaUsage');

      const res = await postMultipart(
        new NextRequest('http://localhost:3000/api/storage/multipart?action=initiate', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filename: 'sample.md',
            mimeType: 'text/markdown',
            totalSize: 1024,
          }),
        })
      );
      expect(res.status).toBe(200);
      expect(quotaSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('P0-07: lightweight /api/v1/jobs/[id]/wait polling & non-graph getGraphState bypass', () => {
    it('skips graphScheduler.getGraphState in readAuthorizedJobStatus for single-stage jobs', async () => {
      const { user } = await createAuthedApiKey('status-nograph');
      const job = await conversionQueue.add('convert', {
        jobId: `job_nograph_${Date.now()}`,
        userId: user.id,
        sourceFormat: 'md',
        targetFormat: 'html',
        originalFilename: 'a.md',
        fileSize: 10,
        options: {},
      });
      const graphSpy = vi.spyOn(graphScheduler, 'getGraphState');

      const view = await readAuthorizedJobStatus(job.id, user.id, `/api/v1/jobs/${job.id}`);
      expect(view.ok).toBe(true);
      if (view.ok) expect(view.kind).toBe('job');
      expect(graphSpy).not.toHaveBeenCalled();
    });

    it('uses getGraphWaitSnapshot (HMGET status owner) instead of HGETALL in RedisGraphScheduler', async () => {
      const hmget = vi.fn(async () => ['running', 'user_42']);
      const hgetall = vi.fn();
      const fakeRedis = { hmget, hgetall } as unknown as Redis;
      const scheduler = new RedisGraphScheduler({ redisClient: fakeRedis, keyPrefix: 'test:' });

      const snap = await scheduler.getGraphWaitSnapshot('graph_1');
      expect(snap).toEqual({ status: 'running', ownerUserId: 'user_42' });
      expect(hmget).toHaveBeenCalledWith('test:graph:{graph_1}', 'status', 'owner');
      expect(hgetall).not.toHaveBeenCalled();
    });

    it('wait endpoint polls via getJobWaitSnapshot rather than repeating full getJob/getGraphState on every tick', async () => {
      const { user, secretKey } = await createAuthedApiKey('wait-light');
      const job = await conversionQueue.add('convert', {
        jobId: `job_wait_${Date.now()}`,
        userId: user.id,
        sourceFormat: 'md',
        targetFormat: 'html',
        originalFilename: 'wait.md',
        fileSize: 10,
        options: {},
      });

      const getJobSpy = vi.spyOn(conversionQueue, 'getJob');
      const getGraphSpy = vi.spyOn(graphScheduler, 'getGraphState');
      let snapCalls = 0;
      const snapSpy = vi.spyOn(conversionQueue, 'getJobWaitSnapshot').mockImplementation(async () => {
        snapCalls++;
        if (snapCalls >= 2) {
          job.state = 'completed';
          return { state: 'completed' };
        }
        return { state: 'active' };
      });

      const waitPromise = waitV1Job(
        new NextRequest(`http://localhost:3000/api/v1/jobs/${job.id}/wait?timeout=2`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${secretKey}` },
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      await new Promise((r) => setTimeout(r, 30));
      conversionQueue.emit('progress', job, 50);
      await new Promise((r) => setTimeout(r, 30));
      conversionQueue.emit('completed', job, { outputPath: '/tmp/x', fileSize: 10, mimeType: 'text/html' });
      const res = await waitPromise;
      expect(res.status).toBe(200);
      expect(snapSpy).toHaveBeenCalledTimes(2);
      expect(getGraphSpy).not.toHaveBeenCalled();
      // Initial entry + final terminal read = at most 2 full getJob calls (never per-tick in the loop).
      expect(getJobSpy.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it('conversionQueue.getJobWaitSnapshot reads directly without re-entering conversionQueue.getJob', async () => {
      const { user } = await createAuthedApiKey('wait-snap-direct');
      const job = await conversionQueue.add('convert', {
        jobId: `job_snap_direct_${Date.now()}`,
        userId: user.id,
        sourceFormat: 'md',
        targetFormat: 'html',
        originalFilename: 'direct.md',
        fileSize: 10,
        options: {},
      });
      const getJobSpy = vi.spyOn(conversionQueue, 'getJob');
      try {
        const snap = await conversionQueue.getJobWaitSnapshot?.(job.id);
        expect(snap?.state).toBe('waiting');
        expect(getJobSpy).not.toHaveBeenCalled();
      } finally {
        getJobSpy.mockRestore();
      }
    });

    it('keeps polling queue-backed graphs whose graph metadata omits ownerUserId while rejecting unowned standalone graphs', async () => {
      const { user, secretKey } = await createAuthedApiKey('wait-qgraph');
      const jobId = `job_qgraph_${Date.now()}`;
      const rawGraph = {
        nodes: {
          a: { id: 'a', op: 'import.upload' as const, storageKey: 'x' },
          b: { id: 'b', op: 'convert' as const, input: 'a', targetFormat: 'html' },
        },
      };
      const job = await conversionQueue.add('convert', {
        jobId,
        userId: user.id,
        sourceFormat: 'md',
        targetFormat: 'html',
        originalFilename: 'a.md',
        fileSize: 10,
        options: {},
        graph: rawGraph,
      });
      await graphScheduler.initGraph(job.id, sealGraph(job.id, rawGraph));

      const view = await readAuthorizedJobStatus(job.id, user.id, `/api/v1/jobs/${job.id}`);
      expect(view.ok).toBe(true);
      if (view.ok) expect(view.kind).toBe('queue-graph');

      // Standalone graph kind must still reject missing ownerUserId.
      expect(await pollAuthorizedJobStatus(job.id, user.id, 'graph')).toEqual({ found: false });
      // Queue-backed graph already authorized via job.data.userId must stay visible during polling.
      expect(await pollAuthorizedJobStatus(job.id, user.id, 'queue-graph')).toEqual({ found: true, status: 'running' });

      const waitPromise = waitV1Job(
        new NextRequest(`http://localhost:3000/api/v1/jobs/${job.id}/wait?timeout=1`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${secretKey}` },
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      await new Promise((r) => setTimeout(r, 30));
      conversionQueue.emit('progress', job, 50);
      const res = await waitPromise;
      expect(res.status).toBe(202);
      const body = (await res.json()) as { timedOut?: boolean; jobId?: string };
      expect(body.timedOut).toBe(true);
      expect(body.jobId).toBe(job.id);
    });
  });

  describe('P0-08: bounded quota Lua loops, O(1) pholds, active promo index, and capped charge log', () => {
    it('embeds LIMIT batch bounds, shortfall reclaim rounds, O(1) pholds sentinel, active promo sentinel, and LTRIM cap in Lua scripts', () => {
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain(`'LIMIT', 0, ${MAX_RECLAIM_BATCH}`);
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain(`for _ = 1, ${MAX_RECLAIM_EXTRA_ROUNDS} do`);
      expect(EXTEND_QUOTA_LUA_SCRIPT).toContain(`for _ = 1, ${MAX_RECLAIM_EXTRA_ROUNDS} do`);
      expect(REVOKE_PACKAGE_LUA_SCRIPT).toContain(`for _ = 1, ${MAX_RECLAIM_EXTRA_ROUNDS} do`);
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain(PHOLDS_TOTAL_FIELD);
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain(ACTIVE_PROMO_FIELD);
      expect(SETTLE_TO_QUOTA_LUA_SCRIPT).toContain(`'LTRIM', log, 0, ${MAX_CHARGE_LOG_ENTRIES - 1}`);
      expect(reservationIdOf('u1', '2026-12-21')).toContain('res_u1_2026-12-21_');
    });

    it('bounds RedisReservationLedger.chargeHistory LRANGE stop index and omits ACTIVE_PROMO_FIELD in promoGrants', async () => {
      const lrange = vi.fn(async () => []);
      const hgetall = vi.fn(async () => ({
        [ACTIVE_PROMO_FIELD]: '["c1"]',
        c1: JSON.stringify({
          grant_id: 'pg_1',
          campaign_id: 'c1',
          amount: 10,
          remaining: 10,
          granted_at: 1000,
          priority: 1,
          reason: 'test',
          actor: 'cli',
        }),
      }));
      const fakeRedis = { lrange, hgetall } as unknown as Redis;
      const ledger = new RedisReservationLedger(fakeRedis, 'p:');

      await ledger.chargeHistory('u1');
      expect(lrange).toHaveBeenLastCalledWith('p:credits:{u1}:log', 0, DEFAULT_CHARGE_HISTORY_LIMIT - 1);

      await ledger.chargeHistory('u1', 50_000);
      expect(lrange).toHaveBeenLastCalledWith('p:credits:{u1}:log', 0, MAX_CHARGE_LOG_ENTRIES - 1);

      const grants = await ledger.promoGrants('u1');
      expect(grants).toHaveLength(1);
      expect(grants[0]?.campaignId).toBe('c1');
    });

    it('caps MemoryReservationLedger charge history at MAX_CHARGE_LOG_ENTRIES and defaults chargeHistory limit', async () => {
      const ledger = new MemoryReservationLedger(new Map(), () => undefined);
      await ledger.grantPackage('u_mem', { transactionId: 't1', credits: 2000, paid: '100', at: 1 });
      for (let i = 0; i < DEFAULT_CHARGE_HISTORY_LIMIT + 10; i++) {
        const resId = `res:u_mem:2026-12-21:r_${i}`;
        await ledger.reserve({
          owner: 'u_mem',
          day: '2026-12-21',
          dayLeftMs: 60_000,
          reservationId: resId,
          units: 1,
          limit: 10,
          leaseMs: 60_000,
        });
        await ledger.commit(resId, { note: { from: 'md', to: 'html', base: 1 } });
      }
      expect(await ledger.chargeHistory('u_mem')).toHaveLength(DEFAULT_CHARGE_HISTORY_LIMIT);
      expect(await ledger.chargeHistory('u_mem', MAX_CHARGE_LOG_ENTRIES)).toHaveLength(DEFAULT_CHARGE_HISTORY_LIMIT + 10);
    });
  });

  describe('P0-09: pipelined part seeding and O(1) steady-state part admission', () => {
    beforeEach(() => {
      vi.spyOn(redisKeyStore, 'getPrefix').mockReturnValue('p09:');
    });

    it('pipelines initial committed part seeding once per uploadId instead of N parallel HSETNX per part', async () => {
      const uploadId = `up_pipe_${crypto.randomBytes(6).toString('hex')}`;
      const pipeOps: string[] = [];
      const exec = vi.fn(async () => pipeOps.map(() => [null, 1]));
      const pipeline = vi.fn(() => ({
        hsetnx(k: string, f: string, v: string) {
          pipeOps.push(`hsetnx:${f}:${v}`);
          return this;
        },
        expire(k: string, ttl: number) {
          pipeOps.push(`expire:${ttl}`);
          return this;
        },
        exec,
      }));
      const evalFn = vi.fn(async (...args: unknown[]) => {
        const script = String(args[0]);
        if (script.includes('otherPartsBound')) return [1, 100, 300];
        return 1;
      });
      const fakeRedis = { status: 'ready', pipeline, eval: evalFn, del: vi.fn(async () => 2) } as unknown as Redis;
      const store: PartStore & { kind: 'remote' } = {
        kind: 'remote',
        getUploadedParts: async () => [
          { partNumber: 1, size: 100 },
          { partNumber: 2, size: 200 },
        ],
        uploadPartStream: async (_u, pn, _s, maxBytes) => ({ partNumber: pn, size: maxBytes, etag: `e${pn}` }),
      };
      const emptyStream = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });

      await receivePart(
        store,
        { uploadId, partNumber: 3, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: fakeRedis },
        emptyStream()
      );
      await receivePart(
        store,
        { uploadId, partNumber: 4, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: fakeRedis },
        emptyStream()
      );

      // Seeded ONCE via ONE pipeline call covering both parts + expire, never repeated on part 4.
      expect(pipeline).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(pipeOps).toEqual(['hsetnx:1:100', 'hsetnx:2:200', 'expire:86400']);

      forgetUploadParts(uploadId);
    });

    it('retries pipelined seeding on subsequent receivePart if an earlier pipeline.exec fails transiently', async () => {
      const uploadId = `up_seedretry_${crypto.randomBytes(6).toString('hex')}`;
      let pipeAttempts = 0;
      const pipeline = vi.fn(() => {
        pipeAttempts++;
        const attempt = pipeAttempts;
        return {
          hsetnx() {
            return this;
          },
          expire() {
            return this;
          },
          async exec() {
            if (attempt === 1) throw new Error('transient redis disconnect');
            return [
              [null, 1],
              [null, 1],
            ];
          },
        };
      });
      const evalFn = vi.fn(async (...args: unknown[]) => {
        const script = String(args[0]);
        if (script.includes('otherPartsBound')) return [1, 100, 100];
        return 1;
      });
      const fakeRedis = { status: 'ready', pipeline, eval: evalFn, del: vi.fn(async () => 2) } as unknown as Redis;
      const store: PartStore & { kind: 'remote' } = {
        kind: 'remote',
        getUploadedParts: async () => [{ partNumber: 1, size: 100 }],
        uploadPartStream: async (_u, pn, _s, maxBytes) => ({ partNumber: pn, size: maxBytes, etag: `e${pn}` }),
      };
      const emptyStream = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });

      await receivePart(
        store,
        { uploadId, partNumber: 2, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: fakeRedis },
        emptyStream()
      );
      await receivePart(
        store,
        { uploadId, partNumber: 3, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: fakeRedis },
        emptyStream()
      );
      await receivePart(
        store,
        { uploadId, partNumber: 4, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: fakeRedis },
        emptyStream()
      );

      // Attempt 1 failed -> retried on part 3 (succeeded) -> NOT repeated on part 4.
      expect(pipeline).toHaveBeenCalledTimes(2);

      forgetUploadParts(uploadId);
    });
  });
});
