import crypto from 'node:crypto';
import Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as v1PresetDelete, GET as v1PresetGet, PATCH as v1PresetPatch } from '../src/app/api/v1/presets/[id]/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import {
  MAX_PRESETS_PER_ACCOUNT,
  PresetLimitError,
  PresetStoreUnavailableError,
  createPresetStore,
  deepMergePresetOptions,
  presetItemKey,
  presetStore,
  presetUserIndexKey,
  resolveConvertPreset,
  resolveJobPreset,
  terminalNamedTaskNames,
} from '../src/lib/presets';
import { clusterKeySlot } from './helpers/redis-cluster-slot';

const REDIS_URL = process.env.REDIS_URL;
const BASE_URL = 'http://localhost:3000';
const VALID_MISSING_ID = `prs_${'a'.repeat(32)}`;

async function createAccountWithKey(label: string, scopes: Array<'convert:read' | 'convert:write' | '*'> = ['*']) {
  const user = await userStore.createUser({
    email: `${label}-${crypto.randomUUID()}@presets-redis.test`,
    name: `Preset ${label}`,
    tier: 'paid',
    emailVerified: true,
    acceptedTermsVersion: TERMS_VERSION,
  });
  const generated = await redisKeyStore.generateApiKey(user.id, `${label}-key`, { scopes });
  return { user, apiKey: generated.secretKey };
}

function makeReq(pathname: string, method: string, apiKey?: string, rawBody?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (rawBody !== undefined) headers['Content-Type'] = 'application/json';
  return new NextRequest(`${BASE_URL}${pathname}`, {
    method,
    headers,
    ...(rawBody !== undefined ? { body: rawBody } : {}),
  });
}

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('PresetStore real Redis Lua paths and Fail-Closed behavior', () => {
  let admin: Redis;
  let clients: Redis[];
  let userIds: string[];

  const newUserId = (): string => {
    const id = `prs-redis-${crypto.randomBytes(6).toString('hex')}`;
    userIds.push(id);
    return id;
  };

  beforeEach(() => {
    userIds = [];
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    clients = Array.from({ length: 4 }, () => new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
    for (const uid of userIds) {
      const userKey = presetUserIndexKey(uid);
      const ids = await admin.smembers(userKey);
      const itemKeys = ids.map((id) => presetItemKey(uid, id));
      const allKeys = [userKey, ...itemKeys];
      if (allKeys.length > 0) await admin.del(...allKeys);
    }
    await Promise.all([admin, ...clients].map((c) => c.quit()));
  });

  it('executes CREATE_PRESET_LUA, get, list, update, DELETE_PRESET_LUA, listIdsByUser, and deleteAllForUser on real Redis', async () => {
    const uid = newUserId();
    const otherUid = newUserId();
    const store = createPresetStore(clients[0]!);

    const created = await store.create(uid, {
      name: 'WebP High',
      description: 'Default webp preset',
      kind: 'convert',
      sourceFormat: 'png',
      targetFormat: 'webp',
      options: { quality: 85 },
    });
    expect(created.id).toMatch(/^prs_[a-f0-9]{32}$/);
    expect(clusterKeySlot(presetUserIndexKey(uid))).toBe(clusterKeySlot(presetItemKey(uid, created.id)));
    expect(await admin.scard(presetUserIndexKey(uid))).toBe(1);
    expect(await admin.sismember(presetUserIndexKey(uid), created.id)).toBe(1);

    const fetched = await store.get(created.id, uid);
    expect(fetched).toMatchObject({ id: created.id, userId: uid, name: 'WebP High', targetFormat: 'webp', options: { quality: 85 } });
    expect(await store.get(created.id, otherUid)).toBeNull();
    expect(await store.get('not-a-valid-id', uid)).toBeNull();

    const updated = await store.update(created.id, uid, {
      name: 'WebP Medium',
      kind: 'convert',
      targetFormat: 'webp',
      options: { quality: 70 },
    });
    expect(updated).toMatchObject({ id: created.id, name: 'WebP Medium', options: { quality: 70 }, createdAt: created.createdAt });
    expect(await store.update(created.id, otherUid, { name: 'Hijack', kind: 'convert', targetFormat: 'png' })).toBeNull();

    const second = await store.create(uid, { name: 'Second', kind: 'convert', targetFormat: 'jpg' });
    const listed = await store.list(uid);
    expect(listed.map((p) => p.id).sort()).toEqual([created.id, second.id].sort());
    expect(await store.listIdsByUser(uid)).toEqual([created.id, second.id].sort((a, b) => a.localeCompare(b)));

    // DELETE_PRESET_LUA removes both index membership and item key atomically.
    expect(await store.delete(created.id, uid)).toBe(true);
    expect(await store.delete(created.id, uid)).toBe(false);
    expect(await store.delete('invalid-id', uid)).toBe(false);
    expect(await admin.scard(presetUserIndexKey(uid))).toBe(1);
    expect(await admin.exists(presetItemKey(uid, created.id))).toBe(0);

    // deleteAllForUser removes remaining item keys and the user index set.
    const removedIds = await store.deleteAllForUser(uid);
    expect(removedIds).toEqual([second.id]);
    expect(await admin.exists(presetUserIndexKey(uid), presetItemKey(uid, second.id))).toBe(0);
    expect(await store.list(uid)).toEqual([]);
  });

  it('enforces MAX_PRESETS_PER_ACCOUNT atomically across 4 concurrent Redis connections and reclaims slots on delete', async () => {
    const uid = newUserId();
    const stores = clients.map((c) => createPresetStore(c));

    // Seed 90 presets quickly, then race 30 concurrent creates across 4 Redis clients against the 100 cap.
    const seedCount = MAX_PRESETS_PER_ACCOUNT - 10;
    await Promise.all(
      Array.from({ length: seedCount }, (_, idx) =>
        stores[idx % stores.length]!.create(uid, { name: `Seed ${idx}`, kind: 'convert', targetFormat: 'json' })
      )
    );
    expect(await admin.scard(presetUserIndexKey(uid))).toBe(seedCount);

    const raceOutcomes = await Promise.allSettled(
      Array.from({ length: 30 }, (_, idx) =>
        stores[idx % stores.length]!.create(uid, { name: `Race ${idx}`, kind: 'convert', targetFormat: 'json' })
      )
    );

    const fulfilled = raceOutcomes.filter((r) => r.status === 'fulfilled');
    const rejected = raceOutcomes.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(10);
    expect(rejected).toHaveLength(20);
    for (const err of rejected) {
      expect(err.reason).toBeInstanceOf(PresetLimitError);
      expect((err.reason as PresetLimitError).status).toBe(409);
      expect((err.reason as PresetLimitError).code).toBe('preset_limit_reached');
    }
    expect(await admin.scard(presetUserIndexKey(uid))).toBe(MAX_PRESETS_PER_ACCOUNT);

    // Deleting one preset reclaims exactly one slot.
    const existingIds = await stores[0]!.listIdsByUser(uid);
    expect(await stores[1]!.delete(existingIds[0]!, uid)).toBe(true);
    expect(await admin.scard(presetUserIndexKey(uid))).toBe(MAX_PRESETS_PER_ACCOUNT - 1);

    const replacement = await stores[2]!.create(uid, { name: 'Replacement', kind: 'convert', targetFormat: 'yaml' });
    expect(replacement.name).toBe('Replacement');
    await expect(stores[3]!.create(uid, { name: 'Over Cap', kind: 'convert', targetFormat: 'yaml' })).rejects.toBeInstanceOf(PresetLimitError);
  });

  it('ignores corrupt, non-object, missing-field, and cross-tenant JSON entries stored in Redis', async () => {
    const uid = newUserId();
    const store = createPresetStore(clients[0]!);
    const valid = await store.create(uid, { name: 'Healthy', kind: 'convert', targetFormat: 'json' });

    const corruptIds = [
      `prs_${'1'.repeat(32)}`,
      `prs_${'2'.repeat(32)}`,
      `prs_${'3'.repeat(32)}`,
      `prs_${'4'.repeat(32)}`,
    ];
    await admin.sadd(presetUserIndexKey(uid), ...corruptIds);
    await admin.set(presetItemKey(uid, corruptIds[0]!), '{not-valid-json');
    await admin.set(presetItemKey(uid, corruptIds[1]!), '[1, 2, 3]');
    await admin.set(presetItemKey(uid, corruptIds[2]!), JSON.stringify({ name: 'missing-id-and-user' }));
    await admin.set(presetItemKey(uid, corruptIds[3]!), JSON.stringify({ id: corruptIds[3], userId: 'another-owner', name: 'foreign' }));

    for (const badId of corruptIds) {
      expect(await store.get(badId, uid), badId).toBeNull();
    }
    const listed = await store.list(uid);
    expect(listed.map((p) => p.id)).toEqual([valid.id]);
  });

  it('fails closed with 503 PresetStoreUnavailableError across every operation when Redis is disconnected', async () => {
    const uid = newUserId();
    const disconnected = new Redis(REDIS_URL as string, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    disconnected.disconnect();
    const store = createPresetStore(disconnected);
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const ops: Array<[string, () => Promise<unknown>]> = [
      ['create', () => store.create(uid, { name: 'Fail', kind: 'convert', targetFormat: 'json' })],
      ['get', () => store.get(VALID_MISSING_ID, uid)],
      ['list', () => store.list(uid)],
      ['update', () => store.update(VALID_MISSING_ID, uid, { name: 'Fail', kind: 'convert', targetFormat: 'json' })],
      ['delete', () => store.delete(VALID_MISSING_ID, uid)],
      ['listIdsByUser', () => store.listIdsByUser(uid)],
      ['deleteAllForUser', () => store.deleteAllForUser(uid)],
    ];

    for (const [name, op] of ops) {
      const err = await op().catch((cause: unknown) => cause);
      expect(err, name).toBeInstanceOf(PresetStoreUnavailableError);
      expect((err as PresetStoreUnavailableError).status, name).toBe(503);
    }
    expect(errLog).toHaveBeenCalled();
  });
});

describe('resolve-preset error branches and /api/v1/presets/[id] route error handling', () => {
  beforeEach(() => {
    redisKeyStore.setRedisClient(null);
    redisKeyStore.resetStore();
    userStore.setRedisClient(null);
    userStore.resetStore();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
  });

  it('deep-merges preset options safely while stripping prototype-pollution keys', () => {
    const malicious = JSON.parse('{"__proto__":{"polluted":true},"nested":{"a":1,"constructor":{"x":2}}}') as Record<string, unknown>;
    const merged = deepMergePresetOptions(
      { quality: 75, nested: { a: 10, b: 20 } } as never,
      malicious as never
    ) as Record<string, unknown>;
    expect(merged).toEqual({ quality: 75, nested: { a: 1, b: 20 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('covers resolveConvertPreset and resolveJobPreset error and task-materialization branches', async () => {
    const uid = 'resolve-preset-user';

    // Invalid presetId format -> 404 without hitting store.
    expect(await resolveConvertPreset({ presetId: 'bad_id', userId: uid })).toMatchObject({ ok: false, status: 404 });
    expect(
      await resolveJobPreset({
        presetId: 'bad_id',
        userId: uid,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        storageKey: undefined,
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec: undefined,
      })
    ).toMatchObject({ ok: false, status: 404 });

    // Missing valid-format preset -> 404.
    expect(await resolveConvertPreset({ presetId: VALID_MISSING_ID, userId: uid })).toMatchObject({ ok: false, status: 404 });

    // Convert preset with sourceFormat mismatch on resolveConvertPreset and resolveJobPreset -> 400.
    const convertPreset = await presetStore.create(uid, {
      name: 'CSV Convert',
      kind: 'convert',
      sourceFormat: 'csv',
      targetFormat: 'json',
      options: { delimiter: ';' },
    });
    expect(
      await resolveConvertPreset({ presetId: convertPreset.id, userId: uid, callerSourceFormat: 'xml' })
    ).toMatchObject({ ok: false, status: 400, detail: expect.stringContaining('does not match preset source format') });
    expect(
      await resolveJobPreset({
        presetId: convertPreset.id,
        userId: uid,
        targetFormat: '',
        sourceFormat: 'xml',
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        storageKey: undefined,
        uploadId: undefined,
        hasInlinePayload: true,
        exportSpec: undefined,
      })
    ).toMatchObject({ ok: false, status: 400, detail: expect.stringContaining('does not match preset source format') });

    // Convert preset propagates defaults to pipeline tasks, namedTasks, and graph nodes.
    const withAll = await resolveJobPreset({
      presetId: convertPreset.id,
      userId: uid,
      targetFormat: '',
      sourceFormat: 'csv',
      options: { pretty: true } as never,
      tasks: [{ name: 'c1', operation: 'convert', targetFormat: '' }],
      namedTasks: {
        imp: { operation: 'import/upload', storage_key: 'k' },
        conv: { operation: 'convert', input: 'imp' },
      },
      graph: {
        nodes: {
          imp: { op: 'import.upload', storageKey: 'k' } as never,
          conv: { op: 'convert' } as never,
        },
        edges: [{ from: 'imp', to: 'conv' }],
      },
      storageKey: 'k',
      uploadId: undefined,
      hasInlinePayload: false,
      exportSpec: undefined,
    });
    expect(withAll.ok).toBe(true);
    if (withAll.ok) {
      expect(withAll.tasks?.[0]?.targetFormat).toBe('json');
      expect(withAll.namedTasks?.conv?.output_format).toBe('json');
      expect(withAll.graph?.nodes?.conv?.targetFormat).toBe('json');
    }

    // Tasks preset rejected by resolveConvertPreset -> 400.
    const tasksNoImport = await presetStore.create(uid, {
      name: 'No Import Tasks',
      kind: 'tasks',
      tasks: {
        c1: { operation: 'convert', input: ['import'], output_format: 'json' },
      },
    });
    expect(await resolveConvertPreset({ presetId: tasksNoImport.id, userId: uid })).toMatchObject({
      ok: false,
      status: 400,
      detail: expect.stringContaining('requires a "convert" preset'),
    });

    // Tasks preset combined with inline tasks -> 400.
    expect(
      await resolveJobPreset({
        presetId: tasksNoImport.id,
        userId: uid,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: [{ name: 'inline', operation: 'convert', targetFormat: 'json' }],
        namedTasks: undefined,
        graph: undefined,
        storageKey: 'uploads/f.csv',
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec: undefined,
      })
    ).toMatchObject({ ok: false, status: 400, detail: expect.stringContaining('Cannot combine a "tasks" preset') });

    // Tasks preset with missing input data -> 400.
    expect(
      await resolveJobPreset({
        presetId: tasksNoImport.id,
        userId: uid,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        storageKey: undefined,
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec: undefined,
      })
    ).toMatchObject({ ok: false, status: 400, detail: expect.stringContaining('Missing input file data for tasks preset') });

    // Explicit import/upload task missing input data -> 400.
    const tasksExplicitImport = await presetStore.create(uid, {
      name: 'Explicit Import',
      kind: 'tasks',
      tasks: {
        imp: { operation: 'import/upload' },
        c1: { operation: 'convert', input: 'imp', output_format: 'json' },
      },
    });
    expect(
      await resolveJobPreset({
        presetId: tasksExplicitImport.id,
        userId: uid,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        storageKey: undefined,
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec: undefined,
      })
    ).toMatchObject({ ok: false, status: 400, detail: expect.stringContaining('Missing input file data for preset import task') });

    // Invalid export specs -> 400.
    const badExports = [
      { operation: 'convert/bad' },
      { operation: 'export/url' },
      { type: 's3' },
    ];
    for (const exportSpec of badExports) {
      const res = await resolveJobPreset({
        presetId: tasksNoImport.id,
        userId: uid,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        storageKey: 'uploads/f.csv',
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec,
      });
      expect(res.ok, JSON.stringify(exportSpec)).toBe(false);
      if (!res.ok) expect(res.status).toBe(400);
    }

    // SFTP export uses directory field, and export/url attaches method when provided.
    const sftpRes = await resolveJobPreset({
      presetId: tasksNoImport.id,
      userId: uid,
      targetFormat: '',
      sourceFormat: undefined,
      options: {},
      tasks: undefined,
      namedTasks: undefined,
      graph: undefined,
      storageKey: undefined,
      uploadId: 'up_123',
      hasInlinePayload: false,
      exportSpec: { type: 'sftp', credentialRef: 'cred_1', prefix: '/out' },
    });
    expect(sftpRes.ok).toBe(true);
    if (sftpRes.ok) {
      expect(sftpRes.namedTasks?.export).toMatchObject({ operation: 'export/sftp', credential_ref: 'cred_1', directory: '/out' });
    }

    const urlRes = await resolveJobPreset({
      presetId: tasksNoImport.id,
      userId: uid,
      targetFormat: '',
      sourceFormat: undefined,
      options: {},
      tasks: undefined,
      namedTasks: undefined,
      graph: undefined,
      storageKey: 'uploads/f.csv',
      uploadId: undefined,
      hasInlinePayload: false,
      exportSpec: { operation: 'export/url', url: 'https://example.com/upload', method: 'PUT' },
    });
    expect(urlRes.ok).toBe(true);
    if (urlRes.ok) {
      expect(urlRes.namedTasks?.export).toMatchObject({ operation: 'export/url', url: 'https://example.com/upload', method: 'PUT' });
    }

    // Cyclic task map has no terminal node and refuses export attachment -> 400.
    const cyclicTasks = {
      a: { operation: 'convert', input: 'b', output_format: 'json' },
      b: { operation: 'convert', input: 'a', output_format: 'yaml' },
    };
    expect(terminalNamedTaskNames(cyclicTasks)).toEqual([]);
    const cyclicPreset = await presetStore.create(uid, {
      name: 'Cyclic',
      kind: 'tasks',
      tasks: {
        a: { operation: 'convert', input: ['import', 'b'], output_format: 'json' },
        b: { operation: 'convert', input: 'a', output_format: 'yaml' },
      },
    });
    expect(
      await resolveJobPreset({
        presetId: cyclicPreset.id,
        userId: uid,
        targetFormat: '',
        sourceFormat: undefined,
        options: {},
        tasks: undefined,
        namedTasks: undefined,
        graph: undefined,
        storageKey: 'uploads/f.csv',
        uploadId: undefined,
        hasInlinePayload: false,
        exportSpec: { operation: 'export/url', url: 'https://example.com/upload' },
      })
    ).toMatchObject({ ok: false, status: 400, detail: expect.stringContaining('without a terminal node') });
  });

  it('maps auth failures, invalid JSON, 503 PresetStoreUnavailableError, and unexpected 500 errors in /api/v1/presets/[id]', async () => {
    const owner = await createAccountWithKey('route-err');
    const readOnly = await createAccountWithKey('route-ro', ['convert:read']);
    const preset = await presetStore.create(owner.user.id, { name: 'Mine', kind: 'convert', targetFormat: 'json' });
    const ctx = { params: Promise.resolve({ id: preset.id }) };

    // 401 unauthenticated across GET, PATCH, DELETE.
    expect((await v1PresetGet(makeReq(`/api/v1/presets/${preset.id}`, 'GET'), ctx)).status).toBe(401);
    expect((await v1PresetPatch(makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', undefined, '{}'), ctx)).status).toBe(401);
    expect((await v1PresetDelete(makeReq(`/api/v1/presets/${preset.id}`, 'DELETE'), ctx)).status).toBe(401);

    // 403 scope enforcement on PATCH and DELETE.
    expect((await v1PresetPatch(makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', readOnly.apiKey, '{}'), ctx)).status).toBe(403);
    expect((await v1PresetDelete(makeReq(`/api/v1/presets/${preset.id}`, 'DELETE', readOnly.apiKey), ctx)).status).toBe(403);

    // 400 invalid JSON on PATCH.
    const badJson = await v1PresetPatch(makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', owner.apiKey, '{broken'), ctx);
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).detail).toBe('Invalid JSON request body.');

    // 400 validation error on PATCH.
    const badUpdate = await v1PresetPatch(
      makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', owner.apiKey, JSON.stringify({ name: '   ' })),
      ctx
    );
    expect(badUpdate.status).toBe(400);

    // 404 on missing preset across GET, PATCH, DELETE.
    const missingCtx = { params: Promise.resolve({ id: VALID_MISSING_ID }) };
    expect((await v1PresetGet(makeReq(`/api/v1/presets/${VALID_MISSING_ID}`, 'GET', owner.apiKey), missingCtx)).status).toBe(404);
    expect((await v1PresetPatch(makeReq(`/api/v1/presets/${VALID_MISSING_ID}`, 'PATCH', owner.apiKey, '{}'), missingCtx)).status).toBe(404);
    expect((await v1PresetDelete(makeReq(`/api/v1/presets/${VALID_MISSING_ID}`, 'DELETE', owner.apiKey), missingCtx)).status).toBe(404);

    // 404 when preset disappears concurrently before presetStore.update completes.
    vi.spyOn(presetStore, 'update').mockResolvedValueOnce(null);
    expect((await v1PresetPatch(makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', owner.apiKey, JSON.stringify({ name: 'Race' })), ctx)).status).toBe(404);

    // 413 when PATCH body exceeds bounded JSON limit.
    const oversizedReq = new NextRequest(`${BASE_URL}/api/v1/presets/${preset.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${owner.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': String(2 * 1024 * 1024),
      },
      body: '{}',
    });
    expect((await v1PresetPatch(oversizedReq, ctx)).status).toBe(413);

    // 503 when PresetStoreUnavailableError is thrown on GET, PATCH (get and update), DELETE.
    vi.spyOn(presetStore, 'get').mockRejectedValueOnce(new PresetStoreUnavailableError());
    expect((await v1PresetGet(makeReq(`/api/v1/presets/${preset.id}`, 'GET', owner.apiKey), ctx)).status).toBe(503);

    vi.spyOn(presetStore, 'get').mockRejectedValueOnce(new PresetStoreUnavailableError());
    expect((await v1PresetPatch(makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', owner.apiKey, JSON.stringify({ name: 'X' })), ctx)).status).toBe(503);

    vi.spyOn(presetStore, 'update').mockRejectedValueOnce(new PresetStoreUnavailableError());
    expect((await v1PresetPatch(makeReq(`/api/v1/presets/${preset.id}`, 'PATCH', owner.apiKey, JSON.stringify({ name: 'X' })), ctx)).status).toBe(503);

    vi.spyOn(presetStore, 'delete').mockRejectedValueOnce(new PresetStoreUnavailableError());
    expect((await v1PresetDelete(makeReq(`/api/v1/presets/${preset.id}`, 'DELETE', owner.apiKey), ctx)).status).toBe(503);

    // 500 on unexpected non-typed store error.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(presetStore, 'delete').mockRejectedValueOnce(new Error('unexpected kaboom'));
    const serverErr = await v1PresetDelete(makeReq(`/api/v1/presets/${preset.id}`, 'DELETE', owner.apiKey), ctx);
    expect(serverErr.status).toBe(500);
    expect((await serverErr.json()).detail).toBe('Failed to process preset request.');
  });
});
