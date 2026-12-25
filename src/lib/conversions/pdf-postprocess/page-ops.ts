import fs from 'node:fs';
import path from 'node:path';
import {
  InvalidPageRangeError,
  PdfPostprocessError,
  UnsupportedOptionError,
  type PdfReorderOptions,
  type PdfRotateOptions,
  type PdfRotation,
  type PdfRotationDegrees,
  type PdfSplitOptions,
} from '../../types';
import { SandboxedBufferLimitError } from '../../security/process-sandbox';
import { createZipArchive } from '../archive';
import { assertPdfHeader } from '../pdf-text-document';
import { openPdfForEditing, type PdfAccess, type PdfEditOperation } from '../pdf-access';
import { readSandboxOutput } from '../../security/sandbox-output';
import { sanitizeLeafStem, validatePageRangeSyntax } from '../page-range';
import { withMendedPageTree } from './mend-page-tree';
import { QPDF_COMPACT_OUTPUT_ARGS, runQpdf, runQpdfToBuffer, withQpdfDocument, withQpdfWorkspace, type QpdfWorkspace } from './qpdf-run';

/**
 * Structural PDF operations, each one qpdf run on the document (qpdf copies pages as objects, so bookmarks, links,
 * forms and tagged structure of the kept pages survive; nothing is rendered or re-encoded): split, extract, delete,
 * reorder and rotate.
 *
 * A page specification is the grammar of the `pages` option: `3`, `2-5`, `4-` (to the last page), `-3` (the first
 * three), comma separated. Every operation goes through the same gate as every other PDF edit (see pdf-access): an
 * encrypted input is refused or decrypted first, and the result is written without encryption.
 */

/** Most digits of a page number; a longer number is no page of any document. */
const MAX_PAGE_DIGITS = 9;
/** Most parts one split may produce (the extractor of the ZIP the parts come back in refuses more entries than this). */
export const MAX_SPLIT_PARTS = 1000;
/** Parts written at the same time when a split runs one qpdf per range. */
const SPLIT_CONCURRENCY = 4;
const SPLIT_PART_PREFIX = 'part';
const SPLIT_OUTPUT_TEMPLATE = `${SPLIT_PART_PREFIX}-%d.pdf`;
/** Parts are stored in the ZIP, not deflated: a PDF is already compressed. */
const ZIP_STORE_LEVEL = 0;
const MIN_PART_DIGITS = 3;

/** The parts of one split may total this much, or this multiple of the input if that is more: every part repeats the resources its pages share. */
const SPLIT_MIN_OUTPUT_BYTES = 256 * 1024 * 1024;
const SPLIT_OUTPUT_SIZE_FACTOR = 8;
const SPLIT_WATCH_INTERVAL_MS = 50;
/**
 * From this size on, the pages of a document are counted before it is cut into runs of N, so that a split into too many
 * parts is refused before qpdf writes any. A smaller file costs less than a count run, and the watcher that guards the
 * output stops a split that still passes the limit.
 */
const PAGE_COUNT_CHECK_MIN_BYTES = 256 * 1024;
const PAGE_COUNT_PATTERN = /^\d+$/;

const ROTATIONS: ReadonlySet<number> = new Set([90, 180, 270]);

function assertPageSpec(spec: unknown, name: string): string {
  if (typeof spec !== 'string' || spec.trim() === '') {
    throw new InvalidPageRangeError(`Option "${name}" must be a page specification such as "1-3,5".`);
  }
  validatePageRangeSyntax(spec, `Option "${name}"`);
  return spec;
}

function pageNumberOf(text: string): string {
  if (text.length > MAX_PAGE_DIGITS) {
    throw new InvalidPageRangeError(`Page number ${text} is no page of any document.`);
  }
  return String(Number.parseInt(text, 10));
}

/** One range token of the page grammar in qpdf's: `N`, `N-M`, `N-` becomes `N-z`, `-M` becomes `1-M`. */
function qpdfRangeOf(token: string): string {
  const [start, end] = token.split('-');
  if (!token.includes('-')) return pageNumberOf(token);
  if (start === '') return `1-${pageNumberOf(end)}`;
  if (end === '') return `${pageNumberOf(start)}-z`;
  return `${pageNumberOf(start)}-${pageNumberOf(end)}`;
}

/** The tokens of a validated page specification, trimmed. */
function tokensOf(spec: string): string[] {
  return spec.split(',').map((token) => token.trim());
}

/** A validated page specification as one qpdf page range (`1-3,5,7-z`). */
function toQpdfRange(spec: string, name: string): string {
  return tokensOf(assertPageSpec(spec, name)).map(qpdfRangeOf).join(',');
}

async function editablePdf(pdf: Buffer, operation: PdfEditOperation, access: PdfAccess): Promise<Buffer> {
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  return openPdfForEditing(pdf, operation, access);
}

function pagesSelection(range: string): string[] {
  return ['--pages', '.', range, '--'];
}

/**
 * The pages of `spec`, in the order the specification lists them. A page listed twice appears twice.
 * @throws InvalidPageRangeError for an invalid specification or a page the document does not have.
 */
export async function extractPdfPages(pdf: Buffer, spec: string, access: PdfAccess = {}): Promise<Buffer> {
  const range = toQpdfRange(spec, 'pages');
  const plain = await editablePdf(pdf, 'extract', access);
  return withMendedPageTree(plain, (pdf) =>
    withQpdfDocument(pdf, (workspace) =>
      runQpdfToBuffer(workspace, {
        args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, ...pagesSelection(range), output],
        action: 'Extracting the pages',
        signal: access.signal,
      })
    )
  );
}

interface PageToken {
  start: number;
  /** Infinity for an open range (`4-`), which runs to the last page. */
  end: number;
}

function pageTokenOf(token: string): PageToken {
  if (!token.includes('-')) {
    const page = Number.parseInt(pageNumberOf(token), 10);
    return { start: page, end: page };
  }
  const [start, end] = token.split('-');
  return {
    start: start === '' ? 1 : Number.parseInt(pageNumberOf(start), 10),
    end: end === '' ? Number.POSITIVE_INFINITY : Number.parseInt(pageNumberOf(end), 10),
  };
}

/** Whether the ranges of `tokens` together cover pages 1 to `pages`. */
function coversEveryPage(tokens: readonly string[], pages: number): boolean {
  let covered = 0;
  for (const range of tokens.map(pageTokenOf).sort((a, b) => a.start - b.start)) {
    if (range.start > covered + 1) return false;
    covered = Math.max(covered, range.end);
  }
  return covered >= pages;
}

/** The number of pages qpdf counts in the document. */
async function pageCountOf(workspace: QpdfWorkspace, action: string, signal?: AbortSignal): Promise<number> {
  const { stdout } = await runQpdf(workspace, { args: ['--show-npages', workspace.inputPath], action, signal });
  const text = stdout.toString('utf8').trim();
  if (!PAGE_COUNT_PATTERN.test(text)) throw new PdfPostprocessError(`${action} failed: qpdf did not report a page count.`);
  return Number.parseInt(text, 10);
}

/**
 * The document without the pages of `spec`.
 *
 * qpdf takes the pages out of the document itself (`--pages .`), as it does for the other page operations: the catalog
 * and the form keep what belongs to the pages that stay, and the form fields and objects of the deleted pages go with
 * them. (A selection written through `--split-pages` copies the pages into a new document instead, which drops the
 * catalog entries of the document and copies a damaged form again for every field.) qpdf writes a document without
 * pages when the selection is empty, so a specification that could name every page is refused before its result is
 * used: the page count is read beside the run. Only a specification that names page 1 can do that. One that leaves it
 * leaves a page, whatever the length of the document, and is not counted.
 *
 * @throws InvalidPageRangeError for an invalid specification or a page the document does not have.
 * @throws PdfPostprocessError when the specification names every page: a PDF with no page is no result.
 */
export async function deletePdfPages(pdf: Buffer, spec: string, access: PdfAccess = {}): Promise<Buffer> {
  const tokens = tokensOf(assertPageSpec(spec, 'pages'));
  const selection = pagesSelection(['1-z', ...tokens.map((token) => `x${qpdfRangeOf(token)}`)].join(','));
  const plain = await editablePdf(pdf, 'delete', access);
  return withMendedPageTree(plain, (pdf) => deleteSelection(pdf, tokens, selection, access.signal));
}

/** Whether a range of `tokens` includes page 1, the one page every document that has a page has. */
function namesFirstPage(tokens: readonly string[]): boolean {
  return tokens.map(pageTokenOf).some((range) => Math.min(range.start, range.end) <= 1);
}

async function deleteSelection(
  pdf: Buffer,
  tokens: readonly string[],
  selection: readonly string[],
  signal?: AbortSignal
): Promise<Buffer> {
  return withQpdfDocument(pdf, async (workspace) => {
    const action = 'Deleting the pages';
    if (!namesFirstPage(tokens)) {
      return runQpdfToBuffer(workspace, {
        args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, ...selection, output],
        action,
        signal,
      });
    }
    // Whichever run fails stops the other, which would otherwise read a file the failed job removes, for up to the run limit.
    const stop = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
    const stopOnFailure = <T>(run: Promise<T>): Promise<T> =>
      run.catch((error: unknown) => {
        stop.abort();
        throw error;
      });
    const [result, pages] = await Promise.all([
      stopOnFailure(
        runQpdfToBuffer(workspace, {
          args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, ...selection, output],
          action,
          signal: combinedSignal,
        })
      ),
      stopOnFailure(pageCountOf(workspace, action, combinedSignal)),
    ]);
    if (coversEveryPage(tokens, pages)) {
      throw new PdfPostprocessError('Deleting the pages failed: the specification names every page, and a PDF needs at least one.');
    }
    return result;
  });
}

/** A page two listed tokens both name is listed twice, which is a copy of the page and no reordering. */
function assertNoRepeatedPage(tokens: readonly string[]): void {
  const listed = tokens.map(pageTokenOf);
  for (const [index, token] of listed.entries()) {
    const clash = listed.slice(index + 1).find((other) => token.start <= other.end && other.start <= token.end);
    if (clash) {
      throw new InvalidPageRangeError(`The page order lists page ${Math.max(token.start, clash.start)} twice.`);
    }
  }
}

/**
 * The document with the pages of `options.order` first, in the order written, and every page it does not list after
 * them in their original order: no page is lost by a reordering. A full order (every page once) is the usual request.
 * @throws InvalidPageRangeError when a page is listed twice or is not in the document.
 */
export async function reorderPdfPages(pdf: Buffer, options: PdfReorderOptions, access: PdfAccess = {}): Promise<Buffer> {
  const spec = assertPageSpec(options?.order, 'reorder.order');
  const tokens = tokensOf(spec);
  assertNoRepeatedPage(tokens);
  const qpdfTokens = tokens.map(qpdfRangeOf);
  // qpdf's `x` takes the pages it names out of the range group before it: the rest of the document, minus what was listed.
  const range = [...qpdfTokens, '1-z', ...qpdfTokens.map((token) => `x${token}`)].join(',');
  const plain = await editablePdf(pdf, 'reorder', access);
  return withMendedPageTree(plain, (pdf) =>
    withQpdfDocument(pdf, (workspace) =>
      runQpdfToBuffer(workspace, {
        args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, ...pagesSelection(range), output],
        action: 'Reordering the pages',
        signal: access.signal,
      })
    )
  );
}

function normalizedRotation(value: unknown): PdfRotationDegrees {
  const degrees = typeof value === 'string' && /^\+?\d+$/.test(value.trim()) ? Number.parseInt(value, 10) : value;
  if (typeof degrees !== 'number' || !ROTATIONS.has(degrees)) {
    throw new UnsupportedOptionError('The rotation must be 90, 180 or 270 degrees clockwise.');
  }
  return degrees as PdfRotationDegrees;
}

/** The rotations a request names: one `rotation` with optional `pages`, or a list of them, never both. */
function rotationGroups(options: PdfRotateOptions): PdfRotation[] {
  const listed = options?.rotations;
  if (listed !== undefined) {
    if (options.rotation !== undefined || options.pages !== undefined) {
      throw new UnsupportedOptionError('Give either "rotation" with optional "pages", or "rotations", not both.');
    }
    if (!Array.isArray(listed) || listed.length === 0) {
      throw new UnsupportedOptionError('"rotations" must be a non-empty list of { pages, rotation }.');
    }
    return listed;
  }
  if (options?.rotation === undefined) {
    throw new UnsupportedOptionError('Rotating needs "rotation" (90, 180 or 270) or a list of "rotations".');
  }
  return [{ rotation: options.rotation, pages: options.pages }];
}

const FULL_TURN_DEGREES = 360;

interface RotationInterval {
  start: number;
  end: number;
  degrees: number;
}

/** The page intervals of a group (every page when it names none); an open range ends at Infinity. */
function intervalsOf(group: PdfRotation): RotationInterval[] {
  const degrees = normalizedRotation(group.rotation);
  if (group.pages === undefined) return [{ start: 1, end: Number.POSITIVE_INFINITY, degrees }];
  return tokensOf(assertPageSpec(group.pages, 'rotate.pages')).map((token) => ({ ...pageTokenOf(token), degrees }));
}

/**
 * One `--rotate` per run of pages that turn by the same angle. qpdf keeps one rotation per range written, so groups
 * that name the same range (or overlap) would replace each other; the angles are therefore summed page by page, over
 * the stretches between the starts and ends of all groups, and each stretch is written once. Pages that add up to a
 * whole turn are left out. Tokens of one `pages` value that overlap (`1-3,2`) add their angles too: `qpdf --rotate` turns a page once for
 * every token that names it (`QPDFJob::handleRotations` over the list `QUtil::parse_numrange` returns, qpdf 4eba958), and so does this.
 */
function rotationArgsOf(groups: readonly PdfRotation[]): string[] {
  // A sweep over the starts and ends of the groups: the angle in force changes only where a group starts or ends.
  const changes = new Map<number, number>();
  const change = (page: number, degrees: number) => changes.set(page, (changes.get(page) ?? 0) + degrees);
  for (const interval of groups.flatMap(intervalsOf)) {
    change(interval.start, interval.degrees);
    if (Number.isFinite(interval.end)) change(interval.end + 1, -interval.degrees);
  }
  const bounds = [...changes.keys()].sort((a, b) => a - b);
  const runs: RotationInterval[] = [];
  let sum = 0;
  for (const [index, start] of bounds.entries()) {
    sum += changes.get(start) ?? 0;
    const end = index + 1 < bounds.length ? bounds[index + 1] - 1 : Number.POSITIVE_INFINITY;
    const degrees = sum % FULL_TURN_DEGREES;
    if (degrees === 0) continue;
    const last = runs.at(-1);
    if (last && last.degrees === degrees && last.end + 1 === start) last.end = end;
    else runs.push({ start, end, degrees });
  }
  return runs.map((run) => `--rotate=+${run.degrees}:${run.start}-${Number.isFinite(run.end) ? run.end : 'z'}`);
}

/**
 * Turns pages clockwise. `rotation` applies to `pages` (every page when omitted); `rotations` turns several groups of
 * pages by different amounts, and a page in two groups turns by both.
 * @throws UnsupportedOptionError for a rotation other than 90, 180 and 270.
 * @throws InvalidPageRangeError for an invalid specification or a page the document does not have.
 */
export async function rotatePdfPages(pdf: Buffer, options: PdfRotateOptions, access: PdfAccess = {}, signal?: AbortSignal): Promise<Buffer> {
  const args = rotationArgsOf(rotationGroups(options));
  const effectiveSignal = signal && access.signal ? AbortSignal.any([signal, access.signal]) : (signal ?? access.signal);
  const plain = await editablePdf(pdf, 'rotate', access);
  return withMendedPageTree(plain, (pdf) =>
    withQpdfDocument(pdf, (workspace) =>
      runQpdfToBuffer(workspace, { args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, ...args, workspace.inputPath, output], action: 'Rotating the pages', signal: effectiveSignal })
    )
  );
}

/** The parts of a split by `ranges`: the range written for each part. */
function splitRangesOf(options: PdfSplitOptions): string[] {
  const ranges = tokensOf(assertPageSpec(options.ranges, 'split.ranges'));
  if (ranges.length > MAX_SPLIT_PARTS) {
    throw new UnsupportedOptionError(`A split writes at most ${MAX_SPLIT_PARTS} parts; "split.ranges" lists ${ranges.length}.`);
  }
  return ranges;
}

function splitEvery(options: PdfSplitOptions): number {
  const every = options.everyNPages;
  if (typeof every !== 'number' || !Number.isInteger(every) || every < 1) {
    throw new UnsupportedOptionError('"split.everyNPages" must be a whole number of pages, at least 1.');
  }
  return every;
}

/** Entry name of part `index` (from 1) of `count` parts: `<name>-part001.pdf`, padded to the width of the last. */
function partName(baseName: string, index: number, count: number): string {
  const width = Math.max(MIN_PART_DIGITS, String(count).length);
  return `${sanitizeLeafStem(baseName, 'document')}-part${String(index).padStart(width, '0')}.pdf`;
}

function partNumberOf(name: string): number {
  const digits = /^part-(\d+)/.exec(name)?.[1];
  return digits === undefined ? Number.NaN : Number.parseInt(digits, 10);
}

function tooManyParts(detail: string): UnsupportedOptionError {
  return new UnsupportedOptionError(`A split writes at most ${MAX_SPLIT_PARTS} parts; ${detail}.`);
}

/** Number and size of the parts in `dir`. */
function partsIn(dir: string): { count: number; bytes: number } {
  const names = fs.readdirSync(dir).filter((name) => name.startsWith(SPLIT_PART_PREFIX));
  return { count: names.length, bytes: names.reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0) };
}

/** Runs `run` and aborts it when the parts it writes into `dir` pass `budget` bytes together or MAX_SPLIT_PARTS in number. */
async function withDirectoryBudget(dir: string, budget: number, run: (signal: AbortSignal) => Promise<unknown>, outer?: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const watch = setInterval(() => {
    try {
      const parts = partsIn(dir);
      if (parts.count > MAX_SPLIT_PARTS) controller.abort(tooManyParts(`it has passed ${MAX_SPLIT_PARTS}`));
      else if (parts.bytes > budget) controller.abort(new SandboxedBufferLimitError(budget, 'file-size'));
    } catch {
      // A part that vanishes between listing and measuring is not an overrun.
    }
  }, SPLIT_WATCH_INTERVAL_MS);
  try {
    await run(outer ? AbortSignal.any([controller.signal, outer]) : controller.signal);
  } finally {
    clearInterval(watch);
  }
}

async function splitFiles(workspace: QpdfWorkspace, options: PdfSplitOptions, budget: number, inputBytes: number, signal?: AbortSignal): Promise<Buffer[]> {
  const action = 'Splitting the PDF';
  if (options.ranges !== undefined) {
    if (options.everyNPages !== undefined) {
      throw new UnsupportedOptionError('Give either "split.ranges" or "split.everyNPages", not both.');
    }
    const ranges = splitRangesOf(options).map(qpdfRangeOf);
    const parts: Buffer[] = [];
    let total = 0;
    for (let from = 0; from < ranges.length; from += SPLIT_CONCURRENCY) {
      // Batches run one after another so that no more than SPLIT_CONCURRENCY qpdf processes run at once.
      const batch = await Promise.all( // NOSONAR S9382 sequential
        ranges
          .slice(from, from + SPLIT_CONCURRENCY)
          .map((range) => runQpdfToBuffer(workspace, { args: (output) => [...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, ...pagesSelection(range), output], action, signal }))
      );
      for (const part of batch) total += part.length;
      if (total > budget) throw new PdfPostprocessError(`${action} failed: the parts exceed the allowed size; split into fewer pages.`);
      parts.push(...batch);
    }
    return parts;
  }
  const every = options.everyNPages === undefined ? 1 : splitEvery(options);
  // The page count runs beside the cut: a count that finds too many parts stops the cut, which has written a few parts at most by then.
  const stop = new AbortController();
  const stopped = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  const cut = withDirectoryBudget(
    workspace.dir,
    budget,
    (watched) => runQpdf(workspace, { args: [...QPDF_COMPACT_OUTPUT_ARGS, `--split-pages=${every}`, workspace.inputPath, SPLIT_OUTPUT_TEMPLATE], action, signal: watched }),
    stopped
  );
  // A cut that fails while the count is under way is reported after it, not as an unhandled rejection.
  const cutEnded = cut.then(() => undefined, () => undefined);
  try {
    if (inputBytes >= PAGE_COUNT_CHECK_MIN_BYTES) {
      const pages = await pageCountOf(workspace, action, stopped);
      const parts = Math.ceil(pages / every);
      if (parts > MAX_SPLIT_PARTS) throw tooManyParts(`${pages} pages in parts of ${every} would write ${parts} parts`);
    }
    await cut;
  } catch (error) {
    stop.abort();
    // The cut ends before the workspace is removed under it; the refusal that stopped it is the one reported.
    await cutEnded;
    throw error;
  }
  const names = fs
    .readdirSync(workspace.dir)
    .filter((name) => name.startsWith(SPLIT_PART_PREFIX))
    .sort((a, b) => partNumberOf(a) - partNumberOf(b));
  return names.map((name) => readSandboxOutput(path.join(workspace.dir, name)));
}

/**
 * Cuts the document into parts and returns them as one ZIP (`<name>-part001.pdf`, ...). With `ranges` each comma
 * separated range is a part; with `everyNPages` each run of that many pages is; with neither, every page is.
 * @throws UnsupportedOptionError when both `ranges` and `everyNPages` are given, or the split would write more than
 *   MAX_SPLIT_PARTS parts.
 * @throws InvalidPageRangeError for an invalid range or a page the document does not have.
 */
export async function splitPdfPages(
  pdf: Buffer,
  options: PdfSplitOptions = {},
  access: PdfAccess = {},
  baseName = 'document',
  signal?: AbortSignal
): Promise<Buffer> {
  const split = options ?? {};
  // Validated before the document is opened, so a wrong request costs no decryption.
  if (split.ranges !== undefined) splitRangesOf(split);
  if (split.everyNPages !== undefined) splitEvery(split);
  const effectiveSignal = signal && access.signal ? AbortSignal.any([signal, access.signal]) : (signal ?? access.signal);
  const plain = await editablePdf(pdf, 'split', access);
  const budget = Math.max(SPLIT_MIN_OUTPUT_BYTES, plain.length * SPLIT_OUTPUT_SIZE_FACTOR);
  const parts = await withMendedPageTree(plain, (pdf) => withQpdfWorkspace(pdf, (workspace) => splitFiles(workspace, split, budget, pdf.length, effectiveSignal)));
  if (parts.length === 0) {
    throw new PdfPostprocessError('Splitting the PDF failed: qpdf wrote no part.');
  }
  if (parts.length > MAX_SPLIT_PARTS) {
    throw tooManyParts(`this one would write ${parts.length}`);
  }
  const zip = await createZipArchive(
    parts.map((buffer, index) => ({ filename: partName(baseName, index + 1, parts.length), buffer })),
    { compressionLevel: ZIP_STORE_LEVEL }
  );
  return zip.buffer;
}
