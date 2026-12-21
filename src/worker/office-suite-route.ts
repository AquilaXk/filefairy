import fs from 'node:fs';
import path from 'node:path';
import { CompoundFileStructureError, ConversionFailedError, CorruptStreamError, CpuTaskTimeoutError, EncryptedOfficeDocumentError, EngineUnavailableError, PayloadLimitError, SheetLimitError } from '../lib/types';
import { LegacyOfficeFormatError } from '../lib/conversions/office/legacy-office-errors';
import { CFBF_MAX_FILE_BYTES } from '../lib/compound-file-kind';
import { assertWorkbookFitsXls } from '../lib/conversions/office/xls-limits';
import { writeTransientWorkbook } from '../lib/conversions/data';
import { DOCX_MAX_ANCHORED_SHAPES } from '../lib/conversions/document-model/docx';
import { JOB_DEADLINE_AT, OFFICE_STAGE, remainingJobMs, type JobDeadlined } from '../lib/conversions/job-time';
import { hasWordFloatingShapes, stripWordFloatingShapes } from '../lib/conversions/office/doc-reader';
import { PPTX_LEGACY_PPT_BRIDGE } from '../lib/conversions/office/pdf-pptx';
import { readRawInputBuffer, withSandboxDir } from './worker-output';
import { repairPptPersistIdSeed } from '../lib/conversions/office/ppt-reader';
import { OfficePackageUnreadableError, isEncryptedLegacyOffice, legacyOfficeInput } from './office-input-checks';
import {
  CGM_ENCODING_PROBE_BYTES,
  OFFICE_SUITE_SOURCE_FORMATS,
  TEXT_ONLY_TARGETS,
  isOfficeSuiteOnlySource,
  legacyReaderRetryInterchange,
  officeSuiteApplication,
  officeSuiteInterchange,
  officeSuiteReadsBytes,
  officeReadingFormat,
  officeSuiteWritesText,
} from '../lib/conversions/office/office-suite-sources';
import { OOXML_VARIANT_FAMILY } from '../lib/conversions/ooxml-variants';
import { HWP3_SIGNATURE } from '../lib/conversions/hwp-version';
import { ARCHIVE_TARGET_FORMATS } from './native-route-formats';
import { metafileFrameDocument } from '../lib/conversions/office/metafile-frame-document';
import { isEmptyMetafile, metafileLeadingBytes, readMetafilePage, type MetafileFormat } from '../lib/conversions/office/metafile-page-frame';
import { CFBF_MAGIC, PRE_OLE2_WORD_SIGNATURES, isBiffStream, isLotusRelease3Bof } from 'filefairy-format-signatures';
import { startsWithBytes } from '../lib/conversions/package-access';
import { XmlSaxParser, type XmlSaxTagNS } from '../lib/xml/sax-parser';
import { assertTextSourceHead } from '../lib/conversions/office/text-source';
import { decodeTextInput, isLegacyText, isLegacyTextFile } from '../lib/conversions/text-input';
import { pdfFirstPageHasInk } from './pdf-ink';
import { selectsPages } from './poppler-ppm';
import { SandboxedBufferLimitError, SandboxedMemoryLimitError, SandboxedProcessError, SandboxedTimeoutError, rethrowSandboxUnavailable } from './sandbox';
import type { WorkerConversionResult, WorkerEngineOptions, WorkerVfsPayload } from './worker-types';

/**
 * Which conversions the office suite (LibreOffice) performs for the worker: the sources it reads, the targets it writes
 * itself, the targets it reaches through an interchange file that the in-process converter of that format finishes, and the
 * typed answers for the documents it cannot read.
 */

export const OFFICE_FORMATS: ReadonlySet<string> = new Set(['docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'odt', 'ods', 'odp', 'rtf']);

/**
 * Sources LibreOffice reads and renders: the Office formats plus PowerPoint templates, Keynote presentations and
 * OpenDocument drawings, none of which the in-process engine can render, and the formats only the office suite imports.
 * Targets are still limited to OFFICE_FORMATS (and PDF), because LibreOffice cannot write the other formats.
 */
export const OFFICE_NATIVE_SOURCES: ReadonlySet<string> = new Set([
  ...OFFICE_FORMATS,
  'potx',
  'key',
  'odg',
  'odd',
  'fodt',
  'fods',
  'fodp',
  'dif',
  'slk',
  'wk1',
  'wks',
  // Macro-enabled, template and slideshow variants: LibreOffice opens them like their plain formats, without running macros.
  ...Object.keys(OOXML_VARIANT_FAMILY),
  // Binary and OpenDocument templates and slide shows, and the formats only the office suite imports (Works, WordPerfect, OpenOffice.org 1.x, Numbers, Publisher, e-books).
  ...OFFICE_SUITE_SOURCE_FORMATS,
]);

/** Whether LibreOffice has no export filter for the pair, since a document is only converted into its own application's formats (and PDF): a text document cannot be saved as a presentation, nor a workbook as a text document. */
function crossesLibreOfficeApplications(src: string, tgt: string): boolean {
  const from = officeSuiteApplication(src);
  const to = officeSuiteApplication(tgt);
  return from !== undefined && to !== undefined && from !== to;
}

/** Whether the office suite writes the target in the one pass that opens the source: PDF, the Office formats of the source's own application, and plain text for its word processors. */
export function officeSuiteWritesTarget(src: string, tgt: string): boolean {
  const writes = tgt === 'pdf' || OFFICE_FORMATS.has(tgt) || officeSuiteWritesText(src, tgt);
  return OFFICE_NATIVE_SOURCES.has(src) && writes && !crossesLibreOfficeApplications(src, tgt);
}

/**
 * The interchange format the office suite has to write first for a target it does not write itself, or undefined when the
 * suite writes the target, when it is made from the source file or from a PDF of it (`madeWithoutInterchange`: the page chain
 * renders images from a PDF, an archive packs the file as it is) or when the source has no interchange format.
 */
export function interchangeNeeded(src: string, tgt: string, madeWithoutInterchange: boolean): string | undefined {
  if (tgt === MARKDOWN_TARGET && PRESENTATION_MARKDOWN_SOURCES.has(src)) return PDF_INTERCHANGE;
  if (officeSuiteWritesTarget(src, tgt) || madeWithoutInterchange) return undefined;
  return officeSuiteInterchange(src, tgt);
}

const MARKDOWN_TARGET = 'md';
const PDF_INTERCHANGE = 'pdf';
/**
 * Presentations written as Markdown. The office suite has no Markdown filter for Impress (only for Writer) and the in-process presentation
 * readers write no Markdown, so the text is that of the PDF the suite prints of the deck: one page for each slide, read by the PDF text reader
 * that writes the Markdown of any PDF.
 */
const PRESENTATION_MARKDOWN_SOURCES: ReadonlySet<string> = new Set(['dps', 'odp', 'pot', 'potx', 'pps', 'ppsx', 'ppt', 'pptm', 'pptx']);

/** First page of the printed document, in the PDF export's page range syntax. */
const FIRST_PAGE_RANGE = '1';

/**
 * The options of a document that becomes page images (the office suite writes the PDF, Poppler draws the pages). The stages of the chain
 * take their limits from their own rules: the suite's run from the size of its input (`OFFICE_STAGE`, 120 s at the least, the 31 s
 * to 41 s the layout of the 4,874 pages of `govdocs1-010383.rtf` needs next to busy loops), the drawing of the pages from their count
 * (`PAGE_LOOP_STAGE`). No `timeoutMs` is set here: a server-set `timeoutMs` is the limit of the whole stage whatever the work, which held
 * the loop over the 85 pages of `govdocs1-000728.ppt` to 120 s while it needs more. A spreadsheet that asks for the first
 * page (`multiPageOutput: "first"`, no page selection) also has the suite print that page only, which skips the layout and the
 * PDF of every other page; a text document or a presentation is laid out whole before any page is written, so that cut gains
 * nothing there. The limits are set here, over whatever the request carried.
 */
export function withOfficePageChainLimits(src: string, options: WorkerEngineOptions): WorkerEngineOptions {
  const bounded = {
    ...options,
    libreOfficeFilter: undefined,
  };
  if (officeSuiteApplication(src) !== 'calc') return bounded;
  const firstPageOnly = options.multiPageOutput === 'first' && !selectsPages(options);
  return { ...bounded, pdfExportPageRange: firstPageOnly ? FIRST_PAGE_RANGE : undefined };
}

/** LibreOffice's stderr when it wrote nothing for a file. */
const LIBREOFFICE_NO_OUTPUT_PATTERN = /^LibreOffice execution completed without producing expected output file/;
/** LibreOffice's stderr when it cannot load the file, or loads it as another kind of document (a text file named .ppt) that has no export filter for the target. */
const LIBREOFFICE_LOAD_FAILURE_PATTERN = /source file could not be loaded|no export filter for/;
const LIBREOFFICE_NOT_LOADED_PATTERN = /source file could not be loaded/;
/**
 * LibreOffice's stderr when the office suite itself stops on the document: an import filter that gives up ("Unspecified
 * Application Error") or a crash of its layout (a fatal signal). Another run on the same document stops the same way.
 */
const LIBREOFFICE_STOPPED_PATTERN = /Unspecified Application Error|Fatal exception: Signal/;

/** LibreOffice ran and wrote nothing, could not load the file, or stopped on it: the file is damaged or not that kind of document (typed 400). */
export function asUnreadableDocument(err: unknown, src: string): unknown {
  if (!OFFICE_NATIVE_SOURCES.has(src)) return err;
  if (err instanceof OfficePackageUnreadableError) {
    return new ConversionFailedError(`LibreOffice could not read the .${src} file: it is damaged or not a valid ${src.toUpperCase()} document.`);
  }
  if (err instanceof Error && !(err instanceof ConversionFailedError) && LIBREOFFICE_NO_OUTPUT_PATTERN.test(err.message)) {
    return new ConversionFailedError(`LibreOffice could not read the .${src} file: it is damaged or not a valid ${src.toUpperCase()} document.`);
  }
  if (err instanceof SandboxedProcessError && LIBREOFFICE_LOAD_FAILURE_PATTERN.test(err.message)) {
    return new ConversionFailedError(`LibreOffice could not read the .${src} file: it is damaged, encrypted or not a valid ${src.toUpperCase()} document.`);
  }
  if (err instanceof SandboxedProcessError && LIBREOFFICE_STOPPED_PATTERN.test(err.message)) {
    return new ConversionFailedError(
      `LibreOffice stopped while reading the .${src} file: the office suite fails on the content of this document, so it cannot be converted.`
    );
  }
  return err;
}

/**
 * What follows the office suite's failure to load a PowerPoint 97-2003 presentation. An encrypted presentation is intact, so the
 * typed 422 for an encrypted document is thrown in place of the suite's "damaged" answer. A presentation whose persistIdSeed lies
 * below its persist directory (see `repairPptPersistIdSeed`) is returned with the seed corrected, to run the suite on again.
 * Undefined when the failure is another one, the presentation is neither, or the input cannot be read for either check, so that
 * the suite's own error stands.
 */
export function presentationRetryInput(input: Buffer | WorkerVfsPayload, src: string, err: unknown): Buffer | WorkerVfsPayload | undefined {
  if (officeReadingFormat(src) !== 'ppt' || asUnreadableDocument(err, src) === err) return undefined;
  let repaired: Buffer | undefined;
  try {
    const bytes = legacyOfficeInput(input);
    repaired = bytes && repairPptPersistIdSeed(bytes);
  } catch (prepareError) {
    if (prepareError instanceof EncryptedOfficeDocumentError) throw prepareError;
    return undefined;
  }
  if (repaired === undefined) return undefined;
  return Buffer.isBuffer(input) ? repaired : { outputPath: input.outputPath, inputBuffer: repaired };
}

export type OfficeSuiteRun = (input: Buffer | WorkerVfsPayload, sourceFormat: string, targetFormat: string, options?: WorkerEngineOptions, originalFilename?: string) => Promise<WorkerConversionResult | null>;

/**
 * `run`, with what follows the office suite's failure to load a legacy binary document. A presentation whose persist id seed is wrong
 * runs once more on the input `presentationRetryInput` returns. A workbook or Word document that the suite could not load, or could
 * not load on that second run, gets the typed 422 for an encrypted document in place of the "damaged" answer when it is encrypted.
 * The suite decrypts a workbook that uses the default password of the format and loads it like any other (`xlroot.cxx`
 * `RequestEncryptionData` tries it first), so the file goes to the suite whatever its FilePass record says. A file that is encrypted
 * and could not be loaded is intact and needs a password: the answer is the one the in-process readers give.
 */
export function withLegacyOfficeRecovery(run: OfficeSuiteRun): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    const answerFor = (err: unknown): unknown =>
      officeSuiteCouldNotLoad(err) && OFFICE_NATIVE_SOURCES.has(sourceFormat) && encryptedInput(input, sourceFormat)
        ? new SuiteEncryptedDocumentError(`The ${sourceFormat.toUpperCase()} file is encrypted or password protected, so its content cannot be read.`)
        : err;
    try {
      return await run(input, sourceFormat, targetFormat, options, originalFilename);
    } catch (err) {
      const retry = presentationRetryInput(input, sourceFormat, err);
      if (retry === undefined) throw answerFor(err);
      try {
        return await run(retry, sourceFormat, targetFormat, options, originalFilename);
      } catch (retryErr) {
        throw answerFor(retryErr);
      }
    }
  };
}

/**
 * `run`, with the memory limit of a run of the office suite answered as a refusal of the input: a document that needs more memory than
 * a run may hold (a PDF page of large images, a workbook of millions of cells) is the same verdict as an input over any other limit, the 413
 * the routes answer for `PayloadLimitError`, and not a failure of the server's own code. It goes outside the recoveries of `run`, which
 * treat a run that was stopped for memory as one without a verdict and try the document once more another way.
 */
export function withMemoryRefusal(run: OfficeSuiteRun): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    try {
      return await run(input, sourceFormat, targetFormat, options, originalFilename);
    } catch (err) {
      if (!(err instanceof SandboxedMemoryLimitError)) throw err;
      throw new PayloadLimitError(`The document needs more than the ${err.limitMb} MB of memory that the office suite may use (the .${sourceFormat} to .${targetFormat} step). Convert a smaller or simpler document.`);
    }
  };
}

/**
 * Whether a run of the office suite on `sourceFormat` ended without a verdict on the file: it ran out of time, memory or output, was
 * stopped by a signal, or wrote nothing. A failure to load the file is a verdict (the file is damaged, encrypted or not that format), and so
 * is every typed failure.
 */
function endedWithoutVerdict(err: unknown): boolean {
  if (err instanceof SandboxedTimeoutError || err instanceof SandboxedMemoryLimitError || err instanceof SandboxedBufferLimitError) return true;
  if (err instanceof SandboxedProcessError) return !LIBREOFFICE_LOAD_FAILURE_PATTERN.test(err.message);
  return err instanceof Error && !(err instanceof ConversionFailedError) && LIBREOFFICE_NO_OUTPUT_PATTERN.test(err.message);
}

/**
 * `run`, once more with the Excel objects of the presentation left as objects when the first run of a PowerPoint 97-2003 presentation
 * ended without a verdict. The suite converts each embedded chart to a Calc chart, and one whose series name whole columns gets a table
 * of 1,048,578 rows: `govdocs1-001020.ppt` has two (770 MB of `content.xml` each), takes 13 s to print and then fails to store an
 * ODP on LibreOffice 25.2, runs for 21 to 29 s on 24.2 and past the 45 s stage limit next to other jobs. With `ExcelToCalc` off the same
 * file converts in under a second (`writeKeepExcelObjectsSetting`). A presentation that converts the first time is never touched, so
 * the charts of every other presentation stay charts. When the second run fails too, the first failure is the answer: it says what is
 * wrong with the file, and the second only failed the same way.
 */
export function withEmbeddedWorkbookRetry(run: OfficeSuiteRun): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    try {
      return await run(input, sourceFormat, targetFormat, options, originalFilename);
    } catch (err) {
      if (officeReadingFormat(sourceFormat) !== 'ppt' || options?.keepEmbeddedExcelObjects || options?.signal?.aborted || !endedWithoutVerdict(err)) throw err;
      try {
        return await run(input, sourceFormat, targetFormat, { ...options, keepEmbeddedExcelObjects: true }, originalFilename);
      } catch {
        options?.signal?.throwIfAborted();
        throw err;
      }
    }
  };
}

const FLAT_ODF_FORMATS: ReadonlySet<string> = new Set(['fods', 'fodt', 'fodp']);
const MAX_FLAT_ODF_INSPECT_BYTES = 16 * 1024 * 1024;
const FLAT_ODF_MAX_DEPTH = 256;
const FLAT_ODF_MAX_ELEMENTS = 1_000_000;
const ODF_OFFICE_NS = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const ODF_DRAW_NS = 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0';
const ODF_CHART_NS = 'urn:oasis:names:tc:opendocument:xmlns:chart:1.0';
const ODF_FORM_NS = 'urn:oasis:names:tc:opendocument:xmlns:form:1.0';
const XFORMS_NS = 'http://www.w3.org/2002/xforms';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const FLAT_ODF_BANNED_LOCAL_NAMES: ReadonlySet<string> = new Set([
  'object-ole',
  'applet',
  'plugin',
  'floating-frame',
  'dde-connection-decl',
  'dde-connection-decls',
  'dde-link',
  'dde-source',
  'table-source',
  'cell-range-source',
  'section-source',
  'database-source-sql',
  'database-source-query',
  'database-source-table',
  'event-listener',
  'module',
  'dialog',
  'library-linked',
]);

class UnsafeFlatOdfSentinel extends Error {}

function isAllowedFlatOdfHref(tag: XmlSaxTagNS, rawValue: string): boolean {
  if (tag.uri === ODF_DRAW_NS && tag.local === 'object') return false;
  const value = rawValue.trim();
  if (value === '' || value.startsWith('#')) return true;
  // OASIS ODF 1.2 section 11.1 uses `xlink:href=".."` on `<chart:chart>` to reference its host spreadsheet.
  return value === '..' && tag.uri === ODF_CHART_NS && tag.local === 'chart';
}

function isSafeFlatOdfTag(tag: XmlSaxTagNS, parent: { uri: string; local: string } | undefined): boolean {
  if (FLAT_ODF_BANNED_LOCAL_NAMES.has(tag.local)) return false;
  if (tag.uri === ODF_FORM_NS && tag.local === 'form') return false;
  if (tag.uri === XFORMS_NS && tag.local === 'model') return false;
  if (parent?.uri === ODF_OFFICE_NS && parent.local === 'event-listeners') return false;
  if (parent?.uri === ODF_DRAW_NS && parent.local === 'object' && tag.uri === ODF_OFFICE_NS && tag.local === 'binary-data') {
    return false;
  }
  for (const attr of Object.values(tag.attributes)) {
    if ((attr.uri === XLINK_NS || attr.uri === '') && attr.local === 'href' && !isAllowedFlatOdfHref(tag, attr.value)) {
      return false;
    }
  }
  return true;
}

/**
 * True when a well-formed, namespace-resolved Flat ODF XML document contains an inline
 * `<draw:object><office:document>` sub-document (such as an embedded Calc chart) and no DOCTYPE,
 * OLE/applet/plugin/floating-frame objects, DDE or external data sources, script code/modules,
 * event listeners, forms, linked objects, or external `xlink:href` targets (regardless of namespace prefix
 * or XML character-entity encoding).
 */
export function hasSafeFlatOdfEmbeddedObject(xml: string): boolean {
  const parser = new XmlSaxParser({ xmlns: true, defaultXMLVersion: '1.0', forceXMLVersion: true });
  const stack: Array<{ uri: string; local: string }> = [];
  let elementCount = 0;
  let scriptDepth = 0;
  let hasInlineDocument = false;

  const fail = (): never => {
    throw new UnsafeFlatOdfSentinel();
  };

  parser.on('error', fail);
  parser.on('doctype', fail);
  parser.on('opentag', (tag) => {
    elementCount += 1;
    if (elementCount > FLAT_ODF_MAX_ELEMENTS || stack.length >= FLAT_ODF_MAX_DEPTH) fail();
    const parent = stack[stack.length - 1];
    if (stack.length === 0 && (tag.uri !== ODF_OFFICE_NS || tag.local !== 'document')) fail();
    if (!isSafeFlatOdfTag(tag, parent)) fail();
    if (parent?.uri === ODF_DRAW_NS && parent.local === 'object' && tag.uri === ODF_OFFICE_NS && tag.local === 'document') {
      hasInlineDocument = true;
    }
    if (tag.uri === ODF_OFFICE_NS && tag.local === 'script') scriptDepth += 1;
    stack.push({ uri: tag.uri, local: tag.local });
  });
  parser.on('closetag', () => {
    const popped = stack.pop();
    if (popped?.uri === ODF_OFFICE_NS && popped.local === 'script') scriptDepth -= 1;
  });
  const rejectScriptText = (text: string): void => {
    if (scriptDepth > 0 && text.trim() !== '') fail();
  };
  parser.on('text', rejectScriptText);
  parser.on('cdata', rejectScriptText);

  try {
    parser.write(xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml).close();
  } catch {
    return false;
  }
  return hasInlineDocument;
}

function readBoundedFlatOdfXml(input: Buffer | WorkerVfsPayload): string | undefined {
  try {
    if (Buffer.isBuffer(input)) {
      return input.length <= MAX_FLAT_ODF_INSPECT_BYTES ? input.toString('utf-8') : undefined;
    }
    if (input.inputBuffer) {
      return input.inputBuffer.length <= MAX_FLAT_ODF_INSPECT_BYTES ? input.inputBuffer.toString('utf-8') : undefined;
    }
    if (input.inputPath && fs.existsSync(input.inputPath)) {
      if (fs.statSync(input.inputPath).size > MAX_FLAT_ODF_INSPECT_BYTES) return undefined;
      return fs.readFileSync(input.inputPath, 'utf-8');
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isFlatOdfLoadFailure(err: unknown): boolean {
  if (err instanceof SandboxedProcessError && LIBREOFFICE_LOAD_FAILURE_PATTERN.test(err.message)) return true;
  return err instanceof Error && !(err instanceof ConversionFailedError) && LIBREOFFICE_NO_OUTPUT_PATTERN.test(err.message);
}

/**
 * Retries a Flat ODF (`fods`, `fodt`, `fodp`) load failure once in a standalone profile that omits
 * `DisableActiveContent` when the XML embeds an inline ODF sub-document (for example, a Calc chart)
 * without OLE objects, DDE links, script modules, or external links. LibreOffice's
 * `OOoEmbeddedObjectFactory::createInstanceInitNew` (`embeddedobj/source/commonembedding/xfactory.cxx`)
 * rejects inline ODF embedded objects when `DisableActiveContent=true`, aborting Flat ODF SAX import.
 */
export function withFlatOdfEmbeddedObjectRetry(run: OfficeSuiteRun): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    try {
      return await run(input, sourceFormat, targetFormat, options, originalFilename);
    } catch (err) {
      if (
        !FLAT_ODF_FORMATS.has(officeReadingFormat(sourceFormat)) ||
        options?.allowFlatOdfEmbeddedObjects ||
        options?.signal?.aborted ||
        !isFlatOdfLoadFailure(err)
      ) {
        throw err;
      }
      const xml = readBoundedFlatOdfXml(input);
      if (xml === undefined || !hasSafeFlatOdfEmbeddedObject(xml)) throw err;
      try {
        return await run(input, sourceFormat, targetFormat, { ...options, allowFlatOdfEmbeddedObjects: true }, originalFilename);
      } catch {
        options?.signal?.throwIfAborted();
        throw err;
      }
    }
  };
}

const WORD_FLOATING_SHAPES_PROBE_MS = 30_000;
const WORD_RETRY_MIN_HEADROOM_MS = 15_000;

/**
 * `run`, retried once without floating OfficeArt shape tables (`PlcfSpaMom` / `PlcfSpaHdr`) when a Word 97-2003 document
 * stalls LibreOffice Writer's anchored-frame layout (`SwAnchoredObject::CheckCharRectAndTopOfLine` loop, e.g., `gd-908926.doc`).
 * Documents without `PlcfSpa` declarations or finishing within `WORD_FLOATING_SHAPES_PROBE_MS` keep every floating shape.
 * Process crashes (`SIGABRT` on damaged files) are not retried so damaged-file refusals remain unchanged.
 */
export function withWordAnchoredLayoutRetry(run: OfficeSuiteRun): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    if (officeReadingFormat(sourceFormat) !== 'doc' || options?.signal?.aborted) {
      return run(input, sourceFormat, targetFormat, options, originalFilename);
    }
    const rawBytes = legacyOfficeInput(input);
    const hasFloatingShapes = rawBytes !== undefined && hasWordFloatingShapes(rawBytes);
    const remaining = remainingJobMs(options);
    const canProbeRetry =
      hasFloatingShapes &&
      options?.timeoutMs === undefined &&
      (remaining === undefined || remaining >= WORD_FLOATING_SHAPES_PROBE_MS + WORD_RETRY_MIN_HEADROOM_MS);
    const firstOptions = canProbeRetry ? { ...options, timeoutMs: WORD_FLOATING_SHAPES_PROBE_MS } : options;
    try {
      return await run(input, sourceFormat, targetFormat, firstOptions, originalFilename);
    } catch (err) {
      if (!(err instanceof SandboxedTimeoutError) || options?.signal?.aborted || rawBytes === undefined) throw err;
      const budgetLeft = remainingJobMs(options);
      if (budgetLeft !== undefined && budgetLeft < 1000) throw err;
      const stripped = stripWordFloatingShapes(rawBytes);
      if (stripped === undefined) throw err;
      const retryInput: Buffer | WorkerVfsPayload = Buffer.isBuffer(input)
        ? stripped
        : { outputPath: input.outputPath, inputBuffer: stripped };
      try {
        return await run(retryInput, sourceFormat, targetFormat, options, originalFilename);
      } catch {
        options?.signal?.throwIfAborted();
        throw err;
      }
    }
  };
}

/**
 * The office suite's answer that it could not load an encrypted document: it has already tried the default password, so the
 * reader's refusal of the same file is not retried on the suite (`isEncryptedWorkbookRefusal`).
 */
class SuiteEncryptedDocumentError extends EncryptedOfficeDocumentError {}

/** The suite wrote nothing or could not load the file. A stop or a crash of the suite on the document is its own answer, never "encrypted". */
function officeSuiteCouldNotLoad(err: unknown): boolean {
  if (err instanceof Error && !(err instanceof ConversionFailedError) && LIBREOFFICE_NO_OUTPUT_PATTERN.test(err.message)) return true;
  return err instanceof SandboxedProcessError && LIBREOFFICE_NOT_LOADED_PATTERN.test(err.message);
}

/** Whether the input is an encrypted legacy document; a file that cannot be read for the check is not called encrypted. */
function encryptedInput(input: Buffer | WorkerVfsPayload, sourceFormat: string): boolean {
  try {
    return isEncryptedLegacyOffice(input, sourceFormat);
  } catch {
    return false;
  }
}

/** The metafile sources whose page the frame of the header decides, and the drawing format the office suite opens for them. */
const METAFILE_FRAME_SOURCES: ReadonlySet<string> = new Set<MetafileFormat>(['emf', 'wmf']);
const FRAME_DRAWING_FORMAT = 'odg';

/**
 * `run`, with a metafile written as PDF drawn on a page of the size of its header's frame. The office suite opens a metafile
 * on an A4 page, centred, at the size it prefers or reduced to fit, while the reference import filter makes the page the
 * frame (`metafile-page-frame.ts`). The picture is therefore handed over as a drawing of that page that holds it as it is
 * (`metafile-frame-document.ts`). A file that is no metafile, or whose header declares no frame inside the bounds, goes to
 * the office suite as it is, which then answers for it as before.
 */
export function withMetafileFrame(run: OfficeSuiteRun): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    if (targetFormat !== 'pdf' || !METAFILE_FRAME_SOURCES.has(sourceFormat)) return run(input, sourceFormat, targetFormat, options, originalFilename);
    const format = sourceFormat as MetafileFormat;
    const page = readMetafilePage(leadingBytes(input, metafileLeadingBytes(format)), format);
    const bytes = page && legacyOfficeInput(input);
    if (!bytes || !page) return run(input, sourceFormat, targetFormat, options, originalFilename);
    options?.signal?.throwIfAborted();
    const drawing = await metafileFrameDocument(bytes, format, page);
    options?.signal?.throwIfAborted();
    const staged: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? drawing : { inputBuffer: drawing, outputPath: input.outputPath };
    return run(staged, FRAME_DRAWING_FORMAT, targetFormat, options, originalFilename);
  };
}

/** Whether the first page of a PDF that a run wrote, drawn by the `pdftoppm` given, has anything on it but paper. */
type PdfInkProbe = (pdf: WorkerConversionResult, pdftoppm: string, options: WorkerEngineOptions) => Promise<boolean>;

/** The size of an input in bytes, whether it is held in memory or in a file. */
function inputSize(input: Buffer | WorkerVfsPayload): number {
  if (Buffer.isBuffer(input)) return input.length;
  if (input.inputBuffer) return input.inputBuffer.length;
  return input.inputPath === undefined ? 0 : fs.statSync(input.inputPath).size;
}

/**
 * `run`, with a metafile written as PDF refused when the page it drew holds no ink. The office suite loads an EMF or WMF whose
 * header is valid and whose records are not records (or draw nothing) without a failure and writes a blank page, which the
 * reference import filter does not do: Inkscape 1.4 stops at the first record that is not a record (`emf-inout.cpp`
 * `myEnhMetaFileProc` lines 1680 to 1693 set `file_status` to 0, `Emf::open` lines 3588 to 3597 then opens no document; the same
 * in `wmf-inout.cpp` lines 1703 to 1718 and 3167 to 3174) and writes no PDF. A file that is a header and its end record is not
 * junk: the reference opens it and writes an empty page, so it is handed on without a look (`isEmptyMetafile`). The page is looked
 * at where the PDF is made, so the page chain behind PNG, JPEG and the other targets is held to it as well. A metafile is one page;
 * a PDF with several pages is never judged by its first. `discardOutput` removes a PDF that is not handed on, and a worker without
 * `pdftoppm` (what `resolvePdftoppm` finds) answers an unavailable engine rather than hand out a PDF it could not look at.
 */
export function withMetafileInk(
  run: OfficeSuiteRun,
  resolvePdftoppm: () => string | null,
  discardOutput: OfficeSuiteRouteDeps['discardOutput'],
  hasInk: PdfInkProbe = pdfFirstPageHasInk
): OfficeSuiteRun {
  return async (input, sourceFormat, targetFormat, options, originalFilename) => {
    const written = await run(input, sourceFormat, targetFormat, options, originalFilename);
    if (!written || targetFormat !== 'pdf' || !METAFILE_FRAME_SOURCES.has(sourceFormat)) return written;
    const format = sourceFormat as MetafileFormat;
    let drawn = false;
    try {
      if (isEmptyMetafile(leadingBytes(input, metafileLeadingBytes(format)), inputSize(input), format)) return written;
      const pdftoppm = resolvePdftoppm();
      if (!pdftoppm) throw new EngineUnavailableError('pdftoppm', 'pdftoppm binary is not installed or not in PATH');
      drawn = await hasInk(written, pdftoppm, options ?? {});
    } catch (err) {
      discardOutput(written.filePath, input, options ?? {});
      throw err;
    }
    if (drawn) return written;
    discardOutput(written.filePath, input, options ?? {});
    throw new ConversionFailedError(`The .${sourceFormat} file draws nothing: the office suite found no picture in it, so the PDF would be a blank page.`);
  };
}

/** The worker functions the routes below run on, passed in so this module does not import the orchestrator that uses it. */
export interface OfficeSuiteRouteDeps {
  /** One LibreOffice run: the source written as `target` (null when no output came). */
  writeWithOfficeSuite(input: Buffer | WorkerVfsPayload, src: string, target: string, options: WorkerEngineOptions, originalFilename: string): Promise<WorkerConversionResult | null>;
  /** The whole conversion of a file in memory, as the orchestrator runs it. */
  convert(input: Buffer | WorkerVfsPayload, src: string, target: string, options: WorkerEngineOptions, originalFilename: string): Promise<WorkerConversionResult>;
  /** Deletes an engine's temporary output unless it is the destination the request named. */
  discardOutput(filePath: string | undefined, input: Buffer | WorkerVfsPayload, options: WorkerEngineOptions): void;
}

/** A conversion request as the worker received it. */
export interface OfficeSuiteRequest {
  input: Buffer | WorkerVfsPayload;
  src: string;
  tgt: string;
  options: WorkerEngineOptions;
  originalFilename: string;
}

/**
 * A format only the office suite reads, converted to a target it does not write: LibreOffice writes the interchange file
 * (never to the requested output path), then the converter of that format writes the target, so the result is what the same
 * conversion of a native file of the interchange format gives. A missing office suite is an unavailable engine: there is
 * no in-process reader to fall back to.
 */
export async function convertThroughInterchange(deps: OfficeSuiteRouteDeps, request: OfficeSuiteRequest, interchange: string): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  const requestedOutput = Buffer.isBuffer(input) ? undefined : input.outputPath;
  const writesTarget = interchange === tgt;
  const source: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) || writesTarget ? input : { ...input, outputPath: undefined };
  const writerOptions = { ...(writesTarget ? options : { ...options, libreOfficeFilter: undefined, outputPath: undefined }), throwOnUnavailable: true } as WorkerEngineOptions;
  let written: WorkerConversionResult | null;
  try {
    written = await deps.writeWithOfficeSuite(source, src, interchange, writerOptions, originalFilename);
  } catch (err) {
    rethrowSandboxUnavailable(err);
    throw asUnreadableDocument(err, src);
  }
  if (!written) throw new EngineUnavailableError('soffice', `LibreOffice produced no .${interchange} file for the .${src} source`);
  // The suite writes the target itself (the text of a document): nothing is left for the in-process converter.
  if (writesTarget) return written;
  try {
    const next: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? written.buffer : { inputBuffer: written.buffer, outputPath: requestedOutput };
    const result = await deps.convert(next, interchange, tgt, { ...options, inProcessFallback: undefined }, originalFilename);
    if (interchange === PDF_INTERCHANGE && tgt === MARKDOWN_TARGET && result.buffer.toString('utf-8').trim() === '') {
      deps.discardOutput(result.filePath, input, options);
      const fallback = await presentationMarkdownFromSlideText(deps, request);
      if (fallback !== undefined) return fallback;
      throw new ConversionFailedError('The rendered pages hold no text, so there is nothing to write as Markdown.');
    }
    return result;
  } finally {
    deps.discardOutput(written.filePath, input, options);
  }
}

/**
 * The Markdown of a presentation whose rendered pages carry no text: the slide text the in-process presentation reader
 * extracts, written through the plain text converter (one `--- Slide N ---` marker for each slide, as the text export of
 * the same source). The rendered pages stay the primary route; this answers a deck the suite printed without a text layer
 * and gives a deck of blank slides a file with its slide markers instead of a refusal.
 */
async function presentationMarkdownFromSlideText(deps: OfficeSuiteRouteDeps, request: OfficeSuiteRequest): Promise<WorkerConversionResult | undefined> {
  const { input, src, options, originalFilename } = request;
  const requestedOutput = Buffer.isBuffer(input) ? undefined : input.outputPath;
  const source: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? input : { ...input, outputPath: undefined };
  let text: WorkerConversionResult;
  try {
    text = await deps.convert(source, src, 'txt', { ...options, outputPath: undefined, libreOfficeFilter: undefined, inProcessFallback: undefined } as WorkerEngineOptions, originalFilename);
  } catch {
    options.signal?.throwIfAborted();
    return undefined;
  }
  try {
    const next: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? text.buffer : { inputBuffer: text.buffer, outputPath: requestedOutput };
    const markdown = await deps.convert(next, 'txt', MARKDOWN_TARGET, { ...options, inProcessFallback: undefined }, originalFilename);
    if (markdown.buffer.toString('utf-8').trim() === '') {
      deps.discardOutput(markdown.filePath, input, options);
      return undefined;
    }
    return markdown;
  } finally {
    deps.discardOutput(text.filePath, input, options);
  }
}

/** Hangul sources: no office suite reads them, and the in-process converter writes their DOCX. */
const HANCOM_SOURCES: ReadonlySet<string> = new Set(['hwp', 'hwpx']);
/** Text and markup sources: the in-process converter writes their DOCX and their PDF, and no office suite reads them as such. */
const MARKUP_SOURCES: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml', 'md', 'txt', 'rst']);
const WORD_97_TARGET = 'doc';
const POWERPOINT_97_TARGET = 'ppt';
const PPTX_FORMAT = 'pptx';
const RTF_TARGET = 'rtf';
const DOCX_FORMAT = 'docx';
const PDF_FORMAT = 'pdf';
/** The page images of a document: one picture for each page of the PDF the converter writes of it. */
const PAGE_IMAGE_TARGETS: ReadonlySet<string> = new Set(['jpg', 'png']);
/** The sources whose pages the native PDF tools draw: the text and markup sources, and a delimited table, whose PDF the in-process engine writes. */
const PAGE_IMAGE_SOURCES: ReadonlySet<string> = new Set([...MARKUP_SOURCES, 'csv']);

/**
 * The drawings written as WMF or CGM from the page of their PDF (entries 466 and 468): the SVG a DXF is drawn as holds text and round line
 * caps that the metafile writers refuse, while Poppler's page of the drawing's PDF holds the text as outlines.
 */
const DRAWING_PAGE_SOURCES: ReadonlySet<string> = new Set(['dxf', 'dwg', 'dgn', 'dwf', 'dwfx', 'dws', 'dwt']);
const DRAWING_PAGE_TARGETS: ReadonlySet<string> = new Set(['wmf', 'cgm']);

/** Whether the pair is a text, markup or delimited source written as page images, or a drawing written as WMF or CGM (`convertMarkupPageImages`). */
export function isMarkupPageImagePair(src: string, tgt: string): boolean {
  return (PAGE_IMAGE_SOURCES.has(src) && PAGE_IMAGE_TARGETS.has(tgt)) || (DRAWING_PAGE_SOURCES.has(src) && DRAWING_PAGE_TARGETS.has(tgt));
}

/** The text file the office suite is handed as it is, and the targets it writes from it (`convertTextFileDirectly`). */
const PLAIN_TEXT_SOURCE = 'txt';
const TEXT_DIRECT_TARGETS: ReadonlySet<string> = new Set([WORD_97_TARGET, RTF_TARGET]);
/**
 * Plain text opened by the office suite as UTF-8 via the LibreOffice `--infilter` argument
 * (`Text (encoded):utf8`). A byte order mark that names UTF-16 is read by the filter itself.
 */
export const TEXT_IMPORT_FILTER = 'Text (encoded):utf8';
/**
 * Every plain text file written as `.doc` or `.rtf` goes directly to the office suite (`TEXT_IMPORT_FILTER`),
 * eliminating the 128 KiB typography/margin cliff of entry 306.
 */
export const TEXT_DIRECT_MIN_BYTES = 0;
/** Bytes of a text file read to refuse a binary one before the office suite opens it. */
const TEXT_HEAD_BYTES = 64 * 1024;
/** Bytes of a text file read at a time to tell UTF-8 from legacy text. */
const TEXT_SCAN_CHUNK_BYTES = 1024 * 1024;
const LEGACY_TEXT_DIR_PREFIX = 'easyconvert-text-utf8-';
const LEGACY_TEXT_FILE = 'source.txt';

/**
 * The format the in-process converter writes first for a target that only the office suite writes, or undefined when the pair has
 * no such bridge: a Word 97-2003 file from a Hangul document, a text, markup or PDF source (through its DOCX), RTF from a text or
 * markup source, and a PowerPoint 97-2003 file from a PDF (through its PPTX, one slide for each page).
 */
export function bridgeFormat(src: string, tgt: string): string | undefined {
  if (tgt === WORD_97_TARGET && (HANCOM_SOURCES.has(src) || MARKUP_SOURCES.has(src) || src === PDF_FORMAT)) return DOCX_FORMAT;
  if (tgt === RTF_TARGET && MARKUP_SOURCES.has(src)) return DOCX_FORMAT;
  if (tgt === POWERPOINT_97_TARGET && src === PDF_FORMAT) return PPTX_FORMAT;
  return undefined;
}

/**
 * A Hangul, text, Markdown, reStructuredText, HTML or PDF document written as `.doc`, a text or markup document written as `.rtf`, or a PDF
 * written as `.ppt`: the in-process converter writes the source as a DOCX (a PPTX for a presentation) (the document it reads, with its tables and pictures), and the office suite exports that
 * file with its `MS Word 97` or `Rich Text Format` filter, the way every Word document is written in a legacy format.
 * The converter's own `.doc` is a Rich Text stream under the `.doc` name, which no Word 97-2003 reader and no signature check takes
 * for a compound file. The DOCX never goes to the output path of the request, which only the export writes. An HTML page is read by the
 * converter and not by the suite, so that the pictures it names are fetched through the converter's guarded session. A plain text file of
 * `TEXT_DIRECT_MIN_BYTES` or more is the exception: the suite reads it as it is (`convertTextFileDirectly`).
 */
const WORD_97_MAX_ANCHORED_SHAPES = 200;

function effectiveBridgeDeadline(options: WorkerEngineOptions, startedAt: number): { deadlineAt?: number; budgetMs?: number } {
  const explicitDeadline = (options as JobDeadlined)[JOB_DEADLINE_AT];
  const hasDeadline = typeof explicitDeadline === 'number' && Number.isFinite(explicitDeadline);
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : undefined;
  const deadlineFromTimeout = timeoutMs !== undefined ? startedAt + timeoutMs : undefined;
  if (hasDeadline && deadlineFromTimeout !== undefined) {
    const deadlineAt = Math.min(explicitDeadline, deadlineFromTimeout);
    return { deadlineAt, budgetMs: Math.max(1, Math.min(timeoutMs!, deadlineAt - startedAt)) };
  }
  if (hasDeadline) {
    return { deadlineAt: explicitDeadline, budgetMs: Math.max(1, explicitDeadline - startedAt) };
  }
  if (deadlineFromTimeout !== undefined) {
    return { deadlineAt: deadlineFromTimeout, budgetMs: Math.max(1, timeoutMs!) };
  }
  return {};
}

export async function convertBridgedTarget(
  deps: OfficeSuiteRouteDeps,
  request: OfficeSuiteRequest,
  convertDirectly: () => Promise<WorkerConversionResult>
): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  const bridge = bridgeFormat(src, tgt);
  if (bridge === undefined) return convertDirectly();
  if (isLongPlainText(input, src, tgt)) return convertTextFileDirectly(deps, request);

  const startedAt = Date.now();
  const { deadlineAt, budgetMs } = effectiveBridgeDeadline(options, startedAt);
  options.signal?.throwIfAborted();
  if (deadlineAt !== undefined && deadlineAt - startedAt <= 0) {
    throw new CpuTaskTimeoutError(`.${src} to .${tgt} conversion`, budgetMs ?? 1);
  }

  const requestedOutput = Buffer.isBuffer(input) ? undefined : input.outputPath;
  const source: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? input : { ...input, outputPath: undefined };
  const bridgeOptions: WorkerEngineOptions = {
    ...options,
    ...(deadlineAt !== undefined ? { [JOB_DEADLINE_AT]: deadlineAt } : {}),
    libreOfficeFilter: undefined,
    inProcessFallback: undefined,
    ...(tgt === WORD_97_TARGET ? { [DOCX_MAX_ANCHORED_SHAPES]: WORD_97_MAX_ANCHORED_SHAPES } : {}),
    ...(tgt === POWERPOINT_97_TARGET ? { [PPTX_LEGACY_PPT_BRIDGE]: true } : {}),
  };
  const staged = await deps.convert(source, src, bridge, bridgeOptions, originalFilename);
  try {
    options.signal?.throwIfAborted();
    const remaining = deadlineAt === undefined ? undefined : remainingJobMs({ [JOB_DEADLINE_AT]: deadlineAt });
    if (remaining !== undefined && remaining <= 0) {
      throw new CpuTaskTimeoutError(`.${src} to .${tgt} conversion`, budgetMs ?? Math.max(1, Date.now() - startedAt));
    }
    const clampedTimeout =
      remaining !== undefined && (options.timeoutMs !== undefined || remaining < OFFICE_STAGE.maxMs)
        ? Math.max(1, options.timeoutMs !== undefined ? Math.min(options.timeoutMs, remaining) : remaining)
        : options.timeoutMs;
    const suiteOptions: WorkerEngineOptions = {
      ...options,
      ...(deadlineAt !== undefined ? { [JOB_DEADLINE_AT]: deadlineAt } : {}),
      ...(clampedTimeout !== undefined ? { timeoutMs: clampedTimeout } : {}),
      throwOnUnavailable: true,
    };
    const next: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? staged.buffer : { inputBuffer: staged.buffer, outputPath: requestedOutput };
    let written: WorkerConversionResult | null;
    try {
      written = await deps.writeWithOfficeSuite(next, bridge, tgt, suiteOptions, originalFilename);
    } catch (err) {
      rethrowSandboxUnavailable(err);
      throw err;
    }
    if (!written) throw new EngineUnavailableError('soffice', `LibreOffice produced no .${tgt} file for the .${src} source`);
    return written;
  } finally {
    deps.discardOutput(staged.filePath, input, options);
  }
}

/** Whether the pair is a plain text file of `TEXT_DIRECT_MIN_BYTES` or more written as Word 97-2003 or RTF. */
function isLongPlainText(input: Buffer | WorkerVfsPayload, src: string, tgt: string): boolean {
  return src === PLAIN_TEXT_SOURCE && TEXT_DIRECT_TARGETS.has(tgt) && inputSize(input) >= TEXT_DIRECT_MIN_BYTES;
}

/** Whether the text file is in a legacy encoding: the suite reads it as UTF-8 (`TEXT_IMPORT_FILTER`), so it is decoded first. */
function isLegacyTextInput(input: Buffer | WorkerVfsPayload): boolean {
  if (Buffer.isBuffer(input)) return isLegacyText(input);
  if (input.inputBuffer) return isLegacyText(input.inputBuffer);
  return input.inputPath !== undefined && isLegacyTextFile(input.inputPath, TEXT_SCAN_CHUNK_BYTES);
}

/**
 * The text file as the suite reads it: a text in a legacy encoding is decoded once, as the converter decodes it (`decodeTextInput`, with its
 * warning), and handed on as UTF-8, in memory or as a file of the job directory; any other text is handed on as it is.
 */
async function withUtf8TextSource<T>(input: Buffer | WorkerVfsPayload, run: (source: Buffer | WorkerVfsPayload) => Promise<T>): Promise<T> {
  if (!isLegacyTextInput(input)) return run(input);
  const utf8 = Buffer.from(decodeTextInput(readRawInputBuffer(input)), 'utf-8');
  if (Buffer.isBuffer(input) || input.inputBuffer) return run(Buffer.isBuffer(input) ? utf8 : { ...input, inputBuffer: utf8 });
  return withSandboxDir(LEGACY_TEXT_DIR_PREFIX, async (dir) => {
    const inputPath = path.join(dir, LEGACY_TEXT_FILE);
    fs.writeFileSync(inputPath, utf8);
    return run({ ...input, inputPath });
  });
}

/**
 * A long plain text file written as `.doc` or `.rtf` by the office suite alone: the suite reads the text file with its text filter
 * (`TEXT_IMPORT_FILTER`) and exports it, where the DOCX route would have the converter write the whole text as a package first. The
 * file is checked as the converter checks it (`assertTextSourceHead`: a binary container or a null byte is refused before the suite
 * sees it), the text is never held in this process, and the output path of the request is the suite's.
 */
async function convertTextFileDirectly(deps: OfficeSuiteRouteDeps, request: OfficeSuiteRequest): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  assertTextSourceHead(leadingBytes(input, TEXT_HEAD_BYTES), src);
  let written: WorkerConversionResult | null;
  try {
    written = await withUtf8TextSource(input, (source) =>
      deps.writeWithOfficeSuite(source, src, tgt, { ...options, officeImportFilter: TEXT_IMPORT_FILTER, throwOnUnavailable: true }, originalFilename)
    );
  } catch (err) {
    rethrowSandboxUnavailable(err);
    throw err;
  }
  if (!written) throw new EngineUnavailableError('soffice', `LibreOffice produced no .${tgt} file for the .${src} source`);
  return written;
}

/**
 * A text, Markdown, reStructuredText, HTML or CSV document written as page images, or a DXF or DWG drawing written as WMF or CGM: the PDF of the
 * source is written as that source converts to PDF, and the native PDF tools draw its pages, so that the pictures are the pages of the
 * PDF the same source converts to, one for each page and a ZIP of them for a document of several. The PDF never goes to the output path of the request and carries no page selection,
 * which belongs to the pictures. Without Poppler the answer is an unavailable engine.
 */
export async function convertMarkupPageImages(
  deps: OfficeSuiteRouteDeps,
  request: OfficeSuiteRequest,
  convertDirectly: () => Promise<WorkerConversionResult>
): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  if (!isMarkupPageImagePair(src, tgt)) return convertDirectly();
  const requestedOutput = Buffer.isBuffer(input) ? undefined : input.outputPath;
  const source: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? input : { ...input, outputPath: undefined };
  const pdfOptions = { ...options, libreOfficeFilter: undefined, outputPath: undefined, inProcessFallback: undefined, page: undefined, pages: undefined, multiPageOutput: undefined } as WorkerEngineOptions;
  const pdf = await deps.convert(source, src, PDF_FORMAT, pdfOptions, originalFilename);
  try {
    const next: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? pdf.buffer : { inputBuffer: pdf.buffer, outputPath: requestedOutput };
    return await deps.convert(next, PDF_FORMAT, tgt, { ...options, libreOfficeFilter: undefined, inProcessFallback: false }, originalFilename);
  } finally {
    deps.discardOutput(pdf.filePath, input, options);
  }
}

/** The one BIFF8 target and the OOXML workbook format its source is checked in before the office suite exports it. */
export const BIFF8_TARGET = 'xls';
const XLSX_FORMAT = 'xlsx';

/** Whether a source is an OOXML workbook (XLSX or one of its macro-enabled and template variants), whose cells are read as they are. */
function isOoxmlWorkbook(src: string): boolean {
  return src === XLSX_FORMAT || OOXML_VARIANT_FAMILY[src] === XLSX_FORMAT;
}

/**
 * The bytes of a source workbook, for the check against the BIFF8 sheet. A file larger than the check reads is refused (413): passing
 * it on unchecked would let the export cut it.
 */
function workbookBytes(input: Buffer | WorkerVfsPayload): Buffer {
  const bytes = legacyOfficeInput(input);
  if (bytes === undefined) {
    throw new SheetLimitError(`The workbook is larger than the ${CFBF_MAX_FILE_BYTES} bytes the check against the .xls sheet bounds reads, so it is not exported.`);
  }
  return bytes;
}

/**
 * An XLSX workbook checked against the BIFF8 sheet (65,536 rows, 256 columns, `assertWorkbookFitsXls`) and exported by the office
 * suite's `MS Excel 97` filter. The workbook never goes to the output path of the request, which only this export writes.
 */
async function exportCheckedWorkbook(deps: OfficeSuiteRouteDeps, request: OfficeSuiteRequest, workbook: Buffer): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  await assertWorkbookFitsXls(workbook);
  const next: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? workbook : { inputBuffer: workbook, outputPath: input.outputPath };
  let written: WorkerConversionResult | null;
  try {
    written = await deps.writeWithOfficeSuite(next, XLSX_FORMAT, tgt, { ...options, throwOnUnavailable: true }, originalFilename);
  } catch (err) {
    rethrowSandboxUnavailable(err);
    throw err;
  }
  if (!written) throw new EngineUnavailableError('soffice', `LibreOffice produced no .${tgt} file for the .${src} source`);
  return written;
}

/**
 * A source the office suite reads but whose cells are not read in process (ODS, Numbers): the suite writes it as an XLSX workbook
 * first, which holds what the suite loaded, and that workbook is checked and exported.
 */
async function exportThroughSuiteWorkbook(deps: OfficeSuiteRouteDeps, request: OfficeSuiteRequest): Promise<WorkerConversionResult> {
  const { input, src, options, originalFilename } = request;
  const source: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? input : { ...input, outputPath: undefined };
  let workbook: WorkerConversionResult | null;
  try {
    // The filter names the final .xls export, not this XLSX pass, which would write BIFF8 bytes where the workbook check reads XLSX.
    workbook = await deps.writeWithOfficeSuite(source, src, XLSX_FORMAT, { ...options, libreOfficeFilter: undefined, outputPath: undefined, throwOnUnavailable: true } as WorkerEngineOptions, originalFilename);
  } catch (err) {
    rethrowSandboxUnavailable(err);
    throw asUnreadableDocument(err, src);
  }
  if (!workbook) throw new EngineUnavailableError('soffice', `LibreOffice produced no .${XLSX_FORMAT} file for the .${src} source`);
  try {
    return await exportCheckedWorkbook(deps, request, workbook.buffer);
  } finally {
    deps.discardOutput(workbook.filePath, input, options);
  }
}

/**
 * The conversion of a request that targets `.xls`. Every source reaches the office suite's export as an XLSX workbook checked against
 * the BIFF8 sheet, so that nothing is cut: a table the in-process engine reads (CSV, TSV, JSON, Parquet, Kingsoft) is written by
 * the engine's own writer, stored, an OOXML workbook is checked as it is and converted by `convertDirectly`, and any other source the suite reads goes
 * through the XLSX workbook the suite writes of it. A request for any other target is `convertDirectly` alone.
 */
export async function convertXlsTarget(
  deps: OfficeSuiteRouteDeps,
  request: OfficeSuiteRequest,
  convertDirectly: () => Promise<WorkerConversionResult>
): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  if (tgt !== BIFF8_TARGET) return convertDirectly();
  if (!officeSuiteReadsInputAndWrites(src, tgt, input)) {
    return exportCheckedWorkbook(deps, request, await writeTransientWorkbook(readRawInputBuffer(input), src, options));
  }
  if (!isOoxmlWorkbook(src)) return exportThroughSuiteWorkbook(deps, request);
  await assertWorkbookFitsXls(workbookBytes(input));
  return convertDirectly();
}

/** The signature every OLE2 compound file starts with (MS-CFB section 2.2): the container of Word, Excel and PowerPoint 97-2003 files. */
const OLE2_SIGNATURE: readonly number[] = CFBF_MAGIC;
/** The start of a Word 5.0 for Macintosh file (a Word binary that is no compound file), which the office suite reads and the in-process reader refuses. */
const LEGACY_BINARY_SIGNATURES: ReadonlyArray<readonly number[]> = [OLE2_SIGNATURE, ...PRE_OLE2_WORD_SIGNATURES];
const LONGEST_SIGNATURE_BYTES = Math.max(CGM_ENCODING_PROBE_BYTES, ...LEGACY_BINARY_SIGNATURES.map((signature) => signature.length));

/** The first `count` bytes of the input (the longest signature by default), read without loading the file when it is not in memory. */
function leadingBytes(input: Buffer | WorkerVfsPayload, count = LONGEST_SIGNATURE_BYTES): Buffer {
  if (Buffer.isBuffer(input)) return input.subarray(0, count);
  if (input.inputBuffer) return input.inputBuffer.subarray(0, count);
  if (input.inputPath === undefined) return Buffer.alloc(0);
  const descriptor = fs.openSync(input.inputPath, 'r');
  try {
    const head = Buffer.alloc(Math.min(count, fs.fstatSync(descriptor).size));
    return head.subarray(0, fs.readSync(descriptor, head, 0, head.length, 0));
  } finally {
    fs.closeSync(descriptor);
  }
}

/** The targets the office suite writes from an HWP 3.x file in the one pass that opens it; every other target is written from its DOCX. */
const HWP3_DIRECT_TARGETS: ReadonlySet<string> = new Set(['docx', 'doc', 'odt', 'rtf', 'pdf', 'txt']);
const HWP3_INTERCHANGE = 'docx';
const HWP3_TEXT_INTERCHANGE = 'txt';

/**
 * Whether the input is an HWP 3.x document. The in-process reader reads the compound files of HWP 5.0 only; the office suite has an import
 * filter for the older format, so such a file is written as a DOCX by the suite and converted from that (`convertThroughInterchange`).
 */
function isHwp3Input(src: string, input: Buffer | WorkerVfsPayload): boolean {
  return src === 'hwp' && leadingBytes(input, HWP3_SIGNATURE.length).toString('latin1') === HWP3_SIGNATURE;
}

/**
 * The format the office suite writes from an HWP 3.x file for `tgt`: the target itself when the suite writes it, the plain text the in-process
 * converter writes XPS and the Hangul formats from, else the DOCX it reads. Undefined for a target that packs the file as it is.
 */
function hwp3Interchange(tgt: string): string | undefined {
  if (ARCHIVE_TARGET_FORMATS.has(tgt)) return undefined;
  if (HWP3_DIRECT_TARGETS.has(tgt)) return tgt;
  return TEXT_ONLY_TARGETS.has(tgt) ? HWP3_TEXT_INTERCHANGE : HWP3_INTERCHANGE;
}

const LOTUS_SOURCES: ReadonlySet<string> = new Set(['wk1', 'wks']);
const LOTUS_RELEASE3_INTERCHANGE = 'xlsx';

/**
 * Whether the input is a Lotus 1-2-3 file of release 3 or later (`.wk3`, `.wk4`, `.123`) declared as a Lotus source. The in-process reader reads
 * the cell records of release 1 and 2 only; the office suite reads the later ones (LibreOffice Calc, through libwps).
 */
function isLotusRelease3Input(src: string, input: Buffer | WorkerVfsPayload): boolean {
  return LOTUS_SOURCES.has(src) && isLotusRelease3Bof(leadingBytes(input));
}

/**
 * `interchangeNeeded` of a request, which sends an HWP 3.x file through the office suite for every target that is not a packing of the file,
 * and a Lotus release 3 or later workbook through the XLSX the suite writes for every target it does not write itself.
 */
export function interchangeFor(request: OfficeSuiteRequest, madeWithoutInterchange: boolean): string | undefined {
  if (isHwp3Input(request.src, request.input)) return hwp3Interchange(request.tgt);
  if (isLotusRelease3Input(request.src, request.input)) {
    return madeWithoutInterchange || officeSuiteWritesTarget(request.src, request.tgt) ? undefined : LOTUS_RELEASE3_INTERCHANGE;
  }
  return interchangeNeeded(request.src, request.tgt, madeWithoutInterchange);
}

/** Whether the office suite reads this input: every source of its table, but not a clear-text CGM, which the in-process parser reads. */
export function officeSuiteReadsInput(src: string, input: Buffer | WorkerVfsPayload): boolean {
  return OFFICE_NATIVE_SOURCES.has(src) && (!isOfficeSuiteOnlySource(src) || officeSuiteReadsBytes(src, leadingBytes(input)));
}

/** Whether the office suite reads this input and writes `tgt` in the one pass that opens it. */
export function officeSuiteReadsInputAndWrites(src: string, tgt: string, input: Buffer | WorkerVfsPayload): boolean {
  return officeSuiteReadsInput(src, input) && officeSuiteWritesTarget(src, tgt);
}

/** The in-process reader's refusal of an encrypted workbook, which the office suite may still read: it decrypts one that uses the default password of the format. */
function isEncryptedWorkbookRefusal(src: string, refusal: unknown): boolean {
  return refusal instanceof EncryptedOfficeDocumentError && !(refusal instanceof SuiteEncryptedDocumentError) && officeReadingFormat(src) === 'xls';
}

/** How many wrappers deep `isDestroyedStructure` looks for the parser's error; a reader adds one, so a few more than that is generous and a loop of causes ends. */
const MAX_CAUSE_DEPTH = 8;

/**
 * The refusal, or an error it wraps (its `cause`), is a compound file whose table of contents is destroyed. That is no damage the
 * office suite repairs: for the real workbooks whose directory runs past the file it wrote their bytes as text. Both shapes reach
 * this gate because the readers differ: the Excel and HWP readers call `parseCfbf` themselves, so their refusal is the bare
 * `CompoundFileStructureError`, while the Word, PowerPoint and Outlook readers open the file with `readCfbContainer`, which wraps it in
 * a `LegacyOfficeFormatError` that names the document and keeps the parser's error as the `cause`.
 */
function isDestroyedStructure(refusal: unknown): boolean {
  let error = refusal;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && error instanceof Error; depth++) {
    if (error instanceof CompoundFileStructureError) return true;
    error = error.cause;
  }
  return false;
}

/**
 * A legacy binary Office document (Word, Excel, PowerPoint, and their templates and slide shows) that the strict in-process
 * reader refuses as malformed, or a workbook it refuses as encrypted, is read by the office suite instead, which reads damaged files the way the application that
 * wrote them does. Only a file that starts like a legacy binary document is handed over: the office suite also loads the
 * HTML, RTF and text that real files carry under these extensions, and those bodies go through the staged HTML path (with its
 * image fetch guard) or the reader of their own format, never straight to the suite. When the office suite cannot read the
 * document either, the reader's own refusal stands (undefined here).
 */
export async function retryRefusedLegacyDocument(deps: OfficeSuiteRouteDeps, request: OfficeSuiteRequest, refusal: unknown): Promise<WorkerConversionResult | undefined> {
  const interchange = legacyReaderRetryInterchange(request.src, request.tgt);
  const readerRefusal = refusal instanceof LegacyOfficeFormatError || refusal instanceof CorruptStreamError || isEncryptedWorkbookRefusal(request.src, refusal);
  const refused = readerRefusal && !isDestroyedStructure(refusal);
  if (interchange === undefined || !refused || request.options.signal?.aborted) return undefined;
  const head = leadingBytes(request.input);
  if (!LEGACY_BINARY_SIGNATURES.some((signature) => startsWithBytes(head, signature)) && !isBiffStream(head)) return undefined;
  try {
    const retried = await convertThroughInterchange(deps, request, interchange);
    return { ...retried, fallbackChain: [...(retried.fallbackChain ?? []), `in-process reader refused the document: ${(refusal as Error).message}`] };
  } catch (retryError) {
    if (request.options.signal?.aborted) throw retryError;
    // For an encrypted workbook the suite's run is the only way to read it: a failure that is not the suite's verdict on the file
    // (an unavailable engine, a time or memory limit) is answered as itself, so it stays retryable, never as a lasting "encrypted".
    if (isEncryptedWorkbookRefusal(request.src, refusal) && !(retryError instanceof EncryptedOfficeDocumentError)) throw retryError;
    return undefined;
  }
}
