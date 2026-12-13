import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scoreOutput } from '../bench/production/quality';
import { missingTools, resolveTools, validateOutput } from '../bench/production/validate';
import { skipUnless } from './helpers/strict-skip';
import { validOutput } from './helpers/probe-fake-service';

/** The checks a downloaded output goes through and the scores it gets, with the same readers the probe uses in CI. */

const tools = resolveTools();
const missing = missingTools(tools);
const noTools = skipUnless(`probe reader tools (${missing.join(', ')})`, missing.length === 0);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-validate-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe.skipIf(noTools)('validateOutput', () => {
  it('reads the page count and size of a PDF and the size of a picture', async () => {
    expect(await validateOutput({ buffer: await validOutput('pdf'), target: 'pdf', mimeType: 'application/pdf', emptyInput: false }, tools, dir)).toEqual({ problem: null, pages: 1, width: 200, height: 200 });
    expect(await validateOutput({ buffer: await validOutput('png'), target: 'png', mimeType: 'image/png', emptyInput: false }, tools, dir)).toEqual({ problem: null, width: 8, height: 8 });
  });

  it('refuses a truncated PDF and a picture cut short, which carry the right magic bytes', async () => {
    const pdf = await validOutput('pdf');
    const png = await validOutput('png');
    expect((await validateOutput({ buffer: pdf.subarray(0, 40), target: 'pdf', mimeType: 'application/pdf', emptyInput: false }, tools, dir)).problem).toMatch(/reference reader/);
    expect((await validateOutput({ buffer: png.subarray(0, 30), target: 'png', mimeType: 'image/png', emptyInput: false }, tools, dir)).problem).toMatch(/reference reader/);
  });

  it('refuses empty output unless the corpus says the input has no content, and bytes of the wrong format', async () => {
    expect((await validateOutput({ buffer: Buffer.alloc(0), target: 'pdf', mimeType: 'application/pdf', emptyInput: false }, tools, dir)).problem).toBe('empty output');
    expect((await validateOutput({ buffer: Buffer.alloc(0), target: 'txt', mimeType: 'text/plain', emptyInput: true }, tools, dir)).problem).toBeNull();
    expect((await validateOutput({ buffer: Buffer.from('plain text'), target: 'pdf', mimeType: 'application/pdf', emptyInput: false }, tools, dir)).problem).toMatch(/do not match pdf/);
  });
});

describe.skipIf(noTools)('scoreOutput', () => {
  const ffmpeg = (...args: string[]): void => void execFileSync(tools.ffmpeg, ['-hide_banner', '-v', 'error', '-y', ...args]);

  it('scores a raster picture by SSIM against its source: high for the same picture, lower for another', async () => {
    const sharp = (await import('sharp')).default;
    const size = 96;
    const smooth = Buffer.alloc(size * size * 3);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) smooth.set([x * 2, y * 2, 128], (y * size + x) * 3);
    const raw = { raw: { width: size, height: size, channels: 3 as const } };
    const png = await sharp(smooth, raw).png().toBuffer();
    const jpg = await sharp(smooth, raw).jpeg({ quality: 90 }).toBuffer();
    const facts = { source: 'png', target: 'jpg', sourceCategory: 'image', targetCategory: 'image', sourceBytes: png, outputBytes: jpg, archive: false };
    const same = await scoreOutput(facts, tools, dir);
    expect(same).toMatchObject({ metric: 'ssim' });
    expect(same!.value).toBeGreaterThan(0.95);
    const other = await sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
    expect((await scoreOutput({ ...facts, outputBytes: other }, tools, dir))!.value).toBeLessThan(same!.value);
  });

  it('scores an OJPEG TIFF by decoding through ImageMagick instead of getting a false 0.0000 from ffmpeg', async () => {
    const sharp = (await import('sharp')).default;
    const size = 96;
    const smooth = Buffer.alloc(size * size * 3);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) smooth.set([x * 2, y * 2, 128], (y * size + x) * 3);
    const raw = { raw: { width: size, height: size, channels: 3 as const } };
    const jpeg = await sharp(smooth, raw).jpeg({ quality: 92 }).toBuffer();
    const png = await sharp(smooth, raw).png().toBuffer();

    // Minimal valid OJPEG TIFF (Compression=6, YCbCr, JPEGInterchangeFormat pointing to the JPEG).
    const entries = 10;
    const ifdOffset = 8;
    const ifdEnd = ifdOffset + 2 + entries * 12 + 4;
    const bpsOffset = ifdEnd;
    const jpegOffset = bpsOffset + 6;
    const tiff = Buffer.alloc(jpegOffset + jpeg.length);
    tiff.write('II', 0, 'ascii');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(ifdOffset, 4);
    tiff.writeUInt16LE(entries, ifdOffset);
    let pos = ifdOffset + 2;
    const entry = (tag: number, type: number, count: number, value: number) => {
      tiff.writeUInt16LE(tag, pos);
      tiff.writeUInt16LE(type, pos + 2);
      tiff.writeUInt32LE(count, pos + 4);
      tiff.writeUInt32LE(value, pos + 8);
      pos += 12;
    };
    entry(256, 4, 1, size); // ImageWidth
    entry(257, 4, 1, size); // ImageLength
    entry(258, 3, 3, bpsOffset); // BitsPerSample
    entry(259, 3, 1, 6); // Compression = OJPEG
    entry(262, 3, 1, 6); // PhotometricInterpretation = YCbCr
    entry(277, 3, 1, 3); // SamplesPerPixel
    entry(278, 4, 1, size); // RowsPerStrip
    entry(513, 4, 1, jpegOffset); // JPEGInterchangeFormat
    entry(514, 4, 1, jpeg.length); // JPEGInterchangeFormatLength
    entry(530, 3, 2, (2 << 16) | 2); // YCbCrSubSampling = [2, 2]
    tiff.writeUInt32LE(0, pos);
    tiff.writeUInt16LE(8, bpsOffset);
    tiff.writeUInt16LE(8, bpsOffset + 2);
    tiff.writeUInt16LE(8, bpsOffset + 4);
    jpeg.copy(tiff, jpegOffset);

    const facts = { source: 'tif', target: 'png', sourceCategory: 'image', targetCategory: 'image', sourceBytes: tiff, outputBytes: png, archive: false };
    const scored = await scoreOutput(facts, tools, dir);
    expect(scored).toMatchObject({ metric: 'ssim' });
    expect(scored!.value).toBeGreaterThan(0.95);
    expect(await scoreOutput(facts, { ...tools, magick: '' }, dir)).toBeNull();

    // Standard JPEG-compressed TIFF (Compression=7, sharp's default) as target also needs ImageMagick decode.
    const jpegTiff = await sharp(smooth, raw).tiff({ compression: 'jpeg' }).toBuffer();
    const targetFacts = { source: 'png', target: 'tiff', sourceCategory: 'image', targetCategory: 'image', sourceBytes: png, outputBytes: jpegTiff, archive: false };
    const targetScored = await scoreOutput(targetFacts, tools, dir);
    expect(targetScored).toMatchObject({ metric: 'ssim' });
    expect(targetScored!.value).toBeGreaterThan(0.95);
    expect(await scoreOutput(targetFacts, { ...tools, magick: '' }, dir)).toBeNull();
  });

  it('scores audio by the ratio of the durations: 1 for the same length, 0.5 for half', async () => {
    const whole = path.join(dir, 'whole.wav');
    const half = path.join(dir, 'half.wav');
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', whole);
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', half);
    const facts = { source: 'wav', target: 'wav', sourceCategory: 'audio', targetCategory: 'audio', sourceBytes: fs.readFileSync(whole), outputBytes: fs.readFileSync(whole), archive: false };
    expect((await scoreOutput(facts, tools, dir))).toEqual({ metric: 'duration-ratio', value: 1 });
    expect((await scoreOutput({ ...facts, outputBytes: fs.readFileSync(half) }, tools, dir))!.value).toBeCloseTo(0.5, 1);
  });

  it('scores a document by the word F1 of its text against the text of the output', async () => {
    const words = 'quarterly revenue grew while the cost of goods fell across every region';
    const html = Buffer.from(`<html><body><p>${words}</p></body></html>`);
    const facts = { source: 'html', target: 'txt', sourceCategory: 'document', targetCategory: 'document', sourceBytes: html, outputBytes: Buffer.from(words), archive: false };
    expect(await scoreOutput(facts, tools, dir)).toEqual({ metric: 'word-f1', value: 1 });
    const lost = (await scoreOutput({ ...facts, outputBytes: Buffer.from('quarterly revenue grew') }, tools, dir))!;
    expect(lost.value).toBeGreaterThan(0.2);
    expect(lost.value).toBeLessThan(0.6);
  });

  it('gives no score where no metric exists, for a ZIP of pages, or when a reader cannot open the source', async () => {
    const base = { source: 'csv', target: 'json', sourceCategory: 'data', targetCategory: 'data', sourceBytes: Buffer.from('a,b\n1,2\n'), outputBytes: Buffer.from('[]'), archive: false };
    expect(await scoreOutput(base, tools, dir)).toBeNull();
    expect(await scoreOutput({ ...base, source: 'png', target: 'jpg', archive: true }, tools, dir)).toBeNull();
    expect(await scoreOutput({ ...base, source: 'png', target: 'jpg', sourceBytes: Buffer.from('not a picture') }, tools, dir)).toBeNull();
  });
});
