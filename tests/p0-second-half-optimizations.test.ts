import { afterEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { receivePart, forgetUploadParts, type PartStore } from '../src/lib/storage/part-admission';
import { RedisRetentionLedger, RETENTION_REDIS_PREFIX } from '../src/lib/storage/retention-ledger';
import { WatchedSourceStore } from '../src/lib/watched-sources/watched-source-store';
import { pollWatchedSource } from '../src/lib/watched-sources/poller';
import * as leaderLock from '../src/lib/redis/leader-lock';
import { POST as byosListPost } from '../src/app/api/storage/byos/list/route';
import { credentialsVault } from '../src/lib/storage';
import * as apiGuard from '../src/lib/api-keys/guard';
import * as s3Listing from '../src/lib/storage/s3-customer-listing';
import { ownerOf } from '../src/lib/queue/stored-job';
import { SpreadsheetDagEngine } from '../src/lib/conversions/office/spreadsheet-formula';
import { detectLatticeTables } from '../src/lib/conversions/pdf-layout/tables';
import { hangShapes } from '../src/lib/conversions/pdf-layout/figures';
import { LayoutBudget } from '../src/lib/conversions/pdf-layout/limits';
import type { PdfContentItem, PdfContentRule, PdfPageContent } from '../src/lib/conversions/pdf-text-types';
import type { BodyBlocks } from '../src/lib/conversions/pdf-layout/figures';
import { POST as queueJobsPost } from '../src/app/api/queue/jobs/route';
import { storageProvider } from '../src/lib/storage';
import * as retentionService from '../src/lib/storage/retention-service';
import * as objectHeader from '../src/lib/storage/object-header';
import * as queueMod from '../src/lib/queue/conversion-queue';
import * as fileGuard from '../src/lib/security/file-guard';
import { AceBlowfish } from '../src/lib/conversions/archive-ace-blowfish';
import { encodeSequencesFSE, findZstdDictionarySequences, compressWithZstdDict, decompressWithZstdDict } from '../src/lib/conversions/zstd-dict';
import { BRCM_HEADER_BYTES, decodeBrcmRaw, demosaicMalvarHeCutler, type BayerOrder } from '../src/lib/conversions/raw-brcm';
import { expectNoHang } from './helpers/timing';

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start: (c) => c.close() });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P0 second-half optimizations (P0-09 through P0-17)', () => {
  it('P0-09: batches initial Redis part seeding through pipeline() once instead of per-part HSETNX fan-out', async () => {
    const uploadId = `p0-09-pipe-${Date.now()}`;
    const pipeOps: Array<unknown[]> = [];
    const exec = vi.fn(async () => pipeOps.map(() => [null, 1]));
    const pipeline = vi.fn(() => ({
      hsetnx: (...args: unknown[]) => {
        pipeOps.push(['hsetnx', ...args]);
      },
      expire: (...args: unknown[]) => {
        pipeOps.push(['expire', ...args]);
      },
      exec,
    }));
    const hsetnx = vi.fn();
    const evalFn = vi.fn(async (...args: unknown[]) => (String(args[0]).includes('otherPartsBound') ? [1, 100, 300] : 1));
    const fakeRedis = { status: 'ready', pipeline, hsetnx, eval: evalFn, del: vi.fn(async () => 2) } as unknown as Redis;

    const store: PartStore & { kind: 'remote' } = {
      kind: 'remote',
      getUploadedParts: async () => [
        { partNumber: 1, size: 100 },
        { partNumber: 2, size: 100 },
        { partNumber: 3, size: 100 },
      ],
      uploadPartStream: async (_id, pn, _s, maxBytes) => ({ partNumber: pn, size: maxBytes, etag: `e-${pn}` }),
    };

    try {
      await receivePart(store, { uploadId, partNumber: 4, declaredBytes: 100, totalSize: 1000, maxPartBytes: 200, redisClient: fakeRedis }, emptyStream());
      expect(pipeline).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(hsetnx).not.toHaveBeenCalled();
      expect(pipeOps.filter((op) => op[0] === 'hsetnx')).toHaveLength(3);

      // Second part reuses seeded ledger state without re-seeding parts 1..4.
      await receivePart(store, { uploadId, partNumber: 5, declaredBytes: 100, totalSize: 1000, maxPartBytes: 200, redisClient: fakeRedis }, emptyStream());
      expect(pipeline).toHaveBeenCalledTimes(1);
    } finally {
      forgetUploadParts(uploadId);
    }
  });

  it('P0-10: WatchedSourceStore.listSeen(keys) uses batched HMGET instead of HGETALL and poller batches skipped markFilesSeen', async () => {
    const hgetall = vi.fn(async () => ({}));
    const hmget = vi.fn(async (_key: string, ...fields: string[]) => fields.map((f) => (f === 'a.csv' ? '42' : null)));
    const fakeRedis = { status: 'ready', hgetall, hmget } as unknown as Redis;
    const store = new WatchedSourceStore();
    store.setRedisClient(fakeRedis);

    // Empty keys triggers zero Redis commands.
    expect((await store.listSeen('ws_1', 'user_1', [])).size).toBe(0);
    expect(hmget).not.toHaveBeenCalled();
    expect(hgetall).not.toHaveBeenCalled();

    // Scoped keys uses HMGET and deduplicates keys.
    const seen = await store.listSeen('ws_1', 'user_1', ['a.csv', 'b.csv', 'a.csv']);
    expect(seen.get('a.csv')).toBe(42);
    expect(seen.has('b.csv')).toBe(false);
    expect(hmget).toHaveBeenCalledTimes(1);
    expect(hmget.mock.calls[0]!.slice(1)).toEqual(['a.csv', 'b.csv']);
    expect(hgetall).not.toHaveBeenCalled();

    // Poller batches multiple unsupported skipped files into a single markFilesSeen call.
    const memStore = new WatchedSourceStore();
    const markSpy = vi.spyOn(memStore, 'markFilesSeen');
    const created = await memStore.create('user_p0_10', {
      name: 'Batch Skip Watch',
      source: { credentialId: 'cred_src', prefix: 'in/' },
      destination: { credentialId: 'cred_dst', prefix: 'out/' },
      action: { targetFormat: 'pdf' },
      enabled: true,
      seedExisting: false,
      pollIntervalSeconds: 60,
    });
    const { redisUserStore } = await import('../src/lib/auth/redis-user-store');
    const user = await redisUserStore.createUser({ email: `p0_10_${Date.now()}@example.test`, name: 'P0-10', tier: 'free' });
    const ownedWatch = await memStore.create(user.id, {
      name: 'Batch Skip Watch 2',
      source: { credentialId: 'cred_src', prefix: 'in/' },
      destination: { credentialId: 'cred_dst', prefix: 'out/' },
      action: { targetFormat: 'pdf' },
      enabled: true,
      seedExisting: false,
      pollIntervalSeconds: 60,
    });
    vi.spyOn(credentialsVault, 'get').mockResolvedValue({
      type: 's3',
      bucket: 'b',
      region: 'us-east-1',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
    } as never);

    const result = await pollWatchedSource(ownedWatch.id, user.id, {
      store: memStore,
      listFiles: async () => ({
        provider: 's3',
        entries: [
          { key: 'in/unknown1.zzzzz', size: 10 },
          { key: 'in/unknown2.zzzzz', size: 20 },
          { key: 'in/unknown3.zzzzz', size: 30 },
          { key: 'in/unknown4.zzzzz', size: 40 },
        ],
      }),
    });

    expect(created.id).toBeTruthy();
    expect(result?.skipped).toBe(4);
    expect(result?.triggeredJobIds).toEqual([]);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(markSpy.mock.calls[0]![2]).toHaveLength(4);
  });

  it('P0-11: POST /api/queue/jobs deduplicates remote storageProvider.stat to 1 call and POST /api/storage/byos/list decrypts credential once', async () => {
    vi.spyOn(apiGuard, 'validateApiAccess').mockResolvedValue({
      authorized: true,
      user: { id: 'user_p0_11', email: 'p011@test.local', name: 'P0-11', tier: 'pro' } as never,
      rateLimit: { limit: 100, remaining: 99, resetAt: Date.now() + 60_000 },
    } as never);

    // 1. Remote storageKey in POST /api/queue/jobs calls storageProvider.stat only once (not 3x).
    const origKind = (storageProvider as { kind?: string }).kind;
    Object.defineProperty(storageProvider, 'kind', { value: 'remote', configurable: true });
    const statSpy = vi.spyOn(storageProvider, 'stat').mockResolvedValue({ size: 24, lastModified: new Date() } as never);
    vi.spyOn(retentionService, 'isResultDeleted').mockResolvedValue(false);
    vi.spyOn(objectHeader, 'readObjectHeader').mockResolvedValue(Buffer.from('a,b\n1,2\n'));
    vi.spyOn(fileGuard, 'assertNotSpoofedObject').mockResolvedValue(undefined);
    vi.spyOn(apiGuard, 'reserveConversionUnit').mockResolvedValue({ reserved: true, reservationId: 'res_p0_11' } as never);
    vi.spyOn(apiGuard, 'withReservedUnit').mockImplementation(async (_id, fn) =>
      fn({
        handOff: async ({ start }: { start: (rid: string) => Promise<unknown> }) => start('res_p0_11'),
      } as never)
    );
    vi.spyOn(apiGuard, 'holdBaseCredits').mockResolvedValue(null as never);
    vi.spyOn(queueMod, 'getQueueForResourceClass').mockReturnValue({
      name: 'conversions-light',
      add: vi.fn(async () => ({ id: 'job_p0_11', state: 'waiting', progress: 0, timestamp: Date.now() })),
      getJob: vi.fn(async () => undefined),
    } as never);

    try {
      const qRes = await queueJobsPost(
        new NextRequest('http://localhost:3000/api/queue/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storageKey: 'uploads/user_p0_11/sample.csv',
            targetFormat: 'json',
            originalFilename: 'sample.csv',
          }),
        })
      );
      expect(qRes.status).toBe(200);
      expect(statSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(storageProvider, 'kind', { value: origKind, configurable: true });
    }

    // 2. POST /api/storage/byos/list calls credentialsVault.get only once (not 2x).
    const getCredSpy = vi.spyOn(credentialsVault, 'get').mockResolvedValue({
      type: 's3',
      bucket: 'my-bucket',
      region: 'us-east-1',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
    } as never);
    vi.spyOn(s3Listing, 'listS3Files').mockResolvedValue([{ key: 'folder/a.csv', size: 12 }]);

    const res = await byosListPost(
      new NextRequest('http://localhost:3000/api/storage/byos/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credentialId: 'cred_1', prefix: 'folder/' }),
      })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.entries).toEqual([{ key: 'folder/a.csv', size: 12 }]);
    expect(getCredSpy).toHaveBeenCalledTimes(1);
  });

  it('P0-12: ownerOf resolves both top-level userId and nested options.ownerUserId for webhook queue indexing', () => {
    expect(ownerOf({ userId: 'u_direct' })).toBe('u_direct');
    expect(ownerOf({ options: { ownerUserId: 'u_webhook' } })).toBe('u_webhook');
    expect(ownerOf({ userId: '', options: { ownerUserId: 'u_fallback' } })).toBe('u_fallback');
    expect(ownerOf(null)).toBeUndefined();
    expect(ownerOf({})).toBeUndefined();
  });

  it('P0-13: SpreadsheetDagEngine handles thousands of cumulative range formulas and sparse wide-column ranges quickly', async () => {
    const engine = new SpreadsheetDagEngine();
    const cells: Array<{ ref: string; formula: string }> = [];
    // 1,500 rows with cumulative range dependencies plus a sparse wide-column range.
    engine.setCell('A1', 1);
    for (let r = 2; r <= 1500; r++) {
      cells.push({ ref: `A${r}`, formula: `=A${r - 1}+1` });
    }
    cells.push({ ref: 'B1', formula: '=SUM(A1:A1500)' });
    cells.push({ ref: 'C2', formula: '=SUM(A1:ZZ1)' });

    const { evaluated, cycles } = await expectNoHang('spreadsheet 1500-row range DAG', () => engine.evaluateWithDag(cells));

    expect(cycles).toEqual([]);
    expect(evaluated['A1500']).toBe(1500);
    expect(evaluated['B1']).toBe((1500 * 1501) / 2);
    expect(evaluated['C2']).toBe(1 + (1500 * 1501) / 2);
  });

  it('P0-14: detectLatticeTables sweep-line connects multiple separate grids and hangShapes merges insertions in order', () => {
    // Two separate 2x2 ruled tables stacked vertically on one page.
    const makeGridRules = (x0: number, y0: number): PdfContentRule[] => {
      const xs = [x0, x0 + 60, x0 + 120];
      const ys = [y0, y0 + 20, y0 + 40];
      const out: PdfContentRule[] = [];
      for (const y of ys) out.push({ x0: xs[0], y0: y, x1: xs[2], y1: y, thickness: 1 });
      for (const x of xs) out.push({ x0: x, y0: ys[0], x1: x, y1: ys[2], thickness: 1 });
      return out;
    };
    const makeItems = (x0: number, y0: number, prefix: string): PdfContentItem[] => [
      { text: `${prefix}00`, x: x0 + 5, baseline: y0 + 14, width: 24, size: 10, font: 0, rtl: false, vertical: false, angled: false },
      { text: `${prefix}01`, x: x0 + 65, baseline: y0 + 14, width: 24, size: 10, font: 0, rtl: false, vertical: false, angled: false },
      { text: `${prefix}10`, x: x0 + 5, baseline: y0 + 34, width: 24, size: 10, font: 0, rtl: false, vertical: false, angled: false },
      { text: `${prefix}11`, x: x0 + 65, baseline: y0 + 34, width: 24, size: 10, font: 0, rtl: false, vertical: false, angled: false },
    ];

    const rules = [...makeGridRules(50, 50), ...makeGridRules(50, 200)];
    const items = [...makeItems(50, 50, 'T1_'), ...makeItems(50, 200, 'T2_')];
    const fonts = [{ name: 'Helvetica', bold: false, italic: false, monospace: false, serif: false }];
    const res = detectLatticeTables(rules, items, fonts, new LayoutBudget(100_000), 1);
    expect(res.tables).toHaveLength(2);
    expect(res.remaining).toHaveLength(0);
    expect(res.tables[0]!.box).toEqual({ x0: 50, y0: 50, x1: 170, y1: 90 });
    expect(res.tables[1]!.box).toEqual({ x0: 50, y0: 200, x1: 170, y1: 240 });

    // hangShapes: two separate shape groups inserted before the same block must preserve page order.
    const body: BodyBlocks = {
      model: [
        { type: 'paragraph', runs: [{ text: 'Page 1 tail', bold: false, italic: false, monospace: false }], rtl: false, align: 'left' },
        { type: 'paragraph', runs: [{ text: 'Page 2 tail', bold: false, italic: false, monospace: false }], rtl: false, align: 'left' },
      ],
      columnsOf: [1, 1],
      origins: [
        { pageNumber: 1, box: { x0: 50, y0: 500, x1: 300, y1: 520 } },
        { pageNumber: 2, box: { x0: 50, y0: 500, x1: 300, y1: 520 } },
      ],
      pageOf: [1, 2],
    };
    const pages: PdfPageContent[] = [
      {
        pageNumber: 1,
        width: 612,
        height: 792,
        items: [],
        rules: [],
        images: [],
        unmappedGlyphs: 0,
        operatorsSkipped: false,
        rulesTruncated: false,
        shapes: [
          { kind: 'rect', x0: 50, y0: 100, x1: 150, y1: 140, stroke: 0x000000, strokeWidth: 1, z: 1 },
          { kind: 'rect', x0: 50, y0: 220, x1: 150, y1: 260, stroke: 0x000000, strokeWidth: 1, z: 2 },
        ],
      },
      {
        pageNumber: 2,
        width: 612,
        height: 792,
        items: [],
        rules: [],
        images: [],
        unmappedGlyphs: 0,
        operatorsSkipped: false,
        rulesTruncated: false,
        shapes: [],
      },
    ];
    hangShapes(body, pages, { uncarried: (p: PdfPageContent) => p.shapes } as never, new Map());
    expect(body.model).toHaveLength(4);
    expect(body.pageOf).toEqual([1, 1, 1, 2]);
    expect(body.origins[0]).toBeNull();
    expect(body.origins[1]).toBeNull();
    expect(body.origins[2]?.pageNumber).toBe(1);
    expect(body.origins[3]?.pageNumber).toBe(2);
    expect((body.model[0] as { spacerPt?: number }).spacerPt).toBe(40);
    expect((body.model[1] as { spacerPt?: number }).spacerPt).toBe(40);
  });

  it('P0-15: AceBlowfish inlined Feistel decrypts multi-block CBC consistently across chunk boundaries', () => {
    const key = Buffer.from('test-password-p0-15', 'utf8');
    const cipher = Buffer.alloc(64);
    for (let i = 0; i < cipher.length; i++) cipher[i] = (i * 37 + 13) & 0xff;

    const whole = new AceBlowfish(key).decrypt(cipher);
    const streamed = new AceBlowfish(key);
    const partA = streamed.decrypt(cipher.subarray(0, 24));
    const partB = streamed.decrypt(cipher.subarray(24, 64));

    expect(Buffer.concat([partA, partB]).equals(whole)).toBe(true);
    expect(whole.equals(cipher)).toBe(false);
  });

  it('P0-16: Zstd FSE bitwise encoder and flat hash-chain matcher round-trip dictionary payloads including empty and multi-match cases', () => {
    expect(encodeSequencesFSE([]).length).toBe(0);
    const dict = Buffer.from('alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi', 'utf8');
    const payload = Buffer.from(
      'prefix-alpha-beta-gamma-delta-mid-epsilon-zeta-eta-theta-repeat-alpha-beta-gamma-delta-end',
      'utf8'
    );
    const found = findZstdDictionarySequences(payload, dict);
    expect(found.seqs.length).toBeGreaterThanOrEqual(2);

    const compressed = compressWithZstdDict(payload, dict);
    const roundTripped = decompressWithZstdDict(compressed, dict);
    expect(roundTripped.equals(payload)).toBe(true);
  });

  it('P0-17: demosaicMalvarHeCutler produces exact constant RGB across all 4 Bayer orders and decodeBrcmRaw decodes synthetic RAW10 frame', () => {
    const width = 16;
    const height = 16;
    const orders: BayerOrder[] = ['RGGB', 'GBRG', 'BGGR', 'GRBG'];

    // Constant grey field must demosaic to exact constant RGB for every Bayer order.
    const flatCfa = new Uint16Array(width * height).fill(20000);
    for (const order of orders) {
      const rgb = demosaicMalvarHeCutler(flatCfa, width, height, order);
      expect(rgb.length).toBe(width * height * 3);
      for (let i = 0; i < rgb.length; i++) {
        expect(rgb[i]).toBe(20000);
      }
    }

    // Pure-red Bayer pattern (R=30000, G=0, B=0) should place R >> G, B everywhere for every Bayer order.
    for (const order of orders) {
      const redCfa = new Uint16Array(width * height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const ch = order[(y & 1) * 2 + (x & 1)];
          redCfa[y * width + x] = ch === 'R' ? 30000 : 1000;
        }
      }
      const rgb = demosaicMalvarHeCutler(redCfa, width, height, order);
      const midIdx = (8 * width + 8) * 3;
      expect(rgb[midIdx]).toBeGreaterThan(25000);
      expect(rgb[midIdx + 1]).toBeLessThan(3000);
      expect(rgb[midIdx + 2]).toBeLessThan(3000);
    }

    // Synthetic ov5647 RAW10 BRCM file exercises unpackMipiRaw -> estimateWhiteBalance -> demosaicMalvarHeCutler -> sRGB.
    const w = 16;
    const h = 16;
    const stride = 32;
    const header = Buffer.alloc(BRCM_HEADER_BYTES);
    header.write('BRCM', 0, 'latin1');
    header.writeUInt32LE(BRCM_HEADER_BYTES - 4, 0x08);
    header.write('ov5647 version 0.1', 0x10, 'latin1');
    header.writeUInt32LE(stride, 0xa0);
    header.writeUInt16LE(w, 0xd0);
    header.writeUInt16LE(h, 0xd2);
    header.writeUInt8(0, 0xf4); // RGGB
    header.writeUInt8(10, 0xf6); // 10-bit
    header.writeUInt16LE(w, 0x10e);
    header.writeUInt16LE(h, 0x110);

    const dump = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) {
      for (let g = 0; g < w / 4; g++) {
        const base = y * stride + g * 5;
        // Mid-range 10-bit values (~400, well inside white-balance [5%, 90%] range).
        dump[base] = 100;
        dump[base + 1] = 100;
        dump[base + 2] = 100;
        dump[base + 3] = 100;
        dump[base + 4] = 0;
      }
    }
    const decoded = decodeBrcmRaw(Buffer.concat([header, dump]));
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    expect(decoded.rgb16.length).toBe(w * h * 3);
    expect(decoded.rgb16[0]).toBeGreaterThan(0);
  });

  it('P0-09 regression: retries seeding parts whose pipeline HSETNX failed instead of marking them seeded', async () => {
    const uploadId = `p0-09-seed-retry-${Date.now()}`;
    let attempt = 0;
    const pipeline = vi.fn(() => {
      attempt += 1;
      const currentAttempt = attempt;
      return {
        hsetnx: vi.fn(),
        expire: vi.fn(),
        exec: vi.fn(async () =>
          currentAttempt === 1
            ? [[new Error('READONLY'), null], [null, 1]]
            : [[null, 1], [null, 1]]
        ),
      };
    });
    const fakeRedis = {
      status: 'ready',
      pipeline,
      eval: vi.fn(async (...args: unknown[]) => (String(args[0]).includes('otherPartsBound') ? [1, 50, 100] : 1)),
      del: vi.fn(async () => 2),
    } as unknown as Redis;
    const store: PartStore & { kind: 'remote' } = {
      kind: 'remote',
      getUploadedParts: async () => [{ partNumber: 1, size: 100 }],
      uploadPartStream: async (_id, pn, _s, maxBytes) => ({ partNumber: pn, size: maxBytes, etag: `e-${pn}` }),
    };

    try {
      await receivePart(store, { uploadId, partNumber: 2, declaredBytes: 50, totalSize: 500, maxPartBytes: 100, redisClient: fakeRedis }, emptyStream());
      expect(pipeline).toHaveBeenCalledTimes(1);
      // Because part 1's HSETNX errored on attempt 1, attempt 2 must retry seeding it.
      await receivePart(store, { uploadId, partNumber: 3, declaredBytes: 50, totalSize: 500, maxPartBytes: 100, redisClient: fakeRedis }, emptyStream());
      expect(pipeline).toHaveBeenCalledTimes(2);
      // Once attempt 2 succeeds, attempt 3 does not re-seed.
      await receivePart(store, { uploadId, partNumber: 4, declaredBytes: 50, totalSize: 500, maxPartBytes: 100, redisClient: fakeRedis }, emptyStream());
      expect(pipeline).toHaveBeenCalledTimes(2);
    } finally {
      forgetUploadParts(uploadId);
    }
  });

  it('P0-10 regression: skipped-only poll batch renews lock before markFilesSeen and aborts without mutating seen if lock expired', async () => {
    const memStore = new WatchedSourceStore();
    const markSpy = vi.spyOn(memStore, 'markFilesSeen');
    const { redisUserStore } = await import('../src/lib/auth/redis-user-store');
    const user = await redisUserStore.createUser({ email: `p0_10_lock_${Date.now()}@example.test`, name: 'P0-10 Lock', tier: 'free' });
    const watch = await memStore.create(user.id, {
      name: 'Skipped Only Lock Check',
      source: { credentialId: 'cred_src', prefix: 'in/' },
      destination: { credentialId: 'cred_dst', prefix: 'out/' },
      action: { targetFormat: 'pdf' },
      enabled: true,
      seedExisting: false,
      pollIntervalSeconds: 60,
    });
    vi.spyOn(credentialsVault, 'get').mockResolvedValue({
      type: 's3',
      bucket: 'b',
      region: 'us-east-1',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
    } as never);

    let renewCount = 0;
    vi.spyOn(leaderLock, 'withRedisLeaderLock').mockImplementation(async (_name, _leaseMs, _renewMs, fn) => {
      await fn(async () => {
        renewCount += 1;
        // First renew after listFiles succeeds; lock expires before batched markFilesSeen flush.
        return renewCount === 1;
      });
      return true;
    });

    const result = await pollWatchedSource(watch.id, user.id, {
      store: memStore,
      listFiles: async () => ({
        provider: 's3',
        entries: [
          { key: 'in/skip1.zzzzz', size: 10 },
          { key: 'in/skip2.zzzzz', size: 20 },
        ],
      }),
    });

    expect(renewCount).toBe(2);
    expect(markSpy).not.toHaveBeenCalled();
    expect(result?.lastError).toBe('Poll lock expired.');
    expect((await memStore.listSeen(watch.id, user.id)).size).toBe(0);
  });

  it('P0-12 regression: RedisRetentionLedger.collectDue prunes real-time expired keys index entries without pruning future synthetic timestamps', async () => {
    const zremrangebyscore = vi.fn(async () => 1);
    const zrangebyscore = vi.fn(async () => ['results/u1/a.pdf']);
    const fakeRedis = { zremrangebyscore, zrangebyscore } as unknown as Redis;
    const ledger = new RedisRetentionLedger(fakeRedis);

    const before = Date.now();
    const farFuture = before + 365 * 24 * 3600 * 1000;
    const due = await ledger.collectDue(farFuture, 50);
    const after = Date.now();

    expect(due).toEqual(['results/u1/a.pdf']);
    expect(zremrangebyscore).toHaveBeenCalledTimes(1);
    const [key, min, max] = zremrangebyscore.mock.calls[0] as unknown as [string, string, number];
    expect(key).toBe(`${RETENTION_REDIS_PREFIX}keys`);
    expect(min).toBe('-inf');
    expect(max).toBeGreaterThanOrEqual(before - 1);
    expect(max).toBeLessThanOrEqual(after);
  });

  it('P0-16 regression: findZstdDictionarySequences stays linear under adversarial 15-bit hash collisions', async () => {
    const colliding: number[][] = [];
    for (let k = 0; k < 0x1000000 && colliding.length < 220; k++) {
      if ((Math.imul(k, 0x1e35a7bd) >>> 17) === 0) {
        colliding.push([(k >>> 16) & 0xff, (k >>> 8) & 0xff, k & 0xff]);
      }
    }
    const dict = Buffer.alloc(45_000);
    for (let i = 0; i < 45_000 - 2; i += 3) {
      dict[i] = colliding[0]![0]!;
      dict[i + 1] = colliding[0]![1]!;
      dict[i + 2] = colliding[0]![2]!;
    }
    const input = Buffer.alloc(15_000 * 4);
    for (let i = 0; i < 15_000; i++) {
      const c = colliding[1 + (i % 200)]!;
      input[i * 4] = c[0]!;
      input[i * 4 + 1] = c[1]!;
      input[i * 4 + 2] = c[2]!;
      input[i * 4 + 3] = (i * 7 + (i >> 8)) & 0xff;
    }

    const { seqs, literals } = await expectNoHang('zstd colliding hash chain', () =>
      findZstdDictionarySequences(input, dict)
    );
    expect(seqs.length).toBeGreaterThanOrEqual(0);
    expect(literals.length).toBeGreaterThan(0);
  });
});
