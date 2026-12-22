import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { openLimitedSharp } from '../src/lib/conversions/image-input-limits';
import {
  DEFAULT_SHARP_TIMEOUT_SECONDS,
  MAX_SHARP_TIMEOUT_SECONDS,
  SHARP_TIMEOUT_HEADROOM_MS,
  sharpTimeoutSeconds,
  withImageOperationDeadline,
} from '../src/lib/conversions/image-operation-deadline';
import { JOB_DEADLINE_AT } from '../src/lib/conversions/job-time';

const NOW = 1_000_000;

function withDeadline<T>(deadlineAt: number | undefined, operation: () => T): T {
  return withImageOperationDeadline(deadlineAt === undefined ? undefined : { [JOB_DEADLINE_AT]: deadlineAt }, operation);
}

describe('image library processing timeout', () => {
  it('binds each pipeline to the job deadline less the reply headroom', () => {
    expect(withDeadline(NOW + 90_000, () => sharpTimeoutSeconds(NOW))).toBe(88);
    expect(withDeadline(NOW + 90_999, () => sharpTimeoutSeconds(NOW))).toBe(88);
    expect(withDeadline(NOW + 300_000, () => sharpTimeoutSeconds(NOW))).toBe(298);
  });

  it('gives a call with no job deadline a finite default ceiling', () => {
    expect(withDeadline(undefined, () => sharpTimeoutSeconds(NOW))).toBe(DEFAULT_SHARP_TIMEOUT_SECONDS);
    expect(sharpTimeoutSeconds(NOW)).toBe(DEFAULT_SHARP_TIMEOUT_SECONDS);
  });

  it('never returns a zero, negative or over-ceiling timeout', () => {
    expect(withDeadline(NOW + 1_000, () => sharpTimeoutSeconds(NOW))).toBe(1);
    expect(withDeadline(NOW - 60_000, () => sharpTimeoutSeconds(NOW))).toBe(1);
    expect(withDeadline(NOW + 10 * 60 * 60 * 1000, () => sharpTimeoutSeconds(NOW))).toBe(MAX_SHARP_TIMEOUT_SECONDS);
    expect(withDeadline(NOW + SHARP_TIMEOUT_HEADROOM_MS + 1, () => sharpTimeoutSeconds(NOW))).toBe(1);
  });

  it('propagates the deadline across awaited work to a pipeline opened later', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const pipeline = await withDeadline(NOW + 90_000, async () => {
      await Promise.resolve();
      return openLimitedSharp(png);
    });
    const options = (pipeline as unknown as { options: { timeoutSeconds: number } }).options;
    expect(options.timeoutSeconds).toBeGreaterThanOrEqual(1);
    expect(options.timeoutSeconds).toBeLessThanOrEqual(89);
  });

  it('leaves the default ceiling on a pipeline opened outside a conversion scope', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const options = (openLimitedSharp(png) as unknown as { options: { timeoutSeconds: number } }).options;
    expect(options.timeoutSeconds).toBe(DEFAULT_SHARP_TIMEOUT_SECONDS);
  });
});
