import { describe, expect, it } from 'vitest';
import type { PageShape } from '../src/lib/conversions/document-model/model';
import { shapesToMetafile } from '../src/lib/conversions/document-model/word-shape-emf';

/**
 * Dense page runs as one Enhanced Metafile ([MS-EMF]): the records, the painter order, and the rows of solid shapes that become pictures.
 * The structure is read back from the bytes, as a reader of the format does.
 */

interface EmfRecord {
  type: number;
  size: number;
  at: number;
}

function records(data: Uint8Array): EmfRecord[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found: EmfRecord[] = [];
  let at = 0;
  while (at < data.length) {
    const type = view.getUint32(at, true);
    const size = view.getUint32(at + 4, true);
    found.push({ type, size, at });
    at += size;
  }
  expect(at).toBe(data.length);
  return found;
}

const EMR_EOF = 14;
const EMR_SELECTOBJECT = 37;
const EMR_CREATEBRUSHINDIRECT = 39;
const EMR_FILLPATH = 62;
const EMR_STROKEANDFILLPATH = 63;
const EMR_STROKEPATH = 64;
const EMR_EXTCREATEPEN = 95;
const PAINT = new Set([EMR_FILLPATH, EMR_STROKEANDFILLPATH, EMR_STROKEPATH]);

const rect = (index: number, fill: string, extra: Partial<PageShape> = {}): PageShape => ({
  kind: 'rect',
  x: 20 + (index % 20) * 12,
  y: 30 + Math.floor(index / 20) * 12,
  width: 8,
  height: 8,
  fill,
  pageRelative: true,
  ...extra,
});

describe('shapesToMetafile', () => {
  it('writes the header, whole records and the end record, with the counts the header states', () => {
    const shapes = [rect(0, 'FF0000'), rect(1, '00FF00'), rect(2, '0000FF', { stroke: '000000', strokeWidthPt: 1 })];
    const metafile = shapesToMetafile(shapes)!;
    const list = records(metafile.data);
    const view = new DataView(metafile.data.buffer, metafile.data.byteOffset, metafile.data.byteLength);
    expect(view.getUint32(8 + 32, true)).toBe(0x464d4520);
    expect(view.getUint32(8 + 40, true)).toBe(metafile.data.length);
    expect(view.getUint32(8 + 44, true)).toBe(list.length);
    expect(list[0].type).toBe(1);
    expect(list[0].size).toBe(88);
    expect(list.at(-1)!.type).toBe(EMR_EOF);
    expect(list.every((record) => record.size % 4 === 0)).toBe(true);
    // The objects the records create are within the handle count of the header.
    const handles = view.getUint16(8 + 48, true);
    const created = list.filter((record) => record.type === EMR_CREATEBRUSHINDIRECT || record.type === EMR_EXTCREATEPEN).length;
    expect(handles).toBe(created + 1);
  });

  it('keeps the painter order: one paint record per shape, each with the brush of its shape selected', () => {
    const fills = ['FF0000', '00FF00', '0000FF', 'FF0000', '00FF00'];
    const metafile = shapesToMetafile(fills.map((fill, index) => rect(index, fill)))!;
    const list = records(metafile.data);
    const view = new DataView(metafile.data.buffer, metafile.data.byteOffset, metafile.data.byteLength);
    const colourOfBrush = new Map<number, number>();
    let selected = 0;
    const painted: number[] = [];
    for (const record of list) {
      if (record.type === EMR_CREATEBRUSHINDIRECT) colourOfBrush.set(view.getUint32(record.at + 8, true), view.getUint32(record.at + 16, true));
      if (record.type === EMR_SELECTOBJECT) {
        const handle = view.getUint32(record.at + 8, true);
        if (colourOfBrush.has(handle)) selected = handle;
      }
      if (PAINT.has(record.type)) painted.push(colourOfBrush.get(selected)!);
    }
    // COLORREF is 0x00BBGGRR.
    const colorRef = (hex: string): number => ((Number.parseInt(hex.slice(4), 16) << 16) | (Number.parseInt(hex.slice(2, 4), 16) << 8) | Number.parseInt(hex.slice(0, 2), 16)) >>> 0;
    expect(painted).toEqual(fills.map(colorRef));
    expect(colourOfBrush.size).toBe(3);
  });

  it('fills, strokes, or does both, as each shape asks', () => {
    const metafile = shapesToMetafile([
      rect(0, 'FF0000'),
      { kind: 'rect', x: 10, y: 10, width: 30, height: 0, stroke: '000000', strokeWidthPt: 0.5, pageRelative: true },
      rect(2, '00FF00', { stroke: '0000FF', strokeWidthPt: 1, dashed: true }),
    ])!;
    expect(records(metafile.data).filter((record) => PAINT.has(record.type)).map((record) => record.type)).toEqual([EMR_FILLPATH, EMR_STROKEPATH, EMR_STROKEANDFILLPATH]);
  });

  it('sizes the picture in whole millimetres around the shapes, from the top left corner of their box', () => {
    const metafile = shapesToMetafile([rect(0, 'FF0000'), rect(19, 'FF0000', { stroke: '000000', strokeWidthPt: 4 })])!;
    // The stroke of the last shape reaches two points beyond its box.
    expect(metafile.xPt).toBeCloseTo(20, 5);
    expect(metafile.yPt).toBeCloseTo(28, 5);
    expect(metafile.widthEmu % 36_000).toBe(0);
    expect(metafile.heightEmu % 36_000).toBe(0);
    const widthPt = 19 * 12 + 8 + 2;
    expect(metafile.widthEmu / 12_700).toBeGreaterThanOrEqual(widthPt);
    expect(metafile.widthEmu / 12_700).toBeLessThan(widthPt + 3);
  });

  it('refuses what a record cannot hold', () => {
    expect(shapesToMetafile([])).toBeNull();
    expect(shapesToMetafile([rect(0, 'red')])).toBeNull();
    expect(shapesToMetafile([rect(0, 'FF0000', { x: Number.NaN })])).toBeNull();
    expect(shapesToMetafile([rect(0, 'FF0000', { width: 1e12 })])).toBeNull();
  });

  it('writes a curve as Bezier points and a quadratic as the cubic of the same curve', () => {
    const path: PageShape = { kind: 'path', x: 10, y: 10, width: 20, height: 20, fill: 'FF0000', pageRelative: true, path: [0, 0, 0, 3, 10, 0, 20, 20, 4] };
    const view = (data: Uint8Array): DataView => new DataView(data.buffer, data.byteOffset, data.byteLength);
    const metafile = shapesToMetafile([path])!;
    const bezier = records(metafile.data).find((record) => record.type === 5)!;
    expect(view(metafile.data).getUint32(bezier.at + 24, true)).toBe(3);
  });
});
