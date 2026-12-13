import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { documentToDocx } from '../src/lib/conversions/document-model/docx';
import type { PageShape } from '../src/lib/conversions/document-model/model';
import { PAGE_SHAPE_BATCH_THRESHOLD, PICTURE_RUN_MIN_SHAPES, wordParagraphShapesXml } from '../src/lib/conversions/document-model/word-shape-batch';

/**
 * The rows of solid shapes that a dense Word page writes as one metafile picture (word-shape-batch.ts, word-shape-emf.ts): which rows,
 * in what order, and how the picture is packed into the document.
 */

const EMR_EOF = 14;
const EMR_FILLPATH = 62;
const EMR_STROKEANDFILLPATH = 63;
const EMR_STROKEPATH = 64;
const PAINT = new Set([EMR_FILLPATH, EMR_STROKEANDFILLPATH, EMR_STROKEPATH]);

/** The type of each record of a metafile. */
function recordTypes(data: Uint8Array): number[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const types: number[] = [];
  for (let at = 0; at < data.length; at += view.getUint32(at + 4, true)) types.push(view.getUint32(at, true));
  return types;
}

const rect = (index: number, fill: string): PageShape => ({
  kind: 'rect',
  x: 20 + (index % 20) * 12,
  y: 30 + Math.floor(index / 20) * 12,
  width: 8,
  height: 8,
  fill,
  pageRelative: true,
});

describe('a run of shapes as pictures', () => {
  const solids = (count: number): PageShape[] => Array.from({ length: count }, (_, index) => rect(index, index % 2 === 0 ? 'FF0000' : '0000FF'));
  const ids = (): (() => number) => {
    let id = 0;
    return () => ++id;
  };

  it('writes the rows of solid shapes as pictures and keeps the rest as packed shapes, in painter order', () => {
    const gradient: PageShape = { ...rect(0, 'FFFFFF'), fill: undefined, gradient: { kind: 'linear', angleDeg: 0, stops: [{ pos: 0, color: '000000' }, { pos: 1, color: 'FFFFFF' }] } };
    const run = [...solids(PICTURE_RUN_MIN_SHAPES), gradient, ...solids(PICTURE_RUN_MIN_SHAPES), { ...gradient }, rect(1, '00FF00'), rect(2, '00FF00')];
    const embedded: Uint8Array[] = [];
    const xml = wordParagraphShapesXml(run, ids(), true, (data) => {
      embedded.push(data);
      return `rIdPicture${embedded.length}`;
    });
    expect(embedded).toHaveLength(2);
    expect(embedded.every((data) => recordTypes(data).at(-1) === EMR_EOF)).toBe(true);
    const order = [...xml.matchAll(/<pic:pic>|<wps:wsp>|relativeHeight="(\d+)"/g)].map((match) => match[0]);
    expect(order.filter((item) => item === '<pic:pic>')).toHaveLength(2);
    expect(xml.indexOf('rIdPicture1')).toBeLessThan(xml.indexOf('<a:gradFill'));
    expect(xml.indexOf('<a:gradFill')).toBeLessThan(xml.indexOf('rIdPicture2'));
    // The gradients and the two shapes after the second row, too few for a picture, stay packed shapes after the pictures they follow.
    expect(xml.lastIndexOf('<wps:wsp>')).toBeGreaterThan(xml.indexOf('rIdPicture2'));
    expect(xml.match(/<a:gradFill/g)).toHaveLength(2);
    const heights = [...xml.matchAll(/relativeHeight="(\d+)"/g)].map((match) => Number(match[1]));
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
  });

  it('keeps packed shapes where no way to embed a picture is given or the row is short', () => {
    // Disjoint alternating blue and red rects pack into one shape for each colour.
    const run = solids(PICTURE_RUN_MIN_SHAPES + 4);
    expect(wordParagraphShapesXml(run, ids(), true).match(/<wps:wsp>/g)).toHaveLength(2);
    const short = solids(PICTURE_RUN_MIN_SHAPES - 1);
    const xml = wordParagraphShapesXml(short, ids(), true, () => 'rId1');
    expect(xml.match(/<pic:pic>/g)).toBeNull();
    expect(xml.match(/<wps:wsp>/g)).toHaveLength(2);
  });
});

describe('a Word document above the budget', () => {
  it('holds its dense page as one metafile part with its content type and relationship', async () => {
    const shapes = Array.from({ length: PAGE_SHAPE_BATCH_THRESHOLD + 1 }, (_, index) => rect(index, index % 3 === 0 ? 'FF0000' : '0000FF'));
    const docx = await documentToDocx({
      sections: [{ columns: 1, blocks: [{ type: 'paragraph', runs: [{ text: 'shapes', bold: false, italic: false, monospace: false }], rtl: false, align: 'left', shapes }] }],
      images: [],
      pageWidthPt: 800,
      pageHeightPt: 800,
      margins: { top: 36, right: 36, bottom: 36, left: 36 },
      bodySize: 11,
      bodyFont: 'sans',
      headingSizes: [],
      pageCount: 1,
      pageFlow: true,
    });
    const zip = await JSZip.loadAsync(docx);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml.match(/<wp:anchor\b/g)).toHaveLength(1);
    expect(xml).toContain('<pic:pic>');
    expect(xml).not.toContain('<wps:wsp>');
    const emf = await zip.file('word/media/shapes1.emf')!.async('uint8array');
    expect(recordTypes(emf).filter((type) => PAINT.has(type))).toHaveLength(PAGE_SHAPE_BATCH_THRESHOLD + 1);
    expect(await zip.file('[Content_Types].xml')!.async('string')).toContain('<Default Extension="emf" ContentType="image/x-emf"/>');
    const relationships = await zip.file('word/_rels/document.xml.rels')!.async('string');
    expect(relationships).toContain('Target="media/shapes1.emf"');
    const embed = /r:embed="([^"]+)"/.exec(xml)![1];
    expect(relationships).toContain(`Id="${embed}"`);
  });
});
