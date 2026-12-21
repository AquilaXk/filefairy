import { describe, expect, it } from 'vitest';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { UnsupportedOptionError } from '../src/lib/types';
import { parseSvgGeometries, type RgbColor, type SvgGeometryElement } from '../src/lib/conversions/svg-geometry';
import { RasterRegions } from '../src/lib/conversions/svg-raster-regions';
import { readMetafilePage } from '../src/lib/conversions/vector-metafile';
import { buildRamp, colourAt, isOpaqueOver, LEVELS_PER_STEP, MAX_STEPS, stepsBetween } from '../src/lib/conversions/svg-gradient-ramp';
import { cutByDisc, cutByHalfPlane, cutWithPolygon, halfPlaneCorners, newScratch, sidesWithin, type FlatRing } from '../src/lib/conversions/svg-gradient-cut';
import { requireRealworldSample } from './helpers/realworld-sample';

/**
 * Gradients as stepped polygons (policy 478). A gradient that is the fill of a shape is the shape in the first step's colour and then, in
 * each later step's colour, the part of it past that step's edge, so the colour of a point is that of the last polygon that holds it. The
 * tests read a page and sample that colour against the gradient itself.
 */

const stop = (offset: number, r: number, g: number, b: number, opacity = 1) => ({ offset, rgb: [r, g, b] as const, opacity });
const BLACK_TO_WHITE = buildRamp([stop(0, 0, 0, 0), stop(1, 255, 255, 255)]);

describe('the steps of a ramp', () => {
  it('cuts the colour change in equal parts of at most the levels of one step, whatever the stops', () => {
    const steps = stepsBetween(BLACK_TO_WHITE, 0, 1, MAX_STEPS);
    expect(steps.starts).toHaveLength(Math.ceil(255 / LEVELS_PER_STEP));
    expect(steps.starts[0]).toBe(0);
    for (let k = 0; k < steps.starts.length; k++) {
      const [from, to] = [steps.starts[k], steps.starts[k + 1] ?? 1];
      for (const t of [from, (from + to) / 2, to]) {
        const truth = colourAt(BLACK_TO_WHITE, t);
        expect(Math.max(...steps.colours[k].map((c, i) => Math.abs(c - truth[i])))).toBeLessThanOrEqual(LEVELS_PER_STEP);
      }
    }
  });

  it('spends no step on a flat part of a ramp and puts a boundary at a hard stop', () => {
    const hard = buildRamp([stop(0, 255, 0, 0), stop(0.5, 255, 0, 0), stop(0.5, 0, 0, 255), stop(1, 0, 0, 255)]);
    const steps = stepsBetween(hard, 0, 1, MAX_STEPS);
    expect(steps.colours).toEqual([[255, 0, 0], [0, 0, 255]]);
    expect(steps.starts[1]).toBe(0.5);
    expect(stepsBetween(buildRamp([stop(0, 9, 9, 9)]), 0, 1, MAX_STEPS).colours).toEqual([[9, 9, 9]]);
  });

  it('keeps to the number of steps it is given and takes the colour at the middle of a step', () => {
    const steps = stepsBetween(BLACK_TO_WHITE, 0, 1, 4);
    expect(steps.colours.map((c) => c[0])).toEqual([32, 96, 159, 223]);
  });

  it('reads opacity only where the shape reaches: a stop shadowed by another at its offset is not seen', () => {
    const shadowed = buildRamp([stop(0, 0, 0, 0, 0), stop(0, 255, 255, 255), stop(1, 0, 0, 0)]);
    expect(isOpaqueOver(shadowed, 0, 1)).toBe(true);
    expect(isOpaqueOver(shadowed, -0.5, 1)).toBe(false);
    expect(isOpaqueOver(buildRamp([stop(0, 0, 0, 0), stop(1, 0, 0, 0, 0.2)]), 0, 0.5)).toBe(false);
  });
});

describe('the cuts of a ring', () => {
  const square = (x: number, y: number, size: number): FlatRing => [x, y, x, y, x + size, y, x + size, y, x + size, y + size, x + size, y + size, x, y + size, x, y + size];
  /** The area of a flat ring by the shoelace formula on its device points. */
  const area = (ring: FlatRing): number => {
    let sum = 0;
    for (let i = 0; i < ring.length; i += 4) {
      const j = (i + 4) % ring.length;
      sum += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
    }
    return Math.abs(sum) / 2;
  };

  it('cuts at a half plane and says when nothing, or everything, is kept', () => {
    const [out, work] = [[] as FlatRing[0][], { points: 0 }];
    expect(cutByHalfPlane(square(0, 0, 10), out, 1, 0, -4, work)).toBe('cut');
    expect(area(out)).toBeCloseTo(60);
    expect(cutByHalfPlane(square(0, 0, 10), out, 1, 0, 1, work)).toBe('unchanged');
    expect(cutByHalfPlane(square(0, 0, 10), out, 1, 0, -11, work)).toBe('empty');
  });

  it('keeps the area of a concave ring that the line cuts into two parts, joined by edges that lie on one another', () => {
    // A U with its arms up: x from 0 to 9, the notch from 3 to 6 down to y = 4.
    const ring: FlatRing = [];
    for (const [x, y] of [[0, 0], [9, 0], [9, 9], [6, 9], [6, 4], [3, 4], [3, 9], [0, 9]]) ring.push(x, y, x, y);
    const out: FlatRing = [];
    expect(cutByHalfPlane(ring, out, 0, 1, -6, { points: 0 })).toBe('multi');
    expect(area(out)).toBeCloseTo(2 * 3 * 3);
  });

  it('says a concave ring is cut into more than one piece, and the clipper gives the pieces apart', () => {
    const ring: FlatRing = [];
    for (const [x, y] of [[0, 0], [9, 0], [9, 9], [6, 9], [6, 4], [3, 4], [3, 9], [0, 9]]) ring.push(x, y, x, y);
    // The line y = 6 crosses the two arms of the U: four crossings, so two pieces.
    expect(cutByHalfPlane(ring, [], 0, 1, -6, { points: 0 })).toBe('multi');
    const maps = { toDevice: [1, 0, 0, 1, 0, 0], toGradient: [1, 0, 0, 1, 0, 0] } as const;
    const pieces = cutWithPolygon([ring], halfPlaneCorners([ring], 0, 1, -6), 'nonzero', maps, { points: 0 });
    expect(pieces).toHaveLength(2);
    expect(pieces.map(area).sort()).toEqual([9, 9]);
  });

  it('cuts at the polygon of a disc, whose area is close to the circle', () => {
    const [out, scratch] = [[] as FlatRing, newScratch()];
    const disc = { x: 0, y: 0, radius: 10, sides: sidesWithin(10, 0.25) };
    expect(cutByDisc(square(-20, -20, 40), out, disc, scratch, { points: 0 })).toBe('cut');
    // 14 sides keep the circle within 0.25 of 10: 97 percent of its area.
    expect(area(out)).toBeGreaterThan(Math.PI * 100 * 0.96);
    expect(area(out)).toBeLessThan(Math.PI * 100);
    expect(cutByDisc(square(-2, -2, 4), out, disc, scratch, { points: 0 })).toBe('unchanged');
    expect(cutByDisc(square(30, 30, 4), out, disc, scratch, { points: 0 })).toBe('empty');
    expect(cutByDisc(square(8, 8, 4), out, disc, scratch, { points: 0 })).toBe('empty');
  });

  it('uses the sides that keep a circle within the tolerance, and no fewer than 8', () => {
    expect(sidesWithin(0.1, 0.25)).toBe(8);
    expect(sidesWithin(1000, 0.25)).toBe(141);
    for (const radius of [3, 20, 150, 2000]) {
      const sides = sidesWithin(radius, 0.25);
      expect(radius * (1 - Math.cos(Math.PI / sides))).toBeLessThanOrEqual(0.25);
    }
  });
});

const page = (body: string, defs = ''): string => `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100"><defs>${defs}</defs>${body}</svg>`;
const LINEAR = (extra = '') =>
  `<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="20" y1="0" x2="180" y2="0" ${extra}><stop offset="0" stop-color="#ff0000"/><stop offset="0.5" stop-color="#ffff00"/><stop offset="1" stop-color="#0000ff"/></linearGradient>`;

/** Whether a device point is inside a polygon element, by the even-odd rule over all its subpaths. */
function holds(element: SvgGeometryElement, x: number, y: number): boolean {
  let inside = false;
  for (const ring of element.subpaths) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [a, b] = [ring[i], ring[j]];
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
  }
  return inside;
}

/** The colour the painter's order gives a point: that of the last element that holds it. */
function paintedAt(elements: readonly SvgGeometryElement[], x: number, y: number): RgbColor | undefined {
  return elements.filter((element) => element.fill && holds(element, x, y)).pop()?.fill ?? undefined;
}

function expectWithinSteps(painted: RgbColor | undefined, truth: readonly number[]): void {
  expect(painted).toBeDefined();
  const { r, g, b } = painted as RgbColor;
  expect(Math.max(Math.abs(r - truth[0]), Math.abs(g - truth[1]), Math.abs(b - truth[2]))).toBeLessThanOrEqual(LEVELS_PER_STEP + 1);
}

describe('a linear gradient as the fill of a shape', () => {
  const doc = parseSvgGeometries(page('<rect x="10" y="10" width="180" height="80" fill="url(#g)"/>', LINEAR()));

  it('is polygons in colours of the gradient, the first the whole shape and each later one smaller', () => {
    expect(doc.elements.length).toBeGreaterThan(50);
    const widths = doc.elements.map((element) => Math.max(...element.subpaths[0].map((p) => p.x)) - Math.min(...element.subpaths[0].map((p) => p.x)));
    expect(widths[0]).toBe(180);
    expect(widths.every((width, k) => k === 0 || width <= widths[k - 1])).toBe(true);
    expect(doc.elements.every((element) => element.stroke === null && element.fill !== null)).toBe(true);
  });

  it('paints every point within a step of the gradient, before and after the axis too (pad)', () => {
    const ramp = buildRamp([stop(0, 255, 0, 0), stop(0.5, 255, 255, 0), stop(1, 0, 0, 255)]);
    for (const x of [10.5, 20, 33, 60, 99.9, 100, 140, 179, 180, 189.5]) {
      expectWithinSteps(paintedAt(doc.elements, x, 50), colourAt(ramp, (x - 20) / 160));
    }
  });

  it('follows a gradient matrix and the matrix of the shape, a rotation and a skew included', () => {
    const body = '<g transform="translate(40 0) rotate(20)"><rect x="0" y="0" width="100" height="60" fill="url(#g)"/></g>';
    const rotated = parseSvgGeometries(page(body, LINEAR('gradientTransform="matrix(0.5 0.1 -0.2 1 10 0)"')));
    const ramp = buildRamp([stop(0, 255, 0, 0), stop(0.5, 255, 255, 0), stop(1, 0, 0, 255)]);
    const [turn, [na, nb, nc, nd, ne, nf]] = [(20 * Math.PI) / 180, [0.5, 0.1, -0.2, 1, 10, 0]];
    for (const [ux, uy] of [[5, 5], [50, 30], [95, 55], [70, 10]]) {
      const [x, y] = [40 + Math.cos(turn) * ux - Math.sin(turn) * uy, Math.sin(turn) * ux + Math.cos(turn) * uy];
      // Solve [a c; b d] * g = u - (e, f) for the gradient-space abscissa, which the axis along x reads.
      const gx = ((ux - ne) * nd - (uy - nf) * nc) / (na * nd - nb * nc);
      expectWithinSteps(paintedAt(rotated.elements, x, y), colourAt(ramp, (gx - 20) / 160));
    }
  });

  it('keeps a hole of the shape a hole', () => {
    const ring = parseSvgGeometries(page('<path fill-rule="evenodd" fill="url(#g)" d="M 10 10 L 190 10 L 190 90 L 10 90 Z M 60 30 L 140 30 L 140 70 L 60 70 Z"/>', LINEAR()));
    expect(paintedAt(ring.elements, 100, 50)).toBeUndefined();
    expect(paintedAt(ring.elements, 30, 50)).toBeDefined();
    expect(paintedAt(ring.elements, 150, 50)).toBeDefined();
  });

  it('cuts a shape of several rings as one area, so a step across its hole is one outline with a notch and no seam of edges on one another', () => {
    const upright = LINEAR().replace('x1="20" y1="0" x2="180" y2="0"', 'x1="0" y1="10" x2="0" y2="90"');
    const holed = parseSvgGeometries(page('<path fill-rule="evenodd" fill="url(#g)" d="M 10 10 L 190 10 L 190 90 L 10 90 Z M 60 30 L 140 30 L 140 70 L 60 70 Z"/>', upright));
    const across = holed.elements.filter((element) => element.subpaths.length === 1 && Math.min(...element.subpaths[0].map((p) => p.y)) > 30 && Math.min(...element.subpaths[0].map((p) => p.y)) < 70);
    expect(across.length).toBeGreaterThan(5);
    for (const element of across) expect(element.subpaths[0]).toHaveLength(9);
  });

  it('gives the arms of a concave shape as separate rings where a step cuts across both, with no seam between them', () => {
    const upright = LINEAR().replace('x1="20" y1="0" x2="180" y2="0"', 'x1="0" y1="90" x2="0" y2="10"');
    const u = parseSvgGeometries(page('<path fill="url(#g)" d="M 20 90 L 100 90 L 100 10 L 70 10 L 70 60 L 50 60 L 50 10 L 20 10 Z"/>', upright));
    const split = u.elements.filter((element) => element.subpaths.length === 2);
    expect(split.length).toBeGreaterThan(10);
    // Each ring of such a step is an arm: a rectangle of 4 corners and its closing point, so no edge runs along the cut line to the other arm.
    for (const element of split) expect(element.subpaths.map((ring) => ring.length)).toEqual([5, 5]);
    expect(paintedAt(u.elements, 60, 30)).toBeUndefined();
    expect(paintedAt(u.elements, 30, 30)).toBeDefined();
  });

  it('draws only the steps a small shape reaches, the shape once when it lies in one colour', () => {
    const small = parseSvgGeometries(page('<rect x="100" y="40" width="3" height="10" fill="url(#g)"/>', LINEAR()));
    expect(small.elements.length).toBeLessThan(doc.elements.length / 10);
    const flat = parseSvgGeometries(page('<rect x="0" y="0" width="9" height="9" fill="url(#f)"/>', '<linearGradient id="f" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="0"><stop offset="0" stop-color="#123456"/><stop offset="1" stop-color="#abcdef"/></linearGradient>'));
    expect(flat.elements.map((element) => element.fill)).toEqual([{ r: 0xab, g: 0xcd, b: 0xef }]);
  });

  it('cuts to the clip first and then paints what is left', () => {
    const clipped = parseSvgGeometries(page('<g clip-path="url(#c)"><rect x="10" y="10" width="180" height="80" fill="url(#g)" stroke="#000" stroke-width="2"/></g>', `${LINEAR()}<clipPath id="c"><path d="M 20 20 L 100 20 L 60 80 Z"/></clipPath>`));
    const filled = clipped.elements.filter((element) => element.fill);
    expect(filled.length).toBeGreaterThan(10);
    expect(paintedAt(filled, 150, 50)).toBeUndefined();
    expectWithinSteps(paintedAt(filled, 60, 40), colourAt(buildRamp([stop(0, 255, 0, 0), stop(0.5, 255, 255, 0), stop(1, 0, 0, 255)]), 40 / 160));
  });

  it('paints the stroke of the shape over the steps of its fill, as one pen outline', () => {
    const stroked = parseSvgGeometries(page('<rect x="10" y="10" width="180" height="80" fill="url(#g)" stroke="#000" stroke-width="2"/>', LINEAR()));
    expect(stroked.elements.filter((element) => element.stroke)).toHaveLength(1);
    expect(stroked.elements[stroked.elements.length - 1].stroke).toEqual({ r: 0, g: 0, b: 0 });
    expect(stroked.elements[stroked.elements.length - 1].fill).toBeNull();
  });
});

describe('a radial gradient as the fill of a shape', () => {
  const RADIAL = (extra = '') =>
    `<radialGradient id="r" gradientUnits="userSpaceOnUse" cx="100" cy="50" r="60" fx="80" fy="40" ${extra}><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#000080"/></radialGradient>`;
  const ramp = buildRamp([stop(0, 255, 255, 255), stop(1, 0, 0, 128)]);
  /** The offset of a point of the gradient with a focal point inside its circle: the share of the way from the focus to the circle. */
  const offsetOf = (x: number, y: number): number => {
    const [dx, dy, qx, qy] = [20, 10, x - 80, y - 40];
    const a = dx * dx + dy * dy - 3600;
    const along = qx * dx + qy * dy;
    return (along - Math.sqrt(along * along - a * (qx * qx + qy * qy))) / a;
  };

  it('paints every point within a step of the gradient, inside the circle and past it (pad)', () => {
    const doc = parseSvgGeometries(page('<rect x="10" y="5" width="180" height="90" fill="url(#r)"/>', RADIAL()));
    for (const [x, y] of [[80, 40], [95, 45], [100, 50], [120, 30], [40, 80], [170, 20], [12, 6], [188, 94]]) {
      expectWithinSteps(paintedAt(doc.elements, x, y), colourAt(ramp, offsetOf(x, y)));
    }
  });

  it('follows a matrix that stretches the circle into an ellipse', () => {
    const doc = parseSvgGeometries(page('<rect x="10" y="5" width="180" height="90" fill="url(#r)"/>', RADIAL('gradientTransform="matrix(1.5 0 0.3 0.6 -40 10)"')));
    const [a, b, c, d, e, f] = [1.5, 0, 0.3, 0.6, -40, 10];
    for (const [x, y] of [[100, 40], [60, 30], [150, 70], [30, 20]]) {
      const det = a * d - b * c;
      const [gx, gy] = [((x - e) * d - (y - f) * c) / det, (-(x - e) * b + (y - f) * a) / det];
      expectWithinSteps(paintedAt(doc.elements, x, y), colourAt(ramp, offsetOf(gx, gy)));
    }
  });

  it('draws a shape that lies far from the centre in few steps, and none of the steps inside it', () => {
    const near = parseSvgGeometries(page('<rect x="10" y="5" width="180" height="90" fill="url(#r)"/>', RADIAL()));
    const far = parseSvgGeometries(page('<rect x="170" y="80" width="10" height="10" fill="url(#r)"/>', RADIAL()));
    expect(far.elements.length).toBeLessThan(near.elements.length / 3);
  });
});

describe('a gradient the reader does not step', () => {
  const REFUSED: readonly [string, string][] = [
    ['units relative to the box of the shape', '<linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>'],
    ['a spread that repeats', LINEAR('spreadMethod="repeat"')],
    ['stops taken from another gradient', LINEAR('xlink:href="#other"')],
    ['a focal point outside the circle', '<radialGradient id="g" gradientUnits="userSpaceOnUse" cx="50" cy="50" r="10" fx="90" fy="50"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></radialGradient>'],
    ['a stop that is not opaque where the shape is', '<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="200" y2="0"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f" stop-opacity="0.2"/></linearGradient>'],
    ['a matrix that cannot be inverted', LINEAR('gradientTransform="matrix(0 0 0 0 0 0)"')],
  ];

  for (const [what, defs] of REFUSED) {
    it(`refuses ${what} as a paint server, and a region of the page takes it`, () => {
      const body = '<rect x="10" y="10" width="180" height="80" fill="url(#g)"/>';
      expect(() => parseSvgGeometries(page(body, defs))).toThrow(UnsupportedOptionError);
      expect(() => parseSvgGeometries(page(body, defs))).toThrow(/paint server/);
      const regions = new RasterRegions();
      expect(parseSvgGeometries(page(body, defs), { rasterRegions: regions }).elements).toHaveLength(0);
      expect(regions.rects).toHaveLength(1);
      expect([...regions.kinds]).toEqual(['paint-server']);
    });
  }

  it('leaves a gradient on a stroke, and any gradient when the pens are centre lines, as a refusal', () => {
    expect(() => parseSvgGeometries(page('<path d="M 0 0 L 90 90" stroke="url(#g)" fill="none"/>', LINEAR()))).toThrow(/paint server/);
    expect(() => parseSvgGeometries(page('<rect width="9" height="9" fill="url(#g)"/>', LINEAR()), { pens: 'centre-line' })).toThrow(/paint server/);
  });

  it('refuses a shape whose steps hold more vertices than the page has left, and not the page', () => {
    // A sawtooth of 6,000 teeth across the whole axis: about 180 steps, each keeping a share of the teeth, past the 500,000 vertices of a page.
    const teeth = Array.from({ length: 6000 }, (_, i) => `${(10 + (180 * i) / 6000).toFixed(3)} ${i % 2 === 0 ? 10 : 90}`).join(' L ');
    const body = `<path d="M ${teeth} Z" fill="url(#g)"/>`;
    expect(() => parseSvgGeometries(page(body, LINEAR()))).toThrow(/more vertices than the page has left/);
    const regions = new RasterRegions();
    expect(parseSvgGeometries(page(body, LINEAR()), { rasterRegions: regions }).elements).toHaveLength(0);
    expect(regions.rects).toHaveLength(1);
  });
});

describe('a page of gradients written by the metafile writers', () => {
  const svg = Buffer.from(page('<rect x="0" y="0" width="200" height="100" fill="#fff"/><rect x="10" y="10" width="180" height="80" fill="url(#g)"/>', LINEAR()));

  it('needs no picture for a gradient in user space, in EMF, WMF and CGM', () => {
    for (const format of ['emf', 'wmf', 'cgm'] as const) {
      const written = readMetafilePage(svg, format);
      expect(written.regions, format).toHaveLength(0);
      expect(written.write([]).length, format).toBeGreaterThan(1000);
    }
  });

  it('still needs one for a gradient it does not step', () => {
    const boxed = Buffer.from(page('<rect x="10" y="10" width="180" height="80" fill="url(#g)"/>', '<linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>'));
    expect(readMetafilePage(boxed, 'emf').regions).toHaveLength(1);
  });

  it('clips zero-opacity gradient wings cleanly without assuming a backdrop colour', () => {
    const winged =
      '<linearGradient id="w" gradientUnits="userSpaceOnUse" x1="50" y1="0" x2="150" y2="0">' +
      '<stop offset="0" stop-color="#000" stop-opacity="0"/>' +
      '<stop offset="0" stop-color="#ff0000" stop-opacity="1"/>' +
      '<stop offset="1" stop-color="#0000ff" stop-opacity="1"/>' +
      '<stop offset="1" stop-color="#000" stop-opacity="0"/>' +
      '</linearGradient>';
    const doc = parseSvgGeometries(page('<rect x="0" y="10" width="200" height="80" fill="url(#w)"/>', winged));
    expect(paintedAt(doc.elements, 20, 50)).toBeUndefined();
    expect(paintedAt(doc.elements, 180, 50)).toBeUndefined();
    expectWithinSteps(paintedAt(doc.elements, 55, 50), [242, 0, 13]);
    expectWithinSteps(paintedAt(doc.elements, 100, 50), [128, 0, 128]);
    expectWithinSteps(paintedAt(doc.elements, 145, 50), [13, 0, 242]);
  });

  it('composites a fading gradient over a provably uniform prior opaque backdrop, and refuses when an earlier shape overlaps it', () => {
    const fading =
      '<linearGradient id="fade" gradientUnits="userSpaceOnUse" x1="20" y1="0" x2="180" y2="0">' +
      '<stop offset="0" stop-color="#0000ff" stop-opacity="0.8"/>' +
      '<stop offset="1" stop-color="#ff0000" stop-opacity="0.2"/>' +
      '</linearGradient>';
    const overWhite = parseSvgGeometries(
      page('<rect x="0" y="0" width="200" height="100" fill="#ffffff"/><rect x="20" y="10" width="160" height="80" fill="url(#fade)"/>', fading)
    );
    // At t = 0.5 (x = 100): c = (127.5, 0, 127.5), a = 0.5 over white (255, 255, 255) => (191.25, 127.5, 191.25).
    expectWithinSteps(paintedAt(overWhite.elements, 100, 50), [191.25, 127.5, 191.25]);
    // At t = 0 (x = 21): a = 0.8 of blue over white => (51, 51, 255).
    expectWithinSteps(paintedAt(overWhite.elements, 21, 50), [54, 52, 253]);

    // An intervening stroke across the gradient makes the backdrop non-uniform, so it must refuse to bitmap fallback.
    const obstructed = page(
      '<rect x="0" y="0" width="200" height="100" fill="#ffffff"/>' +
        '<line x1="20" y1="50" x2="180" y2="50" stroke="#000000" stroke-width="2"/>' +
        '<rect x="20" y="10" width="160" height="80" fill="url(#fade)"/>',
      fading
    );
    expect(() => parseSvgGeometries(obstructed)).toThrow(UnsupportedOptionError);
    expect(() => parseSvgGeometries(obstructed)).toThrow(/paint server/);

    // A self-intersecting bowtie does not cover the rectangle uniformly and must refuse.
    const bowtie = page(
      '<polygon points="0,0 200,100 0,100 200,0" fill="#ffffff"/><rect x="20" y="10" width="160" height="80" fill="url(#fade)"/>',
      fading
    );
    expect(() => parseSvgGeometries(bowtie)).toThrow(/paint server/);

    // Degenerate zero-length semi-transparent gradients (from === to) must refuse without a backdrop, never vanish or render opaque.
    for (const lastOffset of ['0.5', '1']) {
      const deg = `<linearGradient id="deg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="0"><stop offset="0" stop-color="#f00" stop-opacity="0.5"/><stop offset="${lastOffset}" stop-color="#00f" stop-opacity="0.5"/></linearGradient>`;
      expect(() => parseSvgGeometries(page('<rect x="0" y="0" width="20" height="20" fill="url(#deg)"/>', deg))).toThrow(/paint server/);
      const overBg = parseSvgGeometries(page('<rect x="0" y="0" width="20" height="20" fill="#ffffff"/><rect x="0" y="0" width="20" height="20" fill="url(#deg)"/>', deg));
      expectWithinSteps(paintedAt(overBg.elements, 10, 10), [127.5, 127.5, 255]);
    }
  });

  it('inherits stops and attributes along valid href/xlink:href gradient chains and fails closed on cycles or excessive depth', () => {
    const chainedDefs =
      '<linearGradient id="stops"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient>' +
      '<linearGradient id="coords" xlink:href="#stops" gradientUnits="userSpaceOnUse" x1="20" y1="0" x2="180" y2="0"/>' +
      '<linearGradient id="g" href="#coords"/>';
    const doc = parseSvgGeometries(page('<rect x="20" y="10" width="160" height="80" fill="url(#g)"/>', chainedDefs));
    expectWithinSteps(paintedAt(doc.elements, 21, 50), [254, 0, 1]);
    expectWithinSteps(paintedAt(doc.elements, 100, 50), [128, 0, 128]);
    expectWithinSteps(paintedAt(doc.elements, 179, 50), [1, 0, 254]);

    // Cyclic href chain fails closed.
    const cyclic =
      '<linearGradient id="a" xlink:href="#b" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"/>' +
      '<linearGradient id="b" xlink:href="#a"/>';
    expect(() => parseSvgGeometries(page('<rect x="0" y="0" width="100" height="50" fill="url(#a)"/>', cyclic))).toThrow(/cyclic/);

    // Chain deeper than 16 hops fails closed.
    const deep: string[] = ['<linearGradient id="g0"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>'];
    for (let i = 1; i <= 18; i++) {
      deep.push(`<linearGradient id="g${i}" href="#g${i - 1}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"/>`);
    }
    expect(() => parseSvgGeometries(page('<rect x="0" y="0" width="100" height="50" fill="url(#g18)"/>', deep.join('')))).toThrow(/depth limit/);
  });

  it('converts real svgz okular-checkmark.svgz (xlink:href + semi-transparent gradient) to emf, wmf, and dxf', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, 'okular-checkmark.svgz');
    for (const tgt of ['emf', 'wmf', 'dxf'] as const) {
      const res = await dispatchConversion(bytes, 'svgz', tgt, {}, 'okular-checkmark.svgz');
      expect(res.size, `svgz->${tgt}`).toBeGreaterThan(1000);
    }
  });

  it('keeps svg -> emf/wmf fail-closed on comment-spoofed IDs, non-paint-server targets, and cyclic/dangling/deep gradient hrefs', async () => {
    const cases: Array<[string, string, RegExp]> = [
      ['comment-spoofed id', page('<!-- id="missing" --><rect x="0" y="0" width="50" height="50" fill="url(#missing)"/>'), /url\(#missing\)/],
      ['non-paint-server id', page('<rect id="notgrad" x="0" y="0" width="10" height="10"/><rect x="0" y="0" width="50" height="50" fill="url(#notgrad)"/>'), /url\(#notgrad\)/],
      [
        'cyclic href',
        page(
          '<rect x="0" y="0" width="50" height="50" fill="url(#a)"/>',
          '<linearGradient id="a" xlink:href="#b" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"/><linearGradient id="b" xlink:href="#a"/>'
        ),
        /cyclic/,
      ],
      [
        'cyclic href after valid semi-transparent rect',
        page(
          '<rect x="0" y="0" width="20" height="20" fill="rgba(255,0,0,0.5)"/><rect x="30" y="0" width="50" height="50" fill="url(#a)"/>',
          '<linearGradient id="a" xlink:href="#b" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"/><linearGradient id="b" xlink:href="#a"/>'
        ),
        /cyclic/,
      ],
      [
        'dangling href',
        page(
          '<rect x="0" y="0" width="50" height="50" fill="url(#a)"/>',
          '<linearGradient id="a" xlink:href="#missing" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"/>'
        ),
        /another gradient/,
      ],
      [
        'excessive href depth',
        page(
          '<rect x="0" y="0" width="50" height="50" fill="url(#g18)"/>',
          '<linearGradient id="g0"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>' +
            Array.from({ length: 18 }, (_, i) => `<linearGradient id="g${i + 1}" href="#g${i}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"/>`).join('')
        ),
        /depth limit/,
      ],
    ];
    for (const [label, svg, expectedPattern] of cases) {
      for (const tgt of ['emf', 'wmf'] as const) {
        const err = await dispatchConversion(Buffer.from(svg), 'svg', tgt, {}, 'bad.svg').then(
          () => null,
          (caught: unknown) => caught as Error
        );
        expect(err, `${label} -> ${tgt}`).toBeInstanceOf(Error);
        expect(err!.message, `${label} -> ${tgt}`).toMatch(expectedPattern);
      }
    }
  });
});
