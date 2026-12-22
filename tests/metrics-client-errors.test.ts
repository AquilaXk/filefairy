import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as reportClientError } from '../src/app/api/client-errors/route';
import { resetLoginRateLimiterStore } from '../src/lib/auth/login-rate-limiter';
import { observeClientError } from '../src/lib/metrics/instruments';
import { reading, resetMetrics } from './helpers/metrics-readings';

const SAME_ORIGIN = {
  'sec-fetch-site': 'same-origin',
  'user-agent': 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36',
  'content-type': 'application/json',
  host: 'convert.example.test',
};

function post(body: unknown, client = '198.51.100.23'): Promise<Response> {
  return reportClientError(
    new NextRequest('https://convert.example.test/api/client-errors', {
      method: 'POST',
      headers: { ...SAME_ORIGIN, 'x-forwarded-for': client },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetLoginRateLimiterStore();
  resetMetrics();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('easyconvert_client_errors_total', () => {
  it('counts each accepted crash report by its kind and nothing for a refused request', async () => {
    const accepted = await post({ kind: 'boundary', name: 'TypeError', message: 'x failed', path: '/pdf-to-jpg' });
    const refused = await post({ kind: 'log', name: 'Error', message: 'x', path: '/' });

    expect(accepted.status).toBe(204);
    expect(refused.status).toBe(400);
    expect(await reading('easyconvert_client_errors_total', { kind: 'boundary' })).toBe(1);
    expect(await reading('easyconvert_client_errors_total', { kind: 'error' })).toBe(0);
  });

  it('maps a value outside the closed list to the error kind', async () => {
    observeClientError('someone@example.com');
    observeClientError('unhandledrejection');

    expect(await reading('easyconvert_client_errors_total', { kind: 'error' })).toBe(1);
    expect(await reading('easyconvert_client_errors_total', { kind: 'unhandledrejection' })).toBe(1);
  });
});
