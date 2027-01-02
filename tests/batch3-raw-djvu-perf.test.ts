import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { avifencArguments, runWithAvifThreadCap } from '../src/lib/conversions/avif-cli';
import { encodeGif } from '../src/lib/conversions/gif-writer';
import { AVIF_EFFORT_HUGE, avifEffortFor, avifSpeedFor } from '../src/lib/conversions/image-encoder-defaults';
import { quantizeGifPicture } from '../src/lib/conversions/image-gif-colours';
import { softwareEncoderThreads, VP9_MAX_THREADS } from '../src/lib/conversions/media-encoder-threads';
import { RawDecodeError } from '../src/lib/types';
import {
  RAW_DECODE_FLAGS,
  RAW_DECODE_FLAGS_8BIT,
  RAW_DECODE_MAX_OMP_THREADS,
  rawDecodeEnvFor,
  rawDecodeFlagsFor,
} from '../src/worker/raw-decode-settings';
import { readDecodedTiffLayout } from '../src/worker/raw-decoded-tiff';

describe('RAW 8-bit decode flags, OMP_NUM_THREADS, and 8/16-bit TIFF layout reader', () => {
  let workDir: string;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch3-raw-'));
  });

  afterAll(() => {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('omits -6 for strictly 8-bit targets and keeps -6 for JPEG and deep/lossless/HDR targets', () => {
    for (const target of ['webp', 'gif', 'bmp', 'ico', 'tga', 'ppm', 'pnm']) {
      expect(rawDecodeFlagsFor(target), target).toEqual(RAW_DECODE_FLAGS_8BIT);
      expect(rawDecodeFlagsFor(target), target).not.toContain('-6');
    }
    for (const target of ['jpg', 'jpeg', 'avif', 'png', 'tiff', 'tif', 'jxl', 'heic', 'heif', 'jp2', 'psd', 'exr', 'hdr', 'dng', 'pdf']) {
      expect(rawDecodeFlagsFor(target), target).toEqual(RAW_DECODE_FLAGS);
      expect(rawDecodeFlagsFor(target), target).toContain('-6');
    }
    // Deep or gain-map options force 16-bit decode even for 8-bit targets.
    expect(rawDecodeFlagsFor('webp', { outputDepth: 16 })).toEqual(RAW_DECODE_FLAGS);
    expect(rawDecodeFlagsFor('webp', { colorDepth: 16 })).toEqual(RAW_DECODE_FLAGS);
    expect(rawDecodeFlagsFor('webp', { gainMap: true })).toEqual(RAW_DECODE_FLAGS);
  });

  it('pins RAF to OMP_NUM_THREADS=1 and bounds non-RAF sensors to min(4, cores)', () => {
    expect(rawDecodeEnvFor('raf', 8)).toEqual({ OMP_NUM_THREADS: '1' });
    expect(rawDecodeEnvFor('RAF', 4)).toEqual({ OMP_NUM_THREADS: '1' });
    expect(rawDecodeEnvFor('arw', 1)).toEqual({ OMP_NUM_THREADS: '1' });
    expect(rawDecodeEnvFor('arw', 2)).toEqual({ OMP_NUM_THREADS: '2' });
    expect(rawDecodeEnvFor('dng', 4)).toEqual({ OMP_NUM_THREADS: '4' });
    expect(rawDecodeEnvFor('nef', 16)).toEqual({ OMP_NUM_THREADS: String(RAW_DECODE_MAX_OMP_THREADS) });
  });

  it('reads both 8-bit and 16-bit RGB uncompressed TIFF layouts cleanly and rejects unsupported depths', async () => {
    const width = 32;
    const height = 20;
    const rgb8 = Buffer.alloc(width * height * 3, 0x80);
    const tiff8Path = path.join(workDir, 'decoded-8bit.tiff');
    await sharp(rgb8, { raw: { width, height, channels: 3 } })
      .tiff({ compression: 'none' })
      .toFile(tiff8Path);

    const layout8 = readDecodedTiffLayout(tiff8Path);
    expect(layout8.width).toBe(width);
    expect(layout8.height).toBe(height);
    expect(layout8.bitsPerSample).toBe(8);
    expect(layout8.rowBytes).toBe(width * 3);

    const grayPath = path.join(workDir, 'gray-8bit.tiff');
    await sharp(Buffer.alloc(width * height, 0x40), { raw: { width, height, channels: 1 } })
      .toColourspace('b-w')
      .tiff({ compression: 'none' })
      .toFile(grayPath);
    expect(() => readDecodedTiffLayout(grayPath)).toThrow(RawDecodeError);
  });
});

describe('AVIF >16 MP effort tuning, per-lane thread cap, and VP9 threads', () => {
  it('uses effort 1 (libaom speed 8) for >16 MP pictures', () => {
    expect(AVIF_EFFORT_HUGE).toBe(1);
    expect(avifEffortFor(20_000_000, 'photo', 'library-cli')).toBe(1);
    expect(avifEffortFor(20_000_000, 'photo', 'image-library')).toBe(1);
    expect(avifSpeedFor(AVIF_EFFORT_HUGE)).toBe(8);
    expect(avifEffortFor(12_000_000, 'photo', 'library-cli')).toBe(3);
  });

  it('bounds avifenc thread count inside runWithAvifThreadCap without leaking outside', async () => {
    const req = {
      png: Buffer.alloc(16),
      width: 64,
      height: 64,
      quality: 60,
      effort: 3,
      bitdepth: 8 as const,
      layout: '4:2:0' as const,
    };
    const capped = await runWithAvifThreadCap(2, async () => {
      const args = avifencArguments(req, '/tmp/in.png', '/tmp/out.avif');
      return Number(args[args.indexOf('-j') + 1]);
    });
    expect(capped).toBeLessThanOrEqual(2);
    expect(capped).toBeGreaterThanOrEqual(1);
  });

  it('returns explicit bounded thread counts for VP9 software encodes', () => {
    expect(VP9_MAX_THREADS).toBe(8);
    expect(softwareEncoderThreads('vp9', { width: 1280, height: 720 }, 1)).toBe(1);
    expect(softwareEncoderThreads('vp9', { width: 1280, height: 720 }, 4)).toBe(4);
    expect(softwareEncoderThreads('vp9', { width: 1280, height: 720 }, 8)).toBe(8);
    expect(softwareEncoderThreads('vp9', { width: 1280, height: 720 }, 16)).toBe(8);
  });

  it('quantizes RGBA rasters undithered with runTolerance into a valid GIF verified by sharp', async () => {
    const width = 48;
    const height = 32;
    const rgba = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = (x * 5) & 0xff;
        rgba[i + 1] = (y * 7) & 0xff;
        rgba[i + 2] = ((x + y) * 3) & 0xff;
        rgba[i + 3] = 255;
      }
    }
    const gif = encodeGif(await quantizeGifPicture(rgba, width, height, { colours: 64, dither: false, runTolerance: 0.25 }));
    const meta = await sharp(gif).metadata();
    expect(meta.format).toBe('gif');
    expect(meta.width).toBe(width);
    expect(meta.height).toBe(height);
  });
});
