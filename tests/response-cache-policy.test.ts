import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const guard = vi.hoisted(() => ({
  validateApiAccess: vi.fn(async () => ({
    authorized: true,
    user: { id: 'admin-user' },
    apiKey: { scopes: ['*'] },
  })),
}));

vi.mock('@/lib/api-keys/guard', () => ({
  validateApiAccess: guard.validateApiAccess,
  authErrorHeaders: () => ({}),
}));

const probes = vi.hoisted(() => ({
  getHealthStatus: vi.fn(async () => 'healthy' as const),
  getHealthReport: vi.fn(async () => ({
    status: 'healthy' as const,
    checkedAt: '2026-12-16T00:00:00.000Z',
    components: {},
  })),
}));

vi.mock('@/lib/health/required-probes', () => ({
  getHealthStatus: probes.getHealthStatus,
  HEALTH_CACHE_TTL_MS: 5_000,
}));

vi.mock('@/lib/health/probes', () => ({
  getHealthReport: probes.getHealthReport,
  HEALTH_CACHE_TTL_MS: 5_000,
}));

import { GET as healthGet } from '../src/app/api/health/route';
import { GET as openApiGet } from '../src/app/api/openapi.json/route';
import { GET as openApiV1Get } from '../src/app/api/v1/openapi.json/route';
import { GET as formatsGet } from '../src/app/api/formats/route';
import { GET as meGet } from '../src/app/api/auth/me/route';

afterEach(() => {
  vi.clearAllMocks();
  guard.validateApiAccess.mockResolvedValue({
    authorized: true,
    user: { id: 'admin-user' },
    apiKey: { scopes: ['*'] },
  });
  probes.getHealthStatus.mockResolvedValue('healthy');
});

describe('production response cache policy', () => {
  it('answers the anonymous readiness probe from the light status path with no-store, never running the detailed report', async () => {
    const res = await healthGet(new NextRequest('http://localhost:3000/api/health'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'healthy' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(probes.getHealthStatus).toHaveBeenCalledTimes(1);
    expect(probes.getHealthReport).not.toHaveBeenCalled();
  });

  it('keeps the authenticated health detail and its refusals out of caches', async () => {
    const detail = await healthGet(
      new NextRequest('http://localhost:3000/api/health', { headers: { Authorization: 'Bearer ec_live_test' } })
    );
    expect(detail.status).toBe(200);
    expect(detail.headers.get('cache-control')).toBe('no-store');
    expect(probes.getHealthReport).toHaveBeenCalledTimes(1);

    guard.validateApiAccess.mockResolvedValueOnce({
      authorized: true,
      user: { id: 'reader-user' },
      apiKey: { scopes: ['convert:read'] },
    });
    const refused = await healthGet(
      new NextRequest('http://localhost:3000/api/health', { headers: { Authorization: 'Bearer ec_live_test' } })
    );
    expect(refused.status).toBe(403);
    expect(refused.headers.get('cache-control')).toBe('no-store');
  });

  it('gives the public OpenAPI document and format catalogue edge cache lifetimes', async () => {
    const full = await openApiGet();
    expect(full.status).toBe(200);
    expect(full.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=3600, stale-while-revalidate=86400');

    const publicAlias = await openApiV1Get();
    expect(publicAlias.status).toBe(200);
    expect(publicAlias.headers.get('cache-control')).toBe(
      'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400'
    );

    const formats = await formatsGet(new NextRequest('http://localhost:3000/api/formats'));
    expect(formats.status).toBe(200);
    expect(formats.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300, stale-while-revalidate=600');
  });

  it('never caches per-visitor session answers', async () => {
    const res = await meGet(new NextRequest('http://localhost:3000/api/auth/me'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});
