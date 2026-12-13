import { PDFBool, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { FontTable, readPageContent } from '../src/lib/conversions/pdf-text-content';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';
import { encodePdfStencilPng } from '../src/lib/conversions/pdf-text-png';

/**
 * A one-bit image mask (a stencil) paints its page in the current fill colour where its sample is 0. The extraction reads it as a
 * picture: a PNG that is the fill colour where the stencil paints and transparent elsewhere, at the place the matrix gives it.
 */

/** The 16 x 8 stencil: the left eight columns are 0 (painted) and the right eight 1 (left open), except the first row, which is all 1. */
const STENCIL_ROWS = [0xff, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff];

async function pdfWith(content: string, extra: { decode?: [number, number] } = {}): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const { context } = doc;
  const entries: Record<string, unknown> = {
    Type: PDFName.of('XObject'),
    Subtype: PDFName.of('Image'),
    Width: PDFNumber.of(16),
    Height: PDFNumber.of(8),
    BitsPerComponent: PDFNumber.of(1),
    ImageMask: PDFBool.True,
  };
  if (extra.decode) entries.Decode = context.obj(extra.decode);
  const mask = context.stream(Buffer.from(STENCIL_ROWS), entries as never);
  page.node.set(PDFName.of('Resources'), context.obj({ XObject: context.obj({ Im: context.register(mask) }) }));
  page.node.set(PDFName.of('Contents'), context.register(context.stream(Buffer.from(content, 'ascii'))));
  return Buffer.from(await doc.save());
}

async function imagesOf(pdf: Buffer) {
  const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: true, colour: true });
  return extracted.content[0].images;
}

async function pixels(file: Uint8Array | undefined): Promise<{ width: number; height: number; at: (x: number, y: number) => number[] }> {
  const { data, info } = await sharp(Buffer.from(file as Uint8Array)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, at: (x, y) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)] };
}

describe('a stencil the page paints', () => {
  it('is a picture in the fill colour, painted where the stencil is 0 and open where it is 1', async () => {
    const [mask] = await imagesOf(await pdfWith('1 0 0 rg q 160 0 0 80 100 100 cm /Im Do Q'));
    expect(mask).toBeDefined();
    expect(mask.format).toBe('png');
    expect([mask.pixelWidth, mask.pixelHeight]).toEqual([16, 8]);
    expect(mask.x).toBeCloseTo(100, 1);
    expect(mask.y).toBeCloseTo(800 - 180, 1);
    expect(mask.width).toBeCloseTo(160, 1);
    expect(mask.height).toBeCloseTo(80, 1);
    const picture = await pixels(mask.data);
    expect([picture.width, picture.height]).toEqual([16, 8]);
    expect(picture.at(2, 2)).toEqual([255, 0, 0, 255]);
    expect(picture.at(12, 2)[3]).toBe(0);
    expect(picture.at(2, 0)[3]).toBe(0);
  });

  it('takes the colour in force where it is painted', async () => {
    const images = await imagesOf(await pdfWith('0 0 1 rg q 160 0 0 80 100 100 cm /Im Do Q 0 0.5 0 rg q 160 0 0 80 300 300 cm /Im Do Q'));
    expect(images).toHaveLength(2);
    expect((await pixels(images[0].data)).at(2, 2)).toEqual([0, 0, 255, 255]);
    expect((await pixels(images[1].data)).at(2, 2).slice(0, 3)).toEqual([0, 128, 0]);
  });

  it('is painted the other way round with a Decode array of 1 0', async () => {
    const [mask] = await imagesOf(await pdfWith('0 g q 160 0 0 80 100 100 cm /Im Do Q', { decode: [1, 0] }));
    const picture = await pixels(mask.data);
    expect(picture.at(12, 2)).toEqual([0, 0, 0, 255]);
    expect(picture.at(2, 2)[3]).toBe(0);
  });

  it('is painted with the fill opacity', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    const { context } = doc;
    const mask = context.stream(Buffer.from(STENCIL_ROWS), {
      Type: PDFName.of('XObject'),
      Subtype: PDFName.of('Image'),
      Width: PDFNumber.of(16),
      Height: PDFNumber.of(8),
      BitsPerComponent: PDFNumber.of(1),
      ImageMask: PDFBool.True,
    });
    const state = context.obj({ Type: 'ExtGState', ca: 0.5 });
    page.node.set(PDFName.of('Resources'), context.obj({ XObject: context.obj({ Im: context.register(mask) }), ExtGState: context.obj({ G: state }) }));
    page.node.set(PDFName.of('Contents'), context.register(context.stream(Buffer.from('/G gs 0 g q 160 0 0 80 100 100 cm /Im Do Q', 'ascii'))));
    const [picture] = await imagesOf(Buffer.from(await doc.save()));
    expect((await pixels(picture.data)).at(2, 2)[3]).toBe(128);
  });
});

/** The images of a page whose operator list is `fnArray` and `argsArray`, with the fill colour red. */
async function imagesOfList(fnArray: number[], argsArray: unknown[][]) {
  const page = await readPageContent(
    OPS,
    {
      getViewport: () => ({ width: 400, height: 400, convertToViewportPoint: (x: number, y: number) => [x, 400 - y] as [number, number] }),
      commonObjs: { has: () => false, get: () => undefined },
      objs: { has: () => false, get: () => undefined },
      getOperatorList: async () => ({ fnArray: [OPS.setFillRGBColor, ...fnArray], argsArray: [['#ff0000'], ...argsArray] }),
    },
    { items: [], styles: {} },
    1,
    new FontTable(),
    { readOperators: true, imageExtractor: null, unmappedMark: '', colour: true }
  );
  return page.images;
}

describe('the operators pdf.js folds stencils into', () => {
  const mask = { data: 'mask_p0_1', width: 16, height: 8, count: 3 };

  it('places a repeated stencil at each of its positions', async () => {
    const positions = new Float32Array([10, 20, 110, 20, 210, 120]);
    const images = await imagesOfList([OPS.paintImageMaskXObjectRepeat], [[mask, 80, 0, 0, 40, positions]]);
    expect(images.map((image) => [Math.round(image.x), Math.round(image.y), Math.round(image.width), Math.round(image.height)])).toEqual([
      [10, 340, 80, 40],
      [110, 340, 80, 40],
      [210, 240, 80, 40],
    ]);
    expect(images.every((image) => image.pixelWidth === 16 && image.pixelHeight === 8)).toBe(true);
  });

  it('places each stencil of a group by its own matrix', async () => {
    const images = await imagesOfList([OPS.paintImageMaskXObjectGroup], [[[{ ...mask, transform: [64, 0, 0, 32, 5, 6] }, { ...mask, width: 8, height: 8, transform: [16, 0, 0, 16, 100, 200] }]]]);
    expect(images.map((image) => [Math.round(image.x), Math.round(image.y), Math.round(image.width), image.pixelWidth])).toEqual([
      [5, 362, 64, 16],
      [100, 184, 16, 8],
    ]);
  });

  it('draws a solid stencil as the filled square it paints, and a thin one as a rule', async () => {
    const page = await readPageContent(
      OPS,
      {
        getViewport: () => ({ width: 400, height: 400, convertToViewportPoint: (x: number, y: number) => [x, 400 - y] as [number, number] }),
        commonObjs: { has: () => false, get: () => undefined },
        objs: { has: () => false, get: () => undefined },
        getOperatorList: async () => ({
          fnArray: [OPS.setFillRGBColor, OPS.save, OPS.transform, OPS.paintSolidColorImageMask, OPS.restore, OPS.save, OPS.transform, OPS.paintSolidColorImageMask, OPS.restore],
          argsArray: [['#ff0000'], [], [30, 0, 0, 30, 50, 60], [], [], [], [0.5, 0, 0, 100, 200, 100], [], []],
        }),
      },
      { items: [], styles: {} },
      1,
      new FontTable(),
      { readOperators: true, imageExtractor: null, unmappedMark: '', colour: true }
    );
    expect(page.images).toHaveLength(0);
    const square = page.shapes?.find((shape) => shape.fill === 0xff0000);
    expect([square?.x0, square?.y0, square?.x1, square?.y1].map((v) => Math.round(v ?? NaN))).toEqual([50, 310, 80, 340]);
    expect(page.rules.some((rule) => rule.color === 0xff0000 && Math.abs(rule.y1 - rule.y0) > 90)).toBe(true);
  });

  it('leaves a stencil out when the fill is transparent or has no colour', async () => {
    expect(await imagesOfList([OPS.setFillTransparent, OPS.paintImageMaskXObject], [[], [mask]])).toHaveLength(0);
    expect(await imagesOfList([OPS.setFillColorN, OPS.paintImageMaskXObject], [['Shading', 'sh_1', null], [mask]])).toHaveLength(0);
  });
});

describe('the PNG of a stencil', () => {
  it('has the width of the stencil when it is not a multiple of eight, and the colour where the sample is 0', async () => {
    // 10 columns: the first row paints columns 0 to 3 (bits 0000 1111 11), the second paints all.
    const png = encodePdfStencilPng(10, 2, Uint8Array.from([0x0f, 0xc0, 0x00, 0x00]), 0x336699, 1, 72);
    const picture = await pixels(png as Buffer);
    expect([picture.width, picture.height]).toEqual([10, 2]);
    expect(picture.at(3, 0)).toEqual([0x33, 0x66, 0x99, 255]);
    expect(picture.at(4, 0)[3]).toBe(0);
    expect(picture.at(9, 1)).toEqual([0x33, 0x66, 0x99, 255]);
  });

  it('leaves open what the data does not reach, and refuses a size that is not one', async () => {
    const png = encodePdfStencilPng(8, 2, Uint8Array.from([0x00]), 0, 1, 72);
    const picture = await pixels(png as Buffer);
    expect(picture.at(0, 0)[3]).toBe(255);
    expect(picture.at(0, 1)[3]).toBe(0);
    expect(encodePdfStencilPng(0, 2, new Uint8Array(0), 0, 1, 72)).toBeNull();
  });
});
