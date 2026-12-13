import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { differingShare, MAX_DIFFERING_SHARE, officeSuitePicture, pdfPagePicture } from './helpers/metafile-fidelity';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipWithoutTools } from './helpers/strict-skip';

/**
 * Real pages whose drawing holds a linear or radial gradient (policy 478). The EMF and WMF writers cut each of those out of the page as
 * a bitmap record before; they write the gradient as stepped polygons now, so the page keeps its text and shapes as records and only
 * what the reader still refuses (a picture, a dash, a stop that is not opaque) is a bitmap. Each id is in bench/realworld/manifest.json;
 * the page is written as EMF and WMF, and both are drawn again by the office suite and compared with Poppler's picture of the page.
 */

const toolsMissing = skipWithoutTools('soffice', 'pdftoppm', 'pdftocairo', 'qpdf');
const CONVERSION_TIMEOUT_MS = 600_000;
const EMR_STRETCHDIBITS = 81;
const META_STRETCHDIB = 0x0f43;
const WMF_PLACEABLE_KEY = 0x9ac6cdd7;
const WMF_PLACEABLE_HEADER_BYTES = 22;
const WMF_HEADER_BYTES = 18;
/** One page of the corpus: its source, its page number, what it holds, and what is left of it as bitmaps. */
interface PageCase {
  id: string;
  extension: 'ai' | 'pdf';
  page: number;
  what: string;
  /** Bitmap records left: the parts the reader still refuses, a picture or a dash. */
  pictures: number;
  /** The EMF is smaller than this many bytes (it was `before` as bitmaps). */
  emfBytesBelow: number;
}

const CASES: readonly PageCase[] = [
  { id: 'cncf-open-workflow-specification.ai', extension: 'ai', page: 1, what: 'a linear gradient under a curved clip, 6.8 MB before', pictures: 0, emfBytesBelow: 400_000 },
  { id: 'jupyter-python.ai', extension: 'ai', page: 1, what: 'two gradients on the snake logo, 13 MB before', pictures: 0, emfBytesBelow: 100_000 },
  { id: 'pydotorg-python-logo-mods-v2.ai', extension: 'ai', page: 1, what: 'the gradient of the logo under its text, 585 KB before', pictures: 0, emfBytesBelow: 100_000 },
  { id: 'gd-499819.pdf', extension: 'pdf', page: 14, what: 'gradient bars of a chart, two regions before', pictures: 0, emfBytesBelow: 450_000 },
  { id: 'govdocs1-000618.pdf', extension: 'pdf', page: 1, what: 'a gradient band under text', pictures: 0, emfBytesBelow: 650_000 },
  { id: 'gd-499819.pdf', extension: 'pdf', page: 35, what: 'a gradient fill under a clip (policy 475), with its pictures', pictures: 2, emfBytesBelow: 450_000 },
  // Tiling patterns (policy 482): Poppler 8x8 bilevel stipple masks, pure-vector hatching, and opaque 2-colour PNG tiles.
  { id: 'govdocs1-000012.pdf', extension: 'pdf', page: 1, what: '22 dotted table rules (61% page bitmap, 1.25 MB before)', pictures: 0, emfBytesBelow: 750_000 },
  { id: 'govdocs1-004701.pdf', extension: 'pdf', page: 20, what: 'rotated striped rule pattern', pictures: 0, emfBytesBelow: 300_000 },
  { id: 'cc-4000041.pdf', extension: 'pdf', page: 13, what: 'diagonally hatched cross-section tile', pictures: 0, emfBytesBelow: 500_000 },
  { id: 'govdocs1-002731.pdf', extension: 'pdf', page: 11, what: 'three 2-colour stippled boxes plus two photographs (5 bitmaps before)', pictures: 2, emfBytesBelow: 900_000 },
  { id: 'govdocs1-000324.pdf', extension: 'pdf', page: 3, what: 'vector diagonal hatch and bilevel stipple tiles beside dashed strokes', pictures: 1, emfBytesBelow: 550_000 },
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

describe.skipIf(toolsMissing)('real pages with a gradient', () => {
  for (const sample of CASES) {
    it(
      `${sample.id} page ${sample.page} (${sample.what}) is written as EMF and WMF with ${sample.pictures} pictures, and the office suite draws what Poppler draws`,
      async (ctx) => {
        const { bytes } = await requireRealworldSample(ctx, sample.id);
        const pdf = sample.extension === 'pdf' ? bytes : (await dispatchConversion(bytes, sample.extension, 'pdf', {}, sample.id)).buffer;
        const reference = pdfPagePicture(pdf, sample.page);
        for (const target of ['emf', 'wmf'] as const) {
          const metafile = await onlyPage((await dispatchConversion(pdf, 'pdf', target, { pages: String(sample.page) }, sample.id)).buffer);
          expect(bitmapRecords(metafile, target), `${target} bitmap records`).toBe(sample.pictures);
          if (target === 'emf') expect(metafile.length, 'EMF bytes').toBeLessThan(sample.emfBytesBelow);
          const redrawn = officeSuitePicture(metafile, target);
          expect(redrawn, `the office suite reads the ${target}`).toBeDefined();
          expect(await differingShare(reference, redrawn as Buffer, { cutToDrawing: true }), target).toBeLessThanOrEqual(MAX_DIFFERING_SHARE);
        }
      },
      CONVERSION_TIMEOUT_MS
    );
  }
});
