import { describe, expect, it } from 'vitest';
import { defaultParseOptions } from '../src/lib/conversions/vendor/ezdwf/dwf-options';
import { ChainedEntityList, MappedEntityList } from '../src/lib/conversions/vendor/ezdwf/normalized-list';
import type { NormalizedEntity } from '../src/lib/conversions/vendor/ezdwf/normalized';
import { W2dEntityStore } from '../src/lib/conversions/vendor/ezdwf/w2d-entity-store';
import { decodeW2d } from '../src/lib/conversions/vendor/ezdwf/w2d-decoder';
import { defaultW2dRendition, type W2dGeometry, type W2dSourceSpan } from '../src/lib/conversions/vendor/ezdwf/w2d-model';

/*
 * Entry 530: the entities of a W2D stream are in typed arrays (src/lib/conversions/vendor/ezdwf/w2d-entity-store.ts). Each geometry that goes in comes out
 * equal, past the sizes of the blocks the arrays are made of, and the bytes for each entity stay under a budget that the object model was seven times over.
 */
const span = (offset: number, overrides: Partial<W2dSourceSpan> = {}): W2dSourceSpan => ({
  offset,
  length: 5,
  opcode: 'L',
  decodedOffset: null,
  decodedLength: null,
  compressionDepth: 0,
  ...overrides,
});
const colour = { x: 1, y: 2 };
const GEOMETRIES: W2dGeometry[] = [
  { kind: 'line', start: { x: -3, y: 4.5 }, end: { x: 2 ** 31 - 1, y: -(2 ** 31) } },
  { kind: 'polyline', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 4 }] },
  { kind: 'polymarker', points: [{ x: 7, y: 8 }] },
  { kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }] },
  { kind: 'poly_bezier', points: [{ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }] },
  { kind: 'polytriangle', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
  { kind: 'textured_polytriangle', points: [{ x: 9, y: 9 }, { x: 8, y: 8 }, { x: 7, y: 7 }] },
  { kind: 'circle', center: { x: 5, y: 6 }, radius: 7, startAngle: 0, endAngle: 65_536 },
  { kind: 'ellipse', center: { x: 5, y: 6 }, major: 7, minor: 3, startAngle: 10, endAngle: 20, tilt: 30 },
  { kind: 'text', position: { x: 1, y: 2 }, text: 'Text ä中', bounds: null },
  { kind: 'text', position: { x: 1, y: 2 }, text: '', bounds: [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 2 }, { x: 0, y: 2 }] },
  { kind: 'gouraud_polyline', points: [{ point: colour, color: [1, 2, 3, 4] }, { point: { x: 3, y: 4 }, color: [5, 6, 7, 8] }] },
  { kind: 'contour_set', contours: [[{ x: 0, y: 0 }, { x: 1, y: 1 }], [{ x: 2, y: 2 }]] },
  {
    kind: 'image',
    image: { format: 'rgb', identifier: 3, columns: 1, rows: 1, min: { x: 0, y: 0 }, max: { x: 1, y: 1 }, colorMap: [], data: Uint8Array.from([1, 2, 3]) },
  },
];

describe('W2dEntityStore', () => {
  it('gives back every kind of geometry, with the rendition and the source span it was given', () => {
    const rendition = defaultW2dRendition();
    const store = new W2dEntityStore();
    GEOMETRIES.forEach((geometry, index) => store.push(geometry, rendition, span(index * 10, index % 2 === 0 ? {} : { decodedOffset: 7, decodedLength: 3, compressionDepth: 2, opcode: '0x0C' })));
    store.trim();
    expect(store.length).toBe(GEOMETRIES.length);
    GEOMETRIES.forEach((geometry, index) => {
      const entity = store.at(index);
      expect(entity?.geometry).toEqual(geometry);
      expect(entity?.rendition).toBe(rendition);
      expect(entity?.source).toEqual(span(index * 10, index % 2 === 0 ? {} : { decodedOffset: 7, decodedLength: 3, compressionDepth: 2, opcode: '0x0C' }));
    });
    expect(store.at(GEOMETRIES.length)).toBeUndefined();
    expect(store.at(-1)).toBeUndefined();
    expect(store.logicalBounds()).toEqual([-3, -(2 ** 31), 2 ** 31 - 1, 13]);
  });

  it('keeps a negative zero and non-integer coordinates as they are', () => {
    const store = new W2dEntityStore();
    store.push({ kind: 'line', start: { x: -0, y: 0.1 }, end: { x: 1e-300, y: 123_456_789.123 } }, defaultW2dRendition(), span(0));
    const geometry = store.geometryAt(0);
    expect(geometry.kind === 'line' && Object.is(geometry.start.x, -0)).toBe(true);
    expect(geometry).toEqual({ kind: 'line', start: { x: -0, y: 0.1 }, end: { x: 1e-300, y: 123_456_789.123 } });
  });

  it('crosses the end of a block of records and of a block of coordinates, and holds an entity larger than a block', () => {
    const rendition = defaultW2dRendition();
    const store = new W2dEntityStore();
    const count = 70_000;
    for (let index = 0; index < count; index += 1) store.push({ kind: 'line', start: { x: index, y: -index }, end: { x: index + 0.5, y: index * 2 } }, rendition, span(index));
    const big = Array.from({ length: 300_000 }, (_, at) => ({ x: at, y: at * 3 }));
    store.push({ kind: 'polyline', points: big }, rendition, span(count));
    store.push({ kind: 'line', start: { x: 1, y: 1 }, end: { x: 2, y: 2 } }, rendition, span(count + 1));
    store.trim();
    expect(store.length).toBe(count + 2);
    for (const index of [0, 1, 65_535, 65_536, 65_537, 69_999]) {
      expect(store.geometryAt(index)).toEqual({ kind: 'line', start: { x: index, y: -index }, end: { x: index + 0.5, y: index * 2 } });
      expect(store.sourceAt(index).offset).toBe(index);
    }
    const polyline = store.geometryAt(count);
    expect(polyline.kind === 'polyline' && polyline.points.length).toBe(300_000);
    expect(polyline.kind === 'polyline' && polyline.points[299_999]).toEqual({ x: 299_999, y: 899_997 });
    expect(store.geometryAt(count + 1)).toEqual({ kind: 'line', start: { x: 1, y: 1 }, end: { x: 2, y: 2 } });
  });

  it('refuses a source position that does not fit 32 bits', () => {
    const store = new W2dEntityStore();
    expect(() => store.push({ kind: 'polymarker', points: [{ x: 0, y: 0 }] }, defaultW2dRendition(), span(2 ** 32))).toThrow(RangeError);
  });

  it('holds a line in 36 bytes of records and 32 of coordinates, the object model was 700', () => {
    const rendition = defaultW2dRendition();
    const store = new W2dEntityStore();
    const count = 200_000;
    for (let index = 0; index < count; index += 1) store.push({ kind: 'line', start: { x: index, y: 0 }, end: { x: index, y: 9 } }, rendition, span(index));
    store.trim();
    expect(store.byteLength / count).toBeLessThanOrEqual(36 + 32 + 1);
  });
});

describe('the decoder keeps its entities in the store', () => {
  const ascii = (text: string): Uint8Array => Buffer.from(text, 'latin1');

  it('shares one rendition between the entities of one pen, also when another pen comes between them', () => {
    const stream = decodeW2d(ascii('(W2D V06.00)(Color 255 0 0 255)(Line 0 0 1 1)(Color 0 0 255 255)(Line 1 1 2 2)(Color 255 0 0 255)(Line 2 2 3 3)(Line 3 3 4 4)'), 'a.w2d', defaultParseOptions());
    expect(stream.entities.length).toBe(4);
    expect(stream.entities.at(2)!.rendition).toBe(stream.entities.at(0)!.rendition);
    expect(stream.entities.at(1)!.rendition).not.toBe(stream.entities.at(0)!.rendition);
    expect(stream.entities.at(3)!.rendition).toBe(stream.entities.at(0)!.rendition);
    expect(stream.entities.at(1)!.rendition.color).toEqual([0, 0, 255, 255]);
  });

  it('holds 100,000 lines of a stream in under 70 bytes each', () => {
    const lines = Array.from({ length: 100_000 }, (_, index) => `(Line ${index} 0 ${index} 10)`).join('');
    const stream = decodeW2d(ascii(`(W2D V06.00)${lines}`), 'big.w2d', defaultParseOptions());
    expect(stream.entities.length).toBe(100_000);
    expect(stream.entities.byteLength / stream.entities.length).toBeLessThan(70);
    expect(stream.logicalBounds).toEqual([0, 0, 99_999, 10]);
  });
});

describe('lists of normalized entities', () => {
  const entity = (index: number): NormalizedEntity => ({ entityIndex: index }) as unknown as NormalizedEntity;
  const array = (from: number, to: number): NormalizedEntity[] => Array.from({ length: to - from }, (_, at) => entity(from + at));

  it('chains lists and maps entities as they are read', () => {
    const chained = new ChainedEntityList([array(0, 2), [], array(2, 5)]);
    expect(chained.length).toBe(5);
    expect(chained.map((e) => e.entityIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(chained.at(4)?.entityIndex).toBe(4);
    expect(chained.at(5)).toBeUndefined();
    expect([...chained].map((e) => e.entityIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(chained.filter((e) => e.entityIndex % 2 === 0).length).toBe(3);
    expect(chained.find((e) => e.entityIndex === 3)?.entityIndex).toBe(3);
    expect(chained.some((e) => e.entityIndex === 9)).toBe(false);
    expect(chained.flatMap((e) => [e.entityIndex, e.entityIndex])).toHaveLength(10);
    const mapped = new MappedEntityList(chained, (e) => entity(e.entityIndex * 10));
    expect(mapped.map((e) => e.entityIndex)).toEqual([0, 10, 20, 30, 40]);
    expect(mapped.at(2)?.entityIndex).toBe(20);
  });
});
