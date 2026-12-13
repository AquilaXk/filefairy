import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { adobeCmykToStandardRgb, KCMYK, writeCmykAsRgb } from '../src/lib/conversions/cmyk-to-srgb';

/**
 * The PDFium table and its interpolation (src/lib/conversions/cmyk-to-srgb.ts). The digest is that of the 6561 triples read from
 * `kCMYK` in cfx_cmyk_to_srgb.cpp (chromium/pdfium 98cc8bd1); the colours are those of an independent port of `AdobeCmykToStandardRgb`
 * (Python, bench scratch of the shape specification) and the reader of the metric (MuPDF) agrees with them within 21 per channel.
 */

const TABLE_SHA256 = 'fc491609cdf9effeb50ad53d964277483aa1d33b0443531b18d7cb5476f94f7f';

/** [c, m, y, k] as fractions, then the colour of the independent port. */
const VECTORS: ReadonlyArray<readonly [readonly number[], readonly number[]]> = [
  [[0, 0, 0, 0], [255, 255, 255]],
  [[0, 0, 0, 1], [35, 31, 32]],
  [[1, 1, 1, 1], [0, 0, 0]],
  [[1, 0, 0, 0], [0, 174, 239]],
  [[0, 1, 0, 0], [237, 2, 140]],
  [[0, 0, 1, 0], [255, 241, 1]],
  [[0.9647, 0.9608, 0, 0], [49, 53, 149]],
  [[0.0157, 0.9529, 0.9098, 0], [235, 45, 46]],
  [[0.5, 0.5, 0.5, 0.5], [82, 74, 71]],
  [[0.25, 0.75, 0.1, 0.33], [139, 67, 112]],
  [[0.02, 0.03, 0.04, 0.05], [236, 233, 231]],
  [[0.3238, 0.1508, 0.6509, 0.0724], [167, 177, 112]],
  [[0.5359, 0.3657, 0.058, 0.5074], [71, 86, 116]],
  [[0.4245, 0.8269, 0.1238, 0.2232], [130, 61, 117]],
  [[0.9763, 0.0466, 0.8585, 0.2896], [0, 125, 74]],
  [[0.5799, 0.4562, 0.84, 0.9447], [7, 10, 0]],
  [[0.8755, 0.3137, 0.6953, 0.5944], [0, 70, 53]],
  [[0.3588, 0.8842, 0.9577, 0.1509], [152, 59, 43]],
];

describe('DeviceCMYK to sRGB by the PDFium table', () => {
  it('holds the table of the pinned PDFium source unchanged', () => {
    expect(KCMYK.length).toBe(9 * 9 * 9 * 9 * 3);
    expect(createHash('sha256').update(KCMYK).digest('hex')).toBe(TABLE_SHA256);
  });

  it('converts colours as the independent port of the function does', () => {
    for (const [cmyk, rgb] of VECTORS) {
      const out = [0, 0, 0];
      writeCmykAsRgb(cmyk[0], cmyk[1], cmyk[2], cmyk[3], out, 0);
      expect(out, JSON.stringify(cmyk)).toEqual(rgb);
    }
  });

  it('returns a table node unchanged where a channel sits on a node', () => {
    // k = 32 is node 1 of the black channel: the first row of the table has it as its second triple.
    expect(adobeCmykToStandardRgb(0, 0, 0, 32)).toBe((225 << 16) | (226 << 8) | 228);
    expect(adobeCmykToStandardRgb(255, 255, 255, 255)).toBe(0);
  });

  it('clamps operands outside 0..1 and writes at the offset', () => {
    const out = [9, 9, 9, 9, 9];
    writeCmykAsRgb(-0.5, 2, 0, 0, out, 1);
    const clamped = [0, 0, 0];
    writeCmykAsRgb(0, 1, 0, 0, clamped, 0);
    expect(out).toEqual([9, ...clamped, 9]);
  });
});
