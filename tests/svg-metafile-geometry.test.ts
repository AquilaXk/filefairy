import { describe, it, expect } from 'vitest';
import { encodeEmf, encodeWmf, encodeCgm, estimateMetafileBytes } from '../src/lib/conversions/vector-metafile';
import { CadGeometryUnavailableError, ConversionFailedError, UnsupportedOptionError } from '../src/lib/types';
import { convertFile } from '../src/lib/conversions';
import { cgmBinaryAsClearText, cgmBinaryElements, cgmBinaryName } from './helpers/cgm-binary-oracle';
import { emfOracleRecords, emfOraclePlayback, wmfOraclePlayback, cgmOracleDocument, cgmOraclePoints, cgmOraclePolygonSet, type PlaybackShape } from './helpers/metafile-oracle';
import { SCALING_FACTOR, SCALING_TEST_TIMEOUT_MS, settle, expectNoHangOnInput } from './helpers/timing';

function svgDoc(body: string, rootAttrs = 'width="100" height="100" viewBox="0 0 100 100"'): Buffer {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${rootAttrs}>${body}</svg>`, 'utf-8');
}

function emfShapes(body: string, rootAttrs?: string): PlaybackShape[] {
  return emfOraclePlayback(encodeEmf(svgDoc(body, rootAttrs)));
}

function wmfShapes(body: string, rootAttrs?: string): PlaybackShape[] {
  return wmfOraclePlayback(encodeWmf(svgDoc(body, rootAttrs)));
}

/** Distinct ring vertices, dropping a repeated closing point. */
function corners(ring: { x: number; y: number }[]): [number, number][] {
  const pts = ring.map((p) => [Math.round(p.x), Math.round(p.y)] as [number, number]);
  const last = pts[pts.length - 1];
  if (pts.length > 1 && last[0] === pts[0][0] && last[1] === pts[0][1]) pts.pop();
  return pts;
}

function filledShapes(shapes: PlaybackShape[]): PlaybackShape[] {
  return shapes.filter((s) => s.kind === 'polygon' && s.brush !== null);
}

describe('SVG document model for metafile encoders', () => {
  describe('style cascade and inheritance', () => {
    it('lets style="" declarations override presentation attributes', () => {
      const shapes = emfShapes('<rect x="10" y="10" width="20" height="20" fill="red" style="fill: #0000ff"/>');
      expect(filledShapes(shapes).map((s) => s.brush)).toEqual([0x0000ff]);
    });

    it('inherits fill, stroke and stroke-width from <g> ancestors', () => {
      const shapes = emfShapes(
        '<g fill="#ff0000" stroke="#00ff00" stroke-width="3"><g><rect x="10" y="10" width="20" height="20"/></g></g>'
      );
      const strokedOrFilled = shapes.filter((s) => s.brush !== null || s.pen !== null);
      expect(strokedOrFilled.some((s) => s.brush === 0xff0000)).toBe(true);
      expect(strokedOrFilled.some((s) => s.pen?.color === 0x00ff00 && s.pen.width === 3)).toBe(true);
    });

    it('lets a child override an inherited value', () => {
      const shapes = wmfShapes('<g fill="#ff0000"><rect x="10" y="10" width="20" height="20" fill="#123456"/></g>');
      expect(filledShapes(shapes).map((s) => s.brush)).toEqual([0x123456]);
    });

    it('skips display="none" subtrees and non-rendered <defs> content', () => {
      const shapes = emfShapes(
        '<defs><rect x="0" y="0" width="50" height="50" fill="#ff0000"/></defs>' +
          '<g display="none"><rect x="0" y="0" width="50" height="50" fill="#00ff00"/></g>' +
          '<rect x="60" y="60" width="10" height="10" fill="#0000ff"/>'
      );
      expect(filledShapes(shapes).map((s) => s.brush)).toEqual([0x0000ff]);
    });
  });

  describe('transforms', () => {
    const cases: [string, string, [number, number][]][] = [
      [
        'translate on <g> composed with scale on the shape',
        '<g transform="translate(10,20)"><rect x="0" y="0" width="10" height="10" transform="scale(2)"/></g>',
        [[10, 20], [30, 20], [30, 40], [10, 40]],
      ],
      [
        'translate then rotate(90)',
        '<rect x="0" y="0" width="10" height="5" transform="translate(50 50) rotate(90)"/>',
        [[50, 50], [50, 60], [45, 60], [45, 50]],
      ],
      [
        'rotate about a centre point',
        '<rect x="50" y="50" width="10" height="5" transform="rotate(90, 50, 50)"/>',
        [[50, 50], [50, 60], [45, 60], [45, 50]],
      ],
      [
        'matrix()',
        '<rect x="0" y="0" width="10" height="10" transform="matrix(2 0 0 3 5 7)"/>',
        [[5, 7], [25, 7], [25, 37], [5, 37]],
      ],
      [
        'skewX(45)',
        '<rect x="0" y="0" width="10" height="10" transform="translate(20,20) skewX(45)"/>',
        [[20, 20], [30, 20], [40, 30], [30, 30]],
      ],
      [
        'skewY(45)',
        '<rect x="0" y="0" width="10" height="10" transform="translate(20,20) skewY(45)"/>',
        [[20, 20], [30, 30], [30, 40], [20, 30]],
      ],
    ];

    for (const [label, body, expected] of cases) {
      it(`applies ${label} in EMF and WMF output`, () => {
        for (const shapes of [emfShapes(body), wmfShapes(body)]) {
          const filled = filledShapes(shapes);
          expect(filled).toHaveLength(1);
          expect(corners(filled[0].rings[0])).toEqual(expected);
        }
      });
    }

    it('applies transforms to CGM geometry', () => {
      const cgm = cgmOracleDocument(
        cgmBinaryAsClearText(encodeCgm(svgDoc('<rect x="0" y="0" width="10" height="10" transform="translate(30 40) scale(2)" fill="#000"/>')))
      );
      const polygons = cgm.body
        .filter((e) => e.name === 'POLYGON' || e.name === 'POLYGONSET')
        .map((e) => cgmOraclePoints(e.params.replace(/\b(CLOSE)?(VIS|INVIS)\b/g, '')));
      expect(polygons.map((p) => corners(p))).toContainEqual([[30, 40], [50, 40], [50, 60], [30, 60]]);
    });

    it('rejects empty or doubled transform arguments', () => {
      for (const t of ['translate(,5)', 'translate(5,)', 'scale(2,,3)', 'rotate( , 10, 10)', 'matrix(1 0 0 1 0 0,)']) {
        expect(() => encodeEmf(svgDoc(`<rect width="10" height="10" transform="${t}"/>`)), t).toThrow(CadGeometryUnavailableError);
      }
    });

    it('rejects a malformed transform instead of dropping it', () => {
      const bad = svgDoc('<rect x="0" y="0" width="10" height="10" transform="translate(10"/>');
      expect(() => encodeEmf(bad)).toThrow(CadGeometryUnavailableError);
      expect(() => encodeEmf(bad)).toThrow(/translate\(10/);
    });
  });

  describe('viewport', () => {
    function emfFor(rootAttrs: string, body: string) {
      const buf = encodeEmf(svgDoc(body, rootAttrs));
      return { header: emfOracleRecords(buf).header, shapes: emfOraclePlayback(buf) };
    }

    it('derives the viewBox from width/height when none is given', () => {
      const { header, shapes } = emfFor('width="200" height="100"', '<rect x="150" y="50" width="40" height="40" fill="#000"/>');
      expect([header.bounds.right, header.bounds.bottom]).toEqual([200, 100]);
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[150, 50], [190, 50], [190, 90], [150, 90]]);
    });

    it('converts absolute length units to CSS pixels (96 per inch)', () => {
      const { header, shapes } = emfFor('width="2in" height="25.4mm"', '<rect x="0" y="0" width="192" height="96" fill="#000"/>');
      expect([header.bounds.right, header.bounds.bottom]).toEqual([192, 96]);
      // 2in x 25.4mm = 50.8mm x 25.4mm frame, in 0.01 mm
      expect([header.frame.right, header.frame.bottom]).toEqual([5080, 2540]);
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[0, 0], [192, 0], [192, 96], [0, 96]]);
    });

    it('uses the viewBox size when width/height are absent or relative', () => {
      for (const attrs of ['viewBox="0 0 300 150"', 'viewBox="0 0 300 150" width="100%" height="100%"']) {
        const { header } = emfFor(attrs, '<rect x="0" y="0" width="10" height="10" fill="#000"/>');
        expect([header.bounds.right, header.bounds.bottom]).toEqual([300, 150]);
      }
    });

    it('falls back to 800x600 only when neither viewBox nor width/height is given', () => {
      const { header, shapes } = emfFor('', '<rect x="700" y="500" width="50" height="50" fill="#000"/>');
      expect([header.bounds.right, header.bounds.bottom]).toEqual([800, 600]);
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[700, 500], [750, 500], [750, 550], [700, 550]]);
    });

    it('fits a viewBox of different aspect ratio with uniform scale, centred (xMidYMid meet)', () => {
      const { shapes } = emfFor('width="200" height="100" viewBox="0 0 100 100"', '<rect x="0" y="0" width="100" height="100" fill="#000"/>');
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[50, 0], [150, 0], [150, 100], [50, 100]]);
    });

    it('stretches non-uniformly when preserveAspectRatio="none"', () => {
      const { shapes } = emfFor(
        'width="200" height="100" viewBox="0 0 100 100" preserveAspectRatio="none"',
        '<rect x="0" y="0" width="100" height="100" fill="#000"/>'
      );
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[0, 0], [200, 0], [200, 100], [0, 100]]);
    });
  });

  describe('paint resolution', () => {
    function brushOf(fill: string, extra = ''): (number | null)[] {
      return emfShapes(`<rect x="10" y="10" width="20" height="20" fill="${fill}" ${extra}/>`)
        .filter((s) => s.kind === 'polygon')
        .map((s) => s.brush);
    }

    // Values from the CSS Color 4 named-colour table, authored independently of the encoder.
    const namedSamples: [string, number][] = [
      ['aliceblue', 0xf0f8ff],
      ['cornflowerblue', 0x6495ed],
      ['darkolivegreen', 0x556b2f],
      ['gainsboro', 0xdcdcdc],
      ['lightgoldenrodyellow', 0xfafad2],
      ['mediumspringgreen', 0x00fa9a],
      ['navajowhite', 0xffdead],
      ['papayawhip', 0xffefd5],
      ['rebeccapurple', 0x663399],
      ['ReBeCcAPurple', 0x663399],
      ['tomato', 0xff6347],
      ['yellowgreen', 0x9acd32],
    ];
    for (const [name, rgb] of namedSamples) {
      it(`resolves the named colour ${name}`, () => {
        expect(brushOf(name)).toEqual([rgb]);
      });
    }

    const functional: [string, number][] = [
      ['#0f8', 0x00ff88],
      ['#00FF88', 0x00ff88],
      ['#0f8f', 0x00ff88],
      ['rgb(10, 20, 30)', 0x0a141e],
      ['rgb(10 20 30)', 0x0a141e],
      ['rgb(100%, 0%, 50%)', 0xff0080],
      ['rgba(255, 0, 0, 1)', 0xff0000],
      ['hsl(120, 100%, 50%)', 0x00ff00],
      ['hsl(240deg 100% 50%)', 0x0000ff],
      ['hsl(0, 100%, 25%)', 0x800000],
      ['hsl(0.5turn, 100%, 50%)', 0x00ffff],
    ];
    for (const [value, rgb] of functional) {
      it(`resolves ${value}`, () => {
        expect(brushOf(value)).toEqual([rgb]);
      });
    }

    it('resolves currentColor from the inherited color property, initially black', () => {
      const shapes = emfShapes(
        '<g color="#ff8800"><rect x="0" y="0" width="10" height="10" fill="currentColor"/></g>' +
          '<rect x="20" y="0" width="10" height="10" fill="currentColor"/>'
      );
      expect(filledShapes(shapes).map((s) => s.brush)).toEqual([0xff8800, 0x000000]);
    });

    it('rejects url() paint servers with a typed error naming the value', async () => {
      const svg = svgDoc('<rect x="0" y="0" width="10" height="10" fill="url(#grad)"/>');
      expect(() => encodeEmf(svg)).toThrow(UnsupportedOptionError);
      expect(() => encodeWmf(svg)).toThrow(/url\(#grad\)/);
      await expect(convertFile(svg, 'svg', 'cgm', {}, 'g.svg')).rejects.toBeInstanceOf(ConversionFailedError);
    });

    it('rejects semi-transparent colours instead of dropping the alpha', () => {
      expect(() => encodeEmf(svgDoc('<rect x="0" y="0" width="10" height="10" fill="rgba(255,0,0,0.5)"/>'))).toThrow(
        UnsupportedOptionError
      );
    });

    const invalidPaints = ['bogus', 'rgb(0x10,0,0)', 'rgb(10px,0,0)', 'hsl(0x1, 50%, 50%)', '#12', 'rgb(1e,0,0)'];
    for (const value of invalidPaints) {
      for (const property of ['fill', 'stroke', 'color']) {
        it(`rejects ${property}="${value}" from attributes, inline style and stylesheets`, () => {
          for (const body of [
            `<rect width="10" height="10" ${property}="${value}"/>`,
            `<rect width="10" height="10" style="${property}: ${value}"/>`,
            `<style>.a { ${property}: ${value} }</style><rect class="a" width="10" height="10"/>`,
            `<g ${property}="${value}"><rect width="10" height="10" fill="#000"/></g>`,
          ]) {
            expect(() => encodeEmf(svgDoc(body)), body).toThrow(UnsupportedOptionError);
            expect(() => encodeEmf(svgDoc(body)), body).toThrow(property);
          }
        });
      }
    }

    it('treats transparent and none as no paint', () => {
      const shapes = emfShapes(
        '<rect x="0" y="0" width="10" height="10" fill="transparent" stroke="#ff0000"/>' +
          '<rect x="20" y="0" width="10" height="10" fill="none" stroke="#00ff00"/>'
      );
      expect(shapes.every((s) => s.brush === null)).toBe(true);
      expect(shapes.map((s) => s.pen?.color)).toEqual([0xff0000, 0x00ff00]);
    });
  });

  describe('fill geometry', () => {
    const OUTER = 'M0 0 H100 V100 H0 Z';
    const INNER_REVERSED = 'M25 25 V75 H75 V25 Z';
    const INNER_SAME = 'M25 25 H75 V75 H25 Z';

    function cgmBody(body: string) {
      return cgmOracleDocument(cgmBinaryAsClearText(encodeCgm(svgDoc(body)))).body;
    }

    it('fills open sub-paths, closing them implicitly', () => {
      for (const body of ['<path d="M10 10 L50 10 L50 50" fill="#ff0000"/>', '<polyline points="10,10 50,10 50,50" fill="#ff0000"/>']) {
        for (const shapes of [emfShapes(body), wmfShapes(body)]) {
          const filled = filledShapes(shapes);
          expect(filled.map((s) => s.brush)).toEqual([0xff0000]);
          expect(corners(filled[0].rings[0])).toEqual([[10, 10], [50, 10], [50, 50]]);
        }
        const polygons = cgmBody(body).filter((e) => e.name === 'POLYGON').map((e) => corners(cgmOraclePoints(e.params)));
        expect(polygons).toEqual([[[10, 10], [50, 10], [50, 50]]]);
      }
    });

    it('emits a multi-ring path as one even-odd shape so holes stay holes', () => {
      const body = `<path fill-rule="evenodd" d="${OUTER} ${INNER_SAME}" fill="#0000ff"/>`;
      for (const shapes of [emfShapes(body), wmfShapes(body)]) {
        const filled = filledShapes(shapes);
        expect(filled).toHaveLength(1);
        expect(filled[0].fillMode).toBe(1); // ALTERNATE
        expect(filled[0].rings.map(corners)).toEqual([
          [[0, 0], [100, 0], [100, 100], [0, 100]],
          [[25, 25], [75, 25], [75, 75], [25, 75]],
        ]);
      }
      const sets = cgmBody(body).filter((e) => e.name === 'POLYGONSET');
      expect(sets).toHaveLength(1);
      expect(cgmOraclePolygonSet(sets[0].params).map(corners)).toEqual([
        [[0, 0], [100, 0], [100, 100], [0, 100]],
        [[25, 25], [75, 25], [75, 75], [25, 75]],
      ]);
    });

    it('uses WINDING for fill-rule nonzero, inherited from a group', () => {
      const body = `<g fill-rule="nonzero"><path d="${OUTER} ${INNER_SAME}" fill="#0000ff"/></g>`;
      for (const shapes of [emfShapes(body), wmfShapes(body)]) {
        const filled = filledShapes(shapes);
        expect(filled).toHaveLength(1);
        expect(filled[0].fillMode).toBe(2);
        expect(filled[0].rings).toHaveLength(2);
      }
    });

    it('switches the polygon fill mode between shapes with different fill rules', () => {
      const body =
        `<path fill-rule="evenodd" d="${OUTER}" fill="#0000ff"/>` + `<path d="${OUTER}" fill="#00ff00"/>`;
      for (const shapes of [emfShapes(body), wmfShapes(body)]) {
        expect(filledShapes(shapes).map((s) => s.fillMode)).toEqual([1, 2]);
      }
    });

    it('accepts nonzero in CGM when even-odd gives the same result (opposite inner orientation)', () => {
      const sets = cgmBody(`<path d="${OUTER} ${INNER_REVERSED}" fill="#0000ff"/>`).filter((e) => e.name === 'POLYGONSET');
      expect(sets).toHaveLength(1);
      expect(cgmOraclePolygonSet(sets[0].params)).toHaveLength(2);
    });

    it('rejects nonzero in CGM when even-odd would open a hole that nonzero fills', () => {
      const same = svgDoc(`<path d="${OUTER} ${INNER_SAME}" fill="#0000ff"/>`);
      expect(() => encodeCgm(same)).toThrow(CadGeometryUnavailableError);
      expect(() => encodeCgm(same)).toThrow(/nonzero/);
      const star = svgDoc('<polygon points="50,0 79,90 2,35 98,35 21,90" fill="#000"/>');
      expect(() => encodeCgm(star)).toThrow(/nonzero/);
      expect(() => encodeCgm(svgDoc('<polygon fill-rule="evenodd" points="50,0 79,90 2,35 98,35 21,90" fill="#000"/>'))).not.toThrow();
    });

    it('strokes every sub-path of a filled multi-ring path', () => {
      const shapes = emfShapes(`<path fill-rule="evenodd" d="${OUTER} ${INNER_SAME}" fill="#0000ff" stroke="#ff0000"/>`);
      const stroked = shapes.filter((s) => s.pen?.color === 0xff0000);
      const strokedRings = stroked.flatMap((s) => s.rings);
      expect(strokedRings).toHaveLength(2);
    });

    it('treats a shape with neither visible fill nor stroke as no drawable geometry', () => {
      expect(() => encodeEmf(svgDoc('<line x1="0" y1="0" x2="10" y2="10"/>'))).toThrow(CadGeometryUnavailableError);
    });
  });

  describe('stroke width', () => {
    function penWidths(body: string, rootAttrs?: string): number[] {
      return [emfShapes(body, rootAttrs), wmfShapes(body, rootAttrs)].map((shapes) => {
        const pens = shapes.filter((s) => s.pen !== null).map((s) => s.pen!.width);
        expect(new Set(pens).size).toBe(1);
        return pens[0];
      });
    }

    it('scales stroke widths by the viewBox-to-device scale', () => {
      expect(penWidths('<line x1="0" y1="5" x2="10" y2="5" stroke="#000" stroke-width="1"/>', 'width="100" height="100" viewBox="0 0 10 10"')).toEqual([10, 10]);
    });

    it('scales stroke widths by element transforms', () => {
      expect(penWidths('<g transform="scale(2)"><line x1="0" y1="5" x2="10" y2="5" stroke="#000" stroke-width="3"/></g>')).toEqual([6, 6]);
    });

    it('writes CGM line widths in VDC units (LINEWIDTHMODE ABS)', () => {
      const doc = cgmOracleDocument(
        cgmBinaryAsClearText(encodeCgm(svgDoc('<line x1="0" y1="5" x2="10" y2="5" stroke="#000" stroke-width="1"/>', 'width="100" height="100" viewBox="0 0 10 10"')))
      );
      expect(doc.elements.find((e) => e.name === 'LINEWIDTHMODE')?.params).toBe('ABS');
      expect(doc.body.filter((e) => e.name === 'LINEWIDTH').map((e) => Number(e.params))).toEqual([10]);
    });

    it('treats stroke-width 0 as no stroke', () => {
      expect(() => encodeEmf(svgDoc('<line x1="0" y1="5" x2="10" y2="5" stroke="#000" stroke-width="0"/>'))).toThrow(
        CadGeometryUnavailableError
      );
    });
  });

  describe('16-bit coordinate range', () => {
    const BIG_ROOT = 'width="40000" height="20000"';
    const BIG_RECT = '<rect x="30000" y="10000" width="5000" height="5000" fill="#ff0000" stroke="#0000ff" stroke-width="100"/>';
    const EXPECTED = [[30000, 10000], [35000, 10000], [35000, 15000], [30000, 15000]];
    const TOLERANCE_PX = 2;

    function expectCornersNear(actual: [number, number][], expected: number[][]) {
      expect(actual).toHaveLength(expected.length);
      actual.forEach(([x, y], i) => {
        expect(Math.abs(x - expected[i][0])).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(Math.abs(y - expected[i][1])).toBeLessThanOrEqual(TOLERANCE_PX);
      });
    }

    it('scales the EMF logical space uniformly instead of clamping, keeping the frame size', () => {
      const buf = encodeEmf(svgDoc(BIG_RECT, BIG_ROOT));
      const header = emfOracleRecords(buf).header;
      expect([header.bounds.right, header.bounds.bottom]).toEqual([40000, 20000]);
      expect(header.frame.right).toBe(Math.round((40000 * 2540) / 96));
      const filled = filledShapes(emfOraclePlayback(buf));
      expectCornersNear(corners(filled[0].rings[0]), EXPECTED);
      expect(Math.abs(filled[0].pen!.width - 100)).toBeLessThanOrEqual(TOLERANCE_PX);
    });

    it('scales the WMF logical space via the placeable header units per inch', () => {
      const buf = encodeWmf(svgDoc(BIG_RECT, BIG_ROOT));
      const inch = buf.readUInt16LE(14);
      expect(inch).toBeLessThan(96);
      // Physical size is preserved: bbox / inch = 40000 px / 96 DPI
      expect(Math.abs(buf.readInt16LE(10) / inch - 40000 / 96)).toBeLessThan(0.02);
      const filled = filledShapes(wmfOraclePlayback(buf));
      expectCornersNear(corners(filled[0].rings[0]), EXPECTED);
      expect(Math.abs(filled[0].pen!.width - 100)).toBeLessThanOrEqual(TOLERANCE_PX);
    });

    it('scales CGM VDC coordinates into the 16-bit integer range', () => {
      const doc = cgmOracleDocument(cgmBinaryAsClearText(encodeCgm(svgDoc(BIG_RECT, BIG_ROOT))));
      const [lowerLeft, upperRight] = doc.vdcExtent;
      expect(lowerLeft.x).toBe(0);
      expect(upperRight.y).toBe(0);
      expect(upperRight.x).toBeLessThanOrEqual(32767);
      const scale = upperRight.x / 40000;
      expect(Math.abs(lowerLeft.y - 20000 * scale)).toBeLessThanOrEqual(1);
      const polygon = doc.body.find((e) => e.name === 'POLYGON')!;
      const pts = cgmOraclePoints(polygon.params).map((p) => [Math.round(p.x / scale), Math.round(p.y / scale)] as [number, number]);
      expectCornersNear(corners(pts.map(([x, y]) => ({ x, y }))), EXPECTED);
    });

    it('keeps far off-canvas geometry in place rather than clamping it', () => {
      const shapes = emfShapes('<rect x="-50000" y="10" width="10" height="10" fill="#000"/><rect x="10" y="10" width="10" height="10" fill="#000"/>');
      expectCornersNear(corners(filledShapes(shapes)[0].rings[0]), [[-50000, 10], [-49990, 10], [-49990, 20], [-50000, 20]]);
    });

    it('rejects coordinates too large to represent with a typed error', () => {
      expect(() => encodeWmf(svgDoc('<rect x="0" y="0" width="1e9" height="10" fill="#000"/>'))).toThrow(CadGeometryUnavailableError);
    });
  });

  describe('path and shape fidelity', () => {
    it('rejects malformed path data with a typed error instead of looping or dropping it', () => {
      for (const d of ['M 10', 'M 10 10 L 20', '10 10 L 20 20', 'M 0 0 L 10 x']) {
        expect(() => encodeEmf(svgDoc(`<path d="${d}" stroke="#000"/>`)), d).toThrow(CadGeometryUnavailableError);
      }
    });

    it('continues from the sub-path start after Z without a new moveto', () => {
      const ring = filledShapes(emfShapes('<path d="M10 10 H50 V50 Z L 10 90 H 30 Z" fill="#000"/>'))[0].rings;
      expect(ring.map(corners)).toEqual([
        [[10, 10], [50, 10], [50, 50]],
        [[10, 10], [10, 90], [30, 90]],
      ]);
    });

    function strokePoints(body: string): { x: number; y: number }[] {
      return emfShapes(body).filter((s) => s.pen !== null).flatMap((s) => s.rings.flat());
    }

    it('draws smooth quadratic T segments instead of dropping them', () => {
      const pts = strokePoints('<path d="M10 10 Q 30 0 50 10 T 90 10" fill="none" stroke="#000"/>');
      expect(pts[pts.length - 1]).toEqual({ x: 90, y: 10 });
      // T reflects the control point (30,0) to (70,20): the second arc bulges downwards
      expect(Math.max(...pts.filter((p) => p.x > 60 && p.x < 80).map((p) => p.y))).toBeGreaterThan(12);
    });

    it('reflects the S control point only after a cubic segment', () => {
      // After Q the first S control point equals the current point (10,50); curve midpoint is (21.25, 31.25)
      const pts = strokePoints('<path d="M0 50 Q 5 0 10 50 S 30 0 40 50" fill="none" stroke="#000"/>');
      const nearest = Math.min(...pts.map((p) => Math.hypot(p.x - 21.25, p.y - 31.25)));
      expect(nearest).toBeLessThan(1.5);
    });

    it('rounds rect corners given rx/ry', () => {
      const ring = filledShapes(emfShapes('<rect x="0" y="0" width="40" height="40" rx="10" fill="#000"/>'))[0].rings[0];
      expect(ring.length).toBeGreaterThan(8);
      expect(ring.some((p) => p.x === 0 && p.y === 0)).toBe(false);
      // Straight edges start and end one radius away from each corner
      for (const [x, y] of [[10, 0], [30, 0], [40, 10], [40, 30], [30, 40], [10, 40], [0, 30], [0, 10]]) {
        expect(ring.some((p) => p.x === x && p.y === y), `vertex (${x},${y})`).toBe(true);
      }
    });
  });

  describe('unsupported content fails closed', () => {
    const RECT = '<rect x="0" y="0" width="10" height="10" fill="#000"/>';
    const unsupportedElements: [string, string][] = [
      ['text', '<text x="10" y="10">label</text>'],
      ['tspan', '<g><tspan>label</tspan></g>'],
      ['textPath', '<textPath href="#p">label</textPath>'],
      ['image', '<image href="data:image/png;base64,AAAA" width="10" height="10"/>'],
      ['foreignObject', '<foreignObject width="10" height="10"></foreignObject>'],
      ['switch', '<switch><rect width="5" height="5"/></switch>'],
      ['unknownElement', '<unknownElement/>'],
    ];
    for (const [name, markup] of unsupportedElements) {
      it(`rejects <${name}> with a typed error naming the element`, () => {
        for (const encode of [encodeEmf, encodeWmf, encodeCgm]) {
          const err = (() => {
            try {
              encode(svgDoc(RECT + markup));
              return null;
            } catch (e) {
              return e;
            }
          })();
          expect(err).toBeInstanceOf(UnsupportedOptionError);
          expect((err as Error).message).toContain(`<${name}>`);
        }
      });
    }

    const unsupportedReferences: [string, string][] = [
      ['clip-path', '<rect x="0" y="0" width="10" height="10" clip-path="url(#c)"/>'],
      ['mask', '<g mask="url(#m)">' + RECT + '</g>'],
      ['filter', '<rect x="0" y="0" width="10" height="10" style="filter: url(#f)"/>'],
      ['marker-end', '<line x1="0" y1="0" x2="10" y2="10" stroke="#000" marker-end="url(#a)"/>'],
    ];
    for (const [property, markup] of unsupportedReferences) {
      it(`rejects ${property} references with a typed error naming the property`, async () => {
        const svg = svgDoc(markup);
        expect(() => encodeEmf(svg)).toThrow(UnsupportedOptionError);
        expect(() => encodeEmf(svg)).toThrow(new RegExp(property));
        await expect(convertFile(svg, 'svg', 'wmf', {}, 'r.svg')).rejects.toBeInstanceOf(ConversionFailedError);
      });
    }

    it('accepts non-rendering defs, title, desc, metadata, style and editor namespaces', () => {
      const shapes = emfShapes(
        '<title>t</title><desc>d</desc><metadata><x/></metadata><style></style>' +
          '<defs><clipPath id="c"><rect width="1" height="1"/></clipPath><linearGradient id="g"><stop offset="0"/></linearGradient>' +
          '<filter id="f"><feGaussianBlur stdDeviation="1"/></filter><pattern id="p" width="1" height="1"><text>x</text></pattern></defs>' +
          '<sodipodi:namedview id="nv"/>' +
          '<rect x="10" y="10" width="20" height="20" fill="#00ff00"/>'
      );
      expect(filledShapes(shapes).map((s) => s.brush)).toEqual([0x00ff00]);
    });

    it('rejects mismatched closing tags instead of guessing the tree', () => {
      expect(() => encodeEmf(svgDoc('<g><rect width="5" height="5"/></rect></g>'))).toThrow(CadGeometryUnavailableError);
    });
  });

  describe('clip paths that are not the page', () => {
    const CLIP = '<defs><clipPath id="c"><path d="M 20 20 L 80 20 L 80 60 L 20 60 Z"/></clipPath></defs>';
    const under = (drawn: string): string => `${CLIP}<g clip-path="url(#c)">${drawn}</g>`;

    it('cut a filled shape to its part inside the region, in EMF and WMF', () => {
      for (const shapes of [emfShapes(under('<rect x="10" y="30" width="50" height="50" fill="#ff0000"/>')), wmfShapes(under('<rect x="10" y="30" width="50" height="50" fill="#ff0000"/>'))]) {
        const filled = filledShapes(shapes);
        expect(filled.map((shape) => shape.brush)).toEqual([0xff0000]);
        expect(new Set(corners(filled[0].rings[0]).map(String))).toEqual(new Set(['20,30', '60,30', '60,60', '20,60']));
      }
    });

    it('cut a stroked line at the edge of the region', () => {
      const lines = emfShapes(under('<line x1="10" y1="40" x2="90" y2="40" stroke="#0000ff" stroke-width="2"/>')).filter((shape) => shape.pen !== null);
      expect(lines.map((shape) => [shape.kind, shape.pen?.color, shape.rings.map(corners)])).toEqual([['polyline', 0x0000ff, [[[20, 40], [80, 40]]]]]);
    });

    it('paint a shape with a fill and a stroke as its cut area without a pen and its cut outline as lines, so no stroke runs along the cut', () => {
      const shapes = emfShapes(under('<rect x="10" y="30" width="50" height="50" fill="#ff0000" stroke="#00ff00"/>')).filter((shape) => shape.brush !== null || shape.pen !== null);
      expect(shapes.map((shape) => [shape.kind, shape.brush, shape.pen?.color ?? null])).toEqual([
        ['polygon', 0xff0000, null],
        ['polyline', null, 0x00ff00],
      ]);
      // The outline enters the region on its top side at x = 20 and leaves it at y = 60 down its right side; the rest is outside.
      expect(shapes[1].rings.map(corners)).toEqual([
        [
          [20, 30],
          [60, 30],
          [60, 60],
        ],
      ]);
    });

    it('draw a shape that the clip hides nothing of as it is', () => {
      const shapes = filledShapes(emfShapes(under('<rect x="30" y="30" width="20" height="20" fill="#ff0000" stroke="#00ff00"/>')));
      expect(shapes.map((shape) => [shape.pen?.color, corners(shape.rings[0])])).toEqual([[0x00ff00, [[30, 30], [50, 30], [50, 50], [30, 50]]]]);
    });

    it('draw nothing of a shape wholly outside the region', () => {
      expect(filledShapes(emfShapes(under('<rect x="85" y="85" width="10" height="10" fill="#ff0000"/>') + '<rect x="0" y="0" width="5" height="5" fill="#0000ff"/>')).map((shape) => shape.brush)).toEqual([0x0000ff]);
    });

    const L_SHAPE = '<defs><clipPath id="c"><path d="M 0 0 L 100 0 L 100 40 L 40 40 L 40 80 L 0 80 Z"/></clipPath></defs>';
    const circleClip = (rule = 'nonzero'): string => `<defs><clipPath id="c"><circle clip-rule="${rule}" cx="50" cy="50" r="30"/></clipPath></defs>`;
    const areaOf = (ring: { x: number; y: number }[]): number => Math.abs(ring.reduce((total, a, i) => total + a.x * ring[(i + 1) % ring.length].y - ring[(i + 1) % ring.length].x * a.y, 0)) / 2;
    /** The 36 sides of a circle of radius 30, the polygon the reader flattens it to. */
    const CIRCLE_AREA = 0.5 * 36 * 30 * 30 * Math.sin((2 * Math.PI) / 36);

    it('cut a fill at a region that is not one convex polygon, which keeps the L of the rectangle', () => {
      const filled = filledShapes(emfShapes(`${L_SHAPE}<g clip-path="url(#c)"><rect x="10" y="10" width="80" height="80" fill="#000"/></g>`));
      expect(filled).toHaveLength(1);
      expect(new Set(corners(filled[0].rings[0]).map(String))).toEqual(new Set(['10,10', '90,10', '90,40', '40,40', '40,80', '10,80']));
    });

    it('cut a fill at a curved region, the polygon it is flattened to: the rectangle becomes the circle', () => {
      for (const shapes of [emfShapes(`${circleClip()}<g clip-path="url(#c)"><rect x="0" y="0" width="100" height="100" fill="#f00"/></g>`), wmfShapes(`${circleClip()}<g clip-path="url(#c)"><rect x="0" y="0" width="100" height="100" fill="#f00"/></g>`)]) {
        const filled = filledShapes(shapes);
        expect(filled).toHaveLength(1);
        expect(filled[0].rings).toHaveLength(1);
        // The metafile holds whole numbers, which move the area of the ring by a tenth of a percent.
        expect(Math.abs(areaOf(filled[0].rings[0]) - CIRCLE_AREA) / CIRCLE_AREA).toBeLessThan(0.01);
      }
    });

    it('cut a fill at a curved region by the rule of the fill and the rule of the clip', () => {
      const holes = (rule: string): string => `<defs><clipPath id="c"><path clip-rule="${rule}" d="M 0 0 L 100 0 L 100 100 L 0 100 Z M 20 20 L 80 20 L 80 80 L 20 80 Z"/></clipPath></defs>`;
      const drawn = '<g clip-path="url(#c)"><rect x="10" y="10" width="80" height="80" fill="#000" fill-rule="evenodd"/></g>';
      const ringsOf = (rule: string): number[] => filledShapes(emfShapes(`${holes(rule)}${drawn}`)).flatMap((shape) => shape.rings.map(areaOf));
      // Evenodd clip: the frame between the rectangles 0..100 and 20..80, of the fill 10..90 only the frame 10..90 minus 20..80, as an outer ring and a hole.
      expect(ringsOf('evenodd').sort((a, b) => b - a)).toEqual([6400, 3600]);
      // Nonzero clip: the second rectangle turns the same way, so the clip is the whole of 0..100 and the fill stays whole.
      expect(ringsOf('nonzero')).toEqual([6400]);
    });

    it('cut a fill at a region of rectangles that abut, the frame of a table, as one outer ring and one hole', () => {
      const bars = 'M 0 0 L 100 0 L 100 20 L 0 20 Z M 80 20 L 100 20 L 100 80 L 80 80 Z M 0 20 L 20 20 L 20 80 L 0 80 Z M 0 80 L 100 80 L 100 100 L 0 100 Z';
      const frame = `<defs><clipPath id="c"><path d="${bars}"/></clipPath></defs>`;
      for (const shapes of [emfShapes(`${frame}<g clip-path="url(#c)"><rect x="10" y="10" width="80" height="80" fill="#000"/></g>`), wmfShapes(`${frame}<g clip-path="url(#c)"><rect x="10" y="10" width="80" height="80" fill="#000"/></g>`)]) {
        // The fill 10..90 keeps the frame between 10..90 and 20..80: 6400 less 3600.
        expect(filledShapes(shapes).flatMap((shape) => shape.rings.map(areaOf)).sort((a, b) => b - a)).toEqual([6400, 3600]);
      }
    });

    it('keep a stroke that runs along the edge of its own curved clip whole, where the clipper drops some segments of a path on its edge', () => {
      const drawn =
        '<g clip-path="url(#c)"><circle cx="50" cy="50" r="30" fill="none" stroke="#0000ff"/><line x1="0" y1="50" x2="100" y2="50" stroke="#ff0000"/></g>';
      const lines = emfShapes(`${circleClip()}${drawn}`).filter((shape) => shape.pen !== null);
      const byColour = new Map(lines.map((shape) => [shape.pen?.color, shape.rings]));
      expect(byColour.get(0x0000ff)).toHaveLength(1);
      expect((byColour.get(0x0000ff) ?? [])[0].length).toBeGreaterThanOrEqual(36);
      expect(byColour.get(0xff0000)?.map(corners)).toEqual([[[20, 50], [80, 50]]]);
    });

    it('cut a self-intersecting fill so that its winding count is kept inside the region and nothing is painted outside it', () => {
      const bowTie = under('<path d="M 0 0 L 100 100 L 100 0 L 0 100 Z" fill="#000"/>');
      const [shape] = filledShapes(emfShapes(bowTie));
      const ring = shape.rings[0];
      expect(ring.every((p) => p.x >= 20 && p.x <= 80 && p.y >= 20 && p.y <= 60)).toBe(true);
      const winding = (x: number, y: number): number =>
        ring.reduce((count, a, i) => {
          const b = ring[(i + 1) % ring.length];
          if ((a.y <= y) === (b.y <= y)) return count;
          return a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y) > x ? count + (b.y > a.y ? 1 : -1) : count;
        }, 0);
      // The bow tie fills the left and right triangles between its diagonals and leaves the top and bottom ones empty.
      expect([winding(25, 40), winding(75, 40), winding(50, 25)].map((count) => count !== 0)).toEqual([true, true, false]);
    });
  });

  describe('<use> references', () => {
    const SQUARE_DEF = '<defs><rect id="sq" x="0" y="0" width="10" height="10"/></defs>';

    it('instantiates a referenced shape with x/y translation and inherited style', () => {
      for (const shapes of [
        emfShapes(SQUARE_DEF + '<use href="#sq" x="20" y="30" fill="#ff0000"/>'),
        wmfShapes(SQUARE_DEF + '<use xlink:href="#sq" x="20" y="30" fill="#ff0000"/>', 'xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100"'),
      ]) {
        const filled = filledShapes(shapes);
        expect(filled.map((s) => s.brush)).toEqual([0xff0000]);
        expect(corners(filled[0].rings[0])).toEqual([[20, 30], [30, 30], [30, 40], [20, 40]]);
      }
    });

    it('applies the use transform before x/y and the referenced element transform', () => {
      const shapes = emfShapes(
        '<defs><rect id="r" x="0" y="0" width="10" height="5" transform="scale(2)"/></defs>' +
          '<use href="#r" x="5" y="0" transform="translate(10 10)"/>'
      );
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[15, 10], [35, 10], [35, 20], [15, 20]]);
    });

    it('instantiates groups, nested uses and forward references, keeping the referenced element styles', () => {
      const shapes = emfShapes(
        '<use href="#pair" x="50" y="0"/>' +
          '<defs><g id="pair" fill="#0000ff"><rect x="0" y="0" width="5" height="5"/><use href="#dot" x="10"/></g>' +
          '<rect id="dot" x="0" y="0" width="5" height="5" fill="#00ff00"/></defs>'
      );
      const filled = filledShapes(shapes);
      expect(filled.map((s) => s.brush)).toEqual([0x0000ff, 0x00ff00]);
      expect(filled.map((s) => corners(s.rings[0])[0])).toEqual([[50, 0], [60, 0]]);
    });

    it('renders a referenced element that is itself visible in the tree twice', () => {
      const shapes = emfShapes('<rect id="a" x="0" y="0" width="5" height="5" fill="#000"/><use href="#a" x="10"/>');
      expect(filledShapes(shapes).map((s) => corners(s.rings[0])[0])).toEqual([[0, 0], [10, 0]]);
    });

    const failures: [string, string, RegExp][] = [
      ['a self reference', '<g id="loop"><use href="#loop"/></g>', /cycle/i],
      ['a reference cycle', '<defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/>', /cycle/i],
      ['a missing target', '<use href="#nope"/>', /#nope/],
      ['an external reference', '<use href="other.svg#shape"/>', /other\.svg#shape/],
      ['a use without href', '<use x="5"/>', /href/],
    ];
    for (const [label, body, message] of failures) {
      it(`fails closed with a typed error on ${label}`, () => {
        expect(() => encodeEmf(svgDoc(body))).toThrow(ConversionFailedError);
        expect(() => encodeEmf(svgDoc(body))).toThrow(message);
      });
    }

    it('caps exponential <use> expansion with a typed error', () => {
      let defs = '<rect id="l0" width="1" height="1"/>';
      for (let k = 1; k <= 20; k++) defs += `<g id="l${k}"><use href="#l${k - 1}"/><use href="#l${k - 1}"/></g>`;
      expect(() => encodeEmf(svgDoc(`<defs>${defs}</defs><use href="#l20"/>`))).toThrow(CadGeometryUnavailableError);
    });

    it('rejects references to non-rendering resources', () => {
      expect(() => encodeEmf(svgDoc('<defs><linearGradient id="g"/></defs><use href="#g"/>'))).toThrow(UnsupportedOptionError);
    });
  });

  describe('<style> stylesheets', () => {
    function brushes(css: string, body: string): (number | null)[] {
      return filledShapes(emfShapes(`<style>${css}</style>${body}`)).map((s) => s.brush);
    }
    const R = (attrs: string) => `<rect x="0" y="0" width="10" height="10" ${attrs}/>`;

    it('applies type, class, id, compound and comma-list selectors', () => {
      expect(brushes('rect { fill: #111111 }', R(''))).toEqual([0x111111]);
      expect(brushes('.a { fill: #ff0000 }', R('class="b a"'))).toEqual([0xff0000]);
      expect(brushes('#x { fill: #00ff00 }', R('id="x"'))).toEqual([0x00ff00]);
      expect(brushes('rect.a#x { fill: #0000ff }', R('id="x" class="a"') + R('class="a"'))).toEqual([0x0000ff, 0x000000]);
      expect(brushes('.p, .q { fill: #123456 }', R('class="p"') + R('class="q"'))).toEqual([0x123456, 0x123456]);
    });

    it('orders by specificity, then source order', () => {
      expect(brushes('#x { fill: #00ff00 } .a { fill: #ff0000 } rect { fill: #0000ff }', R('id="x" class="a"'))).toEqual([0x00ff00]);
      expect(brushes('.a { fill: #ff0000 } .b { fill: #0000ff }', R('class="a b"'))).toEqual([0x0000ff]);
    });

    it('sits above presentation attributes and below inline style, honouring !important', () => {
      expect(brushes('.a { fill: #ff0000 }', R('class="a" fill="#0000ff"'))).toEqual([0xff0000]);
      expect(brushes('.a { fill: #ff0000 }', R('class="a" style="fill: #0000ff"'))).toEqual([0x0000ff]);
      expect(brushes('.a { fill: #ff0000 !important }', R('class="a" style="fill: #0000ff"'))).toEqual([0xff0000]);
      expect(brushes('#x { fill: #00ff00 } .a { fill: #ff0000 !important }', R('id="x" class="a"'))).toEqual([0xff0000]);
    });

    it('ignores <style> markup that sits inside XML comments or foreign CDATA', () => {
      const R0 = '<rect x="0" y="0" width="10" height="10" class="a" fill="#010203"/>';
      expect(brushes('', '<!-- <style>.a { fill: #ff0000 }</style> -->' + R0)).toEqual([0x010203]);
      expect(brushes('<!-- .a { fill: #ff0000 } -->', R0)).toEqual([0x010203]);
      expect(brushes('', '<desc><![CDATA[ <style>.a { fill: #ff0000 }</style> ]]></desc>' + R0)).toEqual([0x010203]);
    });

    it('inherits stylesheet values through groups and reads CDATA and comments', () => {
      expect(brushes('<![CDATA[ /* theme */ .g { fill: #abcdef; stroke: none } ]]>', `<g class="g">${R('')}</g>`)).toEqual([0xabcdef]);
      expect(brushes('', R('fill="#010203"'))).toEqual([0x010203]);
    });

    const rejected = ['g rect { fill: red }', 'g > rect { fill: red }', 'a + b { fill: red }', 'a ~ b { fill: red }', 'rect:hover { fill: red }',
      'rect::before { fill: red }', '[fill] { fill: red }', '@media print { rect { fill: red } }', '@import url(x.css);', '@font-face { font-family: x }',
      '.a { clip-path: url(#c) }'];
    for (const css of rejected) {
      it(`rejects the stylesheet rule "${css}" with a typed error naming it`, () => {
        const svg = svgDoc(`<style>${css}</style>${R('class="a"')}`);
        expect(() => encodeEmf(svg)).toThrow(UnsupportedOptionError);
        const head = css.split('{')[0].trim().split(' ')[0];
        expect(() => encodeEmf(svg)).toThrow(head);
      });
    }
  });

  describe('paint-affecting properties', () => {
    const R = (attrs: string, x = 0) => `<rect x="${x}" y="0" width="10" height="10" fill="#000" ${attrs}/>`;

    it('skips display:none from attribute, inline style and stylesheet, including the subtree', () => {
      for (const body of [
        `<g display="none">${R('')}</g>`,
        `<g style="display:none">${R('')}</g>`,
        `<style>.h { display: none }</style><g class="h">${R('')}</g>`,
      ]) {
        expect(filledShapes(emfShapes(body + R('fill="#00ff00"', 50))).map((s) => s.brush)).toEqual([0x00ff00]);
      }
    });

    it('hides visibility:hidden elements but renders children that set visibility:visible', () => {
      const shapes = emfShapes(
        `<g visibility="hidden">${R('fill="#ff0000"')}${R('fill="#00ff00" style="visibility: visible"', 20)}</g>` +
          `<style>.v { visibility: collapse }</style>${R('class="v" fill="#0000ff"', 40)}`
      );
      expect(filledShapes(shapes).map((s) => s.brush)).toEqual([0x00ff00]);
    });

    it('accepts opacity values of exactly 1', () => {
      expect(filledShapes(emfShapes(R('opacity="1" fill-opacity="100%" style="stroke-opacity: 1"'))).length).toBe(1);
    });

    const rejected: [string, string][] = [
      ['opacity', R('opacity="0.5"')],
      ['fill-opacity', `<g fill-opacity="0.2">${R('')}</g>`],
      ['stroke-opacity', R('style="stroke-opacity: 50%"')],
      ['stroke-dasharray', R('stroke="#000" stroke-dasharray="4 2"')],
      ['paint-order', R('paint-order="stroke"')],
      ['vector-effect', R('vector-effect="non-scaling-stroke"')],
      ['mix-blend-mode', `<style>rect { mix-blend-mode: multiply }</style>${R('')}`],
      ['stroke-miterlimit', R('stroke="#000" stroke-miterlimit="0.5"')],
    ];
    for (const [property, body] of rejected) {
      it(`rejects ${property} it cannot draw with a typed error naming it`, () => {
        for (const encode of [encodeEmf, encodeWmf, encodeCgm]) {
          expect(() => encode(svgDoc(body))).toThrow(UnsupportedOptionError);
          expect(() => encode(svgDoc(body))).toThrow(property);
        }
      });
    }

    it('ignores properties without a paint effect on shapes', () => {
      const shapes = emfShapes(R('font-family="serif" letter-spacing="2" cursor="pointer" pointer-events="none" stroke-dasharray="none"'));
      expect(filledShapes(shapes).length).toBe(1);
    });

    // MS-EMF 2.1.25 / MS-WMF 2.1.1.23 PenStyle bits
    const PS_ENDCAP_ROUND = 0x0000;
    const PS_ENDCAP_SQUARE = 0x0100;
    const PS_ENDCAP_FLAT = 0x0200;
    const PS_JOIN_ROUND = 0x0000;
    const PS_JOIN_BEVEL = 0x1000;
    const PS_JOIN_MITER = 0x2000;
    const CAP_MASK = 0x0f00;
    const JOIN_MASK = 0xf000;
    const capJoinCases: [string, number, number][] = [
      ['', PS_ENDCAP_FLAT, PS_JOIN_MITER],
      ['stroke-linecap="round" stroke-linejoin="round"', PS_ENDCAP_ROUND, PS_JOIN_ROUND],
      ['stroke-linecap="square" stroke-linejoin="bevel"', PS_ENDCAP_SQUARE, PS_JOIN_BEVEL],
    ];
    for (const [attrs, cap, join] of capJoinCases) {
      it(`maps SVG caps/joins (${attrs || 'defaults butt/miter'}) to EMF and WMF pen styles`, () => {
        const body = `<polyline points="0,0 20,20 40,0" fill="none" stroke="#000" stroke-width="4" ${attrs}/>`;
        for (const shapes of [emfShapes(body), wmfShapes(body)]) {
          const pens = shapes.filter((s) => s.pen !== null).map((s) => s.pen!.style);
          expect(pens.length).toBeGreaterThan(0);
          for (const style of pens) {
            expect(style & CAP_MASK).toBe(cap);
            expect(style & JOIN_MASK).toBe(join);
          }
        }
      });
    }

    it('writes the cap and join of a pen as the line cap and line join elements of CGM version 3', () => {
      const body = svgDoc('<polyline points="0,0 20,20 40,0" fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="bevel"/>');
      const elements = cgmBinaryElements(encodeCgm(body));
      const named = (name: string) => Array.from(elements.find((e) => cgmBinaryName(e) === name)?.parameters ?? []);
      expect(named('LINECAP')).toEqual([0, 3, 0, 3]);
      expect(named('LINEJOIN')).toEqual([0, 4]);
      const square = cgmBinaryElements(encodeCgm(svgDoc('<polyline points="0,0 20,20 40,0" fill="none" stroke="#000" stroke-linecap="square"/>')));
      // ISO 8632-1 clause 7.7.37 dash cap indicator: 3 = MATCH (4 is invalid for dash cap).
      expect(Array.from(square.find((e) => cgmBinaryName(e) === 'LINECAP')?.parameters ?? [])).toEqual([0, 4, 0, 3]);
      expect(Array.from(square.find((e) => cgmBinaryName(e) === 'LINEJOIN')?.parameters ?? [])).toEqual([0, 2]);
      const butt = cgmBinaryElements(encodeCgm(svgDoc('<polyline points="0,0 20,20 40,0" fill="none" stroke="#000" stroke-linecap="butt" stroke-linejoin="round"/>')));
      expect(Array.from(butt.find((e) => cgmBinaryName(e) === 'LINECAP')?.parameters ?? [])).toEqual([0, 2, 0, 3]);
      expect(Array.from(butt.find((e) => cgmBinaryName(e) === 'LINEJOIN')?.parameters ?? [])).toEqual([0, 3]);
      // Round-trip square cap through the strict clear-text oracle (validates dash cap indicator 1..3).
      expect(cgmBinaryAsClearText(encodeCgm(svgDoc('<polyline points="0,0 20,20 40,0" fill="none" stroke="#000" stroke-linecap="square"/>')))).toContain('LINECAP 4 3;');
    });
  });

  describe('non-finite numbers', () => {
    const cases: [string, string, string?][] = [
      ['an overflowing rect coordinate', '<rect x="1e400" y="0" width="10" height="10"/>'],
      ['a NaN attribute', '<rect x="NaN" y="0" width="10" height="10"/>'],
      ['an unparseable attribute', '<circle cx="abc" cy="5" r="3"/>'],
      ['an overflowing path coordinate', '<path d="M 0 0 L 1e400 0 L 0 10 Z"/>'],
      ['a non-numeric polyline point', '<polyline points="0,0 10,NaN 20,20" stroke="#000"/>'],
      ['an overflowing transform', '<rect width="10" height="10" transform="scale(1e400)"/>'],
      ['a transform whose product overflows', '<g transform="scale(1e200)"><rect width="10" height="10" transform="scale(1e200)"/></g>'],
      ['an overflowing stroke width', '<line x1="0" y1="0" x2="5" y2="5" stroke="#000" stroke-width="1e400"/>'],
      ['an overflowing viewBox', '<rect width="10" height="10"/>', 'viewBox="0 0 1e400 10"'],
      ['an overflowing root width', '<rect width="10" height="10"/>', 'width="1e400" height="10"'],
    ];
    for (const [label, body, root] of cases) {
      it(`rejects ${label} with a typed error`, () => {
        for (const encode of [encodeEmf, encodeWmf, encodeCgm]) {
          expect(() => encode(svgDoc(body, root))).toThrow(CadGeometryUnavailableError);
        }
      });
    }
  });

  describe('fill-rule analysis budget', () => {
    it('fails fast with a typed error when a nonzero CGM fill is too complex to verify (300 strips) (hang guard; growth ratio in the perf suite)', async () => {
      // Alternate orientation so overlapping strips cancel (winding 0), forcing a full analysis. Every strip crosses
      // every other, so an unbudgeted analysis grows with the square of the strip count. The budget caps it, leaving
      // only the parse of the path text, which grows with the input: four times the strips must cost at most linear
      // time (tests/helpers/timing.ts), where the uncapped analysis takes about sixteen times as long.
      const stripDoc = (count: number) => svgDoc(`<path fill="#000" d="${strips(count)}"/>`, 'width="300" height="400"');
      const { largeResult } = await expectNoHangOnInput(
        'CGM fill analysis',
        (svg: Buffer) => settle(() => encodeCgm(svg)),
        stripDoc(STRIPS * SCALING_FACTOR)
      );
      if (largeResult.ok) throw new Error('the over-complex fill was encoded instead of refused');
      expect(largeResult.error).toBeInstanceOf(CadGeometryUnavailableError);
      expect((largeResult.error as Error).message).toMatch(/too complex/);
    }, SCALING_TEST_TIMEOUT_MS);

    const STRIPS = 150;
    const LONGEST_POINT_LIST = 1_200_000;

    function strips(count: number): string {
      const parts: string[] = [];
      for (let k = 0; k < count; k++) {
        const t = 2 * k + 1;
        parts.push(`M0 ${t} L300 ${t + 97.3} V${t + 97.8} L0 ${t + 0.5} Z`, `M${t} 0 V400 H${t + 0.5} V0 Z`);
      }
      return parts.join(' ');
    }

    it('shares one fill-rule budget across all shapes of a document, including <use> copies', () => {
      const one = svgDoc(`<path fill="#000" d="${strips(40)}"/>`, 'width="300" height="400"');
      expect(() => encodeCgm(one)).not.toThrow();
      const copies = Array.from({ length: 12 }, () => '<use href="#s"/>').join('');
      const many = svgDoc(`<defs><path id="s" fill="#000" d="${strips(40)}"/></defs>${copies}`, 'width="300" height="400"');
      expect(() => encodeCgm(many)).toThrow(/too complex/);
    });

    it('stops flattening a multi-megabyte path of cubics and arcs as soon as the vertex cap is crossed (hang guard; growth ratio in the perf suite)', async () => {
      const SEGMENTS = 250_000;
      const pathDoc = (segments: number) => {
        const parts = ['M0 0'];
        for (let k = 0; k < segments; k++) {
          parts.push(k % 2 === 0 ? 'c 40 -90 -40 90 1 0' : 'a 30 30 0 1 1 1 0');
        }
        const d = parts.join(' ');
        return { d, svg: svgDoc(`<path fill="none" stroke="#000" d="${d}"/>`, 'width="100" height="100" viewBox="0 -100 100000 200"') };
      };
      const huge = pathDoc(SEGMENTS);
      expect(huge.d.length).toBeGreaterThan(4_000_000);
      const rssBefore = process.memoryUsage().rss;
      // Both paths cross the vertex cap early, so 4x the segments is refused after about the same work.
      const { largeResult } = await expectNoHangOnInput(
        'vertex cap on a long path',
        (svg: Buffer) => settle(() => encodeEmf(svg)),
        huge.svg
      );
      const RSS_GROWTH_LIMIT = 400 * 1024 * 1024;
      expect(process.memoryUsage().rss - rssBefore).toBeLessThan(RSS_GROWTH_LIMIT);
      if (largeResult.ok) throw new Error('the over-complex path was encoded instead of refused');
      expect(largeResult.error).toBeInstanceOf(CadGeometryUnavailableError);
      expect((largeResult.error as Error).message).toMatch(/too complex/);
    }, SCALING_TEST_TIMEOUT_MS);

    it('charges polygon point lists against the vertex cap while parsing (hang guard; growth ratio in the perf suite)', async () => {
      // Single-digit coordinates keep a point at 4 characters, so the largest list the 5 MiB document limit admits
      // (about 1.3 million points) is 2.4x a list one point past the 500,000 vertex cap. A reader that parsed the
      // whole list before charging it would take 2.4x as long for the longer one; one that charges as it reads
      // stops at the cap in both. A list below the cap would be read and encoded whole, which is different work.
      const polygonDoc = (points: number) => {
        const pts = Array.from({ length: points }, (_, k) => `${k % 10},${(k * 7) % 10}`).join(' ');
        return svgDoc(`<polygon fill="#000" points="${pts}"/>`);
      };
      const { largeResult } = await expectNoHangOnInput(
        'polygon point cap',
        (svg: Buffer) => settle(() => encodeWmf(svg)),
        polygonDoc(LONGEST_POINT_LIST)
      );
      if (largeResult.ok) throw new Error('the over-complex polygon was encoded instead of refused');
      expect((largeResult.error as Error).message).toMatch(/too complex/);
    }, SCALING_TEST_TIMEOUT_MS);

    it('rejects documents that expand past the vertex cap fast (2000 copies of a 2230-vertex polygon) (hang guard; growth ratio in the perf suite)', async () => {
      const VERTICES = 2230;
      const COPIES = 2000;
      const pts = Array.from({ length: VERTICES }, (_, k) => {
        const a = (k / VERTICES) * 2 * Math.PI;
        return `${(50 + 40 * Math.cos(a)).toFixed(3)},${(50 + 40 * Math.sin(a)).toFixed(3)}`;
      }).join(' ');
      const copiesDoc = (copies: number) =>
        svgDoc(`<defs><polygon id="p" fill="#000" points="${pts}"/></defs>${Array.from({ length: copies }, () => '<use href="#p"/>').join('')}`);
      // The expansion is charged copy by copy, so 4x the copies is refused after about the same work.
      for (const encode of [encodeEmf, encodeWmf, encodeCgm]) {
        const { largeResult } = await expectNoHangOnInput(
          `vertex cap on ${encode.name}`,
          (svg: Buffer) => settle(() => encode(svg)),
          copiesDoc(COPIES * SCALING_FACTOR)
        );
        if (largeResult.ok) throw new Error('the over-complex document was encoded instead of refused');
        expect(largeResult.error).toBeInstanceOf(CadGeometryUnavailableError);
        expect((largeResult.error as Error).message).toMatch(/too complex/);
      }
    }, SCALING_TEST_TIMEOUT_MS);
  });

  describe('strict input parsing', () => {
    it('rejects element nesting deeper than the limit with a typed error, not a stack overflow', () => {
      const DEPTH = 20000;
      const deep = svgDoc('<g>'.repeat(DEPTH) + '<rect width="5" height="5"/>' + '</g>'.repeat(DEPTH));
      expect(() => encodeEmf(deep)).toThrow(CadGeometryUnavailableError);
      expect(() => encodeEmf(deep)).toThrow(/nest/);
    });

    it('counts <use> instantiation towards the nesting limit', () => {
      let defs = '<rect id="u0" width="1" height="1"/>';
      for (let k = 1; k <= 300; k++) defs += `<g id="u${k}"><use href="#u${k - 1}"/></g>`;
      expect(() => encodeEmf(svgDoc(`<defs>${defs}</defs><use href="#u300"/>`))).toThrow(/nest/);
    });

    it('accepts moderate nesting', () => {
      expect(filledShapes(emfShapes('<g>'.repeat(100) + '<rect width="5" height="5"/>' + '</g>'.repeat(100)))).toHaveLength(1);
    });

    it('rejects non-uniform scale or skew on stroked shapes, which a pen width cannot represent', () => {
      for (const t of ['scale(2 1)', 'skewX(20)', 'matrix(1 0.5 0 1 0 0)']) {
        const body = `<rect width="10" height="10" fill="#000" stroke="#f00" transform="${t}"/>`;
        for (const encode of [encodeEmf, encodeWmf, encodeCgm]) {
          expect(() => encode(svgDoc(body)), t).toThrow(UnsupportedOptionError);
        }
      }
      expect(() =>
        encodeEmf(svgDoc('<rect width="10" height="10" stroke="#f00"/>', 'width="200" height="100" viewBox="0 0 100 100" preserveAspectRatio="none"'))
      ).toThrow(/non-uniform/);
    });

    it('keeps uniform scale and rotation on stroked shapes, and any transform on unstroked fills', () => {
      expect(filledShapes(emfShapes('<rect width="10" height="10" fill="#000" stroke="#f00" transform="rotate(30) scale(3)"/>'))).toHaveLength(1);
      expect(filledShapes(emfShapes('<rect width="10" height="10" fill="#000" transform="scale(2 1) skewX(20)"/>'))).toHaveLength(1);
    });

    it('converts absolute units on shape attributes and stroke widths to user units', () => {
      const shapes = emfShapes('<rect x="1in" y="0.5in" width="10mm" height="12pt" fill="#000" stroke="#f00" stroke-width="0.25in"/>', 'width="300" height="300"');
      const filled = filledShapes(shapes)[0];
      // 1in = 96px, 10mm = 37.795px, 12pt = 16px
      expect(corners(filled.rings[0])).toEqual([[96, 48], [134, 48], [134, 64], [96, 64]]);
      expect(filled.pen!.width).toBe(24);
    });

    const rejectedLengths: [string, string, string?][] = [
      ['em on a shape attribute', '<rect x="2em" width="10" height="10"/>'],
      ['ex on stroke-width', '<line x1="0" y1="0" x2="5" y2="5" stroke="#000" stroke-width="1ex"/>'],
      ['% on a shape attribute', '<rect width="50%" height="10"/>'],
      ['an unknown unit', '<circle cx="5furlong" cy="5" r="3"/>'],
      ['trailing garbage', '<rect width="10px wide" height="10"/>'],
      ['% root width without a viewBox', '<rect width="10" height="10"/>', 'width="100%" height="100"'],
      ['em root height', '<rect width="10" height="10"/>', 'width="100" height="20em"'],
      ['an invalid root width', '<rect width="10" height="10"/>', 'width="wide" height="100"'],
    ];
    for (const [label, body, root] of rejectedLengths) {
      it(`rejects ${label} with a typed error`, () => {
        expect(() => encodeEmf(svgDoc(body, root))).toThrow(CadGeometryUnavailableError);
      });
    }

    it('rejects unexpected characters in path data', () => {
      for (const d of ['M0 0 L10 10 X 5 5 Z', 'M0 0 L10$10 L0 10 Z', 'M0 0 L10 10 L0 10 Z;', 'M0 0 L Infinity 10 L0 10 Z']) {
        expect(() => encodeEmf(svgDoc(`<path d="${d}" fill="#000"/>`)), d).toThrow(CadGeometryUnavailableError);
      }
    });
  });

  describe('pens and miter limits', () => {
    // A corner of a 30 degree spike has a miter ratio 1/sin(15deg) = 3.86; 20 degrees gives 5.76; 8 degrees 14.3.
    const spike = (deg: number, extra = '') => {
      const half = (deg / 2) * (Math.PI / 180);
      const tip = { x: 50, y: 10 };
      const len = 60;
      const a = { x: tip.x - len * Math.sin(half), y: tip.y + len * Math.cos(half) };
      const b = { x: tip.x + len * Math.sin(half), y: tip.y + len * Math.cos(half) };
      return `<polyline points="${a.x},${a.y} ${tip.x},${tip.y} ${b.x},${b.y}" fill="none" stroke="#000" stroke-width="2" ${extra}/>`;
    };

    it('creates EMF pens with EMR_EXTCREATEPEN and never writes the ambiguous EMR_SETMITERLIMIT', () => {
      for (const extra of ['', 'stroke-miterlimit="7"', 'stroke-miterlimit="4.5"']) {
        const buf = encodeEmf(svgDoc(spike(90, extra)));
        const types: number[] = [];
        for (let off = buf.readUInt32LE(4); off < buf.length; off += buf.readUInt32LE(off + 4)) types.push(buf.readUInt32LE(off));
        expect(types).not.toContain(38); // no EMR_CREATEPEN
        expect(types).not.toContain(58); // no EMR_SETMITERLIMIT: readers disagree on UInt32 vs FLOAT
        expect(types).toContain(95);
        const stroked = emfShapes(spike(90, extra)).filter((s) => s.pen !== null);
        expect(stroked.map((s) => s.miterLimit)).toEqual([null]);
        const PS_GEOMETRIC = 0x00010000;
        expect(stroked[0].pen!.style & PS_GEOMETRIC).toBe(PS_GEOMETRIC);
        expect(stroked[0].pen!.width).toBe(2);
      }
    });

    it('rejects EMF miter corners where SVG and the GDI default miter limit of 10 disagree', () => {
      expect(() => encodeEmf(svgDoc(spike(20)))).toThrow(/miter/); // 5.76: SVG bevels at 4, GDI miters at 10
      expect(() => encodeEmf(svgDoc(spike(8, 'stroke-miterlimit="20"')))).toThrow(/miter/); // 14.3
      expect(emfShapes(spike(30)).filter((s) => s.pen !== null)).toHaveLength(1);
      expect(emfShapes(spike(8)).filter((s) => s.pen !== null)).toHaveLength(1);
      expect(emfShapes(spike(20, 'stroke-miterlimit="6"')).filter((s) => s.pen !== null)).toHaveLength(1);
    });

    it('rejects WMF miter corners where SVG and the fixed GDI miter limit of 10 disagree', () => {
      expect(() => encodeWmf(svgDoc(spike(20)))).toThrow(/miter/); // ratio 5.76: SVG bevels, GDI miters
      expect(() => encodeWmf(svgDoc(spike(8, 'stroke-miterlimit="20"')))).toThrow(/miter/); // 14.3: SVG miters, GDI bevels
      expect(wmfShapes(spike(30)).filter((s) => s.pen !== null)).toHaveLength(1); // 3.86 within both limits
      expect(wmfShapes(spike(8)).filter((s) => s.pen !== null)).toHaveLength(1); // 14.3 beyond both: both bevel
      expect(wmfShapes(spike(20, 'stroke-linejoin="round"')).filter((s) => s.pen !== null)).toHaveLength(1);
    });

    it('rejects CGM miter corners beyond the SVG miter limit', () => {
      expect(() => encodeCgm(svgDoc(spike(20)))).toThrow(/miter/);
      expect(() => encodeCgm(svgDoc(spike(30)))).not.toThrow();
    });
  });

  describe('integer range overflow', () => {
    function errorOf(fn: () => unknown): unknown {
      try {
        fn();
        return null;
      } catch (e) {
        return e;
      }
    }
    const LINE = (attrs: string) => `<polyline points="10,10 50,50 90,10" fill="none" stroke="#000" ${attrs}/>`;

    const cases: [string, (b: Buffer) => Buffer, string, RegExp][] = [
      ['a WMF pen wider than 16 bits', encodeWmf, LINE('stroke-width="70000"'), /^WMF pen width 70000 /],
      ['an EMF pen wider than 32 bits', encodeEmf, LINE('stroke-width="1e300"'), /^EMF pen width 1e\+300 /],
      ['a CGM line width beyond the VDC integer range', encodeCgm, LINE('stroke-width="70000"'), /^CGM line width 70000 /],
    ];
    for (const [label, encode, body, message] of cases) {
      it(`rejects ${label} with a typed error instead of a RangeError`, () => {
        const err = errorOf(() => encode(svgDoc(body)));
        expect(err).toBeInstanceOf(ConversionFailedError);
        expect((err as Error).message).toMatch(message);
      });
    }

    it('encodes a huge stroke-miterlimit (no record holds it; the 90-degree corner mitres either way)', () => {
      const svg = svgDoc(LINE('stroke-miterlimit="5000000000"'));
      const PS_JOIN_MITER = 0x2000;
      const JOIN_MASK = 0xf000;
      for (const shapes of [emfOraclePlayback(encodeEmf(svg)), wmfOraclePlayback(encodeWmf(svg))]) {
        const stroked = shapes.filter((sh) => sh.pen !== null);
        expect(stroked).toHaveLength(1);
        expect(stroked[0].pen!.style & JOIN_MASK).toBe(PS_JOIN_MITER);
        expect(corners(stroked[0].rings[0])).toEqual([[10, 10], [50, 50], [90, 10]]);
      }
      const cgm = cgmOracleDocument(cgmBinaryAsClearText(encodeCgm(svg)));
      const polylines = cgm.body.filter((e) => e.name === 'POLYLINE').map((e) => cgmOraclePoints(e.params));
      expect(polylines).toEqual([[{ x: 10, y: 10 }, { x: 50, y: 50 }, { x: 90, y: 10 }]]);
    });

    it('rejects a WMF poly-polygon with more rings than its 16-bit count allows', () => {
      const RINGS = 65536;
      const d = Array.from({ length: RINGS }, (_, k) => `M${k % 100} ${Math.floor(k / 100) % 100} h1 v1 z`).join('');
      const err = errorOf(() => encodeWmf(svgDoc(`<path fill-rule="evenodd" fill="#000" d="${d}"/>`)));
      expect(err).toBeInstanceOf(ConversionFailedError);
      expect((err as Error).message).toMatch(/^WMF polygon count 65536 /);
    });
  });

  describe('SVG number grammar', () => {
    const rejected: [string, string, string?][] = [
      ['hex in points', '<polygon points="0x10,0 20,0 20,20" fill="#000"/>'],
      ['hex in viewBox', '<rect width="10" height="10"/>', 'viewBox="0 0 0x64 100"'],
      ['hex in stroke-miterlimit', '<polyline points="0,0 10,10 20,0" fill="none" stroke="#000" stroke-miterlimit="0x10"/>'],
      ['hex in opacity', '<rect width="10" height="10" opacity="0x1"/>'],
      ['Infinity in points', '<polygon points="0,0 Infinity,0 20,20" fill="#000"/>'],
      ['an empty viewBox entry', '<rect width="10" height="10"/>', 'viewBox="0 0  , 100"'],
      ['a blank stroke-miterlimit', '<polyline points="0,0 10,10 20,0" fill="none" stroke="#000" style="stroke-miterlimit: _"/>'],
    ];
    for (const [label, body, root] of rejected) {
      it(`rejects ${label} with a typed error`, () => {
        expect(() => encodeEmf(svgDoc(body, root))).toThrow(ConversionFailedError);
      });
    }

    it('rejects out-of-range XML character references with a typed error', () => {
      expect(() => encodeEmf(svgDoc('<rect width="10" height="10" fill="&#x110000;"/>'))).toThrow(ConversionFailedError);
      expect(() => encodeEmf(svgDoc('<rect width="10" height="10" fill="&#99999999999;"/>'))).toThrow(ConversionFailedError);
    });

    it('accepts compact SVG number lists (sign and exponent as separators)', () => {
      const shapes = emfShapes('<polygon points="10-5e0 20,0 2e1 2E1" fill="#000"/>', 'width="100" height="100" viewBox="0,-10 100,100"');
      expect(corners(filledShapes(shapes)[0].rings[0])).toEqual([[10, 5], [20, 10], [20, 30]]);
    });
  });

  describe('output size estimate', () => {
    const docs = [
      '<rect x="1" y="1" width="20" height="20" fill="#ff0000" stroke="#0000ff" stroke-width="2"/>',
      '<path fill-rule="evenodd" fill="#00ff00" stroke="#000" d="M0 0 H90 V90 H0 Z M20 20 V70 H70 V20 Z"/>',
      '<polyline points="0,0 10,30 20,0 30,30" fill="none" stroke="#123456" stroke-width="3"/><circle cx="50" cy="50" r="30" fill="#abcdef"/>',
      '<path fill="#000" d="M0 0 L-30000 5 L-29990 90 Z"/>',
    ];
    for (const [i, body] of docs.entries()) {
      it(`bounds the real output size from record counts before encoding (document ${i + 1})`, () => {
        const svg = svgDoc(body);
        expect(estimateMetafileBytes(svg, 'emf')).toBeGreaterThanOrEqual(encodeEmf(svg).length);
        expect(estimateMetafileBytes(svg, 'wmf')).toBeGreaterThanOrEqual(encodeWmf(svg).length);
        expect(estimateMetafileBytes(svg, 'cgm')).toBeGreaterThanOrEqual(encodeCgm(svg).length);
      });
    }
  });
});
