import dns from 'node:dns';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as listBases, POST as createBase } from '../src/app/api/v1/signed-urls/route';
import { DELETE as deleteBase, GET as getBase } from '../src/app/api/v1/signed-urls/[id]/route';
import {
  GET as runSignedUrl,
  HEAD as headSignedUrl,
} from '../src/app/api/v1/signed-urls/[id]/run/route';
import { matchesIfNoneMatch } from '../src/lib/signed-urls/http-cache';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import type { User } from '../src/lib/auth/types';
import { redactForOutput } from '../src/lib/security/redact';
import * as nodeExecutor from '../src/lib/queue/graph/node-executor';
import { graphScheduler } from '../src/lib/queue/graph/scheduler';
import { Worker } from '../src/lib/queue/bullmq-engine';
import { processConversionJob, resourceQueues } from '../src/lib/queue/conversion-queue';
import * as workerPresence from '../src/lib/queue/worker-presence';
import { MAX_SIGNED_URL_BASES_PER_ACCOUNT, SignedUrlStore } from '../src/lib/signed-urls/store';
import { resetSignedUrlSingleflightForTests, runSignedUrlSingleflight } from '../src/lib/signed-urls/execute';
import { signSignedUrlParams } from '../src/lib/signed-urls/verify';
import { streamZip } from '../src/lib/archive/streaming-zip';
import { acquireSyncSlot } from '../src/lib/queue/concurrency-limit';
import { getRetentionLedger } from '../src/lib/storage/retention-ledger';
import { s3Storage } from '../src/lib/storage/s3-storage';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { expectNoHang } from './helpers/timing';

const ORIGIN = 'https://easyconvert.app';

async function makeUser(label: string, tier: 'free' | 'paid' = 'free'): Promise<{ user: User; headers: Record<string, string> }> {
  const email = `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@signed.test`;
  const user = userStore.sanitizeUser(await userStore.createUser({ email, name: label, tier, emailVerified: true }));
  const { secretKey } = await redisKeyStore.generateApiKey(user.id, `${label}-key`, { scopes: ['convert:read', 'convert:write'] });
  return { user, headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' } };
}

describe('Signed URLs API (HMAC on-demand conversion + cache_key)', () => {
  let alice: User;
  let aliceHeaders: Record<string, string>;
  let bobHeaders: Record<string, string>;
  const createdBaseIds: Array<{ id: string; headers: Record<string, string> }> = [];

  beforeEach(async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    vi.spyOn(dns.promises, 'lookup').mockImplementation((async (host: string) => {
      if (host === 'public.example.org') return [{ address: '93.184.215.14', family: 4 }];
      if (host === '127.0.0.1' || host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '169.254.169.254', family: 4 }];
    }) as never);

    ({ user: alice, headers: aliceHeaders } = await makeUser('alice_su', 'free'));
    ({ headers: bobHeaders } = await makeUser('bob_su', 'free'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetSignedUrlSingleflightForTests();
    vi.restoreAllMocks();
    for (const item of createdBaseIds.splice(0)) {
      await deleteBase(
        new NextRequest(`${ORIGIN}/api/v1/signed-urls/${item.id}`, { method: 'DELETE', headers: item.headers }),
        { params: Promise.resolve({ id: item.id }) }
      ).catch(() => undefined);
    }
    s3Storage.deleteByPrefix('signed-url-cache/');
  });

  async function createTestBase(headers: Record<string, string>, body: Record<string, unknown>) {
    const res = await createBase(
      new NextRequest(`${ORIGIN}/api/v1/signed-urls`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
    );
    const json = await res.json();
    if (res.status === 201 && json?.signedUrl?.id) {
      createdBaseIds.push({ id: json.signedUrl.id, headers });
    }
    return { status: res.status, json };
  }

  function buildRunRequest(
    baseId: string,
    signingSecret: string,
    jobPayload: unknown,
    opts?: { cacheKey?: string; exp?: string; inline?: string; overrideSig?: string; overrideJob?: string }
  ): NextRequest {
    const rawJobParam = opts?.overrideJob ?? Buffer.from(JSON.stringify(jobPayload), 'utf8').toString('base64url');
    const sig =
      opts?.overrideSig ??
      signSignedUrlParams({
        baseId,
        signingSecret,
        rawJobParam,
        cacheKey: opts?.cacheKey,
        exp: opts?.exp,
      });
    const sp = new URLSearchParams({ job: rawJobParam, s: sig });
    if (opts?.cacheKey !== undefined) sp.set('cache_key', opts.cacheKey);
    if (opts?.exp !== undefined) sp.set('exp', opts.exp);
    if (opts?.inline !== undefined) sp.set('inline', opts.inline);
    return new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}/run?${sp.toString()}`, { method: 'GET' });
  }

  it('supports CRUD, never leaks signingSecret on reads, enforces 20-base limit, and isolates tenants', async () => {
    const { headers: paidHeaders } = await makeUser('paid_crud', 'paid');
    const created = await createTestBase(paidHeaders, { name: 'Thumbnails', maxCacheTtlSeconds: 600 });
    expect(created.status).toBe(201);
    const baseId = created.json.signedUrl.id as string;
    const secret = created.json.signingSecret as string;
    expect(baseId).toMatch(/^su_[a-f0-9]{32}$/);
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(created.json.baseUrl).toBe(`${ORIGIN}/api/v1/signed-urls/${baseId}/run`);
    expect(created.json.signedUrl.sealedSigningSecret).toBeUndefined();

    // List and GET metadata must never contain signingSecret or sealedSigningSecret
    const listRes = await listBases(new NextRequest(`${ORIGIN}/api/v1/signed-urls`, { headers: paidHeaders }));
    const listText = await listRes.text();
    expect(listRes.status).toBe(200);
    expect(listText).not.toContain(secret);
    expect(listText).not.toContain('sealedSigningSecret');

    const getRes = await getBase(new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}`, { headers: paidHeaders }), {
      params: Promise.resolve({ id: baseId }),
    });
    const getText = await getRes.text();
    expect(getRes.status).toBe(200);
    expect(getText).not.toContain(secret);
    expect(getText).not.toContain('sealedSigningSecret');

    // Cross-tenant GET & DELETE answer 404
    const bobGet = await getBase(new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}`, { headers: bobHeaders }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(bobGet.status).toBe(404);
    const bobDel = await deleteBase(
      new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}`, { method: 'DELETE', headers: bobHeaders }),
      { params: Promise.resolve({ id: baseId }) }
    );
    expect(bobDel.status).toBe(404);

    // 20 bases per account cap
    for (let i = 1; i < MAX_SIGNED_URL_BASES_PER_ACCOUNT; i++) {
      const next = await createTestBase(paidHeaders, { name: `Base ${i}` });
      expect(next.status).toBe(201);
    }
    const over = await createTestBase(paidHeaders, { name: 'Base 21' });
    expect(over.status).toBe(409);

    // Delete works for owner
    const delRes = await deleteBase(
      new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}`, { method: 'DELETE', headers: paidHeaders }),
      { params: Promise.resolve({ id: baseId }) }
    );
    expect(delRes.status).toBe(200);
  });

  it('validates HMAC signatures, rejects tampered/wrong-base/expired signatures cleanly', async () => {
    const { json: baseJson } = await createTestBase(aliceHeaders, { name: 'Signer' });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;
    const { json: otherJson } = await createTestBase(bobHeaders, { name: 'OtherBase' });
    const otherId = otherJson.signedUrl.id as string;

    const jobPayload = {
      tasks: {
        src: { operation: 'import/raw', file: 'hello,world\n1,2\n', filename: 'a.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    // Tampered job JSON with original signature
    const tamperedJob = Buffer.from(JSON.stringify({ tasks: { ...jobPayload.tasks, conv: { operation: 'convert', input: 'src', output_format: 'html' } } })).toString('base64url');
    const origSig = signSignedUrlParams({
      baseId,
      signingSecret: secret,
      rawJobParam: Buffer.from(JSON.stringify(jobPayload)).toString('base64url'),
    });
    const resTampered = await runSignedUrl(
      buildRunRequest(baseId, secret, jobPayload, { overrideJob: tamperedJob, overrideSig: origSig }),
      { params: Promise.resolve({ id: baseId }) }
    );
    expect(resTampered.status).toBe(403);
    const tamperedJson = await resTampered.json();
    expect(tamperedJson.code).toBe('signed_url_invalid_signature');
    expect(JSON.stringify(tamperedJson)).not.toContain(secret);

    // Signature created for baseId replayed against otherId fails with 403
    const resWrongBase = await runSignedUrl(
      buildRunRequest(otherId, secret, jobPayload, { overrideSig: origSig }),
      { params: Promise.resolve({ id: otherId }) }
    );
    expect(resWrongBase.status).toBe(403);

    // Expired timestamp signed legitimately returns 403 signed_url_expired
    const pastExp = String(Math.floor(Date.now() / 1000) - 60);
    const resExpired = await runSignedUrl(
      buildRunRequest(baseId, secret, jobPayload, { exp: pastExp }),
      { params: Promise.resolve({ id: baseId }) }
    );
    expect(resExpired.status).toBe(403);
    expect((await resExpired.json()).code).toBe('signed_url_expired');
  });

  it('caches by tenant-scoped cache_key (MISS then HIT with 0 charge) and isolates across tenants', async () => {
    const { json: aJson } = await createTestBase(aliceHeaders, { name: 'CacheA', maxCacheTtlSeconds: 3600 });
    const aId = aJson.signedUrl.id as string;
    const aSecret = aJson.signingSecret as string;

    const { json: bJson } = await createTestBase(bobHeaders, { name: 'CacheB', maxCacheTtlSeconds: 3600 });
    const bId = bJson.signedUrl.id as string;
    const bSecret = bJson.signingSecret as string;

    const pngBuf = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer();
    const jobA = {
      tasks: {
        src: { operation: 'import/base64', file: pngBuf.toString('base64'), filename: 'swatch.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'jpg' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };
    const jobB = {
      tasks: {
        src: { operation: 'import/raw', file: 'a,b\n10,20\n', filename: 'data.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    const quotaBefore = (await redisKeyStore.getQuotaUsage(alice.id)).usedToday;
    const futureExp = String(Math.floor(Date.now() / 1000) + 120);

    // First hit: MISS, charges 1 unit
    const missRes = await runSignedUrl(
      buildRunRequest(aId, aSecret, jobA, { cacheKey: 'shared_key_1', exp: futureExp, inline: '1' }),
      { params: Promise.resolve({ id: aId }) }
    );
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get('X-FileFairy-Cache')).toBe('MISS');
    const missCacheControl = missRes.headers.get('Cache-Control') ?? '';
    const missMaxAgeMatch = /^private, max-age=(\d+)$/.exec(missCacheControl);
    expect(missMaxAgeMatch).not.toBeNull();
    expect(Number(missMaxAgeMatch?.[1])).toBeGreaterThanOrEqual(115);
    expect(Number(missMaxAgeMatch?.[1])).toBeLessThanOrEqual(120);
    const missEtag = missRes.headers.get('ETag');
    expect(missEtag).toMatch(/^"[0-9a-f]+"$/);
    expect(missRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(missRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(missRes.headers.get('Content-Disposition')).toMatch(/^inline;/);
    const outBytes1 = Buffer.from(await missRes.arrayBuffer());
    expect((await sharp(outBytes1).metadata()).format).toBe('jpeg');
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);

    // Second hit: HIT, charges 0 units, preserves ETag
    const hitRes = await runSignedUrl(
      buildRunRequest(aId, aSecret, jobA, { cacheKey: 'shared_key_1', exp: futureExp, inline: '1' }),
      { params: Promise.resolve({ id: aId }) }
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('X-FileFairy-Cache')).toBe('HIT');
    expect(hitRes.headers.get('ETag')).toBe(missEtag);
    const outBytes2 = Buffer.from(await hitRes.arrayBuffer());
    expect(outBytes2.equals(outBytes1)).toBe(true);
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);

    // Cross-tenant request using the exact same cache_key MUST NOT collide
    const bobRes = await runSignedUrl(
      buildRunRequest(bId, bSecret, jobB, { cacheKey: 'shared_key_1' }),
      { params: Promise.resolve({ id: bId }) }
    );
    expect(bobRes.status).toBe(200);
    expect(bobRes.headers.get('X-FileFairy-Cache')).toBe('MISS');
    expect(bobRes.headers.get('Cache-Control')).toBe('private, max-age=3600');
    expect(bobRes.headers.get('Content-Type')).toContain('application/json');
    expect(JSON.parse(await bobRes.text())).toEqual([{ a: '10', b: '20' }]);
  });

  it('blocks SSRF URLs, enforces active-MIME attachment disposition, checks allowedOperations, and refunds quota on failure', async () => {
    const { json: baseJson } = await createTestBase(aliceHeaders, {
      name: 'Restricted',
      allowedOperations: ['convert'],
    });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;

    const quotaBefore = (await redisKeyStore.getQuotaUsage(alice.id)).usedToday;

    // 1. SSRF URL blocked before quota reservation
    const ssrfJob = {
      tasks: {
        src: { operation: 'import/url', url: 'http://169.254.169.254/latest/meta-data/sample.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'jpg' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };
    const ssrfRes = await runSignedUrl(buildRunRequest(baseId, secret, ssrfJob), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(ssrfRes.status).toBe(400);
    expect((await ssrfRes.json()).code).toBe('ssrf_blocked');

    // 2. Disallowed operation blocked by base.allowedOperations
    const pngTiny = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#111' } }).png().toBuffer();
    const optJob = {
      tasks: {
        src: { operation: 'import/base64', file: pngTiny.toString('base64'), filename: 'img.png' },
        step: { operation: 'optimize', input: 'src' },
        out: { operation: 'export/url', input: 'step' },
      },
    };
    const opRes = await runSignedUrl(buildRunRequest(baseId, secret, optJob), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(opRes.status).toBe(403);

    // 3. Disallowed import.upload
    const uploadJob = {
      tasks: {
        src: { operation: 'import/upload', storage_key: 'uploads/x/y.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'jpg' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };
    const uploadRes = await runSignedUrl(buildRunRequest(baseId, secret, uploadJob), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(uploadRes.status).toBe(422);

    // 4. Quota refunded on runtime conversion failure (corrupt PNG -> JPG)
    const badPngJob = {
      tasks: {
        src: { operation: 'import/base64', file: Buffer.from('not-a-valid-png').toString('base64'), filename: 'broken.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'jpg' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };
    const failRes = await runSignedUrl(buildRunRequest(baseId, secret, badPngJob), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(failRes.status).toBe(400);
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore);

    // 5. Active MIME type (text/html) MUST remain attachment even with inline=1
    const htmlJob = {
      tasks: {
        src: { operation: 'import/raw', file: '# Title\n\nBody\n', filename: 'note.md' },
        conv: { operation: 'convert', input: 'src', output_format: 'html' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };
    const htmlRes = await runSignedUrl(buildRunRequest(baseId, secret, htmlJob, { inline: '1' }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('Content-Type')).toContain('text/html');
    expect(htmlRes.headers.get('Content-Disposition')).toMatch(/^attachment;/);
  });

  it('redacts signed URL secret fields in redactForOutput', () => {
    const masked = redactForOutput({
      signedSecret: 's1',
      signingSecret: 's2',
      sealedSigningSecret: 's3',
    }) as Record<string, string>;
    expect(masked).toEqual({
      signedSecret: '***',
      signingSecret: '***',
      sealedSigningSecret: '***',
    });
  });

  it('treats slash-notation source/export ops (capture/website) in allowedOperations as explicit IO restrictions', async () => {
    const created = await createTestBase(aliceHeaders, {
      name: 'Capture Only',
      allowedOperations: ['capture/website', 'convert'],
    });
    expect(created.status).toBe(201);
    const baseId = created.json.signedUrl.id as string;
    const secret = created.json.signingSecret as string;

    const importJob = {
      tasks: {
        src: { operation: 'import/url', url: 'https://public.example.org/sample.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'jpg' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };
    const res = await runSignedUrl(buildRunRequest(baseId, secret, importJob), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('signed_url_operation_not_allowed');
  });

  it('uses per-key redis.get instead of multi-key mget in Cluster mode during list()', async () => {
    const itemPayload = JSON.stringify({
      id: 'su_11111111111111111111111111111111',
      userId: 'u_cluster',
      name: 'Cluster Base',
      sealedSigningSecret: 'sealed',
      maxCacheTtlSeconds: 3600,
      createdAt: 1700000000000,
    });
    const fakeClusterRedis = {
      isCluster: true,
      smembers: vi.fn(async () => ['su_11111111111111111111111111111111']),
      get: vi.fn(async () => itemPayload),
      mget: vi.fn(async () => {
        throw new Error('CROSSSLOT Keys in request do not hash to the same slot');
      }),
    };
    const store = new SignedUrlStore(fakeClusterRedis as never);
    const items = await store.list('u_cluster');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('su_11111111111111111111111111111111');
    expect(fakeClusterRedis.mget).not.toHaveBeenCalled();
    expect(fakeClusterRedis.get).toHaveBeenCalledTimes(1);
  });

  it('enforces owner suspension, capture kill-switch, and sync concurrency slot on signed URL runs', async () => {
    const pngSample = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const created = await createTestBase(aliceHeaders, { name: 'Guards' });
    expect(created.status).toBe(201);
    const baseId = created.json.signedUrl.id as string;
    const secret = created.json.signingSecret as string;

    const validJob = {
      tasks: {
        src: { operation: 'import/base64', file: pngSample.toString('base64'), filename: 'g.png' },
        conv: { operation: 'convert', input: 'src', output_format: 'jpg' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    // 1. Suspended owner returns 403 account_suspended
    await userStore.updateUser(alice.id, { suspendedAt: Date.now() });
    try {
      const suspRes = await runSignedUrl(buildRunRequest(baseId, secret, validJob), {
        params: Promise.resolve({ id: baseId }),
      });
      expect(suspRes.status).toBe(403);
      expect((await suspRes.json()).code).toBe('account_suspended');
    } finally {
      await userStore.updateUser(alice.id, { suspendedAt: null });
    }

    // 2. CAPTURE_WEBSITE_ENABLED=false returns 422 capture_unavailable without consuming quota
    const prevCaptureEnv = process.env.CAPTURE_WEBSITE_ENABLED;
    process.env.CAPTURE_WEBSITE_ENABLED = 'false';
    try {
      const capJob = {
        tasks: {
          cap: { operation: 'capture/website', url: 'https://public.example.org', output_format: 'pdf' },
          out: { operation: 'export/url', input: 'cap' },
        },
      };
      const capRes = await runSignedUrl(buildRunRequest(baseId, secret, capJob), {
        params: Promise.resolve({ id: baseId }),
      });
      expect(capRes.status).toBe(422);
      expect((await capRes.json()).code).toBe('capture_unavailable');
      expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(0);
    } finally {
      if (prevCaptureEnv === undefined) {
        delete process.env.CAPTURE_WEBSITE_ENABLED;
      } else {
        process.env.CAPTURE_WEBSITE_ENABLED = prevCaptureEnv;
      }
    }

    // 3. Exhausted sync concurrency slot returns 429 before quota reservation or conversion
    const heldSlots: Array<{ release: () => void }> = [];
    try {
      while (true) {
        const s = await acquireSyncSlot(alice.id, alice.tier);
        if (!s.granted) break;
        heldSlots.push(s);
      }
      expect(heldSlots.length).toBeGreaterThan(0);
      const slotRes = await runSignedUrl(buildRunRequest(baseId, secret, validJob), {
        params: Promise.resolve({ id: baseId }),
      });
      expect(slotRes.status).toBe(429);
      expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(0);
    } finally {
      for (const s of heldSlots) s.release();
    }
  });

  it('extends quota for multi-output fan-out in skipScheduler mode and refuses with 429 when exhausted', async () => {
    const tinyPng = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 50, g: 150, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const zipChunks: Uint8Array[] = [];
    for await (const chunk of streamZip([
      { name: 'one.png', data: tinyPng },
      { name: 'two.png', data: tinyPng },
      { name: 'three.png', data: tinyPng },
    ])) {
      zipChunks.push(chunk);
    }
    const zipB64 = Buffer.concat(zipChunks).toString('base64');

    const fanoutJob = {
      tasks: {
        src: { operation: 'import/base64', file: zipB64, filename: 'bundle.zip' },
        unpack: { operation: 'archive/extract', input: 'src' },
        conv: { operation: 'convert', input: 'unpack', output_format: 'jpg' },
        repack: { operation: 'archive/create', input: 'conv', output_format: 'zip' },
        out: { operation: 'export/url', input: 'repack' },
      },
    };

    // Spend 7/10 free units so initial hold of 3 (unpack=1, conv=1, repack=1) fits (0 remaining),
    // while fan-out of 3 extracted PNGs needing +2 extra units MUST fail with 429 quota_exceeded and roll back.
    const { user: tightUser, headers: tightHeaders } = await makeUser('tight_fanout', 'free');
    for (let i = 0; i < 7; i++) {
      const r = await redisKeyStore.reserveQuota(tightUser.id, 1);
      expect(r.allowed).toBe(true);
      await redisKeyStore.commitQuota(r.reservationId!);
    }
    const tightBase = await createTestBase(tightHeaders, { name: 'Tight Fanout' });
    expect(tightBase.status).toBe(201);
    const overRes = await runSignedUrl(
      buildRunRequest(tightBase.json.signedUrl.id, tightBase.json.signingSecret, fanoutJob),
      { params: Promise.resolve({ id: tightBase.json.signedUrl.id }) }
    );
    expect(overRes.status).toBe(429);
    const overJson = await overRes.json();
    expect(overJson.code).toBe('quota_exceeded');
    expect((await redisKeyStore.getQuotaUsage(tightUser.id)).usedToday).toBe(7);

    // When full free quota (10) is available, fan-out succeeds and charges 5 units total (1 + 3 + 1).
    const { user: ampleUser, headers: ampleHeaders } = await makeUser('ample_fanout', 'free');
    const ampleBase = await createTestBase(ampleHeaders, { name: 'Ample Fanout' });
    expect(ampleBase.status).toBe(201);
    const okRes = await runSignedUrl(
      buildRunRequest(ampleBase.json.signedUrl.id, ampleBase.json.signingSecret, fanoutJob),
      { params: Promise.resolve({ id: ampleBase.json.signedUrl.id }) }
    );
    expect(okRes.status).toBe(200);
    expect((await redisKeyStore.getQuotaUsage(ampleUser.id)).usedToday).toBe(5);
  });

  it('streams cached hits without getObject, honors maxCacheTtlSeconds, serves 304 and HEAD, and purges cache on DELETE', async () => {
    const { json: baseJson } = await createTestBase(aliceHeaders, { name: 'StreamHeaders', maxCacheTtlSeconds: 25 });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;
    const job = {
      tasks: {
        src: { operation: 'import/raw', file: 'col\nhello\n', filename: 'vals.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    // Uncached run MUST send private, no-store
    const uncachedRes = await runSignedUrl(buildRunRequest(baseId, secret, job), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(uncachedRes.status).toBe(200);
    expect(uncachedRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(uncachedRes.headers.get('ETag')).toMatch(/^"[0-9a-f]+"$/);

    // Cached MISS clamps max-age to base maxCacheTtlSeconds when exp is omitted or larger
    const quotaBefore = (await redisKeyStore.getQuotaUsage(alice.id)).usedToday;
    const farExp = String(Math.floor(Date.now() / 1000) + 7200);
    const missRes = await runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'stream_k1', exp: farExp }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get('Cache-Control')).toBe('private, max-age=25');
    expect(missRes.headers.get('X-FileFairy-Cache')).toBe('MISS');
    const etag = missRes.headers.get('ETag')!;
    const bodyBytes = await missRes.text();
    expect(JSON.parse(bodyBytes)).toEqual([{ col: 'hello' }]);

    // Cached HIT streams via openReadStream without loading full object in the route handler
    const streamSpy = vi.spyOn(s3Storage, 'openReadStream');
    const hitRes = await runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'stream_k1' }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('X-FileFairy-Cache')).toBe('HIT');
    expect(hitRes.headers.get('ETag')).toBe(etag);
    expect(hitRes.headers.get('Cache-Control')).toBe('private, max-age=25');
    expect(await hitRes.text()).toBe(bodyBytes);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // Isolate route-level calls (without internal S3ObjectStorageService stat->getObject lookup) to prove getObject() is never called on HIT
    const { Readable } = await import('node:stream');
    const getObjSpy = vi.spyOn(s3Storage, 'getObject');
    const statSpy = vi.spyOn(s3Storage, 'stat').mockReturnValue({
      size: Buffer.byteLength(bodyBytes),
      etag,
      mimeType: 'application/json',
      filename: 'vals.json',
    });
    streamSpy.mockReturnValueOnce(Readable.from([Buffer.from(bodyBytes, 'utf8')]) as never);
    const isolatedHitRes = await runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'stream_k1' }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(isolatedHitRes.status).toBe(200);
    expect(await isolatedHitRes.text()).toBe(bodyBytes);
    expect(getObjSpy).not.toHaveBeenCalled();
    statSpy.mockRestore();
    getObjSpy.mockRestore();

    // Conditional If-None-Match returns 304 Not Modified without opening a stream
    streamSpy.mockClear();
    const condReq = buildRunRequest(baseId, secret, job, { cacheKey: 'stream_k1' });
    condReq.headers.set('If-None-Match', `W/${etag}`);
    const notModRes = await runSignedUrl(condReq, { params: Promise.resolve({ id: baseId }) });
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get('ETag')).toBe(etag);
    expect(notModRes.headers.get('Cache-Control')).toBe('private, max-age=25');
    expect(await notModRes.text()).toBe('');
    expect(streamSpy).not.toHaveBeenCalled();

    // HEAD returns headers with empty body and supports If-None-Match 304 without charging quota
    const headBaseReq = buildRunRequest(baseId, secret, job, { cacheKey: 'stream_k1' });
    const headReq = new NextRequest(headBaseReq.url, { method: 'HEAD' });
    const headRes = await headSignedUrl(headReq, { params: Promise.resolve({ id: baseId }) });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('X-FileFairy-Cache')).toBe('HIT');
    expect(headRes.headers.get('ETag')).toBe(etag);
    expect(headRes.headers.get('Cache-Control')).toBe('private, max-age=25');
    expect(headRes.headers.get('Content-Length')).toBe(String(Buffer.byteLength(bodyBytes)));
    expect(await headRes.text()).toBe('');
    expect(streamSpy).not.toHaveBeenCalled();

    const headCondReq = new NextRequest(headBaseReq.url, { method: 'HEAD', headers: { 'If-None-Match': etag } });
    const head304Res = await headSignedUrl(headCondReq, { params: Promise.resolve({ id: baseId }) });
    expect(head304Res.status).toBe(304);
    expect(await head304Res.text()).toBe('');
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);

    // DELETE immediately purges storage objects and retention records under signed-url-cache/<owner>/<baseId>/
    const { signedUrlCacheStorageKey } = await import('../src/lib/signed-urls/execute');
    const cachedKey = signedUrlCacheStorageKey(alice.id, baseId, 'stream_k1');
    expect(s3Storage.stat(cachedKey)).not.toBeNull();
    expect(await getRetentionLedger().get(cachedKey)).toBeDefined();

    const delRes = await deleteBase(
      new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}`, { method: 'DELETE', headers: aliceHeaders }),
      { params: Promise.resolve({ id: baseId }) }
    );
    expect(delRes.status).toBe(200);
    expect(s3Storage.stat(cachedKey)).toBeNull();
    expect(await getRetentionLedger().get(cachedKey)).toBeUndefined();

    // Expired cached entries are evicted immediately on read rather than returning stale HITs
    const { json: shortBase } = await createTestBase(aliceHeaders, { name: 'ShortTTL', maxCacheTtlSeconds: 2 });
    const shortId = shortBase.signedUrl.id as string;
    const shortSecret = shortBase.signingSecret as string;
    const shortMiss = await runSignedUrl(buildRunRequest(shortId, shortSecret, job, { cacheKey: 'short_1' }), {
      params: Promise.resolve({ id: shortId }),
    });
    expect(shortMiss.status).toBe(200);
    expect(shortMiss.headers.get('X-FileFairy-Cache')).toBe('MISS');
    const shortKey = signedUrlCacheStorageKey(alice.id, shortId, 'short_1');
    const storedShort = s3Storage.getObject(shortKey);
    expect(storedShort?.expiresAt).toBeDefined();
    const expiredNowSpy = vi.spyOn(Date, 'now').mockReturnValue((storedShort!.expiresAt ?? Date.now()) + 5000);
    try {
      const expiredReMiss = await runSignedUrl(buildRunRequest(shortId, shortSecret, job, { cacheKey: 'short_1' }), {
        params: Promise.resolve({ id: shortId }),
      });
      expect(expiredReMiss.status).toBe(200);
      expect(expiredReMiss.headers.get('X-FileFairy-Cache')).toBe('MISS');
    } finally {
      expiredNowSpy.mockRestore();
    }
  });

  it('coalesces concurrent cache_key misses with singleflight and preserves survivor calls on partial abort', async () => {
    const { json: baseJson } = await createTestBase(aliceHeaders, { name: 'Singleflight', maxCacheTtlSeconds: 120 });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;
    const job = {
      tasks: {
        src: { operation: 'import/raw', file: 'k,v\n1,a\n', filename: 'sf.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    const origProcess = nodeExecutor.processGraphNodeJob;
    let convertCalls = 0;
    const spy = vi.spyOn(nodeExecutor, 'processGraphNodeJob').mockImplementation(async (jobArg, a, b, c, opts) => {
      if (jobArg.data.graphNode?.op === 'convert') {
        convertCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return origProcess(jobArg, a, b, c, opts);
    });

    const quotaBefore = (await redisKeyStore.getQuotaUsage(alice.id)).usedToday;
    const [r1, r2, r3] = await Promise.all([
      runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'sf_burst_1' }), { params: Promise.resolve({ id: baseId }) }),
      runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'sf_burst_1' }), { params: Promise.resolve({ id: baseId }) }),
      runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'sf_burst_1' }), { params: Promise.resolve({ id: baseId }) }),
    ]);

    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    expect(convertCalls).toBe(1);
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);
    const caches = [r1.headers.get('X-FileFairy-Cache'), r2.headers.get('X-FileFairy-Cache'), r3.headers.get('X-FileFairy-Cache')];
    expect(caches.filter((c) => c === 'MISS')).toHaveLength(1);
    expect(caches.filter((c) => c === 'HIT')).toHaveLength(2);
    expect(new Set([r1.headers.get('ETag'), r2.headers.get('ETag'), r3.headers.get('ETag')]).size).toBe(1);
    const payloads = await Promise.all([r1.text(), r2.text(), r3.text()]);
    expect(new Set(payloads).size).toBe(1);
    expect(JSON.parse(payloads[0])).toEqual([{ k: '1', v: 'a' }]);

    // Partial abort: Caller 1 disconnects while Caller 2 shares the same singleflight entry -> Caller 2 still succeeds
    spy.mockClear();
    convertCalls = 0;
    const abortCtrl = new AbortController();
    const baseReqA = buildRunRequest(baseId, secret, job, { cacheKey: 'sf_partial_abort' });
    const reqA = new NextRequest(baseReqA.url, { method: 'GET', signal: abortCtrl.signal });
    const reqB = buildRunRequest(baseId, secret, job, { cacheKey: 'sf_partial_abort' });

    const pA = runSignedUrl(reqA, { params: Promise.resolve({ id: baseId }) });
    const pB = runSignedUrl(reqB, { params: Promise.resolve({ id: baseId }) });
    setTimeout(() => abortCtrl.abort(), 15);
    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resA.status).toBe(499);
    expect(resB.status).toBe(200);
    expect(JSON.parse(await resB.text())).toEqual([{ k: '1', v: 'a' }]);
    expect(convertCalls).toBe(1);
  });

  it('routes signed URL graphs through worker queues in WEB_EXECUTION_MODE=queue-only and fails closed 503 with no live worker', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(false);

    const { json: baseJson } = await createTestBase(aliceHeaders, { name: 'QueueOnly', maxCacheTtlSeconds: 60 });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;
    const job = {
      tasks: {
        src: { operation: 'import/raw', file: 'n,v\nx,42\n', filename: 'q.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    const quotaBefore = (await redisKeyStore.getQuotaUsage(alice.id)).usedToday;
    const noWorkerRes = await runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'qo_cache_1' }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(noWorkerRes.status).toBe(503);
    expect(noWorkerRes.headers.get('Retry-After')).toBe('5');
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore);

    vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
    const worker = new Worker<ConversionJobData, ConversionJobResult>(
      [resourceQueues.light, resourceQueues.cpu],
      processConversionJob,
      { concurrency: 2 }
    );
    try {
      const okRes = await runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'qo_cache_1' }), {
        params: Promise.resolve({ id: baseId }),
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('X-FileFairy-Cache')).toBe('MISS');
      expect(okRes.headers.get('Cache-Control')).toBe('private, max-age=60');
      expect(JSON.parse(await okRes.text())).toEqual([{ n: 'x', v: '42' }]);
      expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);
      // Transient signed URL graph must not pollute user file history or active graph list
      expect(await redisKeyStore.listUserFiles(alice.id)).toEqual([]);
      expect(await graphScheduler.listGraphsOfUser(alice.id, 10)).toEqual([]);

      // Subsequent HIT is served from storage cache with 0 quota and 0 queued jobs
      const hitRes = await runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'qo_cache_1' }), {
        params: Promise.resolve({ id: baseId }),
      });
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get('X-FileFairy-Cache')).toBe('HIT');
      expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);
    } finally {
      await worker.close();
    }
  });

  it('parses If-None-Match in strict linear time without ReDoS and rejects malformed or oversized headers', async () => {
    const redosProbe = '"\\' + '\\\\'.repeat(200) + 'x';
    const redosMatched = await expectNoHang('If-None-Match ReDoS guard', () => matchesIfNoneMatch(redosProbe, '"abc"'));
    expect(redosMatched).toBe(false);

    expect(matchesIfNoneMatch('"wrong"*', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('W/"other", *', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('"' + 'a'.repeat(5000) + '"', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('*', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"other", W/"abc"', '"abc"')).toBe(true);
  });

  it('evicts aborted singleflight entries immediately so subsequent callers succeed with 200 instead of inheriting 499', async () => {
    const { json: baseJson } = await createTestBase(aliceHeaders, { name: 'SfEvict', maxCacheTtlSeconds: 120 });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;
    const job = {
      tasks: {
        src: { operation: 'import/raw', file: 'a,b\n7,8\n', filename: 'ev.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    const origProcess = nodeExecutor.processGraphNodeJob;
    let firstRunSettled = false;
    vi.spyOn(nodeExecutor, 'processGraphNodeJob').mockImplementation(async (jobArg, a, b, c, opts) => {
      if (jobArg.data.graphNode?.op === 'convert' && !firstRunSettled) {
        await new Promise((resolve) => setTimeout(resolve, 90));
        firstRunSettled = true;
      }
      return origProcess(jobArg, a, b, c, opts);
    });

    const ctrl = new AbortController();
    const baseReq = buildRunRequest(baseId, secret, job, { cacheKey: 'sf_evict_key' });
    const p1 = runSignedUrl(new NextRequest(baseReq.url, { method: 'GET', signal: ctrl.signal }), {
      params: Promise.resolve({ id: baseId }),
    });

    // Abort sole caller while run 1 is still busy (before 90ms settles), then fire caller 2 immediately at 25ms
    setTimeout(() => ctrl.abort(), 15);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(firstRunSettled).toBe(false);

    const p2 = runSignedUrl(buildRunRequest(baseId, secret, job, { cacheKey: 'sf_evict_key' }), {
      params: Promise.resolve({ id: baseId }),
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(499);
    expect(r2.status).toBe(200);
    expect(JSON.parse(await r2.text())).toEqual([{ a: '7', b: '8' }]);
  });

  it('prevents orphan queue graphs when caller aborts during handOff or initGraph and preserves 422 on delayed job metadata', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

    const { json: baseJson } = await createTestBase(aliceHeaders, { name: 'QueueRaces', maxCacheTtlSeconds: 60 });
    const baseId = baseJson.signedUrl.id as string;
    const secret = baseJson.signingSecret as string;
    const job = {
      tasks: {
        src: { operation: 'import/raw', file: 'k\n1\n', filename: 'race.csv' },
        conv: { operation: 'convert', input: 'src', output_format: 'json' },
        out: { operation: 'export/url', input: 'conv' },
      },
    };

    const quotaBefore = (await redisKeyStore.getQuotaUsage(alice.id)).usedToday;

    // 1. Abort while handOff awaits renewReservation -> initGraph must never run and quota rolls back
    const origRenew = redisKeyStore.renewReservation.bind(redisKeyStore);
    const renewSpy = vi.spyOn(redisKeyStore, 'renewReservation').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 45));
      return origRenew(...args);
    });
    const initSpy = vi.spyOn(graphScheduler, 'initGraph');
    const ctrlHandOff = new AbortController();
    setTimeout(() => ctrlHandOff.abort(), 15);
    const baseReq = buildRunRequest(baseId, secret, job);
    const abortHandOffRes = await runSignedUrl(new NextRequest(baseReq.url, { method: 'GET', signal: ctrlHandOff.signal }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(abortHandOffRes.status).toBe(499);
    expect(initSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore);
    renewSpy.mockRestore();

    // 2. Abort while initGraph is already in flight -> cleanup awaits init settlement and leaves no orphan graph
    const origInit = graphScheduler.initGraph.bind(graphScheduler);
    let startedGraphId = '';
    initSpy.mockImplementationOnce(async (gid, sealed, meta) => {
      startedGraphId = gid;
      await new Promise((resolve) => setTimeout(resolve, 45));
      return origInit(gid, sealed, meta);
    });
    const ctrlInit = new AbortController();
    setTimeout(() => ctrlInit.abort(), 15);
    const abortInitRes = await runSignedUrl(new NextRequest(baseReq.url, { method: 'GET', signal: ctrlInit.signal }), {
      params: Promise.resolve({ id: baseId }),
    });
    expect(abortInitRes.status).toBe(499);
    expect(startedGraphId).toMatch(/^su_exec_/);
    expect(await graphScheduler.getGraphState(startedGraphId)).toBeUndefined();
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore);
    initSpy.mockRestore();

    // 3. Graph flips to failed before BullMQ job records failedStatus: 422 -> waits briefly and preserves 422 (not 500)
    let seenJobId = '';
    let getJobProbes = 0;
    const origInit3 = graphScheduler.initGraph.bind(graphScheduler);
    const initSpy3 = vi.spyOn(graphScheduler, 'initGraph').mockImplementationOnce(async (gid, sealed, meta) => {
      const state = await origInit3(gid, sealed, meta);
      const runnableNode = Object.values(state.nodes).find((n) => n.status === 'waiting')!;
      seenJobId = `${gid}:${runnableNode.id}`;
      // Flip graph state failed first without job failure metadata yet
      setTimeout(() => {
        void graphScheduler.onNodeFailed(gid, runnableNode.id, 'Invalid input', 'conversion_failed');
      }, 20);
      return state;
    });
    const origGetJob = resourceQueues.light.getJob.bind(resourceQueues.light);
    const getJobSpy = vi.spyOn(resourceQueues.light, 'getJob').mockImplementation(async (jid) => {
      if (jid === seenJobId) {
        getJobProbes += 1;
        if (getJobProbes <= 2) {
          return { id: jid, state: 'active' } as never;
        }
        return {
          id: jid,
          state: 'failed',
          failedReason: 'Invalid input CSV row',
          failedCode: 'ConversionFailedError',
          failedStatus: 422,
          failedRefusalCode: 'conversion_failed',
        } as never;
      }
      return origGetJob(jid);
    });
    try {
      const failRes = await runSignedUrl(buildRunRequest(baseId, secret, job), {
        params: Promise.resolve({ id: baseId }),
      });
      expect(failRes.status).toBe(422);
      expect(getJobProbes).toBeGreaterThanOrEqual(3);
      expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore);
    } finally {
      initSpy3.mockRestore();
      getJobSpy.mockRestore();
    }
  });

  it('reports follower HIT when multi-replica Redis singleflight discovers cached output and deletes item before index in Cluster delete', async () => {
    const { signedUrlCacheStorageKey } = await import('../src/lib/signed-urls/execute');
    const cacheKey = 'redis_hit_after_lock';
    const storageKey = signedUrlCacheStorageKey(alice.id, 'su_' + 'a'.repeat(32), cacheKey);
    await s3Storage.saveObject(storageKey, Buffer.from('cached'), 'text/plain', 'out.txt', 30_000);

    const mockRedis = {
      status: 'ready',
      set: async () => 'OK',
      eval: async () => 1,
      get: async () => null,
    };
    const clientSpy = vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(mockRedis as never);
    let leaderCalls = 0;
    try {
      const outcome = await runSignedUrlSingleflight({
        ownerUserId: alice.id,
        baseId: 'su_' + 'a'.repeat(32),
        cacheKey,
        cacheStorageKey: storageKey,
        runLeader: async () => {
          leaderCalls += 1;
          throw new Error('must not run leader on cache hit');
        },
      });
      expect(outcome.role).toBe('follower');
      expect(leaderCalls).toBe(0);
    } finally {
      clientSpy.mockRestore();
    }

    // Cluster delete order: del(itemKey) runs before srem(userKey, id)
    const ops: string[] = [];
    const storeItem = JSON.stringify({
      id: 'su_' + 'b'.repeat(32),
      userId: 'user_cluster_1',
      name: 'ClusterDel',
      sealedSigningSecret: (await import('../src/lib/api-keys/secret-encryption')).encryptSecret('sec', `signed-url:user_cluster_1:su_${'b'.repeat(32)}`),
      maxCacheTtlSeconds: 60,
      createdAt: Date.now(),
    });
    const clusterRedis = {
      isCluster: true,
      get: async () => storeItem,
      del: async () => {
        ops.push('del');
        return 1;
      },
      srem: async () => {
        ops.push('srem');
        return 1;
      },
    };
    const clusterStore = new SignedUrlStore(clusterRedis as never);
    expect(await clusterStore.delete('su_' + 'b'.repeat(32), 'user_cluster_1')).toBe(true);
    expect(ops).toEqual(['del', 'srem']);
  });
});
