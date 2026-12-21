import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions';
import { findRsvgConvert } from '../src/lib/conversions/svg-text-outlines';
import { convertVectorCad, svgToDxf } from '../src/lib/conversions/vector-cad';
import { CadGeometryUnavailableError, ConversionFailedError } from '../src/lib/types';
import { readDxf, type DxfEntityRecord } from './helpers/dxf-reader';
import { skipUnless } from './helpers/strict-skip';

/**
 * SVG to DXF draws what the SVG draws, in DXF's upward Y axis, and nothing else. The DXF is read back with the
 * hand-written reader of tests/helpers/dxf-reader.ts (a stream of group-code pairs), never by the writer.
 */

const PAGE = 200;
const wrap = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE}" height="${PAGE}">${body}</svg>`;
/** SVG y (down) to DXF y (up) on a page PAGE tall. */
const up = (y: number) => PAGE - y;

function polygonArea(points: Array<{ x: number; y: number }>): number {
  let twiceArea = 0;
  points.forEach((point, index) => {
    const next = points[(index + 1) % points.length];
    twiceArea += point.x * next.y - next.x * point.y;
  });
  return Math.abs(twiceArea) / 2;
}

describe('svgToDxf', () => {
  it('writes a line at its position with Y pointing up', () => {
    const { entities } = readDxf(svgToDxf(wrap('<line x1="10" y1="10" x2="100" y2="100" />')));
    expect(entities).toEqual<DxfEntityRecord[]>([
      { type: 'LINE', layer: '0', closed: false, linetype: 'BYLAYER', linetypeGenerated: false, points: [{ x: 10, y: up(10), z: 0 }, { x: 100, y: up(100), z: 0 }] },
    ]);
  });

  it('applies the transforms of the element and of its groups', () => {
    const svg = wrap(
      '<g transform="translate(100, 50)"><g transform="scale(2)"><line x1="0" y1="0" x2="10" y2="5" transform="translate(1 1)" /></g></g>'
    );
    // The line's own translate(1 1) comes first, then scale(2), then translate(100, 50): (0,0) -> (1,1) -> (2,2) -> (102,52).
    const { entities } = readDxf(svgToDxf(svg));
    expect(entities).toHaveLength(1);
    expect(entities[0].points.map(({ x, y }) => [x, y])).toEqual([
      [102, up(52)],
      [122, up(62)],
    ]);
  });

  it('writes a rectangle as a closed outline with its four corners', () => {
    const { entities } = readDxf(svgToDxf(wrap('<rect x="20" y="30" width="60" height="40" />')));
    expect(entities).toHaveLength(1);
    expect(entities[0].type).toBe('POLYLINE');
    expect(entities[0].closed).toBe(true);
    const corners = entities[0].points.map(({ x, y }) => [x, y]);
    expect(corners).toHaveLength(4);
    expect(new Set(corners.map((corner) => corner.join(',')))).toEqual(
      new Set([`20,${up(30)}`, `80,${up(30)}`, `80,${up(70)}`, `20,${up(70)}`])
    );
  });

  it('writes a circle as an outline whose vertices lie on the circle and whose area is its area', () => {
    const { entities } = readDxf(svgToDxf(wrap('<circle cx="50" cy="60" r="30" />')));
    expect(entities).toHaveLength(1);
    expect(entities[0].closed).toBe(true);
    const points = entities[0].points;
    for (const point of points) expect(Math.hypot(point.x - 50, point.y - up(60))).toBeCloseTo(30, 3);
    // A polygon inscribed in the circle with this many vertices holds nearly all of pi r^2.
    expect(polygonArea(points) / (Math.PI * 30 * 30)).toBeGreaterThan(0.99);
    expect(polygonArea(points)).toBeLessThanOrEqual(Math.PI * 30 * 30);
  });

  it('writes a path with curves as the flattened outline from its start to its end', () => {
    const { entities } = readDxf(svgToDxf(wrap('<path d="M 10 10 C 20 20, 40 20, 50 10" fill="none" />')));
    expect(entities).toHaveLength(1);
    const points = entities[0].points;
    expect([points[0].x, points[0].y]).toEqual([10, up(10)]);
    expect([points[points.length - 1].x, points[points.length - 1].y]).toEqual([50, up(10)]);
    expect(points.length).toBeGreaterThan(3);
    // The cubic's highest point is at t = 1/2: y = 10 * 1/8 + 20 * 3/8 + 20 * 3/8 + 10 * 1/8 = 17.5 (SVG y down).
    expect(Math.max(...points.map((point) => up(point.y)))).toBeCloseTo(17.5, 1);
  });

  describe('the unit of the root width, which Inkscape writes its DXF in (dxf_outlines.py, inkex inkscape_scale)', () => {
    const page = (width: string, height: string, viewBox: string, body: string): string =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}">${body}</svg>`;
    const pointsOf = (svg: string): number[][] => readDxf(svgToDxf(svg)).entities.flatMap((entity) => entity.points.map(({ x, y }) => [x, y]));
    const dashed = '<line x1="10" y1="20" x2="110" y2="20" stroke="#000" stroke-dasharray="6 3"/>';

    it('writes a page Poppler 26 sizes in points and the same page Poppler 24 sizes without a unit at the same coordinates', () => {
      const line = '<line x1="10" y1="20" x2="30" y2="40" stroke="#000"/>';
      const expected = [
        [10, 80],
        [30, 60],
      ];
      expect(pointsOf(page('200pt', '100pt', '0 0 200 100', line)), 'width in pt').toEqual(expected);
      expect(pointsOf(page('200', '100', '0 0 200 100', line)), 'width without a unit').toEqual(expected);
    });

    it('scales the user units to that unit: a viewBox twice the millimetres of the width writes half its numbers', () => {
      expect(pointsOf(page('100mm', '50mm', '0 0 200 100', '<line x1="10" y1="20" x2="30" y2="40" stroke="#000"/>'))).toEqual([
        [5, 40],
        [15, 30],
      ]);
    });

    it('writes a dash pattern in that unit', () => {
      const { linetypes } = readDxf(svgToDxf(page('200pt', '100pt', '0 0 200 100', dashed)));
      expect(linetypes.map((linetype) => [linetype.patternLength, linetype.elements])).toContainEqual([9, [6, -3]]);
    });
  });

  it('refuses a drawing without geometry instead of inventing a line', () => {
    for (const empty of [wrap(''), wrap('<rect width="0" height="0" />')]) {
      expect(() => svgToDxf(empty)).toThrow(ConversionFailedError);
      expect(() => svgToDxf(empty)).toThrow(/draws no vector geometry/);
    }
    expect(() => svgToDxf('not an svg at all')).toThrow(/not an SVG document/);
  });

  it('refuses text, which has no outline in the drawing, with the reason', () => {
    const textOnly = wrap('<g><text x="5" y="5">no outline</text></g>');
    expect(() => svgToDxf(textOnly)).toThrow(ConversionFailedError);
    expect(() => svgToDxf(textOnly)).toThrow(/^The page cannot be written as DXF: /);
  });

  it('is what convertFile returns for svg to dxf, and refuses the empty drawing there too', async () => {
    const svg = wrap('<line x1="0" y1="0" x2="50" y2="0" />');
    const converted = await convertFile(Buffer.from(svg), 'svg', 'dxf', {}, 'plan.svg');
    expect(converted.filename).toBe('plan.dxf');
    expect(converted.buffer.toString('utf-8')).toBe(svgToDxf(svg));
    await expect(convertFile(Buffer.from(wrap('')), 'svg', 'dxf', {}, 'empty.svg')).rejects.toThrow(/draws no vector geometry/);
  });

  it('reports the missing DWG encoder with a typed error', async () => {
    const failure = await convertVectorCad(Buffer.from(wrap('<line x1="0" y1="0" x2="5" y2="5" />')), 'svg', 'dwg', {}, 'plan.svg').catch(
      (err: unknown) => err
    );
    expect(failure).toBeInstanceOf(CadGeometryUnavailableError);
    expect((failure as Error).message).toBe('Unsupported CAD format: DWG binary encoder unavailable');
  });

  it('writes a single outline for shapes filled with a defined linearGradient (including quoted and fallback syntax) and refuses dangling paint servers', () => {
    const defs = '<defs><linearGradient id="g"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>';
    for (const fill of ['url(#g)', "url('#g')", 'url(#g) #ff0000']) {
      const gradSvg = wrap(`${defs}<rect x="10" y="20" width="40" height="30" fill="${fill}" stroke="#000"/>`);
      const { entities } = readDxf(svgToDxf(gradSvg));
      expect(entities, fill).toHaveLength(1);
      expect(entities[0].type, fill).toBe('POLYLINE');
      expect(entities[0].closed, fill).toBe(true);
    }

    for (const badFill of ['url(#missing)', "url('#missing')", 'url(#missing) #ff0000']) {
      const dangling = wrap(`<rect x="10" y="20" width="40" height="30" fill="${badFill}"/>`);
      expect(() => svgToDxf(dangling), badFill).toThrow(ConversionFailedError);
    }
  });

  it.skipIf(skipUnless('rsvg-convert (librsvg2-bin)', findRsvgConvert() !== null))(
    'outlines SVG <text> elements via convertFile for svg -> dxf',
    async () => {
      const label = fs.readFileSync(path.join(__dirname, '..', 'bench', 'corpus', 'vector', 'label.svg'));
      const converted = await convertFile(label, 'svg', 'dxf', {}, 'label.svg');
      const { entities } = readDxf(converted.buffer.toString('utf-8'));
      expect(entities.length).toBeGreaterThan(20);
    },
    60_000
  );
});
