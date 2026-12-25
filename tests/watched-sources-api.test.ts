import crypto from 'node:crypto';
import Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as v1WatchesGet, POST as v1WatchesPost } from '../src/app/api/v1/watched-sources/route';
import { PATCH as v1PresetPatch } from '../src/app/api/v1/presets/[id]/route';
import {
  DELETE as v1WatchDelete,
  GET as v1WatchGet,
  PATCH as v1WatchPatch,
} from '../src/app/api/v1/watched-sources/[id]/route';
import { POST as v1WatchPoll } from '../src/app/api/v1/watched-sources/[id]/poll/route';
import { GET as getOpenApi } from '../src/app/api/v1/openapi.json/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { eraseAccount, planAccountErasure } from '../src/lib/auth/erase-account';
import { userStore } from '../src/lib/auth/user-store';
import { FREE_DAILY_CREDITS } from '../src/lib/plan-limits';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { presetStore, PresetStoreUnavailableError } from '../src/lib/presets';
import { graphScheduler } from '../src/lib/queue/graph';
import * as nodeJobs from '../src/lib/queue/graph/node-jobs';
import { processConversionJob, resourceQueues } from '../src/lib/queue/conversion-queue';
import { Worker } from '../src/lib/queue/bullmq-engine';
import * as workerPresence from '../src/lib/queue/worker-presence';
import { dispatchWatchedSourcePoll } from '../src/lib/queue/wait-for-job';
import { ConversionFailedError, type ConversionJobData, type ConversionJobResult } from '../src/lib/types';
import * as leaderLock from '../src/lib/redis/leader-lock';
import { resetLocalSweepLocksForTests } from '../src/lib/redis/leader-lock';
import { S3StorageAdapter } from '../src/lib/storage/adapters/s3';
import { credentialsVault } from '../src/lib/storage/credentials-vault';
import {
  hasWatchLoopRisk,
  listWatchedSourceFiles,
  MAX_CONSECUTIVE_FAILURES,
  MAX_FILES_PER_WATCH_LISTING,
  MAX_JOBS_PER_WATCH_TICK,
  MAX_SEEN_KEYS_PER_WATCH,
  MAX_WATCHED_SOURCES_PER_ACCOUNT,
  MAX_WATCHED_SOURCES_PER_WORKER_TICK,
  pollWatchedSource,
  readWatchedSourcesPollSettings,
  resolvePresetEffectiveTargetFormat,
  runWatchedSourcesPollTick,
  startWatchedSourcesPoller,
  stopWatchedSourcesPoller,
  watchedSourceStore,
  WatchedSourceStoreUnavailableError,
} from '../src/lib/watched-sources';

const BASE_URL = 'http://localhost:3000';

async function createAccount(label: string, tier: 'free' | 'paid' = 'paid') {
  const user = await userStore.createUser({
    email: `${label}-${crypto.randomUUID()}@watched.test`,
    name: `Watch ${label}`,
    tier,
    emailVerified: true,
    acceptedTermsVersion: TERMS_VERSION,
  });
  const generated = await redisKeyStore.generateApiKey(user.id, `${label}-key`, { scopes: ['*'] });
  return { user, apiKey: generated.secretKey };
}

function jsonRequest(pathname: string, method: string, apiKey: string, body?: unknown): NextRequest {
  return new NextRequest(`${BASE_URL}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

async function storeS3Cred(userId: string, bucket: string): Promise<string> {
  return credentialsVault.store(userId, {
    type: 's3',
    bucket,
    accessKeyId: 'AKIAWATCH1234567890',
    secretAccessKey: 'watch-secret-access-key',
    region: 'us-east-1',
  });
}

function buildS3ListXml(items: ReadonlyArray<{ key: string; size: number }>, truncated = false): string {
  const contents = items
    .map((item) => `<Contents><Key>${item.key}</Key><Size>${item.size}</Size></Contents>`)
    .join('');
  const token = truncated ? '<NextContinuationToken>tok-next</NextContinuationToken>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>${token}${contents}</ListBucketResult>`;
}

describe('Watched Sources API, infinite-loop guard, quota enforcement, and worker poller', () => {
  beforeEach(() => {
    redisKeyStore.setRedisClient(null);
    redisKeyStore.resetStore();
    userStore.setRedisClient(null);
    userStore.resetStore();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
    watchedSourceStore.setRedisClient(null);
    watchedSourceStore.resetStore();
    resetLocalSweepLocksForTests();
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
    vi.stubEnv('JOB_SECRET_KEK', 'k'.repeat(64));
    vi.stubEnv('WEBHOOK_SECRET_KEK', 'w'.repeat(64));
  });

  afterEach(() => {
    stopWatchedSourcesPoller();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    watchedSourceStore.setRedisClient(null);
    watchedSourceStore.resetStore();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
  });

  it('validates CRUD lifecycle, credential ownership, http exclusion, SSRF webhook blocking, and 20-source cap', async () => {
    const owner = await createAccount('owner');
    const foreign = await createAccount('foreign');
    const srcCred = await storeS3Cred(owner.user.id, 'src-bucket');
    const destCred = await storeS3Cred(owner.user.id, 'dest-bucket');
    const foreignCred = await storeS3Cred(foreign.user.id, 'foreign-bucket');
    const httpCred = await credentialsVault.store(owner.user.id, { type: 'http', url: 'https://93.184.215.14/hook' });

    // 1. Refuse foreign credentials, non-listable http credentials, and private webhook URLs.
    expect(
      (await v1WatchesPost(
        jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
          name: 'Foreign cred',
          source: { credentialId: foreignCred, prefix: 'in/' },
          action: { targetFormat: 'json' },
          destination: { credentialId: destCred, prefix: 'out/' },
        })
      )).status
    ).toBe(400);

    expect(
      (await v1WatchesPost(
        jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
          name: 'HTTP cred',
          source: { credentialId: httpCred, prefix: 'in/' },
          action: { targetFormat: 'json' },
          destination: { credentialId: destCred, prefix: 'out/' },
        })
      )).status
    ).toBe(400);

    const ssrfRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Loopback webhook',
        source: { credentialId: srcCred, prefix: 'in/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: destCred, prefix: 'out/' },
        webhookUrl: 'http://127.0.0.1:8080/hook',
        webhookSecret: 'whsec_ssrf_test',
      })
    );
    expect(ssrfRes.status).toBe(400);
    expect((await ssrfRes.json()).code).toBe('watched_source_webhook_blocked');

    // 2. Refuse inline secret inside action.options.
    const secretActionRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Inline password',
        source: { credentialId: srcCred, prefix: 'in/' },
        action: { targetFormat: 'pdf', options: { protect: { userPassword: 'secret' } } },
        destination: { credentialId: destCred, prefix: 'out/' },
      })
    );
    expect(secretActionRes.status).toBe(400);
    expect((await secretActionRes.json()).code).toBe('watched_source_secret_forbidden');

    // 3. Enforce webhookUrl <-> webhookSecret parity, encryption at rest, redaction, and CRUD lifecycle.
    const urlWithoutSecretRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Missing secret',
        source: { credentialId: srcCred, prefix: 'incoming/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: destCred, prefix: 'converted/' },
        webhookUrl: 'https://93.184.215.14/watched-hook',
      })
    );
    expect(urlWithoutSecretRes.status).toBe(400);

    const secretWithoutUrlRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Orphan secret',
        source: { credentialId: srcCred, prefix: 'incoming/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: destCred, prefix: 'converted/' },
        webhookSecret: 'whsec_orphan_secret',
      })
    );
    expect(secretWithoutUrlRes.status).toBe(400);

    const plainWebhookSecret = 'whsec_create_watched_secret_001';
    const createRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Invoices Watcher',
        source: { credentialId: srcCred, prefix: 'incoming/', includeExtensions: ['csv'] },
        action: { targetFormat: 'json', options: { delimiter: ',' } },
        destination: { credentialId: destCred, prefix: 'converted/' },
        pollIntervalSeconds: 120,
        webhookUrl: 'https://93.184.215.14/watched-hook',
        webhookSecret: plainWebhookSecret,
      })
    );
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();
    const watchId = createdBody.watchedSource.id as string;
    expect(watchId).toMatch(/^ws_[a-f0-9]{32}$/);
    expect(createdBody.watchedSource.pollIntervalSeconds).toBe(120);
    expect(createdBody.watchedSource.hasWebhookSecret).toBe(true);
    expect(createdBody.watchedSource.webhookSecret).toBeUndefined();

    const storedWatch = await watchedSourceStore.get(watchId, owner.user.id);
    expect(storedWatch?.webhookSecret).toBeDefined();
    expect(storedWatch?.webhookSecret).not.toBe(plainWebhookSecret);
    expect(storedWatch?.webhookSecret?.startsWith('enc:wh:v2:')).toBe(true);

    const listBody = await (await v1WatchesGet(jsonRequest('/api/v1/watched-sources', 'GET', owner.apiKey))).json();
    expect(listBody.watchedSources[0].hasWebhookSecret).toBe(true);
    expect(listBody.watchedSources[0].webhookSecret).toBeUndefined();

    // PATCH updating webhookUrl keeps existing encrypted secret; clearing webhookUrl removes both.
    const patchUrlRes = await v1WatchPatch(
      jsonRequest(`/api/v1/watched-sources/${watchId}`, 'PATCH', owner.apiKey, {
        webhookUrl: 'https://93.184.215.14/watched-hook-v2',
      }),
      { params: Promise.resolve({ id: watchId }) }
    );
    expect(patchUrlRes.status).toBe(200);
    const patchUrlBody = await patchUrlRes.json();
    expect(patchUrlBody.watchedSource.hasWebhookSecret).toBe(true);
    expect(patchUrlBody.watchedSource.webhookSecret).toBeUndefined();

    const clearHookRes = await v1WatchPatch(
      jsonRequest(`/api/v1/watched-sources/${watchId}`, 'PATCH', owner.apiKey, {
        webhookUrl: null,
      }),
      { params: Promise.resolve({ id: watchId }) }
    );
    expect(clearHookRes.status).toBe(200);
    const clearHookBody = await clearHookRes.json();
    expect(clearHookBody.watchedSource.hasWebhookSecret).toBe(false);
    expect(clearHookBody.watchedSource.webhookUrl).toBeUndefined();
    expect((await watchedSourceStore.get(watchId, owner.user.id))?.webhookSecret).toBeUndefined();

    expect(
      (await v1WatchGet(jsonRequest(`/api/v1/watched-sources/${watchId}`, 'GET', foreign.apiKey), {
        params: Promise.resolve({ id: watchId }),
      })).status
    ).toBe(404);

    // 4. Enforce 20-source per-account limit -> 409 Conflict.
    for (let i = 1; i < MAX_WATCHED_SOURCES_PER_ACCOUNT; i += 1) {
      await watchedSourceStore.create(owner.user.id, {
        name: `Extra ${i}`,
        enabled: true,
        seedExisting: true,
        source: { credentialId: srcCred, prefix: `in-${i}/` },
        action: { targetFormat: 'json' },
        destination: { credentialId: destCred, prefix: `out-${i}/` },
        pollIntervalSeconds: 300,
      });
    }
    const capRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: '21st source',
        source: { credentialId: srcCred, prefix: 'overflow/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: destCred, prefix: 'out-overflow/' },
      })
    );
    expect(capRes.status).toBe(409);
    expect((await capRes.json()).code).toBe('watched_source_limit_reached');

    const delRes = await v1WatchDelete(
      jsonRequest(`/api/v1/watched-sources/${watchId}`, 'DELETE', owner.apiKey),
      { params: Promise.resolve({ id: watchId }) }
    );
    expect(delRes.status).toBe(204);
  });

  it('prevents infinite loops when source and destination share credentials unless excludePrefix or includeExtensions isolates outputs', async () => {
    const owner = await createAccount('loop');
    const sameCred = await storeS3Cred(owner.user.id, 'shared-bucket');

    expect(
      hasWatchLoopRisk({
        provider: 's3',
        sourceCredentialId: sameCred,
        sourcePrefix: 'inbox/',
        destinationCredentialId: sameCred,
        destinationPrefix: 'inbox/out/',
        targetFormat: 'json',
      })
    ).toBe(true);

    // Refused via HTTP POST (equal prefix and nested prefix).
    for (const destPrefix of ['inbox/', 'inbox/nested/', '']) {
      const res = await v1WatchesPost(
        jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
          name: 'Loop risk',
          source: { credentialId: sameCred, prefix: destPrefix === '' ? '' : 'inbox/' },
          action: { targetFormat: 'json' },
          destination: { credentialId: sameCred, prefix: destPrefix },
        })
      );
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('watched_source_loop_detected');
    }

    // Allowed when excludePrefix strictly covers destination.prefix.
    const withExclude = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Safe exclude',
        source: { credentialId: sameCred, prefix: 'inbox/', excludePrefix: 'inbox/out/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: sameCred, prefix: 'inbox/out/' },
      })
    );
    expect(withExclude.status).toBe(201);

    // Allowed when includeExtensions excludes action.targetFormat.
    const withExts = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Safe ext isolation',
        source: { credentialId: sameCred, prefix: 'inbox/', includeExtensions: ['csv'] },
        action: { targetFormat: 'json' },
        destination: { credentialId: sameCred, prefix: 'inbox/' },
      })
    );
    expect(withExts.status).toBe(201);

    // Refused if includeExtensions includes action.targetFormat.
    const unsafeExts = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Unsafe ext',
        source: { credentialId: sameCred, prefix: 'inbox/', includeExtensions: ['csv', 'json'] },
        action: { targetFormat: 'json' },
        destination: { credentialId: sameCred, prefix: 'inbox/' },
      })
    );
    expect(unsafeExts.status).toBe(400);
    expect((await unsafeExts.json()).code).toBe('watched_source_loop_detected');

    // Compound extensions: includeExtensions: ['gz'] must block targetFormat: 'tar.gz'.
    expect(
      hasWatchLoopRisk({
        provider: 's3',
        sourceCredentialId: sameCred,
        sourcePrefix: 'inbox/',
        includeExtensions: ['gz'],
        destinationCredentialId: sameCred,
        destinationPrefix: 'inbox/',
        targetFormat: 'tar.gz',
      })
    ).toBe(true);
    const compoundLoopRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Compound extension loop',
        source: { credentialId: sameCred, prefix: 'inbox/', includeExtensions: ['gz'] },
        action: { targetFormat: 'tar.gz' },
        destination: { credentialId: sameCred, prefix: 'inbox/' },
      })
    );
    expect(compoundLoopRes.status).toBe(400);
    expect((await compoundLoopRes.json()).code).toBe('watched_source_loop_detected');

    // SFTP source requires non-empty directory prefix.
    const sftpCred = await credentialsVault.store(owner.user.id, {
      type: 'sftp',
      host: '93.184.215.14',
      port: 22,
      username: 'watcher',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----',
    });
    const emptySftpRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Empty SFTP prefix',
        source: { credentialId: sftpCred, prefix: '' },
        action: { targetFormat: 'json' },
        destination: { credentialId: sameCred, prefix: 'out/' },
      })
    );
    expect(emptySftpRes.status).toBe(400);
    const validSftpRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Non-empty SFTP prefix',
        source: { credentialId: sftpCred, prefix: 'incoming' },
        action: { targetFormat: 'json' },
        destination: { credentialId: sameCred, prefix: 'out/' },
      })
    );
    expect(validSftpRes.status).toBe(201);
  });

  it('seeds existing objects without converting, converts new/resized files, enforces 10 jobs/tick and 200 listing cap, and bounds seen history at 10000', async () => {
    const owner = await createAccount('poll-behavior');
    await redisKeyStore.creditPackage(owner.user.id, {
      transactionId: `poll-credits-${crypto.randomUUID()}`,
      credits: 20,
      paid: '100',
      at: Date.now(),
    });
    const srcCred = await storeS3Cred(owner.user.id, 'src-bucket');
    const destCred = await storeS3Cred(owner.user.id, 'dest-bucket');

    const preset = await presetStore.create(owner.user.id, {
      name: 'CSV Tasks Pipeline',
      kind: 'tasks',
      tasks: {
        step_convert: { operation: 'convert', input: 'import', output_format: 'json' },
      },
    });

    const watchRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Seeded S3 Watch',
        seedExisting: true,
        source: { credentialId: srcCred, prefix: 'in/', excludePrefix: 'in/skip/', includeExtensions: ['csv'] },
        action: { presetId: preset.id },
        destination: { credentialId: destCred, prefix: 'out/' },
      })
    );
    expect(watchRes.status).toBe(201);
    const watchId = (await watchRes.json()).watchedSource.id as string;

    let remoteFiles: Array<{ key: string; size: number }> = [
      { key: 'in/old-a.csv', size: 120 },
      { key: 'in/old-b.csv', size: 240 },
      { key: 'in/ignored.png', size: 500 },
      { key: 'in/skip/hidden.csv', size: 300 },
    ];
    const listSpy = vi
      .spyOn(S3StorageAdapter.prototype, 'listObjectsXml')
      .mockImplementation(async (_prefix, page) => {
        expect(page.maxKeys).toBe(MAX_FILES_PER_WATCH_LISTING + 1);
        return buildS3ListXml(remoteFiles, false);
      });

    // Tick 1: seedExisting: true seeds initial matching entries without submitting jobs.
    const seedPoll = await v1WatchPoll(
      jsonRequest(`/api/v1/watched-sources/${watchId}/poll`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: watchId }) }
    );
    expect(seedPoll.status).toBe(200);
    const seedBody = await seedPoll.json();
    expect(seedBody).toEqual({
      success: true,
      polled: true,
      seeded: true,
      discovered: 2,
      triggeredJobIds: [],
      skipped: 2,
    });
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Tick 2: same files -> 0 triggered, 2 skipped, seeded: false.
    const secondPoll = await (
      await v1WatchPoll(jsonRequest(`/api/v1/watched-sources/${watchId}/poll`, 'POST', owner.apiKey), {
        params: Promise.resolve({ id: watchId }),
      })
    ).json();
    expect(secondPoll).toEqual({
      success: true,
      polled: true,
      seeded: false,
      discovered: 2,
      triggeredJobIds: [],
      skipped: 2,
    });

    // Tick 3: 1 new file + 1 resized existing file -> triggers 2 sealed graphs cleanly.
    remoteFiles = [
      { key: 'in/old-a.csv', size: 125 }, // resized!
      { key: 'in/old-b.csv', size: 240 },
      { key: 'in/new-c.csv', size: 410 },
    ];
    const thirdPoll = await (
      await v1WatchPoll(jsonRequest(`/api/v1/watched-sources/${watchId}/poll`, 'POST', owner.apiKey), {
        params: Promise.resolve({ id: watchId }),
      })
    ).json();
    expect(thirdPoll.seeded).toBe(false);
    expect(thirdPoll.discovered).toBe(3);
    expect(thirdPoll.skipped).toBe(1);
    expect(thirdPoll.triggeredJobIds).toHaveLength(2);

    const graphState = await graphScheduler.getGraphState(thirdPoll.triggeredJobIds[0]!);
    expect(graphState?.graph.nodes.import).toMatchObject({ op: 'import.s3', key: 'in/new-c.csv' });
    expect(graphState?.graph.nodes.export).toMatchObject({ op: 'export.s3', prefix: 'out/' });

    // Direct 12-file tick test with seedExisting: false verifies MAX_JOBS_PER_WATCH_TICK = 10 cap.
    const batchWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Backlog Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'backlog/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'out/' },
      pollIntervalSeconds: 300,
    });
    const twelveFiles = Array.from({ length: 12 }, (_, idx) => ({
      key: `backlog/item-${String(idx).padStart(2, '0')}.csv`,
      size: 100 + idx,
    }));
    const poll1 = await pollWatchedSource(batchWatch.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: twelveFiles }),
    });
    expect(poll1?.triggeredJobIds).toHaveLength(MAX_JOBS_PER_WATCH_TICK);
    const poll2 = await pollWatchedSource(batchWatch.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: twelveFiles }),
    });
    expect(poll2?.triggeredJobIds).toHaveLength(2);
    expect(poll2?.skipped).toBe(MAX_JOBS_PER_WATCH_TICK);

    // Bounded seen map evicts oldest keys deterministically above MAX_SEEN_KEYS_PER_WATCH (10,000).
    const overflowEntries = Array.from({ length: MAX_SEEN_KEYS_PER_WATCH + 5 }, (_, idx) => ({
      key: `seen/k-${String(idx).padStart(5, '0')}.csv`,
      size: 10,
    }));
    const finalCount = await watchedSourceStore.markFilesSeen(batchWatch.id, owner.user.id, overflowEntries);
    expect(finalCount).toBe(MAX_SEEN_KEYS_PER_WATCH);
    const seenAfter = await watchedSourceStore.listSeen(batchWatch.id, owner.user.id);
    expect(seenAfter.size).toBe(MAX_SEEN_KEYS_PER_WATCH);
    expect(seenAfter.has('seen/k-00000.csv')).toBe(false);
    expect(seenAfter.has('seen/k-00004.csv')).toBe(false);
    expect(seenAfter.has(`seen/k-${String(MAX_SEEN_KEYS_PER_WATCH + 4).padStart(5, '0')}.csv`)).toBe(true);

    // Verify listWatchedSourceFiles enforces sorting, filtering, and the 200-file cap.
    const listedResult = await listWatchedSourceFiles(
      { credentialId: srcCred, prefix: 'in/', includeExtensions: ['csv'] },
      owner.user.id
    );
    expect(listedResult.entries.map((e) => e.key)).toEqual(['in/new-c.csv', 'in/old-a.csv', 'in/old-b.csv']);

    const tooManyXml = buildS3ListXml(
      Array.from({ length: MAX_FILES_PER_WATCH_LISTING + 1 }, (_, i) => ({
        key: `in/f-${i}.csv`,
        size: 10,
      })),
      true
    );
    listSpy.mockResolvedValueOnce(tooManyXml);
    await expect(
      listWatchedSourceFiles({ credentialId: srcCred, prefix: 'in/' }, owner.user.id)
    ).rejects.toThrow(/200/);
  });

  it('enforces real account conversion quota, stops without marking unseen files when exhausted, auto-pauses at 10 failures, and supports leader-locked worker ticks', async () => {
    const owner = await createAccount('quota-free', 'free');
    const srcCred = await storeS3Cred(owner.user.id, 'quota-src');
    const destCred = await storeS3Cred(owner.user.id, 'quota-dest');

    // Leave caller with exactly 1 credit remaining via real reserve + commit.
    for (let i = 0; i < FREE_DAILY_CREDITS - 1; i += 1) {
      const reserved = await redisKeyStore.reserveQuota(owner.user.id, 1);
      expect(reserved.allowed).toBe(true);
      await redisKeyStore.commitQuota(reserved.reservationId!);
    }
    expect((await redisKeyStore.getQuotaUsage(owner.user.id)).remaining).toBe(1);

    const watch = await watchedSourceStore.create(owner.user.id, {
      name: 'Quota Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'q/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'q-out/' },
      pollIntervalSeconds: 60,
    });

    const threeFiles = [
      { key: 'q/01.csv', size: 10 },
      { key: 'q/02.csv', size: 10 },
      { key: 'q/03.csv', size: 10 },
    ];
    const firstTick = await pollWatchedSource(watch.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: threeFiles }),
    });
    expect(firstTick?.triggeredJobIds).toHaveLength(1);
    expect(firstTick?.lastError).toBe('Quota exhausted');
    expect((await redisKeyStore.getQuotaUsage(owner.user.id)).remaining).toBe(0);

    // Only file #1 was marked seen; #2 and #3 stay unseen so topping up promo credits processes them.
    const seenAfterExhaust = await watchedSourceStore.listSeen(watch.id, owner.user.id);
    expect([...seenAfterExhaust.keys()]).toEqual(['q/01.csv']);

    await redisKeyStore.creditPackage(owner.user.id, {
      transactionId: `promo-${crypto.randomUUID()}`,
      credits: 5,
      paid: '50',
      at: Date.now(),
    });
    const resumedTick = await pollWatchedSource(watch.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: threeFiles }),
    });
    expect(resumedTick?.triggeredJobIds).toHaveLength(2);
    expect(resumedTick?.skipped).toBe(1);
    expect(resumedTick?.lastError).toBeUndefined();

    // Auto-pause at MAX_CONSECUTIVE_FAILURES = 10 and sanitize server paths in lastError.
    for (let attempt = 1; attempt <= MAX_CONSECUTIVE_FAILURES; attempt += 1) {
      const failRes = await pollWatchedSource(watch.id, owner.user.id, {
        listFiles: async () => {
          throw new Error(`ECONNREFUSED reading /opt/easyconvert/secrets/${attempt}`);
        },
      });
      expect(failRes?.lastError?.includes('/opt/easyconvert')).toBe(false);
    }
    const paused = await watchedSourceStore.get(watch.id, owner.user.id);
    expect(paused?.enabled).toBe(false);
    expect(paused?.consecutiveFailures).toBe(MAX_CONSECUTIVE_FAILURES);

    // Paused watch is skipped during worker ticks; PATCH enabled:true resets consecutiveFailures to 0.
    const pausedTickReport = await runWatchedSourcesPollTick({ now: () => Date.now() + 3_600_000 });
    expect(pausedTickReport.polledSources).toBe(0);

    const reEnabledRes = await v1WatchPatch(
      jsonRequest(`/api/v1/watched-sources/${watch.id}`, 'PATCH', owner.apiKey, { enabled: true }),
      { params: Promise.resolve({ id: watch.id }) }
    );
    expect(reEnabledRes.status).toBe(200);
    const reEnabledBody = await reEnabledRes.json();
    expect(reEnabledBody.watchedSource.enabled).toBe(true);
    expect(reEnabledBody.watchedSource.consecutiveFailures).toBe(0);
    expect(reEnabledBody.watchedSource.lastError).toBeUndefined();

    // Worker tick runs up to 25 due sources under leader lock.
    const baseNow = Date.now() + 7_200_000;
    for (let i = 0; i < MAX_WATCHED_SOURCES_PER_WORKER_TICK + 4; i += 1) {
      const extraUser = await createAccount(`worker-${i}`);
      const c1 = await storeS3Cred(extraUser.user.id, `w-src-${i}`);
      const c2 = await storeS3Cred(extraUser.user.id, `w-dst-${i}`);
      await watchedSourceStore.create(extraUser.user.id, {
        name: `Worker watch ${i}`,
        enabled: true,
        seedExisting: true,
        source: { credentialId: c1, prefix: 'in/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: c2, prefix: 'out/' },
        pollIntervalSeconds: 60,
      });
    }
    // Immediately calling another tick skips due to leader hold; releasing local lock runs the next tick cleanly.
    const heldTickReport = await runWatchedSourcesPollTick({
      now: () => baseNow + 3_600_000,
      listFiles: async () => ({ provider: 's3', entries: [] }),
    });
    expect(heldTickReport.polledSources).toBe(0);

    resetLocalSweepLocksForTests();
    const tickReport = await runWatchedSourcesPollTick({
      now: () => baseNow + 3_600_000,
      listFiles: async () => ({ provider: 's3', entries: [] }),
    });
    expect(tickReport.polledSources).toBe(MAX_WATCHED_SOURCES_PER_WORKER_TICK);

    // Config settings & OpenAPI contract checks.
    vi.stubEnv('WATCHED_SOURCES_POLL_ENABLED', 'false');
    vi.stubEnv('WATCHED_SOURCES_POLL_TICK_MS', '15000');
    expect(readWatchedSourcesPollSettings()).toEqual({ enabled: false, tickMs: 15_000 });
    startWatchedSourcesPoller();
    stopWatchedSourcesPoller();

    const spec = await (await getOpenApi()).json();
    expect(spec.paths['/api/v1/watched-sources'].post.operationId).toBe('createWatchedSourceV1');
    expect(spec.paths['/api/v1/watched-sources/{id}/poll'].post.operationId).toBe('pollWatchedSourceV1');

    // Account erasure removes user's watched sources cleanly.
    const plan = await planAccountErasure(owner.user.id);
    expect(plan?.watchedSourceIds).toEqual([watch.id]);
    const eraseOutcome = await eraseAccount(plan!, { drainMs: 0 });
    expect(eraseOutcome.runningJobIds).toEqual([]);
    expect(await watchedSourceStore.list(owner.user.id)).toEqual([]);
    expect(await watchedSourceStore.listIdsByUser(owner.user.id)).toEqual([]);
  });

  it('passes decrypted webhookSecret to initGraph, rolls back quota on sealGraph failure, and preserves jobId on markFilesSeen error', async () => {
    const owner = await createAccount('seal-webhook');
    await redisKeyStore.creditPackage(owner.user.id, {
      transactionId: `seal-cred-${crypto.randomUUID()}`,
      credits: 5,
      paid: '50',
      at: Date.now(),
    });
    const srcCred = await storeS3Cred(owner.user.id, 'seal-src');
    const destCred = await storeS3Cred(owner.user.id, 'seal-dst');

    const hookSecret = 'whsec_end_to_end_signing_key';
    const watchRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Signed Watch',
        seedExisting: false,
        source: { credentialId: srcCred, prefix: 'in/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: destCred, prefix: 'out/' },
        webhookUrl: 'https://93.184.215.14/hook',
        webhookSecret: hookSecret,
      })
    );
    expect(watchRes.status).toBe(201);
    const createdJson = await watchRes.json();
    expect(createdJson.watchedSource.hasWebhookSecret).toBe(true);
    expect(createdJson.watchedSource.webhookSecret).toBeUndefined();
    const watchId = createdJson.watchedSource.id as string;

    // 1. Verify sealGraph throw runs inside withReservedUnit so quota rolls back immediately (no 90s leak).
    const sealSpy = vi.spyOn(nodeJobs, 'sealGraph').mockImplementationOnce(() => {
      throw new Error('simulated sealGraph failure');
    });
    const beforeSealRemaining = (await redisKeyStore.getQuotaUsage(owner.user.id)).remaining;
    const sealFailTick = await pollWatchedSource(watchId, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'in/one.csv', size: 100 }] }),
    });
    expect(sealSpy).toHaveBeenCalledTimes(1);
    expect(sealFailTick?.triggeredJobIds).toEqual([]);
    expect(sealFailTick?.lastError).toContain('simulated sealGraph failure');
    expect((await redisKeyStore.getQuotaUsage(owner.user.id)).remaining).toBe(beforeSealRemaining);
    expect((await watchedSourceStore.listSeen(watchId, owner.user.id)).size).toBe(0);
    sealSpy.mockRestore();

    // 2. Verify markFilesSeen failure after handOff still returns the submitted jobId and passes decrypted webhookSecret.
    const initSpy = vi.spyOn(graphScheduler, 'initGraph');
    const markSpy = vi.spyOn(watchedSourceStore, 'markFilesSeen').mockRejectedValueOnce(new Error('transient redis HSET'));
    const pollOk = await pollWatchedSource(watchId, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'in/one.csv', size: 100 }] }),
    });
    expect(pollOk?.triggeredJobIds).toHaveLength(1);
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(initSpy.mock.calls[0]?.[2]).toMatchObject({
      webhookUrl: 'https://93.184.215.14/hook',
      webhookSecret: hookSecret,
    });
    markSpy.mockRestore();
    initSpy.mockRestore();
  });

  it('resolves reversed DAG terminal formats, refuses export/* and post-create preset mutations, fails on structural graph errors, isolates compound extensions, and guards suspended/stale watches', async () => {
    const owner = await createAccount('hardening');
    const sameCred = await storeS3Cred(owner.user.id, 'shared-hardening');
    const srcCred = await storeS3Cred(owner.user.id, 'sep-src');
    const destCred = await storeS3Cred(owner.user.id, 'sep-dst');

    // 1. Reversed task key order & fixed-output operations resolve exact terminal format.
    const reversedPreset = await presetStore.create(owner.user.id, {
      name: 'Reversed Keys',
      kind: 'tasks',
      tasks: {
        step_final: { operation: 'convert', input: 'step_first', output_format: 'pdf' },
        step_first: { operation: 'convert', input: 'import', output_format: 'html' },
      },
    });
    expect(resolvePresetEffectiveTargetFormat(reversedPreset)).toBe('pdf');

    const ocrPreset = await presetStore.create(owner.user.id, {
      name: 'OCR Preset',
      kind: 'tasks',
      tasks: { step_ocr: { operation: 'ocr', input: 'import' } },
    });
    expect(resolvePresetEffectiveTargetFormat(ocrPreset)).toBe('pdf');

    const splitPreset = await presetStore.create(owner.user.id, {
      name: 'Split Preset',
      kind: 'tasks',
      tasks: { split: { operation: 'pdf.split-pages', input: 'import' } },
    });
    expect(resolvePresetEffectiveTargetFormat(splitPreset)).toBe('zip');

    const pkgPreset = await presetStore.create(owner.user.id, {
      name: 'Package Preset',
      kind: 'tasks',
      tasks: { pkg: { operation: 'media.package', input: 'import' } },
    });
    expect(resolvePresetEffectiveTargetFormat(pkgPreset)).toBe('zip');

    const metaPreset = await presetStore.create(owner.user.id, {
      name: 'Meta Preset',
      kind: 'tasks',
      tasks: { meta: { operation: 'metadata', input: 'import' } },
    });
    expect(resolvePresetEffectiveTargetFormat(metaPreset)).toBe('json');

    const wmPreset = await presetStore.create(owner.user.id, {
      name: 'WM Preset',
      kind: 'tasks',
      tasks: { wm: { operation: 'pdf.watermark', input: 'import', options: { watermark: { text: 'CONFIDENTIAL' } } } },
    });
    expect(resolvePresetEffectiveTargetFormat(wmPreset)).toBe('pdf');

    // 2. Tasks preset containing export/s3 is refused at watch create (400).
    const exportPreset = await presetStore.create(owner.user.id, {
      name: 'Export Preset',
      kind: 'tasks',
      tasks: {
        conv: { operation: 'convert', input: 'import', output_format: 'json' },
        exp: { operation: 'export/s3', input: 'conv', credential_ref: destCred, prefix: 'other/' },
      },
    });
    const exportWatchRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Export Rejected',
        source: { credentialId: srcCred, prefix: 'in/' },
        action: { presetId: exportPreset.id },
        destination: { credentialId: destCred, prefix: 'out/' },
      })
    );
    expect(exportWatchRes.status).toBe(400);

    // 3. Post-creation preset PATCH introducing a loop fails closed on poll without submitting or marking seen.
    const mutablePreset = await presetStore.create(owner.user.id, {
      name: 'Mutable',
      kind: 'convert',
      targetFormat: 'json',
    });
    const watchRes = await v1WatchesPost(
      jsonRequest('/api/v1/watched-sources', 'POST', owner.apiKey, {
        name: 'Loop Guard Watch',
        seedExisting: false,
        source: { credentialId: sameCred, prefix: 'inbox/', includeExtensions: ['csv'] },
        action: { presetId: mutablePreset.id },
        destination: { credentialId: sameCred, prefix: 'inbox/' },
      })
    );
    expect(watchRes.status).toBe(201);
    const mutableWatchId = (await watchRes.json()).watchedSource.id as string;

    const mutateToCsvRes = await v1PresetPatch(
      jsonRequest(`/api/v1/presets/${mutablePreset.id}`, 'PATCH', owner.apiKey, { targetFormat: 'csv' }),
      { params: Promise.resolve({ id: mutablePreset.id }) }
    );
    expect(mutateToCsvRes.status).toBe(200);
    const mutatedPoll = await pollWatchedSource(mutableWatchId, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'inbox/a.csv', size: 42 }] }),
    });
    expect(mutatedPoll?.triggeredJobIds).toEqual([]);
    expect(mutatedPoll?.lastError).toMatch(/loop/i);
    expect((await watchedSourceStore.listSeen(mutableWatchId, owner.user.id)).size).toBe(0);

    // Mutating preset to export/s3 (bypassing initial watch save) fails poll cleanly too.
    await presetStore.update(mutablePreset.id, owner.user.id, {
      name: 'Mutable',
      kind: 'tasks',
      tasks: {
        conv: { operation: 'convert', input: 'import', output_format: 'json' },
        exp: { operation: 'export/s3', input: 'conv', credential_ref: destCred, prefix: 'out/' },
      },
    });
    const mutatedExportPoll = await pollWatchedSource(mutableWatchId, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'inbox/a.csv', size: 42 }] }),
    });
    expect(mutatedExportPoll?.triggeredJobIds).toEqual([]);
    expect(mutatedExportPoll?.lastError).toMatch(/export/i);
    expect((await watchedSourceStore.get(mutableWatchId, owner.user.id))?.consecutiveFailures).toBe(2);

    // 4. Structural validateJobGraph error during poll is an error (never silent seen skip).
    const brokenPreset = await presetStore.create(owner.user.id, {
      name: 'Broken Graph Preset',
      kind: 'tasks',
      tasks: {
        c1: { operation: 'convert', input: 'import', output_format: 'json' },
      },
    });
    // Force structural failure (missing metadata.set) via store update.
    await presetStore.update(brokenPreset.id, owner.user.id, {
      name: 'Broken Graph Preset',
      kind: 'tasks',
      tasks: {
        mw: { operation: 'metadata/write', input: 'import' },
      },
    });
    const brokenWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Structural Error Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'in/' },
      action: { presetId: brokenPreset.id },
      destination: { credentialId: destCred, prefix: 'out/' },
      pollIntervalSeconds: 60,
    });
    const structPoll = await pollWatchedSource(brokenWatch.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'in/doc.pdf', size: 128 }] }),
    });
    expect(structPoll?.triggeredJobIds).toEqual([]);
    expect(structPoll?.lastError).toBeTruthy();
    expect((await watchedSourceStore.listSeen(brokenWatch.id, owner.user.id)).size).toBe(0);
    expect((await watchedSourceStore.get(brokenWatch.id, owner.user.id))?.consecutiveFailures).toBe(1);

    // 5. Compound extension listing filter matches tar.gz for both ['tar.gz'] and ['gz'], and excludes plain.gz for ['tar.gz'].
    vi.spyOn(S3StorageAdapter.prototype, 'listObjectsXml').mockResolvedValueOnce(
      buildS3ListXml(
        [
          { key: 'in/archive.tar.gz', size: 200 },
          { key: 'in/plain.gz', size: 100 },
        ],
        false
      )
    );
    const compoundList = await listWatchedSourceFiles(
      { credentialId: srcCred, prefix: 'in/', includeExtensions: ['tar.gz'] },
      owner.user.id
    );
    expect(compoundList.entries.map((e) => e.key)).toEqual(['in/archive.tar.gz']);

    // 6. Suspended owner skips polling without converting, and worker tick isolates errors and prunes disabled watches.
    const suspendedUser = await createAccount('suspended');
    const suspSrc = await storeS3Cred(suspendedUser.user.id, 'susp-src');
    const suspDst = await storeS3Cred(suspendedUser.user.id, 'susp-dst');
    const suspWatch = await watchedSourceStore.create(suspendedUser.user.id, {
      name: 'Suspended Owner Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: suspSrc, prefix: 'in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: suspDst, prefix: 'out/' },
      pollIntervalSeconds: 60,
    });
    await userStore.updateUser(suspendedUser.user.id, { suspendedAt: Date.now() });
    const suspPoll = await pollWatchedSource(suspWatch.id, suspendedUser.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'in/a.csv', size: 10 }] }),
    });
    expect(suspPoll?.triggeredJobIds).toEqual([]);
    expect(suspPoll?.lastError).toContain('suspended');

    // Clean stale active member and verify tick isolation across healthy watches.
    resetLocalSweepLocksForTests();
    const healthyUser = await createAccount('healthy-tick');
    const hSrc = await storeS3Cred(healthyUser.user.id, 'h-src');
    const hDst = await storeS3Cred(healthyUser.user.id, 'h-dst');
    const hWatch = await watchedSourceStore.create(healthyUser.user.id, {
      name: 'Healthy Watch',
      enabled: true,
      seedExisting: true,
      source: { credentialId: hSrc, prefix: 'in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: hDst, prefix: 'out/' },
      pollIntervalSeconds: 60,
    });
    const staleWatch = await watchedSourceStore.create(healthyUser.user.id, {
      name: 'Deleted Watch',
      enabled: true,
      seedExisting: true,
      source: { credentialId: hSrc, prefix: 'in2/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: hDst, prefix: 'out2/' },
      pollIntervalSeconds: 60,
    });
    // Force an active index orphan check by disabling directly and checking tick succeeds.
    await watchedSourceStore.delete(staleWatch.id, healthyUser.user.id);
    await watchedSourceStore.update(brokenWatch.id, owner.user.id, {
      name: 'Disabled Watch',
      enabled: false,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'in/' },
      action: { presetId: brokenPreset.id },
      destination: { credentialId: destCred, prefix: 'out/' },
      pollIntervalSeconds: 60,
    });
    const isolatedTick = await runWatchedSourcesPollTick({
      now: () => Date.now() + 3_600_000,
      listFiles: async () => ({ provider: 's3', entries: [] }),
    });
    expect(isolatedTick.polledSources).toBeGreaterThanOrEqual(1);
    expect((await watchedSourceStore.get(hWatch.id, healthyUser.user.id))?.seeded).toBe(true);
  });

  it('builds sftp/webdav import/export path and directory nodes and rewires explicit import/upload tasks presets', async () => {
    const owner = await createAccount('sftp-webdav-tasks');
    await redisKeyStore.creditPackage(owner.user.id, {
      transactionId: `sw-${crypto.randomUUID()}`,
      credits: 10,
      paid: '100',
      at: Date.now(),
    });
    const sftpCred = await credentialsVault.store(owner.user.id, {
      type: 'sftp',
      host: '93.184.215.14',
      port: 22,
      username: 'watcher',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----',
    });
    const webdavCred = await credentialsVault.store(owner.user.id, {
      type: 'webdav',
      url: 'https://93.184.215.14/dav',
      username: 'dav-user',
      password: 'dav-password',
    });

    // 1. Direct graph: sftp source -> webdav destination uses `path` on import.sftp and `directory` on export.webdav.
    const sftpToDav = await watchedSourceStore.create(owner.user.id, {
      name: 'SFTP to WebDAV',
      enabled: true,
      seedExisting: false,
      source: { credentialId: sftpCred, prefix: 'incoming' },
      action: { targetFormat: 'json' },
      destination: { credentialId: webdavCred, prefix: 'outgoing' },
      pollIntervalSeconds: 60,
    });
    const poll1 = await pollWatchedSource(sftpToDav.id, owner.user.id, {
      listFiles: async () => ({ provider: 'sftp', entries: [{ key: 'incoming/report.csv', size: 80 }] }),
    });
    expect(poll1?.triggeredJobIds).toHaveLength(1);
    const graph1 = await graphScheduler.getGraphState(poll1!.triggeredJobIds[0]!);
    expect(graph1?.graph.nodes.import).toMatchObject({
      op: 'import.sftp',
      credentialRef: sftpCred,
      path: 'incoming/report.csv',
    });
    expect(graph1?.graph.nodes.import).not.toHaveProperty('key');
    expect(graph1?.graph.nodes.export).toMatchObject({
      op: 'export.webdav',
      credentialRef: webdavCred,
      directory: 'outgoing',
    });
    expect(graph1?.graph.nodes.export).not.toHaveProperty('prefix');

    // 2. Tasks preset with explicit `import/upload` task (string + array dependents) on webdav source -> sftp destination.
    const explicitUploadPreset = await presetStore.create(owner.user.id, {
      name: 'Explicit Upload Rewire',
      kind: 'tasks',
      tasks: {
        uploaded_src: { operation: 'import/upload' },
        step_convert: { operation: 'convert', input: 'uploaded_src', output_format: 'json' },
        step_bundle: { operation: 'archive/create', input: ['uploaded_src', 'step_convert'], output_format: 'zip' },
      },
    });
    const davToSftp = await watchedSourceStore.create(owner.user.id, {
      name: 'WebDAV to SFTP Tasks',
      enabled: true,
      seedExisting: false,
      source: { credentialId: webdavCred, prefix: 'dav-in' },
      action: { presetId: explicitUploadPreset.id },
      destination: { credentialId: sftpCred, prefix: 'sftp-out' },
      pollIntervalSeconds: 60,
    });
    const poll2 = await pollWatchedSource(davToSftp.id, owner.user.id, {
      listFiles: async () => ({ provider: 'webdav', entries: [{ key: 'dav-in/data.csv', size: 64 }] }),
    });
    expect(poll2?.triggeredJobIds).toHaveLength(1);
    const graph2 = await graphScheduler.getGraphState(poll2!.triggeredJobIds[0]!);
    expect(graph2?.graph.nodes.import).toMatchObject({
      op: 'import.webdav',
      credentialRef: webdavCred,
      path: 'dav-in/data.csv',
    });
    expect(graph2?.graph.nodes.uploaded_src).toBeUndefined();
    expect(graph2?.graph.nodes.step_convert).toMatchObject({ op: 'convert', input: 'import' });
    expect(graph2?.graph.nodes.step_bundle).toMatchObject({
      op: 'archive.create',
      input: ['import', 'step_convert'],
    });
    expect(graph2?.graph.nodes.export).toMatchObject({
      op: 'export.sftp',
      credentialRef: sftpCred,
      directory: 'sftp-out',
      input: 'step_bundle',
    });
  });

  it('stops cleanly on leader lock loss (keepLock and renew), prunes inactive active-index targets, and returns 401/404/503/500 on /poll', async () => {
    const owner = await createAccount('lock-and-poll-route');
    const other = await createAccount('other-poll-user');
    await redisKeyStore.creditPackage(owner.user.id, {
      transactionId: `lock-${crypto.randomUUID()}`,
      credits: 10,
      paid: '100',
      at: Date.now(),
    });
    const srcCred = await storeS3Cred(owner.user.id, 'lock-src');
    const destCred = await storeS3Cred(owner.user.id, 'lock-dst');
    const w1 = await watchedSourceStore.create(owner.user.id, {
      name: 'Lock Watch 1',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'a/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'out-a/' },
      pollIntervalSeconds: 60,
    });
    const w2 = await watchedSourceStore.create(owner.user.id, {
      name: 'Lock Watch 2',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'b/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'out-b/' },
      pollIntervalSeconds: 60,
    });

    // 1. Worker tick stops early when keepLock() returns false before polling the second watch.
    resetLocalSweepLocksForTests();
    let keepCalls = 0;
    const keepReport = await runWatchedSourcesPollTick({
      now: () => Date.now() + 3_600_000,
      keepLock: async () => {
        keepCalls += 1;
        return keepCalls === 1;
      },
      listFiles: async () => ({ provider: 's3', entries: [] }),
    });
    expect(keepReport.stoppedEarly).toBe(true);
    expect(keepReport.polledSources).toBe(1);

    // 2. Worker tick stops early when leader-lock renew() returns false.
    const lockSpy = vi
      .spyOn(leaderLock, 'withRedisLeaderLock')
      .mockImplementationOnce(async (_name, _lease, _hold, fn) => {
        await fn(async () => false);
        return true;
      });
    const renewWorkerReport = await runWatchedSourcesPollTick({
      now: () => Date.now() + 3_600_000,
      listFiles: async () => ({ provider: 's3', entries: [] }),
    });
    expect(renewWorkerReport.stoppedEarly).toBe(true);
    expect(renewWorkerReport.polledSources).toBe(0);
    lockSpy.mockRestore();

    // 3. Per-watch poll stops immediately with "Poll lock expired." when renew() returns false after listing or mid-loop.
    vi.spyOn(leaderLock, 'withRedisLeaderLock').mockImplementationOnce(async (_name, _lease, _hold, fn) => {
      await fn(async () => false);
      return true;
    });
    const expiredBeforeDispatch = await pollWatchedSource(w1.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'a/one.csv', size: 10 }] }),
    });
    expect(expiredBeforeDispatch).toMatchObject({
      polled: true,
      triggeredJobIds: [],
      lastError: 'Poll lock expired.',
    });

    let renewCount = 0;
    vi.spyOn(leaderLock, 'withRedisLeaderLock').mockImplementationOnce(async (_name, _lease, _hold, fn) => {
      await fn(async () => {
        renewCount += 1;
        return renewCount <= 2; // true after listing (1) and before first file (2), false before second file (3)
      });
      return true;
    });
    const expiredMidLoop = await pollWatchedSource(w2.id, owner.user.id, {
      listFiles: async () => ({
        provider: 's3',
        entries: [
          { key: 'b/1.csv', size: 10 },
          { key: 'b/2.csv', size: 10 },
        ],
      }),
    });
    expect(expiredMidLoop?.triggeredJobIds).toHaveLength(1);
    expect(expiredMidLoop?.lastError).toBe('Poll lock expired.');

    // 4. Worker tick removes missing or disabled entries from the active index.
    resetLocalSweepLocksForTests();
    const disabledWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Disabled Index Entry',
      enabled: false,
      seedExisting: true,
      source: { credentialId: srcCred, prefix: 'disabled/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'out-disabled/' },
      pollIntervalSeconds: 60,
    });
    const removedTargets: Array<{ userId: string; id: string }> = [];
    const customStore = {
      ...watchedSourceStore,
      listDueActiveSources: async () => [
        { userId: owner.user.id, id: 'ws_missing_orphan_00000000000000' },
        { userId: owner.user.id, id: disabledWatch.id },
      ],
      get: (id: string, userId: string) => watchedSourceStore.get(id, userId),
      removeFromActiveIndex: async (userId: string, id: string) => {
        removedTargets.push({ userId, id });
      },
    } as unknown as typeof watchedSourceStore;
    const pruneReport = await runWatchedSourcesPollTick({ store: customStore, now: () => Date.now() + 3_600_000 });
    expect(pruneReport.polledSources).toBe(0);
    expect(removedTargets).toEqual([
      { userId: owner.user.id, id: 'ws_missing_orphan_00000000000000' },
      { userId: owner.user.id, id: disabledWatch.id },
    ]);

    // 5. POST /api/v1/watched-sources/[id]/poll HTTP status matrix: 401, 404, 503, 500.
    const unauthRes = await v1WatchPoll(
      new NextRequest(`${BASE_URL}/api/v1/watched-sources/${w1.id}/poll`, { method: 'POST' }),
      { params: Promise.resolve({ id: w1.id }) }
    );
    expect(unauthRes.status).toBe(401);

    const foreignRes = await v1WatchPoll(
      jsonRequest(`/api/v1/watched-sources/${w1.id}/poll`, 'POST', other.apiKey),
      { params: Promise.resolve({ id: w1.id }) }
    );
    expect(foreignRes.status).toBe(404);

    vi.spyOn(watchedSourceStore, 'get').mockRejectedValueOnce(new WatchedSourceStoreUnavailableError('Redis down'));
    const store503Res = await v1WatchPoll(
      jsonRequest(`/api/v1/watched-sources/${w1.id}/poll`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: w1.id }) }
    );
    expect(store503Res.status).toBe(503);

    const presetFor503 = await presetStore.create(owner.user.id, {
      name: 'Poll 503 Preset',
      kind: 'convert',
      targetFormat: 'json',
    });
    const presetWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Preset Backed Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'p503/' },
      action: { presetId: presetFor503.id },
      destination: { credentialId: destCred, prefix: 'out-p503/' },
      pollIntervalSeconds: 60,
    });
    vi.spyOn(presetStore, 'get').mockRejectedValueOnce(new PresetStoreUnavailableError('Preset store down'));
    const preset503Res = await v1WatchPoll(
      jsonRequest(`/api/v1/watched-sources/${presetWatch.id}/poll`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: presetWatch.id }) }
    );
    expect(preset503Res.status).toBe(503);

    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(watchedSourceStore, 'get').mockRejectedValueOnce(new Error('secret internal boom'));
    const err500Res = await v1WatchPoll(
      jsonRequest(`/api/v1/watched-sources/${w1.id}/poll`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: w1.id }) }
    );
    expect(err500Res.status).toBe(500);
    const err500Body = await err500Res.json();
    expect(err500Body.detail).toBe('Failed to poll watched source.');
    expect(JSON.stringify(err500Body)).not.toContain('secret internal boom');
    expect(consoleErrSpy).toHaveBeenCalled();
  });

  it('dispatches manual polls to a light-line worker in queue-only mode and fails closed without a live worker', async () => {
    const owner = await createAccount('queue-poll');
    const srcCred = await storeS3Cred(owner.user.id, 'queue-source-bucket');
    const destCred = await storeS3Cred(owner.user.id, 'queue-dest-bucket');
    const watch = await watchedSourceStore.create(owner.user.id, {
      name: 'Queued Poll Watch',
      enabled: true,
      seedExisting: true,
      source: { credentialId: srcCred, prefix: 'queue-in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'queue-out/' },
      pollIntervalSeconds: 60,
    });
    const unavailableWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Queued Poll Unavailable Watch',
      enabled: true,
      seedExisting: true,
      source: { credentialId: srcCred, prefix: 'queue-unavailable-in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'queue-unavailable-out/' },
      pollIntervalSeconds: 60,
    });
    const failedWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Queued Poll Failed Watch',
      enabled: true,
      seedExisting: true,
      source: { credentialId: srcCred, prefix: 'queue-failed-in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'queue-failed-out/' },
      pollIntervalSeconds: 60,
    });
    const missingOutcomeWatch = await watchedSourceStore.create(owner.user.id, {
      name: 'Queued Poll Missing Outcome Watch',
      enabled: true,
      seedExisting: true,
      source: { credentialId: srcCred, prefix: 'queue-missing-outcome-in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'queue-missing-outcome-out/' },
      pollIntervalSeconds: 60,
    });
    vi.spyOn(S3StorageAdapter.prototype, 'listObjectsXml').mockResolvedValue(
      buildS3ListXml([{ key: 'queue-in/a.csv', size: 10 }], false)
    );
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    workerPresence.resetLocalLiveWorkersForTests();

    const noWorkerRes = await v1WatchPoll(
      jsonRequest(`/api/v1/watched-sources/${watch.id}/poll`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: watch.id }) }
    );
    expect(noWorkerRes.status).toBe(503);

    const seenJobNames: string[] = [];
    const worker = new Worker<ConversionJobData, ConversionJobResult>(
      [resourceQueues.light],
      async (job) => {
        if (job.name !== 'watched-source-poll') {
          return {
            jobId: job.id,
            status: 'completed',
            resultKey: '',
            downloadUrl: '',
            filename: 'other',
            mimeType: 'application/json',
            size: 0,
            durationMs: 1,
          };
        }
        seenJobNames.push(job.name);
        const watchedSourceId = job.data.watchedSourcePoll?.watchedSourceId;
        const baseResult: ConversionJobResult = {
          jobId: job.id,
          status: 'completed',
          resultKey: '',
          downloadUrl: '',
          filename: 'watched-source',
          mimeType: 'application/json',
          size: 0,
          durationMs: 1,
        };
        if (watchedSourceId === unavailableWatch.id) {
          return {
            ...baseResult,
            watchedSourcePoll: { kind: 'unavailable', detail: 'Watched source store is warming up.' },
          };
        }
        if (watchedSourceId === failedWatch.id) {
          return { ...baseResult, watchedSourcePoll: { kind: 'failed' } };
        }
        if (watchedSourceId === missingOutcomeWatch.id) {
          return baseResult;
        }
        return processConversionJob(job);
      },
      { concurrency: 1 }
    );
    try {
      await workerPresence.registerLiveWorkerHeartbeat('test-watch-poll-worker');
      const pollRes = await v1WatchPoll(
        jsonRequest(`/api/v1/watched-sources/${watch.id}/poll`, 'POST', owner.apiKey),
        { params: Promise.resolve({ id: watch.id }) }
      );
      expect(pollRes.status).toBe(200);
      expect(await pollRes.json()).toEqual({
        success: true,
        polled: true,
        seeded: true,
        discovered: 1,
        triggeredJobIds: [],
        skipped: 1,
      });
      expect(seenJobNames).toEqual(['watched-source-poll']);
      expect(seenJobNames.filter((name) => name === 'watched-source-poll')).toHaveLength(1);

      const missingRes = await v1WatchPoll(
        jsonRequest('/api/v1/watched-sources/ws_00000000000000000000000000000000/poll', 'POST', owner.apiKey),
        { params: Promise.resolve({ id: 'ws_00000000000000000000000000000000' }) }
      );
      expect(missingRes.status).toBe(404);

      const unavailableRes = await v1WatchPoll(
        jsonRequest(`/api/v1/watched-sources/${unavailableWatch.id}/poll`, 'POST', owner.apiKey),
        { params: Promise.resolve({ id: unavailableWatch.id }) }
      );
      expect(unavailableRes.status).toBe(503);
      const unavailableBody = await unavailableRes.json();
      expect(unavailableBody.detail).toBe('Watched source store is warming up.');
      expect(unavailableBody.status).toBe(503);

      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const failedRes = await v1WatchPoll(
        jsonRequest(`/api/v1/watched-sources/${failedWatch.id}/poll`, 'POST', owner.apiKey),
        { params: Promise.resolve({ id: failedWatch.id }) }
      );
      expect(failedRes.status).toBe(500);
      const failedBody = await failedRes.json();
      expect(failedBody.detail).toBe('Failed to poll watched source.');
      expect(consoleError).toHaveBeenCalledWith(
        '[v1/watched-sources/[id]/poll] Queued watched-source poll failed.'
      );

      const missingOutcomeRes = await v1WatchPoll(
        jsonRequest(`/api/v1/watched-sources/${missingOutcomeWatch.id}/poll`, 'POST', owner.apiKey),
        { params: Promise.resolve({ id: missingOutcomeWatch.id }) }
      );
      expect(missingOutcomeRes.status).toBe(500);
      expect((await missingOutcomeRes.json()).detail).toBe('Failed to poll watched source.');
      expect(consoleError).toHaveBeenCalledWith(
        '[v1/watched-sources/[id]/poll]',
        expect.stringContaining('ConversionFailedError')
      );

      expect(seenJobNames).toHaveLength(5);
      expect(seenJobNames.every((name) => name === 'watched-source-poll')).toBe(true);
    } finally {
      await worker.close();
      workerPresence.resetLocalLiveWorkersForTests();
    }
  });

  it('rejects a queued manual poll with the caller abort reason and removes the cancelled job', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    workerPresence.resetLocalLiveWorkersForTests();
    await workerPresence.registerLiveWorkerHeartbeat('test-watch-poll-abort-worker');
    const origAdd = resourceQueues.light.add.bind(resourceQueues.light);
    let jobId = '';
    const addSpy = vi.spyOn(resourceQueues.light, 'add').mockImplementation(async (name, data, opts) => {
      const job = await origAdd(name, data, opts);
      jobId = job.id;
      return job;
    });
    let listenerReady!: () => void;
    const waitForListener = new Promise<void>((resolve) => {
      listenerReady = resolve;
    });
    const onNewListener = (eventName: string | symbol) => {
      if (typeof eventName === 'string' && eventName.startsWith('telemetry:syncwatch_')) {
        resourceQueues.light.off('newListener', onNewListener);
        listenerReady();
      }
    };
    resourceQueues.light.on('newListener', onNewListener);
    try {
      const controller = new AbortController();
      const dispatch = dispatchWatchedSourcePoll(
        'ws_00000000000000000000000000000002',
        'user_abort_poll',
        'paid',
        { signal: controller.signal }
      );
      const settled = dispatch.catch((error: unknown) => error);
      await waitForListener;
      expect(jobId.startsWith('syncwatch_')).toBe(true);
      expect(await resourceQueues.light.getJob(jobId)).toBeDefined();

      controller.abort(new Error('client closed during poll'));
      const error = await settled;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('client closed during poll');
      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(await resourceQueues.light.getJob(jobId)).toBeUndefined();
    } finally {
      resourceQueues.light.off('newListener', onNewListener);
      addSpy.mockRestore();
      workerPresence.resetLocalLiveWorkersForTests();
    }
  });

  it('deduplicates watched file dispatch via deterministic graphId when markFilesSeen fails without double-charging credits', async () => {
    const owner = await createAccount('watch-dedup');
    const srcCred = await credentialsVault.store(owner.user.id, {
      type: 's3',
      bucket: 'src-dedup',
      accessKeyId: 'AKIADEDUP1',
      secretAccessKey: 'secret-dedup-1',
      region: 'us-east-1',
    });
    const destCred = await credentialsVault.store(owner.user.id, {
      type: 's3',
      bucket: 'dst-dedup',
      accessKeyId: 'AKIADEDUP2',
      secretAccessKey: 'secret-dedup-2',
      region: 'us-east-1',
    });
    const ws = await watchedSourceStore.create(owner.user.id, {
      name: 'Dedup Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: srcCred, prefix: 'in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: destCred, prefix: 'out/' },
      pollIntervalSeconds: 60,
    });

    const files = [{ key: 'in/report.csv', size: 120 }];
    const quotaBefore = await redisKeyStore.getQuotaUsage(owner.user.id);
    const markSpy = vi.spyOn(watchedSourceStore, 'markFilesSeen').mockRejectedValueOnce(new Error('transient mark failure'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const firstPoll = await pollWatchedSource(ws.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: files }),
    });
    expect(firstPoll?.triggeredJobIds).toHaveLength(1);
    const firstJobId = firstPoll!.triggeredJobIds[0]!;
    expect(firstJobId).toMatch(/^job_ws_[a-f0-9]{32}$/);
    const quotaAfterFirst = await redisKeyStore.getQuotaUsage(owner.user.id);
    expect(quotaAfterFirst.remaining).toBe(quotaBefore.remaining - 1);

    markSpy.mockRestore();

    // Second poll sees the same (key, size) because markFilesSeen failed, but deterministic graphId prevents a duplicate graph or second credit hold.
    const secondPoll = await pollWatchedSource(ws.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: files }),
    });
    expect(secondPoll?.triggeredJobIds).toEqual([]);
    expect(secondPoll?.skipped).toBe(1);
    const quotaAfterSecond = await redisKeyStore.getQuotaUsage(owner.user.id);
    expect(quotaAfterSecond.remaining).toBe(quotaAfterFirst.remaining);

    // Changing file size produces a new deterministic graphId and dispatches a new graph.
    const thirdPoll = await pollWatchedSource(ws.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [{ key: 'in/report.csv', size: 240 }] }),
    });
    expect(thirdPoll?.triggeredJobIds).toHaveLength(1);
    expect(thirdPoll!.triggeredJobIds[0]).not.toBe(firstJobId);
  });

  it('prevents zombie resurrection and lost updates in Redis CAS when delete or disable races with recordPollOutcome', async () => {
    const kv = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const zsets = new Map<string, Map<string, number>>();
    let hookOnNextCas: (() => void) | null = null;

    const fakeRedis = {
      status: 'ready',
      async get(key: string) {
        return kv.get(key) ?? null;
      },
      async zadd(key: string, score: number, member: string) {
        let z = zsets.get(key);
        if (!z) {
          z = new Map();
          zsets.set(key, z);
        }
        z.set(member, score);
        return 1;
      },
      async zrem(key: string, ...members: string[]) {
        const z = zsets.get(key);
        if (!z) return 0;
        let removed = 0;
        for (const m of members) {
          if (z.delete(m)) removed += 1;
        }
        return removed;
      },
      async eval(script: string, numKeys: number, ...rest: string[]) {
        const keys = rest.slice(0, numKeys);
        const args = rest.slice(numKeys);
        if (script.includes('SCARD')) {
          const [userKey, itemKey] = keys;
          const [id, payload, maxStr] = args;
          let s = sets.get(userKey);
          if (!s) {
            s = new Set();
            sets.set(userKey, s);
          }
          if (s.size >= Number(maxStr)) return 0;
          s.add(id);
          kv.set(itemKey, payload);
          return 1;
        }
        if (script.includes('expectedRaw')) {
          if (hookOnNextCas) {
            const fn = hookOnNextCas;
            hookOnNextCas = null;
            fn();
          }
          const [itemKey] = keys;
          const [expectedRaw, nextRaw] = args;
          const current = kv.get(itemKey);
          if (current === undefined) return -1;
          if (current !== expectedRaw) return 0;
          kv.set(itemKey, nextRaw);
          return 1;
        }
        if (script.includes('SREM')) {
          const [userKey, itemKey, seenKey, orderKey] = keys;
          const [id] = args;
          sets.get(userKey)?.delete(id);
          const existed = kv.delete(itemKey) ? 1 : 0;
          kv.delete(seenKey);
          kv.delete(orderKey);
          return existed;
        }
        return 0;
      },
    };

    const userId = 'user_cas_race';
    watchedSourceStore.setRedisClient(fakeRedis as unknown as Redis);
    try {
      const created = await watchedSourceStore.create(userId, {
        name: 'CAS Watch',
        enabled: true,
        seedExisting: false,
        source: { credentialId: 'cred_1', prefix: 'in/' },
        action: { targetFormat: 'json' },
        destination: { credentialId: 'cred_2', prefix: 'out/' },
        pollIntervalSeconds: 60,
      });

      // 1. Concurrent disable via update() while recordPollOutcome() is between GET and CAS:
      // CAS retries, merges poll outcome onto the disabled record, and keeps enabled=false & removed from watched:active.
      const itemKey = `watched:src:{${encodeURIComponent(userId)}}:${created.id}`;
      hookOnNextCas = () => {
        const cur = JSON.parse(kv.get(itemKey)!);
        cur.enabled = false;
        cur.name = 'Disabled By User';
        kv.set(itemKey, JSON.stringify(cur));
      };
      const outcomeAfterDisable = await watchedSourceStore.recordPollOutcome(created.id, userId, {
        now: Date.now() + 1000,
        seeded: true,
        triggeredAny: true,
        countAsFailure: false,
      });
      expect(outcomeAfterDisable?.enabled).toBe(false);
      expect(outcomeAfterDisable?.name).toBe('Disabled By User');
      expect(outcomeAfterDisable?.seeded).toBe(true);
      expect(zsets.get('watched:active')?.size ?? 0).toBe(0);

      // 2. Concurrent delete() while recordPollOutcome() is between GET and CAS:
      // CAS sees missing key (-1), returns null, and does NOT resurrect itemKey or watched:active.
      hookOnNextCas = () => {
        kv.delete(itemKey);
        zsets.get('watched:active')?.clear();
      };
      const outcomeAfterDelete = await watchedSourceStore.recordPollOutcome(created.id, userId, {
        now: Date.now() + 2000,
        seeded: true,
        triggeredAny: false,
        countAsFailure: false,
      });
      expect(outcomeAfterDelete).toBeNull();
      expect(kv.has(itemKey)).toBe(false);
      expect(zsets.get('watched:active')?.size ?? 0).toBe(0);
    } finally {
      watchedSourceStore.setRedisClient(null);
    }
  });

  it('checks graph ownership before recoverStart so a racing poll cannot cancel another poll graph', async () => {
    const owner = await createAccount('race-owner');
    await redisKeyStore.creditPackage(owner.user.id, {
      transactionId: `tx_race_owner_${crypto.randomUUID()}`,
      credits: 50,
      paid: '100',
      at: Date.now(),
    });
    const credA = await storeS3Cred(owner.user.id, 'race-src');
    const credB = await storeS3Cred(owner.user.id, 'race-dst');
    const ws = await watchedSourceStore.create(owner.user.id, {
      name: 'Race Watch',
      enabled: true,
      seedExisting: false,
      source: { credentialId: credA, prefix: 'in/' },
      action: { targetFormat: 'json' },
      destination: { credentialId: credB, prefix: 'out/' },
      pollIntervalSeconds: 60,
    });
    const file = { key: 'in/report.csv', size: 123 };

    const first = await pollWatchedSource(ws.id, owner.user.id, {
      listFiles: async () => ({ provider: 's3', entries: [file] }),
    });
    expect(first?.triggeredJobIds).toHaveLength(1);
    const winningGraphId = first!.triggeredJobIds[0]!;

    // Simulate a racing poll whose pre-check missed the graph (returns null once) and then loses initGraph.
    const realGetGraphState = graphScheduler.getGraphState.bind(graphScheduler);
    let getCalls = 0;
    const getStateSpy = vi.spyOn(graphScheduler, 'getGraphState').mockImplementation(async (gid) => {
      getCalls += 1;
      if (gid === winningGraphId && getCalls === 1) return undefined;
      return realGetGraphState(gid);
    });
    const recoverSpy = vi.spyOn(graphScheduler, 'recoverStart');
    const listSeenSpy = vi.spyOn(watchedSourceStore, 'listSeen').mockResolvedValue(new Map());

    try {
      const creditsBefore = (await redisKeyStore.getQuotaUsage(owner.user.id)).remaining;
      const racing = await pollWatchedSource(ws.id, owner.user.id, {
        listFiles: async () => ({ provider: 's3', entries: [file] }),
      });
      expect(racing?.triggeredJobIds).toEqual([]);
      expect(racing?.skipped).toBe(1);
      // Ownership check in recover() must short-circuit BEFORE recoverStart so winner's graph is never touched/cancelled.
      expect(recoverSpy).not.toHaveBeenCalled();
      expect((await redisKeyStore.getQuotaUsage(owner.user.id)).remaining).toBe(creditsBefore);
      expect((await realGetGraphState(winningGraphId))?.status).not.toBe('cancelled');
    } finally {
      listSeenSpy.mockRestore();
      recoverSpy.mockRestore();
      getStateSpy.mockRestore();
    }
  });

  // skip-ok: mode selection. Executes live Redis Lua/ZSET scripts when REDIS_URL is set.
  it.skipIf(!process.env.REDIS_URL)(
    'executes Lua creation limits, 10000-entry seen eviction, ZRANGEBYSCORE polling, and Redis account erasure',
    async () => {
      const redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1 });
      redisKeyStore.setRedisClient(redis);
      userStore.setRedisClient(redis);
      presetStore.setRedisClient(redis);
      watchedSourceStore.setRedisClient(redis);
      try {
        const { user } = await createAccount('redis-lua');
        const p = await presetStore.create(user.id, {
          name: 'Redis Preset',
          kind: 'convert',
          targetFormat: 'json',
        });
        expect((await presetStore.get(p.id, user.id))?.name).toBe('Redis Preset');

        const credA = await credentialsVault.store(user.id, {
          type: 's3',
          bucket: 'redis-src',
          accessKeyId: 'AKIAREDIS123456',
          secretAccessKey: 'redis-secret-value',
          region: 'us-east-1',
        });
        const credB = await credentialsVault.store(user.id, {
          type: 's3',
          bucket: 'redis-dst',
          accessKeyId: 'AKIAREDIS123456',
          secretAccessKey: 'redis-secret-value',
          region: 'us-east-1',
        });

        const ws = await watchedSourceStore.create(user.id, {
          name: 'Redis Watch',
          enabled: true,
          seedExisting: true,
          source: { credentialId: credA, prefix: 'in/' },
          action: { presetId: p.id },
          destination: { credentialId: credB, prefix: 'out/' },
          pollIntervalSeconds: 60,
        });

        const many = Array.from({ length: MAX_SEEN_KEYS_PER_WATCH + 3 }, (_, idx) => ({
          key: `in/f-${String(idx).padStart(5, '0')}.csv`,
          size: 42,
        }));
        const countAfter = await watchedSourceStore.markFilesSeen(ws.id, user.id, many);
        expect(countAfter).toBe(MAX_SEEN_KEYS_PER_WATCH);
        const seen = await watchedSourceStore.listSeen(ws.id, user.id);
        expect(seen.has('in/f-00000.csv')).toBe(false);
        expect(seen.has('in/f-00002.csv')).toBe(false);
        expect(seen.has(`in/f-${String(MAX_SEEN_KEYS_PER_WATCH + 2).padStart(5, '0')}.csv`)).toBe(true);

        const due = await watchedSourceStore.listDueActiveSources(Date.now() + 1000, 10);
        expect(due.some((entry) => entry.id === ws.id)).toBe(true);

        // Verify CAS Lua update + recordPollOutcome + disable/re-enable in real Redis.
        const [updatedWs, polledWs] = await Promise.all([
          watchedSourceStore.update(ws.id, user.id, {
            name: 'Redis Watch Renamed',
            enabled: true,
            seedExisting: true,
            source: { credentialId: credA, prefix: 'in/' },
            action: { presetId: p.id },
            destination: { credentialId: credB, prefix: 'out/' },
            pollIntervalSeconds: 60,
          }),
          watchedSourceStore.recordPollOutcome(ws.id, user.id, {
            now: Date.now(),
            seeded: true,
            triggeredAny: false,
            countAsFailure: false,
          }),
        ]);
        expect(updatedWs).not.toBeNull();
        expect(polledWs).not.toBeNull();
        const latestWs = await watchedSourceStore.get(ws.id, user.id);
        expect(latestWs?.name).toBe('Redis Watch Renamed');
        expect(latestWs?.seeded).toBe(true);

        const plan = await planAccountErasure(user.id);
        expect(plan?.presetIds).toEqual([p.id]);
        expect(plan?.watchedSourceIds).toEqual([ws.id]);
        await eraseAccount(plan!, { drainMs: 0 });
        expect(await presetStore.list(user.id)).toEqual([]);
        expect(await watchedSourceStore.list(user.id)).toEqual([]);
        const dueAfter = await watchedSourceStore.listDueActiveSources(Date.now() + 1000, 100);
        expect(dueAfter.some((entry) => entry.id === ws.id)).toBe(false);
      } finally {
        await redis.quit().catch(() => undefined);
      }
    }
  );
});
