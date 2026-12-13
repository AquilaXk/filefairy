import { describe, expect, it } from 'vitest';
import type { PageShape } from '../src/lib/conversions/document-model/model';
import JSZip from 'jszip';
import { documentToDocx } from '../src/lib/conversions/document-model/docx';
import { FURNITURE_SHAPE_BATCH_THRESHOLD, PAGE_SHAPE_BATCH_THRESHOLD } from '../src/lib/conversions/document-model/word-shape-batch';

/**
 * The budget of shapes a Word document keeps one by one (word-shape-batch.ts): a shape is one drawing to a reader that counts drawings, and a packed
 * batch is one drawing for all of its shapes.
 */

const rects = (count: number): PageShape[] => Array.from({ length: count }, (_, index) => ({ kind: 'rect', x: 10 + (index % 50) * 6, y: 10 + Math.floor(index / 50) * 6, width: 4, height: 4, fill: index % 2 === 0 ? 'FF0000' : '0000FF', pageRelative: true }));

async function documentXml(count: number, headerShapes: PageShape[] = [], part = 'word/document.xml'): Promise<string> {
  const many = rects(count);
  const docx = await documentToDocx({
    sections: [{ columns: 1, blocks: [{ type: 'paragraph', runs: [{ text: 'shapes', bold: false, italic: false, monospace: false }], rtl: false, align: 'left', shapes: many }] }],
    images: [],
    pageWidthPt: 400,
    pageHeightPt: 400,
    margins: { top: 36, right: 36, bottom: 36, left: 36 },
    bodySize: 11,
    bodyFont: 'sans',
    headingSizes: [],
    pageCount: 1,
    pageFlow: true,
    pageHeaderShapes: headerShapes,
  });
  return (await JSZip.loadAsync(docx)).file(part)!.async('string');
}

describe('the budget of shapes a Word document keeps one by one', () => {
  it('writes every shape as its own anchor up to the budget and one picture above it', async () => {
    const atBudget = await documentXml(PAGE_SHAPE_BATCH_THRESHOLD);
    expect(atBudget.match(/<wp:anchor\b/g)).toHaveLength(PAGE_SHAPE_BATCH_THRESHOLD);
    expect(atBudget).not.toContain('<wpg:wgp>');
    // Above it the dense page is one picture (tests/word-shape-metafile.test.ts), not one packed group.
    const above = await documentXml(PAGE_SHAPE_BATCH_THRESHOLD + 1);
    expect(above).toContain('<pic:pic>');
    expect(above.match(/<wp:anchor\b/g)).toHaveLength(1);
  });

  it('keeps the batching of a header or footer above 32 shapes, since they are set again on every page', async () => {
    const small = await documentXml(1, rects(FURNITURE_SHAPE_BATCH_THRESHOLD), 'word/header1.xml');
    expect(small.match(/<wp:anchor\b/g)).toHaveLength(FURNITURE_SHAPE_BATCH_THRESHOLD);
    const large = await documentXml(1, rects(FURNITURE_SHAPE_BATCH_THRESHOLD + 1), 'word/header1.xml');
    expect(large.match(/<wp:anchor\b/g)).toHaveLength(1);
    expect(large).toContain('<wpg:wgp>');
  });
});
