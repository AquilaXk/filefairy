import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { convertFile } from '../src/lib/conversions/index';
import { writePackage, type SlidePage } from '../src/lib/conversions/office/pdf-pptx';
import type { LayoutLine, Paragraph, TableCell } from '../src/lib/conversions/pdf-layout/types';
import type { PdfContentFont } from '../src/lib/conversions/pdf-text-types';
import { onePagePdf } from './helpers/one-page-pdf';

/**
 * A ruled table of a PDF page written as a table of the slide (src/lib/conversions/office/pdf-pptx.ts, pdf-table-borders.ts): its rows are as high
 * as the page's rules are apart, a border is written only where a rule lies, the rules the table took are not drawn again, and a table whose
 * rows could not hold their text stays text and rules.
 */

const FONT = '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>';
const EMU_PER_POINT = 12_700;

/** Horizontal rules at the given PDF y, vertical rules at the given x, between the table's edges, as stroked lines. */
function grid(xs: number[], ys: number[]): string {
  const horizontal = ys.map((y) => `${xs[0]} ${y} m ${xs[xs.length - 1]} ${y} l S`).join(' ');
  const vertical = xs.map((x) => `${x} ${ys[0]} m ${x} ${ys[ys.length - 1]} l S`).join(' ');
  return `0 0 0 RG 0.5 w ${horizontal} ${vertical}`;
}

const text = (x: number, y: number, size: number, shown: string): string => `BT /F1 ${size} Tf ${x} ${y} Td (${shown}) Tj ET`;

async function slideOf(content: string, height = 200): Promise<string> {
  const pptx = (await convertFile(onePagePdf(content, { height, resources: FONT }), 'pdf', 'pptx', {}, 'table.pdf')).buffer;
  return (await JSZip.loadAsync(pptx)).file('ppt/slides/slide1.xml')!.async('string');
}

const cells = [text(55, 137, 10, 'Alpha'), text(155, 137, 10, 'Beta'), text(55, 117, 10, 'Gamma'), text(155, 117, 10, 'Delta'), text(55, 97, 10, 'Eps'), text(155, 97, 10, 'Zeta')].join(' ');

describe('a ruled table written as a table of the slide', () => {
  it('has the rows as high as the rules are apart and draws no rule of its own grid again', async () => {
    const slide = await slideOf(`${grid([50, 150, 250], [150, 130, 110, 90])} ${cells}`);
    expect(slide.match(/<a:tbl>/g)).toHaveLength(1);
    expect([...slide.matchAll(/<a:tr h="(\d+)"/g)].map((match) => Number(match[1]))).toEqual([20, 20, 20].map((pitch) => pitch * EMU_PER_POINT));
    expect([...slide.matchAll(/<a:gridCol w="(\d+)"/g)].map((match) => Number(match[1]))).toEqual([100 * EMU_PER_POINT, 100 * EMU_PER_POINT]);
    expect(slide).not.toContain('<p:cxnSp>');
    // Every edge has a rule, so every cell has its four borders.
    expect(slide.match(/<a:ln[LRTB] w="[1-9]\d*"><a:solidFill>/g)).toHaveLength(6 * 4);
  });

  it('writes the first line of a cell as far from the borders as the page has it', async () => {
    const slide = await slideOf(`${grid([50, 150, 250], [150, 130, 110, 90])} ${cells}`);
    const margins = /<a:tcPr marL="(\d+)" marR="0" marT="(\d+)" marB="0" anchor="t">/.exec(slide)!;
    // "Alpha" starts 5 points right of the left rule; its line box starts a few points below the top rule.
    expect(Number(margins[1])).toBeGreaterThan(4 * EMU_PER_POINT);
    expect(Number(margins[1])).toBeLessThan(6 * EMU_PER_POINT);
    expect(Number(margins[2])).toBeLessThan(10 * EMU_PER_POINT);
  });

  it('draws only the part of a thin bar that lies outside the table when the bar runs on past it', async () => {
    // A filled bar on the second grid line from x = 50 to 350, over a table that reaches x = 250.
    const slide = await slideOf(`${grid([50, 150, 250], [150, 130, 110, 90])} 0 0 0 rg 50 129.7 300 0.6 re f ${cells}`);
    const bars = [...slide.matchAll(/<p:sp>(?:(?!<\/p:sp>).)*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>(?:(?!<\/p:sp>).)*?<\/p:sp>/g)]
      .map((match) => match.slice(1).map(Number))
      .filter(([, , , height]) => height <= 1 * EMU_PER_POINT);
    expect(bars).toHaveLength(1);
    expect(bars[0][0]).toBeGreaterThanOrEqual(249 * EMU_PER_POINT);
    expect(bars[0][0] + bars[0][2]).toBeGreaterThanOrEqual(349 * EMU_PER_POINT);
  });

  it('keeps no table, and keeps the rules, when the rows are lower than their text', async () => {
    const tight = [text(55, 143, 12, 'Alpha'), text(155, 143, 12, 'Beta'), text(55, 136, 12, 'Gamma'), text(155, 136, 12, 'Delta'), text(55, 129, 12, 'Eps'), text(155, 129, 12, 'Zeta')].join(' ');
    const slide = await slideOf(`${grid([50, 150, 250], [150, 143, 136, 129])} ${tight}`);
    expect(slide).not.toContain('<a:tbl>');
    // Three horizontal and three vertical rules stay as the page's lines.
    expect(slide.match(/<p:cxnSp>/g)?.length).toBeGreaterThanOrEqual(6);
    expect(slide).toContain('Alpha');
  });

  it('holds short ruled rows under 1.2 em with line spacing percentage and zero paragraph spacing', async () => {
    // 10 pt text inside 10.5 pt rows (1.05 em): natural 1.135 em exceeds row pitch, so <a:spcPct> scales line height to fit.
    const shortRows = [
      text(55, 141.2, 10, 'Alpha'),
      text(155, 141.2, 10, 'Beta'),
      text(55, 130.7, 10, 'Gamma'),
      text(155, 130.7, 10, 'Delta'),
      text(55, 120.2, 10, 'Eps'),
      text(155, 120.2, 10, 'Zeta'),
    ].join(' ');
    const slide = await slideOf(`${grid([50, 150, 250], [150, 139.5, 129, 118.5])} ${shortRows}`);
    expect(slide.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slide).not.toContain('<p:cxnSp>');
    const pcts = [...slide.matchAll(/<a:spcPct val="(\d+)"\/>/g)].map((match) => Number(match[1]));
    expect(pcts.length).toBeGreaterThanOrEqual(6);
    for (const pct of pcts) {
      expect(pct).toBeGreaterThanOrEqual(75_000);
      expect(pct).toBeLessThan(100_000);
    }
    expect(slide).toContain('<a:spcBef><a:spcPts val="0"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft>');
  });

  it('anchors vertically merged header cells without top margin and compresses two-line spans for Impress', async () => {
    // Header rows 11 pt + 11 pt, data row 15 pt: col 0 spans 2 rows ("Kind"), col 1 has a 2-line rowSpan=2 header, col 2 has split subrows.
    const horizontal = [
      '50 150 m 350 150 l S',
      '250 139 m 350 139 l S',
      '50 128 m 350 128 l S',
      '50 113 m 350 113 l S',
    ].join(' ');
    const vertical = [50, 150, 250, 350].map((x) => `${x} 150 m ${x} 113 l S`).join(' ');
    const headerAndBody = [
      text(60, 136, 9, 'Kind'),
      text(160, 141.5, 9, 'Serial No'),
      text(160, 130.5, 9, 'Order No'),
      text(260, 141.5, 9, 'Sub1'),
      text(260, 130.5, 9, 'Sub2'),
      text(60, 118, 10, 'R1C0'),
      text(160, 118, 10, 'R1C1'),
      text(260, 118, 10, 'R1C2'),
    ].join(' ');
    const slide = await slideOf(`0 0 0 RG 0.5 w ${horizontal} ${vertical} ${headerAndBody}`);
    expect(slide.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slide).toMatch(/rowSpan="2"/);
    expect(slide).toContain('<a:t>Serial No</a:t>');
    expect(slide).toContain('<a:t>Order No</a:t>');
    expect(slide).not.toContain('Serial No Order No');
    expect(slide).toMatch(/<a:tcPr [^>]*marT="0"[^>]*anchor="(?:ctr|b)"/);
    const mergedPcts = [...slide.matchAll(/<a:spcPct val="(\d+)"\/>/g)].map((match) => Number(match[1]));
    expect(mergedPcts.some((pct) => pct >= 50_000 && pct < 75_000)).toBe(true);
  });

  it('strips axis-aligned filled grid-bar paths overlapping lattice borders while keeping non-axis polygons', async () => {
    // Filled 4-vertex path bar along y = 130 inside the table is stripped; an oblique triangle and a corner-aligned right triangle stay.
    const pathBar = '0 0 0 rg 50 129.6 m 250 129.6 l 250 130.4 l 50 130.4 l h f';
    const triangle = '0.2 0.2 0.2 rg 60 129 m 120 129 l 90 120 l h f';
    const boxCornerTriangle = '0 0 0 rg 50 129.6 m 250 129.6 l 250 130.4 l 50 129.6 l h f';
    const slide = await slideOf(`${grid([50, 150, 250], [150, 130, 110, 90])} ${pathBar} ${triangle} ${boxCornerTriangle} ${cells}`);
    expect(slide.match(/<a:tbl>/g)).toHaveLength(1);
    const customShapes = slide.match(/<a:custGeom>/g) ?? [];
    expect(customShapes).toHaveLength(2);
  });

  it('compensates Impress 360-EMU truncation drift across long tables without overshooting PowerPoint total height', async () => {
    // 40 rows of 14.88 pt (188,976 EMU = 524.933 hmm -> loses 336 EMU/row in Impress without compensation).
    const rows = 40;
    const pitch = 14.88;
    const top = 700;
    const ys = Array.from({ length: rows + 1 }, (_, i) => Number((top - i * pitch).toFixed(2)));
    const rowText = Array.from({ length: rows }, (_, i) => {
      const base = (top - (i + 0.72) * pitch).toFixed(2);
      return `${text(55, Number(base), 10, `R${i}`)} ${text(155, Number(base), 10, `V${i}`)}`;
    }).join(' ');
    const slide = await slideOf(`${grid([50, 150, 250], ys)} ${rowText}`, 792);
    expect(slide.match(/<a:tbl>/g)).toHaveLength(1);
    const heights = [...slide.matchAll(/<a:tr h="(\d+)"/g)].map((match) => Number(match[1]));
    expect(heights).toHaveLength(rows);
    const drawnTotalHmm = heights.reduce((sum, h) => sum + Math.floor(h / 360), 0);
    const drawnTotalEmu = heights.reduce((sum, h) => sum + h, 0);
    const expectedTotalEmu = Math.round((ys[0] - ys[ys.length - 1]) * EMU_PER_POINT);
    expect(Math.abs(drawnTotalHmm * 360 - expectedTotalEmu)).toBeLessThanOrEqual(360);
    expect(Math.abs(drawnTotalEmu - expectedTotalEmu)).toBeLessThanOrEqual(360);
  });

  it('falls back to text and rules when a vertically merged cell compresses below 50% of final-row height', async () => {
    const horizontal = [
      '50 150 m 250 150 l S',
      '150 144 m 250 144 l S',
      '50 138 m 250 138 l S',
      '50 118 m 250 118 l S',
    ].join(' ');
    const vertical = [50, 150, 250].map((x) => `${x} 150 m ${x} 118 l S`).join(' ');
    const crammed = [
      text(60, 145, 11, 'Line1'),
      text(60, 139, 11, 'Line2'),
      text(160, 145, 5, 'A'),
      text(160, 139, 5, 'B'),
      text(60, 123, 10, 'D0'),
      text(160, 123, 10, 'D1'),
    ].join(' ');
    const slide = await slideOf(`0 0 0 RG 0.5 w ${horizontal} ${vertical} ${crammed}`);
    expect(slide).not.toContain('<a:tbl>');
    expect(slide.match(/<p:cxnSp>/g)?.length).toBeGreaterThanOrEqual(6);
  });

  it('emits dense multi-row ruled tables with sparse indicator columns (~17% cell fill) as <a:tbl>', async () => {
    // 16 rows x 6 columns with 20/96 filled cells (20.8% fill, 100% row coverage, uniform ink).
    const rows = 16;
    const xs = [40, 80, 120, 160, 200, 240, 440];
    const ys = Array.from({ length: rows + 1 }, (_, i) => 500 - i * 15);
    const bodyText = Array.from({ length: rows }, (_, i) => {
      const y = 500 - i * 15 - 11;
      const first = text(45, y, 9, `R${i}`);
      return i < 4 ? `${first} ${text(245, y, 9, `Note ${i}`)}` : first;
    }).join(' ');
    const slide = await slideOf(`${grid(xs, ys)} ${bodyText}`, 600);
    expect(slide.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slide).not.toContain('<p:cxnSp>');
  });

  it('uses 1.01 width slack for Arial Narrow while keeping 1.03 slack for other faces', async () => {
    const buildSlide = async (fontKey: string, fontName: string): Promise<string> => {
      const fonts = new Map<string, PdfContentFont>([[fontKey, { name: fontName, bold: false, italic: false, monospace: false, serif: false }]]);
      const mkCell = (label: string, x0: number, y0: number, lineWidth: number): TableCell => {
        const line: LayoutLine = {
          text: label,
          box: { x0, y0, x1: x0 + lineWidth, y1: y0 + 10 },
          baseline: y0 + 8,
          runs: [{ text: label, bold: false, italic: false, monospace: false, color: '000000' }],
          size: 9,
          bold: false,
          italic: false,
          monospace: false,
          rtl: false,
          fontKey,
          vertical: false,
        };
        const paragraph: Paragraph = {
          runs: line.runs,
          text: label,
          lines: [line],
          box: line.box,
          size: 9,
          bold: false,
          italic: false,
          monospace: false,
          rtl: false,
          fontKey,
          firstLineX: x0,
          leftX: x0,
          flow: 0,
          pageNumber: 1,
          full: false,
        };
        return { paragraphs: [paragraph], colSpan: 1, rowSpan: 1, continuation: false, header: false };
      };
      const page: SlidePage = {
        width: 500,
        height: 200,
        images: [],
        rules: [
          { x0: 50, y0: 50, x1: 450, y1: 50, thickness: 0.5, color: 0, z: 1 },
          { x0: 50, y0: 70, x1: 450, y1: 70, thickness: 0.5, color: 0, z: 2 },
          { x0: 50, y0: 90, x1: 450, y1: 90, thickness: 0.5, color: 0, z: 3 },
          { x0: 50, y0: 50, x1: 50, y1: 90, thickness: 0.5, color: 0, z: 4 },
          { x0: 150, y0: 50, x1: 150, y1: 90, thickness: 0.5, color: 0, z: 5 },
          { x0: 450, y0: 50, x1: 450, y1: 90, thickness: 0.5, color: 0, z: 6 },
        ],
        shapes: [],
        blocks: [
          {
            kind: 'table',
            columns: 1,
            band: 0,
            table: {
              kind: 'lattice',
              pageNumber: 1,
              box: { x0: 50, y0: 50, x1: 450, y1: 90 },
              columnWidths: [100, 300],
              rowEdges: [50, 70, 90],
              rows: [
                [mkCell('ID1', 55, 55, 20), mkCell('Long narrow text line', 152.5, 55, 293.0)],
                [mkCell('ID2', 55, 75, 20), mkCell('Short', 152.5, 75, 30)],
              ],
            },
          },
        ],
      };
      const pptx = await writePackage([page], fonts, 'narrow-slack');
      return (await JSZip.loadAsync(pptx)).file('ppt/slides/slide1.xml')!.async('string');
    };
    const narrowSlide = await buildSlide('F1', 'ArialNarrow');
    expect(narrowSlide.match(/<a:tbl>/g)).toHaveLength(1);
    expect(narrowSlide).toContain('typeface="Arial Narrow"');
    const wideSlide = await buildSlide('F1', 'Helvetica');
    expect(wideSlide).not.toContain('<a:tbl>');
    expect(wideSlide.match(/<p:cxnSp>/g)?.length).toBeGreaterThanOrEqual(6);
  });
});
