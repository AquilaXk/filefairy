import { ConversionFailedError, ConversionOptions, ConversionResult, PayloadLimitError, UnsupportedTargetError } from '../../types';
import { unparseDelimited } from '../delimited-codec';
import { writeXlsx } from '../xlsx-writer';
import { assertReadableAsText } from './text-source-guard';
import { XPS_MIMETYPE, buildOpenXpsPackage } from '../openxps';
import { decodeXmlBytes, openPackage, readPackageEntry, resolvePackagePath, startsWithBytes } from '../package-access';
import { InflateBudget } from '../bounded-inflate';
import { EPUB_MAX_CHAPTER_BYTES, EPUB_MAX_SPINE_ITEMS, EPUB_MAX_TEXT_CHARS, EPUB_TEXT_MEDIA_TYPES } from '../epub-reader';
import { allText, childElements, firstChild, ownText, parseXmlTree, type XmlElement } from '../xml-tree';
import { htmlToText } from './html-text';
import { readPmlText } from './pml-reader';
import { extractRowsForOffice } from './sheet-extract';
import { generateOdsFromData, generateOdtFromText } from './odf-writers';
import { escapeMarkupAttribute } from '../../text/escape';
import { renderTableToRaster, renderTextToRaster } from './raster';
import { generatePdfFromDocx } from './docx-pdf';
import { generateDocxFromExtractedText, generateEpubFromText } from './office-from-text';
import { escapeRtf } from './rtf-escape';

export async function convertEtSource(
  inputBuffer: Buffer,
  tgt: string,
  options: ConversionOptions,
  baseName: string
): Promise<ConversionResult> {
  const rows = await extractRowsForOffice(inputBuffer, 'et', options);

  if (tgt === 'csv') {
    const csv = unparseDelimited(rows, { delimiter: options.delimiter || ',' });
    const buffer = Buffer.from(csv, 'utf-8');
    return { buffer, mimeType: 'text/csv', filename: `${baseName}.csv`, size: buffer.length };
  }

  if (tgt === 'tsv') {
    const tsv = unparseDelimited(rows, { delimiter: '\t' });
    const buffer = Buffer.from(tsv, 'utf-8');
    return { buffer, mimeType: 'text/tab-separated-values', filename: `${baseName}.tsv`, size: buffer.length };
  }

  if (tgt === 'xlsx') {
    const buffer = await writeXlsx(rows, 'detect');
    return { buffer, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${baseName}.xlsx`, size: buffer.length };
  }

  if (tgt === 'ods') {
    const buffer = await generateOdsFromData(rows, baseName);
    return { buffer, mimeType: 'application/vnd.oasis.opendocument.spreadsheet', filename: `${baseName}.ods`, size: buffer.length };
  }

  if (tgt === 'html') {
    const body =
      options.preserveTables === false
        ? rows.map((r) => `<p>${r.map((c) => escapeMarkupAttribute(c)).join(' ')}</p>`).join('\n')
        : `<table>${rows.map((r) => `<tr>${r.map((c) => `<td>${escapeMarkupAttribute(c)}</td>`).join('')}</tr>`).join('\n')}</table>`;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeMarkupAttribute(baseName)}</title><style>table { border-collapse: collapse; width: 100%; } td { border: 1px solid #ddd; padding: 8px; font-family: sans-serif; }</style></head><body>${body}</body></html>`;
    const buffer = Buffer.from(html, 'utf-8');
    return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length };
  }

  if (['jpg', 'jpeg', 'png', 'webp', 'bmp'].includes(tgt)) {
    const rendered = await renderTableToRaster(rows, tgt, baseName);
    return { buffer: rendered.buffer, mimeType: rendered.mimeType, filename: `${baseName}.${tgt}`, size: rendered.buffer.length };
  }

  const textTable = rows.map((r) => r.join(' | ')).join('\n');
  const pdfBuffer = await generatePdfFromDocx([{ text: textTable, isHeading: false, isBold: false, isItalic: false }], [], options, baseName);
  return { buffer: pdfBuffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: pdfBuffer.length };
}

export async function convertGenericDocumentSource(
  inputBuffer: Buffer,
  src: string,
  tgt: string,
  options: ConversionOptions,
  baseName: string
): Promise<ConversionResult> {
  assertReadableAsText(inputBuffer, src);

  const text = inputBuffer.toString('utf-8');
  if (text.trim() === '') throw new ConversionFailedError(`The .${src} file holds no text.`);

  if (tgt === 'docx') {
    const buffer = await generateDocxFromExtractedText(text, src, options, baseName);
    return { buffer, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: `${baseName}.docx`, size: buffer.length };
  }
  if (tgt === 'odt') {
    const buffer = await generateOdtFromText(text, baseName);
    return { buffer, mimeType: 'application/vnd.oasis.opendocument.text', filename: `${baseName}.odt`, size: buffer.length };
  }
  if (tgt === 'html') {
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeMarkupAttribute(baseName)}</title></head><body><pre>${escapeMarkupAttribute(text)}</pre></body></html>`;
    const buffer = Buffer.from(html, 'utf-8');
    return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length };
  }
  if (tgt === 'txt') {
    const buffer = Buffer.from(text, 'utf-8');
    return { buffer, mimeType: 'text/plain', filename: `${baseName}.txt`, size: buffer.length };
  }
  if (tgt === 'rtf') {
    const rtf = `{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times New Roman;}}\\fs24 ${escapeRtf(text)}}\n`;
    const buffer = Buffer.from(rtf, 'utf-8');
    return { buffer, mimeType: 'application/rtf', filename: `${baseName}.rtf`, size: buffer.length };
  }
  if (tgt === 'xps') {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const buffer = await buildOpenXpsPackage([{ title: baseName, lines }], baseName);
    return { buffer, mimeType: XPS_MIMETYPE, filename: `${baseName}.xps`, size: buffer.length };
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'bmp'].includes(tgt)) {
    const rendered = await renderTextToRaster(text, tgt, baseName);
    return { buffer: rendered.buffer, mimeType: rendered.mimeType, filename: `${baseName}.${tgt}`, size: rendered.buffer.length };
  }

  const pdfBuffer = await generatePdfFromDocx([{ text, isHeading: false, isBold: false, isItalic: false }], [], options, baseName);
  return { buffer: pdfBuffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: pdfBuffer.length };
}

/** The text of an e-book in a ZIP wrapper (HTMLZ, TXTZ) or in a plain-text/markup file (OEB package, PML). */
async function readGenericEbookText(input: Buffer, src: string): Promise<string> {
  if (src === 'htmlz' || src === 'txtz') {
    const zip = await openPackage(input, src.toUpperCase());
    const budget = new InflateBudget();
    const mainName = src === 'htmlz' ? 'index.html' : 'index.txt';
    const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
    const entryName = names.includes(mainName) ? mainName : names.sort((a, b) => a.localeCompare(b)).find((name) => (src === 'htmlz' ? /\.(x?html?)$/i : /\.txt$/i).test(name));
    if (!entryName) throw new ConversionFailedError(`The ${src.toUpperCase()} archive has no ${mainName}.`);
    const decoded = decodeXmlBytes(await readPackageEntry(zip, entryName, EPUB_MAX_CHAPTER_BYTES, `${src.toUpperCase()} archive`, budget), `${src.toUpperCase()} text`);
    const text = src === 'htmlz' ? htmlToText(decoded) : decoded.trim();
    if (text === '') throw new ConversionFailedError(`The ${src.toUpperCase()} archive holds no text.`);
    return text;
  }
  if (src === 'oeb') return readOebText(input);
  if (src === 'pml') return readPmlText(input);
  throw new ConversionFailedError(`Reading .${src} files is not supported.`);
}

const ZIP_LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04];
const ZIP_EOCD_HEADER = [0x50, 0x4b, 0x05, 0x06];
const OEB_MAX_MANIFEST_ITEMS = EPUB_MAX_SPINE_ITEMS * 8;
const OEB_TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set([...EPUB_TEXT_MEDIA_TYPES, 'text/x-oeb1-document', 'text/plain']);
const OEB_CONTENT_EXTENSION = /\.(x?html?|txt)$/i;

function isReadableOebItem(entryPath: string, mediaType: string): boolean {
  const normalized = mediaType.split(';', 1)[0].trim().toLowerCase();
  return normalized !== '' ? OEB_TEXT_MEDIA_TYPES.has(normalized) : OEB_CONTENT_EXTENSION.test(entryPath);
}

function collectOebSpinePaths(opfRoot: XmlElement, opfDir: string): Array<{ path: string; plainText: boolean }> {
  const manifestEl = firstChild(opfRoot, 'manifest');
  const manifestItems = manifestEl ? childElements(manifestEl, 'item') : [];
  if (manifestItems.length > OEB_MAX_MANIFEST_ITEMS) {
    throw new PayloadLimitError(`The OEB manifest lists more than ${OEB_MAX_MANIFEST_ITEMS} items.`);
  }
  const byId = new Map<string, { path: string; mediaType: string }>();
  for (const item of manifestItems) {
    const id = item.attrs.get('id');
    const href = item.attrs.get('href');
    if (!id || !href) continue;
    byId.set(id, { path: resolvePackagePath(opfDir, href), mediaType: item.attrs.get('media-type') ?? '' });
  }
  const spineEl = firstChild(opfRoot, 'spine');
  const itemrefs = spineEl ? childElements(spineEl, 'itemref') : [];
  if (itemrefs.length > EPUB_MAX_SPINE_ITEMS) {
    throw new PayloadLimitError(`The OEB spine lists more than ${EPUB_MAX_SPINE_ITEMS} content documents.`);
  }
  const resolved: Array<{ path: string; plainText: boolean }> = [];
  for (const ref of itemrefs) {
    const idref = ref.attrs.get('idref') ?? '';
    const item = byId.get(idref);
    if (!item || !isReadableOebItem(item.path, item.mediaType)) continue;
    const isPlain = item.mediaType.split(';', 1)[0].trim().toLowerCase() === 'text/plain' || /\.txt$/i.test(item.path);
    resolved.push({ path: item.path, plainText: isPlain });
  }
  return resolved;
}

async function readZippedOebText(input: Buffer): Promise<string> {
  const zip = await openPackage(input, 'OEB');
  const budget = new InflateBudget();
  const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort((a, b) => a.localeCompare(b));
  const opfPath = names.find((name) => /\.opf$/i.test(name));

  let docs: Array<{ path: string; plainText: boolean }> = [];
  if (opfPath) {
    const opfBytes = await readPackageEntry(zip, opfPath, EPUB_MAX_CHAPTER_BYTES, 'OEB package', budget);
    const opfRoot = parseXmlTree(decodeXmlBytes(opfBytes, 'OEB package document'), opfPath, 'OEB');
    const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    docs = collectOebSpinePaths(opfRoot, opfDir);
  }
  if (docs.length === 0) {
    const htmlNames = names.filter((name) => /\.(x?html?)$/i.test(name));
    if (htmlNames.length > EPUB_MAX_SPINE_ITEMS) {
      throw new PayloadLimitError(`The OEB archive holds more than ${EPUB_MAX_SPINE_ITEMS} HTML documents.`);
    }
    docs = htmlNames.map((entryPath) => ({ path: entryPath, plainText: false }));
  }

  const sections: string[] = [];
  let totalChars = 0;
  for (const doc of docs) {
    const raw = await readPackageEntry(zip, doc.path, EPUB_MAX_CHAPTER_BYTES, 'OEB content document', budget);
    const decoded = decodeXmlBytes(raw, 'OEB content document');
    const chunk = doc.plainText ? decoded.trim() : htmlToText(decoded);
    if (!chunk) continue;
    totalChars += chunk.length;
    if (totalChars > EPUB_MAX_TEXT_CHARS) {
      throw new PayloadLimitError(`The OEB text exceeds the ${EPUB_MAX_TEXT_CHARS}-character limit.`);
    }
    sections.push(chunk);
  }
  if (sections.length === 0) {
    throw new ConversionFailedError('The OEB archive holds no readable content documents.');
  }
  return sections.join('\n\n');
}

function findDescendant(root: XmlElement, localName: string): XmlElement | undefined {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const current = stack.pop() as XmlElement;
    if (current.local === localName) return current;
    for (let i = current.children.length - 1; i >= 0; i--) {
      const child = current.children[i];
      if (typeof child !== 'string') stack.push(child);
    }
  }
  return undefined;
}

/** Reads text from either a ZIP-packaged OEB archive (such as calibre output) or a single-file XML OEB document. */
async function readOebText(input: Buffer): Promise<string> {
  if (startsWithBytes(input, ZIP_LOCAL_HEADER) || startsWithBytes(input, ZIP_EOCD_HEADER)) {
    return readZippedOebText(input);
  }
  if (input.length > EPUB_MAX_CHAPTER_BYTES) {
    throw new PayloadLimitError(`The OEB file exceeds the ${EPUB_MAX_CHAPTER_BYTES}-byte limit.`);
  }
  const xml = decodeXmlBytes(input, 'OEB package');
  const cdata = oebCdataText(xml);
  if (cdata) return cdata;
  const root = parseXmlTree(xml, 'input.oeb', 'OEB');
  const inlineTextEl = findDescendant(root, 'text') ?? findDescendant(root, 'body');
  if (inlineTextEl) {
    const extracted =
      inlineTextEl.local === 'body'
        ? htmlToText(xml)
        : ownText(inlineTextEl).trim() ||
          inlineTextEl.children
            .map((child) => (typeof child === 'string' ? child.trim() : allText(child).trim()))
            .filter(Boolean)
            .join('\n\n');
    if (extracted) return extracted;
  }
  throw new ConversionFailedError(
    'Standalone OEB .opf package files reference external content documents that are not included; upload a ZIP-packaged .oeb archive containing the .opf and its XHTML/HTML files.'
  );
}

/** The text of the first `<text><![CDATA[ ... ]]></text>` of an OEB package, trimmed. One closing search serves every opening: with none after the first, none follows a later one. */
function oebCdataText(xml: string): string | undefined {
  const opening = /<text>\s*<!\[CDATA\[/g;
  const closing = /\]\]>\s*<\/text>/g;
  const start = opening.exec(xml);
  if (start === null) return undefined;
  closing.lastIndex = opening.lastIndex;
  const end = closing.exec(xml);
  return end === null ? undefined : xml.slice(opening.lastIndex, end.index).trim();
}

export async function convertGenericEbookSource(inputBuffer: Buffer, src: string, tgt: string, options: ConversionOptions, baseName: string): Promise<ConversionResult> {
  if (src === 'rb') return (await import('../rocketbook-source')).convertRocketBookSource(inputBuffer, tgt, options, baseName, writeEbookTargetFromText);
  return writeEbookTargetFromText(await readGenericEbookText(inputBuffer, src), src, tgt, options, baseName);
}

/** Writes the text of an e-book in the targets the in-process engine writes for the e-book sources: EPUB, TXT, RTF, rasters and PDF (the Palm, Sony and Open eBook targets are calibre's). */
export async function writeEbookTargetFromText(
  text: string,
  src: string,
  tgt: string,
  options: ConversionOptions,
  baseName: string
): Promise<ConversionResult> {
  if (tgt === 'epub') {
    const buffer = await generateEpubFromText(text, src, options, baseName);
    return { buffer, mimeType: 'application/epub+zip', filename: `${baseName}.epub`, size: buffer.length };
  }
  if (tgt === 'txt') {
    const buffer = Buffer.from(text, 'utf-8');
    return { buffer, mimeType: 'text/plain', filename: `${baseName}.txt`, size: buffer.length };
  }
  if (tgt === 'rtf') {
    const rtf = `{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times New Roman;}}\\fs24 ${escapeRtf(text)}}\n`;
    const buffer = Buffer.from(rtf, 'utf-8');
    return { buffer, mimeType: 'application/rtf', filename: `${baseName}.rtf`, size: buffer.length };
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'bmp'].includes(tgt)) {
    const rendered = await renderTextToRaster(text, tgt, baseName);
    return { buffer: rendered.buffer, mimeType: rendered.mimeType, filename: `${baseName}.${tgt}`, size: rendered.buffer.length };
  }
  if (tgt !== 'pdf') throw new UnsupportedTargetError(`Cannot write the text of a .${src} book as '.${tgt}'.`);
  const pdfBuffer = await generatePdfFromDocx([{ text, isHeading: false, isBold: false, isItalic: false }], [], options, baseName);
  return { buffer: pdfBuffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: pdfBuffer.length };
}
