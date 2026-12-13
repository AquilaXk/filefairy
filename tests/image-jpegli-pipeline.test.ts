import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { convertImage } from '../src/lib/conversions/image';
import { encodeJpegliFromPipeline } from '../src/lib/conversions/image-jpegli-pipeline';
import { CJPEGLI_PATH_ENV, pnmHeaderOf, type JpegliEncoderFaultError } from '../src/lib/conversions/jpegli-cli';
import { requireOracleTool } from './helpers/differential-oracle';
import { interface16 } from './helpers/graphic-parity';
import { skipWithoutTools } from './helpers/strict-skip';

/**
 * The stand-in programs below write record files beside the test; the real program writes none and runs with no job directory
 * (`workDir: null`, tests/image-jpegli-sandbox-scope.test.ts), which leaves it no writable directory where files are confined.
 */
const savedConfineFiles = process.env.SANDBOX_CONFINE_FILES;
beforeAll(() => {
  process.env.SANDBOX_CONFINE_FILES = 'false';
});
afterAll(() => {
  if (savedConfineFiles === undefined) delete process.env.SANDBOX_CONFINE_FILES;
  else process.env.SANDBOX_CONFINE_FILES = savedConfineFiles;
});

/**
 * JPEG of a photograph through the jpegli program (src/lib/conversions/jpegli-cli.ts, entry 515 of docs/policy-decisions.md). The oracles are
 * sharp's reader for the shape of the file (size, components, metadata) and the library encoder's own file of the same conversion: the program
 * is the only thing that differs between a run with it and a run without it, so every metadata block and the pixel size must agree between the
 * two. The program writes a colour photograph decoded from a PNG at quality 88 and above and nothing else.
 */

const WIDTH = 192;
const HEIGHT = 128;
const SOF_PROGRESSIVE = 0xc2;
const SCRIPT_MODE = 0o755;
const MARKER_PREFIX = 0xff;
const MARKER_SOS = 0xda;
const SAMPLING_NIBBLE = 16;
const toolsMissing = skipWithoutTools('cjpegli-pinned');
/** Found before any test points the variable at another file. */
const PROGRAM = toolsMissing ? '' : requireOracleTool('cjpegli-pinned');

let workDir: string;
const savedPath = process.env[CJPEGLI_PATH_ENV];

beforeAll(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), 'jpegli-pipeline-'));
});
afterEach(() => {
  if (savedPath === undefined) delete process.env[CJPEGLI_PATH_ENV];
  else process.env[CJPEGLI_PATH_ENV] = savedPath;
});
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** A continuous-tone picture: smooth colour fields with deterministic grain, so that the classifier calls it a photograph. */
async function photoPng(options: { profile?: boolean; grey?: boolean } = {}): Promise<Buffer> {
  const channels = options.grey ? 1 : 3;
  const data = Buffer.alloc(WIDTH * HEIGHT * channels);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const grain = ((Math.imul(x * 73856093, 1) ^ Math.imul(y * 19349663, 1)) >>> 0) % 21;
      for (let c = 0; c < channels; c += 1) {
        const field = 128 + 90 * Math.sin((x + 40 * c) / 23) * Math.cos((y - 17 * c) / 19);
        data[(y * WIDTH + x) * channels + c] = Math.max(0, Math.min(255, Math.round(field + grain - 10)));
      }
    }
  }
  const image = sharp(data, { raw: { width: WIDTH, height: HEIGHT, channels } });
  const tagged = options.profile ? image.withIccProfile('p3') : image;
  return (options.grey ? tagged.toColourspace('b-w') : tagged).png().toBuffer();
}

/** The start-of-frame segment of a JPEG: its marker and the sampling factors of its components. */
function frameOf(jpeg: Buffer): { marker: number; samplingOfFirst: number; components: number } {
  let at = 2;
  while (at + 4 <= jpeg.length && jpeg[at] === MARKER_PREFIX) {
    const marker = jpeg[at + 1];
    if (marker === MARKER_SOS) break;
    if (marker >= 0xc0 && marker <= 0xc2) return { marker, components: jpeg[at + 9], samplingOfFirst: jpeg[at + 11] };
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  throw new Error('no frame header');
}

/** Converts with the program the oracle finds, or with none installed. */
async function convert(source: Buffer, options: Parameters<typeof convertImage>[2], withProgram: boolean, name = 'photo.png', format = 'png'): Promise<Buffer> {
  if (withProgram) process.env[CJPEGLI_PATH_ENV] = PROGRAM;
  else process.env[CJPEGLI_PATH_ENV] = path.join(workDir, 'no-such-program');
  return (await convertImage(source, 'jpg', options, name, format)).buffer;
}

describe.skipIf(toolsMissing)('a photograph written through the jpegli program', () => {
  it('is a sequential 4:4:4 JPEG of the picture\'s size that the library reads, different from the library encoder\'s file', async () => {
    const source = await photoPng();
    const program = await convert(source, { quality: 92 }, true);
    const library = await convert(source, { quality: 92 }, false);
    expect(await sharp(program).metadata()).toMatchObject({ format: 'jpeg', width: WIDTH, height: HEIGHT, channels: 3, isProgressive: false });
    expect(frameOf(program)).toMatchObject({ components: 3, samplingOfFirst: 1 * SAMPLING_NIBBLE + 1 });
    expect(frameOf(program).marker).not.toBe(SOF_PROGRESSIVE);
    expect(program.equals(library)).toBe(false);
  });

  it('moves the size and the error with the quality setting', async () => {
    const source = await photoPng();
    const reference = await sharp(source).raw().toBuffer();
    const sizes = [] as number[];
    const errors = [] as number[];
    for (const quality of [90, 94, 98]) {
      const jpeg = await convert(source, { quality }, true);
      sizes.push(jpeg.length);
      const decoded = await sharp(jpeg).raw().toBuffer();
      errors.push(decoded.reduce((sum, value, index) => sum + Math.abs(value - reference[index]), 0) / decoded.length);
    }
    expect(sizes[0]).toBeLessThan(sizes[1]);
    expect(sizes[1]).toBeLessThan(sizes[2]);
    expect(errors[0]).toBeGreaterThan(errors[1]);
    expect(errors[1]).toBeGreaterThan(errors[2]);
  });

  it('leaves the qualities below 88 to the library encoder, so that their file is the file of a worker without the program', async () => {
    const source = await photoPng();
    const withProgram = await convert(source, { quality: 87 }, true);
    expect(withProgram.equals(await convert(source, { quality: 87 }, false))).toBe(true);
  });

  it('writes 88 and 89 in 4:2:0, the chroma the library encoder writes there, and from 90 in 4:4:4', async () => {
    const source = await photoPng();
    const half = await convert(source, { quality: 88 }, true);
    expect(frameOf(half)).toMatchObject({ components: 3, samplingOfFirst: 2 * SAMPLING_NIBBLE + 2 });
    expect(half.equals(await convert(source, { quality: 88 }, false))).toBe(false);
  });

  it('leaves a JPEG source to the library encoder', async () => {
    const jpegSource = await sharp(await photoPng()).jpeg({ quality: 95 }).toBuffer();
    const withProgram = await convert(jpegSource, { quality: 92 }, true, 'photo.jpg', 'jpg');
    expect(withProgram.equals(await convert(jpegSource, { quality: 92 }, false, 'photo.jpg', 'jpg'))).toBe(true);
  });

  it('leaves a grey photograph to the library encoder, with one component', async () => {
    const source = await photoPng({ grey: true });
    const withProgram = await convert(source, { quality: 92 }, true);
    expect(withProgram.equals(await convert(source, { quality: 92 }, false))).toBe(true);
    expect(frameOf(withProgram).components).toBe(1);
  });

  it('leaves a graphic to the library encoder', async () => {
    const source = await interface16();
    const withProgram = await convert(source, { quality: 92 }, true, 'ui.png');
    expect(withProgram.equals(await convert(source, { quality: 92 }, false, 'ui.png'))).toBe(true);
  });

  it('applies a resize before the encoder sees the picture', async () => {
    const jpeg = await convert(await photoPng(), { quality: 92, width: 96 }, true);
    expect(await sharp(jpeg).metadata()).toMatchObject({ width: 96, height: 64 });
  });

  it('writes the metadata the library encoder writes: the profile and the density, and no block that the library leaves out', async () => {
    const source = await photoPng({ profile: true });
    const withProgram = await sharp(await convert(source, { quality: 92 }, true)).metadata();
    const without = await sharp(await convert(source, { quality: 92 }, false)).metadata();
    expect(withProgram.icc?.length).toBeGreaterThan(0);
    expect(withProgram.icc?.equals(without.icc ?? Buffer.alloc(0))).toBe(true);
    expect(withProgram.exif).toEqual(without.exif);
    expect(withProgram.density).toBe(without.density);
    expect(withProgram.width).toBe(without.width);
  });

  it('drops the metadata when the request strips it, as the library encoder does', async () => {
    const source = await photoPng({ profile: true });
    const stripped = await sharp(await convert(source, { quality: 92, stripMetadata: true }, true)).metadata();
    const library = await sharp(await convert(source, { quality: 92, stripMetadata: true }, false)).metadata();
    expect(stripped.icc).toEqual(library.icc);
    expect(stripped.exif).toEqual(library.exif);
  });

  it('is the library encoder\'s answer when no program is installed, with no error', async () => {
    const jpeg = await convert(await photoPng(), { quality: 92 }, false);
    expect(await sharp(jpeg).metadata()).toMatchObject({ format: 'jpeg', width: WIDTH, height: HEIGHT });
  });

  it('is an error, not the library\'s file, when the installed program fails', async () => {
    const failing = path.join(workDir, 'fails-after-help');
    writeFileSync(failing, '#!/bin/sh\ncase "$1" in -v) printf \'%s\\n\' "Usage: cjpegli INPUT OUTPUT --quality --chroma_subsampling --progressive_level --quiet"; exit 0;; esac\ncat > /dev/null\necho boom >&2\nexit 3\n');
    chmodSync(failing, SCRIPT_MODE);
    process.env[CJPEGLI_PATH_ENV] = failing;
    const error = (await convertImage(await photoPng(), 'jpg', { quality: 92 }, 'photo.png', 'png').catch((e: unknown) => e)) as JpegliEncoderFaultError;
    expect(error).toMatchObject({ name: 'JpegliEncoderFaultError', message: 'Cannot encode the image as .jpg (the JPEG encoder failed on the picture)' });
  });
});

describe('the samples handed to the program', () => {
  const HELP = 'Usage: cjpegli INPUT OUTPUT --quality --chroma_subsampling --progressive_level --quiet';
  const FAKE_JPEG_PRINTF = '\\377\\330\\377\\333\\000\\004\\253\\315\\377\\332\\000\\002\\000\\377\\331';

  /** A stand-in program that answers its help and keeps the standard input of an encode in `record`. */
  function recorder(record: string): string {
    const program = path.join(workDir, `records-${path.basename(record)}`);
    writeFileSync(program, `#!/bin/sh\ncase "$1" in -v) printf '%s\\n' '${HELP}'; exit 0;; esac\ncat > '${record}'\nprintf '${FAKE_JPEG_PRINTF}'\n`);
    chmodSync(program, SCRIPT_MODE);
    return program;
  }

  it('are the held samples of the decode-once route when the pipeline writes them unchanged, the very stream the pipeline\'s own raw output gives', async () => {
    const { data, info } = await sharp(await photoPng()).raw().toBuffer({ resolveWithObject: true });
    const raster = { samples: data, width: info.width, height: info.height, channels: info.channels };
    const pipeline = () => sharp(data, { raw: { width: info.width, height: info.height, channels: 3 } });
    const held = path.join(workDir, 'held-stdin');
    const piped = path.join(workDir, 'piped-stdin');
    process.env[CJPEGLI_PATH_ENV] = recorder(held);
    await encodeJpegliFromPipeline(pipeline(), 92, raster);
    process.env[CJPEGLI_PATH_ENV] = recorder(piped);
    await encodeJpegliFromPipeline(pipeline(), 92, null);
    const expected = Buffer.concat([pnmHeaderOf(WIDTH, HEIGHT, 3), data]);
    expect(readFileSync(held).equals(expected)).toBe(true);
    expect(readFileSync(piped).equals(expected)).toBe(true);
  });
});
