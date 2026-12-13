import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { documentToDocx } from '../src/lib/conversions/document-model/docx';
import type { Block, DocumentModel, ImageBlock, PageShape } from '../src/lib/conversions/document-model/model';

/** A document that keeps the pages of a PDF stacks the page's shapes and pictures in the order the page painted them. */

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const shape = (z: number, x: number): PageShape => ({ kind: 'rect', x, y: 100, width: 20, height: 20, fill: 'FFFFFF', pageRelative: true, z });
const picture = (z: number, extra: Partial<ImageBlock> = {}): ImageBlock => ({
  type: 'image',
  imageId: 1,
  widthPt: 200,
  heightPt: 100,
  position: { x: 50, y: 60 },
  z,
  ...extra,
});
const text = (value: string): Block => ({ type: 'paragraph', runs: [{ text: value, bold: false, italic: false, monospace: false }], rtl: false, align: 'left' });

function model(blocks: Block[], pageFlow = true): DocumentModel {
  return {
    sections: [{ columns: 1, blocks }],
    images: [{ id: 1, format: 'png', data: PNG_1X1, pixelWidth: 1, pixelHeight: 1 }],
    pageWidthPt: 612,
    pageHeightPt: 792,
    margins: { top: 36, right: 36, bottom: 36, left: 36 },
    bodySize: 11,
    bodyFont: 'sans',
    headingSizes: [],
    pageCount: 1,
    ...(pageFlow ? { pageFlow: true as const } : {}),
  };
}

const sourceRect = (xml: string): string | undefined => /<a:srcRect ([^>]*)\/>/.exec(xml)?.[1];
const offsets = (xml: string): number[] => [...xml.matchAll(/<wp:posOffset>(\d+)</g)].map((match) => Number(match[1]));
const transformFlips = (xml: string): string | undefined => /<a:xfrm([^>]*)>/.exec(xml)?.[1];

async function part(docx: Buffer, name: string): Promise<string> {
  return (await JSZip.loadAsync(docx)).file(name)!.async('string');
}

/** The anchors of the body in document order: name and stacking height. */
function anchors(xml: string): { name: string; height: number }[] {
  return [...xml.matchAll(/<wp:anchor\b[^>]*relativeHeight="(\d+)"[\s\S]*?<wp:docPr id="\d+" name="([^"]*)"/g)].map((match) => ({ name: match[2], height: Number(match[1]) }));
}

describe('the pictures of a page that has shapes', () => {
  it('stacks a picture above the shapes the page painted before it and below those it painted after it', async () => {
    const host: Block = { ...(text('host') as Extract<Block, { type: 'paragraph' }>), shapes: [shape(1, 10), shape(2, 40), shape(5, 70), shape(6, 100)] };
    const xml = await part(await documentToDocx(model([host, text('body'), picture(3)])), 'word/document.xml');
    const found = anchors(xml);
    const picturePlace = found.findIndex((anchor) => anchor.name.startsWith('Picture'));
    expect(picturePlace).toBe(2);
    const heights = found.map((anchor) => anchor.height);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    expect(new Set(heights).size).toBe(heights.length);
    // The picture stands in the paragraph that holds the shapes: no paragraph of its own.
    expect(xml.match(/<w:drawing>/g)).toHaveLength(5);
    expect(xml.indexOf('name="Picture')).toBeLessThan(xml.indexOf('>body<'));
  });

  it('puts two pictures among the shapes by the order the page painted them', async () => {
    const host: Block = { ...(text('host') as Extract<Block, { type: 'paragraph' }>), shapes: [shape(1, 10), shape(4, 40), shape(7, 70)] };
    const xml = await part(await documentToDocx(model([host, picture(6), picture(2)])), 'word/document.xml');
    const names = anchors(xml).map((anchor) => (anchor.name.startsWith('Picture') ? 'P' : 'S'));
    expect(names.join('')).toBe('SPSPS');
  });

  it('leaves a picture without a paint order, or a page without shapes, as it was', async () => {
    const plain = await part(await documentToDocx(model([text('body'), picture(3, { z: undefined })])), 'word/document.xml');
    expect(anchors(plain)).toEqual([{ name: expect.stringMatching(/^Picture/) as unknown as string, height: 0 }]);
    const noShapes = await part(await documentToDocx(model([text('body'), picture(3)])), 'word/document.xml');
    expect(anchors(noShapes).map((anchor) => anchor.height)).toEqual([0]);
  });
});

describe('a picture the page clipped', () => {
  it('is cropped to what the page showed and set where that was', async () => {
    const clipped = picture(3, { crop: { left: 0.25, top: 0.1, right: 0.5, bottom: 0 } });
    const xml = await part(await documentToDocx(model([text('body'), clipped])), 'word/document.xml');
    expect(sourceRect(xml)).toBe('l="25000" t="10000" r="50000" b="0"');
    // 200 x 100 pt picture at (50, 60): the visible part starts at (100, 70) and is 50 pt wide and 90 pt high.
    expect(offsets(xml)).toEqual([1270000, 889000]);
    expect(/<wp:extent cx="(\d+)" cy="(\d+)"/.exec(xml)?.slice(1)).toEqual(['635000', '1143000']);
  });

  it('writes no crop for a picture that was shown whole', async () => {
    const xml = await part(await documentToDocx(model([text('body'), picture(3)])), 'word/document.xml');
    expect(sourceRect(xml)).toBeUndefined();
  });
});

describe('a picture the page showed mirrored', () => {
  it('is flipped as the page flipped it, and its source rectangle is of the stored pixels', async () => {
    const flipped = picture(3, { flipV: true, crop: { left: 0.25, top: 0.1, right: 0.5, bottom: 0 } });
    const xml = await part(await documentToDocx(model([text('body'), flipped])), 'word/document.xml');
    expect(transformFlips(xml)).toBe(' flipV="1"');
    expect(sourceRect(xml)).toBe('l="25000" t="0" r="50000" b="10000"');
    // The visible part stands where the page showed it, whatever the mirroring.
    expect(offsets(xml)).toEqual([1270000, 889000]);
  });

  it('writes no flip for a picture shown the way it is stored', async () => {
    const xml = await part(await documentToDocx(model([text('body'), picture(3)])), 'word/document.xml');
    expect(transformFlips(xml)).toBe('');
  });
});
