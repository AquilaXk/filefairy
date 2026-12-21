import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIdempotencyKey } from '../src/lib/idempotency-key';

describe('createIdempotencyKey', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses crypto.randomUUID when the runtime provides it', () => {
    vi.stubGlobal('crypto', { randomUUID: () => '00000000-0000-4000-8000-000000000001' });
    expect(createIdempotencyKey('idem')).toBe('00000000-0000-4000-8000-000000000001');
  });

  it('falls back to crypto.getRandomValues without touching Math.random', () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0xab);
      return bytes;
    });
    vi.stubGlobal('crypto', { getRandomValues });
    const mathRandom = vi.spyOn(Math, 'random');

    const key = createIdempotencyKey('ck');

    expect(key).toMatch(/^ck_\d+_(ab){16}$/);
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(mathRandom).not.toHaveBeenCalled();
  });

  it('fails closed when no secure random source exists', () => {
    vi.stubGlobal('crypto', {});
    expect(() => createIdempotencyKey('conv')).toThrow(/cryptographically secure random source/);
  });
});
