import crypto from 'node:crypto';
import dns from 'node:dns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as createWebhook, GET as listWebhooks } from '@/app/api/v1/webhooks/route';
import { DELETE as deleteWebhook, GET as getWebhook, PATCH as patchWebhook } from '@/app/api/v1/webhooks/[id]/route';
import { POST as testWebhook } from '@/app/api/v1/webhooks/[id]/test/route';
import { GET as listDeliveries } from '@/app/api/v1/webhooks/[id]/deliveries/route';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { getWebhookSecretStore, InMemoryWebhookSecretStore, setWebhookSecretStore } from '@/lib/api-keys/webhook-secret-store';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import { userStore } from '@/lib/auth/user-store';
import { TERMS_VERSION } from '@/lib/legal/documents';
import {
  fanOutWebhookEventToSubscriptions,
  webhookDeliveryLogStore,
  webhookSubscriptionStore,
} from '@/lib/webhooks';
import { MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT } from '@/lib/webhooks/types';

const BASE_URL = 'http://localhost:3000';

async function createAccount(label: string) {
  const user = await userStore.createUser({
    email: `${label}-${crypto.randomUUID()}@webhooks.test`,
    name: `Webhook ${label}`,
    tier: 'paid',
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

describe('Account webhook subscriptions API', () => {
  beforeEach(() => {
    redisKeyStore.setRedisClient(null);
    redisKeyStore.resetStore();
    userStore.setRedisClient(null);
    userStore.resetStore();
    setWebhookSecretStore(new InMemoryWebhookSecretStore());
    webhookSubscriptionStore.setRedisClient(null);
    webhookSubscriptionStore.resetStore();
    webhookDeliveryLogStore.setRedisClient(null);
    webhookDeliveryLogStore.resetStore();
    vi.stubEnv('WEBHOOK_SECRET_KEK', 'w'.repeat(64));
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
  });

  afterEach(() => {
    webhookDispatcher.useFetch(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setWebhookSecretStore(null);
  });

  it('creates, lists, updates, tests, logs and deletes a subscription with a one-time signing secret', async () => {
    const owner = await createAccount('owner');
    const foreign = await createAccount('foreign');

    const created = await createWebhook(
      jsonRequest('/api/v1/webhooks', 'POST', owner.apiKey, {
        url: 'https://hooks.example.com/events',
        events: ['job.completed', 'job.failed'],
      })
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      success: boolean;
      secret: string;
      webhook: { id: string; url: string; events: string[]; paused: boolean; hasSecret: boolean };
    };
    expect(createdBody.success).toBe(true);
    expect(createdBody.secret).toMatch(/^whsec_[a-f0-9]{64}$/);
    expect(createdBody.webhook).toMatchObject({
      url: 'https://hooks.example.com/events',
      events: ['job.completed', 'job.failed'],
      paused: false,
      hasSecret: true,
    });
    const id = createdBody.webhook.id;
    expect(await getWebhookSecretStore().getSecretRecord(owner.user.id, id)).not.toBeNull();

    const list = await listWebhooks(jsonRequest('/api/v1/webhooks', 'GET', owner.apiKey));
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { total: number; webhooks: Array<Record<string, unknown>> };
    expect(listBody.total).toBe(1);
    expect(listBody.webhooks[0]?.secret).toBeUndefined();

    expect((await getWebhook(jsonRequest(`/api/v1/webhooks/${id}`, 'GET', foreign.apiKey), { params: Promise.resolve({ id }) })).status).toBe(404);
    expect((await patchWebhook(jsonRequest(`/api/v1/webhooks/${id}`, 'PATCH', owner.apiKey, { paused: true }), { params: Promise.resolve({ id }) })).status).toBe(200);
    const paused = (await getWebhook(jsonRequest(`/api/v1/webhooks/${id}`, 'GET', owner.apiKey), { params: Promise.resolve({ id }) })).json();
    expect((await paused).webhook.paused).toBe(true);

    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    webhookDispatcher.useFetch(vi.fn(async () => new Response('', { status: 200 })) as never);
    const tested = await testWebhook(
      jsonRequest(`/api/v1/webhooks/${id}/test`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id }) }
    );
    expect(tested.status).toBe(200);
    const testedBody = (await tested.json()) as Record<string, unknown>;
    expect(testedBody).toMatchObject({ success: true, delivered: true, webhookId: id, statusCode: 200 });

    const deliveries = await listDeliveries(
      jsonRequest(`/api/v1/webhooks/${id}/deliveries`, 'GET', owner.apiKey),
      { params: Promise.resolve({ id }) }
    );
    expect(deliveries.status).toBe(200);
    const deliveryBody = (await deliveries.json()) as { total: number; deliveries: Array<Record<string, unknown>> };
    expect(deliveryBody.total).toBe(1);
    expect(deliveryBody.deliveries[0]).toMatchObject({ subscriptionId: id, event: 'webhook.test', success: true, statusCode: 200 });

    const removed = await deleteWebhook(
      jsonRequest(`/api/v1/webhooks/${id}`, 'DELETE', owner.apiKey),
      { params: Promise.resolve({ id }) }
    );
    expect(removed.status).toBe(204);
    expect(await webhookSubscriptionStore.get(id, owner.user.id)).toBeNull();
    expect(await getWebhookSecretStore().getSecretRecord(owner.user.id, id)).toBeNull();
    expect((await deleteWebhook(jsonRequest(`/api/v1/webhooks/${id}`, 'DELETE', owner.apiKey), { params: Promise.resolve({ id }) })).status).toBe(404);
  });

  it('rejects invalid URLs, unknown events, empty filters, and private hosts', async () => {
    const owner = await createAccount('validation');
    const cases: Array<Record<string, unknown>> = [
      { url: 'http://127.0.0.1/hook', events: ['job.completed'] },
      { url: 'ftp://hooks.example.com/hook', events: ['job.completed'] },
      { url: 'https://hooks.example.com/hook', events: [] },
      { url: 'https://hooks.example.com/hook', events: ['job.unknown'] },
    ];
    for (const body of cases) {
      const res = await createWebhook(jsonRequest('/api/v1/webhooks', 'POST', owner.apiKey, body));
      expect(res.status).toBe(400);
    }
  });

  it('fans events out only to active subscriptions whose filter matches', async () => {
    const owner = await createAccount('fanout');
    const matching = await webhookSubscriptionStore.create(owner.user.id, {
      url: 'https://hooks.example.com/matching',
      events: ['job.*'],
      paused: false,
    });
    await getWebhookSecretStore().setPrimarySecret(owner.user.id, matching.id, 'whsec_fanout_matching_1234567890');
    const paused = await webhookSubscriptionStore.create(owner.user.id, {
      url: 'https://hooks.example.com/paused',
      events: ['*'],
      paused: true,
    });
    await getWebhookSecretStore().setPrimarySecret(owner.user.id, paused.id, 'whsec_fanout_paused_1234567890');
    const enqueueSpy = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job' } as never);

    const count = await fanOutWebhookEventToSubscriptions({
      ownerUserId: owner.user.id,
      event: 'job.completed',
      data: { jobId: 'job_1' },
      sourceId: 'job_1',
    });

    expect(count).toBe(1);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy.mock.calls[0]?.[0]).toBe('https://hooks.example.com/matching');
    expect(enqueueSpy.mock.calls[0]?.[1]).toBe('job.completed');
    expect(enqueueSpy.mock.calls[0]?.[4]).toMatchObject({
      ownerUserId: owner.user.id,
      targetId: matching.id,
      subscriptionId: matching.id,
    });
  });

  it('caps subscriptions per account', async () => {
    const owner = await createAccount('limit');
    for (let index = 0; index < MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT; index += 1) {
      await createWebhook(
        jsonRequest('/api/v1/webhooks', 'POST', owner.apiKey, {
          url: `https://hooks.example.com/${index}`,
          events: ['job.completed'],
        })
      );
    }
    const refused = await createWebhook(
      jsonRequest('/api/v1/webhooks', 'POST', owner.apiKey, {
        url: 'https://hooks.example.com/overflow',
        events: ['job.completed'],
      })
    );
    expect(refused.status).toBe(409);
  });

  it('enforces a per-subscription cooldown on /test and redacts unexpected test errors', async () => {
    const owner = await createAccount('cooldown');
    const subA = await webhookSubscriptionStore.create(owner.user.id, {
      url: 'https://hooks.example.com/sub-a',
      events: ['job.completed'],
      paused: false,
    });
    const subB = await webhookSubscriptionStore.create(owner.user.id, {
      url: 'https://hooks.example.com/sub-b',
      events: ['job.completed'],
      paused: false,
    });

    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const dispatchSpy = vi.spyOn(webhookDispatcher, 'dispatch').mockResolvedValue({
      id: 'dlv_1',
      success: true,
      finalStatusCode: 200,
      totalAttempts: 1,
      durationMs: 12,
      attempts: [{ attempt: 1, statusCode: 200, durationMs: 12 }],
    } as never);

    const first = await testWebhook(
      jsonRequest(`/api/v1/webhooks/${subA.id}/test`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: subA.id }) }
    );
    expect(first.status).toBe(200);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    // Immediate repeat on the same subscription is rejected with 429 + Retry-After.
    const repeat = await testWebhook(
      jsonRequest(`/api/v1/webhooks/${subA.id}/test`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: subA.id }) }
    );
    expect(repeat.status).toBe(429);
    expect(Number(repeat.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const repeatBody = (await repeat.json()) as { type: string };
    expect(repeatBody.type).toContain('rate-limited');
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    // Different subscription is unaffected and unexpected dispatch error logs redacted text only.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    dispatchSpy.mockRejectedValueOnce(new Error('POST https://user:secretpw@hooks.example.com/sub-b?sig=leak777 failed'));
    const failed = await testWebhook(
      jsonRequest(`/api/v1/webhooks/${subB.id}/test`, 'POST', owner.apiKey),
      { params: Promise.resolve({ id: subB.id }) }
    );
    expect(failed.status).toBe(500);
    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = errSpy.mock.calls[0]?.[1];
    expect(typeof logged).toBe('string');
    expect(String(logged)).not.toContain('secretpw');
    expect(String(logged)).not.toContain('leak777');
  });

  it('logs Redis write errors in WebhookDeliveryLogStore.record before falling back to process memory', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failingRedis = {
      lpush: vi.fn().mockRejectedValue(new Error('ECONNREFUSED redis://:redispass@127.0.0.1:6379')),
      ltrim: vi.fn(),
      expire: vi.fn(),
      lrange: vi.fn().mockRejectedValue(new Error('offline')),
    };
    webhookDeliveryLogStore.setRedisClient(failingRedis as never);

    const recorded = await webhookDeliveryLogStore.record({
      deliveryId: 'dlv_test_err_1',
      ownerUserId: 'usr_log_err',
      subscriptionId: 'whsub_1234567890abcdef',
      event: 'webhook.test',
      url: 'https://hooks.example.com/hook',
      success: true,
      statusCode: 200,
      attempts: 1,
      durationMs: 10,
    });
    expect(recorded.id).toMatch(/^dlv_/);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('Redis record failed');
    expect(String(errSpy.mock.calls[0]?.[1])).not.toContain('redispass');

    const page = await webhookDeliveryLogStore.list('usr_log_err');
    expect(page.total).toBe(1);
    expect(page.entries[0]?.id).toBe(recorded.id);
    expect(errSpy).toHaveBeenCalledTimes(2);
    expect(String(errSpy.mock.calls[1]?.[0])).toContain('Redis read failed');
  });

  it('uses readyGatedRedis via hasConfiguredRedis in WebhookSubscriptionStore when REDIS_URL is set without a shared client', async () => {
    const { WebhookSubscriptionStore, WebhookSubscriptionStoreUnavailableError } = await import('@/lib/webhooks/store');
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    const store = new WebhookSubscriptionStore();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(store.list('usr_configured_redis')).rejects.toBeInstanceOf(WebhookSubscriptionStoreUnavailableError);
      expect(errSpy).toHaveBeenCalled();
    } finally {
      // Disconnect any lazy client created by the test instance so open handles do not linger.
      const configured = (store as unknown as { configuredRedis?: { disconnect?: () => void } | null }).configuredRedis;
      configured?.disconnect?.();
    }
  });
});
