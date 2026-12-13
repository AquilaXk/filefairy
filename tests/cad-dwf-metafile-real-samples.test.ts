import JSZip from 'jszip';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { cgmBinaryAsClearText, cgmBinaryElements, cgmBinaryName, cgmBinaryPoints, cgmBinaryString } from './helpers/cgm-binary-oracle';
import { differingShare, MAX_DIFFERING_SHARE, officeSuitePicture, pdfPagePicture } from './helpers/metafile-fidelity';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipWithoutTools } from './helpers/strict-skip';

/**
 * Entry 524: a DWF drawing is written as WMF and as binary CGM from the page of the PDF the reader's sheet is drawn as, the route of the DXF and DWG
 * drawings of entries 466 and 468. Each drawing is pinned in bench/realworld/manifest.json. The WMF is walked by its records, the CGM by an independent
 * reader of the binary encoding (helpers/cgm-binary-oracle.ts), and the office suite redraws each and is compared with Poppler's picture of the PDF.
 */

const toolsMissing = skipWithoutTools('soffice', 'pdftoppm', 'pdftocairo');
const CONVERSION_TIMEOUT_MS = 300_000;
const WMF_PLACEABLE_KEY = 0x9ac6cdd7;
const WMF_PLACEABLE_HEADER_BYTES = 22;
const WMF_HEADER_BYTES = 18;
const META_STRETCHDIB = 0x0f43;
const META_POLYLINE = 0x0325;
const META_POLYGON = 0x0324;
const META_POLYPOLYGON = 0x0538;
const SLIDE_CM = { width: 28, height: 15.75 };
const FIT_BOX_CM = { width: 28, height: 21 };
const COMPARISON = { blurSigma: 1, inkLevel: 250 };

// The ids, one string each, so that `npm run prefetch:test-samples` fetches them before the run. The third holds one shaded picture, which the WMF writer
// writes as bitmap records (entry 459) and the CGM writer as a cell array, so the vector-only checks are for the other two.
const DRAWINGS = ['aspose-cad-for-layers-test.dwf', 'benign-documents-048-134.dwf', 'benign-documents-2003-002-08-000.dwf'];
const WITH_PICTURE = 'benign-documents-2003-002-08-000.dwf';
/** The drawing with the picture is hatched at 0.2 mm and holds a shaded image: the office suite's redraw of its WMF differs from Poppler's page on 12.5% of the ink (measured), the others on under 10%. */
const WITH_PICTURE_MAX_SHARE = 0.15;

function recordFunctions(wmf: Buffer): number[] {
  expect(wmf.readUInt32LE(0)).toBe(WMF_PLACEABLE_KEY);
  const functions: number[] = [];
  for (let at = WMF_PLACEABLE_HEADER_BYTES + WMF_HEADER_BYTES; at + 6 <= wmf.length; at += wmf.readUInt32LE(at) * 2) {
    functions.push(wmf.readUInt16LE(at + 4));
    if (wmf.readUInt32LE(at) === 0) break;
  }
  return functions;
}

function pictureOnSlide(vdc: { width: number; height: number }): { fitted: { width: number; height: number }; shown: { width: number; height: number } } {
  const aspect = vdc.width / vdc.height;
  const fitted = aspect >= FIT_BOX_CM.width / FIT_BOX_CM.height ? { width: FIT_BOX_CM.width, height: FIT_BOX_CM.width / aspect } : { width: FIT_BOX_CM.height * aspect, height: FIT_BOX_CM.height };
  return { fitted, shown: { width: Math.min(fitted.width, SLIDE_CM.width), height: Math.min(fitted.height, SLIDE_CM.height) } };
}

async function topLeft(picture: Buffer, fraction: { x: number; y: number }): Promise<Buffer> {
  const { width = 1, height = 1 } = await sharp(picture).metadata();
  return sharp(picture)
    .extract({ left: 0, top: 0, width: Math.max(1, Math.round(fraction.x * width)), height: Math.max(1, Math.round(fraction.y * height)) })
    .png()
    .toBuffer();
}

describe.skipIf(toolsMissing)('DWF drawings written as WMF from the page of their PDF (entry 524)', () => {
  for (const id of DRAWINGS) {
    it(`${id}: vector records only, drawn by the office suite as Poppler draws the PDF`, async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, id);
      const pdf = (await dispatchConversion(bytes, 'dwf', 'pdf', {}, id)).buffer;
      const result = await dispatchConversion(bytes, 'dwf', 'wmf', {}, id);
      expect(result.filename).toBe(`${id.replace(/\.[^.]+$/, '')}.wmf`);
      const functions = recordFunctions(result.buffer);
      expect(functions.filter((fn) => fn === META_POLYLINE || fn === META_POLYGON || fn === META_POLYPOLYGON).length).toBeGreaterThan(0);
      const bitmaps = functions.filter((fn) => fn === META_STRETCHDIB).length;
      if (id === WITH_PICTURE) expect(bitmaps).toBeGreaterThan(0);
      else expect(bitmaps).toBe(0);
      const office = officeSuitePicture(result.buffer, 'wmf');
      expect(office, 'the office suite reads the file').toBeDefined();
      expect(await differingShare(pdfPagePicture(pdf, 1), office as Buffer, { cutToDrawing: true })).toBeLessThanOrEqual(id === WITH_PICTURE ? WITH_PICTURE_MAX_SHARE : MAX_DIFFERING_SHARE);
    }, CONVERSION_TIMEOUT_MS);
  }
});

describe.skipIf(toolsMissing)('DWF drawings written as CGM from the page of their PDF (entry 524)', () => {
  for (const id of DRAWINGS) {
    it(`${id}: one picture of vector elements, drawn by the office suite as Poppler draws the PDF`, async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, id);
      const pdf = (await dispatchConversion(bytes, 'dwf', 'pdf', {}, id)).buffer;
      const result = await dispatchConversion(bytes, 'dwf', 'cgm', {}, id);
      expect(result.filename).toBe(`${id.replace(/\.[^.]+$/, '')}.cgm`);
      const elements = cgmBinaryElements(result.buffer);
      const names = elements.map(cgmBinaryName);
      expect(elements[0]).toMatchObject({ elementClass: 0, id: 1 });
      expect(elements.at(-1)).toMatchObject({ elementClass: 0, id: 2 });
      expect(cgmBinaryString(elements[0].parameters)).toBe('drawing');
      expect(names.filter((name) => name === 'BEGPIC')).toHaveLength(1);
      expect(names.filter((name) => name === 'POLYLINE' || name === 'POLYGON' || name === 'POLYGONSET').length).toBeGreaterThan(0);
      expect(cgmBinaryAsClearText(result.buffer)).toContain('ENDMF;');
      const [from, to] = cgmBinaryPoints((elements.find((element) => cgmBinaryName(element) === 'VDCEXT') as (typeof elements)[number]).parameters);
      const office = officeSuitePicture(result.buffer, 'cgm');
      expect(office, 'the office suite reads the file').toBeDefined();
      const { fitted, shown } = pictureOnSlide({ width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) });
      const redraw = await topLeft(office as Buffer, { x: shown.width / SLIDE_CM.width, y: shown.height / SLIDE_CM.height });
      const reference = await topLeft(pdfPagePicture(pdf, 1), { x: shown.width / fitted.width, y: shown.height / fitted.height });
      expect(await differingShare(reference, redraw, COMPARISON)).toBeLessThanOrEqual(MAX_DIFFERING_SHARE);
    }, CONVERSION_TIMEOUT_MS);
  }
});

describe.skipIf(toolsMissing)('allLayouts for the page route of WMF and CGM (entry 524)', () => {
  for (const target of ['wmf', 'cgm']) {
    it(`${target}: the first sheet by default, a ZIP of one picture for each page of the PDF with allLayouts`, async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, 'aspose-cad-for-layers-test.dwf');
      const first = await dispatchConversion(bytes, 'dwf', target, {}, 'layers.dwf');
      expect(first.filename).toBe(`layers.${target}`);
      const all = await dispatchConversion(bytes, 'dwf', target, { allLayouts: true }, 'layers.dwf');
      expect(all.mimeType).toBe('application/zip');
      const zip = await JSZip.loadAsync(all.buffer);
      expect(Object.keys(zip.files).sort()).toEqual([`layers-p001.${target}`, `layers-p002.${target}`, `layers-p003.${target}`]);
    }, CONVERSION_TIMEOUT_MS);
  }
});
