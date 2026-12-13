import { describe, expect, it } from 'vitest';
import { DEFAULT_CREDIT_RESERVE, HEALTH_BACKOFF_START_MS, HEALTH_BACKOFF_TRIES, HEALTH_EVERY_JOBS, MAX_CONSECUTIVE_5XX, MAX_IN_FLIGHT } from '../bench/production/config';
import { Governor, MAX_RETRY_AFTER_MS, runLimited, StopRun } from '../bench/production/protect';

/**
 * What keeps the probe from hurting the service: the pause for Retry-After, the stop after a streak of 5xx, the readiness check
 * with its doubling wait, the credit reserve, the time cap and the limit of two requests in flight. All on a fake clock.
 */

function fakeClock() {
  const clock = { time: 1_000_000, now: () => clock.time, sleep: async (ms: number) => void (clock.time += ms) };
  return clock;
}

function governor(overrides: Partial<ConstructorParameters<typeof Governor>[0]> = {}) {
  const clock = fakeClock();
  const instance = new Governor({ timeCapMs: 60 * 60_000, creditReserve: 10, healthy: async () => true, clock, ...overrides });
  return { instance, clock };
}

describe('Retry-After', () => {
  it('holds every job until the time the service named, whichever job asks next', async () => {
    const { instance, clock } = governor();
    await instance.admit(1);
    const start = clock.time;
    instance.busy(429, '30', 0);
    await instance.admit(1);
    expect(clock.time - start).toBeGreaterThanOrEqual(30_000);
  });

  it('reads an HTTP date as well as seconds', async () => {
    const { instance, clock } = governor();
    const date = new Date(clock.time + 45_000).toUTCString();
    expect(instance.busy(503, date, 0)).toBeGreaterThanOrEqual(44_000);
  });

  it('waits at least the ordinary backoff, doubling with the try, when the service names no time', () => {
    const { instance } = governor();
    expect(instance.busy(503, null, 0)).toBe(2000);
    expect(instance.busy(503, null, 2)).toBe(8000);
  });

  it('waits a default window for a 429 that names no time', () => {
    const { instance } = governor();
    expect(instance.busy(429, null, 0)).toBe(30_000);
  });

  it('ends the run instead of waiting longer than MAX_RETRY_AFTER_MS', () => {
    const { instance } = governor();
    const asked = String(MAX_RETRY_AFTER_MS / 1000 + 1);
    expect(() => instance.busy(429, asked, 0)).toThrow(StopRun);
    expect(instance.stop).toMatchObject({ reason: 'rate-limit-too-long' });
  });
});

describe('the stop rules', () => {
  it(`stops on the ${MAX_CONSECUTIVE_5XX}th 5xx in a row, at the next admission, and keeps the reason`, async () => {
    const { instance } = governor();
    for (let i = 1; i < MAX_CONSECUTIVE_5XX; i++) {
      await instance.admit(1);
      instance.serverFailed('HTTP 500');
    }
    await instance.admit(1);
    instance.serverFailed('HTTP 502');
    await expect(instance.admit(1)).rejects.toMatchObject({ reason: 'consecutive-5xx', message: expect.stringContaining('HTTP 502') });
  });

  it('counts a streak, not a total: an answer that is not a 5xx starts the count again', async () => {
    const { instance } = governor();
    for (let round = 0; round < 3; round++) {
      for (let i = 1; i < MAX_CONSECUTIVE_5XX; i++) instance.serverFailed('HTTP 500');
      instance.succeeded(null);
    }
    await expect(instance.admit(1)).resolves.toBeUndefined();
    expect(instance.stop).toBeNull();
  });

  it('stops at the time cap before a job starts', async () => {
    const { instance, clock } = governor({ timeCapMs: 10 * 60_000 });
    await instance.admit(1);
    clock.time += 10 * 60_000;
    await expect(instance.admit(1)).rejects.toMatchObject({ reason: 'time-cap' });
  });

  it('stops when the credits left cannot pay the next job and the reserve', async () => {
    const { instance } = governor({ creditReserve: DEFAULT_CREDIT_RESERVE });
    instance.succeeded(DEFAULT_CREDIT_RESERVE + 3);
    await expect(instance.admit(4)).rejects.toMatchObject({ reason: 'credits' });
  });

  it('lets a job through that leaves exactly the reserve', async () => {
    const { instance } = governor({ creditReserve: 10 });
    instance.succeeded(14);
    await expect(instance.admit(4)).resolves.toBeUndefined();
  });

  it('stops for good when the key is refused', async () => {
    const { instance } = governor();
    expect(() => instance.rejectedKey(401)).toThrow(StopRun);
    await expect(instance.admit(1)).rejects.toMatchObject({ reason: 'auth' });
  });
});

describe('the readiness check', () => {
  it('runs before the first job and then every HEALTH_EVERY_JOBS jobs', async () => {
    let calls = 0;
    const { instance } = governor({ healthy: async () => (calls += 1) > 0 });
    for (let i = 0; i < HEALTH_EVERY_JOBS * 2 + 1; i++) await instance.admit(1);
    expect(calls).toBe(3);
  });

  it('runs again after a 5xx', async () => {
    let calls = 0;
    const { instance } = governor({ healthy: async () => (calls += 1) > 0 });
    await instance.admit(1);
    instance.serverFailed('HTTP 500');
    await instance.admit(1);
    expect(calls).toBe(2);
  });

  it('waits, doubling, while the service is not healthy, and goes on once it is', async () => {
    let calls = 0;
    const { instance, clock } = governor({ healthy: async () => (calls += 1) >= 4 });
    const start = clock.time;
    await instance.admit(1);
    expect(clock.time - start).toBe(HEALTH_BACKOFF_START_MS * (1 + 2 + 4));
  });

  it('stops when the service stays unhealthy through every wait', async () => {
    const { instance, clock } = governor({ healthy: async () => false });
    const start = clock.time;
    await expect(instance.admit(1)).rejects.toMatchObject({ reason: 'unhealthy' });
    expect(clock.time - start).toBe(HEALTH_BACKOFF_START_MS * (2 ** HEALTH_BACKOFF_TRIES - 1));
  });

  it('is one check when two jobs ask together', async () => {
    let calls = 0;
    const { instance } = governor({ healthy: async () => (calls += 1) > 0 });
    await Promise.all([instance.admit(1), instance.admit(1)]);
    expect(calls).toBe(1);
  });
});

describe('runLimited', () => {
  it(`has at most ${MAX_IN_FLIGHT} tasks in flight whatever limit is asked for`, async () => {
    let running = 0;
    let most = 0;
    const { results } = await runLimited(Array.from({ length: 12 }, (_, i) => i), 9, async (item) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 3));
      running -= 1;
      return item * 2;
    });
    expect(most).toBe(MAX_IN_FLIGHT);
    expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i * 2));
  });

  it('runs one at a time at limit 1', async () => {
    let running = 0;
    let most = 0;
    await runLimited([1, 2, 3, 4], 1, async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running -= 1;
    });
    expect(most).toBe(1);
  });

  it('stops taking items after a StopRun and returns the ones it did not run', async () => {
    const { results, rest } = await runLimited([1, 2, 3, 4, 5], 1, async (item) => {
      if (item === 3) throw new StopRun('time-cap', 'late');
      return item;
    });
    expect(results).toEqual([1, 2]);
    expect(rest).toEqual([3, 4, 5]);
  });

  it('rejects on any other error: that is a bug of the probe, not a stop', async () => {
    await expect(runLimited([1, 2], 1, async () => Promise.reject(new Error('bug')))).rejects.toThrow('bug');
  });
});
