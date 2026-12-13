import { ZipArchive } from '../../archive/zip-archive';
import { ConversionFailedError, PayloadLimitError, type ConversionOptions } from '../../types';
import { escapeXmlText } from '../document-model/xml-text';
import { layoutPdfPages, type PageBlock } from '../pdf-layout';
import type { DetectedTable, LayoutLine, Paragraph, StyledRun, TableCell } from '../pdf-layout/types';
import { dominantRuleInk, ruleInside, UNIFORM_RULE_SHARE } from '../pdf-layout/ink';
import { cellEdgesOf, RuleIndex, type CellEdges } from './pdf-table-borders';
import { pageSelectionOf } from '../page-range';
import { readPdfContentForOffice } from '../pdf-office';
import type { PdfContentFont, PdfContentImage, PdfContentRule, PdfContentShape } from '../pdf-text-types';
import { shapeProperties, shadowEffectXml } from '../document-model/shape-xml';
import { hexOf } from '../pdf-content-colours';

/**
 * A presentation from a PDF that keeps the pages: one slide for each page, all as large as the largest width by the largest height of the pages (a presentation has one size, and each page sits at the top left of its slide at its own size), with every line of text where the page
 * sets it (one text box for a line, so a renderer that breaks lines differently cannot move a word), every table of the layout analysis
 * as a table of the slide, every picture at its place and the rules of the page as lines. The package is the minimal valid one of
 * ECMA-376 Part 1 (presentation, one master, one blank layout, a theme, slides), so PowerPoint opens it without a repair.
 *
 * The colour of text and rules is the page's, and its filled rectangles and outlines of lines and curves are shapes, all in the order
 * the page paints them under the text. What stays out is the clipping of pictures and shapes, gradients and patterns, dashes and
 * shadows. A page read by OCR has no geometry: its text is one text box on its slide.
 */

const EMU_PER_POINT = 12_700;
/** The sizes PowerPoint accepts for a slide (ECMA-376 `ST_SlideSizeCoordinate`: 1 inch to 56 inches). */
const MIN_SLIDE_EMU = 914_400;
const MAX_SLIDE_EMU = 51_206_400;
const LETTER_WIDTH_PT = 612;
const LETTER_HEIGHT_PT = 792;
/** Text sizes in hundredths of a point that DrawingML allows (`ST_TextFontSize`: 1 to 4,000 points). */
const MIN_FONT_HUNDREDTHS = 100;
const MAX_FONT_HUNDREDTHS = 400_000;
/** The first line of a text box sits one ascent below its top; the share of the em that three font families use. */
const ASCENT_EM = { sans: 0.905, serif: 0.891, monospace: 0.833 } as const;
const LINE_HEIGHT_EM = 1.2;
/** Empirical Impress table cell line height (`1.120 em` sans, `1.131 em` mono) and `<a:spcPct>` floor (`75%` = `0.851 em` cell box fit; `50%` = `0.564 em` final-row guard for vertically merged headers since Impress clamps `<= 20%`). */
const TABLE_LINE_HEIGHT_EM = 1.135;
const TABLE_DESCENT_EM = 0.22;
const TABLE_NARROW_ASCENT_EM = 0.721;
const MIN_TABLE_LINE_PCT = 75_000;
const MIN_MERGED_LINE_PCT = 50_000;
/** LibreOffice Impress truncates row heights to integer 1/100 mm (`360 EMU`); snap up once cumulative loss reaches 3 hmm (`0.085 pt`). */
const HMM_EMU = 360;
const HMM_DRIFT_LIMIT_EMU = 3 * HMM_EMU;
/** Rules thicker than this (points) are drawn as filled rectangles, which is what a bar of that width is. */
const MAX_RULE_THICKNESS_PT = 3;
/** A line rule is a hairline at least as thick as this (EMU). */
const MIN_RULE_EMU = 3_175;
const TABLE_CELL_MARGIN_EMU = 22_860;
/** The paragraph of a cell with no text: its mark is one point, since the default 18 points would make the row at least a line of that size high. */
const EMPTY_CELL_TEXT = '<a:p><a:endParaRPr lang="en-US" sz="100"/></a:p>';
/** A ruled table's border when the page's rules give none: half a point, black. */
const DEFAULT_BORDER: TableBorder = { width: 6_350, color: '000000' };
/** The text box of an OCR page: its margin and the size of its text (points). */
const OCR_MARGIN_PT = 36;
const OCR_TEXT_SIZE_PT = 12;

/**
 * Internal option symbol enabling PowerPoint 97-2003 (`.ppt`) bridge safeguards:
 * - Consolidates multi-line paragraphs into single `<p:sp>` text boxes (`[MS-PPT]` §2.4 / `[MS-ODRAW]`, LibreOffice `sd/source/filter/eppt/eppt.cxx` · `epptso.cxx`).
 * - Caps decorative vector shapes and rules per slide and per presentation so dense vector PDFs do not stall the `.ppt` filter.
 * - Fails closed with `413 PayloadLimitError` when slide or shape totals exceed legacy container bounds.
 */
export const PPTX_LEGACY_PPT_BRIDGE = Symbol('PPTX_LEGACY_PPT_BRIDGE');
/** Maximum slides written when bridging to `.ppt` (`[MS-PPT]` §2.4). */
export const PPT_BRIDGE_MAX_SLIDES = 1_000;
/** Maximum decorative vector shapes and rules per slide in `.ppt` bridge mode (aligned with Policy 325 `WORD_97_MAX_ANCHORED_SHAPES = 200`). */
export const PPT_BRIDGE_MAX_VECTOR_SHAPES_PER_SLIDE = 200;
/** Cumulative decorative vector shapes and rules across all slides in `.ppt` bridge mode. */
export const PPT_BRIDGE_MAX_VECTOR_SHAPES_TOTAL = 2_000;
/** Maximum total Escher/DrawingML objects across a `.ppt`-bridged presentation. */
export const PPT_BRIDGE_MAX_SHAPES_TOTAL = 20_000;

export interface WritePackageOptions {
  /** Enables PowerPoint 97-2003 (`.ppt`) bridge paragraph consolidation and Escher object bounds. */
  legacyPptBridge?: boolean;
}

type Family = keyof typeof ASCENT_EM;

/** The `pitchFamily` of a family (ECMA-376 21.1.2.3.7): the class PowerPoint falls back to when the named typeface is not installed. */
const PITCH_FAMILY: Readonly<Record<Family, number>> = { sans: 34, serif: 18, monospace: 49 };

/** Typefaces the PDF names by their PostScript names, with the name Office knows them by; the first match of the name without spaces and punctuation wins. */
const OFFICE_TYPEFACES: readonly (readonly [string, string])[] = [
  ['timesnewroman', 'Times New Roman'],
  ['times', 'Times New Roman'],
  ['arialnarrow', 'Arial Narrow'],
  ['arial', 'Arial'],
  ['helvetica', 'Arial'],
  ['couriernew', 'Courier New'],
  ['courier', 'Courier New'],
  ['calibri', 'Calibri'],
  ['cambria', 'Cambria'],
  ['verdana', 'Verdana'],
  ['tahoma', 'Tahoma'],
  ['georgia', 'Georgia'],
  ['consolas', 'Consolas'],
  ['trebuchet', 'Trebuchet MS'],
  ['segoeui', 'Segoe UI'],
  ['palatino', 'Palatino Linotype'],
  ['garamond', 'Garamond'],
];
/** What follows the family in a PostScript name: the style (`-Bold`, `,Italic`) and the Windows suffix (`PSMT`, `MT`). */
const FONT_NAME_STYLE = /[-,].*$|(PS)?MT$/;

/** The typeface a font is written as: Office's name for a common family, else the PDF's own name without its style. */
function typefaceOf(font: PdfContentFont | undefined, family: Family): string {
  if (font === undefined) return GENERIC_TYPEFACE[family];
  const base = font.name.replace(FONT_NAME_STYLE, '');
  const squeezed = base.toLowerCase().replace(/[^a-z]/g, '');
  return OFFICE_TYPEFACES.find(([prefix]) => squeezed.startsWith(prefix))?.[1] ?? (base === '' ? GENERIC_TYPEFACE[family] : base);
}

const GENERIC_TYPEFACE: Readonly<Record<Family, string>> = { sans: 'Arial', serif: 'Times New Roman', monospace: 'Courier New' };

const NAMESPACES =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const EMPTY_GROUP =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

/** A page as the writer places it: its size and what stands on it, in page points with the origin at the top left. */
export interface SlidePage {
  width: number;
  height: number;
  images: PdfContentImage[];
  rules: PdfContentRule[];
  shapes: PdfContentShape[];
  blocks: PageBlock[];
  /** The text of a page that has no geometry (read by OCR). */
  plainText?: string;
}

interface Placement {
  scale: number;
  offsetX: number;
  offsetY: number;
}

const emu = (points: number): number => Math.round(points * EMU_PER_POINT);

/** Names of typefaces that are serif though a font descriptor that leaves out the Serif flag does not say so (DejaVu Serif, Times, Georgia). */
const SERIF_NAME = /^(?!.*sans)(?=.*(serif|times|georgia|garamond|palatino|cambria|minion|bookman|century|roman))/i;

/** The typeface a run is set in and the class it falls back to. */
interface Face {
  typeface: string;
  family: Family;
}

function faceOf(font: PdfContentFont | undefined, monospace: boolean): Face {
  let family: Family = 'sans';
  if (monospace || font?.monospace) family = 'monospace';
  else if (font?.serif || (font !== undefined && SERIF_NAME.test(font.name))) family = 'serif';
  return { typeface: typefaceOf(font, family), family };
}

/**
 * The one size of the slides, in EMU, and the scale the pages are written at. A presentation has one size, so it is the largest width by
 * the largest height of the pages, kept inside what PowerPoint accepts; every page is placed at the top left at that one scale.
 */
function slideSizeOf(pages: readonly { width: number; height: number }[]): { cx: number; cy: number; scale: number } {
  const width = Math.max(...pages.map((page) => page.width));
  const height = Math.max(...pages.map((page) => page.height));
  const grow = Math.max(MIN_SLIDE_EMU / emu(width), MIN_SLIDE_EMU / emu(height), 1);
  const shrink = Math.min(MAX_SLIDE_EMU / emu(width), MAX_SLIDE_EMU / emu(height), 1);
  const factor = grow > 1 ? grow : shrink;
  return { cx: Math.round(emu(width) * factor), cy: Math.round(emu(height) * factor), scale: factor };
}

/** Maps a page onto the slide: the scale of the slide, with the page's top left corner at the slide's. */
function placementOf(slide: { scale: number }): Placement {
  return { scale: slide.scale, offsetX: 0, offsetY: 0 };
}

class SlideXml {
  private readonly shapes: string[] = [];
  private nextId = 2;

  constructor(
    private readonly placement: Placement,
    private readonly mediaRelation: (image: PdfContentImage) => string | null
  ) {}

  x(points: number): number {
    return emu(points * this.placement.scale + this.placement.offsetX);
  }

  y(points: number): number {
    return emu(points * this.placement.scale + this.placement.offsetY);
  }

  length(points: number): number {
    return Math.max(0, emu(points * this.placement.scale));
  }

  private id(): number {
    return this.nextId++;
  }

  shapeCount(): number {
    return this.shapes.length;
  }

  picture(image: PdfContentImage): void {
    const relation = this.mediaRelation(image);
    if (relation === null) return;
    const id = this.id();
    const effect = shadowEffectXml(image.shadow, (pts) => this.length(pts));
    this.shapes.push(
      `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}" descr=""/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
        `<p:blipFill><a:blip r:embed="${relation}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
        `<p:spPr><a:xfrm><a:off x="${this.x(image.x)}" y="${this.y(image.y)}"/><a:ext cx="${this.length(image.width)}" cy="${this.length(image.height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${effect}</p:spPr></p:pic>`
    );
  }

  rule(rule: PdfContentRule): void {
    const width = this.length(rule.x1 - rule.x0);
    const height = this.length(rule.y1 - rule.y0);
    const horizontal = width >= height;
    const id = this.id();
    const thickness = Math.max(MIN_RULE_EMU, this.length(rule.thickness));
    const offX = this.x(rule.x0);
    const offY = this.y(rule.y0);
    const extent = horizontal ? `<a:off x="${offX}" y="${offY}"/><a:ext cx="${width}" cy="0"/>` : `<a:off x="${offX}" y="${offY}"/><a:ext cx="0" cy="${height}"/>`;
    const alpha = rule.strokeAlpha === undefined || rule.strokeAlpha >= 1 ? '' : `<a:alpha val="${Math.round(rule.strokeAlpha * 100_000)}"/>`;
    const color = alpha ? `<a:srgbClr val="${hexOf(rule.color ?? 0)}">${alpha}</a:srgbClr>` : `<a:srgbClr val="${hexOf(rule.color ?? 0)}"/>`;
    const dash = rule.dashed ? '<a:prstDash val="dash"/>' : '';
    this.shapes.push(
      `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="Line ${id}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm>${extent}</a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom>` +
        `<a:ln w="${thickness}"><a:solidFill>${color}</a:solidFill>${dash}</a:ln></p:spPr></p:cxnSp>`
    );
  }

  /** A filled rectangle, or an outline of lines and curves, with its fill and stroke. */
  shape(shape: PdfContentShape): void {
    const id = this.id();
    this.shapes.push(`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>${shapeProperties(shape, this)}</p:sp>`);
  }

  /** The text box of one line, at the place the line's baseline gives. */
  line(line: LayoutLine, fonts: ReadonlyMap<string, PdfContentFont>): void {
    if (line.text.trim() === '') return;
    const face = faceOf(fonts.get(line.fontKey), line.monospace);
    const size = line.size * this.placement.scale;
    const box = line.vertical && line.pageBox ? line.pageBox : line.box;
    const width = this.length(box.x1 - box.x0) * 1.02;
    const id = this.id();
    const top = line.vertical ? box.y0 : line.baseline - ASCENT_EM[face.family] * line.size;
    const height = line.vertical ? box.y1 - box.y0 : line.size * LINE_HEIGHT_EM;
    const left = line.rtl ? this.x(box.x1) - Math.round(width) : this.x(box.x0);
    this.shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="${left}" y="${this.y(top)}"/><a:ext cx="${Math.round(width)}" cy="${this.length(height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
        `<p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="${line.rtl ? 1 : 0}" anchor="t"${line.vertical ? ' vert="eaVert"' : ''}><a:noAutofit/></a:bodyPr><a:lstStyle/>` +
        `${paragraphXml(line.runs, size, face, { rtl: line.rtl })}</p:txBody></p:sp>`
    );
  }

  /**
   * Consolidates a horizontal multi-line paragraph into one `<p:sp>` text box for `.ppt` bridging, reducing Escher
   * `SpContainer` + `ClientTextbox` allocation without altering pure `pdf -> pptx` output.
   */
  paragraph(paragraph: Paragraph, fonts: ReadonlyMap<string, PdfContentFont>): void {
    const lines = paragraph.lines;
    if (lines.length === 0) return;
    if (lines.length === 1 || lines.some((line) => line.vertical)) {
      for (const line of lines) this.line(line, fonts);
      return;
    }
    if (paragraph.text.trim() === '' || paragraph.runs.every((run) => run.text === '')) return;
    const first = lines[0];
    const last = lines[lines.length - 1];
    const face = faceOf(fonts.get(paragraph.fontKey), paragraph.monospace);
    const size = paragraph.size * this.placement.scale;
    const boxWidth = Math.max(paragraph.box.x1 - paragraph.box.x0, 1);
    const width = this.length(boxWidth) * 1.04;
    const top = first.baseline - ASCENT_EM[face.family] * first.size;
    const bottom = Math.max(paragraph.box.y1, last.baseline + (LINE_HEIGHT_EM - ASCENT_EM[face.family]) * last.size);
    const height = Math.max(bottom - top, paragraph.size * LINE_HEIGHT_EM);
    const left = paragraph.rtl ? this.x(paragraph.box.x1) - Math.round(width) : this.x(paragraph.box.x0);
    const id = this.id();
    this.shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="${left}" y="${this.y(top)}"/><a:ext cx="${Math.round(width)}" cy="${this.length(height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
        `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="${paragraph.rtl ? 1 : 0}" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>` +
        `${paragraphXml(paragraph.runs, size, face, { rtl: paragraph.rtl })}</p:txBody></p:sp>`
    );
  }

  /** A block of text with no geometry (a page read by OCR): the text of the page, one paragraph for each line. */
  plainText(text: string, page: { width: number; height: number }): void {
    const id = this.id();
    const size = OCR_TEXT_SIZE_PT * this.placement.scale;
    const paragraphs = text
      .split(/\r?\n/)
      .map((row) => paragraphXml([{ text: row, bold: false, italic: false, monospace: false }], size, faceOf(undefined, false)))
      .join('');
    this.shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="${this.x(OCR_MARGIN_PT)}" y="${this.y(OCR_MARGIN_PT)}"/><a:ext cx="${this.length(page.width - 2 * OCR_MARGIN_PT)}" cy="${this.length(page.height - 2 * OCR_MARGIN_PT)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
        `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`
    );
  }

  table(table: DetectedTable, fonts: ReadonlyMap<string, PdfContentFont>, border: TableBorder, ruled: RuleIndex): void {
    const id = this.id();
    const grid = table.columnWidths.map((width) => `<a:gridCol w="${this.length(width)}"/>`).join('');
    const rowTops = rowTopsOf(table);
    const lefts = columnLefts(table);
    const heights = tableRowHeightsEmu(table, rowTops, (pts) => this.length(pts));
    const rows = table.rows.map((row, index) => {
      let column = 0;
      const cells = row
        .map((cell) => {
          const endRow = Math.min(index + cell.rowSpan, table.rows.length);
          const spanBottom = endRow < rowTops.length ? rowTops[endRow] : table.box.y1;
          const lastRowTop = rowTops[Math.max(endRow - 1, 0)];
          const box = { x0: lefts[column], y0: rowTops[index], x1: lefts[column] + spanWidth(table, column, cell.colSpan), y1: spanBottom };
          const effectivePitch = cell.rowSpan > 1 ? Math.min(spanBottom - box.y0, spanBottom - lastRowTop) : spanBottom - box.y0;
          column += cell.colSpan;
          const fit = table.kind === 'lattice' ? cellFitOf(cell, box, effectivePitch, fonts) : null;
          return this.cell(cell, table.kind === 'lattice' ? { ...border, edges: cellEdgesOf(ruled, box) } : null, fonts, fit);
        })
        .join('');
      return `<a:tr h="${heights[index]}">${cells}</a:tr>`;
    });
    const width = table.columnWidths.reduce((sum, value) => sum + value, 0);
    this.shapes.push(
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
        `<p:xfrm><a:off x="${this.x(table.box.x0)}" y="${this.y(table.box.y0)}"/><a:ext cx="${this.length(width)}" cy="${this.length(table.box.y1 - table.box.y0)}"/></p:xfrm>` +
        `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="0" bandRow="0"/><a:tblGrid>${grid}</a:tblGrid>${rows.join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
    );
  }

  private cell(cell: TableCell, border: (TableBorder & { edges: CellEdges }) | null, fonts: ReadonlyMap<string, PdfContentFont>, fit: CellFit | null): string {
    const attributes = (cell.colSpan > 1 ? ` gridSpan="${cell.colSpan}"` : '') + rowMergeOf(cell);
    const text = cell.paragraphs.length > 0 ? cell.paragraphs.map((paragraph) => this.cellParagraph(paragraph, fonts, fit)).join('') : EMPTY_CELL_TEXT;
    const edge = (tag: string, side: keyof CellEdges): string =>
      border?.edges[side] ? `<a:${tag} w="${border.width}"><a:solidFill><a:srgbClr val="${border.color}"/></a:solidFill></a:${tag}>` : `<a:${tag} w="0"><a:noFill/></a:${tag}>`;
    // The first line sits as far from the top and left borders as the page has it, except vertically merged cells anchored to center/bottom so LibreOffice Impress does not add their top margin to the span's final row.
    const margins = fit
      ? `marL="${this.length(fit.inset.left)}" marR="${this.length(fit.inset.right)}" marT="${this.length(fit.inset.top)}" marB="${this.length(fit.inset.bottom)}" anchor="${fit.inset.anchor}"`
      : `marL="${TABLE_CELL_MARGIN_EMU}" marR="${TABLE_CELL_MARGIN_EMU}" marT="${TABLE_CELL_MARGIN_EMU}" marB="${TABLE_CELL_MARGIN_EMU}" anchor="t"`;
    const cells = [`<a:tc${attributes}><a:txBody><a:bodyPr/><a:lstStyle/>${text}</a:txBody><a:tcPr ${margins}>${edge('lnL', 'left')}${edge('lnR', 'right')}${edge('lnT', 'top')}${edge('lnB', 'bottom')}<a:noFill/></a:tcPr></a:tc>`];
    // A cell that spans columns is followed by the grid slots it covers.
    for (let covered = 1; covered < cell.colSpan; covered++) cells.push(`<a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/>${EMPTY_CELL_TEXT}</a:txBody><a:tcPr/></a:tc>`);
    return cells.join('');
  }

  private cellParagraph(paragraph: Paragraph, fonts: ReadonlyMap<string, PdfContentFont>, fit: CellFit | null): string {
    if (fit !== null && paragraph.lines.length > 1) {
      return paragraph.lines
        .map((line) =>
          paragraphXml(line.runs, line.size * this.placement.scale, faceOf(fonts.get(line.fontKey), line.monospace), {
            rtl: line.rtl,
            align: fit.inset.align,
            linePct: fit.linePct,
          })
        )
        .join('');
    }
    return paragraphXml(paragraph.runs, paragraph.size * this.placement.scale, faceOf(fonts.get(paragraph.fontKey), paragraph.monospace), {
      rtl: paragraph.rtl,
      align: fit?.inset.align,
      linePct: fit?.linePct,
    });
  }

  toXml(): string {
    return (
      `${XML_DECLARATION}<p:sld ${NAMESPACES}><p:cSld><p:spTree>${EMPTY_GROUP}${this.shapes.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    );
  }
}

/** The line the borders of a ruled table are drawn with: width in EMU and colour as six hex digits. */
interface TableBorder {
  width: number;
  color: string;
}

const MIN_LATTICE_CELL_FILL = 0.26;
const MIN_SPARSE_TABLE_ROWS = 15;
const MIN_SPARSE_FILLED_CELLS = 20;
const MIN_SPARSE_CELL_FILL = 0.1;
const MIN_SPARSE_ROW_FILL = 0.5;

function isRectangularGrid(table: DetectedTable): boolean {
  const columns = table.columnWidths.length;
  return columns > 0 && table.rows.every((row) => row.reduce((sum, cell) => sum + cell.colSpan, 0) === columns);
}

function hasEnoughFilledCells(table: DetectedTable): boolean {
  const slots = table.rows.length * table.columnWidths.length;
  if (slots === 0) return false;
  let filled = 0;
  let filledRows = 0;
  for (const row of table.rows) {
    let rowHasText = false;
    for (const cell of row) {
      if (!cell.continuation && cell.paragraphs.length > 0) {
        filled++;
        rowHasText = true;
      }
    }
    if (rowHasText) filledRows++;
  }
  const fillShare = filled / slots;
  if (fillShare >= MIN_LATTICE_CELL_FILL) return true;
  return (
    table.rows.length >= MIN_SPARSE_TABLE_ROWS &&
    filled >= MIN_SPARSE_FILLED_CELLS &&
    fillShare >= MIN_SPARSE_CELL_FILL &&
    filledRows / table.rows.length >= MIN_SPARSE_ROW_FILL
  );
}

/**
 * Whether the table is a true slide grid: structurally rectangular (never dropping overflow cells), not a sparse schematic box
 * with almost empty cells, and ruled in one colour so diagram labels inside coloured boxes stay free text boxes and diagram lines.
 */
function isUniformlyRuled(table: DetectedTable, rules: readonly PdfContentRule[], fonts: ReadonlyMap<string, PdfContentFont>): boolean {
  if (!isRectangularGrid(table)) return false;
  if (table.kind !== 'lattice') return true;
  if (!hasEnoughFilledCells(table) || !rowsHoldTheirText(table, fonts)) return false;
  const ink = dominantRuleInk(rules, table.box);
  return ink === null || ink.share >= UNIFORM_RULE_SHARE;
}

/** A row of a table grows to its text, which moves every border below it: a table whose rows are lower than their text stays text and rules. */
const ROW_FIT_SLACK_PT = 0;

/** The width of `span` grid columns from column `from`. */
function spanWidth(table: DetectedTable, from: number, span: number): number {
  return table.columnWidths.slice(from, from + span).reduce((sum, value) => sum + value, 0);
}

const increasing = (values: readonly number[]): boolean => values.every((value, index) => index === 0 || value > values[index - 1]);

/** A ruled table with its grid lines moved to where the page's rules lie (the lines come from clustering rules that may be a point apart). */
function snapToRules(table: DetectedTable, ruled: RuleIndex): DetectedTable {
  const { rowEdges } = table;
  if (table.kind !== 'lattice' || rowEdges?.length !== table.rows.length + 1) return table;
  const { x0, y0, x1, y1 } = table.box;
  const xs = columnLefts(table).concat(x1).map((x) => ruled.snap(false, x, y0, y1));
  const ys = rowEdges.map((y) => ruled.snap(true, y, x0, x1));
  if (!increasing(xs) || !increasing(ys)) return table;
  return { ...table, rowEdges: ys, columnWidths: xs.slice(1).map((x, index) => x - xs[index]), box: { x0: xs[0], y0: ys[0], x1: xs[xs.length - 1], y1: ys[ys.length - 1] } };
}

/** The x of the left edge of each grid column. */
function columnLefts(table: DetectedTable): number[] {
  let at = table.box.x0;
  return table.columnWidths.map((width) => {
    const left = at;
    at += width;
    return left;
  });
}

/**
 * Where the page sets the text of a cell, from the cell's borders: the first line's distance from the top border, and the side it is set
 * against (the left, the right, or the middle between them) with its distance from that border. The cell's margins and alignment reproduce it,
 * so the text sits where the page has it and does not wrap in a narrow cell for being pushed by a margin on the wrong side.
 */
interface CellInset {
  top: number;
  bottom: number;
  anchor: 't' | 'ctr' | 'b';
  left: number;
  right: number;
  align: 'l' | 'ctr' | 'r';
}

interface CellFit {
  inset: CellInset;
  linePct?: number;
}

/** Gaps this close (points) are one: a line is centred when its two gaps differ by no more. */
const ALIGN_SLACK_PT = 2;

const tableAscentOf = (face: Face): number => (face.typeface === 'Arial Narrow' ? TABLE_NARROW_ASCENT_EM : ASCENT_EM[face.family]);

function cellInset(cell: TableCell, box: DetectedTable['box'], fonts: ReadonlyMap<string, PdfContentFont>): CellInset {
  const lines = cell.paragraphs.flatMap((paragraph) => paragraph.lines);
  if (lines.length === 0) return { top: 0, bottom: 0, anchor: 't', left: 0, right: 0, align: 'l' };
  const first = lines[0];
  const last = lines[lines.length - 1];
  const topGap = Math.max(0, first.baseline - tableAscentOf(faceOf(fonts.get(first.fontKey), first.monospace)) * first.size - box.y0);
  const bottomGap = Math.max(0, box.y1 - (last.baseline + TABLE_DESCENT_EM * last.size));
  let top = topGap;
  let bottom = 0;
  let anchor: 't' | 'ctr' | 'b' = 't';
  if (cell.rowSpan > 1 && Math.abs(topGap - bottomGap) <= ALIGN_SLACK_PT) {
    top = 0;
    anchor = 'ctr';
  } else if (cell.rowSpan > 1 && bottomGap < topGap) {
    top = 0;
    bottom = bottomGap;
    anchor = 'b';
  }
  const left = Math.max(0, Math.min(...lines.map((line) => line.box.x0)) - box.x0);
  const right = Math.max(0, box.x1 - Math.max(...lines.map((line) => line.box.x1)));
  if (Math.abs(left - right) <= ALIGN_SLACK_PT) return { top, bottom, anchor, left: 0, right: 0, align: 'ctr' };
  return right < left ? { top, bottom, anchor, left: 0, right, align: 'r' } : { top, bottom, anchor, left, right: 0, align: 'l' };
}

/** Text is measured by the office suite with its own font files: a line may be this much wider than the page measured it. */
const LINE_WIDTH_SLACK = 1.03;
const NARROW_LINE_WIDTH_SLACK = 1.01;

const lineWidthSlackOf = (line: LayoutLine, fonts: ReadonlyMap<string, PdfContentFont>): number =>
  faceOf(fonts.get(line.fontKey), line.monospace).typeface === 'Arial Narrow' ? NARROW_LINE_WIDTH_SLACK : LINE_WIDTH_SLACK;

function cellLinePercent(cell: TableCell, inset: CellInset, pitch: number): number | undefined {
  const natural = cell.paragraphs.reduce((sum, paragraph) => sum + paragraph.lines.length * paragraph.size * TABLE_LINE_HEIGHT_EM, 0);
  if (natural <= 0 || inset.top + inset.bottom + natural <= pitch + ROW_FIT_SLACK_PT) return undefined;
  const available = pitch - inset.top - inset.bottom + ROW_FIT_SLACK_PT;
  if (available <= 0) return 0;
  return Math.floor((available / natural) * 100_000);
}

function cellFitOf(cell: TableCell, box: DetectedTable['box'], effectivePitch: number, fonts: ReadonlyMap<string, PdfContentFont>): CellFit {
  const inset = cellInset(cell, box, fonts);
  return { inset, linePct: cellLinePercent(cell, inset, effectivePitch) };
}

/** `effectivePitch` is `lastRowPitch` when `rowSpan > 1` because Impress adds merged-cell minimum height to the span's final row. */
function cellHoldsItsText(
  cell: TableCell,
  box: DetectedTable['box'],
  fit: CellFit,
  effectivePitch: number,
  fonts: ReadonlyMap<string, PdfContentFont>
): boolean {
  const width = box.x1 - box.x0;
  const lines = cell.paragraphs.flatMap((paragraph) => paragraph.lines);
  if (lines.some((line) => (line.box.x1 - line.box.x0) * lineWidthSlackOf(line, fonts) > width - fit.inset.left - fit.inset.right + ROW_FIT_SLACK_PT)) {
    return false;
  }
  const boxPct = cellLinePercent(cell, fit.inset, box.y1 - box.y0);
  if (boxPct !== undefined && boxPct < MIN_TABLE_LINE_PCT) return false;
  const minEffectivePct = cell.rowSpan > 1 ? MIN_MERGED_LINE_PCT : MIN_TABLE_LINE_PCT;
  if (fit.linePct !== undefined && fit.linePct < minEffectivePct) return false;
  return fit.inset.top + fit.inset.bottom <= effectivePitch + ROW_FIT_SLACK_PT;
}

function rowsHoldTheirText(table: DetectedTable, fonts: ReadonlyMap<string, PdfContentFont>): boolean {
  const { rowEdges } = table;
  if (rowEdges?.length !== table.rows.length + 1) return false;
  const lefts = columnLefts(table);
  return table.rows.every((row, index) => {
    let column = 0;
    return row.every((cell) => {
      const width = spanWidth(table, column, cell.colSpan);
      const endRow = Math.min(index + cell.rowSpan, rowEdges.length - 1);
      const box = { x0: lefts[column], y0: rowEdges[index], x1: lefts[column] + width, y1: rowEdges[endRow] };
      const lastRowPitch = rowEdges[endRow] - rowEdges[endRow - 1];
      const effectivePitch = cell.rowSpan > 1 ? Math.min(box.y1 - box.y0, lastRowPitch) : box.y1 - box.y0;
      const fit = cellFitOf(cell, box, effectivePitch, fonts);
      column += cell.colSpan;
      return cellHoldsItsText(cell, box, fit, effectivePitch, fonts);
    });
  });
}

/** The border of a table: the colour and median width of the rules that lie inside its box, so a table ruled in grey stays grey. */
function borderOf(table: DetectedTable, rules: readonly PdfContentRule[]): TableBorder {
  const ink = dominantRuleInk(rules, table.box);
  return ink === null ? DEFAULT_BORDER : { width: Math.max(emu(ink.width), MIN_RULE_EMU), color: hexOf(ink.color) };
}

/** A rule thicker than a hairline as the filled rectangle it is: the line's length by its width, centred on the line. */
function barOf(rule: PdfContentRule): PdfContentShape {
  const half = rule.thickness / 2;
  const horizontal = rule.x1 - rule.x0 >= rule.y1 - rule.y0;
  return {
    kind: 'rect',
    x0: horizontal ? rule.x0 : rule.x0 - half,
    x1: horizontal ? rule.x1 : rule.x1 + half,
    y0: horizontal ? rule.y0 - half : rule.y0,
    y1: horizontal ? rule.y1 + half : rule.y1,
    fill: rule.color ?? 0,
    ...(rule.strokeAlpha === undefined ? {} : { alpha: rule.strokeAlpha }),
    z: rule.z ?? -1,
  };
}

/** A filled bar this thin (points) is a rule of the grid when it lies on a grid line. */
const GRID_BAR_MAX_THICKNESS_PT = 3;
/** A bar lies on a grid line when its centre is this close (points) to it. */
const GRID_LINE_SLACK_PT = 1.5;

/**
 * What is left of a loose shape once a ruled table has taken its borders: a thin bar on a grid line of the table is the table's own border
 * where it runs through the table, and drawing it too doubles it. Returns the shape itself when it is not such a bar (or does not touch the table),
 * and the pieces of the bar that lie outside the table otherwise (a rule that runs on past the table, over a second one beside it).
 */
const AXIS_TOLERANCE_PT = 0.05;

function isAxisBoxPath(shape: PdfContentShape): boolean {
  const { path } = shape;
  if (shape.kind !== 'path' || !path || path.length === 0 || shape.stroke !== undefined) return false;
  let at = 0;
  let points = 0;
  let startX = 0;
  let startY = 0;
  let prevX = 0;
  let prevY = 0;
  let hasMove = false;
  const onBox = (x: number, y: number): boolean =>
    (Math.abs(x - shape.x0) <= AXIS_TOLERANCE_PT || Math.abs(x - shape.x1) <= AXIS_TOLERANCE_PT) &&
    (Math.abs(y - shape.y0) <= AXIS_TOLERANCE_PT || Math.abs(y - shape.y1) <= AXIS_TOLERANCE_PT);
  const axisStep = (ax: number, ay: number, bx: number, by: number): boolean =>
    Math.abs(ax - bx) <= AXIS_TOLERANCE_PT || Math.abs(ay - by) <= AXIS_TOLERANCE_PT;
  while (at < path.length) {
    const op = path[at++];
    if (op === 0 || op === 1) {
      if (at + 2 > path.length) return false;
      const x = path[at++];
      const y = path[at++];
      if (!onBox(x, y)) return false;
      if (op === 0) {
        if (hasMove) return false;
        startX = x;
        startY = y;
        hasMove = true;
      } else if (!hasMove || !axisStep(prevX, prevY, x, y)) {
        return false;
      }
      prevX = x;
      prevY = y;
      points++;
    } else if (op === 4) {
      if (!hasMove || !axisStep(prevX, prevY, startX, startY)) return false;
    } else {
      return false;
    }
  }
  return points >= 4;
}

function outsideTable(shape: PdfContentShape, table: DetectedTable): PdfContentShape[] {
  if (table.kind !== 'lattice' || (shape.kind !== 'rect' && !isAxisBoxPath(shape)) || shape.fill === undefined || shape.gradient !== undefined) return [shape];
  const width = shape.x1 - shape.x0;
  const height = shape.y1 - shape.y0;
  if (Math.min(width, height) > GRID_BAR_MAX_THICKNESS_PT) return [shape];
  const horizontal = width >= height;
  const [from, to, across0, across1] = horizontal ? [shape.x0, shape.x1, shape.y0, shape.y1] : [shape.y0, shape.y1, shape.x0, shape.x1];
  const [tableFrom, tableTo] = horizontal ? [table.box.x0, table.box.x1] : [table.box.y0, table.box.y1];
  const [tableAcross0, tableAcross1] = horizontal ? [table.box.y0, table.box.y1] : [table.box.x0, table.box.x1];
  const centre = (across0 + across1) / 2;
  if (centre < tableAcross0 - GRID_LINE_SLACK_PT || centre > tableAcross1 + GRID_LINE_SLACK_PT || to <= tableFrom || from >= tableTo) return [shape];
  const edges = horizontal ? (table.rowEdges ?? []) : columnLefts(table).concat(table.box.x1);
  if (!edges.some((edge) => Math.abs(edge - centre) <= GRID_LINE_SLACK_PT)) return [shape];
  const rectPiece = (patch: Partial<PdfContentShape>): PdfContentShape => ({ ...shape, kind: 'rect', path: undefined, ...patch });
  const pieces: PdfContentShape[] = [];
  if (from < tableFrom) pieces.push(rectPiece(horizontal ? { x1: tableFrom } : { y1: tableFrom }));
  if (to > tableTo) pieces.push(rectPiece(horizontal ? { x0: tableTo } : { y0: tableTo }));
  return pieces;
}

/** The lines of text of a table's cells, each at the place the page sets it. */
function linesOfTable(table: DetectedTable): LayoutLine[] {
  return table.rows.flatMap((row) => row.flatMap((cell) => cell.paragraphs.flatMap((paragraph) => paragraph.lines)));
}

/** The attribute that merges a cell with those below it (`vMerge` marks a slot a cell above covers). */
function rowMergeOf(cell: TableCell): string {
  if (cell.continuation) return ' vMerge="1"';
  return cell.rowSpan > 1 ? ` rowSpan="${cell.rowSpan}"` : '';
}

/** The top of each row: the grid lines of a ruled table, so that its borders are drawn where the page's rules are; else the highest line of the row's cells. */
function rowTopsOf(table: DetectedTable): number[] {
  const { rowEdges } = table;
  if (table.kind === 'lattice' && rowEdges?.length === table.rows.length + 1) return rowEdges.slice(0, -1);
  return table.rows.map((row) => rowTopOf(row, table.box.y0));
}

/** Row heights in EMU; snaps monotonic tables onto `1/100 mm` (`360 EMU`) boundaries when Impress truncation drift reaches `HMM_DRIFT_LIMIT_EMU`. */
function tableRowHeightsEmu(table: DetectedTable, rowTops: readonly number[], scaleLength: (pts: number) => number): number[] {
  const raw = table.rows.map((_, index) => {
    const bottom = index + 1 < rowTops.length ? rowTops[index + 1] : table.box.y1;
    return scaleLength(Math.max(bottom - rowTops[index], 1));
  });
  const monotonic = rowTops.length > 0 && rowTops.every((top, index) => index === 0 || top >= rowTops[index - 1]) && table.box.y1 >= rowTops[rowTops.length - 1];
  if (!monotonic) return raw;
  const idealTotalEmu = scaleLength(Math.max(table.box.y1 - rowTops[0], 0));
  const truncatedTotalEmu = raw.reduce((sum, height) => sum + Math.floor(height / HMM_EMU) * HMM_EMU, 0);
  if (idealTotalEmu - truncatedTotalEmu < HMM_DRIFT_LIMIT_EMU) return raw;
  let drawnBottomHmm = 0;
  return table.rows.map((_, index) => {
    const bottom = index + 1 < rowTops.length ? rowTops[index + 1] : table.box.y1;
    const idealBottomHmm = Math.round(scaleLength(Math.max(bottom - rowTops[0], 0)) / HMM_EMU);
    const rowHmm = Math.max(1, idealBottomHmm - drawnBottomHmm);
    drawnBottomHmm += rowHmm;
    return rowHmm * HMM_EMU;
  });
}

/** The top of a table row: the highest line of its cells, or the table's top for a row of empty cells. */
function rowTopOf(row: TableCell[], fallback: number): number {
  const tops = row.flatMap((cell) => cell.paragraphs.flatMap((paragraph) => paragraph.lines.map((line) => line.box.y0)));
  return tops.length === 0 ? fallback : Math.min(...tops);
}

function runXml(run: StyledRun, sizeHundredths: number, face: Face): string {
  const { typeface, family } = run.monospace && face.family !== 'monospace' ? faceOf(undefined, true) : face;
  const font = `typeface="${escapeXmlText(typeface)}" pitchFamily="${PITCH_FAMILY[family]}"`;
  return (
    `<a:r><a:rPr lang="en-US" sz="${sizeHundredths}"${run.bold ? ' b="1"' : ''}${run.italic ? ' i="1"' : ''} dirty="0">` +
    `<a:solidFill><a:srgbClr val="${run.color ?? '000000'}"/></a:solidFill><a:latin ${font}/><a:cs ${font}/></a:rPr><a:t>${escapeXmlText(run.text)}</a:t></a:r>`
  );
}

interface ParagraphOptions {
  rtl?: boolean;
  align?: 'l' | 'ctr' | 'r';
  linePct?: number;
}

function paragraphXml(runs: readonly StyledRun[], sizePoints: number, face: Face, options: ParagraphOptions = {}): string {
  const rtl = options.rtl === true;
  const align = options.align ?? (rtl ? 'r' : 'l');
  const size = Math.min(MAX_FONT_HUNDREDTHS, Math.max(MIN_FONT_HUNDREDTHS, Math.round(sizePoints * 100)));
  const body = runs.filter((run) => run.text !== '').map((run) => runXml(run, size, face)).join('');
  const spacing =
    options.linePct === undefined
      ? ''
      : `<a:lnSpc><a:spcPct val="${options.linePct}"/></a:lnSpc><a:spcBef><a:spcPts val="0"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft>`;
  return `<a:p><a:pPr algn="${align}" rtl="${rtl ? 1 : 0}"${spacing === '' ? '/>' : `>${spacing}</a:pPr>`}${body}<a:endParaRPr lang="en-US" sz="${size}"/></a:p>`;
}

const THEME_COLOURS =
  '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
  '<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>';
const SOLID_PLACEHOLDER = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
const LINE_STYLE = `<a:ln w="6350" cap="flat" cmpd="sng" algn="ctr">${SOLID_PLACEHOLDER}<a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>`;
const EFFECT_STYLE = '<a:effectStyle><a:effectLst/></a:effectStyle>';

const THEME_XML =
  `${XML_DECLARATION}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements>` +
  `<a:clrScheme name="Office">${THEME_COLOURS}</a:clrScheme>` +
  '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
  `<a:fmtScheme name="Office"><a:fillStyleLst>${SOLID_PLACEHOLDER.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${LINE_STYLE.repeat(3)}</a:lnStyleLst>` +
  `<a:effectStyleLst>${EFFECT_STYLE.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${SOLID_PLACEHOLDER.repeat(3)}</a:bgFillStyleLst></a:fmtScheme>` +
  '</a:themeElements></a:theme>';

const MASTER_XML =
  `${XML_DECLARATION}<p:sldMaster ${NAMESPACES}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${EMPTY_GROUP}</p:spTree></p:cSld>` +
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
  '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
  '<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang="en-US"/></a:defPPr></p:otherStyle></p:txStyles></p:sldMaster>';

const LAYOUT_XML =
  `${XML_DECLARATION}<p:sldLayout ${NAMESPACES} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${EMPTY_GROUP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

function relationships(entries: readonly { id: string; type: string; target: string }[]): string {
  const items = entries.map((entry) => `<Relationship Id="${entry.id}" Type="${REL_TYPE}/${entry.type}" Target="${entry.target}"/>`).join('');
  return `${XML_DECLARATION}<Relationships xmlns="${REL_NAMESPACE}">${items}</Relationships>`;
}

function addPptxPackageScaffold(
  zip: ZipArchive,
  slideCount: number,
  slide: { cx: number; cy: number },
  title: string,
  mediaDefaults: string
): void {
  const slideEntries = Array.from({ length: slideCount }, (_, idx) => `<p:sldId id="${256 + idx}" r:id="rId${idx + 3}"/>`);
  const slideOverrides = Array.from(
    { length: slideCount },
    (_, idx) => `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
  ).join('');
  zip.file(
    '[Content_Types].xml',
    `${XML_DECLARATION}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${mediaDefaults}` +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      slideOverrides +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'
  );
  zip.file(
    '_rels/.rels',
    `${XML_DECLARATION}<Relationships xmlns="${REL_NAMESPACE}"><Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="ppt/presentation.xml"/>` +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>'
  );
  zip.file(
    'docProps/core.xml',
    `${XML_DECLARATION}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXmlText(title)}</dc:title></cp:coreProperties>`
  );
  zip.file(
    'ppt/presentation.xml',
    `${XML_DECLARATION}<p:presentation ${NAMESPACES}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideEntries.join('')}</p:sldIdLst>` +
      `<p:sldSz cx="${slide.cx}" cy="${slide.cy}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    relationships([
      { id: 'rId1', type: 'slideMaster', target: 'slideMasters/slideMaster1.xml' },
      { id: 'rId2', type: 'theme', target: 'theme/theme1.xml' },
      ...Array.from({ length: slideCount }, (_, idx) => ({ id: `rId${idx + 3}`, type: 'slide', target: `slides/slide${idx + 1}.xml` })),
    ])
  );
  zip.file('ppt/slideMasters/slideMaster1.xml', MASTER_XML);
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    relationships([
      { id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: 'theme', target: '../theme/theme1.xml' },
    ])
  );
  zip.file('ppt/slideLayouts/slideLayout1.xml', LAYOUT_XML);
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relationships([{ id: 'rId1', type: 'slideMaster', target: '../slideMasters/slideMaster1.xml' }]));
  zip.file('ppt/theme/theme1.xml', THEME_XML);
}

export interface TitledSlide {
  title: string;
  bullets: readonly string[];
}

function titledSlideXml(slide: TitledSlide): string {
  const titleShape =
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="685800" y="609600"/><a:ext cx="7772400" cy="1143000"/></a:xfrm></p:spPr>' +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3200" b="1"><a:solidFill><a:srgbClr val="5C6BC0"/></a:solidFill></a:rPr><a:t>${escapeXmlText(slide.title)}</a:t></a:r></a:p></p:txBody></p:sp>`;
  if (slide.bullets.length === 0) {
    return `${XML_DECLARATION}<p:sld ${NAMESPACES}><p:cSld><p:spTree>${EMPTY_GROUP}${titleShape}</p:spTree></p:cSld></p:sld>`;
  }
  const bulletsXml = slide.bullets
    .map(
      (bullet) =>
        `<a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US" sz="1800"><a:solidFill><a:srgbClr val="4D536B"/></a:solidFill></a:rPr><a:t>${escapeXmlText(bullet)}</a:t></a:r></a:p>`
    )
    .join('');
  const bodyShape =
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="685800" y="1981200"/><a:ext cx="7772400" cy="2800000"/></a:xfrm></p:spPr>' +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${bulletsXml}</p:txBody></p:sp>`;
  return `${XML_DECLARATION}<p:sld ${NAMESPACES}><p:cSld><p:spTree>${EMPTY_GROUP}${titleShape}${bodyShape}</p:spTree></p:cSld></p:sld>`;
}

/** Writes an ECMA-376 16:9 presentation from titled bullet slides. */
export async function writeTitledSlidePackage(slides: readonly TitledSlide[], title: string): Promise<Buffer> {
  if (slides.length === 0) throw new ConversionFailedError('There is no text to put on slides.');
  const zip = new ZipArchive();
  const slideRel = relationships([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }]);
  slides.forEach((slide, idx) => {
    const number = idx + 1;
    zip.file(`ppt/slides/slide${number}.xml`, titledSlideXml(slide));
    zip.file(`ppt/slides/_rels/slide${number}.xml.rels`, slideRel);
  });
  addPptxPackageScaffold(zip, slides.length, { cx: 9_144_000, cy: 5_143_500 }, title, '');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const MEDIA_TYPES = { jpeg: { extension: 'jpeg', mime: 'image/jpeg' }, png: { extension: 'png', mime: 'image/png' } } as const;

function emitParagraphBlock(
  slideXml: SlideXml,
  paragraph: Paragraph,
  fonts: ReadonlyMap<string, PdfContentFont>,
  legacyBridge: boolean
): void {
  if (legacyBridge) {
    slideXml.paragraph(paragraph, fonts);
    return;
  }
  for (const line of paragraph.lines) slideXml.line(line, fonts);
}

function emitUnboxedTable(
  slideXml: SlideXml,
  table: DetectedTable,
  fonts: ReadonlyMap<string, PdfContentFont>,
  legacyBridge: boolean
): void {
  if (!legacyBridge) {
    for (const line of linesOfTable(table)) slideXml.line(line, fonts);
    return;
  }
  for (const row of table.rows) {
    for (const cell of row) {
      if (cell.continuation) continue;
      for (const paragraph of cell.paragraphs) slideXml.paragraph(paragraph, fonts);
    }
  }
}

/** Writes the presentation of the pages. */
export async function writePackage(
  pages: readonly SlidePage[],
  fonts: ReadonlyMap<string, PdfContentFont>,
  title: string,
  packageOptions: WritePackageOptions = {}
): Promise<Buffer> {
  if (pages.length === 0) throw new ConversionFailedError('The PDF has no pages to put on slides.');
  const legacyBridge = packageOptions.legacyPptBridge === true;
  if (legacyBridge && pages.length > PPT_BRIDGE_MAX_SLIDES) {
    throw new PayloadLimitError(
      `Presentation has ${pages.length} slides, exceeding the ${PPT_BRIDGE_MAX_SLIDES}-slide limit for PowerPoint 97-2003 export.`
    );
  }
  const slide = slideSizeOf(pages);
  const zip = new ZipArchive();
  // A picture the pages place more than once is one file of the package.
  const mediaOf = new Map<Uint8Array, { name: string; mime: string }>();
  const mediaNames: string[] = [];
  let emittedVectors = 0;
  let totalShapes = 0;

  pages.forEach((page, index) => {
    const number = index + 1;
    const relations: { id: string; type: string; target: string }[] = [{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }];
    const relationOf = new Map<Uint8Array, string>();
    const slideXml = new SlideXml(placementOf(slide), (image) => {
      if (!image.data || !image.format) return null;
      const known = relationOf.get(image.data);
      if (known) return known;
      let media = mediaOf.get(image.data);
      if (!media) {
        const type = MEDIA_TYPES[image.format];
        media = { name: `image${mediaNames.length + 1}.${type.extension}`, mime: type.mime };
        mediaOf.set(image.data, media);
        mediaNames.push(media.name);
        zip.file(`ppt/media/${media.name}`, image.data);
      }
      const id = `rId${relations.length + 1}`;
      relations.push({ id, type: 'image', target: `../media/${media.name}` });
      relationOf.set(image.data, id);
      return id;
    });
    if (page.plainText !== undefined) {
      slideXml.plainText(page.plainText, page);
    } else {
      const ruled = new RuleIndex(page.rules);
      const blocks = page.blocks.map((block) => (block.kind === 'table' ? { ...block, table: snapToRules(block.table, ruled) } : block));
      const tables = blocks.flatMap((block) => (block.kind === 'table' && isUniformlyRuled(block.table, page.rules, fonts) ? [block.table] : []));
      const tableSet = new Set(tables);
      const rules = page.rules.filter((rule) => rule.inShape !== true && !tables.some((table) => ruleInside(rule, table.box)));
      const shapes = tables.reduce((left, table) => left.flatMap((shape) => outsideTable(shape, table)), page.shapes);
      const vectorCount = shapes.length + rules.length;
      const emitVectors =
        !legacyBridge ||
        (vectorCount <= PPT_BRIDGE_MAX_VECTOR_SHAPES_PER_SLIDE &&
          emittedVectors + vectorCount <= PPT_BRIDGE_MAX_VECTOR_SHAPES_TOTAL);
      if (emitVectors && legacyBridge) emittedVectors += vectorCount;
      // Pictures, shapes and rules go in the order the page paints them, so a band drawn over a picture stays over it.
      const painted: { z: number; draw: () => void }[] = [
        ...page.images.map((image) => ({ z: image.z ?? -1, draw: () => slideXml.picture(image) })),
        ...(emitVectors
          ? [
              ...shapes.map((shape) => ({ z: shape.z, draw: () => slideXml.shape(shape) })),
              ...rules.map((rule) => ({ z: rule.z ?? -1, draw: () => (rule.thickness <= MAX_RULE_THICKNESS_PT ? slideXml.rule(rule) : slideXml.shape(barOf(rule))) })),
            ]
          : []),
      ];
      for (const { draw } of painted.sort((a, b) => a.z - b.z)) draw();
      for (const block of blocks) {
        if (block.kind === 'table' && tableSet.has(block.table)) slideXml.table(block.table, fonts, borderOf(block.table, page.rules), ruled);
        else if (block.kind === 'table') emitUnboxedTable(slideXml, block.table, fonts, legacyBridge);
        else if (block.kind === 'paragraph') emitParagraphBlock(slideXml, block.paragraph, fonts, legacyBridge);
      }
    }
    if (legacyBridge) {
      totalShapes += slideXml.shapeCount();
      if (totalShapes > PPT_BRIDGE_MAX_SHAPES_TOTAL) {
        throw new PayloadLimitError(
          `Presentation exceeds the ${PPT_BRIDGE_MAX_SHAPES_TOTAL}-shape limit for PowerPoint 97-2003 export.`
        );
      }
    }
    zip.file(`ppt/slides/slide${number}.xml`, slideXml.toXml());
    zip.file(`ppt/slides/_rels/slide${number}.xml.rels`, relationships(relations));
  });

  const mediaDefaults = [...new Set([...mediaOf.values()].map((media) => `<Default Extension="${media.name.split('.')[1]}" ContentType="${media.mime}"/>`))].join('');
  addPptxPackageScaffold(zip, pages.length, slide, title, mediaDefaults);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * A presentation from a PDF: one slide for each page.
 * For the failures of reading the document see `readPdfContentForOffice`; a document that needs more than the layout analysis allows
 * a page is refused as it is for a Word document (`PdfLayoutLimitError`).
 */
export async function pdfToPptx(source: Buffer, options: ConversionOptions, title: string): Promise<Buffer> {
  const legacyPptBridge = (options as Record<symbol, unknown>)[PPTX_LEGACY_PPT_BRIDGE] === true;
  const content = await readPdfContentForOffice(source, options, { images: true, colour: true, select: pageSelectionOf(options) });
  const fonts = new Map<string, PdfContentFont>();
  const noteFonts = (list: readonly PdfContentFont[]): void => list.forEach((font) => fonts.set(font.name, font));
  if (content.kind === 'layout') {
    if (legacyPptBridge && content.extracted.pages.length > PPT_BRIDGE_MAX_SLIDES) {
      throw new PayloadLimitError(
        `Presentation has ${content.extracted.pages.length} slides, exceeding the ${PPT_BRIDGE_MAX_SLIDES}-slide limit for PowerPoint 97-2003 export.`
      );
    }
    noteFonts(content.extracted.fonts);
    const layouts = layoutPdfPages(content.extracted.pages, content.extracted.fonts);
    return writePackage(
      layouts.map(({ page, blocks }) => ({ width: page.width, height: page.height, images: page.images, rules: page.rules, shapes: page.shapes ?? [], blocks })),
      fonts,
      title,
      legacyPptBridge ? { legacyPptBridge: true } : undefined
    );
  }
  // Pages read by OCR (and the pages of a scan's document that kept their text layer) have text and no geometry.
  const known = new Map((content.extracted?.pages ?? []).map((page) => [page.pageNumber, page]));
  const pages: SlidePage[] = content.pages.map(({ pageNumber, text }) => {
    const page = known.get(pageNumber);
    return { width: page?.width ?? LETTER_WIDTH_PT, height: page?.height ?? LETTER_HEIGHT_PT, images: [], rules: [], shapes: [], blocks: [], plainText: text };
  });
  return writePackage(pages, fonts, title, legacyPptBridge ? { legacyPptBridge: true } : undefined);
}
