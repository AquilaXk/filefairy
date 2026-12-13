import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { Block, ImageBlock } from '../src/lib/conversions/document-model/model';
import { readPdfDocument } from '../src/lib/conversions/pdf-text-document';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';

/**
 * A picture that a PDF page draws under a clip shows only what the clip lets through (a photograph set in the window of a frame).
 * The extraction keeps the shares the clip cut away, so a writer shows the same part.
 */

/** A 600 x 800 page that draws the 2 x 2 picture `/Im` as the content stream says. */
async function pdfDrawing(content: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const { context } = doc;
  const picture = context.stream(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]), {
    Type: PDFName.of('XObject'),
    Subtype: PDFName.of('Image'),
    Width: PDFNumber.of(2),
    Height: PDFNumber.of(2),
    BitsPerComponent: PDFNumber.of(8),
    ColorSpace: PDFName.of('DeviceRGB'),
  });
  page.node.set(PDFName.of('Resources'), context.obj({ XObject: context.obj({ Im: context.register(picture) }) }));
  page.node.set(PDFName.of('Contents'), context.register(context.stream(Buffer.from(content, 'ascii'))));
  return Buffer.from(await doc.save());
}

async function imagesOf(pdf: Buffer) {
  const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: true, colour: true });
  return extracted.content[0].images;
}

describe('the extent a clip leaves of a picture', () => {
  it('is the shares cut away at each edge, with the whole picture as its box', async () => {
    // The picture is 400 x 300 at (50, 50) from the bottom left; the clip keeps (100, 100) to (300, 250).
    const [image] = await imagesOf(await pdfDrawing('q 100 100 200 150 re W n q 400 0 0 300 50 50 cm /Im Do Q Q'));
    expect(image.width).toBeCloseTo(400, 1);
    expect(image.height).toBeCloseTo(300, 1);
    expect(image.crop?.left).toBeCloseTo(50 / 400, 3);
    expect(image.crop?.right).toBeCloseTo(150 / 400, 3);
    expect(image.crop?.top).toBeCloseTo(100 / 300, 3);
    expect(image.crop?.bottom).toBeCloseTo(50 / 300, 3);
  });

  it('is nothing for a picture the clip does not touch, or one shown without a clip', async () => {
    const [inside] = await imagesOf(await pdfDrawing('q 0 0 600 800 re W n q 400 0 0 300 50 50 cm /Im Do Q Q'));
    expect(inside.crop).toBeUndefined();
    const [free] = await imagesOf(await pdfDrawing('q 400 0 0 300 50 50 cm /Im Do Q'));
    expect(free.crop).toBeUndefined();
  });

  it('is nothing for a picture that is turned, which has no rectangle to cut', async () => {
    const [turned] = await imagesOf(await pdfDrawing('q 100 100 200 150 re W n q 0 300 -400 0 450 50 cm /Im Do Q Q'));
    expect(turned.crop).toBeUndefined();
  });
});

describe('a picture the page shows mirrored', () => {
  it('is marked, and its crop is as the page showed it', async () => {
    // The matrix flips the picture upside down: its first row is at the bottom of the page.
    const [flipped] = await imagesOf(await pdfDrawing('q 100 100 200 150 re W n q 400 0 0 -300 50 350 cm /Im Do Q Q'));
    expect(flipped.flipV).toBe(true);
    expect(flipped.flipH).toBeUndefined();
    expect(flipped.crop?.left).toBeCloseTo(50 / 400, 3);
    expect(flipped.crop?.top).toBeCloseTo(100 / 300, 3);
    const [both] = await imagesOf(await pdfDrawing('q -400 0 0 -300 450 350 cm /Im Do Q'));
    expect(both.flipH).toBe(true);
    expect(both.flipV).toBe(true);
    const [upright] = await imagesOf(await pdfDrawing('q 400 0 0 300 50 50 cm /Im Do Q'));
    expect(upright.flipH).toBeUndefined();
    expect(upright.flipV).toBeUndefined();
  });
});

describe('a page that keeps its places', () => {
  it('gives the picture its paint order among the shapes and the shares the clip cut away', async () => {
    const pdf = await pdfDrawing('0.9 0.9 0.9 rg 40 40 420 320 re f q 100 100 200 150 re W n q 400 0 0 300 50 50 cm /Im Do Q Q 0 0 0 RG 2 w 100 100 200 150 re S');
    const { extracted } = await readPdfDocument(pdf, { images: true, colour: true, pages: true });
    const blocks: Block[] = extracted.model.sections.flatMap((section) => section.blocks);
    const picture = blocks.find((block): block is ImageBlock => block.type === 'image');
    expect(picture?.position).toBeDefined();
    expect(picture?.z).toBeTypeOf('number');
    expect(picture?.crop?.left).toBeCloseTo(0.125, 3);
    const host = blocks.find((block) => (block.type === 'paragraph' || block.type === 'heading') && (block.shapes?.length ?? 0) > 0);
    const shapes = host && (host.type === 'paragraph' || host.type === 'heading') ? (host.shapes ?? []) : [];
    const below = shapes.filter((shape) => (shape.z ?? 0) < picture!.z!);
    const above = shapes.filter((shape) => (shape.z ?? 0) > picture!.z!);
    // The grey fill was painted before the picture, the outline after it.
    expect(below.length).toBeGreaterThan(0);
    expect(above.length).toBeGreaterThan(0);
  });
});
