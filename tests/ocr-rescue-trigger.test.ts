import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { imageHasInk } from '../src/lib/conversions/ocr';
import { OCR_PREPROCESS_STEPS, preprocessOcrImage } from '../src/lib/conversions/ocr-preprocess';

const blank = (background: string): Promise<Buffer> => sharp({ create: { width: 200, height: 100, channels: 3, background } }).png().toBuffer();

describe('the ink check that gates the ONNX second reading of an English page', () => {
  it('finds no ink on a white or a flat grey page, so the engine is not started for a blank page', async () => {
    expect(await imageHasInk(await blank('#fff'))).toBe(false);
    expect(await imageHasInk(await blank('#e8e8e8'))).toBe(false);
  });

  it('finds ink on a page with a dark mark, however small', async () => {
    const marked = await sharp(await blank('#fff')).composite([{ input: { create: { width: 6, height: 2, channels: 3, background: '#000' } }, left: 40, top: 40 }]).png().toBuffer();
    expect(await imageHasInk(marked)).toBe(true);
  });

  it('computes hasInk directly during preprocessing for grayscale and marked pages without a redundant decode', async () => {
    const grayBlank = await sharp(Buffer.alloc(200 * 100, 240), { raw: { width: 200, height: 100, channels: 1 } }).toColourspace('b-w').png().toBuffer();
    const grayPixels = Buffer.alloc(200 * 100, 240);
    grayPixels[50 * 200 + 100] = 20;
    const grayMarked = await sharp(grayPixels, { raw: { width: 200, height: 100, channels: 1 } }).toColourspace('b-w').png().toBuffer();
    const rgbMarked = await sharp(await blank('#fff')).composite([{ input: { create: { width: 6, height: 2, channels: 3, background: '#000' } }, left: 40, top: 40 }]).png().toBuffer();

    expect((await preprocessOcrImage(grayBlank, { ...OCR_PREPROCESS_STEPS, binarize: false })).hasInk).toBe(false);
    expect((await preprocessOcrImage(grayMarked, { ...OCR_PREPROCESS_STEPS, binarize: false })).hasInk).toBe(true);
    expect((await preprocessOcrImage(rgbMarked, { ...OCR_PREPROCESS_STEPS, binarize: false })).hasInk).toBe(true);
    // Flat RGB leaves hasInk undefined so callers still fall back to per-channel stats for iso-luminant color marks.
    expect((await preprocessOcrImage(await blank('#fff'), { ...OCR_PREPROCESS_STEPS, binarize: false })).hasInk).toBeUndefined();
  });
});
