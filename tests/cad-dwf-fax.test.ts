import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions';
import { imageToPng } from '../src/lib/conversions/cad-dwf-images';
import { readDwfDocument } from '../src/lib/conversions/cad-dwf-reader';
import type { NormalizedImage } from '../src/lib/conversions/vendor/ezdwf/normalized';
import { requireRealworldSample } from './helpers/realworld-sample';

/*
 * Entry 530: the CCITT Group 4 pictures of a DWF sheet are decoded and drawn. The two drawings are pinned in bench/realworld/manifest.json (urban plans of
 * AutoCAD, three Group 4X pictures: a 4,957 x 4,956 scan and a 439 x 277 stamp in the first, a 5,274 x 7,874 scan in the second). The number of black
 * pixels of each is what libtiff counts in the TIFF behind the picture (tests/ezdwf-raster.test.ts compares the bits themselves).
 */
const TIMEOUT_MS = 180_000;
const PLAN = 'benign-documents-1605-3-plan-namene-model.dwf';
const SHEET_WITH_TWO = 'benign-documents-1588-3-namena-model.dwf';
const GRAY = 118;

async function faxPictures(ctx: Parameters<typeof requireRealworldSample>[0], id: string): Promise<NormalizedImage[]> {
  const { bytes } = await requireRealworldSample(ctx, id);
  const document = await readDwfDocument(bytes, id);
  return document.sheets.flatMap((sheet) => sheet.entities.flatMap((entity) => (entity.geometry.kind === 'image' && entity.geometry.image.format === 'group4x_mapped' ? [entity.geometry.image] : [])));
}

/** The pixels of a PNG as RGBA, and how many are the opaque gray of the colour map. */
async function grayPixels(png: Buffer): Promise<{ width: number; height: number; gray: number; opaque: number }> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let gray = 0;
  let opaque = 0;
  for (let at = 0; at < data.length; at += 4) {
    if (data[at + 3] === 255) opaque += 1;
    if (data[at] === GRAY && data[at + 1] === GRAY && data[at + 2] === GRAY && data[at + 3] === 255) gray += 1;
  }
  return { width: info.width, height: info.height, gray, opaque };
}

describe('the Group 4X pictures of a drawing', () => {
  it('imageToPng gives a PNG of the size of the picture with the two colours of its map, white clear and the ink gray', async (ctx) => {
    const pictures = await faxPictures(ctx, SHEET_WITH_TWO);
    const stamp = pictures.find((picture) => picture.columns === 439);
    if (stamp === undefined) throw new Error('no stamp');
    expect(stamp.colorMap).toEqual([[255, 255, 255, 0], [118, 118, 118, 255]]);
    const png = await imageToPng(stamp);
    expect(png).not.toBeNull();
    expect(await grayPixels(png as Buffer)).toEqual({ width: 439, height: 277, gray: 31_184, opaque: 31_184 });
  }, TIMEOUT_MS);

  it('draws the 5,274 x 7,874 scan with every black pixel libtiff counts', async (ctx) => {
    const [scan] = await faxPictures(ctx, PLAN);
    const png = await imageToPng(scan);
    expect(await grayPixels(png as Buffer)).toEqual({ width: 5274, height: 7874, gray: 2_308_910, opaque: 2_308_910 });
  }, TIMEOUT_MS);

  it('SVG: the picture is placed by its corners, with no warning that it is left out', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, PLAN);
    const result = await convertFile(bytes, 'dwf', 'svg', {}, 'plan.dwf');
    const svg = result.buffer.toString('utf-8');
    const pictures = [...svg.matchAll(/<image x="([-\d.]+)" y="([-\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]*href="data:image\/png;base64,([^"]+)"/g)];
    // The sheet has a PNG picture and the fax one; the fax one is the tall one.
    expect(pictures.length).toBe(2);
    const image = pictures.find((candidate) => Number(candidate[4]) > 400);
    if (image === undefined) throw new Error('no fax picture in the SVG');
    const [width, height] = [Number(image[3]), Number(image[4])];
    // The corners (52.2865, 52.24) and (387.122, 552.1755) of the record are 334.8355 x 499.9355 paper units: the aspect of 5,274 x 7,874 pixels.
    expect(width / height).toBeCloseTo(5274 / 7874, 3);
    expect((await sharp(Buffer.from(image[5], 'base64')).metadata()).width).toBe(5274);
    expect(JSON.stringify(result.metadata?.warnings ?? [])).not.toContain('not drawn');
    expect(JSON.stringify(result.metadata?.warnings ?? [])).not.toContain('could not be decoded');
  }, TIMEOUT_MS);

  it('PDF: the page holds a picture of 5,274 x 7,874 pixels', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, PLAN);
    const result = await convertFile(bytes, 'dwf', 'pdf', {}, 'plan.dwf');
    const pdf = await PDFDocument.load(result.buffer);
    const sizes: string[] = [];
    for (const [, object] of pdf.context.enumerateIndirectObjects()) {
      const dict = object instanceof PDFRawStream ? object.dict : object instanceof PDFDict ? object : null;
      if (dict?.get(PDFName.of('Subtype')) === PDFName.of('Image')) {
        const [w, h] = [dict.get(PDFName.of('Width')), dict.get(PDFName.of('Height'))];
        if (w instanceof PDFNumber && h instanceof PDFNumber) sizes.push(`${w.asNumber()}x${h.asNumber()}`);
      }
    }
    // The two pictures of the sheet, each with the object that holds its transparency.
    expect(sizes.sort()).toEqual(['5274x7874', '5274x7874', '689x1157', '689x1157']);
  }, TIMEOUT_MS);

  it('PNG: the raster of the sheet holds the ink of the picture inside its corners', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, PLAN);
    const result = await convertFile(bytes, 'dwf', 'png', {}, 'plan.dwf');
    const { data, info } = await sharp(result.buffer).flatten({ background: '#ffffff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    let ink = 0;
    for (const value of data) if (value < 200) ink += 1;
    expect(info.width).toBeGreaterThan(1000);
    // The scan covers a fifth of the pixels with ink on a drawing whose vector layers hold much less.
    expect(ink / data.length).toBeGreaterThan(0.02);
  }, TIMEOUT_MS);

  it('DXF: still no place for a picture, and it says so', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, PLAN);
    const result = await convertFile(bytes, 'dwf', 'dxf', {}, 'plan.dwf');
    expect(result.metadata?.warnings).toEqual(['A picture of the sheet has no place in a DXF and is left out.']);
  }, TIMEOUT_MS);
});
