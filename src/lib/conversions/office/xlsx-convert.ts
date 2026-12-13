import { ConversionOptions, ConversionResult, InvalidSheetIndexError } from '../../types';
import { renderPdfTables } from '../pdf-table-layout';
import { openOpcPackage } from '../package-access';
import { ZipArchive } from '../../archive/zip-archive';
import { unconvertibleOfficeTarget } from '../native-engine-pairs';
import { type WorkbookCompression, writeXlsx, writeXlsxWorkbook } from '../xlsx-writer';
import type { PageSelectionOptions } from '../page-range';
import { readPdfSheets } from '../pdf-sheets';
import { decodeSheetJson, parseJsonTableCells } from '../sheet-text-tables';
import { type OfficeWorksheet } from './types';
import { renderPdfChart } from './pdf-chart';
import { parseAllXlsxWorksheets } from './xlsx-parse';
import { formatCsvCell, sanitizeSheetName, sliceWorksheetToRange } from './spreadsheet-ranges';
import { escapeMarkupAttribute, escapeXmlQuoted } from '../../text/escape';
import { generateOdsFromData } from './odf-writers';
import { extractRowsForOffice } from './sheet-extract';

/** Columns above which a worksheet is drawn on a landscape page. */
const WORKSHEET_LANDSCAPE_COLUMNS = 6;

function setOwnDataProp<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

function worksheetRowsToJson(rows: string[][], hasHeaders = true): Array<Record<string, string>> | string[][] {
  if (!hasHeaders) {
    return rows.map((row) => {
      const obj: Record<string, string> = {};
      row.forEach((cell, i) => {
        setOwnDataProp(obj, `column_${i + 1}`, cell || '');
      });
      return obj;
    });
  }
  if (rows.length <= 1) return rows;
  const headers = rows[0];
  return rows.slice(1).map((row) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => {
      setOwnDataProp(obj, h || `column_${i + 1}`, row[i] || '');
    });
    return obj;
  });
}

function renderSheetHtml(rows: readonly (readonly string[])[], options: ConversionOptions): string {
  if (options.preserveTables === false) {
    return rows
      .map((r) => `<p>${r.map((c) => escapeMarkupAttribute(c)).join(' ')}</p>`)
      .join('\n');
  }
  const hasHeaders = options.hasHeaders !== false;
  let tableHtml =
    '<table border="1" cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;margin-bottom:2rem;border-color:#CCD2FC;">\n';
  rows.forEach((r, idx) => {
    tableHtml += '<tr>\n';
    r.forEach((c) => {
      if (hasHeaders && idx === 0) {
        tableHtml += `  <th style="background:#F0F2FE;color:#1F2340;padding:8px;text-align:left;">${escapeMarkupAttribute(
          c
        )}</th>\n`;
      } else {
        tableHtml += `  <td style="padding:8px;border:1px solid #E1E4EE;">${escapeMarkupAttribute(c)}</td>\n`;
      }
    });
    tableHtml += '</tr>\n';
  });
  tableHtml += '</table>';
  return tableHtml;
}

/**
 * Draws worksheets as tables: the workbook title goes into the PDF metadata, each sheet name becomes an
 * outline entry, and every row and column is drawn (see renderPdfTables).
 */
export async function generatePdfFromWorksheets(
  sheets: OfficeWorksheet[],
  options: ConversionOptions,
  title: string
): Promise<Buffer> {
  let widestRow = 1;
  for (const sheet of sheets) {
    for (const row of sheet.rows) widestRow = Math.max(widestRow, row.length);
  }
  const isLandscape = options.orientation === 'landscape' || widestRow > WORKSHEET_LANDSCAPE_COLUMNS;
  const hasHeaders = options.hasHeaders !== false;
  return renderPdfTables(
    sheets.map((sheet) => ({
      name: sheet.name,
      headerRows: hasHeaders ? 1 : 0,
      widthHints: sheet.columnWidths,
      afterTable: sheet.charts?.length ? (doc: PDFKit.PDFDocument) => sheet.charts?.forEach((chart) => renderPdfChart(doc, chart, true)) : undefined,
      rows: sheet.rows.map((row, r) => {
        const structured = sheet.structuredRows?.[r] ?? [];
        return Array.from({ length: Math.max(row.length, structured.length) }, (_, c) => {
          const cell = structured[c];
          return {
            text: cell?.value ?? row[c] ?? '',
            fill: cell?.fillColor,
            fontColor: cell?.fontColor,
            align: cell?.align,
            borderColor: cell?.borderColor,
          };
        });
      }),
    })),
    { title, orientation: isLandscape ? 'landscape' : 'portrait', margin: options.margin }
  );
}

function renderWorksheetHtmlTable(sheet: OfficeWorksheet, options: ConversionOptions): string {
  return `<h3>${escapeMarkupAttribute(sheet.name)}</h3>${renderSheetHtml(sheet.rows, options)}`;
}

function renderWorkbookHtmlDocument(
  sheets: OfficeWorksheet[],
  baseName: string,
  options: ConversionOptions
): ConversionResult {
  const bodyHtml = sheets.map((s) => renderWorksheetHtmlTable(s, options)).join('');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeXmlQuoted(
    baseName
  )}</title><style>body{font-family:system-ui,sans-serif;padding:2rem;color:#1F2340;}</style></head><body><h2>${escapeXmlQuoted(
    baseName
  )}</h2>${bodyHtml}</body></html>`;
  const buffer = Buffer.from(html, 'utf-8');
  return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length };
}

function formatDelimitedSheets(sheets: OfficeWorksheet[], delimiter: string, lineEnding: string): string {
  const formatRows = (rows: string[][]) =>
    rows.map((r) => r.map((c) => formatCsvCell(c, delimiter)).join(delimiter)).join(lineEnding);
  if (sheets.length <= 1) {
    return formatRows(sheets.length > 0 ? sheets[0].rows : []);
  }
  return sheets
    .map((s) => `### Sheet: ${s.name}\n${formatRows(s.rows)}`)
    .join(lineEnding + lineEnding);
}

function renderWorkbookXmlDocument(sheets: OfficeWorksheet[], baseName: string): ConversionResult {
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<workbook name="${escapeXmlQuoted(baseName)}">\n`;
  sheets.forEach((s) => {
    xml += `  <worksheet name="${escapeXmlQuoted(s.name)}">\n    <rows>\n`;
    if (s.rows.length > 0) {
      const headers = s.rows[0].map((h, i) =>
        h ? h.replace(/[^a-zA-Z0-9_]/g, '_') : `column_${i + 1}`
      );
      s.rows.slice(1).forEach((row, rIdx) => {
        xml += `      <row id="${rIdx + 1}">\n`;
        row.forEach((cell, cIdx) => {
          const colName = headers[cIdx] || `col_${cIdx + 1}`;
          xml += `        <${colName}>${escapeXmlQuoted(cell)}</${colName}>\n`;
        });
        xml += `      </row>\n`;
      });
    }
    xml += `    </rows>\n  </worksheet>\n`;
  });
  xml += `</workbook>`;
  const buffer = Buffer.from(xml, 'utf-8');
  return { buffer, mimeType: 'application/xml', filename: `${baseName}.xml`, size: buffer.length };
}

async function convertIndexedWorksheet(
  selectedSheet: OfficeWorksheet,
  tgt: string,
  delimiter: string,
  lineEnding: string,
  options: ConversionOptions,
  baseName: string
): Promise<ConversionResult | null> {
  const targetRows = selectedSheet.rows;
  if (tgt === 'csv' || tgt === 'tsv') {
    const csvContent = targetRows
      .map((r) => r.map((c) => formatCsvCell(c, delimiter)).join(delimiter))
      .join(lineEnding);
    const buffer = Buffer.from(csvContent, 'utf-8');
    const mimeType = tgt === 'csv' ? 'text/csv' : 'text/tab-separated-values';
    return { buffer, mimeType, filename: `${baseName}.${tgt}`, size: buffer.length };
  }
  if (tgt === 'json') {
    const buffer = Buffer.from(JSON.stringify(worksheetRowsToJson(targetRows, options.hasHeaders !== false), null, 2), 'utf-8');
    return { buffer, mimeType: 'application/json', filename: `${baseName}.json`, size: buffer.length };
  }
  if (tgt === 'html') return renderWorkbookHtmlDocument([selectedSheet], baseName, options);
  if (tgt === 'pdf') {
    const pdfBuffer = await generatePdfFromWorksheets([selectedSheet], options, baseName);
    return { buffer: pdfBuffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: pdfBuffer.length };
  }
  return null;
}

/**
 * XLSX Source Parser & Converter supporting Multi-sheet workbooks and NumberFormat engine
 */
export async function convertXlsxSource(
  inputBuffer: Buffer,
  tgt: string,
  options: ConversionOptions,
  baseName: string
): Promise<ConversionResult> {
  const zip = await openOpcPackage(inputBuffer, 'XLSX');
  const rawSheets = await parseAllXlsxWorksheets(zip);

  // 1. Slicing by print area if range: 'printArea'
  const allSheets = options.range === 'printArea'
    ? rawSheets.map((s) => (s.printArea ? sliceWorksheetToRange(s, s.printArea) : s))
    : rawSheets;

  const sheetMode = options.sheetMode || 'merged';
  const delimiter = options.delimiter || (tgt === 'tsv' ? '\t' : ',');
  const lineEnding = options.lineEnding === 'crlf' ? '\r\n' : '\n';

  // 2. Handle sheetMode: 'index'
  if (sheetMode === 'index') {
    const targetIdx = options.sheetIndex ?? 0;
    if (targetIdx < 0 || targetIdx >= allSheets.length) {
      throw new InvalidSheetIndexError(
        `Invalid sheetIndex ${targetIdx}: workbook has ${allSheets.length} worksheet(s)`
      );
    }
    const indexedResult = await convertIndexedWorksheet(allSheets[targetIdx], tgt, delimiter, lineEnding, options, baseName);
    if (indexedResult) return indexedResult;
  }

  // 3. Handle sheetMode: 'split'
  if (sheetMode === 'split' && (tgt === 'csv' || tgt === 'tsv')) {
    const outZip = new ZipArchive();
    for (let i = 0; i < allSheets.length; i++) {
      const s = allSheets[i];
      const content = s.rows
        .map((r) => r.map((c) => formatCsvCell(c, delimiter)).join(delimiter))
        .join(lineEnding);
      const safeName = sanitizeSheetName(s.name || `Sheet${i + 1}`);
      outZip.file(`${baseName}-${safeName}.${tgt}`, content);
    }
    const zipBuffer = await outZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    return { buffer: zipBuffer, mimeType: 'application/zip', filename: `${baseName}.zip`, size: zipBuffer.length };
  }

  // 4. Default sheetMode: 'merged'
  const primaryRows = allSheets.length > 0 ? allSheets[0].rows : [];

  if (tgt === 'csv') {
    const buffer = Buffer.from(formatDelimitedSheets(allSheets, delimiter, lineEnding), 'utf-8');
    return { buffer, mimeType: 'text/csv', filename: `${baseName}.csv`, size: buffer.length };
  }

  if (tgt === 'tsv') {
    const buffer = Buffer.from(formatDelimitedSheets(allSheets, '\t', lineEnding), 'utf-8');
    return { buffer, mimeType: 'text/tab-separated-values', filename: `${baseName}.tsv`, size: buffer.length };
  }

  if (tgt === 'json') {
    const hasHeaders = options.hasHeaders !== false;
    let outputJson: unknown;
    if (allSheets.length <= 1) {
      outputJson = worksheetRowsToJson(primaryRows, hasHeaders);
    } else {
      const sheetsObj: Record<string, unknown> = {};
      for (const s of allSheets) {
        setOwnDataProp(sheetsObj, s.name, worksheetRowsToJson(s.rows, hasHeaders));
      }
      outputJson = sheetsObj;
    }
    const buffer = Buffer.from(JSON.stringify(outputJson, null, 2), 'utf-8');
    return { buffer, mimeType: 'application/json', filename: `${baseName}.json`, size: buffer.length };
  }

  if (tgt === 'xml') return renderWorkbookXmlDocument(allSheets, baseName);
  if (tgt === 'html') return renderWorkbookHtmlDocument(allSheets, baseName, options);

  if (tgt === 'pdf') {
    const pdfBuffer = await generatePdfFromWorksheets(allSheets, options, baseName);
    return { buffer: pdfBuffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: pdfBuffer.length };
  }

  if (tgt === 'ods') {
    const odsBuffer = await generateOdsFromData(allSheets.length > 0 ? allSheets : primaryRows, baseName);
    return {
      buffer: odsBuffer,
      mimeType: 'application/vnd.oasis.opendocument.spreadsheet',
      filename: `${baseName}.ods`,
      size: odsBuffer.length,
    };
  }

  if (tgt === 'xlsx') {
    return {
      buffer: inputBuffer,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${baseName}.xlsx`,
      size: inputBuffer.length,
    };
  }

  throw unconvertibleOfficeTarget('xlsx', tgt);
}

/** The XLSX workbook of a source read as a table (`select`: the pages of a PDF to read): JSON keeps its value types; delimited text, a Kingsoft workbook and the tables of a PDF (`readPdfSheets`) store a number or ISO date as one. */
export async function officeSheetWorkbook(inputBuffer: Buffer, src: string, options: ConversionOptions, compression?: WorkbookCompression, select?: PageSelectionOptions): Promise<Buffer> {
  if (src === 'pdf') return writeXlsxWorkbook(await readPdfSheets(inputBuffer, options, select), 'detect', compression);
  if (src === 'json') return writeXlsx(parseJsonTableCells(decodeSheetJson(inputBuffer)), 'verbatim', compression);
  return writeXlsx(await extractRowsForOffice(inputBuffer, src, options), 'detect', compression);
}
