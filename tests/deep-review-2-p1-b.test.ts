import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { RedisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { CredentialsVault, credentialsVault } from '../src/lib/storage/credentials-vault';
import { missingStorageCredentials } from '../src/lib/jobs/storage-credential-check';
import type { TaskNode } from '../src/lib/jobs/graph';
import { RedisTusSessionStore, TusEngine, type TusSession } from '../src/lib/storage/tus-engine';
import { readConfigVar } from '../src/lib/config';
import { drainAllWebhookOutbox, webhookOutboxPendingKey } from '../src/lib/api-keys/webhook-outbox';
import {
  CANCEL_GRAPH_LUA_SCRIPT,
  FORGET_ENDED_GRAPH_LUA_SCRIPT,
  INIT_GRAPH_LUA_SCRIPT,
  NODE_COMPLETED_LUA_SCRIPT,
  NODE_FAILED_LUA_SCRIPT,
} from '../src/lib/queue/graph/lua-scripts';
import { createBufferConversionResult, wantsOutputOnDisk } from '../src/worker/worker-output';
import { runOpfsWorkerJob } from '../src/lib/edge/workers/opfs-vfs.worker';
import { decodeBitPackedLevels, decodeDeltaBinaryPacked32 } from '../src/lib/conversions/parquet-encodings';
import { inferLineBreak, parseDelimited } from '../src/lib/conversions/delimited-codec';
import { decodeIa64 } from '../src/lib/conversions/archive-sevenzip-filters';
import { adobeCmykToStandardRgb } from '../src/lib/conversions/cmyk-to-srgb';
import { decodeAscii85 } from '../src/lib/conversions/pdf-filters';
import { InflateBudget } from '../src/lib/conversions/bounded-inflate';
import { parseToml10 } from '../src/lib/toml/codec';
import { walkHilbertCurve } from '../src/lib/conversions/color-quantizer';
import { compressBzip2, decompressBzip2 } from '../src/lib/conversions/bzip2';
import { visibleRules } from '../src/lib/conversions/pdf-layout/hidden-rules';
import { withoutDuplicates } from '../src/lib/conversions/pdf-layout/duplicates';
import { LayoutBudget } from '../src/lib/conversions/pdf-layout/limits';
import { helveticaAdvance } from '../src/lib/conversions/pdf-layout/wrap-fit';
import { boxMeetsOverlapFraction, rectIntersectsAny } from '../src/lib/conversions/pdf-postprocess/redact-stream';
import PDFDocument from 'pdfkit';
import { PdfUnicodeTextWriter } from '../src/lib/conversions/pdf-fonts';
import { loadTextShaper } from '../src/lib/conversions/text-shaping/shape';
import { pollJobUntilSettled } from '../src/lib/client-job-poll';
import { BundleUnavailableKeysError, requestPreparedServerBundle } from '../src/lib/client-bundle';
import { POST as rotateWebhookSecret } from '../src/app/api/v1/webhooks/secrets/rotate/route';
import { POST as convertPost } from '../src/app/api/convert/route';
import { GET as queueJobsGet, POST as queueJobsPost } from '../src/app/api/queue/jobs/route';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';

const ROOT = path.resolve(__dirname, '..');

function encodeUleb128(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return bytes;
}

function encodeZigzag32(value: number): number[] {
  const u = ((value << 1) ^ (value >> 31)) >>> 0;
  return encodeUleb128(u);
}

describe('Deep Review 2 P1-b fixes (P1-13 ~ P1-23 + P1-04/05/08/09/10 residuals)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('P1-13: O(1) findApiKeyById & batched missingStorageCredentials', () => {
    it('fetches only the target key hash via HGETALL without calling SMEMBERS or sibling HGETALL', async () => {
      const targetKey = {
        id: 'key_single_1',
        userId: 'user_single_1',
        name: 'Primary',
        keyHash: 'h1',
        prefix: 'ec_live_',
        status: 'active',
        scopes: ['*'],
        createdAt: 1000,
      };
      const smembersSpy = vi.fn(async () => ['key_single_1', 'key_sibling_2']);
      const hgetallSpy = vi.fn(async (k: string) =>
        k === 'ec:apikeys:key_single_1' ? { status: 'active', data: JSON.stringify(targetKey) } : {}
      );
      const fakeRedis = {
        smembers: smembersSpy,
        hgetall: hgetallSpy,
      };
      const store = new RedisKeyStore({ keyPrefix: 'ec:', isolated: true, redisClient: fakeRedis as never });

      const found = await store.findApiKeyById('user_single_1', 'key_single_1', { decryptSecrets: false });
      expect(found?.id).toBe('key_single_1');
      expect(smembersSpy).not.toHaveBeenCalled();
      expect(hgetallSpy).toHaveBeenCalledTimes(1);
      expect(hgetallSpy).toHaveBeenCalledWith('ec:apikeys:key_single_1');

      // Tenant isolation: another user gets undefined.
      const wrongUser = await store.findApiKeyById('user_other', 'key_single_1', { decryptSecrets: false });
      expect(wrongUser).toBeUndefined();
    });

    it('reuses auth.apiKey on self-key webhook secret rotation without calling listApiKeys', async () => {
      const user = await redisUserStore.createUser({ email: `p113-${Date.now()}@example.test`, name: 'Self Rotate' });
      const created = await redisKeyStore.generateApiKey(user.id, 'Self', { scopes: ['*'] });
      const listSpy = vi.spyOn(redisKeyStore, 'listApiKeys');

      const res = await rotateWebhookSecret(
        new NextRequest('http://localhost/api/v1/webhooks/secrets/rotate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${created.secretKey}`,
          },
          body: JSON.stringify({ apiKeyId: created.key.id }),
        })
      );
      expect(res.status).toBe(200);
      expect(listSpy).not.toHaveBeenCalled();
    });

    it('deduplicates credentialRef and batches vault lookup via getMany in missingStorageCredentials', async () => {
      const owner = `p113_owner_${Date.now()}`;
      const s3 = {
        type: 's3' as const,
        bucket: 'b',
        accessKeyId: 'AKIAEXAMPLE0000000000',
        secretAccessKey: 'secret-access-key-0123456789abcdef',
      };
      const refA = await credentialsVault.store(owner, s3, { name: 'a' });
      const refMissing = `cred_${'f'.repeat(32)}`;
      const getSpy = vi.spyOn(credentialsVault, 'get');
      const getManySpy = vi.spyOn(credentialsVault, 'getMany');

      const nodes: Record<string, TaskNode> = {
        in1: { id: 'in1', op: 'import.s3', credentialRef: refA, key: 'a.txt' } as TaskNode,
        in2: { id: 'in2', op: 'import.s3', credentialRef: refA, key: 'b.txt' } as TaskNode,
        outWrong: { id: 'outWrong', op: 'export.sftp', credentialRef: refA } as TaskNode,
        outMiss: { id: 'outMiss', op: 'export.s3', credentialRef: refMissing } as TaskNode,
      };
      const problems = await missingStorageCredentials(nodes, owner);
      expect(getSpy).not.toHaveBeenCalled();
      expect(getManySpy).toHaveBeenCalledTimes(1);
      expect(getManySpy.mock.calls[0]?.[0]).toEqual([refA, refMissing]);
      expect(problems.map((p) => p.path)).toEqual(['nodes.outWrong.credentialRef', 'nodes.outMiss.credentialRef']);

      await credentialsVault.delete(refA, owner);
    });
  });

  describe('P1-14: TUS scan default, batched sweepExpiredRemote, parallel webhook outbox drain', () => {
    it('defaults TUS_SKIP_LEGACY_OWNER_SCAN to true and skips SCAN in idsOfOwner', async () => {
      expect(readConfigVar('TUS_SKIP_LEGACY_OWNER_SCAN')).toBe(true);
      const scanSpy = vi.fn();
      const fakeRedis = {
        smembers: vi.fn(async () => []),
        scan: scanSpy,
      };
      const store = new RedisTusSessionStore(fakeRedis as never);
      expect(await store.idsOfOwner('u_default_skip')).toEqual([]);
      expect(scanSpy).not.toHaveBeenCalled();
    });

    it('batches remote+session reads and pipelines session deletions in sweepExpiredRemote', async () => {
      const strings = new Map<string, string>();
      const session: TusSession = {
        id: 'tus_1700000000001_0123456789abcdef',
        key: 'uploads/u_s/a.bin',
        filename: 'a.bin',
        mimeType: 'application/octet-stream',
        uploadLength: 100,
        uploadOffset: 0,
        metadata: '',
        parsedMetadata: {},
        createdAt: 1000,
        expiresAt: 2000,
        completed: false,
        ownerUserId: 'u_s',
        remoteUploadId: 'mpu_batch_1',
      };
      strings.set(`tus:session:${session.id}`, JSON.stringify(session));
      strings.set(
        `tus:remote:${session.id}`,
        JSON.stringify({ remoteUploadId: 'mpu_batch_1', key: session.key, expiresAt: 2000 })
      );
      const getSpy = vi.fn(async (k: string) => strings.get(k) ?? null);
      let pipelineExecCount = 0;
      const mockRedis = {
        zrangebyscore: vi.fn(async () => [session.id]),
        get: getSpy,
        pipeline: vi.fn(() => {
          const runners: Array<() => unknown> = [];
          const pipe = {
            get: (k: string) => {
              runners.push(() => strings.get(k) ?? null);
              return pipe;
            },
            del: (...ks: string[]) => {
              runners.push(() => ks.reduce((n, k) => n + (strings.delete(k) ? 1 : 0), 0));
              return pipe;
            },
            zrem: () => {
              runners.push(() => 1);
              return pipe;
            },
            hdel: () => {
              runners.push(() => 1);
              return pipe;
            },
            srem: () => {
              runners.push(() => 1);
              return pipe;
            },
            exec: async () => {
              pipelineExecCount += 1;
              return runners.map((fn) => [null, fn()]);
            },
          };
          return pipe;
        }),
      };
      const store = new RedisTusSessionStore(mockRedis as never);
      const swept = await store.sweepExpiredRemote(5000);
      expect(swept).toBe(1);
      expect(getSpy).not.toHaveBeenCalled();
      expect(pipelineExecCount).toBe(2);
      expect(strings.size).toBe(0);
    });

    it('fails safe in sweepExpiredRemote when batch read fails and preserves renewed sessions', async () => {
      const delSpy = vi.fn(async () => 1);
      const failingRedis = {
        zrangebyscore: vi.fn(async () => ['tus_1700000000002_0123456789abcdef']),
        pipeline: vi.fn(() => ({
          get: function () {
            return this;
          },
          exec: async () => {
            throw new Error('redis timeout');
          },
        })),
        del: delSpy,
      };
      const failingStore = new RedisTusSessionStore(failingRedis as never);
      expect(await failingStore.sweepExpiredRemote(5000)).toBe(0);
      expect(delSpy).not.toHaveBeenCalled();

      const renewedId = 'tus_1700000000003_0123456789abcdef';
      const strings = new Map<string, string>([
        [`tus:remote:${renewedId}`, JSON.stringify({ remoteUploadId: 'mpu_live', expiresAt: 9000 })],
        [`tus:session:${renewedId}`, JSON.stringify({ id: renewedId, ownerUserId: 'u_live', expiresAt: 9000 })],
      ]);
      const deletePipeSpy = vi.fn();
      const renewedRedis = {
        zrangebyscore: vi.fn(async () => [renewedId]),
        pipeline: vi.fn(() => {
          const runners: Array<() => unknown> = [];
          const pipe = {
            get: (k: string) => {
              runners.push(() => strings.get(k) ?? null);
              return pipe;
            },
            del: (...ks: string[]) => {
              deletePipeSpy(ks);
              runners.push(() => 1);
              return pipe;
            },
            zrem: () => {
              runners.push(() => 1);
              return pipe;
            },
            exec: async () => runners.map((fn) => [null, fn()]),
          };
          return pipe;
        }),
      };
      const renewedStore = new RedisTusSessionStore(renewedRedis as never);
      expect(await renewedStore.sweepExpiredRemote(5000)).toBe(0);
      expect(deletePipeSpy).not.toHaveBeenCalled();
      expect(strings.size).toBe(2);
    });

    it('ignores corrupt .info files in TusEngine.sessionsOfOwner without crashing', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tus-corrupt-info-'));
      try {
        const goodId = 'tus_1700000000004_0123456789abcdef';
        const badId = 'tus_1700000000005_0123456789abcdef';
        fs.writeFileSync(path.join(tmpDir, `${goodId}.info`), JSON.stringify({ id: goodId, ownerUserId: 'u_owner' }));
        fs.writeFileSync(path.join(tmpDir, `${badId}.info`), '{truncated-json');
        const engine = new TusEngine({ tusDir: tmpDir });
        expect(await engine.sessionsOfOwner('u_owner')).toEqual([goodId]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('drains indexed webhook outbox keys with bounded concurrency instead of serializing', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const keys = ['k1:webhook_outbox', 'k2:webhook_outbox', 'k3:webhook_outbox', 'k4:webhook_outbox'];
      const fakeRedis = {
        smembers: vi.fn(async (k: string) => (k === webhookOutboxPendingKey() ? keys : [])),
        hgetall: vi.fn(async () => {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          return {};
        }),
        srem: vi.fn(async () => 1),
      };
      await drainAllWebhookOutbox(fakeRedis as never, { scanFallback: false });
      expect(maxInFlight).toBeGreaterThan(1);
    });
  });

  describe('P1-15 & P1-16: Graph Lua open-set/hasExported & CredentialsVault coalescing + RedisKeyStore sharding', () => {
    it('tracks hasExported and open set in graph Lua scripts with legacy HGETALL fallback', () => {
      const checks = [
        INIT_GRAPH_LUA_SCRIPT.includes("'hasExported', '0'"),
        INIT_GRAPH_LUA_SCRIPT.includes("KEYS[1] .. ':open'"),
        NODE_COMPLETED_LUA_SCRIPT.includes("SREM', KEYS[1] .. ':open'"),
        NODE_COMPLETED_LUA_SCRIPT.includes("'hasExported', '1'"),
        NODE_FAILED_LUA_SCRIPT.includes("SMEMBERS', openKey"),
        CANCEL_GRAPH_LUA_SCRIPT.includes("SMEMBERS', openKey"),
        FORGET_ENDED_GRAPH_LUA_SCRIPT.includes("KEYS[1] .. ':open'"),
      ];
      expect(checks).toEqual([true, true, true, true, true, true, true]);
    });

    it('uses tenant-sharded prefix for non-apikey token buckets and pipelines hash-tagged Cluster listApiKeys', async () => {
      const evalKeys: string[] = [];
      let pipelined = false;
      const fakeCluster = {
        isCluster: true,
        eval: vi.fn(async (_s: string, _n: number, key: string) => {
          evalKeys.push(key);
          return [1, 49, 0];
        }),
        smembers: vi.fn(async () => ['k1', 'k2']),
        pipeline: vi.fn(() => {
          pipelined = true;
          const items: string[] = [];
          const pipe = {
            hgetall: (k: string) => {
              items.push(k);
              return pipe;
            },
            exec: async () => items.map(() => [null, {}]),
          };
          return pipe;
        }),
      };
      const store = new RedisKeyStore({ keyPrefix: 'easyconvert:{keys}:', isolated: true, redisClient: fakeCluster as never });
      await store.checkTokenBucketRateLimit('user:u42');
      await store.checkTokenBucketRateLimit('apikey:k42');
      await store.listApiKeys('u42');
      expect(evalKeys[0]).toBe('easyconvert:rate:user:u42');
      expect(evalKeys[1]).toBe('easyconvert:{keys}:rate:apikey:k42');
      expect(pipelined).toBe(true);
    });

    it('coalesces concurrent CredentialsVault.ensureUserIndex calls and exposes rebuildUserIndex', async () => {
      let existsCalls = 0;
      const pexpireSpy = vi.fn(async () => 1);
      const fakeRedis = {
        exists: vi.fn(async () => {
          existsCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return 1;
        }),
        pexpire: pexpireSpy,
        smembers: vi.fn(async () => []),
      };
      const vault = new CredentialsVault(fakeRedis as never);
      await Promise.all([vault.list('u1'), vault.list('u2'), vault.list('u3')]);
      expect(existsCalls).toBe(1);
      expect(pexpireSpy).toHaveBeenCalledTimes(1);
      expect(await vault.rebuildUserIndex()).toBe(true);
      expect(existsCalls).toBe(2);
    });
  });

  describe('P1-17, P1-18, P1-19, P1-20: Native/Rust/Worker/Edge low-level fixes', () => {
    it('verifies cad-convert.cpp canonicalizes -0.0f, reserves containers, and buffers OBJ writes', () => {
      const cpp = fs.readFileSync(path.join(ROOT, 'native/cad-convert/cad-convert.cpp'), 'utf8');
      expect([
        cpp.includes('if (out[i] == 0.0f) out[i] = 0.0f;'),
        cpp.includes('key.x == 0.0f ? 0.0f : key.x'),
        cpp.includes('triangles.reserve(estimatedTriangles)'),
        cpp.includes('kObjFlushBytes'),
      ]).toEqual([true, true, true, true]);
    });

    it('returns in-memory Buffer results directly when disk persistence is not requested', () => {
      const buf = Buffer.from('hello');
      expect(wantsOutputOnDisk(buf, {})).toBe(false);
      expect(wantsOutputOnDisk(buf, { zeroHeap: true })).toBe(true);
      const res = createBufferConversionResult(buf, 'png', 'sample', 'in-process-raw', 12);
      expect(res.filePath).toBeUndefined();
      expect(res.buffer).toBe(buf);
      expect(res.size).toBe(5);
    });

    it('transfers ArrayBuffer zero-copy in runOpfsWorkerJob without allocating a duplicate Blob', async () => {
      const messages: Array<{ msg: Record<string, unknown>; transfer?: Transferable[] }> = [];
      const rgba = new Uint8Array([10, 20, 30, 255]);
      await runOpfsWorkerJob(
        {
          type: 'START_OPFS_STREAM',
          jobId: 'opfs_zero_copy',
          sourceFormat: 'rgba',
          targetFormat: 'grayscale',
          totalSize: rgba.byteLength,
          inputBuffer: rgba.buffer,
        },
        (msg, transfer) => messages.push({ msg, transfer })
      );
      const completed = messages.find((m) => m.msg.type === 'COMPLETED');
      expect(completed).toBeDefined();
      expect(completed?.msg.blob).toBeUndefined();
      expect(completed?.msg.buffer).toBeInstanceOf(ArrayBuffer);
      expect(completed?.transfer).toEqual([completed?.msg.buffer]);
    });
  });

  describe('P1-21: Parquet SMI varint & specialized BIT_PACKED + single-pass Delimited', () => {
    it('decodes DELTA_BINARY_PACKED 32-bit streams with negative and large deltas without BigInt', () => {
      const bytes = [
        ...encodeUleb128(128),
        ...encodeUleb128(4),
        ...encodeUleb128(3),
        ...encodeZigzag32(-50000),
        ...encodeZigzag32(-1000),
        0,
        0,
        0,
        0,
      ];
      const { values } = decodeDeltaBinaryPacked32(Buffer.from(bytes), 0, 3, 'col');
      expect(Array.from(values)).toEqual([-50000, -51000, -52000]);
    });

    it('decodes BIT_PACKED levels identically across widths 1, 2, 3, 4, 5, 7, 8', () => {
      const payload = Buffer.from([0b10110100, 0b01101001, 0b11001010, 0b00111101, 0b10100110, 0b01011011]);
      for (const bw of [1, 2, 3, 4, 5, 7, 8]) {
        const count = Math.floor((payload.length * 8) / bw);
        const actual = new Uint8Array(count);
        decodeBitPackedLevels(payload, 0, bw, count, actual, `col_${bw}`);

        const expected = new Uint8Array(count);
        let bitPos = 0;
        for (let i = 0; i < count; i++) {
          let v = 0;
          for (let b = 0; b < bw; b++) {
            v = (v << 1) | ((payload[bitPos >>> 3] >>> (7 - (bitPos & 7))) & 1);
            bitPos++;
          }
          expected[i] = v;
        }
        expect(Array.from(actual), `bitWidth=${bw}`).toEqual(Array.from(expected));
      }
    });

    it('infers line breaks and parses RFC 4180 CSV with quoted breaks, BOM, and trailing delimiters', () => {
      expect(inferLineBreak('a,"x\ny"\r\nb,c\r\n')).toBe('\r\n');
      expect(inferLineBreak('a,b\rc,d\r')).toBe('\r');
      expect(inferLineBreak('a,b\nc,d\r\n')).toBe('\n');
      const parsed = parseDelimited('\ufeff"h1","h""2"\r\n1,"two\r\nlines",\r\n');
      expect(parsed.errors).toEqual([]);
      expect(parsed.data).toEqual([
        ['h1', 'h"2'],
        ['1', 'two\r\nlines', ''],
        [''],
      ]);
    });
  });

  describe('P1-22: IA-64 word-pair, CMYK bitshift, ASCII85, TOML, Hilbert, Bzip2', () => {
    it('matches BigInt reference bit-for-bit in decodeIa64 across all 3 slots', () => {
      // Craft bundles with template 0x16 (slots 0, 1, 2 all branchable) and opcode 5 branches.
      const refDecodeIa64 = (buf: Uint8Array, startOffset: number): void => {
        const branchSlots = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];
        for (let bundle = 0; bundle + 16 <= buf.length; bundle += 16) {
          const slots = branchSlots[buf[bundle] & 0x1f];
          for (let slot = 0, bitPosition = 5; slot < 3; slot += 1, bitPosition += 41) {
            if (((slots >>> slot) & 1) === 0) continue;
            const bytePosition = bundle + (bitPosition >>> 3);
            const bitShift = BigInt(bitPosition & 7);
            let instruction = 0n;
            for (let i = 0; i < 6; i += 1) instruction |= BigInt(buf[bytePosition + i]) << BigInt(8 * i);
            let normalized = instruction >> bitShift;
            if (((normalized >> 37n) & 0xfn) !== 0x5n || ((normalized >> 9n) & 0x7n) !== 0n) continue;
            let source = Number((normalized >> 13n) & 0xfffffn) | (Number((normalized >> 36n) & 1n) << 20);
            source <<= 4;
            const destination = ((source - ((startOffset + bundle) >>> 0)) >>> 0) >>> 4;
            normalized &= ~(0x8fffffn << 13n);
            normalized |= BigInt(destination & 0xfffff) << 13n;
            normalized |= BigInt(destination & 0x100000) << 16n;
            instruction = (instruction & ((1n << bitShift) - 1n)) | (normalized << bitShift);
            for (let i = 0; i < 6; i += 1) buf[bytePosition + i] = Number((instruction >> BigInt(8 * i)) & 0xffn);
          }
        }
      };

      const input = new Uint8Array(64);
      for (let b = 0; b < 64; b += 16) {
        input[b] = 0x16;
        for (let slot = 0, bitPos = 5; slot < 3; slot += 1, bitPos += 41) {
          const bytePos = b + (bitPos >>> 3);
          const shift = BigInt(bitPos & 7);
          const branch = (0x5n << 37n) | (BigInt((b + slot * 17) & 1) << 36n) | (BigInt(0x12345 + b * 13 + slot) << 13n);
          let cur = 0n;
          for (let i = 0; i < 6; i += 1) cur |= BigInt(input[bytePos + i]) << BigInt(8 * i);
          const merged = (cur & ((1n << shift) - 1n)) | (branch << shift);
          for (let i = 0; i < 6; i += 1) input[bytePos + i] = Number((merged >> BigInt(8 * i)) & 0xffn);
        }
      }
      const fast = new Uint8Array(input);
      const ref = new Uint8Array(input);
      decodeIa64(fast, 0x1000);
      refDecodeIa64(ref, 0x1000);
      expect(Array.from(fast)).toEqual(Array.from(ref));
    });

    it('keeps CMYK, ASCII85, TOML, Hilbert curve, and Bzip2 exact', () => {
      expect(adobeCmykToStandardRgb(0, 0, 0, 0)).toBe(0xffffff);
      expect(adobeCmykToStandardRgb(255, 255, 255, 255)).toBe(0x000000);
      expect(adobeCmykToStandardRgb(128, 64, 192, 32)).toBeGreaterThanOrEqual(0);

      const a85 = decodeAscii85(Buffer.from('87cURD]j7BEbo80~>'), 'test', new InflateBudget(1024));
      expect(a85.toString('utf8')).toBe('Hello world!');

      const parsedToml = parseToml10('s = "hello\\nworld"\nml = """\nline1\r\nline2"""\ndt = 2026-12-21 05:30:00Z\n');
      expect(parsedToml.s).toBe('hello\nworld');
      expect(parsedToml.ml).toBe('line1\nline2');
      expect(parsedToml.dt).toBe('2026-12-21T05:30:00Z');

      const visited: Array<[number, number]> = [];
      walkHilbertCurve(4, 3, (x, y) => visited.push([x, y]));
      expect(visited).toHaveLength(12);
      expect(new Set(visited.map(([x, y]) => `${x},${y}`)).size).toBe(12);

      const raw = Buffer.from('banana bandana '.repeat(200), 'utf8');
      expect(decompressBzip2(compressBzip2(raw)).equals(raw)).toBe(true);
    });
  });

  describe('P1-23: PDF layout indexing & paragraph layout monotonic cursors', () => {
    it('prunes covered ruling stretches and trims duplicate runs with cached Helvetica widths', () => {
      const rules = [
        { x0: 0, y0: 10, x1: 100, y1: 10, thickness: 1, z: 1 },
        { x0: 50, y0: 0, x1: 50, y1: 100, thickness: 1, z: 1 },
      ];
      const shapes = [{ kind: 'rect' as const, x0: 20, y0: 0, x1: 40, y1: 20, fill: 0xffffff, z: 5 }];
      const shown = visibleRules(rules, shapes);
      expect(shown).toHaveLength(3);
      expect(shown[0]).toMatchObject({ x0: 0, x1: 20 });
      expect(shown[1]).toMatchObject({ x0: 40, x1: 100 });
      expect(shown[2]).toMatchObject({ x0: 50, x1: 50 });

      expect(helveticaAdvance('A')).toBeGreaterThan(0);
      const deduped = withoutDuplicates(
        [
          { text: 'Bold', x: 10, baseline: 20, width: 30, size: 12, font: 'Helvetica' },
          { text: 'Bold', x: 10.2, baseline: 20, width: 30, size: 12, font: 'Helvetica' },
        ] as never,
        new LayoutBudget(10000)
      );
      expect(deduped).toHaveLength(1);
    });

    it('preserves links and nested jumps across paragraphs with monotonic cursors', async () => {
      expect(await loadTextShaper()).toBe(true);
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      const writer = new PdfUnicodeTextWriter(doc);
      writer.destinations.declare(['j1', 'j2']);
      const lines = writer.layoutLines(
        [
          { text: 'First paragraph\n', link: 'https://example.test/1', jumps: [{ name: 'j1', from: 0, to: 15 }] },
          { text: 'Second paragraph', link: 'https://example.test/2', jumps: [{ name: 'j2', from: 0, to: 16 }] },
        ],
        500
      );
      expect(lines).toHaveLength(2);
      expect(lines[0].pieces.some((p) => p.link === 'https://example.test/1')).toBe(true);
      expect(lines[1].pieces.some((p) => p.link === 'https://example.test/2')).toBe(true);
      expect(lines[0].jumps?.map((j) => j.name)).toEqual(['j1']);
      expect(lines[1].jumps?.map((j) => j.name)).toEqual(['j2']);
      doc.end();
    });

    it('matches naive overlap checks in indexed rectIntersectsAny and boxMeetsOverlapFraction and handles array growth', () => {
      const rects = [
        { x: 10, y: 10, width: 20, height: 10, fromPattern: false },
        { x: 50, y: 10, width: 20, height: 10, fromPattern: false },
        { x: 90, y: 10, width: 20, height: 10, fromPattern: false },
        { x: 130, y: 10, width: 20, height: 10, fromPattern: false },
        { x: 170, y: 10, width: 20, height: 10, fromPattern: false },
      ];
      expect(rectIntersectsAny({ x0: 55, y0: 12, x1: 65, y1: 18 }, rects)).toBe(true);
      expect(rectIntersectsAny({ x0: 35, y0: 12, x1: 45, y1: 18 }, rects)).toBe(false);
      expect(boxMeetsOverlapFraction({ x0: 170, y0: 10, x1: 190, y1: 20 }, 200, rects, 0.5)).toBe(true);
      expect(boxMeetsOverlapFraction({ x0: 188, y0: 10, x1: 208, y1: 20 }, 200, rects, 0.5)).toBe(false);

      // Pushing a new rect invalidates the cached WeakMap index by length.
      rects.push({ x: 250, y: 10, width: 20, height: 10, fromPattern: false });
      expect(rectIntersectsAny({ x0: 255, y0: 12, x1: 265, y1: 18 }, rects)).toBe(true);
      expect(boxMeetsOverlapFraction({ x0: 250, y0: 10, x1: 270, y1: 20 }, 200, rects, 0.5)).toBe(true);
    });
  });

  describe('P1-04, P1-05, P1-08, P1-09, P1-10 residuals', () => {
    it('attaches RateLimit headers on POST/GET /api/queue/jobs and authorized POST /api/convert responses', async () => {
      vi.stubEnv('PRICING_ENABLED', 'true');
      const user = await redisUserStore.createUser({
        email: `p104-q-${Date.now()}@example.test`,
        name: 'Queue RL',
        tier: 'paid',
        emailVerified: true,
      });
      const { secretKey } = await redisKeyStore.generateApiKey(user.id, 'RL', { scopes: ['convert:write', 'convert:read'] });
      const res = await queueJobsPost(
        new NextRequest('http://localhost/api/queue/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secretKey}` },
          body: JSON.stringify({}),
        })
      );
      expect(res.status).toBe(400);
      expect(Number(res.headers.get('RateLimit-Limit'))).toBeGreaterThan(0);

      const getRes = await queueJobsGet(
        new NextRequest('http://localhost/api/queue/jobs', {
          method: 'GET',
          headers: { Authorization: `Bearer ${secretKey}` },
        })
      );
      expect(getRes.status).toBe(200);
      expect(Number(getRes.headers.get('RateLimit-Limit'))).toBeGreaterThan(0);

      const badStatusRes = await queueJobsGet(
        new NextRequest('http://localhost/api/queue/jobs?status=bogus', {
          method: 'GET',
          headers: { Authorization: `Bearer ${secretKey}` },
        })
      );
      expect(badStatusRes.status).toBe(400);
      expect(Number(badStatusRes.headers.get('RateLimit-Limit'))).toBeGreaterThan(0);

      const convertRes = await convertPost(
        new NextRequest('http://localhost/api/convert', {
          method: 'POST',
          headers: { Authorization: `Bearer ${secretKey}` },
        })
      );
      expect(convertRes.status).toBeGreaterThanOrEqual(400);
      expect(Number(convertRes.headers.get('RateLimit-Limit'))).toBeGreaterThan(0);
    });

    it('documents whsec_ raw UTF-8 HMAC signing across all SDK crypto modules', () => {
      const sdkFiles = [
        'sdk/go/crypto.go',
        'sdk/java/src/main/java/io/filefairy/sdk/FileFairyCrypto.java',
        'sdk/php/src/FileFairyClient.php',
        'sdk/ruby/lib/filefairy/crypto.rb',
        'sdk/dotnet/FileFairyCrypto.cs',
      ];
      const documented = sdkFiles.map((rel) => {
        const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        return content.includes('whsec_') && content.includes('UTF-8');
      });
      expect(documented).toEqual([true, true, true, true, true]);
    });

    it('enforces an as-unknown-as double-cast ratchet across src/', () => {
      const countDoubleCasts = (dir: string): number => {
        let total = 0;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            total += countDoubleCasts(full);
          } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
            const text = fs.readFileSync(full, 'utf8');
            const matches = text.match(/\bas\s+unknown\s+as\b/g);
            if (matches) total += matches.length;
          }
        }
        return total;
      };
      expect(countDoubleCasts(path.join(ROOT, 'src'))).toBeLessThanOrEqual(32);
    });

    it('polls sequentially with abort support in pollJobUntilSettled and propagates unavailable keys in requestPreparedServerBundle', async () => {
      let calls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          calls += 1;
          if (calls === 1) return new Response(JSON.stringify({ status: 'active' }), { status: 200 });
          return new Response(JSON.stringify({ status: 'completed', downloadUrl: '/dl' }), { status: 200 });
        })
      );
      const controller = new AbortController();
      const statuses: string[] = [];
      let settledOutcome = '';
      await pollJobUntilSettled({
        jobId: 'job_poll_1',
        intervalMs: 1,
        maxAttempts: 5,
        signal: controller.signal,
        onUpdate: ({ status }) => statuses.push(status),
        onSettled: ({ outcome }) => {
          settledOutcome = outcome;
        },
      });
      expect(statuses).toEqual(['active']);
      expect(settledOutcome).toBe('completed');

      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ error: 'Files expired from retention.', unavailableKeys: ['k_gone'] }), {
              status: 410,
            })
        )
      );
      await expect(
        requestPreparedServerBundle([{ key: 'k_gone', name: 'a.pdf' }], 'out.zip')
      ).rejects.toMatchObject({
        name: 'BundleUnavailableKeysError',
        message: 'Files expired from retention.',
        unavailableKeys: ['k_gone'],
      });
      expect(new BundleUnavailableKeysError(['k_gone']).unavailableKeys).toEqual(['k_gone']);
    });
  });
});
