import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import './helpers/webhook-fetch-bridge';
import fs from 'node:fs';
import path from 'node:path';
import { validateApiAccess, extractClientIp } from '../src/lib/api-keys/guard';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { FREE_DAILY_CREDITS } from '../src/lib/plan-limits';
import { webhookDispatcher } from '../src/lib/api-keys/webhook-dispatcher';
import { decryptSecret } from '../src/lib/api-keys/secret-encryption';
import { userStore } from '../src/lib/auth/user-store';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { GET as getDlqList, DELETE as clearDlqList } from '../src/app/api/webhooks/dlq/route';
import { GET as getDlqItem, DELETE as deleteDlqItem } from '../src/app/api/webhooks/dlq/[id]/route';
import { POST as replayDlqItem } from '../src/app/api/webhooks/dlq/[id]/replay/route';
import { POST as createKeyRoute, GET as listKeysRoute } from '../src/app/api/keys/route';
import { DELETE as deleteKeyRoute } from '../src/app/api/keys/[id]/route';
import { GET as getKeyUsageRoute } from '../src/app/api/keys/usage/route';
import { FileFairyClient } from '../sdk/typescript/src/client';
import { createSessionToken } from '../src/lib/auth/session';
import { isBlockedIp, isPrivateOrRestrictedHost, createSsrfSafeAgent } from '../src/lib/security/ssrf';
import type { ApiKeyScope, WebhookDlqEntry } from '../src/lib/api-keys/types';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { subscriptionStore } from '../src/lib/billing/subscription-store';

describe('Enterprise Auth, Distributed Quotas, DLQ & SDK Parity', () => {
  let testUser: { id: string; email: string; name: string; tier: 'free' | 'paid' };
  let sessionCookie: string;

  beforeEach(async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    redisKeyStore.resetStore();
    webhookDispatcher.clearHistory();

    const email = `dev_${Date.now()}_${Math.random().toString(36).substring(7)}@example.com`;
    const created = await userStore.createUser({
      emailVerified: true,
      email,
      name: 'Enterprise Test Developer',
      tier: 'paid',
      passwordHash: 'dummy_hash',
      salt: 'dummy_salt',
    });
    testUser = { id: created.id, email: created.email, name: created.name, tier: 'paid' };
    // A subscription of 1,000 credits: what the account spends and what its tier reads from.
    await subscriptionStore.apply({
      eventId: `evt_${created.id}`,
      eventAt: Date.now(),
      userId: created.id,
      subscription: { provider: 'paddle', providerSubscriptionId: `sub_${created.id}`, providerCustomerId: 'ctm_fixture', status: 'active', credits: 1000, currentPeriodEnd: Date.now() + 20 * 86_400_000 },
    });
    const token = createSessionToken(testUser as any);
    sessionCookie = `easyconvert_session=${token}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    redisKeyStore.resetStore();
    await webhookDispatcher.clearDlq(testUser.id);
    vi.restoreAllMocks();
  });

  describe('1. Distributed Quota Metering & Guard Migration', () => {
    it('guard.ts strictly references redisKeyStore without local keyStore inconsistency', () => {
      const guardPath = path.resolve(__dirname, '../src/lib/api-keys/guard.ts');
      const guardContent = fs.readFileSync(guardPath, 'utf-8');

      expect(guardContent).not.toMatch(/from\s+['"]\.\/key-store['"]/);
      expect(guardContent).toContain('redisKeyStore');
      expect(guardContent).toContain('redisKeyStore.recordUsage');
      expect(guardContent).toContain('redisKeyStore.getQuotaUsage');
    });

    it('enforces atomic 2-phase quota reservation, commit, and rollback via redisKeyStore', async () => {
      const quotaBefore = await redisKeyStore.getQuotaUsage(testUser.id);
      expect(quotaBefore.remaining).toBe(1000);

      // Phase 1: Reserve 10 units
      const res = await redisKeyStore.reserveQuota(testUser.id, 10);
      expect(res.allowed).toBe(true);
      expect(res.reservationId).toBeDefined();
      expect(res.remaining).toBe(990);

      expect((await redisKeyStore.getQuotaUsage(testUser.id)).usedToday).toBe(10);

      // Phase 2a: Commit reservation; a rollback after it gives nothing back
      const committed = await redisKeyStore.commitQuota(res.reservationId!);
      expect(committed).toBe(true);
      expect(await redisKeyStore.rollbackQuota(res.reservationId!)).toBe(false);

      const quotaAfterCommit = await redisKeyStore.getQuotaUsage(testUser.id);
      expect(quotaAfterCommit.remaining).toBe(990);

      // Phase 2b: Reserve and Rollback
      const res2 = await redisKeyStore.reserveQuota(testUser.id, 5);
      expect(res2.allowed).toBe(true);
      expect(res2.remaining).toBe(985);

      const rolledBack = await redisKeyStore.rollbackQuota(res2.reservationId!);
      expect(rolledBack).toBe(true);

      const quotaAfterRollback = await redisKeyStore.getQuotaUsage(testUser.id);
      expect(quotaAfterRollback.remaining).toBe(990);
    });

    it('enforces quota exhaustion when daily tier limit is exceeded', async () => {
      // Free tier user
      const freeUser = await userStore.createUser({
        emailVerified: true,
        email: `free_${Date.now()}@example.com`,
        name: 'Free User',
        tier: 'free',
      });

      const keyResult = await redisKeyStore.generateApiKey(freeUser.id, 'Free Key');
      const req = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${keyResult.secretKey}` },
      });

      const fillRes = await redisKeyStore.recordUsage(freeUser.id, FREE_DAILY_CREDITS);
      expect(fillRes.allowed).toBe(true);
      expect(fillRes.remaining).toBe(0);

      // The unit after the day's allowance must be rejected by validateApiAccess
      const auth = await validateApiAccess(req, 1);
      expect(auth.authorized).toBe(false);
      expect(auth.status).toBe(429);
      expect(auth.error).toContain('Daily credit quota exceeded');
    });

    it('permits 0-unit read requests (file download, job tracking) even when daily quota is exhausted', async () => {
      const freeUser = await userStore.createUser({
        emailVerified: true,
        email: `free_read_${Date.now()}@example.com`,
        name: 'Free User 2',
        tier: 'free',
      });

      const keyResult = await redisKeyStore.generateApiKey(freeUser.id, 'Free Key Exhausted');
      await redisKeyStore.recordUsage(freeUser.id, FREE_DAILY_CREDITS);
      const usage = await redisKeyStore.getQuotaUsage(freeUser.id);
      expect(usage.remaining).toBe(0);

      // 0-unit request (e.g. storage download / file inspection) must succeed
      const readReq = new Request('https://easyconvert.app/api/account/files', {
        headers: { Authorization: `Bearer ${keyResult.secretKey}` },
      });
      const auth = await validateApiAccess(readReq, 0, 'storage:download');
      expect(auth.authorized).toBe(true);
      expect(auth.user?.id).toBe(freeUser.id);
    });
  });

  describe('2. Webhook Dead Letter Queue (DLQ) & Replay Engine', () => {
    it('captures failed webhook delivery in DLQ after retry attempts are exhausted', async () => {
      // Mock fetch to simulate failing endpoint (HTTP 500)
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return new Response('Internal Webhook Endpoint Error', { status: 500 });
      });

      const targetUrl = 'https://example.com/callback';
      const secret = 'test_webhook_secret_key';
      const payloadData = { jobId: 'job_test_123', status: 'completed' };

      const result = await webhookDispatcher.dispatch(
        targetUrl,
        'job.completed',
        payloadData,
        secret,
        { maxRetries: 3, initialDelayMs: 10, timeoutMs: 500, ownerUserId: testUser.id }
      );

      expect(result.success).toBe(false);
      expect(result.totalAttempts).toBe(3);
      expect(result.finalStatusCode).toBe(500);

      // Verify delivery is preserved in DLQ
      const dlqEntries = await webhookDispatcher.getDlqEntries(testUser.id);
      expect(dlqEntries.length).toBeGreaterThanOrEqual(1);

      const entry = dlqEntries.find((e) => e.targetUrl === targetUrl);
      expect(entry).toBeDefined();
      expect(entry!.status).toBe('failed');
      expect(entry!.event).toBe('job.completed');
      expect(entry!.finalStatusCode).toBe(500);
      expect(entry!.retryCount).toBe(3);
      expect(entry!.secret).not.toContain(secret);
      expect(decryptSecret(entry!.secret)).toBe(secret);
      expect(entry!.payload).toBeDefined();

      fetchSpy.mockRestore();
    });

    it('successfully replays a dead-lettered webhook with fresh HMAC signature and updates status', async () => {
      // First, simulate failure to populate DLQ
      let attemptsCount = 0;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        attemptsCount++;
        if (attemptsCount <= 3) {
          return new Response('Server Error', { status: 502 });
        }
        // Succeed on replay
        return new Response(JSON.stringify({ received: true }), { status: 200 });
      });

      const targetUrl = 'https://example.com/replay-test';
      const secret = 'replay_secret_456';
      await webhookDispatcher.dispatch(
        targetUrl,
        'conversion.completed',
        { fileId: 'file_999', format: 'pdf' },
        secret,
        { maxRetries: 3, initialDelayMs: 10, ownerUserId: testUser.id }
      );

      const dlqEntries = await webhookDispatcher.getDlqEntries(testUser.id);
      const failedEntry = dlqEntries.find((e) => e.targetUrl === targetUrl);
      expect(failedEntry).toBeDefined();
      expect(failedEntry!.status).toBe('failed');

      // Now replay DLQ entry
      const replayResult = await webhookDispatcher.replayDlq(failedEntry!.id, testUser.id);
      expect(replayResult).not.toBeNull();
      expect(replayResult!.success).toBe(true);

      const updatedEntry = await webhookDispatcher.getDlqEntry(failedEntry!.id, testUser.id);
      expect(updatedEntry).not.toBeNull();
      expect(updatedEntry!.status).toBe('replayed');
      expect(updatedEntry!.replayedAt).toBeDefined();
      expect(updatedEntry!.finalStatusCode).toBe(200);

      fetchSpy.mockRestore();
    });

    it('allows clearing and deleting individual DLQ entries', async () => {
      const mockEntry: WebhookDlqEntry = {
        id: 'dlq_custom_to_delete',
        originalDeliveryId: 'wh_test_del',
        targetUrl: 'https://example.com/webhook',
        event: 'job.failed',
        payload: { error: 'Timeout' },
        secret: 'sec',
        failedAt: Date.now(),
        retryCount: 3,
        status: 'failed',
        ownerUserId: testUser.id,
      };

      await webhookDispatcher.saveToDlq(mockEntry);
      let entry = await webhookDispatcher.getDlqEntry('dlq_custom_to_delete', testUser.id);
      expect(entry).not.toBeNull();

      const deleted = await webhookDispatcher.deleteDlqEntry('dlq_custom_to_delete', testUser.id);
      expect(deleted).toBe(true);

      entry = await webhookDispatcher.getDlqEntry('dlq_custom_to_delete', testUser.id);
      expect(entry).toBeNull();

      await webhookDispatcher.saveToDlq(mockEntry);
      await webhookDispatcher.clearDlq(testUser.id);
      const all = await webhookDispatcher.getDlqEntries(testUser.id);
      expect(all).toHaveLength(0);
    });

    it('failed replay does not duplicate entries in the Dead Letter Queue', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return new Response('Permanent Webhook Failure', { status: 503 });
      });

      const targetUrl = 'https://example.com/duplicate-test';
      const secret = 'dup_sec';
      await webhookDispatcher.dispatch(
        targetUrl,
        'job.failed',
        { reason: 'Crash' },
        secret,
        { maxRetries: 2, initialDelayMs: 5, ownerUserId: testUser.id }
      );

      const dlqBefore = await webhookDispatcher.getDlqEntries(testUser.id);
      const initialEntry = dlqBefore.find((e) => e.targetUrl === targetUrl);
      expect(initialEntry).toBeDefined();
      const countBefore = dlqBefore.length;

      // Replay again (which fails with 503)
      const replayResult = await webhookDispatcher.replayDlq(initialEntry!.id, testUser.id);
      expect(replayResult?.success).toBe(false);

      const dlqAfter = await webhookDispatcher.getDlqEntries(testUser.id);
      expect(dlqAfter).toHaveLength(countBefore); // Must NOT duplicate!

      const updatedEntry = await webhookDispatcher.getDlqEntry(initialEntry!.id, testUser.id);
      expect(updatedEntry?.status).toBe('failed');
      expect(updatedEntry?.retryCount).toBeGreaterThan(2);

      fetchSpy.mockRestore();
    });

    it('accurately distinguishes public domain names from blocked IP addresses in SSRF protection', async () => {
      // 1. Host names are judged by isPrivateOrRestrictedHost; isBlockedIp takes resolved addresses and refuses anything else.
      expect(isPrivateOrRestrictedHost('example.com')).toBe(false);
      expect(isPrivateOrRestrictedHost('webhook.site')).toBe(false);
      expect(isPrivateOrRestrictedHost('api.stripe.com')).toBe(false);
      expect(isBlockedIp('93.184.215.14')).toBe(false); // Public IPv4
      // Not an address in canonical form: the loopback written in decimal, octal and short form, a host name, nothing.
      for (const notCanonical of ['2130706433', '0177.0.0.1', '127.1', 'example.com', '']) {
        expect(isBlockedIp(notCanonical), notCanonical).toBe(true);
      }
      for (const numericHost of ['2130706433', '0177.0.0.1', '0x7f.1', '127.1', '0x7f000001']) {
        expect(isPrivateOrRestrictedHost(numericHost), numericHost).toBe(true);
      }

      // 2. isBlockedIp must block private/restricted IPs
      expect(isBlockedIp('169.254.169.254')).toBe(true);
      expect(isBlockedIp('127.0.0.1')).toBe(true);
      expect(isBlockedIp('10.0.0.1')).toBe(true);
      expect(isBlockedIp('192.168.1.1')).toBe(true);
      expect(isBlockedIp('::1')).toBe(true);

      // 3. SSRF safe agent hook blocks private metadata
      const agent = createSsrfSafeAgent();
      expect(agent).toBeDefined();
      await agent.close();
    });
  });

  describe('3. Granular RBAC Scopes & Key Expiration Lifecycle', () => {
    it('restricts API access based on granular RBAC scopes', async () => {
      // Key with only convert:read scope
      const readOnlyResult = await redisKeyStore.generateApiKey(testUser.id, 'Read Only Key', {
        scopes: ['convert:read'],
      });

      const writeReq = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${readOnlyResult.secretKey}` },
      });

      // convert:write must be rejected with 403 Forbidden
      const authWrite = await validateApiAccess(writeReq, 0, 'convert:write');
      expect(authWrite.authorized).toBe(false);
      expect(authWrite.status).toBe(403);
      expect(authWrite.error).toContain("API key lacks required scope 'convert:write'");

      // convert:read must be authorized
      const authRead = await validateApiAccess(writeReq, 0, 'convert:read');
      expect(authRead.authorized).toBe(true);
      expect(authRead.apiKey?.scopes).toEqual(['convert:read']);
    });

    it('allows wildcard (*) scope for all permissions', async () => {
      const adminKeyResult = await redisKeyStore.generateApiKey(testUser.id, 'Admin Key', {
        scopes: ['*'],
      });

      const req = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${adminKeyResult.secretKey}` },
      });

      expect((await validateApiAccess(req, 0, 'convert:write')).authorized).toBe(true);
      expect((await validateApiAccess(req, 0, 'convert:read')).authorized).toBe(true);
      expect((await validateApiAccess(req, 0, 'storage:download')).authorized).toBe(true);
    });

    it('rejects expired API keys with 401 Unauthorized', async () => {
      const pastTime = Date.now() - 1000;
      const expiredKeyResult = await redisKeyStore.generateApiKey(testUser.id, 'Expired Key', {
        expiresAt: pastTime,
      });

      const req = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${expiredKeyResult.secretKey}` },
      });

      const auth = await validateApiAccess(req, 0);
      expect(auth.authorized).toBe(false);
      expect(auth.status).toBe(401);
      expect(auth.error).toContain('API key has expired');
    });

    it('permits active API keys with future expiration dates', async () => {
      const futureTime = Date.now() + 30 * 24 * 60 * 60 * 1000;
      const activeKeyResult = await redisKeyStore.generateApiKey(testUser.id, 'Active 30d Key', {
        expiresAt: futureTime,
      });

      const req = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${activeKeyResult.secretKey}` },
      });

      const auth = await validateApiAccess(req, 0);
      expect(auth.authorized).toBe(true);
      expect(auth.apiKey?.expiresAt).toBe(futureTime);
    });

    it('dispatches key.expiring_soon webhook event when key is within 7 days of expiration', async () => {
      const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
      const expiringSoon = Date.now() + threeDaysMs;

      let dispatchedEvent: string | null = null;
      let dispatchedData: any = null;

      vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockImplementation(async (_url, event, data) => {
        dispatchedEvent = event;
        dispatchedData = data;
        return { id: 'job_mock' } as never;
      });

      const keyResult = await redisKeyStore.generateApiKey(testUser.id, 'Expiring Soon Key', {
        expiresAt: expiringSoon,
        webhookUrl: 'https://webhook.site/test-expiry',
        webhookSecret: 'exp_sec',
      });

      const req = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${keyResult.secretKey}` },
      });

      const auth = await validateApiAccess(req, 0);
      expect(auth.authorized).toBe(true);

      expect(dispatchedEvent).toBe('key.expiring_soon');
      expect(dispatchedData).toBeDefined();
      expect(dispatchedData.keyId).toBe(keyResult.key.id);
      expect(dispatchedData.daysRemaining).toBeLessThanOrEqual(7);
    });

    it('throttles key.expiring_soon webhook notifications to at most once per 24 hours', async () => {
      const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
      const expiringSoon = Date.now() + threeDaysMs;
      let dispatchCount = 0;

      vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockImplementation(async (_url, event) => {
        if (event === 'key.expiring_soon') dispatchCount++;
        return { id: 'job_mock' } as never;
      });

      const keyResult = await redisKeyStore.generateApiKey(testUser.id, 'Throttled Key', {
        expiresAt: expiringSoon,
        webhookUrl: 'https://webhook.site/throttled',
        webhookSecret: 'sec',
      });

      const req = new Request('https://easyconvert.app/api/v1/convert', {
        headers: { Authorization: `Bearer ${keyResult.secretKey}` },
      });

      // Make 5 consecutive API requests with the expiring key
      for (let i = 0; i < 5; i++) {
        const auth = await validateApiAccess(req, 0);
        expect(auth.authorized).toBe(true);
      }

      // Must have dispatched exactly ONCE due to 24h throttling
      expect(dispatchCount).toBe(1);
    });
  });

  describe('4. REST Management API Endpoints', () => {
    it('creates API key with custom scopes and expiresAt timestamp via /api/keys', async () => {
      const futureTime = Date.now() + 60 * 86400 * 1000;
      const req = new Request('https://easyconvert.app/api/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          acceptedTermsVersion: TERMS_VERSION,
          name: 'Microservice Worker Key',
          scopes: ['convert:write', 'storage:download'],
          expiresAt: futureTime,
        }),
      });

      const res = await createKeyRoute(req as any);
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.key.name).toBe('Microservice Worker Key');
      expect(json.key.scopes).toEqual(['convert:write', 'storage:download']);
      expect(json.key.expiresAt).toBe(futureTime);
      expect(json.secretKey).toMatch(/^ec_live_/);
    });

    it('interacts with /api/webhooks/dlq and /api/webhooks/dlq/:id endpoints', async () => {
      // Populate DLQ entry
      const testEntry: WebhookDlqEntry = {
        id: 'dlq_route_test_1',
        originalDeliveryId: 'wh_route_1',
        targetUrl: 'https://destination.test/dlq',
        event: 'job.failed',
        payload: { failure: 'Connect ECONNREFUSED' },
        secret: 'sec_route',
        failedAt: Date.now(),
        finalStatusCode: 504,
        errorMessage: 'Gateway Timeout',
        retryCount: 3,
        status: 'failed',
        ownerUserId: testUser.id,
      };
      await webhookDispatcher.saveToDlq(testEntry);

      // GET /api/webhooks/dlq
      const listReq = new Request('https://easyconvert.app/api/webhooks/dlq', {
        headers: { Cookie: sessionCookie },
      });
      const listRes = await getDlqList(listReq as any);
      const listJson = await listRes.json();
      expect(listJson.success).toBe(true);
      expect(listJson.total).toBeGreaterThanOrEqual(1);

      // GET /api/webhooks/dlq/:id
      const itemReq = new Request('https://easyconvert.app/api/webhooks/dlq/dlq_route_test_1', {
        headers: { Cookie: sessionCookie },
      });
      const itemRes = await getDlqItem(itemReq as any, { params: Promise.resolve({ id: 'dlq_route_test_1' }) });
      const itemJson = await itemRes.json();
      expect(itemJson.success).toBe(true);
      expect(itemJson.entry.id).toBe('dlq_route_test_1');

      // DELETE /api/webhooks/dlq/:id
      const delRes = await deleteDlqItem(itemReq as any, { params: Promise.resolve({ id: 'dlq_route_test_1' }) });
      const delJson = await delRes.json();
      expect(delJson.success).toBe(true);

      const notFoundRes = await getDlqItem(itemReq as any, { params: Promise.resolve({ id: 'dlq_route_test_1' }) });
      expect(notFoundRes.status).toBe(404);
    });

    it('enforces RBAC scopes on /api/webhooks/dlq routes (rejects unauthorized mutations)', async () => {
      const readOnlyKey = await redisKeyStore.generateApiKey(testUser.id, 'DLQ Read Key', {
        scopes: ['convert:read'],
      });
      const storageKey = await redisKeyStore.generateApiKey(testUser.id, 'DLQ Storage Key', {
        scopes: ['storage:download'],
      });
      const adminKey = await redisKeyStore.generateApiKey(testUser.id, 'DLQ Admin Key', {
        scopes: ['*'],
      });

      // Populate DLQ entry
      const testEntry: WebhookDlqEntry = {
        id: 'dlq_rbac_test_1',
        originalDeliveryId: 'wh_rbac_1',
        targetUrl: 'https://rbac.test/webhook',
        event: 'job.failed',
        payload: { failure: 'Access test' },
        secret: 'sec',
        failedAt: Date.now(),
        finalStatusCode: 500,
        errorMessage: 'Internal Server Error',
        retryCount: 3,
        status: 'failed',
        ownerUserId: testUser.id,
      };
      await webhookDispatcher.saveToDlq(testEntry);

      // Storage-only key attempting to view DLQ -> 403 Forbidden
      const unauthorizedGet = new Request('https://easyconvert.app/api/webhooks/dlq', {
        headers: { Authorization: `Bearer ${storageKey.secretKey}` },
      });
      const storageGetRes = await getDlqList(unauthorizedGet as any);
      expect(storageGetRes.status).toBe(403);

      // Read-only key viewing DLQ -> 200 OK
      const readGetReq = new Request('https://easyconvert.app/api/webhooks/dlq', {
        headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
      });
      const readGetRes = await getDlqList(readGetReq as any);
      expect(readGetRes.status).toBe(200);

      // Read-only key attempting DELETE /api/webhooks/dlq -> 403 Forbidden
      const readDelAllReq = new Request('https://easyconvert.app/api/webhooks/dlq', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
      });
      const readDelAllRes = await clearDlqList(readDelAllReq as any);
      expect(readDelAllRes.status).toBe(403);

      // Read-only key attempting DELETE /api/webhooks/dlq/:id -> 403 Forbidden
      const readDelItemReq = new Request('https://easyconvert.app/api/webhooks/dlq/dlq_rbac_test_1', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
      });
      const readDelItemRes = await deleteDlqItem(readDelItemReq as any, { params: Promise.resolve({ id: 'dlq_rbac_test_1' }) });
      expect(readDelItemRes.status).toBe(403);

      // Read-only key attempting POST /api/webhooks/dlq/:id/replay -> 403 Forbidden
      const readReplayReq = new Request('https://easyconvert.app/api/webhooks/dlq/dlq_rbac_test_1/replay', {
        method: 'POST',
        headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
      });
      const readReplayRes = await replayDlqItem(readReplayReq as any, { params: Promise.resolve({ id: 'dlq_rbac_test_1' }) });
      expect(readReplayRes.status).toBe(403);

      // Admin key attempting DELETE /api/webhooks/dlq/:id -> 200 OK
      const adminDelReq = new Request('https://easyconvert.app/api/webhooks/dlq/dlq_rbac_test_1', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminKey.secretKey}` },
      });
      const adminDelRes = await deleteDlqItem(adminDelReq as any, { params: Promise.resolve({ id: 'dlq_rbac_test_1' }) });
      expect(adminDelRes.status).toBe(200);
    });

    it('authenticates /api/keys, /api/keys/[id], and /api/keys/usage using Bearer API keys', async () => {
      // Create admin key with wildcard scope
      const adminKeyResult = await redisKeyStore.generateApiKey(testUser.id, 'Admin Master Key', {
        scopes: ['*'],
      });

      // GET /api/keys using API Key
      const listReq = new Request('https://easyconvert.app/api/keys', {
        headers: { Authorization: `Bearer ${adminKeyResult.secretKey}` },
      });
      const listRes = await listKeysRoute(listReq as any);
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      expect(listJson.success).toBe(true);
      expect(listJson.keys.length).toBeGreaterThanOrEqual(1);

      // GET /api/keys/usage using API Key
      const usageReq = new Request('https://easyconvert.app/api/keys/usage', {
        headers: { Authorization: `Bearer ${adminKeyResult.secretKey}` },
      });
      const usageRes = await getKeyUsageRoute(usageReq as any);
      expect(usageRes.status).toBe(200);
      const usageJson = await usageRes.json();
      expect(usageJson.success).toBe(true);
      expect(usageJson.usage.tier).toBe('paid');
      expect(usageJson.usage.dailyLimit).toBe(1000);

      // POST /api/keys using Admin API Key
      const createReq = new Request('https://easyconvert.app/api/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminKeyResult.secretKey}`,
        },
        body: JSON.stringify({
          acceptedTermsVersion: TERMS_VERSION,
          name: 'Child Key Generated via SDK',
          scopes: ['convert:read'],
          expiresAt: Date.now() + 86400000,
        }),
      });
      const createRes = await createKeyRoute(createReq as any);
      expect(createRes.status).toBe(200);
      const createJson = await createRes.json();
      expect(createJson.success).toBe(true);
      expect(createJson.key.name).toBe('Child Key Generated via SDK');

      // DELETE /api/keys/[id] using Admin API Key
      const deleteReq = new Request(`https://easyconvert.app/api/keys/${createJson.key.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminKeyResult.secretKey}` },
      });
      const deleteRes = await deleteKeyRoute(deleteReq as any, { params: Promise.resolve({ id: createJson.key.id }) });
      expect(deleteRes.status).toBe(200);
      const deleteJson = await deleteRes.json();
      expect(deleteJson.success).toBe(true);
    });

    it('rejects key creation and revocation when API key lacks admin wildcard (*) scope', async () => {
      // Key with only convert:read scope
      const restrictedKey = await redisKeyStore.generateApiKey(testUser.id, 'Restricted Worker Key', {
        scopes: ['convert:read'],
      });

      const createReq = new Request('https://easyconvert.app/api/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restrictedKey.secretKey}`,
        },
        body: JSON.stringify({ acceptedTermsVersion: TERMS_VERSION, name: 'Privilege Escalation Attempt' }),
      });
      const createRes = await createKeyRoute(createReq as any);
      expect(createRes.status).toBe(403);
      const createJson = await createRes.json();
      expect(createJson.error).toContain('Forbidden');

      const deleteReq = new Request('https://easyconvert.app/api/keys/dummy_id', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${restrictedKey.secretKey}` },
      });
      const deleteRes = await deleteKeyRoute(deleteReq as any, { params: Promise.resolve({ id: 'dummy_id' }) });
      expect(deleteRes.status).toBe(403);
    });

    it('rejects past expiresAt and filters invalid scopes on /api/keys POST', async () => {
      // Past expiresAt
      const pastReq = new Request('https://easyconvert.app/api/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          acceptedTermsVersion: TERMS_VERSION,
          name: 'Invalid Past Key',
          expiresAt: Date.now() - 5000,
        }),
      });
      const pastRes = await createKeyRoute(pastReq as any);
      expect(pastRes.status).toBe(400);
      const pastJson = await pastRes.json();
      expect(pastJson.error).toContain('expiresAt must be a timestamp in the future');

      // Invalid scopes rejected fail-closed
      const invalidScopeReq = new Request('https://easyconvert.app/api/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          acceptedTermsVersion: TERMS_VERSION,
          name: 'Sanitized Scope Key',
          scopes: ['convert:read', 'invalid:scope', 1234],
        }),
      });
      const scopeRes = await createKeyRoute(invalidScopeReq as any);
      expect(scopeRes.status).toBe(400);
      const scopeJson = await scopeRes.json();
      expect(scopeJson.error).toContain('Invalid scope');
    });
  });

  describe('5. OpenAPI 3.1.0 Specification & Client SDK Generation', () => {
    it('serves updated OpenAPI 3.1.0 spec with DLQ routes, scopes, and schemas', async () => {
      const res = await getOpenApiSpec();
      expect(res.status).toBe(200);

      const spec = await res.json();
      expect(spec.openapi).toBe('3.1.0');
      expect(spec.paths['/api/webhooks/dlq']).toBeDefined();
      expect(spec.paths['/api/webhooks/dlq/{id}']).toBeDefined();
      expect(spec.paths['/api/webhooks/dlq/{id}/replay']).toBeDefined();
      expect(spec.paths['/api/keys/{id}']).toBeDefined();
      expect(spec.paths['/api/keys/usage']).toBeDefined();
      expect(spec.components.schemas.WebhookDlqEntry).toBeDefined();
      expect(spec.components.schemas.QuotaUsage).toBeDefined();

      // Verify security scope references
      const convertPost = spec.paths['/api/v1/convert'].post;
      expect(convertPost.security).toEqual([
        { ApiKeyAuth: ['convert:write'] },
        { BearerAuth: ['convert:write'] },
      ]);
    });

    it('verifies the generated and hand-written layers of the TypeScript SDK and the Python SDK', () => {
      const sdkFile = (...parts: string[]) => path.resolve(__dirname, '../sdk', ...parts);
      const tsSchema = fs.readFileSync(sdkFile('typescript/src/generated/schema.d.ts'), 'utf-8');
      for (const operation of ['getQuotaUsage', 'listWebhookDlq', 'replayWebhookDlq', 'listApiKeys']) expect(tsSchema).toContain(`${operation}: {`);

      const tsContent = fs.readFileSync(sdkFile('typescript/src/client.ts'), 'utf-8');
      expect(tsContent).toContain('export class FileFairyClient');
      for (const method of ['convert(', 'createJob(', 'getJob(', 'waitForJob(', 'download(']) expect(tsContent).toContain(`async ${method}`);

      const pyContent = fs.readFileSync(sdkFile('python/filefairy/client.py'), 'utf-8');
      expect(pyContent).toContain('class FileFairyClient');
      for (const method of ['convert', 'create_job', 'get_job', 'wait_for_job', 'download']) expect(pyContent).toContain(`def ${method}(`);
      for (const operation of ['get_quota_usage', 'list_webhook_dlq', 'replay_webhook_dlq', 'list_api_keys']) {
        expect(fs.existsSync(sdkFile('python/filefairy/_generated/api/default', `${operation}.py`))).toBe(true);
      }
    });

    it('answers quota and key management through the generated operations of the TypeScript SDK', async () => {
      const fetchStub = vi.fn(async (request: Request | URL | string) => {
        const u = (request instanceof Request ? request.url : request.toString());
        if (u.includes('/api/keys/usage')) {
          return Response.json({ success: true, usage: { tier: 'paid', dailyLimit: 500, usedToday: 10, remaining: 490, resetAt: 12345678 } });
        }
        if (u.includes('/api/keys')) return Response.json({ success: true, keys: [{ id: 'key_1', name: 'Test Key' }] });
        return new Response('Not found', { status: 404 });
      });
      const client = new FileFairyClient({ apiKey: 'ec_live_test_dummy_key_1234567890', baseUrl: 'https://api.test', fetch: fetchStub as typeof fetch });

      const quota = await client.api.GET('/api/keys/usage');
      expect(quota.data?.usage?.tier).toBe('paid');
      expect(quota.data?.usage?.remaining).toBe(490);

      // The document describes no body for this 200, so the generated type has none.
      const keys = (await client.api.GET('/api/keys')).data as unknown as { keys: { id: string }[] };
      expect(keys.keys).toHaveLength(1);
      expect(keys.keys[0].id).toBe('key_1');
    });
  });
});
