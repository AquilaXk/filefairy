import dns from 'node:dns';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as listBases, POST as createBase } from '../src/app/api/v1/signed-urls/route';
import { DELETE as deleteBase, GET as getBase } from '../src/app/api/v1/signed-urls/[id]/route';
import { GET as runSignedUrl } from '../src/app/api/v1/signed-urls/[id]/run/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import type { User } from '../src/lib/auth/types';
import { redactForOutput } from '../src/lib/security/redact';
import { MAX_SIGNED_URL_BASES_PER_ACCOUNT, SignedUrlStore } from '../src/lib/signed-urls/store';
import { signSignedUrlParams } from '../src/lib/signed-urls/verify';
import { streamZip } from '../src/lib/archive/streaming-zip';
import { acquireSyncSlot } from '../src/lib/queue/concurrency-limit';
import { s3Storage } from '../src/lib/storage/s3-storage';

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
    vi.spyOn(dns.promises, 'lookup').mockImplementation((async (host: string) => {
      if (host === 'public.example.org') return [{ address: '93.184.215.14', family: 4 }];
      if (host === '127.0.0.1' || host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '169.254.169.254', family: 4 }];
    }) as never);

    ({ user: alice, headers: aliceHeaders } = await makeUser('alice_su', 'free'));
    ({ headers: bobHeaders } = await makeUser('bob_su', 'free'));
  });

  afterEach(async () => {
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
    expect(missRes.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(missRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(missRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(missRes.headers.get('Content-Disposition')).toMatch(/^inline;/);
    const outBytes1 = Buffer.from(await missRes.arrayBuffer());
    expect((await sharp(outBytes1).metadata()).format).toBe('jpeg');
    expect((await redisKeyStore.getQuotaUsage(alice.id)).usedToday).toBe(quotaBefore + 1);

    // Second hit: HIT, charges 0 units
    const hitRes = await runSignedUrl(
      buildRunRequest(aId, aSecret, jobA, { cacheKey: 'shared_key_1', exp: futureExp, inline: '1' }),
      { params: Promise.resolve({ id: aId }) }
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('X-FileFairy-Cache')).toBe('HIT');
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
});
