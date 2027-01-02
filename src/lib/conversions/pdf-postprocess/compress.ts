import { recordEngineOutput } from '../../engine-output';
import fs from 'node:fs';
import path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  type PDFDocument,
  type PDFPage,
} from 'pdf-lib';
import {
  EngineUnavailableError,
  PdfPostprocessError,
  UnsupportedOptionError,
  type PdfOptimizeOptions,
  type PdfOptimizeProfile,
} from '../../types';
import { SandboxedBufferLimitError, SandboxedProcessError, SandboxedTimeoutError, rethrowSandboxUnavailable } from '../../security/process-sandbox';
import { launchSandboxedBinary } from '../../security/sandbox-launcher';
import { pdfFromHeader } from '../../format-signatures';
import { assertPdfHeader } from '../pdf-text-document';
import { openPdfForEditing, PDF_LIB_OBJECTS_PER_TICK, type PdfAccess } from '../pdf-access';
import { loadPdfLibDocument } from '../pdf-lib-load';
import { readSandboxOutput } from '../../security/sandbox-output';
import { getGhostscriptBinaryPath } from './gs-path';
import { qpdfListsPages, repairPageTree } from './page-tree';
import { QPDF_MEMORY_LIMIT_MB, QPDF_RUN_TIMEOUT_MS, runQpdfToBuffer, withQpdfInputFile, withQpdfWorkspace, type QpdfRunLimits } from './qpdf-run';
import { launchQpdf } from './qpdf-runner';

/**
 * PDF compression with named profiles. The result is never larger than the input: when a profile gains nothing the
 * input comes back unchanged with `optimized: false`, so a caller can tell "already compact" from "compressed".
 *
 *  - `web`, `print` and `max` rewrite the document with Ghostscript's pdfwrite: images above the profile's
 *    resolution are downsampled and recompressed as JPEG, duplicate images are stored once, fonts are subset and
 *    streams are deflated into object streams (PDF 1.6). The resolutions are the pdfwrite presets `/ebook` (150 dpi),
 *    `/printer` (300 dpi) and `/screen` (72 dpi). The lossless rewrite of the next profile is asked for too
 *    when the document is small or pdfwrite gained little, and the smaller of the two is kept (see rewriteSmaller).
 *  - `archive` is lossless and needs no Ghostscript: qpdf re-deflates every stream at the highest level and packs the
 *    objects into object streams. No pixel and no glyph changes.
 *
 * An encrypted input goes through the same gate as every other PDF edit (see pdf-access). A page tree that reaches one
 * of its own nodes a second time is mended first (see page-tree): Ghostscript cannot walk such a tree and writes a blank
 * page for what it cannot reach, and qpdf's lossless rewrite would keep the loop.
 */

export const PDF_OPTIMIZE_PROFILES: readonly PdfOptimizeProfile[] = ['web', 'print', 'archive', 'max'];
export const DEFAULT_PDF_OPTIMIZE_PROFILE: PdfOptimizeProfile = 'web';

/** pdfwrite settings of the profiles that rewrite images. */
const GHOSTSCRIPT_PRESETS: Readonly<Partial<Record<PdfOptimizeProfile, string>>> = {
  web: '/ebook',
  print: '/printer',
  max: '/screen',
};
/** PDF 1.6 lets pdfwrite pack objects into object streams, which a 1.4 file cannot. */
const GHOSTSCRIPT_COMPATIBILITY_LEVEL = '1.6';
/** `-P-` keeps the working directory, which holds the input, out of the library search first, as the `ps2pdf` scripts (`ps2pdfwr`) pass it. */
const GHOSTSCRIPT_FIXED_ARGS: readonly string[] = [
  '-P-',
  '-q',
  '-dNOPAUSE',
  '-dBATCH',
  '-dSAFER',
  '-sDEVICE=pdfwrite',
  `-dCompatibilityLevel=${GHOSTSCRIPT_COMPATIBILITY_LEVEL}`,
];
const GHOSTSCRIPT_OUTPUT_NAME = 'output.pdf';
const GHOSTSCRIPT_DEFAULT_TIMEOUT_MS = 300_000;
const GHOSTSCRIPT_MEMORY_LIMIT_MB = 2048;
const GHOSTSCRIPT_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const GHOSTSCRIPT_MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
const PDF_EOF_MARKER = '%%EOF';
const EOF_SEARCH_BYTES = 1024;

/** qpdf arguments of the lossless profile. */
const LOSSLESS_QPDF_ARGS: readonly string[] = [
  '--object-streams=generate',
  '--compress-streams=y',
  '--recompress-flate',
  '--compression-level=9',
];

export interface PdfCompressRun {
  /** Fires at the job deadline, on cancel and on takeover; Ghostscript is stopped when it does. */
  signal?: AbortSignal;
  /** Milliseconds left until the job deadline; the run is held to it. */
  remainingMs?: number;
}

/** The clock of one compression: the signal of the job, and the moment its deadline falls (when it has one). */
interface CompressClock extends PdfCompressRun {
  deadlineAt?: number;
}

/**
 * What the next program of the compression may use: the signal of the job and the time left to its deadline, at most the limit of a run.
 * A program is not started once the job was stopped or its deadline passed.
 */
function limitsOf(clock: CompressClock): { signal: AbortSignal | undefined; timeoutMs: number } {
  clock.signal?.throwIfAborted();
  const left = clock.deadlineAt === undefined ? QPDF_RUN_TIMEOUT_MS : clock.deadlineAt - Date.now();
  if (left <= 0) throw new PdfPostprocessError('Compression failed: it took longer than the time allowed.');
  return { signal: clock.signal, timeoutMs: Math.min(QPDF_RUN_TIMEOUT_MS, left) };
}

export interface PdfCompressResult {
  buffer: Buffer;
  /** False when the profile gained nothing and `buffer` is the input. */
  optimized: boolean;
  /** True when a requested structural transform (such as `flatten_signatures`) modified the PDF even if size did not shrink. */
  modified?: boolean;
}

const MAX_FIELD_TREE_DEPTH = 16;

function resolveFlattenSignatures(options: PdfOptimizeOptions | undefined): boolean {
  const raw = options?.flatten_signatures ?? options?.flattenSignatures;
  if (raw === undefined) return false;
  if (typeof raw !== 'boolean') {
    throw new UnsupportedOptionError(`Option "flatten_signatures" must be true or false; got ${JSON.stringify(raw) ?? typeof raw}.`);
  }
  return raw;
}

function isSignatureFieldDict(dict: PDFDict, doc: PDFDocument): boolean {
  let current: PDFDict | undefined = dict;
  const visited = new Set<PDFDict>();
  for (let depth = 0; current && depth < MAX_FIELD_TREE_DEPTH; depth++) {
    if (visited.has(current)) return false;
    visited.add(current);
    const ft = current.lookup(PDFName.of('FT'));
    if (ft instanceof PDFName && ft.asString() === '/Sig') return true;
    const parent: unknown = current.lookup(PDFName.of('Parent'));
    current = parent instanceof PDFDict ? parent : undefined;
  }
  return false;
}

function numericArray(arr: PDFArray | undefined): number[] | undefined {
  if (!arr || arr.size() !== 4) return undefined;
  const values: number[] = [];
  for (let i = 0; i < 4; i++) {
    const item = arr.lookup(i);
    if (!(item instanceof PDFNumber) || !Number.isFinite(item.asNumber())) return undefined;
    values.push(item.asNumber());
  }
  return values;
}

function bakeSignatureAppearance(page: PDFPage, annotDict: PDFDict, xObjName: string, doc: PDFDocument): void {
  const ap = annotDict.lookup(PDFName.of('AP'));
  if (!(ap instanceof PDFDict)) return;
  const normalRaw = ap.get(PDFName.of('N'));
  const normalObj = normalRaw ? doc.context.lookup(normalRaw) : undefined;
  if (!(normalObj instanceof PDFStream)) return;
  const rect = numericArray(annotDict.lookupMaybe(PDFName.of('Rect'), PDFArray));
  if (!rect) return;
  const minX = Math.min(rect[0], rect[2]);
  const minY = Math.min(rect[1], rect[3]);
  const width = Math.abs(rect[2] - rect[0]);
  const height = Math.abs(rect[3] - rect[1]);
  if (width <= 0 || height <= 0) return;

  if (!normalObj.dict.has(PDFName.of('Type'))) {
    normalObj.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
  }
  if (!normalObj.dict.has(PDFName.of('Subtype'))) {
    normalObj.dict.set(PDFName.of('Subtype'), PDFName.of('Form'));
  }
  const streamRef = normalRaw instanceof PDFRef ? normalRaw : doc.context.register(normalObj);
  const bbox = numericArray(normalObj.dict.lookupMaybe(PDFName.of('BBox'), PDFArray));
  const bw = bbox ? Math.abs(bbox[2] - bbox[0]) : width;
  const bh = bbox ? Math.abs(bbox[3] - bbox[1]) : height;
  const sx = bw > 0 ? width / bw : 1;
  const sy = bh > 0 ? height / bh : 1;
  const tx = minX - (bbox ? Math.min(bbox[0], bbox[2]) * sx : 0);
  const ty = minY - (bbox ? Math.min(bbox[1], bbox[3]) * sy : 0);

  page.node.setXObject(PDFName.of(xObjName), streamRef);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(sx, 0, 0, sy, tx, ty),
    drawObject(xObjName),
    popGraphicsState()
  );
}

function stripSignatureFieldsFromArray(fields: PDFArray, doc: PDFDocument, depth = 0): number {
  if (depth >= MAX_FIELD_TREE_DEPTH) return 0;
  let removed = 0;
  for (let i = fields.size() - 1; i >= 0; i--) {
    const entry = fields.lookup(i);
    if (!(entry instanceof PDFDict)) continue;
    if (isSignatureFieldDict(entry, doc)) {
      fields.remove(i);
      removed += 1;
      continue;
    }
    const kids = entry.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) {
      removed += stripSignatureFieldsFromArray(kids, doc, depth + 1);
    }
  }
  return removed;
}

/**
 * Flattens interactive PDF digital signature fields (`/FT /Sig`) into static page content:
 * paints any visible `/AP /N` appearance stream onto its page at the widget `/Rect`, removes
 * signature widget annotations from page `/Annots`, removes `/Sig` fields from `/AcroForm /Fields`,
 * and clears `/AcroForm /SigFlags`. Returns the original buffer untouched when no signature fields exist.
 */
export async function flattenPdfSignatures(pdf: Buffer): Promise<{ buffer: Buffer; flattenedCount: number }> {
  const doc = await loadPdfLibDocument(pdf, { updateMetadata: false });
  let flattenedCount = 0;

  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!(annots instanceof PDFArray)) continue;
    let pageWrapped = false;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict)) continue;
      const subtype = annot.lookup(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName) || subtype.asString() !== '/Widget') continue;
      if (!isSignatureFieldDict(annot, doc)) continue;
      if (!pageWrapped) {
        page.node.wrapContentStreams(
          doc.context.register(doc.context.stream('q\n')),
          doc.context.register(doc.context.stream('\nQ\n'))
        );
        pageWrapped = true;
      }
      flattenedCount += 1;
      bakeSignatureAppearance(page, annot, `FlatSig${flattenedCount}`, doc);
      annots.remove(i);
    }
  }

  const acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (acroForm) {
    const fields = acroForm.lookupMaybe(PDFName.of('Fields'), PDFArray);
    const removedFields = fields ? stripSignatureFieldsFromArray(fields, doc) : 0;
    if (removedFields > 0 || acroForm.has(PDFName.of('SigFlags'))) {
      if (flattenedCount === 0 && removedFields > 0) flattenedCount = removedFields;
      acroForm.delete(PDFName.of('SigFlags'));
    }
  }

  if (flattenedCount === 0) {
    return { buffer: pdf, flattenedCount: 0 };
  }
  const saved = await doc.save({ objectsPerTick: PDF_LIB_OBJECTS_PER_TICK });
  return { buffer: Buffer.from(saved), flattenedCount };
}

function resolveProfile(options: PdfOptimizeOptions | undefined): PdfOptimizeProfile {
  const profile = options?.profile ?? DEFAULT_PDF_OPTIMIZE_PROFILE;
  if (!PDF_OPTIMIZE_PROFILES.includes(profile)) {
    throw new UnsupportedOptionError(`The PDF optimize profile must be one of ${PDF_OPTIMIZE_PROFILES.join(', ')}; got ${JSON.stringify(profile)}.`);
  }
  return profile;
}

function toGhostscriptError(error: unknown): unknown {
  if (error instanceof SandboxedBufferLimitError) {
    return new PdfPostprocessError('Compression failed: the result exceeds the allowed size.');
  }
  if (error instanceof SandboxedTimeoutError) {
    return new PdfPostprocessError('Compression failed: it took longer than the time allowed.');
  }
  if (!(error instanceof SandboxedProcessError)) return error;
  recordEngineOutput('ghostscript', 'compress', `${error.stderr}${error.stdout}`);
  return new PdfPostprocessError('Compression failed: Ghostscript could not process the document.');
}

async function rewriteWithGhostscript(pdf: Buffer, preset: string, clock: CompressClock, signal: AbortSignal | undefined): Promise<Buffer> {
  const gs = getGhostscriptBinaryPath();
  if (!gs) {
    throw new EngineUnavailableError('ghostscript', 'Ghostscript (gs) is not installed or not in PATH');
  }
  // Ghostscript runs a file as PostScript or as PDF by its first bytes and does not look for the header, so it gets the file from the header on.
  return withQpdfWorkspace(pdfFromHeader(pdf), async (workspace) => {
    const outputPath = path.join(workspace.dir, GHOSTSCRIPT_OUTPUT_NAME);
    const timeoutMs = Math.min(GHOSTSCRIPT_DEFAULT_TIMEOUT_MS, limitsOf(clock).timeoutMs);
    try {
      await launchSandboxedBinary(gs, [...GHOSTSCRIPT_FIXED_ARGS, `-dPDFSETTINGS=${preset}`, `-sOutputFile=${outputPath}`, workspace.inputPath], {
        cwd: workspace.dir,
        workDir: workspace.dir,
        timeoutMs,
        maxBuffer: GHOSTSCRIPT_MAX_DIAGNOSTIC_BYTES,
        maxFileSize: GHOSTSCRIPT_MAX_OUTPUT_BYTES,
        memoryLimitMb: GHOSTSCRIPT_MEMORY_LIMIT_MB,
        networkIsolated: true,
        signal,
        // Ghostscript writes the document to a file and prints diagnostics only.
        expectedOutputBytes: 0,
      });
    } catch (error) {
      throw toGhostscriptError(error);
    }
    const output = readSandboxOutput(outputPath);
    const tail = output.subarray(Math.max(0, output.length - EOF_SEARCH_BYTES)).toString('latin1');
    if (!output.subarray(0, 5).equals(Buffer.from('%PDF-')) || !tail.includes(PDF_EOF_MARKER)) {
      throw new PdfPostprocessError('Compression failed: Ghostscript wrote an incomplete document.');
    }
    return output;
  });
}

async function rewriteLossless(pdf: Buffer, signal: AbortSignal | undefined, timeoutMs: number): Promise<Buffer> {
  return withQpdfInputFile(pdf, (workspace) =>
    runQpdfToBuffer(workspace, { args: (output) => [...LOSSLESS_QPDF_ARGS, workspace.inputPath, output], action: 'Compression', signal, timeoutMs })
  );
}

/** Documents up to this size are always compared with their lossless rewrite (a few tens of milliseconds); larger ones only when pdfwrite gains little. */
const LOSSLESS_COMPARE_MAX_BYTES = 1024 * 1024;
/** A pdfwrite result this much smaller than its input (a fraction of it) is kept without asking for the lossless rewrite, whose recompression of every stream costs about a second a megabyte. */
const PDFWRITE_CLEAR_GAIN = 0.05;
/** The lossless rewrite is a candidate and not a requirement: it is given this long, and the pdfwrite result stands when it takes longer. */
const LOSSLESS_CANDIDATE_TIMEOUT_MS = 10_000;

/**
 * The Ghostscript rewrite of `pdf`, or the lossless rewrite when that is smaller and passes `qpdf --check`. pdfwrite re-encodes every
 * font and stream, and a text document that a PDF writer already subset and deflated (a Distiller file) comes out of it no smaller, or
 * larger, than qpdf's repack of the same bytes. A small document runs both rewrites at once, so it waits for the slower of the two and
 * not their sum; a large one asks for the lossless rewrite only when pdfwrite gained little, so the images it shrank pay nothing. The
 * lossless rewrite keeps the damage of a damaged input where pdfwrite rebuilds the document, so it is kept only when it checks clean.
 * A lossless rewrite that fails or runs out of its time is not an error.
 */
async function rewriteSmaller(pdf: Buffer, preset: string, clock: CompressClock, signal: AbortSignal | undefined): Promise<Buffer> {
  const losslessTimeoutMs = Math.min(limitsOf(clock).timeoutMs, LOSSLESS_CANDIDATE_TIMEOUT_MS);
  const candidate = (): Promise<Buffer | undefined> =>
    rewriteLossless(pdf, signal, losslessTimeoutMs).catch((error: unknown) => {
      signal?.throwIfAborted();
      // A host that cannot confine its programs refuses the request; a failed or slow candidate is only a candidate that did not come.
      rethrowSandboxUnavailable(error);
      return undefined;
    });
  const small = pdf.length <= LOSSLESS_COMPARE_MAX_BYTES;
  const early = small ? candidate() : undefined;
  // A pdfwrite failure must not leave the started candidate as an unhandled rejection.
  early?.catch(() => undefined);
  const pdfwrite = await rewriteWithGhostscript(pdf, preset, clock, signal);
  if (!small && pdfwrite.length <= pdf.length * (1 - PDFWRITE_CLEAR_GAIN)) return pdfwrite;
  const lossless = await (early ?? candidate());
  if (lossless === undefined || lossless.length >= pdfwrite.length) return pdfwrite;
  return (await isCleanPdf(lossless, limitsOf(clock))) ? lossless : pdfwrite;
}

/** The rewrite the profile asks for, of `pdf`; `signal` stops it. */
type Rewrite = (pdf: Buffer, signal: AbortSignal | undefined) => Promise<Buffer>;

/**
 * `rewrite` of `opened`, with the question whether qpdf can list its pages asked beside it. A document whose page tree
 * loops is mended first (see page-tree): Ghostscript cannot walk such a tree and writes a blank page for what it cannot
 * reach, and qpdf's lossless rewrite would keep the loop. Only such a document discards the first rewrite and rewrites
 * the mended tree, so a healthy one waits for the rewrite alone: the question is a qpdf run of a few milliseconds beside a rewrite of tens.
 */
async function rewriteMendingPageTree(opened: Buffer, rewrite: Rewrite, clock: CompressClock): Promise<{ plain: Buffer; rewritten: Buffer }> {
  const stop = new AbortController();
  const rewriting = rewrite(opened, clock.signal ? AbortSignal.any([clock.signal, stop.signal]) : stop.signal);
  // A rewrite that is stopped, or fails while the question is awaited, must not surface as an unhandled rejection.
  rewriting.catch(() => undefined);
  let listed: boolean;
  try {
    listed = await qpdfListsPages(opened, limitsOf(clock));
  } catch (error) {
    stop.abort();
    throw error;
  }
  if (listed) return { plain: opened, rewritten: await rewriting };
  const mended = await repairPageTree(opened, { knownLooping: true, ...limitsOf(clock) });
  if (mended === opened) return { plain: opened, rewritten: await rewriting };
  stop.abort();
  // The stopped run has ended, and with it the files of its directory, before the next one starts.
  await rewriting.catch(() => undefined);
  return { plain: mended, rewritten: await rewrite(mended, clock.signal) };
}

/** Whether `pdf` already passes `qpdf --check` without structural warnings or errors. */
async function isCleanPdf(pdf: Buffer, limits: QpdfRunLimits): Promise<boolean> {
  return withQpdfInputFile(pdf, async (workspace) => {
    try {
      await launchQpdf(workspace.qpdf, ['--check', workspace.inputPath], {
        cwd: workspace.dir,
        ...workspace.files,
        timeoutMs: limits.timeoutMs ?? QPDF_RUN_TIMEOUT_MS,
        maxBuffer: GHOSTSCRIPT_MAX_DIAGNOSTIC_BYTES,
        memoryLimitMb: QPDF_MEMORY_LIMIT_MB,
        networkIsolated: true,
        signal: limits.signal,
        expectedOutputBytes: 0,
        autoStart: false,
      });
      return true;
    } catch (error) {
      // A host that cannot confine its programs refuses the request; it is not a damaged document.
      rethrowSandboxUnavailable(error);
      // A check that was stopped, or ran out of the time left to the job, says nothing about the document.
      if (limits.signal?.aborted) throw limits.signal.reason ?? error;
      if (error instanceof SandboxedTimeoutError) throw new PdfPostprocessError('Compression failed: it took longer than the time allowed.');
      return false;
    }
  });
}

/**
 * Compresses `pdf` with the profile of `options.profile` (`web` when omitted).
 *
 * @throws UnsupportedOptionError for a profile that does not exist.
 * @throws EngineUnavailableError when the profile needs Ghostscript and it is not installed.
 * @throws PdfPostprocessError when the engine cannot process the document or writes an incomplete one.
 */
export async function compressPdf(
  pdf: Buffer,
  options: PdfOptimizeOptions | undefined,
  access: PdfAccess = {},
  run: PdfCompressRun = {}
): Promise<PdfCompressResult> {
  const profile = resolveProfile(options);
  const flattenSignatures = resolveFlattenSignatures(options);
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  const preset = GHOSTSCRIPT_PRESETS[profile];
  const clock: CompressClock = { ...run, deadlineAt: run.remainingMs === undefined ? undefined : Date.now() + run.remainingMs };
  const opened = await openPdfForEditing(pdf, 'compress', access);
  const flattened = flattenSignatures ? await flattenPdfSignatures(opened) : { buffer: opened, flattenedCount: 0 };
  const workingInput = flattened.buffer;
  const rewrite: Rewrite =
    preset === undefined
      ? (input, signal) => rewriteLossless(input, signal, limitsOf(clock).timeoutMs)
      : (input, signal) => rewriteSmaller(input, preset, clock, signal);
  const { plain, rewritten } = await rewriteMendingPageTree(workingInput, rewrite, clock);
  if (rewritten.length < pdf.length) {
    return { buffer: rewritten, optimized: true, ...(flattened.flattenedCount > 0 ? { modified: true } : {}) };
  }
  if (flattened.flattenedCount > 0) {
    // Signature flattening was explicitly requested and changed the document: return the smaller valid flattened buffer.
    let bestFlattened = rewritten;
    if (plain.length <= rewritten.length && (await isCleanPdf(plain, limitsOf(clock)))) {
      bestFlattened = plain;
    }
    return { buffer: bestFlattened, optimized: bestFlattened.length < pdf.length, modified: true };
  }
  // When the profile gained nothing, return the input (with its page tree mended, if it needed that) if it is already a clean PDF; if the input has
  // damaged cross-references or streams that qpdf --check flags, return the rewrite so the returned PDF is valid (and smaller when object streams
  // pack a text-only document better than pdfwrite: a Ghostscript profile has already compared its result with the lossless rewrite).
  if (await isCleanPdf(plain, limitsOf(clock))) {
    return { buffer: plain, optimized: false };
  }
  return { buffer: rewritten, optimized: false };
}
