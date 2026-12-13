import { safeDecodeXmlEntities, safeExtractXmlElements } from '../safe-xml-scanner';
import { PayloadLimitError } from '../../types';
import { DOCX_MAX_TABLE_COLUMNS } from '../docx-model';
import { decodeDocxSymbolCode, mapDocxRunSymbolText } from '../docx-styles';
import { isSymbolFontName } from '../symbol-font-map';
import { withoutElements } from './xml-without';
import { type DocxBlockElement, type DocxParagraph, type DocxRun, type DocxTable, type DocxTableCell, type OpenXmlChartData, type TableBorder } from './types';
import { parseOpenXmlChart } from './chart-parse';
import { renderChartToSvg } from './chart-svg';
import { renderDrawingMlToSvg } from './drawingml-shapes';
import { safeExtractDocxBlocks, safeExtractFirstXmlElement, safeExtractXmlTags } from './xml-helpers';

const SYMBOL_CHAR_HEX = /^[0-9a-f]{1,4}$/i;

function extractRunSymbolFont(rXml: string): string | undefined {
  const rPr = safeExtractFirstXmlElement(rXml, 'w:rPr');
  if (!rPr) return undefined;
  const rFonts = safeExtractFirstXmlElement(rPr.content, 'w:rFonts');
  if (!rFonts) return undefined;
  const candidates = [
    rFonts.attrs['w:ascii'] ?? rFonts.attrs.ascii,
    rFonts.attrs['w:hAnsi'] ?? rFonts.attrs.hAnsi,
    rFonts.attrs['w:cs'] ?? rFonts.attrs.cs,
    rFonts.attrs['w:eastAsia'] ?? rFonts.attrs.eastAsia,
  ];
  return candidates.find((name): name is string => name !== undefined && name.trim() !== '' && isSymbolFontName(name));
}

function extractDocxRunText(rContent: string, symbolFont: string | undefined): string {
  const parts: string[] = [];
  for (const el of safeExtractXmlElements(rContent, ['w:t', 'w:sym'])) {
    if (el.localName === 'sym') {
      const code = el.attrs['w:char'] ?? el.attrs.char;
      if (code !== undefined && SYMBOL_CHAR_HEX.test(code)) {
        const font = el.attrs['w:font'] ?? el.attrs.font ?? symbolFont;
        parts.push(decodeDocxSymbolCode(font, Number.parseInt(code, 16)));
      }
      continue;
    }
    const decoded = safeDecodeXmlEntities(el.content.replace(/<[^>]+>/g, ''));
    parts.push(mapDocxRunSymbolText(decoded, symbolFont));
  }
  return parts.join('');
}

function extractCellParagraphText(xml: string): string {
  const rEls = safeExtractXmlElements(xml, 'w:r');
  if (rEls.length > 0) {
    return rEls.map((rEl) => extractDocxRunText(rEl.content, extractRunSymbolFont(rEl.raw))).join('').trim();
  }
  return extractDocxRunText(xml, undefined).trim();
}

function borderStyleOf(val: string): 'double' | 'dashed' | 'dotted' | 'solid' {
  if (val === 'double') return 'double';
  if (val.includes('dash')) return 'dashed';
  return val.includes('dot') ? 'dotted' : 'solid';
}

function headingLevelOf(isHeading1: boolean, isHeading2: boolean, isHeading3: boolean, isHeading: boolean): number {
  if (isHeading1) return 1;
  if (isHeading2) return 2;
  if (isHeading3) return 3;
  return isHeading ? 2 : 0;
}

export function parseBorder(borderXml: string): TableBorder | undefined {
  if (!borderXml) return undefined;
  const valMatch = borderXml.match(/w:val="([^"]+)"/);
  const val = valMatch ? valMatch[1] : 'single';
  if (val === 'none' || val === 'nil') return { style: 'none' };
  const szMatch = borderXml.match(/w:sz="(\d+)"/);
  const sz = szMatch ? parseInt(szMatch[1], 10) / 8 : 0.5; // in pt (w:sz is in eighths of a point)
  const colMatch = borderXml.match(/w:color="([A-Fa-f0-9]{6})"/);
  const color = colMatch ? `#${colMatch[1]}` : '#CCD2FC';
  return { style: borderStyleOf(val), size: sz, color };
}

function parseDrawingBlockElement(
  dXml: string,
  chartMap?: Map<string, string>
): DocxBlockElement | null {
  const chartRefMatch = dXml.match(/<c:chart\b[^>]*?(?:r:id|id)="([^"]+)"/i);
  let parsedChart: OpenXmlChartData | null = null;
  if (chartRefMatch && chartMap?.has(chartRefMatch[1])) {
    parsedChart = parseOpenXmlChart(chartMap.get(chartRefMatch[1])!);
  } else if (
    dXml.includes('<c:chart') ||
    dXml.includes('<c:plotArea') ||
    dXml.includes('<c:chartSpace>')
  ) {
    parsedChart = parseOpenXmlChart(dXml);
  }

  if (parsedChart) {
    const extMatch =
      dXml.match(/<wp:extent\b[^>]*?cx="(\d+)"[^>]*?cy="(\d+)"/i) ||
      dXml.match(/<a:ext\b[^>]*?cx="(\d+)"[^>]*?cy="(\d+)"/i);
    const chartW = extMatch ? Math.max(100, Math.round(parseInt(extMatch[1], 10) / 12700)) : 500;
    const chartH = extMatch ? Math.max(80, Math.round(parseInt(extMatch[2], 10) / 12700)) : 300;
    const chartSvg = renderChartToSvg(parsedChart, chartW, chartH);
    return {
      type: 'drawing',
      svg: chartSvg,
      chart: parsedChart,
      shapes: [
        {
          geomType: 'preset',
          presetGeom: 'rect',
          x: 0,
          y: 0,
          width: chartW,
          height: chartH,
          chart: parsedChart,
          chartSvg,
          text: parsedChart.title || `${parsedChart.type} chart`,
        },
      ],
    };
  }

  const res = renderDrawingMlToSvg(dXml);
  if (res.shapes.length > 0) {
    const chartShape = res.shapes.find((s) => s.chart);
    return {
      type: 'drawing',
      svg: res.svg,
      shapes: res.shapes,
      chart: chartShape?.chart,
    };
  }

  return null;
}

export interface WordTableStyle {
  borders?: DocxTable['tblBorders'];
  shading?: string;
}

export function parseWordStyles(stylesXml: string): Map<string, WordTableStyle> {
  const styleMap = new Map<string, WordTableStyle>();
  if (!stylesXml) return styleMap;

  const styleTags = safeExtractXmlTags(stylesXml, 'w:style');
  for (const sXml of styleTags) {
    const isTableStyle = /w:type="table"/.test(sXml);
    if (!isTableStyle) continue;

    const idMatch = sXml.match(/w:styleId="([^"]+)"/);
    if (!idMatch) continue;
    const styleId = idMatch[1];

    let borders: DocxTable['tblBorders'] | undefined;
    const tblBordersEl = safeExtractFirstXmlElement(sXml, 'w:tblBorders');
    if (tblBordersEl) {
      const bXml = tblBordersEl.content;
      const topEl = safeExtractFirstXmlElement(bXml, 'w:top');
      const bottomEl = safeExtractFirstXmlElement(bXml, 'w:bottom');
      const leftEl = safeExtractFirstXmlElement(bXml, 'w:left');
      const rightEl = safeExtractFirstXmlElement(bXml, 'w:right');
      const inHEl = safeExtractFirstXmlElement(bXml, 'w:insideH');
      const inVEl = safeExtractFirstXmlElement(bXml, 'w:insideV');
      borders = {
        top: parseBorder(topEl ? topEl.raw : ''),
        bottom: parseBorder(bottomEl ? bottomEl.raw : ''),
        left: parseBorder(leftEl ? leftEl.raw : ''),
        right: parseBorder(rightEl ? rightEl.raw : ''),
        insideH: parseBorder(inHEl ? inHEl.raw : ''),
        insideV: parseBorder(inVEl ? inVEl.raw : ''),
      };
    }

    const shdMatch = sXml.match(/<w:shd[^>]*w:fill="([A-Fa-f0-9]{6})"/);
    const shading = shdMatch ? shdMatch[1] : undefined;

    styleMap.set(styleId, { borders, shading });
  }

  return styleMap;
}

/** Reads a table cell's `<w:gridSpan w:val="..."/>` while enforcing `DOCX_MAX_TABLE_COLUMNS` against the current column offset. */
function readCellColumnSpan(tcXml: string, currentGridCol: number): number {
  const spanMatch = tcXml.match(/<w:gridSpan[^>]*w:val="(\d+)"/);
  const colSpan = spanMatch ? Math.max(1, Number.parseInt(spanMatch[1], 10)) : 1;
  if (!Number.isSafeInteger(colSpan) || currentGridCol + colSpan > DOCX_MAX_TABLE_COLUMNS) {
    throw new PayloadLimitError(`A table spans more than ${DOCX_MAX_TABLE_COLUMNS} columns.`);
  }
  return colSpan;
}

/** Parses bounded `<w:tblGrid><w:gridCol w:w="..."/></w:tblGrid>` column widths. */
function parseTableGridWidths(chunk: string): number[] | undefined {
  const tblGridEl = safeExtractFirstXmlElement(chunk, 'w:tblGrid');
  if (!tblGridEl) return undefined;
  const gridCols = safeExtractXmlElements(tblGridEl.content, 'w:gridCol', { maxElements: DOCX_MAX_TABLE_COLUMNS + 1 });
  if (gridCols.length > DOCX_MAX_TABLE_COLUMNS) {
    throw new PayloadLimitError(`A table spans more than ${DOCX_MAX_TABLE_COLUMNS} columns.`);
  }
  const parsedWidths: number[] = [];
  for (const colEl of gridCols) {
    const widthAttr = colEl.attrs['w:w'] ?? colEl.attrs.w;
    if (widthAttr && /^\d+$/.test(widthAttr)) {
      parsedWidths.push(Number.parseInt(widthAttr, 10));
    }
  }
  return parsedWidths.length > 0 ? parsedWidths : undefined;
}

function parseCellBorders(tcXml: string): DocxTableCell['borders'] {
  const tcBordersEl = safeExtractFirstXmlElement(tcXml, 'w:tcBorders');
  if (!tcBordersEl) return undefined;
  const bXml = tcBordersEl.content;
  const topEl = safeExtractFirstXmlElement(bXml, 'w:top');
  const bottomEl = safeExtractFirstXmlElement(bXml, 'w:bottom');
  const leftEl = safeExtractFirstXmlElement(bXml, 'w:left');
  const rightEl = safeExtractFirstXmlElement(bXml, 'w:right');
  return {
    top: parseBorder(topEl ? topEl.raw : ''),
    bottom: parseBorder(bottomEl ? bottomEl.raw : ''),
    left: parseBorder(leftEl ? leftEl.raw : ''),
    right: parseBorder(rightEl ? rightEl.raw : ''),
  };
}

function parseTableBorders(chunk: string, inherited?: DocxTable['tblBorders']): DocxTable['tblBorders'] {
  const tblBordersEl = safeExtractFirstXmlElement(chunk, 'w:tblBorders');
  if (!tblBordersEl) return inherited;
  const bXml = tblBordersEl.content;
  const topEl = safeExtractFirstXmlElement(bXml, 'w:top');
  const bottomEl = safeExtractFirstXmlElement(bXml, 'w:bottom');
  const leftEl = safeExtractFirstXmlElement(bXml, 'w:left');
  const rightEl = safeExtractFirstXmlElement(bXml, 'w:right');
  const inHEl = safeExtractFirstXmlElement(bXml, 'w:insideH');
  const inVEl = safeExtractFirstXmlElement(bXml, 'w:insideV');
  return {
    top: parseBorder(topEl ? topEl.raw : ''),
    bottom: parseBorder(bottomEl ? bottomEl.raw : ''),
    left: parseBorder(leftEl ? leftEl.raw : ''),
    right: parseBorder(rightEl ? rightEl.raw : ''),
    insideH: parseBorder(inHEl ? inHEl.raw : ''),
    insideV: parseBorder(inVEl ? inVEl.raw : ''),
  };
}

function applyCellVerticalMerge(
  vMergeType: 'restart' | 'continue' | undefined,
  cellObj: DocxTableCell,
  ctx: {
    activeVMerge: Map<number, { cell: DocxTableCell; rowIdx: number }>;
    currentGridCol: number;
    colSpan: number;
    rIdx: number;
    cellText: string;
    fullCellText: string;
  }
): void {
  const { activeVMerge, currentGridCol, colSpan, rIdx, cellText, fullCellText } = ctx;
  if (vMergeType === 'restart') {
    cellObj.rowSpan = 1;
    for (let c = 0; c < colSpan; c++) {
      activeVMerge.set(currentGridCol + c, { cell: cellObj, rowIdx: rIdx });
    }
    return;
  }
  if (vMergeType === 'continue') {
    const mergeRoot = activeVMerge.get(currentGridCol);
    if (!mergeRoot) return;
    if (mergeRoot.rowIdx !== rIdx) {
      mergeRoot.cell.rowSpan = (mergeRoot.cell.rowSpan || 1) + 1;
      mergeRoot.rowIdx = rIdx;
    }
    if (cellText) {
      mergeRoot.cell.text = mergeRoot.cell.text ? `${mergeRoot.cell.text}\n${cellText}` : cellText;
      mergeRoot.cell.fullCellText = mergeRoot.cell.fullCellText
        ? `${mergeRoot.cell.fullCellText}\n${fullCellText}`
        : fullCellText;
    }
    cellObj.rowSpan = 0;
    return;
  }
  for (let c = 0; c < colSpan; c++) {
    activeVMerge.delete(currentGridCol + c);
  }
}

function parseSingleDocxTableCell(
  tcXml: string,
  ctx: {
    inheritedStyle?: WordTableStyle;
    styleMap?: Map<string, WordTableStyle>;
    depth: number;
    isHeader: boolean;
    currentGridCol: number;
    rIdx: number;
    activeVMerge: Map<number, { cell: DocxTableCell; rowIdx: number }>;
  }
): { cellObj: DocxTableCell; fullCellText: string; colSpan: number } {
  const shdMatch = tcXml.match(/<w:shd[^>]*w:fill="([A-Fa-f0-9]{6})"/);
  const shading = shdMatch ? shdMatch[1] : ctx.inheritedStyle?.shading;
  const colSpan = readCellColumnSpan(tcXml, ctx.currentGridCol);

  const vMergeMatch = tcXml.match(/<w:vMerge\b([^>]*)\/?>/);
  let vMergeType: 'restart' | 'continue' | undefined;
  if (vMergeMatch) {
    const valMatch = vMergeMatch[1].match(/w:val="([^"]+)"/);
    vMergeType = valMatch && valMatch[1] === 'restart' ? 'restart' : 'continue';
  }

  const jcMatch = tcXml.match(/<w:jc\b[^>]*w:val="([^"]+)"/i);
  const alignment =
    jcMatch && ['left', 'center', 'right'].includes(jcMatch[1])
      ? (jcMatch[1] as 'left' | 'center' | 'right')
      : undefined;

  const nestedTblEls = safeExtractXmlElements(tcXml, 'w:tbl');
  const nestedTables: DocxTable[] = [];
  let directTcXml = tcXml;
  for (const nEl of nestedTblEls) {
    const parsedN = parseSingleDocxTable(nEl.raw, ctx.styleMap, ctx.depth + 1);
    if (parsedN) nestedTables.push(parsedN);
    directTcXml = directTcXml.replace(nEl.raw, '');
  }

  const pList = safeExtractXmlTags(directTcXml, 'w:p');
  const cellText =
    pList.length > 0
      ? pList
          .map((pXml) => extractCellParagraphText(pXml))
          .filter(Boolean)
          .join('\n')
      : extractCellParagraphText(directTcXml);

  let fullCellText = cellText;
  for (const nTbl of nestedTables) {
    if (nTbl.rows.length > 0) {
      const nestedRowsText = nTbl.rows.map((r) => r.join(' | ')).join('\n');
      fullCellText = fullCellText ? `${fullCellText}\n${nestedRowsText}` : nestedRowsText;
    }
  }

  const cellObj: DocxTableCell = {
    text: cellText,
    fullCellText,
    shading,
    colSpan,
    isHeader: ctx.isHeader,
    borders: parseCellBorders(tcXml),
    alignment,
    nestedTable: nestedTables[0],
    nestedTables: nestedTables.length > 0 ? nestedTables : undefined,
  };

  applyCellVerticalMerge(vMergeType, cellObj, {
    activeVMerge: ctx.activeVMerge,
    currentGridCol: ctx.currentGridCol,
    colSpan,
    rIdx: ctx.rIdx,
    cellText,
    fullCellText,
  });

  return { cellObj, fullCellText, colSpan };
}

function parseSingleDocxTable(
  chunk: string,
  styleMap?: Map<string, WordTableStyle>,
  depth: number = 0
): DocxTable | null {
  if (depth > 16) return null;
  const rows: string[][] = [];
  const structuredRows: DocxTableCell[][] = [];

  const styleMatch = chunk.match(/<w:tblStyle[^>]*w:val="([^"]+)"/);
  const tableStyleId = styleMatch ? styleMatch[1] : undefined;
  const inheritedStyle = tableStyleId && styleMap ? styleMap.get(tableStyleId) : undefined;
  const tblBorders = parseTableBorders(chunk, inheritedStyle?.borders);

  const trList = safeExtractXmlTags(chunk, 'w:tr');
  const activeVMerge = new Map<number, { cell: DocxTableCell; rowIdx: number }>();

  for (let rIdx = 0; rIdx < trList.length; rIdx++) {
    const trXml = trList[rIdx];
    const rowCells: string[] = [];
    const sCells: DocxTableCell[] = [];
    const isHeader = /<w:tblHeader(\/|>)/.test(trXml) || rIdx === 0;

    let currentGridCol = 0;
    for (const tcXml of safeExtractXmlTags(trXml, 'w:tc')) {
      const parsed = parseSingleDocxTableCell(tcXml, {
        inheritedStyle,
        styleMap,
        depth,
        isHeader,
        currentGridCol,
        rIdx,
        activeVMerge,
      });
      currentGridCol += parsed.colSpan;
      rowCells.push(parsed.fullCellText);
      sCells.push(parsed.cellObj);
    }

    if (rowCells.length > 0) {
      rows.push(rowCells);
      structuredRows.push(sCells);
    }
  }

  const colWidths = parseTableGridWidths(chunk);
  if (rows.length === 0) return null;

  const maxStructuredCols = structuredRows.reduce(
    (max, sr) => Math.max(max, sr.reduce((sum, c) => sum + Math.max(1, c.colSpan || 1), 0)),
    0
  );
  const gridColCount = rows.reduce((max, r) => Math.max(max, r.length), maxStructuredCols);
  const maxCols = colWidths && colWidths.length > 0 ? Math.max(colWidths.length, gridColCount) : gridColCount;

  return {
    rowCount: rows.length,
    colCount: maxCols,
    colWidths,
    rows,
    structuredRows,
    tblBorders,
  };
}

const ALLOWED_JC: ReadonlySet<string> = new Set(['left', 'center', 'right', 'both', 'justify', 'start', 'end']);

export function parseDocxXml(
  xml: string,
  chartMap?: Map<string, string>,
  styleMap?: Map<string, WordTableStyle>
): {
  paragraphs: DocxParagraph[];
  tables: DocxTable[];
  elements: DocxBlockElement[];
} {
  const paragraphs: DocxParagraph[] = [];
  const tables: DocxTable[] = [];
  const elements: DocxBlockElement[] = [];

  const bodyOpen = xml.indexOf('<w:body');
  const bodyClose = xml.indexOf('</w:body>');
  const bodyXml =
    bodyOpen !== -1 && bodyClose !== -1 && bodyClose > bodyOpen
      ? xml.slice(bodyOpen, bodyClose + 9)
      : xml;

  const blocks = safeExtractDocxBlocks(withoutElements(bodyXml, 'w:rt'));

  for (const chunk of blocks) {
    // If chunk is a standalone Drawing (<w:drawing>)
    if (chunk.startsWith('<w:drawing')) {
      const el = parseDrawingBlockElement(chunk, chartMap);
      if (el) elements.push(el);
      continue;
    }

    // If chunk is a Table (<w:tbl>)
    if (chunk.startsWith('<w:tbl')) {
      const tbl = parseSingleDocxTable(chunk, styleMap);
      if (tbl) {
        tables.push(tbl);
        elements.push({ type: 'table', table: tbl });
      }
      continue;
    }

    // Chunk is a Paragraph (<w:p>)
    const isHeading1 = /<w:pStyle\s+[^>]*w:val="Heading1"/i.test(chunk);
    const isHeading2 = /<w:pStyle\s+[^>]*w:val="Heading2"/i.test(chunk);
    const isHeading3 = /<w:pStyle\s+[^>]*w:val="Heading3"/i.test(chunk);
    const isHeading = isHeading1 || isHeading2 || isHeading3 || /<w:pStyle\s+[^>]*w:val="Heading/i.test(chunk);
    const headingLevel = headingLevelOf(isHeading1, isHeading2, isHeading3, isHeading);

    const jcMatch = chunk.match(/<w:jc\s+[^>]*w:val="([^"]+)"/);
    const alignment =
      jcMatch && ALLOWED_JC.has(jcMatch[1]) ? (jcMatch[1] as DocxParagraph['alignment']) : undefined;
    const isBullet = /<w:numPr(\/|>)/.test(chunk);

    // Extract runs (<w:r>)
    const runs: DocxRun[] = [];
    const rEls = safeExtractXmlElements(chunk, 'w:r');
    let overallBold = false;
    let overallItalic = false;

    for (const rEl of rEls) {
      const rXml = rEl.raw;
      const rBold = /<w:b(\/|>)/.test(rXml);
      const rItalic = /<w:i(\/|>)/.test(rXml);
      const rUnderline = /<w:u(\/|>)/.test(rXml);
      const rStrike = /<w:strike(\/|>)/.test(rXml);

      const colorMatch = rXml.match(/<w:color\s+[^>]*w:val="([A-Fa-f0-9]{6})"/);
      const color = colorMatch ? colorMatch[1] : undefined;

      const szMatch = rXml.match(/<w:sz\s+[^>]*w:val="(\d+)"/);
      const fontSize = szMatch ? parseInt(szMatch[1], 10) / 2 : undefined;

      const rText = extractDocxRunText(rEl.content, extractRunSymbolFont(rXml));

      if (rText) {
        if (rBold) overallBold = true;
        if (rItalic) overallItalic = true;
        runs.push({
          text: rText,
          isBold: rBold,
          isItalic: rItalic,
          isUnderline: rUnderline,
          isStrike: rStrike,
          color,
          fontSize,
        });
      }
    }

    const text = runs.map((r) => r.text).join('').trim();
    if (text.length > 0) {
      const p: DocxParagraph = {
        text,
        runs,
        isHeading,
        headingLevel,
        isBold: overallBold,
        isItalic: overallItalic,
        alignment,
        isBullet,
      };
      paragraphs.push(p);
      elements.push({ type: 'paragraph', paragraph: p });
    }

    // Extract inline DrawingML drawings from paragraph chunk
    if (chunk.includes('<w:drawing')) {
      const drawingEls = safeExtractXmlElements(chunk, 'w:drawing');
      for (const dEl of drawingEls) {
        const el = parseDrawingBlockElement(dEl.raw, chartMap);
        if (el) elements.push(el);
      }
    }
  }

  return { paragraphs, tables, elements };
}
