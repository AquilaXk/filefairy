import crypto from 'node:crypto';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Job } from '../src/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { GET as listKeys, POST as createKey } from '../src/app/api/keys/route';
import { GET as getKeyUsage } from '../src/app/api/keys/usage/route';
import { POST as webConvertRoute } from '../src/app/api/convert/route';
import { POST as batchConvertRoute } from '../src/app/api/convert/batch/route';
import { POST as captureJobRoute } from '../src/app/api/capture/jobs/route';
import { POST as fetchUrlRoute } from '../src/app/api/fetch-url/route';
import { GET as listQueueJobs, POST as createQueueJob } from '../src/app/api/queue/jobs/route';
import { DELETE as deleteStorageFile, GET as downloadStorageFile } from '../src/app/api/storage/file/[...key]/route';
import { POST as mergeToolRoute } from '../src/app/api/tools/merge/route';
import { POST as inspectArchiveRoute } from '../src/app/api/v1/archives/inspect/route';
import { POST as convertRoute } from '../src/app/api/v1/convert/route';
import { GET as listJobs, POST as createJob } from '../src/app/api/v1/jobs/route';
import { GET as getJob } from '../src/app/api/v1/jobs/[id]/route';
import { GET as getOcrLanguages } from '../src/app/api/v1/ocr/languages/route';
import { GET as listPresets } from '../src/app/api/v1/presets/route';
import { GET as listSandboxHashes, POST as registerSandboxHash } from '../src/app/api/v1/sandbox/hashes/route';
import { DELETE as deleteSandboxHash } from '../src/app/api/v1/sandbox/hashes/[hash]/route';
import { GET as listSignedUrls } from '../src/app/api/v1/signed-urls/route';
import { GET as listCredentials } from '../src/app/api/v1/storage/credentials/route';
import { HEAD as headUpload, POST as createUpload } from '../src/app/api/v1/uploads/[[...id]]/route';
import { GET as listWatchedSources } from '../src/app/api/v1/watched-sources/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import {
  MAX_SANDBOX_FILE_BYTES,
  MAX_SANDBOX_HASHES_PER_ACCOUNT,
  sandboxHashStore,
} from '../src/lib/api-keys/sandbox-hashes';
import { SANDBOX_HOURLY_RATE_LIMIT, validateApiAccess } from '../src/lib/api-keys/guard';
import { createSessionToken } from '../src/lib/auth/session';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { userStore } from '../src/lib/auth/user-store';
import type { User } from '../src/lib/auth/types';
import { processGraphNodeJob } from '../src/lib/queue/graph/node-executor';
import { s3Storage } from '../src/lib/storage/s3-storage';

const ORIGIN = 'https://easyconvert.app';

async function makeUserWithKeys(label: string, tier: 'free' | 'paid' = 'free') {
  const email = `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@sandbox.test`;
  const user: User = userStore.sanitizeUser(
    await userStore.createUser({ email, name: label, tier, emailVerified: true })
  );
  const sessionToken = createSessionToken(user);
  const cookieHeader = `easyconvert_session=${sessionToken}`;
  const live = await redisKeyStore.generateApiKey(user.id, `${label}-live`, {
    scopes: ['convert:read', 'convert:write'],
  });
  const sandbox = await redisKeyStore.generateApiKey(user.id, `${label}-sandbox`, {
    scopes: ['convert:read', 'convert:write'],
    sandbox: true,
  });
  return { user, cookieHeader, live, sandbox };
}

function makeGraphNodeJob(
  overrides: Partial<ConversionJobData> & { graphNode: Record<string, unknown> }
): Job<ConversionJobData, ConversionJobResult> {
  const graphId = overrides.graphId ?? `g_sbx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const graphNodeId = overrides.graphNodeId ?? 'node1';
  return {
    id: `${graphId}:${graphNodeId}`,
    data: {
      jobId: `${graphId}:${graphNodeId}`,
      originalFilename: 'sample.png',
      sourceFormat: 'png',
      targetFormat: 'jpg',
      fileSize: 0,
      options: {},
      graphId,
      graphNodeId,
      inputArtifacts: [],
      ...overrides,
      graphNode: overrides.graphNode as never,
    },
    opts: { attempts: 1 },
    attemptsMade: 1,
    signal: new AbortController().signal,
    log: async () => undefined,
    updateProgress: async () => undefined,
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
}

describe('Sandbox API mode (ff_sandbox_ keys + test hash allowlist)', () => {
  let pngSample: Buffer;
  let pngAlt: Buffer;
  let pngMd5: string;
  let pngSha256: string;

  beforeEach(async () => {
    sandboxHashStore.clearInMemoryForTest();
    pngSample = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();
    pngAlt = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 1 } },
    })
      .png()
      .toBuffer();
    pngMd5 = crypto.createHash('md5').update(pngSample).digest('hex');
    pngSha256 = crypto.createHash('sha256').update(pngSample).digest('hex');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    sandboxHashStore.clearInMemoryForTest();
  });

  it('creates sandbox keys with ff_sandbox_ prefix, exposes sandbox boolean in public views, and preserves prefix on rotate', async () => {
    const { user, cookieHeader } = await makeUserWithKeys('create_key');

    const postSandbox = await createKey(
      new NextRequest(`${ORIGIN}/api/keys`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acceptedTermsVersion: TERMS_VERSION,
          name: 'CI Sandbox Key',
          scopes: ['convert:read', 'convert:write'],
          sandbox: true,
        }),
      })
    );
    expect(postSandbox.status).toBe(200);
    const createdJson = await postSandbox.json();
    expect(createdJson.secretKey).toMatch(/^ff_sandbox_[0-9a-f]{48}$/);
    expect(createdJson.key.sandbox).toBe(true);
    expect(createdJson.key.prefix).toMatch(/^ff_sandbox_/);

    const postBadType = await createKey(
      new NextRequest(`${ORIGIN}/api/keys`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acceptedTermsVersion: TERMS_VERSION,
          name: 'Invalid Sandbox Key',
          sandbox: 'yes',
        }),
      })
    );
    expect(postBadType.status).toBe(400);

    const listRes = await listKeys(
      new NextRequest(`${ORIGIN}/api/keys`, {
        headers: { Cookie: cookieHeader },
      })
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    const liveView = listJson.keys.find((k: { name: string }) => k.name.endsWith('-live'));
    const sbxView = listJson.keys.find((k: { name: string }) => k.name === 'CI Sandbox Key');
    expect(liveView.sandbox).toBe(false);
    expect(sbxView.sandbox).toBe(true);

    const rotated = await redisKeyStore.rotateApiKey(user.id, createdJson.key.id);
    expect(rotated).not.toBeNull();
    expect(rotated!.newSecretKey).toMatch(/^ff_sandbox_[0-9a-f]{48}$/);
    expect(rotated!.key.sandbox).toBe(true);
  });

  it('manages per-account hash allowlist CRUD, enforces 32-entry cap, and isolates tenants', async () => {
    const alice = await makeUserWithKeys('alice_hashes');
    const bob = await makeUserWithKeys('bob_hashes');

    // Reject invalid hash and control characters in label
    const badHash = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'not-a-hex-digest' }),
      })
    );
    expect(badHash.status).toBe(400);
    expect(badHash.headers.get('X-FileFairy-Sandbox')).toBe('true');

    const badLabel = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: pngMd5, label: 'bad\nlabel' }),
      })
    );
    expect(badLabel.status).toBe(400);

    // Register MD5 in uppercase -> normalized lowercase
    const regMd5 = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: pngMd5.toUpperCase(), label: 'sample.png md5' }),
      })
    );
    expect(regMd5.status).toBe(201);
    const md5Json = await regMd5.json();
    expect(md5Json.entry.hash).toBe(pngMd5);
    expect(md5Json.entry.algorithm).toBe('md5');
    expect(md5Json.entry.label).toBe('sample.png md5');

    // Fill remaining 31 slots to reach 32 cap
    for (let i = 1; i < MAX_SANDBOX_HASHES_PER_ACCOUNT; i++) {
      const extraSha = crypto.createHash('sha256').update(`entry-${i}`).digest('hex');
      const r = await registerSandboxHash(
        new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${alice.sandbox.secretKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash: extraSha }),
        })
      );
      expect(r.status).toBe(201);
    }

    // Re-updating an existing hash label stays allowed at 32/32
    const updateExisting = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: pngMd5, label: 'updated label' }),
      })
    );
    expect(updateExisting.status).toBe(201);

    // 33rd unique hash returns 409 Conflict
    const overCap = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: pngSha256 }),
      })
    );
    expect(overCap.status).toBe(409);

    // Bob cannot see or delete Alice's hashes
    const bobList = await listSandboxHashes(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        headers: { Authorization: `Bearer ${bob.sandbox.secretKey}` },
      })
    );
    expect(bobList.status).toBe(200);
    expect((await bobList.json()).hashes).toHaveLength(0);

    const bobDelete = await deleteSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes/${pngMd5}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${bob.sandbox.secretKey}` },
      }),
      { params: Promise.resolve({ hash: pngMd5 }) }
    );
    expect(bobDelete.status).toBe(404);

    // Alice deletes her own MD5 hash
    const aliceDelete = await deleteSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes/${pngMd5}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${alice.sandbox.secretKey}` },
      }),
      { params: Promise.resolve({ hash: pngMd5 }) }
    );
    expect(aliceDelete.status).toBe(200);
  });

  it('enforces hash allowlist, 5 MiB size limit, 0 quota charge, and exhausted-quota bypass on /api/v1/convert', async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    const { user, live, sandbox } = await makeUserWithKeys('convert_sbx', 'free');

    // Unregistered file fails closed with 403
    const formUnreg = new FormData();
    formUnreg.set('file', new File([new Uint8Array(pngSample)], 'sample.png', { type: 'image/png' }));
    formUnreg.set('targetFormat', 'jpg');
    const unregRes = await convertRoute(
      new NextRequest(`${ORIGIN}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}` },
        body: formUnreg,
      })
    );
    expect(unregRes.status).toBe(403);
    expect(unregRes.headers.get('X-FileFairy-Sandbox')).toBe('true');
    const unregJson = await unregRes.json();
    expect(unregJson.code).toBe('sandbox_file_not_allowed');

    // Oversized file (> 5 MiB) returns 413
    const oversizedBuf = Buffer.alloc(MAX_SANDBOX_FILE_BYTES + 1024, 0x41);
    const formBig = new FormData();
    formBig.set('file', new File([new Uint8Array(oversizedBuf)], 'big.txt', { type: 'text/plain' }));
    formBig.set('targetFormat', 'html');
    const bigRes = await convertRoute(
      new NextRequest(`${ORIGIN}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}` },
        body: formBig,
      })
    );
    expect(bigRes.status).toBe(413);
    expect(bigRes.headers.get('X-FileFairy-Sandbox')).toBe('true');

    // Register MD5 for pngSample
    const regRes = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: pngMd5 }),
      })
    );
    expect(regRes.status).toBe(201);

    const quotaBefore = await redisKeyStore.getQuotaUsage(user.id);

    // Registered file converts successfully and deducts 0 quota units
    const formOk = new FormData();
    formOk.set('file', new File([new Uint8Array(pngSample)], 'sample.png', { type: 'image/png' }));
    formOk.set('targetFormat', 'jpg');
    const okRes = await convertRoute(
      new NextRequest(`${ORIGIN}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}` },
        body: formOk,
      })
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('X-FileFairy-Sandbox')).toBe('true');
    const okJson = await okRes.json();
    expect(okJson.success).toBe(true);
    expect(okJson.targetFormat).toBe('jpg');

    const quotaAfter = await redisKeyStore.getQuotaUsage(user.id);
    expect(quotaAfter.remaining).toBe(quotaBefore.remaining);
    expect(quotaAfter.usedToday).toBe(quotaBefore.usedToday);

    // Exhaust account daily quota completely -> live key gets 429, sandbox key with SHA-256 still works!
    while (true) {
      const resv = await redisKeyStore.reserveQuota(user.id, 1);
      if (!resv.allowed) break;
      await redisKeyStore.commitQuota(resv.reservationId!);
    }
    expect((await redisKeyStore.getQuotaUsage(user.id)).remaining).toBe(0);

    const formLive = new FormData();
    formLive.set('file', new File([new Uint8Array(pngSample)], 'sample.png', { type: 'image/png' }));
    formLive.set('targetFormat', 'jpg');
    const liveExhaustedRes = await convertRoute(
      new NextRequest(`${ORIGIN}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${live.secretKey}` },
        body: formLive,
      })
    );
    expect(liveExhaustedRes.status).toBe(429);

    // Replace MD5 with SHA-256 of pngAlt and verify SHA-256 allowlist match also works cleanly when quota is 0
    const altSha256 = crypto.createHash('sha256').update(pngAlt).digest('hex');
    const regSha = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: altSha256 }),
      })
    );
    expect(regSha.status).toBe(201);

    const formSha = new FormData();
    formSha.set('file', new File([new Uint8Array(pngAlt)], 'alt.png', { type: 'image/png' }));
    formSha.set('targetFormat', 'webp');
    const shaOkRes = await convertRoute(
      new NextRequest(`${ORIGIN}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}` },
        body: formSha,
      })
    );
    expect(shaOkRes.status).toBe(200);
    expect(shaOkRes.headers.get('X-FileFairy-Sandbox')).toBe('true');
  });

  it('enforces sandbox checks on /api/v1/jobs (headers, 0 quota, inline validation) and fail-closed worker execution', async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    const { user, sandbox } = await makeUserWithKeys('jobs_sbx', 'paid');

    // Exhaust quota completely before running sandbox job
    const quotaStart = await redisKeyStore.getQuotaUsage(user.id);
    if (quotaStart.remaining > 0) {
      const r = await redisKeyStore.reserveQuota(user.id, quotaStart.remaining);
      if (r.reservationId) {
        await redisKeyStore.commitQuota(r.reservationId);
      }
    }

    // 1. Unregistered inline import.base64 fails closed at /api/v1/jobs with 403
    const unregJobRes = await createJob(
      new NextRequest(`${ORIGIN}/api/v1/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graph: {
            nodes: {
              src: { op: 'import.base64', file: pngSample.toString('base64'), filename: 'sample.png' },
              conv: { op: 'convert', input: 'src', targetFormat: 'jpg' },
              out: { op: 'export.internal', input: 'conv' },
            },
          },
        }),
      })
    );
    expect(unregJobRes.status).toBe(403);
    expect(unregJobRes.headers.get('X-FileFairy-Sandbox')).toBe('true');
    expect((await unregJobRes.json()).code).toBe('sandbox_file_not_allowed');

    // 2. Oversized (> 5 MiB) inline import.raw fails with 413
    const hugeRaw = 'A'.repeat(MAX_SANDBOX_FILE_BYTES + 128);
    const hugeJobRes = await createJob(
      new NextRequest(`${ORIGIN}/api/v1/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graph: {
            nodes: {
              src: { op: 'import.raw', file: hugeRaw, filename: 'big.txt' },
              conv: { op: 'convert', input: 'src', targetFormat: 'html' },
              out: { op: 'export.internal', input: 'conv' },
            },
          },
        }),
      })
    );
    expect(hugeJobRes.status).toBe(413);
    expect(hugeJobRes.headers.get('X-FileFairy-Sandbox')).toBe('true');

    // 3. Registered SHA-256 inline import.base64 -> convert -> export.internal accepts with 202 + X-FileFairy-Sandbox
    const regSha = await registerSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: pngSha256 }),
      })
    );
    expect(regSha.status).toBe(201);

    const okJobRes = await createJob(
      new NextRequest(`${ORIGIN}/api/v1/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandbox.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graph: {
            nodes: {
              src: { op: 'import.base64', file: pngSample.toString('base64'), filename: 'sample.png' },
              conv: { op: 'convert', input: 'src', targetFormat: 'jpg' },
              out: { op: 'export.internal', input: 'conv' },
            },
          },
        }),
      })
    );
    expect(okJobRes.status).toBe(202);
    expect(okJobRes.headers.get('X-FileFairy-Sandbox')).toBe('true');
    const okJobJson = await okJobRes.json();
    expect(okJobJson.reservationId).toBeUndefined();

    // 4. Worker node-executor enforcement for sandbox graphs:
    // Allowed stored artifact succeeds
    const allowedKey = `intermediate/sbx_worker_ok/src/0/sample.png`;
    await s3Storage.saveObject(allowedKey, pngSample, 'image/png', 'sample.png', 60_000);
    const convOkJob = makeGraphNodeJob({
      userId: user.id,
      sandbox: true,
      graphNode: { op: 'convert', input: 'src', targetFormat: 'jpg' },
      inputArtifacts: [allowedKey],
    });
    const convOkRes = await processGraphNodeJob(convOkJob, undefined, s3Storage, undefined, { skipScheduler: true });
    expect(convOkRes.status).toBe('completed');
    expect(convOkRes.mimeType).toBe('image/jpeg');

    // Unregistered stored artifact fails closed
    const badKey = `intermediate/sbx_worker_bad/src/0/alt.png`;
    await s3Storage.saveObject(badKey, pngAlt, 'image/png', 'alt.png', 60_000);
    const convBadJob = makeGraphNodeJob({
      userId: user.id,
      sandbox: true,
      graphNode: { op: 'convert', input: 'src', targetFormat: 'jpg' },
      inputArtifacts: [badKey],
    });
    await expect(
      processGraphNodeJob(convBadJob, undefined, s3Storage, undefined, { skipScheduler: true })
    ).rejects.toThrow(/registered/);

    // Oversized stored artifact (> 5 MiB) fails closed
    const bigKey = `intermediate/sbx_worker_big/src/0/big.txt`;
    await s3Storage.saveObject(bigKey, Buffer.alloc(MAX_SANDBOX_FILE_BYTES + 16, 0x42), 'text/plain', 'big.txt', 60_000);
    const convBigJob = makeGraphNodeJob({
      userId: user.id,
      sandbox: true,
      graphNode: { op: 'convert', input: 'src', targetFormat: 'html' },
      inputArtifacts: [bigKey],
    });
    await expect(
      processGraphNodeJob(convBigJob, undefined, s3Storage, undefined, { skipScheduler: true })
    ).rejects.toThrow(/5 MiB/);
  });

  it('enforces the strict per-user hourly rate limit on sandbox API keys', async () => {
    const { sandbox } = await makeUserWithKeys('rate_sbx', 'free');
    const req = () =>
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes`, {
        headers: { Authorization: `Bearer ${sandbox.secretKey}` },
      });

    for (let i = 0; i < SANDBOX_HOURLY_RATE_LIMIT.capacity; i++) {
      const auth = await validateApiAccess(req(), { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
      expect(auth.authorized).toBe(true);
      expect(auth.sandbox).toBe(true);
    }

    const blocked = await validateApiAccess(req(), { requiredUnits: 0, requiredScope: 'convert:read', allowSandbox: true });
    expect(blocked.authorized).toBe(false);
    expect(blocked.status).toBe(429);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(blocked.sandbox).toBe(true);
  });

  it('rejects capture.website in sandbox jobs at both API admission and worker execution', async () => {
    const { user, sandbox } = await makeUserWithKeys('sbx_capture');
    const authHeaders = {
      Authorization: `Bearer ${sandbox.secretKey}`,
      'Content-Type': 'application/json',
    };

    const res = await createJob(
      new NextRequest(`${ORIGIN}/api/v1/jobs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          tasks: {
            cap: { operation: 'capture/website', url: 'https://example.com', output_format: 'pdf' },
            exp: { operation: 'export/url', input: 'cap' },
          },
        }),
      })
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('X-FileFairy-Sandbox')).toBe('true');
    const body = await res.json();
    expect(body.code).toBe('sandbox_file_not_allowed');
    expect((await redisKeyStore.getQuotaUsage(user.id)).usedToday).toBe(0);

    const captureNodeJob = makeGraphNodeJob({
      userId: user.id,
      sandbox: true,
      graphNode: { op: 'capture.website', url: 'https://example.com', targetFormat: 'pdf' },
    });
    await expect(
      processGraphNodeJob(captureNodeJob, undefined, s3Storage, undefined, { skipScheduler: true })
    ).rejects.toThrow(/capture\.website/i);
  });

  it('rejects sandbox keys on non-sandbox routes with 403 sandbox_route_not_allowed while permitting sandbox routes', async () => {
    const { user, sandbox } = await makeUserWithKeys('sbx_routes', 'paid');
    const authHeaders = { Authorization: `Bearer ${sandbox.secretKey}` };

    const deniedResponses = await Promise.all([
      webConvertRoute(new NextRequest(`${ORIGIN}/api/convert`, { method: 'POST', headers: authHeaders })),
      batchConvertRoute(new NextRequest(`${ORIGIN}/api/convert/batch`, { method: 'POST', headers: authHeaders })),
      createQueueJob(new NextRequest(`${ORIGIN}/api/queue/jobs`, { method: 'POST', headers: authHeaders })),
      listQueueJobs(new NextRequest(`${ORIGIN}/api/queue/jobs`, { method: 'GET', headers: authHeaders })),
      captureJobRoute(new NextRequest(`${ORIGIN}/api/capture/jobs`, { method: 'POST', headers: authHeaders })),
      mergeToolRoute(new NextRequest(`${ORIGIN}/api/tools/merge`, { method: 'POST', headers: authHeaders })),
      inspectArchiveRoute(new NextRequest(`${ORIGIN}/api/v1/archives/inspect`, { method: 'POST', headers: authHeaders })),
      fetchUrlRoute(new NextRequest(`${ORIGIN}/api/fetch-url`, { method: 'POST', headers: authHeaders })),
      listSignedUrls(new NextRequest(`${ORIGIN}/api/v1/signed-urls`, { method: 'GET', headers: authHeaders })),
      listPresets(new NextRequest(`${ORIGIN}/api/v1/presets`, { method: 'GET', headers: authHeaders })),
      listWatchedSources(new NextRequest(`${ORIGIN}/api/v1/watched-sources`, { method: 'GET', headers: authHeaders })),
      listCredentials(new NextRequest(`${ORIGIN}/api/v1/storage/credentials`, { method: 'GET', headers: authHeaders })),
    ]);

    for (const resp of deniedResponses) {
      expect(resp.status).toBe(403);
      expect(resp.headers.get('content-type')).toContain('application/problem+json');
      const json = await resp.json();
      expect(json.code).toBe('sandbox_route_not_allowed');
    }

    // Permitted read/upload/usage/result-download routes continue working with sandbox key
    const allowedReads = await Promise.all([
      getKeyUsage(new NextRequest(`${ORIGIN}/api/keys/usage`, { method: 'GET', headers: authHeaders })),
      listJobs(new NextRequest(`${ORIGIN}/api/v1/jobs`, { method: 'GET', headers: authHeaders })),
      headUpload(new NextRequest(`${ORIGIN}/api/v1/uploads/missing_sbx_upload`, { method: 'HEAD', headers: authHeaders }), {
        params: Promise.resolve({ id: ['missing_sbx_upload'] }),
      }),
      getOcrLanguages(new NextRequest(`${ORIGIN}/api/v1/ocr/languages`, { method: 'GET', headers: authHeaders })),
      getJob(new NextRequest(`${ORIGIN}/api/v1/jobs/missing_sbx_job`, { method: 'GET', headers: authHeaders }), {
        params: Promise.resolve({ id: 'missing_sbx_job' }),
      }),
    ]);
    expect(allowedReads[0].status).toBe(200);
    expect(allowedReads[1].status).toBe(200);
    expect(allowedReads[2].status).toBe(404);
    expect(allowedReads[3].status).toBe(200);
    expect(allowedReads[4].status).toBe(404);

    // Sandbox TUS upload creation + download route for an owned file works
    const upRes = await createUpload(
      new NextRequest(`${ORIGIN}/api/v1/uploads`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(pngSample.length),
        },
      }),
      { params: Promise.resolve({}) }
    );
    expect(upRes.status).toBe(201);

    const sandboxDownload = await redisKeyStore.generateApiKey(user.id, 'sbx-dl', {
      scopes: ['convert:read', 'convert:write', 'storage:download'],
      sandbox: true,
    });
    const downloadHeaders = { Authorization: `Bearer ${sandboxDownload.secretKey}` };

    const ownedKey = `uploads/${user.id}/sample_sbx_${Date.now()}.png`;
    await s3Storage.saveObject(ownedKey, pngSample, 'image/png', 'sample.png', 60_000);
    const dlRes = await downloadStorageFile(
      new NextRequest(`${ORIGIN}/api/storage/file/${ownedKey}`, { method: 'GET', headers: downloadHeaders }),
      { params: Promise.resolve({ key: ownedKey.split('/') }) }
    );
    expect(dlRes.status).toBe(200);

    const delStorageRes = await deleteStorageFile(
      new NextRequest(`${ORIGIN}/api/storage/file/${ownedKey}`, { method: 'DELETE', headers: downloadHeaders }),
      { params: Promise.resolve({ key: ownedKey.split('/') }) }
    );
    expect(delStorageRes.status).toBe(403);
    expect((await delStorageRes.json()).code).toBe('sandbox_route_not_allowed');
  });

  it('returns 400 Problem Details on malformed URL encoding in DELETE /api/v1/sandbox/hashes/[hash]', async () => {
    const { sandbox } = await makeUserWithKeys('sbx_bad_enc');
    const res = await deleteSandboxHash(
      new NextRequest(`${ORIGIN}/api/v1/sandbox/hashes/%E0%A4%A`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sandbox.secretKey}` },
      }),
      { params: Promise.resolve({ hash: '%E0%A4%A' }) }
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = await res.json();
    expect(body.status).toBe(400);
  });
});
