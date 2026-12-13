import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';
import { withAdobeCmyk } from '../src/lib/conversions/pdf-text-cmyk';
import { onePagePdf } from './helpers/one-page-pdf';

/**
 * DeviceCMYK colours of fills, strokes and the alternate space of a Separation colour reach the shapes through the PDFium table
 * (src/lib/conversions/pdf-text-cmyk.ts). Expected colours are those of the independent port of `AdobeCmykToStandardRgb` (tests/cmyk-to-srgb.test.ts);
 * pdf.js's own polynomial gives (0.9647, 0.9608, 0, 0) as (23, 45, 151).
 */

async function shapesOf(content: string, resources = ''): Promise<{ fill?: number; stroke?: number }[]> {
  const result = await analyzePdfPagesInProcess(onePagePdf(content, { resources }), { geometry: 'none', content: true, colour: true });
  return result.content[0].shapes ?? [];
}

describe('DeviceCMYK colours of the shapes', () => {
  it('converts the fill of the k operator with the table', async () => {
    const shapes = await shapesOf('0.9647 0.9608 0 0 k 20 20 100 100 re f');
    expect(shapes.map((shape) => shape.fill)).toEqual([(49 << 16) | (53 << 8) | 149]);
  });

  it('converts the stroke of the K operator and the colour set in a DeviceCMYK space', async () => {
    const shapes = await shapesOf('0.0157 0.9529 0.9098 0 K 3 w 20 20 m 120 60 l 60 120 l S /DeviceCMYK cs 1 0 0 0 sc 150 20 100 100 re f');
    expect(shapes.find((shape) => shape.stroke !== undefined)?.stroke).toBe((235 << 16) | (45 << 8) | 46);
    expect(shapes.find((shape) => shape.fill !== undefined)?.fill).toBe((0 << 16) | (174 << 8) | 239);
  });

  it('converts the CMYK alternate space of a Separation colour', async () => {
    const separation = '/ColorSpace << /CS0 [/Separation /Spot /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 1 0 0] /N 1 >>] >>';
    const shapes = await shapesOf('/CS0 cs 1 scn 20 20 100 100 re f', separation);
    expect(shapes.map((shape) => shape.fill)).toEqual([(237 << 16) | (2 << 8) | 140]);
  });
});

describe('the changed pdf.js worker module', () => {
  const manifest = createRequire(path.join(process.cwd(), 'package.json')).resolve('pdfjs-dist/package.json');
  const source = fs.readFileSync(path.join(path.dirname(manifest), 'legacy', 'build', 'pdf.worker.mjs'), 'utf8');

  it('changes only the single-colour method of DeviceCMYK in the installed release', () => {
    const changed = withAdobeCmyk(source);
    expect(changed).not.toBeNull();
    expect(changed!.match(/easyconvertCmykToRgb/g)).toHaveLength(1);
    expect(changed!.length).toBeLessThan(source.length + 200);
    // The method that decodes the pixels of a CMYK picture keeps the polynomial.
    expect(changed).toContain('getRgbBuffer(src, srcOffset, count, dest, destOffset, bits, alpha01) {\n    const scale = 1 / ((1 << bits) - 1);\n    for (let i = 0; i < count; i++) {\n      this.#toRgb(src, srcOffset, scale, dest, destOffset);');
  });

  it('leaves a module that has no such class alone', () => {
    expect(withAdobeCmyk('class Other {}')).toBeNull();
    expect(withAdobeCmyk('class DeviceCmykCS extends ColorSpace {\n  getRgbItem() {}\n}')).toBeNull();
  });
});
