import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { readDxf } from './helpers/dxf-reader';
import { differingShare, MAX_DIFFERING_SHARE, officeSuitePicture, pdfPagePicture } from './helpers/metafile-fidelity';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipWithoutTools } from './helpers/strict-skip';

/**
 * Real pages whose drawing sits under a clip that is not one convex polygon (policy 473). The in-process writers refused them
 * for it (a curved clip, a nested clip of a concave outline), and the EMF and WMF writers drew the refused parts as a picture of the
 * page. Each id is in bench/realworld/manifest.json or its regression manifest; the page of its PDF is written as DXF, EMF and
 * WMF, and the EMF and WMF are drawn again by the office suite and compared with Poppler's picture of the PDF page.
 */

const toolsMissing = skipWithoutTools('soffice', 'pdftoppm', 'pdftocairo', 'qpdf');
const CONVERSION_TIMEOUT_MS = 600_000;
const EMR_STRETCHDIBITS = 81;
const META_STRETCHDIB = 0x0f43;
const WMF_PLACEABLE_KEY = 0x9ac6cdd7;
const WMF_PLACEABLE_HEADER_BYTES = 22;
const WMF_HEADER_BYTES = 18;

interface PageCase {
  /** Id in a corpus manifest. */
  id: string;
  extension: 'ai' | 'pdf';
  page: number;
  /** The clip that the page was refused for. */
  clip: string;
  /** The page in points, which a DXF of a PDF is written in (entry 99), and the fewest entities its drawing holds (read 27, 2,478 and 2,175). */
  pagePoints: { width: number; height: number };
  minEntities: number;
  /** The bitmap records the page still needs: strokes under a non-uniform scale, which a metafile pen cannot draw, are a picture of the page. */
  pictures: number;
}

const CASES: readonly PageCase[] = [
  { id: 'asf-apachecon2020.ai', extension: 'ai', page: 1, clip: 'a circle, over a square of paint', pagePoints: { width: 1200, height: 1200 }, minEntities: 20, pictures: 0 },
  { id: 'govdocs1-002145.pdf', extension: 'pdf', page: 4, clip: 'the plot areas of three charts, each under two clips', pagePoints: { width: 612, height: 792 }, minEntities: 2000, pictures: 2 },
  { id: 'pdf-pypdf-geotopo.pdf', extension: 'pdf', page: 33, clip: 'the hatching of two circles, cut at the circle', pagePoints: { width: 595.28, height: 841.89 }, minEntities: 2000, pictures: 0 },
  // Clips of rectangles that abut (policy 475): the cells of a table drawn as four bars that share their edges, and a chart frame.
  { id: 'govdocs1-000166.pdf', extension: 'pdf', page: 2, clip: 'the cells of a table, four rectangles of one clip that share edges', pagePoints: { width: 612, height: 792 }, minEntities: 2000, pictures: 0 },
  { id: 'gd-070040.pdf', extension: 'pdf', page: 39, clip: 'the frame of a chart, rectangles of one clip that share edges', pagePoints: { width: 612, height: 792 }, minEntities: 2000, pictures: 0 },
  // 153 clips, two of them of 537 edges: 9.6 million edge tests before the clip edges were indexed by their y, 1.5 million after (policy 475).
  { id: 'gd-649126.pdf', extension: 'pdf', page: 1, clip: 'a map and a table under 153 clips', pagePoints: { width: 612, height: 792 }, minEntities: 3500, pictures: 0 },
];

/** The number of bitmap records of an EMF or WMF file, found by walking its records. */
function bitmapRecords(metafile: Buffer, target: 'emf' | 'wmf'): number {
  let count = 0;
  if (target === 'emf') {
    for (let at = 0; at + 8 <= metafile.length; at += metafile.readUInt32LE(at + 4)) if (metafile.readUInt32LE(at) === EMR_STRETCHDIBITS) count++;
    return count;
  }
  let at = (metafile.readUInt32LE(0) === WMF_PLACEABLE_KEY ? WMF_PLACEABLE_HEADER_BYTES : 0) + WMF_HEADER_BYTES;
  for (; at + 6 <= metafile.length; at += metafile.readUInt32LE(at) * 2) if (metafile.readUInt16LE(at + 4) === META_STRETCHDIB) count++;
  return count;
}

async function onlyPage(output: Buffer): Promise<Buffer> {
  if (output.subarray(0, 2).toString('latin1') !== 'PK') return output;
  const archive = await JSZip.loadAsync(output);
  return Buffer.from(await archive.files[Object.keys(archive.files).sort()[0]].async('uint8array'));
}

describe.skipIf(toolsMissing)('real pages under a clip that is not one convex polygon', () => {
  for (const sample of CASES) {
    it(
      `${sample.id} page ${sample.page} (${sample.clip}) is written as EMF and WMF with ${sample.pictures} pictures, and the office suite draws what Poppler draws`,
      async (ctx) => {
        const { bytes } = await requireRealworldSample(ctx, sample.id);
        const pdf = sample.extension === 'pdf' ? bytes : (await dispatchConversion(bytes, sample.extension, 'pdf', {}, sample.id)).buffer;
        const reference = pdfPagePicture(pdf, sample.page);
        for (const target of ['emf', 'wmf'] as const) {
          const metafile = await onlyPage((await dispatchConversion(pdf, 'pdf', target, { pages: String(sample.page) }, sample.id)).buffer);
          expect(bitmapRecords(metafile, target), `${target} bitmap records`).toBe(sample.pictures);
          const redrawn = officeSuitePicture(metafile, target);
          expect(redrawn, `the office suite reads the ${target}`).toBeDefined();
          expect(await differingShare(reference, redrawn as Buffer, { cutToDrawing: true }), target).toBeLessThanOrEqual(MAX_DIFFERING_SHARE);
        }
      },
      CONVERSION_TIMEOUT_MS
    );

    it(
      `${sample.id} page ${sample.page} is written as DXF with lines inside the page`,
      async (ctx) => {
        const { bytes } = await requireRealworldSample(ctx, sample.id);
        const pdf = sample.extension === 'pdf' ? bytes : (await dispatchConversion(bytes, sample.extension, 'pdf', {}, sample.id)).buffer;
        const dxf = readDxf((await onlyPage((await dispatchConversion(pdf, 'pdf', 'dxf', { pages: String(sample.page) }, sample.id)).buffer)).toString('utf-8'));
        expect(dxf.entities.length).toBeGreaterThanOrEqual(sample.minEntities);
        const points = dxf.entities.flatMap((entity) => entity.points);
        expect(points.every((p) => p.x >= 0 && p.x <= sample.pagePoints.width && p.y >= 0 && p.y <= sample.pagePoints.height), 'every point is on the page').toBe(true);
      },
      CONVERSION_TIMEOUT_MS
    );
  }

  it(
    'gd-070040.pdf page 39 EMF preserves all four black outer-box border rectangles at 1/16 px logical precision',
    async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, 'gd-070040.pdf');
      const emf = await onlyPage((await dispatchConversion(bytes, 'pdf', 'emf', { pages: '39' }, 'gd-070040.pdf')).buffer);
      // Walk EMR_CREATEBRUSHINDIRECT (39) and EMR_POLYGON16 (86) to confirm all four outer-box borders are solid black at 10 logical units (0.625 CSS px, matching the PDF 0.48 pt fill).
      let brushRgb = -1;
      const blackBars: Array<{ w: number; h: number }> = [];
      for (let at = 0; at + 8 <= emf.length; at += emf.readUInt32LE(at + 4)) {
        const type = emf.readUInt32LE(at);
        if (type === 39) brushRgb = emf.readUInt32LE(at + 16);
        if (type === 86 && brushRgb === 0 && emf.readUInt32LE(at + 24) === 4) {
          let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
          for (let k = 0; k < 4; k++) {
            const x = emf.readInt16LE(at + 28 + k * 4);
            const y = emf.readInt16LE(at + 30 + k * 4);
            x0 = Math.min(x0, x);
            y0 = Math.min(y0, y);
            x1 = Math.max(x1, x);
            y1 = Math.max(y1, y);
          }
          if (x1 - x0 > 5000 || y1 - y0 > 4000) blackBars.push({ w: x1 - x0, h: y1 - y0 });
        }
      }
      // Top bar (~9226 x 10), bottom bar (~9216 x 10), left bar (10 x ~5799), right bar (10 x ~5799).
      expect(blackBars.filter((b) => b.w > 9000 && b.h === 10)).toHaveLength(2);
      expect(blackBars.filter((b) => b.h > 5000 && b.w === 10)).toHaveLength(2);
    },
    CONVERSION_TIMEOUT_MS
  );

  it(
    'gd-070040.pdf page 39 WMF preserves all four black outer-box border rectangles at refined logical precision below 1440 units/inch',
    async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, 'gd-070040.pdf');
      const wmf = await onlyPage((await dispatchConversion(bytes, 'pdf', 'wmf', { pages: '39' }, 'gd-070040.pdf')).buffer);
      expect(wmf.readUInt32LE(0)).toBe(WMF_PLACEABLE_KEY);
      const inch = wmf.readUInt16LE(14);
      expect(inch).toBe(1344);
      expect(inch).toBeLessThan(1440);
      expect(wmf.readInt16LE(10) / inch).toBeCloseTo(8.5, 4);
      expect(wmf.readInt16LE(12) / inch).toBeCloseTo(11, 4);
      // Walk META_CREATEBRUSHINDIRECT (0x02fc) and META_POLYGON (0x0324) to confirm neither vertical border collapses to width 0.
      let brushRgb = -1;
      const blackBars: Array<{ w: number; h: number }> = [];
      for (let at = WMF_PLACEABLE_HEADER_BYTES + WMF_HEADER_BYTES; at + 6 <= wmf.length; at += wmf.readUInt32LE(at) * 2) {
        const fn = wmf.readUInt16LE(at + 4);
        if (fn === 0x02fc) brushRgb = wmf.readUInt32LE(at + 8);
        if (fn === 0x0324 && brushRgb === 0 && wmf.readInt16LE(at + 6) === 4) {
          let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
          for (let k = 0; k < 4; k++) {
            const x = wmf.readInt16LE(at + 8 + k * 4);
            const y = wmf.readInt16LE(at + 10 + k * 4);
            x0 = Math.min(x0, x);
            y0 = Math.min(y0, y);
            x1 = Math.max(x1, x);
            y1 = Math.max(y1, y);
          }
          if (x1 - x0 > 5000 || y1 - y0 > 4000) blackBars.push({ w: x1 - x0, h: y1 - y0 });
        }
      }
      expect(blackBars.filter((b) => b.w > 7500 && b.h >= 8 && b.h <= 10)).toHaveLength(2);
      expect(blackBars.filter((b) => b.h > 4500 && b.w >= 8 && b.w <= 10)).toHaveLength(2);
    },
    CONVERSION_TIMEOUT_MS
  );
});
