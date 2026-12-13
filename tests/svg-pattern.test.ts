import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseSvgGeometries, type RgbColor, type SvgGeometryElement } from '../src/lib/conversions/svg-geometry';
import { RasterRegions } from '../src/lib/conversions/svg-raster-regions';
import { decodeSmallPngSync, mergeGridRects } from '../src/lib/conversions/svg-pattern-tile';
import { readMetafilePage } from '../src/lib/conversions/vector-metafile';
import { UnsupportedOptionError } from '../src/lib/types';

function page(body: string, defs: string, width = 200, height = 100): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${defs}</defs>${body}</svg>`;
}

/** Builds a valid non-interlaced RGBA PNG data URI from a tiny pixel grid. */
function makePngDataUri(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]): string {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      raw[row + 1 + x * 4] = r;
      raw[row + 1 + x * 4 + 1] = g;
      raw[row + 1 + x * 4 + 2] = b;
      raw[row + 1 + x * 4 + 3] = a;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function insideElement(el: SvgGeometryElement, x: number, y: number): boolean {
  let winding = 0;
  for (const ring of el.subpaths) {
    for (let i = 0; i < ring.length - 1; i++) {
      const [a, b] = [ring[i], ring[i + 1]];
      if (a.y === b.y || (a.y <= y) === (b.y <= y)) continue;
      if (a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y) < x) winding += b.y > a.y ? 1 : -1;
    }
  }
  return el.fillRule === 'evenodd' ? (winding & 1) !== 0 : winding !== 0;
}

function fillAt(elements: readonly SvgGeometryElement[], x: number, y: number): RgbColor | undefined {
  let colour: RgbColor | undefined;
  for (const el of elements) {
    if (el.fill && insideElement(el, x, y)) colour = el.fill;
  }
  return colour;
}

const POPPLER_FILTERS =
  '<filter id="filter-remove-color"><feColorMatrix values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 1 0"/></filter>' +
  '<filter id="filter-color-to-alpha"><feColorMatrix values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0.2126 0.7152 0.0722 0 0"/></filter>';

describe('small PNG tile decoder and rectangle merger', () => {
  it('decodes valid tiny PNGs and merges contiguous runs vertically into maximal disjoint rectangles', () => {
    const uri = makePngDataUri(4, 4, (x, y) => (x >= 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const decoded = decodeSmallPngSync(uri);
    expect(decoded).not.toBeNull();
    expect(decoded?.width).toBe(4);
    expect(decoded?.height).toBe(4);
    const rects = mergeGridRects(4, 4, (x, y) => (decoded?.rgba[(y * 4 + x) * 4] ?? 255) === 0);
    expect(rects).toEqual([{ x0: 2, y0: 0, x1: 4, y1: 4 }]);
  });

  it('rejects oversized PNGs, corrupt headers, and PNG zip bombs failing closed', () => {
    const tooWide = makePngDataUri(33, 4, () => [0, 0, 0, 255]);
    expect(decodeSmallPngSync(tooWide)).toBeNull();
    expect(decodeSmallPngSync('data:image/png;base64,AAAA')).toBeNull();
    // Craft a valid 32x32 IHDR whose IDAT inflates to far more bytes than 32 * (32*4 + 1) = 4,128 bytes.
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(32, 0);
    ihdr.writeUInt32BE(32, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const bombPayload = zlib.deflateSync(Buffer.alloc(200_000));
    const chunk = (type: string, data: Buffer): Buffer => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(type, 4, 4, 'ascii');
      data.copy(out, 8);
      return out;
    };
    const bombPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', bombPayload),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(decodeSmallPngSync(`data:image/png;base64,${bombPng.toString('base64')}`)).toBeNull();
  });
});

describe('SVG tiling <pattern> paint servers', () => {
  it('expands a pure vector filled and stroked pattern clipped to a rectangle and keeps the target stroke on top', () => {
    const defs =
      '<pattern id="p" patternUnits="userSpaceOnUse" x="0" y="0" width="20" height="20" viewBox="0 0 20 20">' +
      '<rect x="0" y="0" width="20" height="20" fill="#ffffff"/>' +
      '<rect x="0" y="0" width="10" height="10" fill="#ff0000"/>' +
      '<path d="M 0 0 L 20 20" fill="none" stroke="#0000ff" stroke-width="1"/>' +
      '</pattern>';
    const doc = parseSvgGeometries(page('<rect x="10" y="10" width="50" height="30" fill="url(#p)" stroke="#000000" stroke-width="2"/>', defs));
    // Tile (0,0) red [0..10,0..10] sits outside the rect; tile (1,1) red [20..30,20..30] is inside; (15,15) is white.
    expect(fillAt(doc.elements, 25, 25)).toEqual({ r: 255, g: 0, b: 0 });
    expect(fillAt(doc.elements, 15, 15)).toEqual({ r: 255, g: 255, b: 255 });
    expect(fillAt(doc.elements, 5, 15)).toBeUndefined();
    expect(fillAt(doc.elements, 65, 25)).toBeUndefined();
    const strokes = doc.elements.filter((el) => el.stroke !== null);
    expect(strokes.some((el) => el.stroke?.b === 255)).toBe(true);
    expect(doc.elements[doc.elements.length - 1].stroke).toEqual({ r: 0, g: 0, b: 0 });
  });

  it('does not promote a concave first tile polygon to a full-tile background', () => {
    const defs =
      '<pattern id="concave" patternUnits="userSpaceOnUse" x="0" y="0" width="20" height="20">' +
      '<path d="M 0 0 L 20 0 L 20 20 L 10 20 L 10 10 L 0 10 Z" fill="#00aa00"/>' +
      '</pattern>';
    const doc = parseSvgGeometries(page('<rect x="0" y="0" width="40" height="40" fill="url(#concave)"/>', defs));
    expect(fillAt(doc.elements, 5, 5)).toEqual({ r: 0, g: 170, b: 0 });
    expect(fillAt(doc.elements, 5, 15)).toBeUndefined();
    expect(fillAt(doc.elements, 15, 15)).toEqual({ r: 0, g: 170, b: 0 });
  });

  it('clips a tiling pattern cleanly to a holed (concave/multi-ring) target shape', () => {
    const defs =
      '<pattern id="hatch" patternUnits="userSpaceOnUse" x="0" y="0" width="10" height="10">' +
      '<rect x="0" y="0" width="10" height="10" fill="#eeeeee"/>' +
      '<path d="M 0 5 L 10 5" fill="none" stroke="#111111" stroke-width="1"/>' +
      '</pattern>';
    const donut = '<path fill-rule="evenodd" fill="url(#hatch)" d="M 10 10 L 90 10 L 90 90 L 10 90 Z M 30 30 L 70 30 L 70 70 L 30 70 Z"/>';
    const doc = parseSvgGeometries(page(donut, defs));
    expect(fillAt(doc.elements, 20, 20)).toEqual({ r: 238, g: 238, b: 238 });
    expect(fillAt(doc.elements, 50, 50)).toBeUndefined();
    // Every tiled stroke segment must lie outside the inner hole (30..70, 30..70).
    const hatchStrokes = doc.elements.filter((el) => el.stroke !== null);
    expect(hatchStrokes.length).toBeGreaterThan(0);
    for (const el of hatchStrokes) {
      for (const line of el.subpaths) {
        const midX = (line[0].x + line[line.length - 1].x) / 2;
        const midY = (line[0].y + line[line.length - 1].y) / 2;
        expect(midX > 30.1 && midX < 69.9 && midY > 30.1 && midY < 69.9).toBe(false);
      }
    }
  });

  it('expands Poppler bilevel luminance-masked stipple patterns with exact polarity', () => {
    // White pixel (x < 4) => luminance 1 => mask 1 => black foreground; black pixel (x >= 4) => mask 0 => white background.
    const pngUri = makePngDataUri(8, 8, (x) => (x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const defs =
      POPPLER_FILTERS +
      `<image id="img" x="0" y="0" width="8" height="8" xlink:href="${pngUri}"/>` +
      '<mask id="m"><g filter="url(#filter-remove-color)"><use xlink:href="#img" filter="url(#filter-color-to-alpha)"/></g></mask>' +
      '<clipPath id="c"><rect x="0" y="0" width="8" height="8"/></clipPath>' +
      '<g id="src" clip-path="url(#c)">' +
      '<rect x="-10" y="-10" width="100" height="100" fill="rgb(100%,100%,100%)"/>' +
      '<g mask="url(#m)"><rect x="-10" y="-10" width="100" height="100" fill="rgb(0%,0%,0%)"/></g>' +
      '</g>' +
      '<pattern id="stipple" patternUnits="userSpaceOnUse" x="0" y="0" width="8" height="8" viewBox="0 0 8 8"><use xlink:href="#src"/></pattern>';
    const doc = parseSvgGeometries(page('<rect x="0" y="0" width="32" height="16" fill="url(#stipple)"/>', defs));
    expect(fillAt(doc.elements, 2, 4)).toEqual({ r: 0, g: 0, b: 0 });
    expect(fillAt(doc.elements, 6, 4)).toEqual({ r: 255, g: 255, b: 255 });
    expect(fillAt(doc.elements, 10, 4)).toEqual({ r: 0, g: 0, b: 0 });
    expect(fillAt(doc.elements, 14, 4)).toEqual({ r: 255, g: 255, b: 255 });
  });

  it('expands small opaque 2-colour PNG pattern tiles into dominant background plus merged foreground boxes', () => {
    const pngUri = makePngDataUri(4, 4, (x, y) => ((x + y) % 2 === 0 ? [252, 1, 40, 255] : [6, 61, 232, 255]));
    const defs =
      `<image id="tileImg" x="0" y="0" width="4" height="4" xlink:href="${pngUri}"/>` +
      '<pattern id="chk" patternUnits="userSpaceOnUse" x="0" y="0" width="4" height="4"><use xlink:href="#tileImg"/></pattern>';
    const doc = parseSvgGeometries(page('<rect x="0" y="0" width="16" height="8" fill="url(#chk)"/>', defs));
    expect(fillAt(doc.elements, 0.5, 0.5)).toEqual({ r: 252, g: 1, b: 40 });
    expect(fillAt(doc.elements, 1.5, 0.5)).toEqual({ r: 6, g: 61, b: 232 });
    expect(fillAt(doc.elements, 5.5, 4.5)).toEqual({ r: 6, g: 61, b: 232 });
  });

  it('writes pattern-filled pages to EMF, WMF, and CGM with zero bitmap regions', () => {
    const defs =
      '<pattern id="p" patternUnits="userSpaceOnUse" x="0" y="0" width="10" height="10">' +
      '<rect x="0" y="0" width="10" height="10" fill="#ffffff"/>' +
      '<rect x="0" y="0" width="5" height="5" fill="#224488"/>' +
      '</pattern>';
    const svg = Buffer.from(page('<rect x="10" y="10" width="80" height="40" fill="url(#p)"/>', defs));
    for (const format of ['emf', 'wmf', 'cgm'] as const) {
      const meta = readMetafilePage(svg, format);
      expect(meta.regions, format).toHaveLength(0);
      expect(meta.write([]).length, format).toBeGreaterThan(200);
    }
  });

  it('keeps overlapping same-colour primitives and evenodd target backgrounds solid instead of XORing holes', () => {
    const overlapDefs =
      '<pattern id="ov" patternUnits="userSpaceOnUse" width="20" height="20">' +
      '<rect x="0" y="0" width="14" height="14" fill="#ff0000"/>' +
      '<rect x="6" y="6" width="14" height="14" fill="#ff0000"/>' +
      '</pattern>';
    const overlapDoc = parseSvgGeometries(page('<rect x="0" y="0" width="40" height="20" fill="url(#ov)"/>', overlapDefs));
    // (10, 10) sits inside BOTH overlapping red rects and must stay solid red, not XORed transparent.
    expect(fillAt(overlapDoc.elements, 10, 10)).toEqual({ r: 255, g: 0, b: 0 });
    expect(fillAt(overlapDoc.elements, 30, 10)).toEqual({ r: 255, g: 0, b: 0 });

    const bgDefs =
      '<pattern id="bg" patternUnits="userSpaceOnUse" width="20" height="20">' +
      '<rect x="0" y="0" width="20" height="20" fill="#ff0000"/>' +
      '<rect x="5" y="5" width="10" height="10" fill="#ff0000"/>' +
      '</pattern>';
    const bgDoc = parseSvgGeometries(page('<path fill-rule="evenodd" d="M 0 0 L 20 0 L 20 20 L 0 20 Z" fill="url(#bg)"/>', bgDefs));
    expect(fillAt(bgDoc.elements, 10, 10)).toEqual({ r: 255, g: 0, b: 0 });
  });

  it('honours presentation attributes inherited from <pattern>, remove-color masks, convex masked children, and rotated tile images', () => {
    // Inherited fill on <pattern> applies to children lacking an explicit fill.
    const inheritedDefs = '<pattern id="inh" patternUnits="userSpaceOnUse" width="10" height="10" fill="#228833"><rect x="0" y="0" width="5" height="5"/></pattern>';
    const inheritedDoc = parseSvgGeometries(page('<rect x="0" y="0" width="20" height="10" fill="url(#inh)"/>', inheritedDefs));
    expect(fillAt(inheritedDoc.elements, 2, 2)).toEqual({ r: 0x22, g: 0x88, b: 0x33 });
    expect(fillAt(inheritedDoc.elements, 7, 7)).toBeUndefined();

    // remove-color alone maps RGB->white while keeping alpha, so black opaque pixels pass through the mask (opacity 1).
    const blackAlphaPng = makePngDataUri(4, 4, (x) => (x < 2 ? [0, 0, 0, 255] : [255, 255, 255, 0]));
    const rcDefs =
      POPPLER_FILTERS +
      `<image id="rcImg" width="4" height="4" xlink:href="${blackAlphaPng}"/>` +
      '<mask id="rcMask"><g filter="url(#filter-remove-color)"><use xlink:href="#rcImg"/></g></mask>' +
      '<pattern id="rcPat" patternUnits="userSpaceOnUse" width="4" height="4"><g mask="url(#rcMask)"><rect width="4" height="4" fill="#cc0000"/></g></pattern>';
    const rcDoc = parseSvgGeometries(page('<rect x="0" y="0" width="8" height="4" fill="url(#rcPat)"/>', rcDefs));
    expect(fillAt(rcDoc.elements, 1, 2)).toEqual({ r: 204, g: 0, b: 0 });
    expect(fillAt(rcDoc.elements, 3, 2)).toBeUndefined();

    // Masked <circle> clips to the circle itself, leaving bounding-box corners unpainted.
    const whitePng = makePngDataUri(8, 8, () => [255, 255, 255, 255]);
    const circleDefs =
      POPPLER_FILTERS +
      `<image id="wImg" width="8" height="8" xlink:href="${whitePng}"/>` +
      '<mask id="wMask"><use xlink:href="#wImg" filter="url(#filter-color-to-alpha)"/></mask>' +
      '<pattern id="cPat" patternUnits="userSpaceOnUse" width="8" height="8"><g mask="url(#wMask)"><circle cx="4" cy="4" r="3" fill="#0044ff"/></g></pattern>';
    const circleDoc = parseSvgGeometries(page('<rect x="0" y="0" width="8" height="8" fill="url(#cPat)"/>', circleDefs));
    expect(fillAt(circleDoc.elements, 4, 4)).toEqual({ r: 0, g: 68, b: 255 });
    expect(fillAt(circleDoc.elements, 1.2, 1.2)).toBeUndefined();

    // A 45-degree rotated PNG inside a tile does not hoist to a full-tile background covering uncovered corners.
    const redPng = makePngDataUri(4, 4, () => [255, 0, 0, 255]);
    const rotDefs =
      `<pattern id="rot" patternUnits="userSpaceOnUse" width="10" height="10">` +
      `<image x="0" y="0" width="6" height="6" transform="translate(5, 0.75) rotate(45)" xlink:href="${redPng}"/>` +
      '</pattern>';
    const rotDoc = parseSvgGeometries(page('<rect x="0" y="0" width="10" height="10" fill="url(#rot)"/>', rotDefs));
    expect(fillAt(rotDoc.elements, 5, 5)).toEqual({ r: 255, g: 0, b: 0 });
    expect(fillAt(rotDoc.elements, 0.5, 0.5)).toBeUndefined();
  });

  it('refuses hostile and unsupported patterns failing closed to RasterRegions', () => {
    const softMaskPng = makePngDataUri(4, 4, () => [128, 128, 128, 255]);
    const alphaPng = makePngDataUri(4, 4, () => [255, 0, 0, 128]);
    const cases: readonly [string, string][] = [
      ['objectBoundingBox units', '<pattern id="p" width="10" height="10"><rect width="5" height="5" fill="#000"/></pattern>'],
      ['zero width', '<pattern id="p" patternUnits="userSpaceOnUse" width="0" height="10"><rect width="5" height="5" fill="#000"/></pattern>'],
      ['singular patternTransform', '<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10" patternTransform="scale(0)"><rect width="5" height="5" fill="#000"/></pattern>'],
      ['tile count above MAX_PATTERN_TILES', '<pattern id="p" patternUnits="userSpaceOnUse" width="0.5" height="0.5"><rect width="0.2" height="0.2" fill="#000"/></pattern>'],
      ['unsafe integer tile offset (prevents float64 loop hang)', '<pattern id="p" patternUnits="userSpaceOnUse" x="-1e16" y="0" width="1" height="10"><rect width="1" height="10" fill="#000"/></pattern>'],
      ['pattern opacity < 1', '<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10" opacity="0.5"><rect width="5" height="5" fill="#000"/></pattern>'],
      ['overflow="visible" pattern', '<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10" overflow="visible"><rect width="15" height="15" fill="#000"/></pattern>'],
      ['bowtie tile clip-path', '<clipPath id="bow"><polygon points="0,0 10,10 0,10 10,0"/></clipPath><pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10"><g clip-path="url(#bow)"><rect width="10" height="10" fill="#000"/></g></pattern>'],
      ['self-referencing pattern fill', '<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="10" height="10" fill="url(#p)"/></pattern>'],
      ['cyclic <use> inside pattern', '<g id="loop"><use xlink:href="#loop"/></g><pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10"><use xlink:href="#loop"/></pattern>'],
      [
        'soft-masked non-bilevel stipple',
        POPPLER_FILTERS +
          `<image id="s" width="4" height="4" xlink:href="${softMaskPng}"/>` +
          '<mask id="m"><g filter="url(#filter-remove-color)"><use xlink:href="#s" filter="url(#filter-color-to-alpha)"/></g></mask>' +
          '<pattern id="p" patternUnits="userSpaceOnUse" width="4" height="4"><g mask="url(#m)"><rect width="4" height="4" fill="#000"/></g></pattern>',
      ],
      [
        'semi-transparent PNG tile',
        `<image id="a" width="4" height="4" xlink:href="${alphaPng}"/>` +
          '<pattern id="p" patternUnits="userSpaceOnUse" width="4" height="4"><use xlink:href="#a"/></pattern>',
      ],
      [
        'stroked tile under non-uniform scale',
        '<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10" patternTransform="scale(2,1)"><line x1="0" y1="0" x2="10" y2="10" stroke="#000"/></pattern>',
      ],
    ];
    for (const [label, defs] of cases) {
      const svg = page('<rect x="0" y="0" width="100" height="100" fill="url(#p)"/>', defs);
      expect(() => parseSvgGeometries(svg), label).toThrow(UnsupportedOptionError);
      expect(() => parseSvgGeometries(svg), label).toThrow(/paint server/);
      const regions = new RasterRegions();
      expect(parseSvgGeometries(svg, { rasterRegions: regions }).elements, label).toHaveLength(0);
      expect(regions.rects, label).toHaveLength(1);
      expect([...regions.kinds], label).toEqual(['paint-server']);
    }
    // Pattern on stroke or in DXF centre-line mode stays refused.
    const valid = '<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="5" height="5" fill="#000"/></pattern>';
    expect(() => parseSvgGeometries(page('<rect x="0" y="0" width="40" height="40" fill="none" stroke="url(#p)"/>', valid))).toThrow(/paint server/);
    expect(() => parseSvgGeometries(page('<rect x="0" y="0" width="40" height="40" fill="url(#p)"/>', valid), { pens: 'centre-line' })).toThrow(/paint server/);
  });
});
