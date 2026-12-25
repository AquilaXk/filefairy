import { describe, expect, it, vi } from 'vitest';
import {
  EXPORT_OPERATIONS,
  GRAPH_OPERATIONS,
  IMPORT_OPERATIONS,
  baseWeightOfOperation,
  chargeSpecOf,
  graphNodeCharge,
  graphNodeReservedUnits,
  graphReservationUnits,
  isSurchargeEligibleOperation,
} from '../src/lib/jobs/graph-operations';
import { NodeQuotaExceededError, holdUnitsForInputs } from '../src/lib/queue/graph/node-reservation';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';

/** The unified charge rules, weights, surcharges, and reservations of all 40 graph operations. */

const NOTHING_OPTIMIZED: never[] = [];

describe('what a graph node charges once it ended', () => {
  const LIGHT_PER_OUTPUT_OPS = [
    'thumbnail',
    'pdf.watermark',
    'pdf.protect',
    'pdf.unlock',
    'pdf.split-pages',
    'pdf.extract-pages',
    'pdf.delete-pages',
    'pdf.reorder-pages',
    'pdf.rotate-pages',
    'pdf.sign',
    'metadata.write',
  ] as const;

  const MEDIUM_PER_OUTPUT_OPS = ['ocr', 'pdf.redact', 'watermark'] as const;

  it.each(LIGHT_PER_OUTPUT_OPS)('charges light per-output %s 1 credit per output', (op) => {
    expect(baseWeightOfOperation(op)).toBe(1);
    expect(graphNodeCharge(op, { outputs: 3, optimizations: NOTHING_OPTIMIZED })).toBe(3);
  });

  it.each(MEDIUM_PER_OUTPUT_OPS)('charges medium per-output %s 2 credits per output', (op) => {
    expect(baseWeightOfOperation(op)).toBe(2);
    expect(graphNodeCharge(op, { outputs: 3, optimizations: NOTHING_OPTIMIZED })).toBe(6);
  });

  it('charges heavy per-output media.package 4 credits per output', () => {
    expect(baseWeightOfOperation('media.package')).toBe(4);
    expect(graphNodeCharge('media.package', { outputs: 2, optimizations: NOTHING_OPTIMIZED })).toBe(8);
  });

  it('charges a convert node the credits of the class of each input, and its minutes beyond the first', () => {
    const product = { outputs: 3, optimizations: NOTHING_OPTIMIZED };
    expect(graphNodeCharge('convert', product, { inputClassCredits: [2, 1, 4], processingMs: 30_000 })).toBe(7);
    expect(graphNodeCharge('convert', product, { inputClassCredits: [2, 1, 4], processingMs: 130_000 })).toBe(9);
    expect(
      graphNodeCharge('convert', product, {
        inputClassCredits: [2, 1, 4],
        processingMs: 130_000,
        perFileDurationsMs: [70_000, 30_000, 125_000],
      })
    ).toBe(7 + 1 + 0 + 2);
    expect(
      graphNodeCharge('convert', { outputs: 0, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [2], processingMs: 130_000 })
    ).toBe(0);
  });

  it('adds minuteSurcharge to slow billable non-convert operations (including perFileDurationsMs)', () => {
    expect(graphNodeCharge('ocr', { outputs: 1, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 125_000 })).toBe(4);
    expect(
      graphNodeCharge('ocr', { outputs: 2, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 200_000, perFileDurationsMs: [75_000, 130_000] })
    ).toBe(4 + 1 + 2);
    expect(
      graphNodeCharge('capture.website', { outputs: 1, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 125_000 })
    ).toBe(2 + 2);
    expect(
      graphNodeCharge('media.package', { outputs: 1, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 185_000 })
    ).toBe(4 + 3);
    expect(
      graphNodeCharge('merge', { outputs: 1, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 90_000 })
    ).toBe(1 + 1);
  });

  it('never adds minuteSurcharge to free imports/exports, zero-output nodes, or zero-gain optimize runs', () => {
    for (const op of [...IMPORT_OPERATIONS, ...EXPORT_OPERATIONS]) {
      expect(chargeSpecOf(op)).toEqual({ rule: 'free', baseWeight: 0, surchargeEligible: false });
      expect(isSurchargeEligibleOperation(op)).toBe(false);
      expect(
        graphNodeCharge(op, { outputs: 2, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 300_000, perFileDurationsMs: [180_000, 120_000] })
      ).toBe(0);
    }
    expect(
      graphNodeCharge(
        'optimize',
        { outputs: 2, optimizations: [{ optimized: false }, { optimized: false }] },
        { inputClassCredits: [], processingMs: 185_000, perFileDurationsMs: [95_000, 90_000] }
      )
    ).toBe(0);
    expect(
      graphNodeCharge('ocr', { outputs: 0, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 185_000 })
    ).toBe(0);
    expect(
      graphNodeCharge('capture.website', { outputs: 0, optimizations: NOTHING_OPTIMIZED }, { inputClassCredits: [], processingMs: 185_000 })
    ).toBe(0);
  });

  it('charges an optimize node 1 credit per gained output plus surcharge only when at least one output gained', () => {
    const optimizations = [{ optimized: true }, { optimized: false }, { optimized: true }];
    expect(graphNodeCharge('optimize', { outputs: 3, optimizations })).toBe(2);
    expect(graphNodeCharge('optimize', { outputs: 3, optimizations }, { inputClassCredits: [], processingMs: 90_000 })).toBe(3);
  });

  it.each(['merge', 'metadata', 'archive.create', 'archive.extract'])('charges light once-op %s 1 credit', (op) => {
    expect(graphNodeCharge(op, { outputs: 4, optimizations: NOTHING_OPTIMIZED })).toBe(1);
  });

  it('charges medium once-op capture.website 2 credits and marks it surcharge-eligible', () => {
    expect(graphNodeCharge('capture.website', { outputs: 1, optimizations: NOTHING_OPTIMIZED })).toBe(2);
    expect(isSurchargeEligibleOperation('capture.website')).toBe(true);
  });

  it('defines a complete ChargeSpec for all 40 operations and refuses unknown operations', () => {
    expect(GRAPH_OPERATIONS).toHaveLength(40);
    for (const op of GRAPH_OPERATIONS) {
      const spec = chargeSpecOf(op);
      const isFree = IMPORT_OPERATIONS.has(op) || EXPORT_OPERATIONS.has(op);
      expect(spec.surchargeEligible, op).toBe(!isFree);
      if (isFree) expect(spec.baseWeight, op).toBe(0);
      else expect(spec.baseWeight, op).toBeGreaterThanOrEqual(1);
    }
    expect(isSurchargeEligibleOperation('teleport')).toBe(false);
    expect(isSurchargeEligibleOperation(undefined)).toBe(false);
    expect(() => graphNodeCharge('teleport', { outputs: 1, optimizations: NOTHING_OPTIMIZED })).toThrow(/teleport/);
  });
});

describe('what a graph reserves when it is submitted and extends on multi-file inputs', () => {
  it('reserves by baseWeight for per-output, once, and free operations', () => {
    expect(
      graphReservationUnits({
        a: { op: 'import.upload' },
        b: { op: 'import.url' },
        conv: { op: 'convert', input: ['a', 'b'] }, // 2
        text: { op: 'ocr', input: 'a' }, // 1 * 2 = 2
        thumb: { op: 'thumbnail', input: ['a', 'b'] }, // 2 * 1 = 2
        opt: { op: 'optimize', input: ['a', 'b'] }, // 2 * 1 = 2
        pack: { op: 'media.package', input: 'a' }, // 1 * 4 = 4
        shot: { op: 'capture.website' }, // once: 2
        both: { op: 'merge', input: ['conv', 'text'] }, // once: 1
        out: { op: 'export.internal', input: ['both', 'thumb', 'opt', 'pack', 'shot'] }, // 0
      })
    ).toBe(15);
  });

  it('reserves nothing for a graph that only moves files', () => {
    expect(graphReservationUnits({ link: { op: 'import.url' }, out: { op: 'export.url', input: 'link' } })).toBe(0);
  });

  it('refuses an operation it does not know', () => {
    expect(() => graphReservationUnits({ odd: { op: 'teleport' } })).toThrow(/teleport/);
    expect(() => graphNodeReservedUnits({ op: 'teleport', input: 'a' })).toThrow(/teleport/);
  });

  it('extends reservations by baseWeight * extra files in holdUnitsForInputs (ocr x2, media.package x4)', async () => {
    const extendSpy = vi.spyOn(redisKeyStore, 'extendQuota').mockResolvedValue({ status: 'extended' });
    try {
      // ocr declared 1 input (reserved 2), receives 3 unpacked files (needs 6 -> extra 4)
      await holdUnitsForInputs('g_ext', 'ocr_node', { op: 'ocr', input: 'unzip' }, 3, 'res_1');
      expect(extendSpy).toHaveBeenCalledWith('res_1', 'ocr_node', 4);

      // media.package declared 1 input (reserved 4), receives 3 unpacked files (needs 12 -> extra 8)
      await holdUnitsForInputs('g_ext', 'pkg_node', { op: 'media.package', input: 'unzip' }, 3, 'res_1');
      expect(extendSpy).toHaveBeenCalledWith('res_1', 'pkg_node', 8);

      // When it does not fit, throws NodeQuotaExceededError
      extendSpy.mockResolvedValueOnce({ status: 'does-not-fit', remaining: 3 });
      await expect(
        holdUnitsForInputs('g_ext', 'pkg_node', { op: 'media.package', input: 'unzip' }, 3, 'res_1')
      ).rejects.toBeInstanceOf(NodeQuotaExceededError);
    } finally {
      extendSpy.mockRestore();
    }
  });
});
