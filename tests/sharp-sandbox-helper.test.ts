import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSharpSandboxEnvironment,
  resolveSharpChildEntry,
  resolveSharpSandboxMode,
  sandboxedSharpDecodeRaw,
  sandboxedSharpMetadata,
  sandboxedSharpTranscode,
  SharpSandboxFailedError,
  SharpSandboxPool,
  type SharpChildEntry,
} from '../src/lib/conversions/sharp-sandbox-helper';
import { encodeOpenExr } from '../src/lib/conversions/raw-hdr';
import { decodeOpenExrAsync, OpenExrDecodeError } from '../src/lib/conversions/openexr-decode';
import { encodeParquet, decodeParquetTableAsync, ParquetFormatError } from '../src/lib/conversions/parquet';
import { compressBzip2, decompressBzip2Async } from '../src/lib/conversions/bzip2';
import { shutdownCpuPool } from '../src/lib/workers/cpu-pool';

const pools: SharpSandboxPool[] = [];
const tempDirs: string[] = [];

function trackPool(pool: SharpSandboxPool): SharpSandboxPool {
  pools.push(pool);
  return pool;
}

function makeTempScript(code: string): SharpChildEntry {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sharp-helper-test-'));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, 'child.cjs');
  fs.writeFileSync(scriptPath, code, 'utf8');
  return {
    binary: process.execPath,
    args: [scriptPath],
    compiled: true,
    readDirs: [dir],
  };
}

async function makePng(width = 16, height = 12): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 220, g: 40, b: 80, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

const directResolver = (binary: string, args: string[]) => ({
  binary,
  args,
  wrapped: false,
  levelsAboveProgram: 0,
});

afterEach(async () => {
  for (const pool of pools.splice(0)) {
    pool.shutdown();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sharp-sandbox-helper gating & env scrubbing', () => {
  it('resolves SANDBOX_SHARP_HELPER gating cleanly across auto, on, and off modes', () => {
    expect(resolveSharpSandboxMode({ envValue: 'off', platform: 'linux', nodeEnv: 'production', hasCompiledBundle: true })).toBe(
      'in-process'
    );
    expect(resolveSharpSandboxMode({ envValue: 'on', platform: 'darwin', nodeEnv: 'test', hasCompiledBundle: false })).toBe(
      'sandbox'
    );
    expect(resolveSharpSandboxMode({ envValue: 'auto', platform: 'linux', nodeEnv: 'production', hasCompiledBundle: true })).toBe(
      'sandbox'
    );
    expect(resolveSharpSandboxMode({ envValue: 'auto', platform: 'linux', nodeEnv: 'production', hasCompiledBundle: false })).toBe(
      'in-process'
    );
    expect(resolveSharpSandboxMode({ envValue: 'auto', platform: 'linux', nodeEnv: 'test', hasCompiledBundle: true })).toBe(
      'in-process'
    );
    expect(resolveSharpSandboxMode({ envValue: 'auto', platform: 'darwin', nodeEnv: 'production', hasCompiledBundle: true })).toBe(
      'in-process'
    );
  });

  it('scrubs sensitive environment variables and enforces MALLOC_ARENA_MAX=2', () => {
    const env = buildSharpSandboxEnvironment(
      {
        JOB_SECRET_KEK: 'super-secret-kek',
        WEBHOOK_SECRET_KEK: 'webhook-kek',
        REDIS_URL: 'redis://:secret@127.0.0.1:6379',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        STORAGE_SIGNING_SECRET: 'signing-secret',
        CUSTOM_SAFE_FLAG: '1',
      },
      '/tmp/scratch-sharp'
    );

    expect(env.MALLOC_ARENA_MAX).toBe('2');
    expect(env.CUSTOM_SAFE_FLAG).toBe('1');
    expect(env.HOME).toBe('/tmp/scratch-sharp');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:0');
    expect(env.JOB_SECRET_KEK).toBeUndefined();
    expect(env.WEBHOOK_SECRET_KEK).toBeUndefined();
    expect(env.REDIS_URL).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.STORAGE_SIGNING_SECRET).toBeUndefined();
  });

  it('falls back cleanly in-process when mode is in-process', async () => {
    const png = await makePng(20, 10);
    const meta = await sandboxedSharpMetadata(png, undefined, { mode: 'in-process' });
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(10);

    const raw = await sandboxedSharpDecodeRaw(png, { ensureAlpha: true, mode: 'in-process' });
    expect(raw.info.width).toBe(20);
    expect(raw.info.height).toBe(10);
    expect(raw.info.channels).toBe(4);
    expect(raw.data.length).toBe(20 * 10 * 4);

    const webp = await sandboxedSharpTranscode(
      png,
      { format: 'webp', resize: { width: 10, height: 5 }, formatOptions: { quality: 80 } },
      undefined,
      { mode: 'in-process' }
    );
    expect(webp.info.format).toBe('webp');
    expect(webp.info.width).toBe(10);
    expect(webp.info.height).toBe(5);
  });
});

describe('SharpSandboxPool child-process isolation & lifecycle', () => {
  it('executes metadata, decodeRaw, and transcode in a real child process and recycles after maxJobsPerHelper', async () => {
    const entry = resolveSharpChildEntry();
    expect(entry).not.toBeNull();
    const pool = trackPool(
      new SharpSandboxPool({
        entry: entry!,
        maxHelpers: 1,
        maxJobsPerHelper: 2,
        timeoutMs: 15_000,
        resolveCommand: directResolver,
      })
    );

    const png = await makePng(24, 16);
    const meta = await pool.metadata(png);
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(24);
    expect(meta.height).toBe(16);
    const firstPid = pool.getStats().lastHelperPid;
    expect(firstPid).toBeTypeOf('number');

    const transcoded = await pool.transcode(png, {
      format: 'jpeg',
      flatten: '#ffffff',
      resize: { width: 12, height: 8 },
      formatOptions: { quality: 85 },
    });
    expect(transcoded.info.format).toBe('jpeg');
    expect(transcoded.info.width).toBe(12);
    expect(transcoded.info.height).toBe(8);
    expect(pool.getStats().lastHelperPid).toBe(firstPid);
    expect(pool.getStats().recycledCount).toBe(1);

    // Job #3 must spawn a fresh child PID after maxJobsPerHelper=2 recycling
    const raw = await pool.decodeRaw(png, { ensureAlpha: true });
    expect(raw.info.width).toBe(24);
    expect(raw.info.height).toBe(16);
    expect(raw.info.channels).toBe(4);
    expect(raw.data.length).toBe(24 * 16 * 4);
    expect(pool.getStats().lastHelperPid).not.toBe(firstPid);
    expect(pool.getStats().totalJobs).toBe(3);
  }, 30_000);

  it('scrubs parent process secrets from the spawned child environment while preserving MALLOC_ARENA_MAX=2', async () => {
    const prevKek = process.env.JOB_SECRET_KEK;
    const prevRedis = process.env.REDIS_URL;
    process.env.JOB_SECRET_KEK = 'top-secret-kek-value';
    process.env.REDIS_URL = 'redis://:pw@127.0.0.1:6379';

    try {
      const probeEntry = makeTempScript(`
        function send(obj) {
          const json = Buffer.from(JSON.stringify(obj), 'utf8');
          const p = Buffer.alloc(8);
          p.writeUInt32BE(json.length, 0);
          p.writeUInt32BE(0, 4);
          process.stdout.write(Buffer.concat([p, json]));
        }
        let buf = Buffer.alloc(0);
        process.stdin.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length >= 8) {
            const hLen = buf.readUInt32BE(0);
            const pLen = buf.readUInt32BE(4);
            if (buf.length >= 8 + hLen + pLen) {
              const req = JSON.parse(buf.subarray(8, 8 + hLen).toString('utf8'));
              buf = buf.subarray(8 + hLen + pLen);
              const leaked = Boolean(process.env.JOB_SECRET_KEK || process.env.REDIS_URL);
              const arena = process.env.MALLOC_ARENA_MAX;
              send({
                type: 'metadata',
                id: req.id,
                metadata: { format: leaked ? 'leaked' : 'clean', space: arena || 'missing', width: 1, height: 1 },
              });
            }
          }
        });
        send({ type: 'ready' });
      `);

      const pool = trackPool(new SharpSandboxPool({ entry: probeEntry, maxHelpers: 1, resolveCommand: directResolver }));
      const meta = await pool.metadata(Buffer.from('probe'));
      expect(meta.format).toBe('clean');
      expect(meta.space).toBe('2');
    } finally {
      if (prevKek === undefined) delete process.env.JOB_SECRET_KEK;
      else process.env.JOB_SECRET_KEK = prevKek;
      if (prevRedis === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = prevRedis;
    }
  });

  it('rejects corrupt images cleanly without breaking subsequent jobs', async () => {
    const entry = resolveSharpChildEntry();
    const pool = trackPool(
      new SharpSandboxPool({
        entry: entry!,
        maxHelpers: 1,
        maxJobsPerHelper: 10,
        timeoutMs: 15_000,
        resolveCommand: directResolver,
      })
    );

    await expect(pool.metadata(Buffer.from('definitely not an image'))).rejects.toMatchObject({
      name: 'SharpSandboxFailedError',
      reason: 'rejected',
    });

    const png = await makePng(8, 8);
    const ok = await pool.metadata(png);
    expect(ok.width).toBe(8);
    expect(ok.height).toBe(8);
  }, 30_000);

  it('enforces RSS limit and hard timeout by terminating the child process', async () => {
    const slowEntry = makeTempScript(`
      const json = Buffer.from(JSON.stringify({ type: 'ready' }), 'utf8');
      const p = Buffer.alloc(8);
      p.writeUInt32BE(json.length, 0);
      p.writeUInt32BE(0, 4);
      process.stdout.write(Buffer.concat([p, json]));
      process.stdin.resume();
    `);

    const timeoutPool = trackPool(
      new SharpSandboxPool({
        entry: slowEntry,
        maxHelpers: 1,
        timeoutMs: 150,
        resolveCommand: directResolver,
      })
    );
    await expect(timeoutPool.metadata(Buffer.from('x'))).rejects.toMatchObject({
      name: 'SharpSandboxFailedError',
      reason: 'timeout',
    });
    expect(timeoutPool.getStats().activeHelpers).toBe(0);

    const rssPool = trackPool(
      new SharpSandboxPool({
        entry: slowEntry,
        maxHelpers: 1,
        rssLimitMb: 256,
        memoryPollMs: 25,
        timeoutMs: 5000,
        getRssMb: () => 512,
        resolveCommand: directResolver,
      })
    );
    await expect(rssPool.metadata(Buffer.from('x'))).rejects.toMatchObject({
      name: 'SharpSandboxFailedError',
      reason: 'memory',
    });
    expect(rssPool.getStats().activeHelpers).toBe(0);
  });
});

describe('pure-TS binary codec cpu-pool offload', () => {
  it('decodes OpenEXR, Parquet, and BZip2 through the env-scrubbed cpu-pool and preserves typed refusal errors', async () => {
    try {
      // OpenEXR on cpu-pool
      const rgb = new Float32Array([0.5, 0.25, 0.75, 1.0, 0.0, 0.5, 0.2, 0.4, 0.6, 0.8, 0.9, 0.1]);
      const exrBytes = encodeOpenExr(rgb, 2, 2);
      const decodedExr = await decodeOpenExrAsync(exrBytes, { forcePool: true });
      expect(decodedExr.width).toBe(2);
      expect(decodedExr.height).toBe(2);
      expect(decodedExr.rgb.length).toBe(12);
      expect(decodedExr.rgb[0]).toBeCloseTo(0.5, 2);

      await expect(decodeOpenExrAsync(Buffer.from('not-an-exr-file'), { forcePool: true })).rejects.toBeInstanceOf(
        OpenExrDecodeError
      );

      // Parquet on cpu-pool
      const parquetBytes = encodeParquet([
        { id: 1, name: 'alpha' },
        { id: 2, name: 'beta' },
      ]);
      const decodedParquet = await decodeParquetTableAsync(parquetBytes, { forcePool: true });
      expect(decodedParquet.records).toEqual([
        { id: 1, name: 'alpha' },
        { id: 2, name: 'beta' },
      ]);

      await expect(decodeParquetTableAsync(Buffer.from('not-a-parquet-file'), { forcePool: true })).rejects.toBeInstanceOf(
        ParquetFormatError
      );

      // BZip2 async decode with bounded output
      const payload = Buffer.from('FileFairy BZip2 bounded test payload\n'.repeat(200), 'utf8');
      const bz2 = compressBzip2(payload);
      const unpacked = await decompressBzip2Async(bz2, payload.length + 64);
      expect(unpacked.equals(payload)).toBe(true);
    } finally {
      await shutdownCpuPool();
    }
  }, 30_000);
});
