import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  isScopeAllowed,
  LEGACY_SCOPE_FALLBACK_WARNING,
  validateApiAccess,
} from '../src/lib/api-keys/guard';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { createSessionToken } from '../src/lib/auth/session';
import { POST as v1ConvertRoute } from '../src/app/api/v1/convert/route';
import { GET as listKeysRoute, POST as createKeyRoute } from '../src/app/api/keys/route';
import { DELETE as revokeKeyRoute, PATCH as updateKeyRoute } from '../src/app/api/keys/[id]/route';
import { GET as keyUsageRoute } from '../src/app/api/keys/usage/route';
import { DELETE as clearDlqRoute, GET as listDlqRoute } from '../src/app/api/webhooks/dlq/route';
import { DELETE as deleteDlqItemRoute, GET as getDlqItemRoute } from '../src/app/api/webhooks/dlq/[id]/route';
import { POST as replayDlqRoute } from '../src/app/api/webhooks/dlq/[id]/replay/route';
import { GET as listDeliveriesRoute } from '../src/app/api/webhooks/deliveries/route';
import { GET as listCredentialsRoute, POST as createCredentialRoute } from '../src/app/api/v1/storage/credentials/route';
import { DELETE as deleteCredentialRoute } from '../src/app/api/v1/storage/credentials/[id]/route';
import { POST as byosListRoute } from '../src/app/api/storage/byos/list/route';
import { POST as byosImportRoute } from '../src/app/api/storage/byos/import/route';
import { GET as listWebhooksRoute, POST as createWebhookRoute } from '../src/app/api/v1/webhooks/route';
import { DELETE as deleteWebhookRoute, GET as getWebhookRoute, PATCH as patchWebhookRoute } from '../src/app/api/v1/webhooks/[id]/route';
import { POST as testWebhookRoute } from '../src/app/api/v1/webhooks/[id]/test/route';
import { GET as listWebhookDeliveriesRoute } from '../src/app/api/v1/webhooks/[id]/deliveries/route';
import { POST as rotateWebhookSecretRoute } from '../src/app/api/v1/webhooks/secrets/rotate/route';
import { GET as listSignedUrlsRoute, POST as createSignedUrlRoute } from '../src/app/api/v1/signed-urls/route';
import { DELETE as deleteSignedUrlRoute, GET as getSignedUrlRoute } from '../src/app/api/v1/signed-urls/[id]/route';
import { GET as listPresetsRoute, POST as createPresetRoute } from '../src/app/api/v1/presets/route';
import { DELETE as deletePresetRoute, GET as getPresetRoute, PATCH as patchPresetRoute } from '../src/app/api/v1/presets/[id]/route';
import { GET as listWatchedSourcesRoute, POST as createWatchedSourceRoute } from '../src/app/api/v1/watched-sources/route';
import { DELETE as deleteWatchedSourceRoute, GET as getWatchedSourceRoute, PATCH as patchWatchedSourceRoute } from '../src/app/api/v1/watched-sources/[id]/route';
import { POST as pollWatchedSourceRoute } from '../src/app/api/v1/watched-sources/[id]/poll/route';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { instruments } from '../src/lib/metrics/instruments';
import { GRANULAR_API_KEY_SCOPES, type ApiKeyScope } from '../src/lib/api-keys/types';

const BASE_URL = 'http://localhost:3000';
const CSV_FIXTURE = 'name,role\nAlice,Engineer\nBob,Designer';

async function createUser(label: string) {
  const email = `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@scope.test`;
  const record = await userStore.createUser({ email, name: label, tier: 'paid' });
  return userStore.sanitizeUser(record);
}

async function createKey(userId: string, scopes: ApiKeyScope[], scopeVersion?: 2) {
  return redisKeyStore.generateApiKey(userId, `key ${scopes.join(',')}`, {
    scopes,
    ...(scopeVersion !== undefined ? { scopeVersion } : {}),
  });
}

function bearerJson(path: string, secretKey: string, method: string, body: unknown): NextRequest {
  return new NextRequest(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function bearer(path: string, secretKey: string, method = 'GET'): NextRequest {
  return new NextRequest(`${BASE_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secretKey}` },
  });
}

function convertRequest(secretKey: string): NextRequest {
  const formData = new FormData();
  formData.append('file', new File([CSV_FIXTURE], 'team.csv', { type: 'text/csv' }));
  formData.append('targetFormat', 'json');
  return new NextRequest(`${BASE_URL}/api/v1/convert`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secretKey}` },
    body: formData,
  });
}

describe('API key scope hardening (#242)', () => {
  let userId: string;

  beforeEach(async () => {
    userId = (await createUser('scope_owner')).id;
  });

  describe('isScopeAllowed matching rules', () => {
    it('rejects every cross-namespace alias that previously escalated privileges', () => {
      const aliasCases: Array<[string[], string]> = [
        [['convert:read'], 'convert'],
        [['convert:write'], 'convert'],
        [['convert'], 'convert:write'],
        [['convert'], 'convert:read'],
        [['jobs:write'], 'convert:write'],
        [['jobs:read'], 'convert:read'],
        [['convert:write'], 'jobs:write'],
        [['convert:read'], 'jobs:read'],
        [['convert'], 'jobs:write'],
        [['convert'], 'jobs:read'],
        [['convert:read'], 'convert:write'],
      ];
      const escalations = aliasCases
        .filter(([granted, required]) => isScopeAllowed(granted, required))
        .map(([granted, required]) => `${granted.join(',')} -> ${required}`);
      expect(escalations).toEqual([]);
    });

    it('allows exact match, root wildcard, same-namespace wildcard, and legacy unscoped keys only', () => {
      const allowedCases: Array<[string[] | undefined, string]> = [
        [['convert:write'], 'convert:write'],
        [['*'], 'convert:write'],
        [['convert:*'], 'convert:write'],
        [['convert:*'], 'convert:read'],
        [undefined, 'convert:write'],
      ];
      const denied = allowedCases
        .filter(([granted, required]) => !isScopeAllowed(granted, required))
        .map(([granted, required]) => `${String(granted)} -> ${required}`);
      expect(denied).toEqual([]);

      // Explicit empty scopes grant NO permissions (least privilege)
      expect(isScopeAllowed([], 'convert:write')).toBe(false);
      expect(isScopeAllowed([], 'convert:read')).toBe(false);
      expect(isScopeAllowed([], 'storage:download')).toBe(false);
      expect(isScopeAllowed(['storage:*'], 'convert:read')).toBe(false);
      expect(isScopeAllowed(['convert:*'], 'storage:download')).toBe(false);
    });
  });

  describe('POST /api/v1/convert requires convert:write', () => {
    it('rejects a convert:read key with 403 and consumes no quota', async () => {
      const readKey = await createKey(userId, ['convert:read']);

      const guardResult = await validateApiAccess(bearer('/api/v1/convert', readKey.secretKey, 'POST'), {
        requiredUnits: 0,
        requiredScope: 'convert:write',
      });
      expect(guardResult.authorized).toBe(false);
      expect(guardResult.status).toBe(403);
      expect(guardResult.error).toBe("Forbidden: API key lacks required scope 'convert:write'");

      const res = await v1ConvertRoute(convertRequest(readKey.secretKey));
      expect(res.status).toBe(403);
      expect(res.headers.get('content-type')).toBe('application/problem+json');
      const body = await res.json();
      expect(body.detail).toBe("Forbidden: API key lacks required scope 'convert:write'");

      const quota = await redisKeyStore.getQuotaUsage(userId);
      expect(quota.usedToday).toBe(0);
    });

    it('still converts with a convert:write key', async () => {
      const writeKey = await createKey(userId, ['convert:write']);
      const res = await v1ConvertRoute(convertRequest(writeKey.secretKey));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.fileName).toBe('team.json');
      expect(body.targetFormat).toBe('json');
    });
  });

  describe('key management routes require the * scope for API-key callers', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('GET /api/keys rejects convert:read and convert:write keys with 403', async () => {
      for (const scopes of [['convert:read'], ['convert:write']] as ApiKeyScope[][]) {
        const key = await createKey(userId, scopes);
        const res = await listKeysRoute(bearer('/api/keys', key.secretKey));
        expect(res.status, `scopes ${scopes.join(',')}`).toBe(403);
        const body = await res.json();
        expect(body.keys).toBeUndefined();
        expect(body.error).toContain('Forbidden');
      }
    });

    it('GET /api/keys lists keys for a * key and for a session caller', async () => {
      const adminKey = await createKey(userId, ['*']);
      const adminRes = await listKeysRoute(bearer('/api/keys', adminKey.secretKey));
      expect(adminRes.status).toBe(200);
      const adminBody = await adminRes.json();
      expect(adminBody.keys.map((k: { id: string }) => k.id)).toContain(adminKey.key.id);

      const user = await userStore.findById(userId);
      const token = createSessionToken(userStore.sanitizeUser(user!));
      const sessionRes = await listKeysRoute(
        new NextRequest(`${BASE_URL}/api/keys`, { headers: { Cookie: `easyconvert_session=${token}` } })
      );
      expect(sessionRes.status).toBe(200);
      const sessionBody = await sessionRes.json();
      expect(sessionBody.keys.map((k: { id: string }) => k.id)).toContain(adminKey.key.id);
    });

    it('DELETE /api/keys/[id] rejects convert:read and convert:write keys and leaves the target active', async () => {
      const target = await createKey(userId, ['convert:read']);
      for (const scopes of [['convert:read'], ['convert:write']] as ApiKeyScope[][]) {
        const key = await createKey(userId, scopes);
        const res = await revokeKeyRoute(bearer(`/api/keys/${target.key.id}`, key.secretKey, 'DELETE'), {
          params: Promise.resolve({ id: target.key.id }),
        });
        expect(res.status, `scopes ${scopes.join(',')}`).toBe(403);
      }
      const keys = await redisKeyStore.listApiKeys(userId);
      expect(keys.find((k) => k.id === target.key.id)?.status).toBe('active');
    });

    it('GET /api/keys/usage stays available to any authenticated key', async () => {
      vi.stubEnv('PRICING_ENABLED', 'true');
      await redisKeyStore.creditPackage(userId, { transactionId: `txn_${userId}`, credits: 3000, paid: '0', at: Date.now() });
      const readKey = await createKey(userId, ['convert:read']);
      const res = await keyUsageRoute(bearer('/api/keys/usage', readKey.secretKey));
      expect(res.status).toBe(200);
      const body = await res.json();
      // The account holds a package, so it is paid and has the free day's 10 credits and the package beside them.
      expect(body.usage.tier).toBe('paid');
      expect(body.usage.dailyLimit).toBe(10);
      expect(body.usage.packageCredits).toBe(3000);
      expect(body.usage.remaining).toBe(3010);
    });
  });

  describe('DLQ mutations reject non-admin API keys', () => {
    it('rejects convert:read and convert:write keys on clear, delete, and replay with 403', async () => {
      for (const scopes of [['convert:read'], ['convert:write']] as ApiKeyScope[][]) {
        const key = await createKey(userId, scopes);
        const label = `scopes ${scopes.join(',')}`;

        const clearRes = await clearDlqRoute(bearer('/api/webhooks/dlq', key.secretKey, 'DELETE'));
        expect(clearRes.status, label).toBe(403);

        const deleteRes = await deleteDlqItemRoute(
          bearer('/api/webhooks/dlq/dlq_any', key.secretKey, 'DELETE'),
          { params: Promise.resolve({ id: 'dlq_any' }) }
        );
        expect(deleteRes.status, label).toBe(403);

        const replayRes = await replayDlqRoute(
          bearer('/api/webhooks/dlq/dlq_any/replay', key.secretKey, 'POST'),
          { params: Promise.resolve({ id: 'dlq_any' }) }
        );
        expect(replayRes.status, label).toBe(403);
      }
    });
  });

  describe('least-privilege granular API key scopes (scopeVersion 2 + legacy fallback)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('POST /api/keys persists scopeVersion: 2 and accepts all 10 granular scopes', async () => {
      const adminKey = await createKey(userId, ['*']);
      const res = await createKeyRoute(
        bearerJson('/api/keys', adminKey.secretKey, 'POST', {
          name: 'Granular Key',
          acceptedTermsVersion: TERMS_VERSION,
          scopes: [...GRANULAR_API_KEY_SCOPES],
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.key.scopeVersion).toBe(2);
      expect(body.key.scopes).toEqual([...GRANULAR_API_KEY_SCOPES]);

      const invalidRes = await createKeyRoute(
        bearerJson('/api/keys', adminKey.secretKey, 'POST', {
          name: 'Invalid Scope Key',
          acceptedTermsVersion: TERMS_VERSION,
          scopes: ['not_a_real:scope'],
        })
      );
      expect(invalidRes.status).toBe(400);
    });

    it('strictly blocks scopeVersion: 2 convert:read/write keys on all granular routes with 403', async () => {
      const v2ConvertKey = await createKey(userId, ['convert:read', 'convert:write'], 2);

      const checks: Array<{ name: string; run: () => Promise<Response>; expectedScope: string }> = [
        { name: 'GET /api/v1/storage/credentials', run: () => listCredentialsRoute(bearer('/api/v1/storage/credentials', v2ConvertKey.secretKey)), expectedScope: 'credentials:read' },
        { name: 'POST /api/v1/storage/credentials', run: () => createCredentialRoute(bearerJson('/api/v1/storage/credentials', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'credentials:write' },
        { name: 'DELETE /api/v1/storage/credentials/[id]', run: () => deleteCredentialRoute(bearer('/api/v1/storage/credentials/cred_1', v2ConvertKey.secretKey, 'DELETE'), { params: Promise.resolve({ id: 'cred_1' }) }), expectedScope: 'credentials:write' },
        { name: 'POST /api/storage/byos/list', run: () => byosListRoute(bearerJson('/api/storage/byos/list', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'credentials:read' },
        { name: 'POST /api/storage/byos/import', run: () => byosImportRoute(bearerJson('/api/storage/byos/import', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'credentials:read' },
        { name: 'GET /api/v1/webhooks', run: () => listWebhooksRoute(bearer('/api/v1/webhooks', v2ConvertKey.secretKey)), expectedScope: 'webhooks:read' },
        { name: 'POST /api/v1/webhooks', run: () => createWebhookRoute(bearerJson('/api/v1/webhooks', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'webhooks:write' },
        { name: 'GET /api/v1/webhooks/[id]', run: () => getWebhookRoute(bearer('/api/v1/webhooks/whsub_1', v2ConvertKey.secretKey), { params: Promise.resolve({ id: 'whsub_1' }) }), expectedScope: 'webhooks:read' },
        { name: 'PATCH /api/v1/webhooks/[id]', run: () => patchWebhookRoute(bearerJson('/api/v1/webhooks/whsub_1', v2ConvertKey.secretKey, 'PATCH', {}), { params: Promise.resolve({ id: 'whsub_1' }) }), expectedScope: 'webhooks:write' },
        { name: 'DELETE /api/v1/webhooks/[id]', run: () => deleteWebhookRoute(bearer('/api/v1/webhooks/whsub_1', v2ConvertKey.secretKey, 'DELETE'), { params: Promise.resolve({ id: 'whsub_1' }) }), expectedScope: 'webhooks:write' },
        { name: 'POST /api/v1/webhooks/[id]/test', run: () => testWebhookRoute(bearer('/api/v1/webhooks/whsub_1/test', v2ConvertKey.secretKey, 'POST'), { params: Promise.resolve({ id: 'whsub_1' }) }), expectedScope: 'webhooks:write' },
        { name: 'GET /api/v1/webhooks/[id]/deliveries', run: () => listWebhookDeliveriesRoute(bearer('/api/v1/webhooks/whsub_1/deliveries', v2ConvertKey.secretKey), { params: Promise.resolve({ id: 'whsub_1' }) }), expectedScope: 'webhooks:read' },
        { name: 'POST /api/v1/webhooks/secrets/rotate', run: () => rotateWebhookSecretRoute(bearerJson('/api/v1/webhooks/secrets/rotate', v2ConvertKey.secretKey, 'POST', { apiKeyId: v2ConvertKey.key.id })), expectedScope: 'webhooks:write' },
        { name: 'GET /api/webhooks/deliveries', run: () => listDeliveriesRoute(bearer('/api/webhooks/deliveries', v2ConvertKey.secretKey)), expectedScope: 'webhooks:read' },
        { name: 'GET /api/webhooks/dlq', run: () => listDlqRoute(bearer('/api/webhooks/dlq', v2ConvertKey.secretKey)), expectedScope: 'webhooks:read' },
        { name: 'GET /api/webhooks/dlq/[id]', run: () => getDlqItemRoute(bearer('/api/webhooks/dlq/dlq_1', v2ConvertKey.secretKey), { params: Promise.resolve({ id: 'dlq_1' }) }), expectedScope: 'webhooks:read' },
        { name: 'GET /api/v1/signed-urls', run: () => listSignedUrlsRoute(bearer('/api/v1/signed-urls', v2ConvertKey.secretKey)), expectedScope: 'signed_urls:read' },
        { name: 'POST /api/v1/signed-urls', run: () => createSignedUrlRoute(bearerJson('/api/v1/signed-urls', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'signed_urls:write' },
        { name: 'GET /api/v1/signed-urls/[id]', run: () => getSignedUrlRoute(bearer('/api/v1/signed-urls/su_1', v2ConvertKey.secretKey), { params: Promise.resolve({ id: 'su_1' }) }), expectedScope: 'signed_urls:read' },
        { name: 'DELETE /api/v1/signed-urls/[id]', run: () => deleteSignedUrlRoute(bearer('/api/v1/signed-urls/su_1', v2ConvertKey.secretKey, 'DELETE'), { params: Promise.resolve({ id: 'su_1' }) }), expectedScope: 'signed_urls:write' },
        { name: 'GET /api/v1/presets', run: () => listPresetsRoute(bearer('/api/v1/presets', v2ConvertKey.secretKey)), expectedScope: 'presets:read' },
        { name: 'POST /api/v1/presets', run: () => createPresetRoute(bearerJson('/api/v1/presets', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'presets:write' },
        { name: 'GET /api/v1/presets/[id]', run: () => getPresetRoute(bearer('/api/v1/presets/prs_1', v2ConvertKey.secretKey), { params: Promise.resolve({ id: 'prs_1' }) }), expectedScope: 'presets:read' },
        { name: 'PATCH /api/v1/presets/[id]', run: () => patchPresetRoute(bearerJson('/api/v1/presets/prs_1', v2ConvertKey.secretKey, 'PATCH', {}), { params: Promise.resolve({ id: 'prs_1' }) }), expectedScope: 'presets:write' },
        { name: 'DELETE /api/v1/presets/[id]', run: () => deletePresetRoute(bearer('/api/v1/presets/prs_1', v2ConvertKey.secretKey, 'DELETE'), { params: Promise.resolve({ id: 'prs_1' }) }), expectedScope: 'presets:write' },
        { name: 'GET /api/v1/watched-sources', run: () => listWatchedSourcesRoute(bearer('/api/v1/watched-sources', v2ConvertKey.secretKey)), expectedScope: 'watched_sources:read' },
        { name: 'POST /api/v1/watched-sources', run: () => createWatchedSourceRoute(bearerJson('/api/v1/watched-sources', v2ConvertKey.secretKey, 'POST', {})), expectedScope: 'watched_sources:write' },
        { name: 'GET /api/v1/watched-sources/[id]', run: () => getWatchedSourceRoute(bearer('/api/v1/watched-sources/ws_1', v2ConvertKey.secretKey), { params: Promise.resolve({ id: 'ws_1' }) }), expectedScope: 'watched_sources:read' },
        { name: 'PATCH /api/v1/watched-sources/[id]', run: () => patchWatchedSourceRoute(bearerJson('/api/v1/watched-sources/ws_1', v2ConvertKey.secretKey, 'PATCH', {}), { params: Promise.resolve({ id: 'ws_1' }) }), expectedScope: 'watched_sources:write' },
        { name: 'DELETE /api/v1/watched-sources/[id]', run: () => deleteWatchedSourceRoute(bearer('/api/v1/watched-sources/ws_1', v2ConvertKey.secretKey, 'DELETE'), { params: Promise.resolve({ id: 'ws_1' }) }), expectedScope: 'watched_sources:write' },
        { name: 'POST /api/v1/watched-sources/[id]/poll', run: () => pollWatchedSourceRoute(bearer('/api/v1/watched-sources/ws_1/poll', v2ConvertKey.secretKey, 'POST'), { params: Promise.resolve({ id: 'ws_1' }) }), expectedScope: 'watched_sources:write' },
      ];

      for (const check of checks) {
        const res = await check.run();
        expect(res.status, check.name).toBe(403);
        const body = await res.json();
        const message = body.detail ?? body.error ?? '';
        expect(message, check.name).toContain(check.expectedScope);
      }
    });

    it('authorizes granular v2 keys without Warning header and preserves *-only cross-key secret rotation', async () => {
      const webhooksKey = await createKey(userId, ['webhooks:read', 'webhooks:write'], 2);
      const otherKey = await createKey(userId, ['convert:read'], 2);

      const listRes = await listWebhooksRoute(bearer('/api/v1/webhooks', webhooksKey.secretKey));
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get('warning')).toBeNull();

      // Own secret rotation succeeds with webhooks:write
      const ownRotate = await rotateWebhookSecretRoute(
        bearerJson('/api/v1/webhooks/secrets/rotate', webhooksKey.secretKey, 'POST', { apiKeyId: webhooksKey.key.id })
      );
      expect(ownRotate.status).toBe(200);
      expect(ownRotate.headers.get('warning')).toBeNull();

      // Cross-key secret rotation remains forbidden without * or session
      const crossRotate = await rotateWebhookSecretRoute(
        bearerJson('/api/v1/webhooks/secrets/rotate', webhooksKey.secretKey, 'POST', { apiKeyId: otherKey.key.id })
      );
      expect(crossRotate.status).toBe(403);

      // Granular credentials/presets/signed_urls/watched_sources read routes succeed cleanly
      const credKey = await createKey(userId, ['credentials:read'], 2);
      const credRes = await listCredentialsRoute(bearer('/api/v1/storage/credentials', credKey.secretKey));
      expect(credRes.status).toBe(200);
      expect(credRes.headers.get('warning')).toBeNull();

      const presetsKey = await createKey(userId, ['presets:read'], 2);
      const presetsRes = await listPresetsRoute(bearer('/api/v1/presets', presetsKey.secretKey));
      expect(presetsRes.status).toBe(200);
      expect(presetsRes.headers.get('warning')).toBeNull();

      const signedUrlsKey = await createKey(userId, ['signed_urls:read'], 2);
      const signedRes = await listSignedUrlsRoute(bearer('/api/v1/signed-urls', signedUrlsKey.secretKey));
      expect(signedRes.status).toBe(200);
      expect(signedRes.headers.get('warning')).toBeNull();

      const watchKey = await createKey(userId, ['watched_sources:read'], 2);
      const watchRes = await listWatchedSourcesRoute(bearer('/api/v1/watched-sources', watchKey.secretKey));
      expect(watchRes.status).toBe(200);
      expect(watchRes.headers.get('warning')).toBeNull();
    });

    it('allows pre-v2 legacy keys via legacyScopeFallback with Warning 299 + Prometheus metric, and upgrades to v2 on PATCH scopes', async () => {
      const legacyKey = await createKey(userId, ['convert:read', 'convert:write']);
      expect(legacyKey.key.scopeVersion).toBeUndefined();

      const beforeMetric = await instruments().legacyScopeFallbacks.get();
      const beforePresetsRead =
        beforeMetric.values.find((v) => v.labels.scope === 'presets:read')?.value ?? 0;

      const presetsRes = await listPresetsRoute(bearer('/api/v1/presets', legacyKey.secretKey));
      expect(presetsRes.status).toBe(200);
      expect(presetsRes.headers.get('warning')).toBe(LEGACY_SCOPE_FALLBACK_WARNING);

      const dlqRes = await listDlqRoute(bearer('/api/webhooks/dlq', legacyKey.secretKey));
      expect(dlqRes.status).toBe(200);
      expect(dlqRes.headers.get('warning')).toBe(LEGACY_SCOPE_FALLBACK_WARNING);

      const afterMetric = await instruments().legacyScopeFallbacks.get();
      const afterPresetsRead =
        afterMetric.values.find((v) => v.labels.scope === 'presets:read')?.value ?? 0;
      const afterWebhooksRead =
        afterMetric.values.find((v) => v.labels.scope === 'webhooks:read')?.value ?? 0;
      expect(afterPresetsRead).toBe(beforePresetsRead + 1);
      expect(afterWebhooksRead).toBeGreaterThanOrEqual(1);

      // Updating scopes via PATCH /api/keys/[id] persists scopeVersion: 2 and disables fallback immediately
      const adminKey = await createKey(userId, ['*']);
      const patchRes = await updateKeyRoute(
        bearerJson(`/api/keys/${legacyKey.key.id}`, adminKey.secretKey, 'PATCH', {
          scopes: ['convert:read', 'convert:write'],
        }),
        { params: Promise.resolve({ id: legacyKey.key.id }) }
      );
      expect(patchRes.status).toBe(200);
      const patchBody = await patchRes.json();
      expect(patchBody.key.scopeVersion).toBe(2);

      const postUpgradeRes = await listPresetsRoute(bearer('/api/v1/presets', legacyKey.secretKey));
      expect(postUpgradeRes.status).toBe(403);
    });
  });
});
