import { describe, it, expect } from 'vitest';
import { encodeEmf, encodeWmf, readMetafilePage } from '../src/lib/conversions/vector-metafile';
import { CadGeometryUnavailableError } from '../src/lib/types';
import { cgmBinaryCellArray, cgmBinaryElements, cgmBinaryName } from './helpers/cgm-binary-oracle';
import { wmfOraclePlayback, wmfOracleRecords } from './helpers/metafile-oracle';

function lineDrawing(extent: number, strokeWidth = 2): Buffer {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${extent}" height="${extent}"><line x1="0" y1="0" x2="${extent}" y2="${extent}" stroke="#000" stroke-width="${strokeWidth}"/></svg>`,
    'utf-8'
  );
}

describe('metafile logical space resolution floor and WMF refinement', () => {
  it.each([
    ['EMF', encodeEmf],
    ['WMF', encodeWmf],
  ])('%s rejects a 3e6 px drawing that would collapse to about one unit per inch', (_name, encode) => {
    expect(() => encode(lineDrawing(3_000_000))).toThrow(CadGeometryUnavailableError);
    expect(() => encode(lineDrawing(3_000_000))).toThrow(/resolution|too large/);
  });

  it('still encodes a drawing scaled to a coarse but usable resolution', () => {
    // 100000 px scales to 31 units per inch, above the 8 unit floor
    expect(encodeEmf(lineDrawing(100_000)).subarray(40, 44).toString('latin1')).toBe(' EMF');
  });

  it('refines WMF logical space below 1440 units/inch so a 0.64 px vertical fill keeps non-zero width', () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="816" height="1056" viewBox="0 0 816 1056">' +
        '<rect x="119.68" y="130" width="0.64" height="363" fill="#000000"/>' +
        '</svg>',
      'utf-8'
    );
    const wmf = encodeWmf(svg);
    const parsed = wmfOracleRecords(wmf);
    expect(parsed.header.aldusInch).toBe(1344);
    expect(parsed.header.aldusInch).toBeLessThan(1440);
    expect(parsed.header.aldusRight / parsed.header.aldusInch).toBeCloseTo(816 / 96, 6);
    expect(parsed.header.aldusBottom / parsed.header.aldusInch).toBeCloseTo(1056 / 96, 6);

    const shapes = wmfOraclePlayback(wmf);
    expect(shapes).toHaveLength(1);
    const xs = shapes[0].rings[0].map((p) => p.x);
    const widthPx = Math.max(...xs) - Math.min(...xs);
    // At 14 logical units/px each edge rounds by at most 1/28 px, so width stays within 1/14 px of 0.64 px.
    expect(widthPx).toBeGreaterThan(0.5);
    expect(Math.abs(widthPx - 0.64)).toBeLessThanOrEqual(1 / 14);
  });

  it('caps WMF refinement so large valid pen widths stay inside signed 16-bit LogPen.Width', () => {
    // 5000 px pen fits at scale 6 (30000 <= 32767); 25000 and 32767 fall back to scale 1 (96 u/in)
    const wmf5000 = encodeWmf(lineDrawing(100, 5000));
    expect(wmfOracleRecords(wmf5000).header.aldusInch).toBe(96 * 6);
    expect(wmfOraclePlayback(wmf5000)[0].pen?.width).toBeCloseTo(5000, 3);

    const wmf25000 = encodeWmf(lineDrawing(100, 25000));
    expect(wmfOracleRecords(wmf25000).header.aldusInch).toBe(96);
    expect(wmfOraclePlayback(wmf25000)[0].pen?.width).toBeCloseTo(25000, 3);

    const wmfMax = encodeWmf(lineDrawing(100, 32767));
    expect(wmfOracleRecords(wmfMax).header.aldusInch).toBe(96);
    expect(wmfOraclePlayback(wmfMax)[0].pen?.width).toBeCloseTo(32767, 3);

    expect(() => encodeWmf(lineDrawing(100, 32768))).toThrow(CadGeometryUnavailableError);
    expect(() => encodeWmf(lineDrawing(100, 32768))).toThrow(/^WMF pen width 32768 /);
  });

  it('accounts for bitmap region extents so WMF StretchDIB coordinates never overflow int16', () => {
    // doc.width rounds to 2340 (2340 * 14 = 32760 <= 32767), while the raster region x1 rounds up to 2341 (2341 * 14 = 32774 > 32767)
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="2340.4" height="100" viewBox="0 0 2340.4 100">' +
        '<rect x="0" y="0" width="2340.4" height="100" fill="#ff0000" opacity="0.5"/>' +
        '</svg>',
      'utf-8'
    );
    const page = readMetafilePage(svg, 'wmf');
    expect(page.regions).toHaveLength(1);
    const wmf = page.write([{ rect: page.regions[0], width: 2, height: 2, rgb: Buffer.alloc(12, 0x80) }]);
    const parsed = wmfOracleRecords(wmf);
    // Refinement steps down from 14 to 13 (2341 * 13 = 30433 <= 32767)
    expect(parsed.header.aldusInch).toBe(96 * 13);
    expect(parsed.header.aldusInch).toBeLessThan(1440);
  });

  it('scales WMF logical frame from unrounded page dimensions so full-page StretchDIB matches the frame', () => {
    // 380pt x 200pt = 506.6667 x 266.6667 CSS px; scaling before rounding gives 7093 x 3733 instead of 507*14=7098 x 267*14=3738.
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="380pt" height="200pt" viewBox="0 0 380 200">' +
        '<rect x="0" y="0" width="380" height="200" fill="#ff0000" opacity="0.5"/>' +
        '</svg>',
      'utf-8'
    );
    const page = readMetafilePage(svg, 'wmf');
    const wmf = page.write([{ rect: { x0: 0, y0: 0, x1: page.width, y1: page.height }, width: 2, height: 2, rgb: Buffer.alloc(12, 0x80) }]);
    const parsed = wmfOracleRecords(wmf);
    expect(parsed.header.aldusInch).toBe(1344);
    expect(parsed.header.aldusRight).toBe(Math.round(page.width * 14));
    expect(parsed.header.aldusBottom).toBe(Math.round(page.height * 14));
    expect(Math.abs(parsed.header.aldusRight / parsed.header.aldusInch - 380 / 72)).toBeLessThanOrEqual(0.5 / parsed.header.aldusInch);
    expect(Math.abs(parsed.header.aldusBottom / parsed.header.aldusInch - 200 / 72)).toBeLessThanOrEqual(0.5 / parsed.header.aldusInch);
  });

  it('keeps integer CSS-pixel frame dimensions on pure-vector WMF pages to match EMF and CGM', () => {
    // 599.04pt x 599.04pt = 798.72 x 798.72 CSS px; rounding CSS pixels before scaling gives 799*14 = 11186, matching writeEmf's 799 frame.
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="599.04pt" height="599.04pt" viewBox="0 0 599.04 599.04">' +
        '<line x1="11.52" y1="11.52" x2="587.52" y2="587.52" stroke="#5c6bc0" stroke-width="0.75"/>' +
        '</svg>',
      'utf-8'
    );
    const parsed = wmfOracleRecords(encodeWmf(svg));
    expect(parsed.header.aldusInch).toBe(1344);
    expect(parsed.header.aldusRight).toBe(799 * 14);
    expect(parsed.header.aldusBottom).toBe(799 * 14);
  });

  it('accounts for bitmap region extents in CGM so cell-array VDC coordinates never overflow int16', () => {
    // doc.width rounds to 32767 (<= 32767), while the raster region x1 rounds up to 32768 (> 32767)
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="32767.4" height="100" viewBox="0 0 32767.4 100">' +
        '<rect x="0" y="0" width="32767.4" height="100" fill="#ff0000" opacity="0.5"/>' +
        '</svg>',
      'utf-8'
    );
    const page = readMetafilePage(svg, 'cgm');
    expect(page.regions).toHaveLength(1);
    const cgm = page.write([{ rect: page.regions[0], width: 2, height: 2, rgb: Buffer.alloc(12, 0x80) }]);
    const elements = cgmBinaryElements(cgm);
    const cellEl = elements.find((e) => cgmBinaryName(e) === 'CELLARRAY');
    expect(cellEl).toBeDefined();
    const cell = cgmBinaryCellArray(cellEl!.parameters);
    expect(cell.q.x).toBeGreaterThan(32_000);
    expect(cell.q.x).toBeLessThanOrEqual(32_767);
  });
});
