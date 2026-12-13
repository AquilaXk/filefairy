import { PDFBool, PDFDocument, PDFName, PDFNumber, type PDFRef } from 'pdf-lib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';
import { planStencilTiles, type PaintBox } from '../src/lib/conversions/pdf-stencil-tiles';
import type { ImageSource } from '../src/lib/conversions/pdf-text-images';
import type { PdfContentImage } from '../src/lib/conversions/pdf-text-types';

/**
 * Stencil tiles that lie side by side on one lattice are one picture: the hatching of `govdocs1-002145` is 560 placements of a 16 by 16 tile
 * that the page cut to 256, and now one picture for each area of it.
 */

/** The 16 x 8 tile: rows 0, 1, 3, 5, 6 and 7 are open, rows 2 and 4 are painted. */
const TILE_ROWS = [0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const TILE_WIDTH = 16;
const TILE_HEIGHT = 8;

async function pdfWith(content: string, masks = 1): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const { context } = doc;
  const xobjects: Record<string, PDFRef> = {};
  for (let index = 1; index <= masks; index++) {
    // Each mask has its own bits so that two of them are two masks to the reader.
    const rows = Buffer.from(TILE_ROWS.map((byte, at) => (index === 2 && at === 0 ? 0x00 : byte)));
    const mask = context.stream(rows, {
      Type: PDFName.of('XObject'),
      Subtype: PDFName.of('Image'),
      Width: PDFNumber.of(TILE_WIDTH),
      Height: PDFNumber.of(TILE_HEIGHT),
      BitsPerComponent: PDFNumber.of(1),
      ImageMask: PDFBool.True,
    });
    xobjects[`Im${index}`] = context.register(mask);
  }
  page.node.set(PDFName.of('Resources'), context.obj({ XObject: context.obj(xobjects) }));
  page.node.set(PDFName.of('Contents'), context.register(context.stream(Buffer.from(content, 'ascii'))));
  return Buffer.from(await doc.save());
}

async function imagesOf(pdf: Buffer) {
  const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: true, colour: true });
  return extracted.content[0].images;
}

/** A tile of the page at cell (col, row) of the lattice whose top-left cell has its corner at page (100, 700) from the bottom. */
const tile = (col: number, row: number, mask = 1): string => `q ${TILE_WIDTH} 0 0 ${TILE_HEIGHT} ${100 + col * TILE_WIDTH} ${700 - (row + 1) * TILE_HEIGHT} cm /Im${mask} Do Q`;
const grid = (cols: number, rows: number, mask = 1): string => Array.from({ length: rows }, (_, row) => Array.from({ length: cols }, (_, col) => tile(col, row, mask)).join(' ')).join(' ');

async function alphaOf(file: Uint8Array | undefined) {
  const { data, info } = await sharp(Buffer.from(file as Uint8Array)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, at: (x: number, y: number): number => data[(y * info.width + x) * 4 + 3] };
}

describe('stencil tiles that lie side by side', () => {
  it('are one picture of the lattice they cover, drawn as the tiles are', async () => {
    const images = await imagesOf(await pdfWith(`1 0 0 rg ${grid(4, 3)}`));
    expect(images).toHaveLength(1);
    const [picture] = images;
    expect([picture.pixelWidth, picture.pixelHeight]).toEqual([4 * TILE_WIDTH, 3 * TILE_HEIGHT]);
    expect([picture.x, picture.y, picture.width, picture.height].map(Math.round)).toEqual([100, 100, 4 * TILE_WIDTH, 3 * TILE_HEIGHT]);
    const alpha = await alphaOf(picture.data);
    expect([alpha.width, alpha.height]).toEqual([64, 24]);
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 3; row++) {
        expect(alpha.at(col * 16 + 3, row * 8 + 4)).toBe(255);
        expect(alpha.at(col * 16 + 3, row * 8 + 1)).toBe(0);
      }
    }
  });

  it('are one picture even when a page places more than the 256 a page may have', async () => {
    const images = await imagesOf(await pdfWith(`0 g ${grid(20, 15)}`));
    expect(images).toHaveLength(1);
    expect([images[0].pixelWidth, images[0].pixelHeight]).toEqual([20 * TILE_WIDTH, 15 * TILE_HEIGHT]);
  });

  it('are two pictures where a shape is painted after the first tiles and under the later ones', async () => {
    const content = `0 g ${grid(2, 1)} 0 0 1 rg 132 692 16 8 re f 0 g ${tile(2, 0)} ${tile(3, 0)}`;
    const images = await imagesOf(await pdfWith(content));
    // The square is painted after the first two tiles and under the third, which comes over it: it cannot be in the picture of the first two.
    expect(images.map((image) => image.pixelWidth)).toEqual([2 * TILE_WIDTH, 2 * TILE_WIDTH]);
    expect(images.map((image) => image.x)).toEqual([100, 132]);
  });

  it('are separate pictures when their areas do not touch', async () => {
    const images = await imagesOf(await pdfWith(`0 g ${grid(3, 2)} ${tile(10, 0)} ${tile(11, 0)}`));
    expect(images.map((image) => [image.pixelWidth, image.pixelHeight])).toEqual([
      [3 * TILE_WIDTH, 2 * TILE_HEIGHT],
      [2 * TILE_WIDTH, TILE_HEIGHT],
    ]);
  });

  it('are separate pictures for two masks and for two colours', async () => {
    const twoMasks = await imagesOf(await pdfWith(`0 g ${tile(0, 0, 1)} ${tile(1, 0, 1)} ${tile(2, 0, 2)} ${tile(3, 0, 2)}`, 2));
    expect(twoMasks.map((image) => image.pixelWidth)).toEqual([2 * TILE_WIDTH, 2 * TILE_WIDTH]);
    const twoColours = await imagesOf(await pdfWith(`0 g ${tile(0, 0)} ${tile(1, 0)} 1 0 0 rg ${tile(2, 0)} ${tile(3, 0)}`));
    expect(twoColours.map((image) => image.pixelWidth)).toEqual([2 * TILE_WIDTH, 2 * TILE_WIDTH]);
  });

  it('are one picture for each area of a pattern that starts at its own corner', async () => {
    const shifted = (col: number): string => `q ${TILE_WIDTH} 0 0 ${TILE_HEIGHT} ${300 + col * TILE_WIDTH} ${700 - TILE_HEIGHT - 3} cm /Im1 Do Q`;
    const images = await imagesOf(await pdfWith(`0 g ${tile(0, 0)} ${tile(1, 0)} ${shifted(0)} ${shifted(1)}`));
    expect(images).toHaveLength(2);
  });

  it('leave a single tile and a tile that is no neighbour as they are', async () => {
    const images = await imagesOf(await pdfWith(`0 g ${tile(0, 0)} ${tile(5, 5)}`));
    expect(images).toHaveLength(2);
    expect(images.every((image) => image.pixelWidth === TILE_WIDTH)).toBe(true);
  });

  it('keep what a clip cut from a tile at the edge of the area', async () => {
    const content = `0 g ${tile(0, 0)} q 116 692 8 8 re W n ${tile(1, 0)} Q`;
    const [picture] = await imagesOf(await pdfWith(content));
    const alpha = await alphaOf(picture.data);
    expect(picture.pixelWidth).toBe(2 * TILE_WIDTH);
    expect(alpha.at(3, 4)).toBe(255);
    expect(alpha.at(16 + 3, 4)).toBe(255);
    expect(alpha.at(16 + 10, 4)).toBe(0);
  });
});

describe('the plan of stencil tiles', () => {
  const stencil = { rgb: 0, alpha: 1 };
  const placement = (x: number, y: number, z: number): [PdfContentImage, ImageSource] => [
    { x, y, width: 10, height: 10, pixelWidth: 4, pixelHeight: 4, z },
    { objId: 'mask', stencil, square: true },
  ];
  const plan = (placements: [PdfContentImage, ImageSource][], paints: PaintBox[] = []) => planStencilTiles(placements.map((entry) => entry[0]), placements.map((entry) => entry[1]), paints);

  it('puts the tiles of a row in one group at the place of the first', () => {
    const [group] = plan([placement(0, 0, 4), placement(10, 0, 8), placement(20, 0, 12)]);
    expect(group.tiles.map((entry) => [entry.col, entry.row])).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
    ]);
    expect([group.image.x, group.image.width, group.image.z]).toEqual([0, 30, 4]);
  });

  it('cuts a run where a rule is painted over a later tile', () => {
    const rule: PaintBox = { x0: 12, y0: 4, x1: 18, y1: 6, order: 6 };
    const groups = plan([placement(0, 0, 4), placement(10, 0, 8), placement(20, 0, 12)], [rule]);
    // The rule lies over the second tile, which was painted after it: the first tile alone stays as it is, the other two are a group.
    expect(groups).toHaveLength(1);
    expect(groups[0].tiles.map((entry) => entry.index)).toEqual([1, 2]);
  });

  it('keeps a run whole when what is painted between the tiles lies elsewhere', () => {
    const elsewhere: PaintBox = { x0: 100, y0: 100, x1: 110, y1: 110, order: 6 };
    expect(plan([placement(0, 0, 4), placement(10, 0, 8), placement(20, 0, 12)], [elsewhere])[0].tiles).toHaveLength(3);
  });

  it('leaves a tile that is not square to the page, and a group that would be mostly empty', () => {
    const turned = placement(10, 0, 8);
    turned[1].square = false;
    expect(plan([placement(0, 0, 4), turned])).toEqual([]);
    const diagonal = Array.from({ length: 12 }, (_, at) => placement(at * 10, at * 10, 4 * (at + 1)));
    // Corners touch, so the run is one lattice of 12 by 12 cells for 12 tiles: too empty to be one picture.
    expect(plan(diagonal)).toEqual([]);
  });

  it('orders placements without a paint order by their place in the list', () => {
    const placements = [placement(0, 0, 0), placement(10, 0, 0)].map(([image, source]): [PdfContentImage, ImageSource] => [{ ...image, z: undefined }, source]);
    expect(plan(placements)).toHaveLength(1);
  });
});
