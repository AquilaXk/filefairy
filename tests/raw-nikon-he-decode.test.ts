import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { resolveNativeBinary } from '../src/worker/engines';
import { inspectNikonScannerRgbNef } from '../src/worker/raw-nikon-scanner-nef';
import { RawDecodeError } from '../src/lib/types';
import { requireOracleTool } from './helpers/differential-oracle';
import { buildNef } from './helpers/nef-builder';
import { withBinaryAt, withMissingBinary } from './helpers/native-tools';
import { rawSamplePath, skipUnless, skipWithoutRawSamples, skipWithoutTools } from './helpers/strict-skip';
import { runWithoutFileConfinement } from './helpers/unconfined-files';
import { spyOnServerLog } from './helpers/log-capture';

// The stand-in programs of this suite write their records outside the job directory, which the file confinement refuses (policy 248).
runWithoutFileConfinement();

/**
 * A Nikon NEF with High Efficiency (HE) or High Efficiency* (HE*) compression is read by the `dcraw_emu` of the pinned LibRaw snapshot
 * (scripts/install-libraw-he.sh); every other camera file, NEF or not, keeps the distribution's `dcraw_emu`. The choice is made from the
 * maker note before any decoder runs. Stand-in decoders that log their name show which program ran for which file; the real samples
 * (a Nikon Z f and a Nikon Z 9, both High Efficiency) are developed where the pinned build is installed and compared with the
 * full-size picture the camera embedded in each.
 */

const TEST_TIMEOUT_MS = 240_000;
vi.setConfig({ testTimeout: TEST_TIMEOUT_MS });

const stubDirectory = mkdtempSync(path.join(os.tmpdir(), 'raw-he-stub-'));
afterAll(() => rmSync(stubDirectory, { recursive: true, force: true }));

/** The stand-ins write pictures of different sizes, so that the size of the result names the program that developed it. */
const SIZES = { he: { width: 64, height: 48 }, distro: { width: 80, height: 60 } } as const;
type Stub = keyof typeof SIZES;
const HE_COMPRESSION = 13;
const HE_STAR_COMPRESSION = 14;
const LOSSLESS_COMPRESSION = 3;

const TIFF_HEADER_BYTES = 8;
const TIFF_ENTRY_COUNT = 8;
const TIFF_SAMPLE_BITS_AT = TIFF_HEADER_BYTES + 2 + TIFF_ENTRY_COUNT * 12 + 4;
const TIFF_PIXELS_AT = TIFF_SAMPLE_BITS_AT + 6;
const TIFF_SHORT = 3;
const TIFF_LONG = 4;

/** The 16-bit RGB TIFF `dcraw_emu` writes: little endian, one uncompressed strip behind the directory, every row different. */
function stubPicture({ width, height }: { width: number; height: number }): Buffer {
  const rowBytes = width * 6;
  const pixels = Buffer.alloc(rowBytes * height);
  for (let index = 0; index < width * height * 3; index += 1) pixels.writeUInt16LE((index * 517 + Math.floor(index / (width * 3)) * 131 + 977) & 0xffff, index * 2);
  const header = Buffer.alloc(TIFF_PIXELS_AT);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(TIFF_HEADER_BYTES, 4);
  header.writeUInt16LE(TIFF_ENTRY_COUNT, TIFF_HEADER_BYTES);
  const entries: Array<[tag: number, type: number, value: number]> = [
    [256, TIFF_LONG, width],
    [257, TIFF_LONG, height],
    [258, TIFF_SHORT, TIFF_SAMPLE_BITS_AT],
    [262, TIFF_SHORT, 2],
    [273, TIFF_LONG, TIFF_PIXELS_AT],
    [277, TIFF_SHORT, 3],
    [278, TIFF_LONG, height],
    [279, TIFF_LONG, rowBytes * height],
  ];
  entries.forEach(([tag, type, value], index) => {
    const at = TIFF_HEADER_BYTES + 2 + index * 12;
    header.writeUInt16LE(tag, at);
    header.writeUInt16LE(type, at + 2);
    header.writeUInt32LE(tag === 258 ? 3 : 1, at + 4);
    if (type === TIFF_SHORT && tag !== 258) header.writeUInt16LE(value, at + 8);
    else header.writeUInt32LE(value, at + 8);
  });
  for (let sample = 0; sample < 3; sample += 1) header.writeUInt16LE(16, TIFF_SAMPLE_BITS_AT + sample * 2);
  return Buffer.concat([header, pixels]);
}

/** A stand-in for `dcraw_emu` that writes `picture` to the `-Z` path and prints `stderr` (shell words) after the way LibRaw does. */
function decoderStub(name: string, picture: string, stderr = ''): string {
  const script = path.join(stubDirectory, `${name}.sh`);
  const print = stderr === '' ? '' : `printf '%s\\n' ${stderr} >&2\n`;
  writeFileSync(script, `#!/bin/sh\nfor input; do :; done\nwhile [ $# -gt 0 ]; do if [ "$1" = "-Z" ]; then cp '${picture}' "$2"; fi; shift; done\n${print}`);
  chmodSync(script, 0o755);
  return script;
}

/** A stand-in for the `dcraw_emu` of a LibRaw that does not list the camera: it prints LibRaw's words and exits 1 without a picture. */
function unlistedCameraStub(name: string): string {
  const script = path.join(stubDirectory, `${name}.sh`);
  writeFileSync(script, '#!/bin/sh\nfor input; do :; done\necho "Cannot open $input: Unsupported file format or not RAW file" >&2\nexit 1\n');
  chmodSync(script, 0o755);
  return script;
}

/** Which stand-in developed the result of a conversion, by the size of its picture; the error when the conversion failed. */
async function developedBy(result: unknown): Promise<Stub | Error> {
  if (result instanceof Error) return result;
  const meta = await sharp((result as { buffer: Buffer }).buffer).metadata();
  const found = (Object.keys(SIZES) as Stub[]).find((name) => SIZES[name].width === meta.width && SIZES[name].height === meta.height);
  if (found === undefined) throw new Error(`unexpected picture size ${meta.width}x${meta.height}`);
  return found;
}

describe('which dcraw_emu develops a NEF', () => {
  let stubs: { distro: string; he: string; refusing: string } | null = null;
  const setup = async () => {
    if (stubs === null) {
      const files = {} as Record<Stub, string>;
      for (const name of Object.keys(SIZES) as Stub[]) {
        files[name] = path.join(stubDirectory, `${name}.tiff`);
        writeFileSync(files[name], stubPicture(SIZES[name]));
      }
      stubs = {
        distro: decoderStub('distro', files.distro),
        he: decoderStub('he', files.he),
        refusing: decoderStub('refusing', files.distro, '"$input: data corrupted at 4275203"'),
      };
    }
    return stubs;
  };
  const convert = (distro: string, he: string, input: Buffer, format = 'nef') =>
    withBinaryAt('DCRAW_EMU_PATH', distro, () =>
      withBinaryAt('DCRAW_EMU_HE_PATH', he, () => dispatchConversion(input, format, 'png', {}, `stub.${format}`).catch((error: unknown) => error))
    );

  it.each([
    ['High Efficiency', HE_COMPRESSION],
    ['High Efficiency*', HE_STAR_COMPRESSION],
  ])('develops a NEF that says %s with the pinned build and the distribution build is not run', async (_name, value) => {
    const { distro, he } = await setup();
    expect(await developedBy(await convert(distro, he, buildNef({ tag: 0x51, value })))).toBe('he');
  });

  it('develops a NEF of any other compression, in either maker note layout, with the distribution build', async () => {
    const { distro, he } = await setup();
    for (const shape of [{ tag: 0x51 as const, value: LOSSLESS_COMPRESSION }, { tag: 0x93 as const, value: LOSSLESS_COMPRESSION }, { tag: 0x93 as const, value: 10 }]) {
      expect(await developedBy(await convert(distro, he, buildNef(shape)))).toBe('distro');
    }
  });

  it('develops a NEF whose maker note cannot be read with the distribution build', async () => {
    const { distro, he } = await setup();
    const damaged = buildNef({ tag: 0x51, value: HE_COMPRESSION }).subarray(0, 60);
    expect(await developedBy(await convert(distro, he, damaged))).toBe('distro');
  });

  it('keeps the distribution build for a camera format other than NEF, whatever its maker note says', async () => {
    const { distro, he } = await setup();
    const result = await developedBy(await convert(distro, he, buildNef({ tag: 0x51, value: HE_COMPRESSION }), 'dng'));
    expect(result).not.toBe('he');
  });

  it("refuses a High Efficiency NEF where the pinned build is not installed, and logs the distribution build's own words", async () => {
    const { refusing } = await setup();
    const warn = spyOnServerLog('warn');
    const error = await withMissingBinary('DCRAW_EMU_HE_PATH', () =>
      withBinaryAt('DCRAW_EMU_PATH', refusing, () => dispatchConversion(buildNef({ tag: 0x51, value: HE_COMPRESSION }), 'nef', 'png', {}, 'z-f.nef').catch((caught: unknown) => caught))
    );
    expect(error).toBeInstanceOf(RawDecodeError);
    expect((error as RawDecodeError).message).toBe('Native RAW decoder reported a problem with the .nef file.');
    expect(warn.mock.calls.some((entry) => /data corrupted at 4275203/.test(JSON.stringify(entry)))).toBe(true);
    warn.mockRestore();
  });
});

describe('a camera the distribution LibRaw does not list', () => {
  const stub = (picture: Stub) => {
    const file = path.join(stubDirectory, `${picture}-unlisted.tiff`);
    writeFileSync(file, stubPicture(SIZES[picture]));
    return decoderStub(`${picture}-unlisted`, file);
  };
  const convertArw = (distro: string, snapshot: string) =>
    withBinaryAt('DCRAW_EMU_PATH', distro, () =>
      withBinaryAt('DCRAW_EMU_HE_PATH', snapshot, () => dispatchConversion(buildNef({ tag: 0x93, value: LOSSLESS_COMPRESSION }), 'arw', 'png', {}, 'a7.arw').catch((error: unknown) => error))
    );

  it('is developed once by the pinned snapshot after the distribution build says "Unsupported file format"', async () => {
    expect(await developedBy(await convertArw(unlistedCameraStub('unlisted'), stub('he')))).toBe('he');
  });

  it('keeps the distribution picture, and does not run the snapshot, for a camera the distribution build reads', async () => {
    expect(await developedBy(await convertArw(stub('distro'), unlistedCameraStub('never-run')))).toBe('distro');
  });

  it('refuses with the unrecognised-file error when the snapshot does not list the camera either, or is not installed', async () => {
    const both = await convertArw(unlistedCameraStub('unlisted-a'), unlistedCameraStub('unlisted-b'));
    expect(both).toBeInstanceOf(RawDecodeError);
    expect((both as RawDecodeError).unrecognized).toBe(true);
    const alone = await withMissingBinary('DCRAW_EMU_HE_PATH', () => withBinaryAt('DCRAW_EMU_PATH', unlistedCameraStub('unlisted-c'), () => dispatchConversion(buildNef({ tag: 0x93, value: LOSSLESS_COMPRESSION }), 'arw', 'png', {}, 'a7.arw').catch((error: unknown) => error)));
    expect(alone).toBeInstanceOf(RawDecodeError);
  });
});

const SAMPLES = ['nef-zf', 'nef-z9he'] as const;
const GRID_WIDTH = 64;
const GRID_HEIGHT = 44;
const MIN_CORRELATION = 0.95;
/** Sensor size of each sample and the size of the picture `dcraw_emu` develops from it. */
const DEVELOPED: Record<(typeof SAMPLES)[number], { width: number; height: number }> = {
  'nef-zf': { width: 6064, height: 4040 },
  'nef-z9he': { width: 8280, height: 5520 },
};

/** A 64 x 44 grid of luma values of `bytes`. */
async function lumaGrid(bytes: Buffer): Promise<number[]> {
  const grid = await sharp(bytes).greyscale().resize(GRID_WIDTH, GRID_HEIGHT, { fit: 'fill' }).raw().toBuffer();
  return [...grid];
}

function correlation(a: number[], b: number[]): number {
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const [meanA, meanB] = [mean(a), mean(b)];
  let covariance = 0;
  let varianceA = 0;
  let varianceB = 0;
  a.forEach((value, index) => {
    covariance += (value - meanA) * (b[index] - meanB);
    varianceA += (value - meanA) ** 2;
    varianceB += (b[index] - meanB) ** 2;
  });
  return covariance / Math.sqrt(varianceA * varianceB);
}

describe('the Nikon High Efficiency samples with the pinned build', () => {
  const noBuild = skipUnless('the pinned LibRaw build for Nikon HE files (scripts/install-libraw-he.sh)', resolveNativeBinary('dcrawEmuHe') !== null);
  const noSamples = skipWithoutRawSamples(...SAMPLES);
  const noTools = skipWithoutTools('dcraw_emu', 'exiftool');
  const skip = noBuild || noSamples || noTools;

  for (const sample of SAMPLES) {
    for (const target of ['jpg', 'png'] as const) {
      it.skipIf(skip)(`${sample} is developed to ${target} at the sensor size and matches the picture the camera embedded`, async () => {
        const file = rawSamplePath(sample);
        const result = await dispatchConversion(readFileSync(file), 'nef', target, {}, `${sample}.nef`);
        expect(result.engineUsed).toBe('native-raw');
        expect(result.metadata?.warnings).toBeUndefined();
        const meta = await sharp(result.buffer).metadata();
        expect(meta.format).toBe(target === 'jpg' ? 'jpeg' : 'png');
        expect({ width: meta.width, height: meta.height }).toEqual(DEVELOPED[sample]);
        const embedded = execFileSync(requireOracleTool('exiftool'), ['-b', '-JpgFromRaw', file], { maxBuffer: 64 * 1024 * 1024 });
        expect(correlation(await lumaGrid(embedded), await lumaGrid(result.buffer))).toBeGreaterThan(MIN_CORRELATION);
      });
    }
  }
});

interface SyntheticScannerNefOptions {
  little?: boolean;
  make?: string;
  model?: string;
  width?: number;
  height?: number;
  bitsPerSample?: 8 | 12 | 16;
  photometric?: number;
  samplesPerPixel?: number;
  compression?: number;
  orientation?: number;
  strips?: number;
  includeCfaSibling?: boolean;
  includeDngVersion?: boolean;
  includeIcc?: boolean;
  truncateBytes?: number;
}

/** Builds a synthetic TIFF-EP NEF mirroring Nikon Scan's IFD0 thumbnail + full-res uncompressed RGB SubIFD layout. */
function buildScannerNef(opts: SyntheticScannerNefOptions = {}): { buffer: Buffer; pixels: Buffer; width: number; height: number } {
  const little = opts.little ?? true;
  const make = `${opts.make ?? 'Nikon'}\0`;
  const model = `${opts.model ?? 'Nikon COOLSCAN IV ED'}\0`;
  const width = opts.width ?? 16;
  const height = opts.height ?? 12;
  const bps = opts.bitsPerSample ?? 8;
  const photometric = opts.photometric ?? 2;
  const samples = opts.samplesPerPixel ?? 3;
  const compression = opts.compression ?? 1;
  const orientation = opts.orientation ?? 1;
  const stripCount = opts.strips ?? 1;
  const bytesPerSample = bps > 8 ? 2 : 1;
  const rowBytes = width * samples * bytesPerSample;
  const pixels = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      for (let c = 0; c < samples; c += 1) {
        const at = (y * width + x) * samples + c;
        const v8 = (x * 13 + y * 17 + c * 59 + 11) & 0xff;
        if (bytesPerSample === 1) {
          pixels[at] = v8;
        } else {
          const v16 = (v8 << 8) | v8;
          if (little) pixels.writeUInt16LE(v16, at * 2);
          else pixels.writeUInt16BE(v16, at * 2);
        }
      }
    }
  }

  const w16 = (buf: Buffer, val: number, at: number) => (little ? buf.writeUInt16LE(val, at) : buf.writeUInt16BE(val, at));
  const w32 = (buf: Buffer, val: number, at: number) => (little ? buf.writeUInt32LE(val, at) : buf.writeUInt32BE(val, at));
  const makeBuf = Buffer.from(make, 'latin1');
  const modelBuf = Buffer.from(model, 'latin1');
  const thumbPixels = Buffer.alloc(4 * 4 * 3, 64);

  type RawEntry = { tag: number; type: number; count: number; inline?: number; data?: Buffer };
  const serializeIfd = (entries: RawEntry[], baseOffset: number, nextIfd = 0): Buffer => {
    const sorted = [...entries].sort((a, b) => a.tag - b.tag);
    const dirBytes = 2 + sorted.length * 12 + 4;
    let cursor = baseOffset + dirBytes;
    const extras: Buffer[] = [];
    const dir = Buffer.alloc(dirBytes);
    w16(dir, sorted.length, 0);
    sorted.forEach((entry, idx) => {
      const at = 2 + idx * 12;
      w16(dir, entry.tag, at);
      w16(dir, entry.type, at + 2);
      w32(dir, entry.count, at + 4);
      if (entry.data !== undefined) {
        if (entry.data.length <= 4) {
          entry.data.copy(dir, at + 8);
        } else {
          w32(dir, cursor, at + 8);
          const paddedLen = (entry.data.length + 1) & ~1;
          const chunk = Buffer.alloc(paddedLen);
          entry.data.copy(chunk);
          extras.push(chunk);
          cursor += paddedLen;
        }
      } else if (entry.type === 3 && entry.count === 1) {
        w16(dir, entry.inline ?? 0, at + 8);
      } else {
        w32(dir, entry.inline ?? 0, at + 8);
      }
    });
    w32(dir, nextIfd, 2 + sorted.length * 12);
    return Buffer.concat([dir, ...extras]);
  };

  const bpsBuf = Buffer.alloc(6);
  for (let i = 0; i < 3; i += 1) w16(bpsBuf, bps, i * 2);
  const thumbBpsBuf = Buffer.alloc(6);
  for (let i = 0; i < 3; i += 1) w16(thumbBpsBuf, 8, i * 2);

  // Build in two passes to get exact offsets.
  const buildWith = (subIfdOffset: number, cfaOffset: number, thumbOff: number, stripOffs: number[], stripCounts: number[]): Buffer => {
    const subIfdOffsetsBuf = Buffer.alloc((opts.includeCfaSibling ? 2 : 1) * 4);
    w32(subIfdOffsetsBuf, subIfdOffset, 0);
    if (opts.includeCfaSibling) w32(subIfdOffsetsBuf, cfaOffset, 4);

    const ifd0Entries: RawEntry[] = [
      { tag: 254, type: 4, count: 1, inline: 1 },
      { tag: 256, type: 4, count: 1, inline: 4 },
      { tag: 257, type: 4, count: 1, inline: 4 },
      { tag: 258, type: 3, count: 3, data: thumbBpsBuf },
      { tag: 259, type: 3, count: 1, inline: 1 },
      { tag: 262, type: 3, count: 1, inline: 2 },
      { tag: 271, type: 2, count: makeBuf.length, data: makeBuf },
      { tag: 272, type: 2, count: modelBuf.length, data: modelBuf },
      { tag: 273, type: 4, count: 1, inline: thumbOff },
      { tag: 274, type: 3, count: 1, inline: 1 },
      { tag: 277, type: 3, count: 1, inline: 3 },
      { tag: 278, type: 4, count: 1, inline: 4 },
      { tag: 279, type: 4, count: 1, inline: thumbPixels.length },
      { tag: 330, type: 4, count: opts.includeCfaSibling ? 2 : 1, data: subIfdOffsetsBuf },
    ];
    if (opts.includeDngVersion) {
      ifd0Entries.push({ tag: 50706, type: 1, count: 4, data: Buffer.from([1, 4, 0, 0]) });
    }
    if (opts.includeIcc) {
      // Minimal placeholder ICC blob (non-sRGB ICC validity is not needed when testing pure inspection;
      // for sharp decode tests omit invalid ICC so libvips uses default sRGB cleanly).
      ifd0Entries.push({ tag: 34675, type: 7, count: 128, data: Buffer.alloc(128, 0x41) });
    }

    const stripOffsBuf = Buffer.alloc(stripOffs.length * 4);
    const stripCountsBuf = Buffer.alloc(stripCounts.length * 4);
    stripOffs.forEach((v, i) => w32(stripOffsBuf, v, i * 4));
    stripCounts.forEach((v, i) => w32(stripCountsBuf, v, i * 4));

    const subIfdEntries: RawEntry[] = [
      { tag: 254, type: 4, count: 1, inline: 0 },
      { tag: 256, type: 4, count: 1, inline: width },
      { tag: 257, type: 4, count: 1, inline: height },
      { tag: 258, type: 3, count: 3, data: bpsBuf },
      { tag: 259, type: 3, count: 1, inline: compression },
      { tag: 262, type: 3, count: 1, inline: photometric },
      { tag: 273, type: 4, count: stripOffs.length, data: stripOffsBuf },
      { tag: 274, type: 3, count: 1, inline: orientation },
      { tag: 277, type: 3, count: 1, inline: samples },
      { tag: 278, type: 4, count: 1, inline: Math.ceil(height / stripCount) },
      { tag: 279, type: 4, count: stripCounts.length, data: stripCountsBuf },
      { tag: 284, type: 3, count: 1, inline: 1 },
    ];

    const cfaEntries: RawEntry[] = [
      { tag: 254, type: 4, count: 1, inline: 0 },
      { tag: 256, type: 4, count: 1, inline: width },
      { tag: 257, type: 4, count: 1, inline: height },
      { tag: 258, type: 3, count: 1, inline: 12 },
      { tag: 259, type: 3, count: 1, inline: 34713 },
      { tag: 262, type: 3, count: 1, inline: 32803 },
      { tag: 277, type: 3, count: 1, inline: 1 },
    ];

    const header = Buffer.alloc(8);
    header.write(little ? 'II' : 'MM', 0, 'latin1');
    w16(header, 42, 2);
    w32(header, 8, 4);
    const ifd0 = serializeIfd(ifd0Entries, 8);
    const subIfd = serializeIfd(subIfdEntries, 8 + ifd0.length);
    const cfaIfd = opts.includeCfaSibling ? serializeIfd(cfaEntries, 8 + ifd0.length + subIfd.length) : Buffer.alloc(0);
    return Buffer.concat([header, ifd0, subIfd, cfaIfd, thumbPixels, pixels]);
  };

  const rowsPerStrip = Math.ceil(height / stripCount);
  const stripCounts: number[] = [];
  let remainingRows = height;
  for (let i = 0; i < stripCount; i += 1) {
    const rows = Math.min(rowsPerStrip, remainingRows);
    remainingRows -= rows;
    stripCounts.push(rows * rowBytes);
  }
  const placeholderOffs = stripCounts.map(() => 0);
  const dry = buildWith(0, 0, 0, placeholderOffs, stripCounts);
  const pixelsStart = dry.length - pixels.length;
  const thumbStart = pixelsStart - thumbPixels.length;
  // Recompute IFD offsets from dry-run sizes.
  const makePlaceholder = Buffer.alloc(8);
  makePlaceholder.write(little ? 'II' : 'MM', 0, 'latin1');
  const ifd0Len = dry.length - pixels.length - thumbPixels.length - 8;
  // Determine exact SubIFD offset by inspecting dry-run IFD0 size directly.
  const ifd0EntryCount = little ? dry.readUInt16LE(8) : dry.readUInt16BE(8);
  let subOffset = 8 + 2 + ifd0EntryCount * 12 + 4;
  for (let i = 0; i < ifd0EntryCount; i += 1) {
    const at = 8 + 2 + i * 12;
    const type = little ? dry.readUInt16LE(at + 2) : dry.readUInt16BE(at + 2);
    const count = little ? dry.readUInt32LE(at + 4) : dry.readUInt32BE(at + 4);
    const unit = type === 3 ? 2 : type === 4 ? 4 : 1;
    const bytes = count * unit;
    if (bytes > 4) subOffset += (bytes + 1) & ~1;
  }
  let cfaOffset = 0;
  if (opts.includeCfaSibling) {
    const subCount = little ? dry.readUInt16LE(subOffset) : dry.readUInt16BE(subOffset);
    cfaOffset = subOffset + 2 + subCount * 12 + 4;
    for (let i = 0; i < subCount; i += 1) {
      const at = subOffset + 2 + i * 12;
      const type = little ? dry.readUInt16LE(at + 2) : dry.readUInt16BE(at + 2);
      const count = little ? dry.readUInt32LE(at + 4) : dry.readUInt32BE(at + 4);
      const unit = type === 3 ? 2 : type === 4 ? 4 : 1;
      const bytes = count * unit;
      if (bytes > 4) cfaOffset += (bytes + 1) & ~1;
    }
  }
  expect(ifd0Len).toBeGreaterThan(0);
  const stripOffs: number[] = [];
  let cursor = pixelsStart;
  for (const len of stripCounts) {
    stripOffs.push(cursor);
    cursor += len;
  }
  const full = buildWith(subOffset, cfaOffset, thumbStart, stripOffs, stripCounts);
  const buffer = opts.truncateBytes !== undefined ? full.subarray(0, full.length - opts.truncateBytes) : full;
  return { buffer, pixels, width, height };
}

describe('Nikon COOLSCAN uncompressed 3-channel RGB NEF decoding', () => {
  it('decodes an 8-bit multi-strip Nikon COOLSCAN IV ED RGB NEF directly without invoking dcraw_emu and preserves exact pixels', async () => {
    const { buffer, pixels, width, height } = buildScannerNef({ width: 24, height: 18, strips: 3 });
    const failingDcraw = unlistedCameraStub('coolscan-must-not-run');
    const result = await withBinaryAt('DCRAW_EMU_PATH', failingDcraw, () =>
      dispatchConversion(buffer, 'nef', 'png', {}, 'coolscan.nef')
    );
    expect(result.engineUsed).toBe('native-raw');
    expect(result.metadata?.warnings).toBeUndefined();
    const meta = await sharp(result.buffer).metadata();
    expect({ format: meta.format, width: meta.width, height: meta.height }).toEqual({ format: 'png', width, height });
    const decodedPixels = await sharp(result.buffer).removeAlpha().raw().toBuffer();
    expect(decodedPixels.equals(pixels)).toBe(true);

    // JPEG and AVIF targets also succeed without calling dcraw_emu.
    for (const target of ['jpg', 'avif'] as const) {
      const encoded = await withBinaryAt('DCRAW_EMU_PATH', failingDcraw, () =>
        dispatchConversion(buffer, 'nef', target, {}, 'coolscan.nef')
      );
      expect(encoded.engineUsed).toBe('native-raw');
      const m = await sharp(encoded.buffer).metadata();
      expect({ width: m.width, height: m.height }).toEqual({ width, height });
    }
  });

  it('decodes a big-endian 16-bit Nikon SUPER COOLSCAN 5000 ED NEF and honours SubIFD orientation', async () => {
    const { buffer } = buildScannerNef({
      little: false,
      model: 'Nikon SUPER COOLSCAN 5000 ED',
      width: 20,
      height: 12,
      bitsPerSample: 16,
      orientation: 6,
    });
    const failingDcraw = unlistedCameraStub('coolscan-be16-must-not-run');
    const result = await withBinaryAt('DCRAW_EMU_PATH', failingDcraw, () =>
      dispatchConversion(buffer, 'nef', 'png', {}, 'coolscan5000.nef')
    );
    expect(result.engineUsed).toBe('native-raw');
    const meta = await sharp(result.buffer).metadata();
    // Orientation 6 (90 CW) swaps 20x12 -> 12x20.
    expect({ width: meta.width, height: meta.height }).toEqual({ width: 12, height: 20 });
  });

  it('does not match standard Bayer DSLR NEFs, forged COOLSCAN models with CFA SubIFDs, DNGs, or non-8/16 bit depths', async () => {
    const cases: Array<[string, Buffer]> = [
      ['DSLR model (NIKON D70)', buildScannerNef({ make: 'NIKON CORPORATION', model: 'NIKON D70' }).buffer],
      ['COOLSCAN model with CFA sibling SubIFD', buildScannerNef({ includeCfaSibling: true }).buffer],
      ['COOLSCAN model with DNGVersion tag', buildScannerNef({ includeDngVersion: true }).buffer],
      ['COOLSCAN model with packed 12-bit samples', buildScannerNef({ bitsPerSample: 12 }).buffer],
      ['COOLSCAN model with compressed SubIFD', buildScannerNef({ compression: 34713 }).buffer],
    ];
    for (const [label, bytes] of cases) {
      const file = path.join(stubDirectory, `non-match-${label.replace(/[^a-z0-9]+/gi, '-')}.nef`);
      writeFileSync(file, bytes);
      expect(inspectNikonScannerRgbNef(file), label).toBeNull();
    }
    // Non-NEF format never triggers the scanner extractor even on valid COOLSCAN bytes.
    const scanner = buildScannerNef().buffer;
    const distroFile = path.join(stubDirectory, 'coolscan-dng-control.tiff');
    writeFileSync(distroFile, stubPicture(SIZES.distro));
    const distroStub = decoderStub('coolscan-dng-control', distroFile);
    const dngResult = await withBinaryAt('DCRAW_EMU_PATH', distroStub, () =>
      dispatchConversion(scanner, 'dng', 'png', {}, 'not-nef.dng')
    );
    expect(await developedBy(dngResult)).toBe('distro');
  });

  it('fails closed on truncated COOLSCAN strips and hostile TIFF headers (cycles, BigTIFF, oversized IFD/SubIFD counts)', async () => {
    const truncated = buildScannerNef({ truncateBytes: 17 }).buffer;
    const truncFile = path.join(stubDirectory, 'coolscan-truncated.nef');
    writeFileSync(truncFile, truncated);
    expect(inspectNikonScannerRgbNef(truncFile)).toMatchObject({ status: 'truncated' });

    const failingDcraw = unlistedCameraStub('coolscan-trunc-must-not-run');
    const err = await withBinaryAt('DCRAW_EMU_PATH', failingDcraw, () =>
      dispatchConversion(truncated, 'nef', 'png', {}, 'coolscan-truncated.nef').catch((caught: unknown) => caught)
    );
    expect(err).toBeInstanceOf(RawDecodeError);
    expect((err as RawDecodeError).message).toMatch(/\.nef file is truncated/);

    // Truncated headers, BigTIFF, cyclic IFD next pointer, and oversized entry count all return null safely.
    const hostileCases: Array<[string, Buffer]> = [
      ['empty', Buffer.alloc(0)],
      ['short-60b', buildScannerNef().buffer.subarray(0, 60)],
      [
        'bigtiff',
        (() => {
          const b = Buffer.from(buildScannerNef().buffer);
          b.writeUInt16LE(43, 2);
          return b;
        })(),
      ],
      [
        'ifd-self-loop',
        (() => {
          const b = Buffer.alloc(64);
          b.write('II', 0, 'latin1');
          b.writeUInt16LE(42, 2);
          b.writeUInt32LE(8, 4);
          b.writeUInt16LE(1, 8);
          // next IFD points back to 8
          b.writeUInt32LE(8, 8 + 2 + 12);
          return b;
        })(),
      ],
      [
        'oversized-ifd-entries',
        (() => {
          const b = Buffer.alloc(32);
          b.write('II', 0, 'latin1');
          b.writeUInt16LE(42, 2);
          b.writeUInt32LE(8, 4);
          b.writeUInt16LE(600, 8);
          return b;
        })(),
      ],
      [
        'oversized-subifd-count',
        (() => {
          const b = Buffer.from(buildScannerNef().buffer);
          const count = b.readUInt16LE(8);
          for (let i = 0; i < count; i += 1) {
            const at = 8 + 2 + i * 12;
            if (b.readUInt16LE(at) === 330) b.writeUInt32LE(32, at + 4);
          }
          return b;
        })(),
      ],
    ];
    for (const [label, bytes] of hostileCases) {
      const file = path.join(stubDirectory, `hostile-${label}.nef`);
      writeFileSync(file, bytes);
      expect(inspectNikonScannerRgbNef(file), label).toBeNull();
    }
  });
});
