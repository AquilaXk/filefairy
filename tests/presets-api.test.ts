import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { POST as v1JobsPost } from '../src/app/api/v1/jobs/route';
import { GET as v1PresetsGet, POST as v1PresetsPost } from '../src/app/api/v1/presets/route';
import { DELETE as v1PresetDelete, GET as v1PresetGet, PATCH as v1PresetPatch } from '../src/app/api/v1/presets/[id]/route';
import { GET as getOpenApi } from '../src/app/api/v1/openapi.json/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { eraseAccount, planAccountErasure } from '../src/lib/auth/erase-account';
import { userStore } from '../src/lib/auth/user-store';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { MAX_PRESETS_PER_ACCOUNT, MAX_PRESET_JSON_BYTES, presetStore } from '../src/lib/presets';
import { graphScheduler } from '../src/lib/queue/graph';
import { credentialsVault } from '../src/lib/storage/credentials-vault';

const BASE_URL = 'http://localhost:3000';
const CSV_CONTENT = 'name,score\nAda,99\nGrace,98\n';

async function createAccountWithKey(label: string, scopes: Array<'convert:read' | 'convert:write' | '*'> = ['*']) {
  const user = await userStore.createUser({
    email: `${label}-${crypto.randomUUID()}@presets.test`,
    name: `Preset ${label}`,
    tier: 'paid',
    emailVerified: true,
    acceptedTermsVersion: TERMS_VERSION,
  });
  const generated = await redisKeyStore.generateApiKey(user.id, `${label}-key`, { scopes });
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

describe('Presets API (/api/v1/presets and execution integration)', () => {
  beforeEach(() => {
    redisKeyStore.setRedisClient(null);
    redisKeyStore.resetStore();
    userStore.setRedisClient(null);
    userStore.resetStore();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
    vi.stubEnv('JOB_SECRET_KEK', 'k'.repeat(64));
    vi.stubEnv('WEBHOOK_SECRET_KEK', 'w'.repeat(64));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
  });

  it('enforces auth scopes, CRUD lifecycle, tenant isolation, and PATCH validation', async () => {
    const owner = await createAccountWithKey('owner');
    const foreign = await createAccountWithKey('foreign');
    const readOnly = await createAccountWithKey('readonly', ['convert:read']);

    const unauth = await v1PresetsGet(new NextRequest(`${BASE_URL}/api/v1/presets`, { method: 'GET' }));
    expect(unauth.status).toBe(401);

    const forbiddenCreate = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', readOnly.apiKey, {
        name: 'Blocked write',
        kind: 'convert',
        targetFormat: 'json',
      })
    );
    expect(forbiddenCreate.status).toBe(403);

    const createdRes = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: '  CSV to JSON Compact  ',
        description: 'Standard table export',
        kind: 'convert',
        sourceFormat: '.csv',
        targetFormat: 'JSON',
        options: { delimiter: ',' },
      })
    );
    expect(createdRes.status).toBe(201);
    const createdBody = await createdRes.json();
    expect(createdBody.success).toBe(true);
    expect(createdBody.preset.id).toMatch(/^prs_[a-f0-9]{32}$/);
    expect(createdBody.preset.name).toBe('CSV to JSON Compact');
    expect(createdBody.preset.sourceFormat).toBe('csv');
    expect(createdBody.preset.targetFormat).toBe('json');
    expect(createdBody.preset.options).toEqual({ delimiter: ',' });

    const presetId = createdBody.preset.id as string;

    const listRes = await v1PresetsGet(jsonRequest('/api/v1/presets', 'GET', owner.apiKey));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.total).toBe(1);
    expect(listBody.presets.map((p: { id: string }) => p.id)).toEqual([presetId]);

    const getRes = await v1PresetGet(
      jsonRequest(`/api/v1/presets/${presetId}`, 'GET', owner.apiKey),
      { params: Promise.resolve({ id: presetId }) }
    );
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).preset.id).toBe(presetId);

    // Foreign tenant receives 404 across GET, PATCH, DELETE.
    expect(
      (await v1PresetGet(jsonRequest(`/api/v1/presets/${presetId}`, 'GET', foreign.apiKey), {
        params: Promise.resolve({ id: presetId }),
      })).status
    ).toBe(404);
    expect(
      (await v1PresetPatch(
        jsonRequest(`/api/v1/presets/${presetId}`, 'PATCH', foreign.apiKey, { name: 'Hijack' }),
        { params: Promise.resolve({ id: presetId }) }
      )).status
    ).toBe(404);
    expect(
      (await v1PresetDelete(jsonRequest(`/api/v1/presets/${presetId}`, 'DELETE', foreign.apiKey), {
        params: Promise.resolve({ id: presetId }),
      })).status
    ).toBe(404);

    // Owner updates name and clears description.
    const patchRes = await v1PresetPatch(
      jsonRequest(`/api/v1/presets/${presetId}`, 'PATCH', owner.apiKey, {
        name: 'CSV Updated',
        description: null,
        options: { delimiter: ';' },
      }),
      { params: Promise.resolve({ id: presetId }) }
    );
    expect(patchRes.status).toBe(200);
    const patchedBody = await patchRes.json();
    expect(patchedBody.preset.name).toBe('CSV Updated');
    expect(patchedBody.preset.description).toBeUndefined();
    expect(patchedBody.preset.options).toEqual({ delimiter: ';' });

    // Owner updates PATCH with options: null and switches kind clearing tasks -> 200.
    const clearPatch = await v1PresetPatch(
      jsonRequest(`/api/v1/presets/${presetId}`, 'PATCH', owner.apiKey, {
        options: null,
        tasks: null,
      }),
      { params: Promise.resolve({ id: presetId }) }
    );
    expect(clearPatch.status).toBe(200);
    const clearedBody = await clearPatch.json();
    expect(clearedBody.preset.options).toBeUndefined();

    // Owner deletes preset -> 204 and gone.
    const deleteRes = await v1PresetDelete(
      jsonRequest(`/api/v1/presets/${presetId}`, 'DELETE', owner.apiKey),
      { params: Promise.resolve({ id: presetId }) }
    );
    expect(deleteRes.status).toBe(204);
    expect(
      (await v1PresetGet(jsonRequest(`/api/v1/presets/${presetId}`, 'GET', owner.apiKey), {
        params: Promise.resolve({ id: presetId }),
      })).status
    ).toBe(404);
  });

  it('rejects secret/credential fields, server-only option keys, incompatible pairs, and oversize payloads with 400', async () => {
    const owner = await createAccountWithKey('secrets');

    const secretPayloads: Array<Record<string, unknown>> = [
      {
        name: 'Bad PDF password',
        kind: 'convert',
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        options: { protect: { userPassword: 'secret' } },
      },
      {
        name: 'Bad password key',
        kind: 'convert',
        sourceFormat: 'zip',
        targetFormat: 'tar',
        options: { password: 'secret' },
      },
      {
        name: 'Bad sign p12',
        kind: 'convert',
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        options: { sign: { p12Base64: 'AAA=' } },
      },
      {
        name: 'Bad sign privateKeyPem',
        kind: 'convert',
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        options: { sign: { privateKeyPem: 'PEM', passphrase: 'pass' } },
      },
      {
        name: 'Bad passwords array',
        kind: 'convert',
        sourceFormat: 'zip',
        targetFormat: 'tar',
        options: { passwords: ['a'] },
      },
      {
        name: 'Bad access keys',
        kind: 'convert',
        targetFormat: 'json',
        options: { accessKeyId: 'AKIA123', secretAccessKey: 'SECRET' },
      },
      {
        name: 'Bad server-only key',
        kind: 'convert',
        sourceFormat: 'csv',
        targetFormat: 'json',
        options: { maxBufferBytes: 100 },
      },
      {
        name: 'Bad lowercase server-only key',
        kind: 'convert',
        sourceFormat: 'csv',
        targetFormat: 'json',
        options: { inprocessfallback: true },
      },
      {
        name: 'Bad camelCase server-only key',
        kind: 'convert',
        sourceFormat: 'csv',
        targetFormat: 'json',
        options: { inProcessFallback: true },
      },
      {
        name: 'Bad webhookSecret in tasks',
        kind: 'tasks',
        tasks: {
          import: { operation: 'import/upload' },
          conv: { operation: 'convert', input: 'import', output_format: 'json' },
          exp: { operation: 'export/url', input: 'conv', url: 'https://93.184.215.14/hook', headers: { Authorization: 'Bearer tok' } },
        },
      },
      {
        name: 'Bad inline storage credentials in tasks',
        kind: 'tasks',
        tasks: {
          imp: { operation: 'import/s3', credentials: { bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }, key: 'a.csv' },
          conv: { operation: 'convert', input: 'imp', output_format: 'json' },
        },
      },
    ];

    for (const payload of secretPayloads) {
      const res = await v1PresetsPost(jsonRequest('/api/v1/presets', 'POST', owner.apiKey, payload));
      expect(res.status).toBe(400);
      const err = await res.json();
      expect(err.code).toBe('preset_secret_forbidden');
    }

    // Unsupported conversion pair rejected.
    const badPair = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Bad pair',
        kind: 'convert',
        sourceFormat: 'mp3',
        targetFormat: 'docx',
      })
    );
    expect(badPair.status).toBe(400);

    // Oversized JSON payload (> 32 KiB) rejected with 400.
    const hugePadding = 'a'.repeat(MAX_PRESET_JSON_BYTES);
    const tooLarge = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Huge',
        kind: 'convert',
        targetFormat: 'json',
        options: { quality: 80, unknownNote: hugePadding },
      })
    );
    expect(tooLarge.status).toBe(400);
    expect((await tooLarge.json()).code).toBe('preset_too_large');
  });

  it('enforces the 100-preset account limit with 409 Conflict and validates tasks preset DAGs', async () => {
    const owner = await createAccountWithKey('cap');

    // Fill store up to MAX_PRESETS_PER_ACCOUNT directly, keeping route test fast.
    for (let i = 0; i < MAX_PRESETS_PER_ACCOUNT; i += 1) {
      await presetStore.create(owner.user.id, {
        name: `Preset ${i}`,
        kind: 'convert',
        targetFormat: 'json',
      });
    }

    const overCapRes = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Preset 101',
        kind: 'convert',
        targetFormat: 'json',
      })
    );
    expect(overCapRes.status).toBe(409);
    expect((await overCapRes.json()).code).toBe('preset_limit_reached');

    // Reject broken tasks templates (cycle and missing step input).
    await presetStore.delete((await presetStore.list(owner.user.id))[0]!.id, owner.user.id);
    const cyclic = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Cycle',
        kind: 'tasks',
        tasks: {
          a: { operation: 'convert', input: 'b', output_format: 'json' },
          b: { operation: 'convert', input: 'a', output_format: 'yaml' },
        },
      })
    );
    expect(cyclic.status).toBe(400);

    const noConversion = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Move only',
        kind: 'tasks',
        tasks: {
          import: { operation: 'import/upload' },
          export: { operation: 'export/url', input: 'import' },
        },
      })
    );
    expect(noConversion.status).toBe(400);
  });

  it('applies convert presets to /api/v1/convert with option overrides, 404 isolation, and kind/source checks', async () => {
    const owner = await createAccountWithKey('convert-exec');
    const foreign = await createAccountWithKey('convert-foreign');

    const csvPresetRes = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Semicolon CSV to JSON',
        kind: 'convert',
        sourceFormat: 'csv',
        targetFormat: 'json',
        options: { delimiter: ';' },
      })
    );
    expect(csvPresetRes.status).toBe(201);
    const convertPresetId = (await csvPresetRes.json()).preset.id as string;

    const tasksPresetRes = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Tasks pipeline',
        kind: 'tasks',
        tasks: {
          import: { operation: 'import/upload' },
          step1: { operation: 'convert', input: 'import', output_format: 'json' },
        },
      })
    );
    expect(tasksPresetRes.status).toBe(201);
    const tasksPresetId = (await tasksPresetRes.json()).preset.id as string;

    // 1. Omitting targetFormat succeeds using preset targetFormat + options.
    const form = new FormData();
    form.append('file', new File(['k;v\nalpha;1\n'], 'data.csv', { type: 'text/csv' }));
    form.append('presetId', convertPresetId);
    const okRes = await v1ConvertPost(
      new NextRequest(`${BASE_URL}/api/v1/convert?raw=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.apiKey}` },
        body: form,
      })
    );
    expect(okRes.status).toBe(200);
    const rows = JSON.parse(await okRes.text()) as Array<Record<string, unknown>>;
    expect(rows).toEqual([{ k: 'alpha', v: '1' }]);

    // 2. Explicit per-request options override preset default options.
    const overrideForm = new FormData();
    overrideForm.append('file', new File(['k,v\nbeta,2\n'], 'override.csv', { type: 'text/csv' }));
    overrideForm.append('presetId', convertPresetId);
    overrideForm.append('options', JSON.stringify({ delimiter: ',' }));
    const overrideRes = await v1ConvertPost(
      new NextRequest(`${BASE_URL}/api/v1/convert?raw=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.apiKey}` },
        body: overrideForm,
      })
    );
    expect(overrideRes.status).toBe(200);
    const overrideRows = JSON.parse(await overrideRes.text()) as Array<Record<string, unknown>>;
    expect(overrideRows).toEqual([{ k: 'beta', v: '2' }]);

    // 3. Foreign preset returns 404.
    const foreignForm = new FormData();
    foreignForm.append('file', new File([CSV_CONTENT], 'data.csv', { type: 'text/csv' }));
    foreignForm.append('presetId', convertPresetId);
    const foreignRes = await v1ConvertPost(
      new NextRequest(`${BASE_URL}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${foreign.apiKey}` },
        body: foreignForm,
      })
    );
    expect(foreignRes.status).toBe(404);

    // 4. Tasks preset passed to /api/v1/convert returns 400.
    const wrongKindForm = new FormData();
    wrongKindForm.append('file', new File([CSV_CONTENT], 'data.csv', { type: 'text/csv' }));
    wrongKindForm.append('presetId', tasksPresetId);
    const wrongKindRes = await v1ConvertPost(
      new NextRequest(`${BASE_URL}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.apiKey}` },
        body: wrongKindForm,
      })
    );
    expect(wrongKindRes.status).toBe(400);

    // 5. Mismatched source file format against preset.sourceFormat returns 400.
    const mismatchForm = new FormData();
    mismatchForm.append('file', new File(['{"a":1}'], 'mismatch.json', { type: 'application/json' }));
    mismatchForm.append('presetId', convertPresetId);
    const mismatchRes = await v1ConvertPost(
      new NextRequest(`${BASE_URL}/api/v1/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.apiKey}` },
        body: mismatchForm,
      })
    );
    expect(mismatchRes.status).toBe(400);
  });

  it('applies convert and tasks presets on /api/v1/jobs and cleans up presets on account erasure', async () => {
    const owner = await createAccountWithKey('jobs-owner');
    const other = await createAccountWithKey('jobs-other');

    const destCredId = await credentialsVault.store(owner.user.id, {
      type: 's3',
      bucket: 'dest-bucket',
      accessKeyId: 'AKIAEXAMPLE123456',
      secretAccessKey: 'secret-access-key-value',
      region: 'us-east-1',
    });

    const tasksPresetRes = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'CSV to JSON Tasks',
        kind: 'tasks',
        tasks: {
          convert_step: { operation: 'convert', input: 'import', output_format: 'json' },
        },
      })
    );
    expect(tasksPresetRes.status).toBe(201);
    const tasksPresetId = (await tasksPresetRes.json()).preset.id as string;

    const convertPresetRes = await v1PresetsPost(
      jsonRequest('/api/v1/presets', 'POST', owner.apiKey, {
        name: 'Default JSON Convert',
        kind: 'convert',
        targetFormat: 'json',
        options: { delimiter: ',' },
      })
    );
    expect(convertPresetRes.status).toBe(201);
    const convertPresetId = (await convertPresetRes.json()).preset.id as string;

    const otherPreset = await presetStore.create(other.user.id, {
      name: 'Other user preset',
      kind: 'convert',
      targetFormat: 'yaml',
    });

    // 1. JSON job with tasks preset + input + export binds graph cleanly.
    const jobsRes = await v1JobsPost(
      jsonRequest('/api/v1/jobs', 'POST', owner.apiKey, {
        presetId: tasksPresetId,
        input: {
          filename: 'report.csv',
          inputBufferBase64: Buffer.from(CSV_CONTENT, 'utf8').toString('base64'),
        },
        export: {
          type: 's3',
          credentialId: destCredId,
          prefix: 'exports/',
        },
      })
    );
    expect(jobsRes.status).toBe(202);
    const jobsBody = await jobsRes.json();
    expect(jobsBody.success).toBe(true);
    expect(jobsBody.jobId).toMatch(/^job_/);
    const storedGraph = await graphScheduler.getGraphState(jobsBody.jobId as string);
    expect(storedGraph?.graph.nodes.export).toMatchObject({ op: 'export.s3' });
    expect(storedGraph?.graph.nodes.convert_step).toMatchObject({ op: 'convert', targetFormat: 'json' });

    // 2. Combining tasks preset with inline tasks fails with 400.
    const conflictRes = await v1JobsPost(
      jsonRequest('/api/v1/jobs', 'POST', owner.apiKey, {
        presetId: tasksPresetId,
        filename: 'report.csv',
        inputBufferBase64: Buffer.from(CSV_CONTENT, 'utf8').toString('base64'),
        tasks: [{ name: 'c1', operation: 'convert', targetFormat: 'yaml' }],
      })
    );
    expect(conflictRes.status).toBe(400);

    // 3. Convert preset defaults targetFormat on JSON /api/v1/jobs.
    const convertJobRes = await v1JobsPost(
      jsonRequest('/api/v1/jobs', 'POST', owner.apiKey, {
        presetId: convertPresetId,
        filename: 'simple.csv',
        inputBufferBase64: Buffer.from(CSV_CONTENT, 'utf8').toString('base64'),
      })
    );
    expect(convertJobRes.status).toBe(202);
    const convertJobBody = await convertJobRes.json();
    expect(convertJobBody.targetFormat).toBe('json');

    // 4. OpenAPI document exposes /api/v1/presets paths.
    const spec = await (await getOpenApi()).json();
    expect(spec.paths['/api/v1/presets'].post.operationId).toBe('createPresetV1');
    expect(spec.paths['/api/v1/presets/{id}'].patch.operationId).toBe('updatePresetV1');

    // 5. Account erasure removes owner presets without affecting other users.
    const plan = await planAccountErasure(owner.user.id);
    expect(plan?.presetIds.sort()).toEqual([convertPresetId, tasksPresetId].sort());
    const outcome = await eraseAccount(plan!, { drainMs: 0 });
    expect(outcome.runningJobIds).toEqual([]);
    expect(await presetStore.list(owner.user.id)).toEqual([]);
    expect((await presetStore.get(otherPreset.id, other.user.id))?.id).toBe(otherPreset.id);
  });
});
