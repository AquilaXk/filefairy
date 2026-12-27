import type {
  OcrLayoutGroup,
  OcrLineBlock,
  OcrPageResult,
  OcrResult,
  OcrWord,
} from './ocr-pdf-combiner';
import { HocrExportOptions, AltoExportOptions } from '../types';
import { OcrMarkupError } from './ocr-markup';
import { escapeXml10 } from '../text/escape';
import { ocrLanguageBcp47Tag } from './ocr-languages';
import { detectBorderlessTablesFromLines } from './ocr-ruled-table';
import { createEdgeLogger } from '../logger-core';

const log = createEdgeLogger('ocr-export');

export { unescapeXml } from './ocr-markup';
export { parseHocr, parseAlto } from './ocr-import';

/**
 * hOCR 1.2 and ALTO 4.4 writers.
 *
 * Both keep the recognizer's block, paragraph and line structure (a block is `ocr_carea` in hOCR and
 * a ComposedBlock in ALTO, a paragraph is `ocr_par` and a TextBlock). Lines that carry no structure
 * (text-only input) each become their own block and paragraph. Output is assembled as an array of
 * strings joined once; text is escaped in a single pass.
 */

const PERCENT_SCALE = 100;
const NEED_WORD_GEOMETRY = 'hOCR/ALTO need word geometry';
const SLOPE_DECIMALS_SCALE = 1000;
/** Row metrics are floats; eight significant digits is the precision the recognizer's own hOCR writes. */
const METRIC_SIGNIFICANT_DIGITS = 8;
const ALTO_CONFIDENCE_DECIMALS = 2;
const ALTO_SCHEMA_VERSION = '4.4';
const ALTO_PIXEL_UNIT = 'pixel';
const OCR_SYSTEM_NAME = 'filefairy-ocr';
const OCR_SOFTWARE_NAME = 'FileFairy OCR';
const HOCR_CAPABILITIES = 'ocr_page ocr_carea ocr_par ocr_line ocrx_word ocrp_wconf';
const UNDETERMINED_LANGUAGE = 'und';
const MAX_LANGUAGE_TAG_CHARS = 35;
const MAX_LANGUAGE_SUBTAG_CHARS = 8;

const LANGUAGE_SEPARATOR = '+';
const CH_HYPHEN = 0x2d;
const CH_UPPER_A = 0x41;
const CH_UPPER_Z = 0x5a;
const CH_LOWER_A = 0x61;
const CH_LOWER_Z = 0x7a;
const CH_DIGIT_0 = 0x30;
const CH_DIGIT_9 = 0x39;

function isAsciiLetter(code: number): boolean {
  return (code >= CH_UPPER_A && code <= CH_UPPER_Z) || (code >= CH_LOWER_A && code <= CH_LOWER_Z);
}

function isAsciiDigit(code: number): boolean {
  return code >= CH_DIGIT_0 && code <= CH_DIGIT_9;
}

/** Whether `tag` matches the xsd:language pattern `[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*`. */
function isLanguageTag(tag: string): boolean {
  if (tag.length === 0 || tag.length > MAX_LANGUAGE_TAG_CHARS) return false;
  let subtagLength = 0;
  let firstSubtag = true;
  for (let i = 0; i < tag.length; i++) {
    const code = tag.codePointAt(i) ?? 0;
    if (code === CH_HYPHEN) {
      if (subtagLength === 0) return false;
      subtagLength = 0;
      firstSubtag = false;
      continue;
    }
    const allowed = firstSubtag ? isAsciiLetter(code) : isAsciiLetter(code) || isAsciiDigit(code);
    if (!allowed || ++subtagLength > MAX_LANGUAGE_SUBTAG_CHARS) return false;
  }
  return subtagLength > 0;
}

function singleLanguageTag(code: string): string | undefined {
  const trimmed = code.trim();
  if (!trimmed) return undefined;
  const fromTable = ocrLanguageBcp47Tag(trimmed);
  if (fromTable && isLanguageTag(fromTable)) return fromTable;
  return isLanguageTag(trimmed) ? trimmed : undefined;
}

/**
 * BCP 47 tag for an engine language code, `+`-joined multi-language list (`eng+kor` -> `'en'`),
 * or valid BCP 47 tag; returns undefined when none is valid.
 */
export function languageTag(language: string | undefined): string | undefined {
  if (!language) return undefined;
  if (!language.includes(LANGUAGE_SEPARATOR)) return singleLanguageTag(language);
  for (const part of language.split(LANGUAGE_SEPARATOR)) {
    const tag = singleLanguageTag(part);
    if (tag !== undefined) return tag;
  }
  return undefined;
}

function allLanguageTags(language: string | undefined): string[] {
  if (!language) return [];
  const tags: string[] = [];
  for (const part of language.split(LANGUAGE_SEPARATOR)) {
    const tag = singleLanguageTag(part);
    if (tag !== undefined && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/** Characters escapeXml dropped since the current export began; reported once when it ends. */
let droppedCharacters = 0;

function startExport(): void {
  droppedCharacters = 0;
}

function finishExport(): void {
  if (droppedCharacters > 0) {
    log.debug(`dropped ${droppedCharacters} characters that XML 1.0 cannot carry`, { droppedCharacters });
  }
  droppedCharacters = 0;
}

/**
 * Escapes text for XML in one pass. Characters XML 1.0 cannot carry (control characters other than
 * tab, line feed and carriage return, unpaired surrogates, U+FFFE and U+FFFF) are dropped. In
 * attribute values tab, line feed and carriage return become character references so they survive
 * attribute-value normalization.
 */
function escapeXml(text: string, attribute = false): string {
  return escapeXml10(text, {
    escapeApostrophe: true,
    escapeWhitespaceChars: attribute,
    onDisallowedCodeUnit: () => {
      droppedCharacters++;
      return '';
    },
  });
}

function escapeAttribute(text: string): string {
  return escapeXml(text, true);
}

/** Rounds a coordinate, rejecting values that cannot be written as XML numbers. */
function wholeNumber(value: number, what: string): number {
  if (!Number.isFinite(value)) throw new OcrMarkupError(`Cannot export ${what}: ${value} is not a finite number.`);
  return Math.round(value);
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

type LooseBBox = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  x0?: number;
  y0?: number;
  x1?: number;
  y1?: number;
};

const MIN_BOX_SIZE_PX = 1;

function requireNumber(value: number | undefined, what: string): number {
  if (typeof value !== 'number') throw new OcrMarkupError(`Cannot export ${what}: it has no position or size.`);
  return value;
}

/** Fills `into` with the whole-pixel box of `bbox` (at least one pixel wide and tall). */
function fillBox(into: Box, bbox: LooseBBox | null | undefined, what: string): Box {
  if (!bbox) throw new OcrMarkupError(`Cannot export ${what}: it has no box.`);
  const x = requireNumber(bbox.x ?? bbox.x0, what);
  const y = requireNumber(bbox.y ?? bbox.y0, what);
  const width = bbox.width ?? (bbox.x1 === undefined ? undefined : bbox.x1 - x);
  const height = bbox.height ?? (bbox.y1 === undefined ? undefined : bbox.y1 - y);
  into.x0 = wholeNumber(x, what);
  into.y0 = wholeNumber(y, what);
  into.x1 = into.x0 + Math.max(MIN_BOX_SIZE_PX, wholeNumber(requireNumber(width, what), what));
  into.y1 = into.y0 + Math.max(MIN_BOX_SIZE_PX, wholeNumber(requireNumber(height, what), what));
  return into;
}

function newBox(): Box {
  return { x0: 0, y0: 0, x1: 0, y1: 0 };
}

/** A word's confidence as a probability (0..1, clamped), or null when the word has none. */
function confidenceFraction(confidence: number | undefined): number | null {
  if (typeof confidence !== 'number' || Number.isNaN(confidence)) return null;
  return Math.max(0, Math.min(1, confidence));
}

/** The pages of one result: its `pages` when it has them, otherwise the result itself as one page. */
function pagesOf(res: OcrResult): OcrPageResult[] {
  if (res.pages && res.pages.length > 0) {
    return res.pages.map((p) => ({
      pageNumber: p.pageNumber,
      width: p.width || res.imageWidth || 0,
      height: p.height || res.imageHeight || 0,
      text: p.text || '',
      confidence: p.confidence ?? res.confidence,
      lineBlocks: p.lineBlocks ?? [],
      lines: p.lines,
      language: p.language ?? res.language,
    }));
  }
  return [
    {
      pageNumber: 1,
      width: res.imageWidth || 0,
      height: res.imageHeight || 0,
      text: res.text || '',
      confidence: res.confidence,
      lineBlocks: res.lineBlocks ?? [],
      lines: res.lines,
      language: res.language,
    },
  ];
}

/**
 * Flattens one result or a list of results into pages numbered by position (1-based). Source page
 * numbers are ignored: they can repeat, be zero or negative, and would make identifiers collide.
 */
function normalizePages(ocrInput: OcrResult | OcrResult[]): OcrPageResult[] {
  const results = Array.isArray(ocrInput) ? ocrInput : [ocrInput];
  const pages: OcrPageResult[] = [];
  for (const res of results) {
    for (const page of pagesOf(res)) pages.push({ ...page, pageNumber: pages.length + 1 });
  }
  return pages;
}

/** Text without recognized lines has no geometry to write; a blank page is fine. */
function assertWordGeometry(pages: OcrPageResult[]): void {
  for (const page of pages) {
    if (page.lineBlocks.length === 0 && page.text.trim() !== '') {
      throw new OcrMarkupError(`${NEED_WORD_GEOMETRY}: page ${page.pageNumber} has text but no recognized lines. Convert to txt, html or pdf to keep the text.`);
    }
  }
}

function wordsOf(line: OcrLineBlock, pageNumber: number): OcrWord[] {
  if (line.words.length === 0) {
    throw new OcrMarkupError(`${NEED_WORD_GEOMETRY}: a line on page ${pageNumber} has no words.`);
  }
  return line.words;
}

interface Extent {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface ParagraphPlan {
  group: OcrLayoutGroup | undefined;
  extent: Extent;
  lines: OcrLineBlock[];
}

interface BlockPlan {
  group: OcrLayoutGroup | undefined;
  /** False for a line that came without block or paragraph information. */
  structured: boolean;
  extent: Extent;
  paragraphs: ParagraphPlan[];
}

function growExtent(extent: Extent, box: Box): void {
  if (box.x0 < extent.x0) extent.x0 = box.x0;
  if (box.y0 < extent.y0) extent.y0 = box.y0;
  if (box.x1 > extent.x1) extent.x1 = box.x1;
  if (box.y1 > extent.y1) extent.y1 = box.y1;
}

function extentOf(box: Box): Extent {
  return { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 };
}

/**
 * Groups lines into blocks and paragraphs by the layout groups they share, in order of first
 * appearance. A line with neither group is its own block and paragraph.
 */
function planLayout(lines: OcrLineBlock[], scratch: Box): BlockPlan[] {
  const blocks: BlockPlan[] = [];
  const blockByGroup = new Map<OcrLayoutGroup, BlockPlan>();
  const paragraphByGroup = new Map<OcrLayoutGroup, ParagraphPlan>();
  for (const line of lines) {
    const box = fillBox(scratch, line.bbox, 'a line box');
    const blockGroup = line.block ?? line.paragraph;
    if (blockGroup === undefined) {
      blocks.push({
        group: undefined,
        structured: false,
        extent: extentOf(box),
        paragraphs: [{ group: undefined, extent: extentOf(box), lines: [line] }],
      });
      continue;
    }
    let block = blockByGroup.get(blockGroup);
    if (block === undefined) {
      block = { group: blockGroup, structured: true, extent: extentOf(box), paragraphs: [] };
      blockByGroup.set(blockGroup, block);
      blocks.push(block);
    } else {
      growExtent(block.extent, box);
    }
    const paragraphGroup = line.paragraph ?? line.block;
    let paragraph = paragraphGroup === undefined ? undefined : paragraphByGroup.get(paragraphGroup);
    if (paragraph === undefined) {
      paragraph = { group: line.paragraph, extent: extentOf(box), lines: [] };
      block.paragraphs.push(paragraph);
      if (paragraphGroup !== undefined) paragraphByGroup.set(paragraphGroup, paragraph);
    } else {
      growExtent(paragraph.extent, box);
    }
    paragraph.lines.push(line);
  }
  return blocks;
}

/** The group's own box when it has one, otherwise the union of its lines. */
function groupBox(into: Box, group: OcrLayoutGroup | undefined, extent: Extent): Box {
  if (group?.bbox) return fillBox(into, group.bbox, 'a layout box');
  into.x0 = extent.x0;
  into.y0 = extent.y0;
  into.x1 = extent.x1;
  into.y1 = extent.y1;
  return into;
}

function finiteOrThrow(value: number, what: string): number {
  if (!Number.isFinite(value)) throw new OcrMarkupError(`Cannot export ${what}: ${value} is not a finite number.`);
  return value;
}

function roundedSlope(value: number): string {
  return String(Math.round(finiteOrThrow(value, 'a baseline') * SLOPE_DECIMALS_SCALE) / SLOPE_DECIMALS_SCALE);
}

function metric(value: number, what: string): string {
  return String(Number(finiteOrThrow(value, what).toPrecision(METRIC_SIGNIFICANT_DIGITS)));
}

/**
 * hOCR line properties after the box: `baseline slope offset` (offset measured from the bottom of the
 * line box, y pointing down) and the row metrics. Absent values are left out.
 */
function hocrLineTitle(box: Box, line: OcrLineBlock): string {
  const parts: string[] = [`bbox ${box.x0} ${box.y0} ${box.x1} ${box.y1}`];
  const baseline = line.baseline;
  if (baseline) {
    wholeNumber(baseline.x0, 'a baseline');
    wholeNumber(baseline.y0, 'a baseline');
    wholeNumber(baseline.x1, 'a baseline');
    wholeNumber(baseline.y1, 'a baseline');
    if (baseline.x1 !== baseline.x0 && Math.abs(baseline.x1 - baseline.x0) >= Math.abs(baseline.y1 - baseline.y0)) {
      const forward = baseline.x1 > baseline.x0;
      const x0 = forward ? baseline.x0 : baseline.x1;
      const y0 = forward ? baseline.y0 : baseline.y1;
      const x1 = forward ? baseline.x1 : baseline.x0;
      const y1 = forward ? baseline.y1 : baseline.y0;
      const slope = (y1 - y0) / (x1 - x0);
      const offset = y0 + slope * (box.x0 - x0) - box.y1;
      parts.push(`baseline ${roundedSlope(slope)} ${wholeNumber(offset, 'a baseline')}`);
    }
  }
  if (line.rowHeight !== undefined) parts.push(`x_size ${metric(line.rowHeight, 'x_size')}`);
  if (line.descenders !== undefined) {
    parts.push(`x_descenders ${metric(line.descenders, 'x_descenders')}`);
  }
  if (line.ascenders !== undefined) {
    parts.push(`x_ascenders ${metric(line.ascenders, 'x_ascenders')}`);
  }
  return parts.join('; ');
}

function pageImageName(options: HocrExportOptions, pageNumber: number, pageCount: number): string {
  const cleanBase = options.filename ? options.filename.replace(/\.[^/.]+$/, '') : 'page';
  if (pageCount > 1) return `${cleanBase}_page_${pageNumber}.png`;
  return options.filename || `page_${pageNumber}.png`;
}

function pageDimensions(page: OcrPageResult): { width: number; height: number } {
  const width = wholeNumber(page.width, 'a page width');
  const height = wholeNumber(page.height, 'a page height');
  if (width < 1 || height < 1) throw new OcrMarkupError(`Cannot export a page of ${width}x${height} pixels.`);
  return { width, height };
}

function writeHocrWords(out: string[], line: OcrLineBlock, pageNumber: number, lineNumber: number, scratch: Box): void {
  const words = wordsOf(line, pageNumber);
  for (let wIdx = 0; wIdx < words.length; wIdx++) {
    const w = words[wIdx];
    const wb = fillBox(scratch, w.bbox, 'a word box');
    const fraction = confidenceFraction(w.confidence);
    const wconf = fraction === null ? '' : `; x_wconf ${Math.round(fraction * PERCENT_SCALE)}`;
    out.push(
      `          <span class="ocrx_word" id="word_${pageNumber}_${lineNumber}_${wIdx + 1}" title="bbox ${wb.x0} ${wb.y0} ${wb.x1} ${wb.y1}${wconf}">${escapeXml(w.text)}</span>`
    );
  }
}

/**
 * Exports OCR results to hOCR 1.2 compliant XHTML.
 * Pages are numbered by position. Text the recognizer returned that XML 1.0 cannot carry (control
 * characters, U+FFFE and U+FFFF, unpaired surrogates) is dropped; the number dropped is logged at
 * debug level.
 * @throws OcrMarkupError when a page has text but no recognized lines or a line has no words (hOCR
 * needs word geometry and none is invented), or a coordinate is not finite.
 * Writes ocr_page, ocr_carea, ocr_par, ocr_line and ocrx_word elements; a line carries its bbox,
 * baseline and row metrics when the recognizer reported them, a word its bbox and x_wconf.
 */
export function exportHocr(
  ocrInput: OcrResult | OcrResult[],
  options: HocrExportOptions = {}
): string {
  startExport();
  const pages = normalizePages(ocrInput);
  assertWordGeometry(pages);
  const docTitle = options.documentTitle || options.filename || 'OCR Document';
  const pageTags = pages.map((page) => languageTag(page.language));
  const documentLanguage = pageTags.find((tag) => tag !== undefined) ?? UNDETERMINED_LANGUAGE;
  const usedLanguages = [...new Set(pages.flatMap((page) => allLanguageTags(page.language)))];

  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">',
    `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${documentLanguage}" lang="${documentLanguage}">`,
    '<head>',
    `  <title>${escapeXml(docTitle)}</title>`,
    '  <meta http-equiv="Content-Type" content="text/html;charset=utf-8" />',
    `  <meta name="ocr-system" content="${OCR_SYSTEM_NAME}" />`,
    `  <meta name="ocr-capabilities" content="${HOCR_CAPABILITIES}" />`,
    `  <meta name="ocr-number-of-pages" content="${pages.length}" />`,
  ];
  if (usedLanguages.length > 0) out.push(`  <meta name="ocr-langs" content="${usedLanguages.join(' ')}" />`);
  out.push('</head>', '<body>');

  const scratch = newBox();
  const groupScratch = newBox();
  for (const page of pages) {
    const pNum = page.pageNumber;
    const { width, height } = pageDimensions(page);
    const imageName = pageImageName(options, pNum, pages.length);
    const pageTag = languageTag(page.language);
    // hOCR counts physical pages from zero.
    out.push(
      `  <div class="ocr_page" id="page_${pNum}" title="image &quot;${escapeAttribute(imageName)}&quot;; bbox 0 0 ${width} ${height}; ppageno ${pNum - 1}">`
    );

    let blockNumber = 0;
    let parNumber = 0;
    let lineNumber = 0;
    for (const block of planLayout(page.lineBlocks || [], scratch)) {
      const bb = groupBox(groupScratch, block.group, block.extent);
      out.push(`    <div class="ocr_carea" id="block_${pNum}_${++blockNumber}" title="bbox ${bb.x0} ${bb.y0} ${bb.x1} ${bb.y1}">`);
      for (const paragraph of block.paragraphs) {
        const pb = groupBox(groupScratch, paragraph.group, paragraph.extent);
        const parTag = languageTag(paragraph.group?.language) ?? pageTag;
        const lang = parTag === undefined ? '' : ` lang="${parTag}"`;
        out.push(`      <p class="ocr_par" id="par_${pNum}_${++parNumber}"${lang} title="bbox ${pb.x0} ${pb.y0} ${pb.x1} ${pb.y1}">`);
        for (const line of paragraph.lines) {
          lineNumber++;
          const lb = fillBox(scratch, line.bbox, 'a line box');
          out.push(`        <span class="ocr_line" id="line_${pNum}_${lineNumber}" title="${hocrLineTitle(lb, line)}">`);
          writeHocrWords(out, line, pNum, lineNumber, scratch);
          out.push('        </span>');
        }
        out.push('      </p>');
      }
      out.push('    </div>');
    }
    out.push('  </div>');
  }

  out.push('</body>', '</html>', '');
  finishExport();
  return out.join('\n');
}

function altoBaselineAttribute(line: OcrLineBlock): string {
  const baseline = line.baseline;
  if (!baseline) return '';
  const points = [baseline.x0, baseline.y0, baseline.x1, baseline.y1].map((v) => wholeNumber(v, 'a baseline'));
  if (baseline.x0 === baseline.x1 && baseline.y0 === baseline.y1) return '';
  return ` BASELINE="${points[0]},${points[1]} ${points[2]},${points[3]}"`;
}

function writeAltoLine(
  out: string[],
  line: OcrLineBlock,
  pageNumber: number,
  lineNumber: number,
  indent: string,
  scratch: AltoScratch
): void {
  const lb = fillBox(scratch.line, line.bbox, 'a line box');
  out.push(
    `${indent}<TextLine ID="TL_${pageNumber}_${lineNumber}" HPOS="${lb.x0}" VPOS="${lb.y0}" WIDTH="${lb.x1 - lb.x0}" HEIGHT="${lb.y1 - lb.y0}"${altoBaselineAttribute(line)}>`
  );
  const words = wordsOf(line, pageNumber);
  const wordIndent = `${indent}  `;
  for (let wIdx = 0; wIdx < words.length; wIdx++) {
    const w = words[wIdx];
    const wb = fillBox(scratch.line, w.bbox, 'a word box');
    const fraction = confidenceFraction(w.confidence);
    const wc = fraction === null ? '' : ` WC="${fraction.toFixed(ALTO_CONFIDENCE_DECIMALS)}"`;
    out.push(
      `${wordIndent}<String CONTENT="${escapeAttribute(w.text)}" HPOS="${wb.x0}" VPOS="${wb.y0}" WIDTH="${wb.x1 - wb.x0}" HEIGHT="${wb.y1 - wb.y0}"${wc} />`
    );
    // Standard <SP> whitespace delimiter between consecutive words in a line (handles both LTR and RTL word order)
    if (wIdx < words.length - 1) {
      const nextWb = fillBox(scratch.nextLine, words[wIdx + 1].bbox, 'a word box');
      const isRtlStep = nextWb.x0 + nextWb.x1 < wb.x0 + wb.x1;
      const spX = isRtlStep ? nextWb.x1 : wb.x1;
      const spW = Math.max(1, isRtlStep ? wb.x0 - nextWb.x1 : nextWb.x0 - wb.x1);
      out.push(`${wordIndent}<SP HPOS="${spX}" VPOS="${wb.y0}" WIDTH="${spW}" />`);
    }
  }
  out.push(`${indent}</TextLine>`);
}

function altoBoxAttributes(box: Box): string {
  return `HPOS="${box.x0}" VPOS="${box.y0}" WIDTH="${box.x1 - box.x0}" HEIGHT="${box.y1 - box.y0}"`;
}

/** Boxes reused across lines so a large page allocates none per line. */
interface AltoScratch {
  line: Box;
  nextLine: Box;
  group: Box;
}

function altoHeader(unit: string, options: AltoExportOptions): string[] {
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#"',
    '      xmlns:xlink="http://www.w3.org/1999/xlink"',
    '      xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    `      xsi:schemaLocation="http://www.loc.gov/standards/alto/ns-v4# http://www.loc.gov/standards/alto/v4/alto-4-4.xsd"`,
    `      SCHEMAVERSION="${ALTO_SCHEMA_VERSION}">`,
    '  <Description>',
    `    <MeasurementUnit>${unit}</MeasurementUnit>`,
  ];
  if (options.filename) {
    out.push(
      '    <sourceImageInformation>',
      `      <fileName>${escapeXml(options.filename)}</fileName>`,
      '    </sourceImageInformation>'
    );
  }
  out.push(
    '    <Processing ID="PROC_1">',
    '      <processingCategory>contentGeneration</processingCategory>',
    '      <processingSoftware>',
    `        <softwareName>${OCR_SOFTWARE_NAME}</softwareName>`,
    '      </processingSoftware>',
    '    </Processing>',
    '  </Description>',
    '  <Layout>'
  );
  return out;
}

/** Running numbers of the blocks and lines of one page. */
interface AltoCounters {
  composedBlock: number;
  textBlock: number;
  line: number;
}

function writeAltoBlock(out: string[], block: BlockPlan, page: OcrPageResult, counters: AltoCounters, scratch: AltoScratch): void {
  const pNum = page.pageNumber;
  const indent = block.structured ? '          ' : '        ';
  if (block.structured) {
    const cb = groupBox(scratch.group, block.group, block.extent);
    out.push(`        <ComposedBlock ID="CB_${pNum}_${++counters.composedBlock}" ${altoBoxAttributes(cb)}>`);
  }
  for (const paragraph of block.paragraphs) {
    const pb = groupBox(scratch.group, paragraph.group, paragraph.extent);
    const tag = languageTag(paragraph.group?.language) ?? languageTag(page.language);
    const lang = tag === undefined ? '' : ` LANG="${tag}"`;
    out.push(`${indent}<TextBlock ID="TB_${pNum}_${++counters.textBlock}" ${altoBoxAttributes(pb)}${lang}>`);
    for (const line of paragraph.lines) {
      writeAltoLine(out, line, pNum, ++counters.line, `${indent}  `, scratch);
    }
    out.push(`${indent}</TextBlock>`);
  }
  if (block.structured) out.push('        </ComposedBlock>');
}

function writeAltoPage(out: string[], page: OcrPageResult, scratch: AltoScratch): void {
  const pNum = page.pageNumber;
  const { width, height } = pageDimensions(page);
  out.push(
    `    <Page ID="PAGE_${pNum}" PHYSICAL_IMG_NR="${pNum}" WIDTH="${width}" HEIGHT="${height}">`,
    `      <PrintSpace HPOS="0" VPOS="0" WIDTH="${width}" HEIGHT="${height}">`
  );
  const counters: AltoCounters = { composedBlock: 0, textBlock: 0, line: 0 };
  for (const block of planLayout(page.lineBlocks || [], scratch.line)) {
    writeAltoBlock(out, block, page, counters, scratch);
  }
  out.push('      </PrintSpace>', '    </Page>');
}

/**
 * Exports OCR results to ALTO 4.4 XML (Library of Congress). Pages are numbered by position, and text
 * XML 1.0 cannot carry is dropped as for hOCR (counted in a debug log). A recognizer block is a ComposedBlock,
 * a paragraph a TextBlock, and every line a TextLine with its BASELINE polyline when known; words are
 * String elements with WC confidence between 0 and 1 separated by SP.
 * @throws OcrMarkupError when `measurementUnit` is not `pixel` (the coordinates are pixels) or a
 * coordinate is not finite.
 */
export function exportAlto(
  ocrInput: OcrResult | OcrResult[],
  options: AltoExportOptions = {}
): string {
  const unit = options.measurementUnit || ALTO_PIXEL_UNIT;
  if (unit !== ALTO_PIXEL_UNIT) {
    throw new OcrMarkupError(`ALTO export writes pixel coordinates; measurement unit '${unit}' is not supported.`);
  }
  startExport();
  const pages = normalizePages(ocrInput);
  assertWordGeometry(pages);

  const out = altoHeader(unit, options);
  const scratch: AltoScratch = { line: newBox(), nextLine: newBox(), group: newBox() };
  for (const page of pages) writeAltoPage(out, page, scratch);
  out.push('  </Layout>', '</alto>', '');
  finishExport();
  return out.join('\n');
}

export const OCR_JSON_SCHEMA_VERSION = '1.0' as const;

export interface OcrJsonBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrJsonWord {
  text: string;
  confidence: number | null;
  bbox: OcrJsonBBox;
}

export interface OcrJsonLine {
  text: string;
  confidence: number | null;
  bbox: OcrJsonBBox;
  words: OcrJsonWord[];
}

export interface OcrJsonTable {
  rowCount: number;
  columnCount: number;
  bbox: OcrJsonBBox;
  rows: string[][];
}

export interface OcrJsonPage {
  pageNumber: number;
  width: number;
  height: number;
  text: string;
  confidence: number | null;
  lines: OcrJsonLine[];
  tables: OcrJsonTable[];
}

export interface OcrJsonExportMetadata {
  language?: string;
  filename?: string;
  tablesByPage?: ReadonlyMap<number, readonly OcrJsonTable[]>;
}

export interface OcrJsonDocument {
  version: typeof OCR_JSON_SCHEMA_VERSION;
  language: string;
  pageCount: number;
  filename?: string;
  pages: OcrJsonPage[];
}

function jsonBboxOf(bbox: LooseBBox): OcrJsonBBox {
  const x = typeof bbox.x === 'number' ? bbox.x : (bbox.x0 ?? 0);
  const y = typeof bbox.y === 'number' ? bbox.y : (bbox.y0 ?? 0);
  const width = typeof bbox.width === 'number' ? bbox.width : Math.max(0, (bbox.x1 ?? x) - x);
  const height = typeof bbox.height === 'number' ? bbox.height : Math.max(0, (bbox.y1 ?? y) - y);
  return {
    x: Number.isFinite(x) ? Math.round(x) : 0,
    y: Number.isFinite(y) ? Math.round(y) : 0,
    width: Number.isFinite(width) ? Math.max(0, Math.round(width)) : 0,
    height: Number.isFinite(height) ? Math.max(0, Math.round(height)) : 0,
  };
}

function lineConfidenceOf(line: OcrLineBlock, fallback: number | null): number | null {
  let weighted = 0;
  let chars = 0;
  for (const w of line.words) {
    const frac = confidenceFraction(w.confidence);
    if (frac === null) continue;
    const len = Math.max(1, w.text.length);
    weighted += frac * len;
    chars += len;
  }
  return chars > 0 ? Math.round((weighted / chars) * 10_000) / 10_000 : fallback;
}

function isPageResultList(input: OcrResult | OcrResult[] | readonly OcrPageResult[]): input is readonly OcrPageResult[] {
  return Array.isArray(input) && input.length > 0 && 'pageNumber' in input[0] && 'width' in input[0];
}

/**
 * Exports OCR results or normalized OCR pages to structured JSON containing document metadata,
 * per-page geometry, line/word bounding boxes and confidences, and recovered tables.
 */
export function exportOcrToJson(
  ocrInput: OcrResult | OcrResult[] | readonly OcrPageResult[],
  metadata: OcrJsonExportMetadata = {}
): string {
  const pages: OcrPageResult[] = isPageResultList(ocrInput)
    ? ocrInput.map((page, index) => ({ ...page, pageNumber: index + 1 }))
    : normalizePages(ocrInput);
  const resolvedLanguage =
    languageTag(metadata.language) ??
    pages.map((p) => languageTag(p.language)).find((t) => t !== undefined) ??
    UNDETERMINED_LANGUAGE;

  const jsonPages: OcrJsonPage[] = pages.map((page) => {
    const pageConfidence = confidenceFraction(page.confidence ?? undefined);
    const lines: OcrJsonLine[] = (page.lineBlocks ?? []).map((line) => ({
      text: line.text,
      confidence: lineConfidenceOf(line, pageConfidence),
      bbox: jsonBboxOf(line.bbox),
      words: line.words.map((word) => ({
        text: word.text,
        confidence: confidenceFraction(word.confidence),
        bbox: jsonBboxOf(word.bbox),
      })),
    }));
    const suppliedTables = metadata.tablesByPage?.get(page.pageNumber);
    const tables: OcrJsonTable[] = suppliedTables
      ? suppliedTables.map((t) => ({ ...t, rows: t.rows.map((r) => [...r]) }))
      : detectBorderlessTablesFromLines(page.lineBlocks ?? [], page.width).map((t) => ({
          rowCount: t.rows.length,
          columnCount: t.columnWidths.length,
          bbox: jsonBboxOf(t.bbox),
          rows: t.rows,
        }));
    return {
      pageNumber: page.pageNumber,
      width: Math.max(0, Math.round(page.width)),
      height: Math.max(0, Math.round(page.height)),
      text: page.text,
      confidence: pageConfidence,
      lines,
      tables,
    };
  });

  const doc: OcrJsonDocument = {
    version: OCR_JSON_SCHEMA_VERSION,
    language: resolvedLanguage,
    pageCount: jsonPages.length,
    ...(metadata.filename ? { filename: metadata.filename } : {}),
    pages: jsonPages,
  };
  return JSON.stringify(doc, null, 2);
}
