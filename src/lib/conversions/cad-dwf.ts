import { UnsupportedTargetError, type ConversionOptions, type ConversionResult } from '../types';
import { createZipArchive } from './archive';
import { convertDwgToDxfAs, convertDxfToDwg } from './cad-dwg-writer';
import { sheetToDxf } from './cad-dwf-dxf';
import { sheetsToPdf } from './cad-dwf-pdf';
import { openDwfDocumentStream } from './cad-dwf-reader';
import { sheetToSvg } from './cad-dwf-svg';
import { DWF_MIME_TYPE, sheetsToDwf } from './cad-dwf-writer';
import { DWFX_MIME_TYPE, sheetsToDwfx } from './cad-dwfx-writer';
import { reportConversionWarning } from './conversion-warnings';
import type { Diagnostic } from './vendor/ezdwf/dwf-model';
import type { NormalizedSheet } from './vendor/ezdwf/normalized';

/**
 * DWF to PDF, SVG, DXF, DWG and the raster pictures (entry 524 of docs/policy-decisions.md). A DWF file is plot-ready: its sheets are the layouts of
 * the drawing. Without `allLayouts` the first sheet in plot order is converted, the one a viewer opens; with it every sheet is, as the pages of one PDF
 * and as one file each in a ZIP for the other targets. WMF and CGM are the pages of that PDF written by the PDF route (office-suite-route.ts).
 */

const RASTER_TARGETS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tiff', 'eps']);
const MIME_TYPES: Readonly<Record<string, string>> = {
  svg: 'image/svg+xml',
  dxf: 'image/vnd.dxf',
  dwg: 'image/vnd.dwg',
  dwf: DWF_MIME_TYPE,
  dwfx: DWFX_MIME_TYPE,
  pdf: 'application/pdf',
};
const TRUNCATION_CODES: ReadonlySet<string> = new Set(['W2D_STREAM_TRUNCATED', 'W2D_ENTITY_LIMIT_TRUNCATED']);
const MAX_NAME_CHARS = 64;

/** Renders the SVG of a sheet as the raster or PostScript target; the SVG writer declares the size it wrote. */
export type DwfSvgRenderer = (svg: Buffer, written: { width: number; height: number }, name: string) => Promise<ConversionResult>;

function reportDiagnostics(diagnostics: readonly Diagnostic[]): void {
  const seen = new Set<string>();
  for (const diagnostic of diagnostics) {
    let warning: string | null = null;
    if (TRUNCATION_CODES.has(diagnostic.code)) {
      warning = `Part of the drawing is not read: ${diagnostic.message}`;
    } else if (diagnostic.code === 'unsupported_xps_brush') {
      warning = 'A gradient or visual fill of the DWFx file is not drawn.';
    } else if (diagnostic.code === 'W2D_RESTRICTED_CONTENT') {
      warning = 'The file holds encrypted or signed content that is not read.';
    }
    if (warning !== null && !seen.has(warning)) {
      seen.add(warning);
      reportConversionWarning(warning);
    }
  }
}

function fileSafe(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return (clean === '' ? 'sheet' : clean).slice(0, MAX_NAME_CHARS);
}

function entryName(baseName: string, index: number, sheet: NormalizedSheet, tgt: string): string {
  return `${baseName}-${index + 1}-${fileSafe(sheet.name)}.${tgt === 'jpeg' ? 'jpg' : tgt}`;
}

async function packaged(files: { filename: string; buffer: Buffer; mimeType?: string }[], baseName: string, tgt: string): Promise<ConversionResult> {
  if (files.length === 1) {
    const [only] = files;
    const extension = tgt === 'jpeg' ? 'jpg' : tgt;
    return { buffer: only.buffer, mimeType: only.mimeType ?? MIME_TYPES[tgt] ?? 'application/octet-stream', filename: `${baseName}.${extension}`, size: only.buffer.length };
  }
  return createZipArchive(files.map(({ filename, buffer }) => ({ filename, buffer })), {}, `${baseName}.zip`);
}

async function dxfOf(sheet: NormalizedSheet, options: ConversionOptions): Promise<Buffer> {
  const dxf = sheetToDxf(sheet);
  if (options.autocadVersion === undefined || options.autocadVersion === null) return dxf;
  return convertDwgToDxfAs(await convertDxfToDwg(dxf, options), options);
}

/** The result for a target, from the streamed sheets of a DWF file. */
async function writeTarget(sheets: AsyncIterable<NormalizedSheet>, tgt: string, options: ConversionOptions, baseName: string, renderSvg: DwfSvgRenderer): Promise<ConversionResult> {
  if (tgt === 'pdf') {
    const pdf = await sheetsToPdf(sheets);
    return { buffer: pdf, mimeType: MIME_TYPES.pdf, filename: `${baseName}.pdf`, size: pdf.length };
  }
  if (tgt === 'dwfx') {
    const dwfx = await sheetsToDwfx(sheets, baseName);
    return { buffer: dwfx, mimeType: MIME_TYPES.dwfx, filename: `${baseName}.dwfx`, size: dwfx.length };
  }
  if (tgt === 'dwf') {
    const dwf = await sheetsToDwf(sheets);
    return { buffer: dwf, mimeType: MIME_TYPES.dwf, filename: `${baseName}.dwf`, size: dwf.length };
  }
  const files: { filename: string; buffer: Buffer; mimeType?: string }[] = [];
  let index = 0;
  for await (const sheet of sheets) {
    const name = entryName(baseName, index, sheet, tgt);
    index += 1;
    if (tgt === 'svg') {
      files.push({ filename: name, buffer: Buffer.from((await sheetToSvg(sheet, sheet.name)).svg, 'utf-8') });
    } else if (tgt === 'dxf') {
      files.push({ filename: name, buffer: await dxfOf(sheet, options) });
    } else if (tgt === 'dwg') {
      files.push({ filename: name, buffer: await convertDxfToDwg(sheetToDxf(sheet), options) });
    } else {
      const svg = await sheetToSvg(sheet, sheet.name);
      const picture = await renderSvg(Buffer.from(svg.svg, 'utf-8'), { width: svg.width, height: svg.height }, name);
      files.push({ filename: name, buffer: picture.buffer, mimeType: picture.mimeType });
    }
  }
  return packaged(files, baseName, tgt);
}

/** Converts a DWF file (or a DWFx package, or a bare W2D stream) to `tgt`. */
export async function convertDwfSource(
  input: Buffer,
  tgt: string,
  options: ConversionOptions,
  baseName: string,
  renderSvg: DwfSvgRenderer
): Promise<ConversionResult> {
  if (tgt !== 'pdf' && tgt !== 'svg' && tgt !== 'dxf' && tgt !== 'dwg' && tgt !== 'dwf' && tgt !== 'dwfx' && !RASTER_TARGETS.has(tgt)) {
    throw new UnsupportedTargetError(`Unsupported DWF conversion from .dwf to .${tgt}`);
  }
  // Sheets are inflated, decoded, rendered and dropped one at a time so multi-sheet allLayouts sets keep bounded peak memory.
  const stream = await openDwfDocumentStream(input, baseName, options.allLayouts === true ? Number.POSITIVE_INFINITY : 1);
  const result = await writeTarget(stream.sheets, tgt, options, baseName, renderSvg);
  reportDiagnostics(stream.diagnostics);
  return result;
}
