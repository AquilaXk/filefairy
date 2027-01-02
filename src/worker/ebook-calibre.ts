import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ZipArchive, type ZipArchiveLike, type ZipEntryLike } from '../lib/archive/zip-archive';
import { ARCHIVE_SECURITY_LIMITS } from '../lib/conversions/archive';
import { InflateBudget, MAX_DOCUMENT_INFLATE_BYTES } from '../lib/conversions/bounded-inflate';
import { CALIBRE_ONLY_SOURCES, calibreEngineUnavailable } from '../lib/conversions/calibre-ebook-targets';
import { engineAllowsRoute } from '../lib/conversions/engine-ids';
import { assertNoVectorImages, rewriteEpubFromModel } from '../lib/conversions/epub-rewrite';
import { stageTimeoutMs } from '../lib/conversions/job-time';
import { safeOutputStem } from '../lib/conversions/page-range';
import { watchDirectoryGrowth } from './directory-growth-watch';
import { fitsWindows1252 } from '../lib/conversions/office/windows-1252';
import { resolveZipPath } from '../lib/conversions/office/zip-path';
import { safeExtractXmlElements } from '../lib/conversions/safe-xml-scanner';
import { MAX_ZIP_MEDIA_BYTES, readZipEntryBytes } from '../lib/conversions/zip-entry-reader';
import { writeZipFile, type ZipEntryInput } from '../lib/conversions/zip-writer';
import { endOfRun, recordEngineOutput } from '../lib/engine-output';
import { launchSandboxedBinary, type LaunchedExecutionOptions } from '../lib/security/sandbox-launcher';
import { OUTPUT_READ_FLAGS, readSandboxOutput, sandboxOutputSize } from '../lib/security/sandbox-output';
import { sanitizeSvgDocument } from '../lib/security/svg-sanitizer';
import {
  ConversionFailedError,
  CpuTaskTimeoutError,
  EncryptedOfficeDocumentError,
  InvalidConversionOutputError,
  PayloadLimitError,
  SvgSanitizationError,
} from '../lib/types';
import { rethrowSandboxUnavailable, SandboxedBufferLimitError, SandboxedMemoryLimitError, SandboxedProcessError, SandboxedTimeoutError } from './sandbox';
import { createConversionResult, handOffOutput, readRawInputBuffer, withSandboxDir } from './worker-output';
import type { WorkerConversionResult, WorkerEngineOptions, WorkerVfsPayload } from './worker-types';

/**
 * The Palm, Kindle, Sony and Open eBook targets (MOBI, AZW3, PDB, LRF, OEB) are written by calibre's `ebook-convert`
 * (GPL-3.0, an unmodified program started as a separate sandboxed process; nothing of calibre is copied or linked).
 *
 * The same program reads the CHM, LIT and TCR books that no other engine of the project reads, and writes EPUB, PDF, RTF and text from them
 * with the defaults of its writers (docs/policy-decisions.md, "CHM, LIT and TCR books").
 *
 * The route: a source that calibre reads itself (an e-book of its own family) is handed over as it is; every other
 * source is first written as EPUB by this project's own converters (`CalibreDeps.convert`, the whole worker conversion
 * of the pair), which calibre reads best, and then converted. Calibre runs with a configuration, cache and temporary
 * directory of its own inside the job directory (so no plug-in, setting or earlier job reaches it), no network, the
 * address space, file size, output and time limits of the other native programs, and the process group is killed on a
 * timeout or an abort. The route has one deadline for calibre, which starts when the book is staged (writing the source as EPUB
 * keeps the time limit of its own stage): a PDB book needs two runs, and the second gets the time the first left.
 * Its failure is a typed `ConversionFailedError`; a worker without the program answers with an unavailable engine and
 * never writes a file of its own.
 *
 * Options per target (https://manual.calibre-ebook.com/generated/en/ebook-convert.html):
 *  - MOBI: `--mobi-file-type old` (section "MOBI Output Options": "By default calibre generates MOBI files that contain the old
 *    MOBI 6 format. This format is compatible with all devices"; `both` adds the KF8 half, which AZW3 already covers).
 *  - AZW3: the defaults of the AZW3 writer (KF8).
 *  - PDB: `--format doc`, the PalmDOC records of section "PDB Output Options" (`ereader` and `ztxt` are the other formats).
 *    Text is written in Windows-1252, the PalmDOC code page and calibre's default `--pdb-output-encoding`; a book with a
 *    character that code page lacks is written in UTF-8 instead, which keeps its text (calibre's own `?` substitution is
 *    a loss of text that nothing signals).
 *  - LRF: the defaults of the LRF writer ("LRF Output Options").
 *  - OEB: the defaults of the OEB writer ("OEB Output Options"), which writes a folder (an OPF package with XHTML); the folder is
 *    delivered as one ZIP file, named `<name>.zip` because that is what it is.
 *  - MOBI and AZW3 also pass `--no-inline-toc` ("Don't add Table of Contents to the book"): the navigation is the NCX/KF8
 *    index, and a contents page written into the text would be words the source does not have.
 */

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** The address space of the program: Python and Qt map far more than they use, and a 1 GiB limit still converts a short book. */
const MEMORY_LIMIT_MB = 4096;
/**
 * The PDF writer draws the book with Qt WebEngine (Chromium), which reserves tens of GiB of address space on arm64 and ~1.4 TiB per V8
 * sandbox on x86_64 (calibre 9.15.0), starting no page or stalling printToPdf when RLIMIT_AS squeezes its cages across parallel chapter
 * renderers. A run that draws pages gets 2 TiB of virtual address space and keeps the 4096 MB resident limit of the process-tree watch.
 */
const PAGE_DRAWING_ADDRESS_SPACE_BYTES = 2048 * 1024 * 1024 * 1024;
/** How often a run that draws pages is started when Chromium crashes in it: the crash is rare and independent between runs, so 3 attempts leave 1 in a million at a rate of 1 in 100. */
const PAGE_DRAWING_ATTEMPTS = 3;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 100 * 1024 * 1024;
/** Calibre prints its progress log on the standard output and writes the book to a file. */
const EXPECTED_PIPED_OUTPUT_BYTES = 64 * 1024;
const TEMP_PREFIX = 'easyconvert-calibre-';
const BOOK_NAME = 'book';
const OUTPUT_NAME = 'converted';
const TEXT_SCAN_NAME = 'text-scan.txt';
const EPUB_FORMAT = 'epub';
const ZIP_FORMAT = 'zip';
const TEXT_SCAN_CHUNK_BYTES = 1024 * 1024;
/** Largest e-book handed to calibre, as it is or as the EPUB of another source: the budget of one document everywhere else. */
const MAX_BOOK_BYTES = MAX_DOCUMENT_INFLATE_BYTES;
const MAX_OEB_FILES = ARCHIVE_SECURITY_LIMITS.MAX_FILES;
/**
 * What the job directory may hold while calibre runs: the book, what calibre unpacks from it (a CHM is extracted whole before it is read) and what it
 * writes. The per-file limit of the run bounds one file only. The sum is bounded by a floor plus a multiple of the book (a container of text unpacks to
 * a few times its size; 64 times is a hostile ratio), and never by more than the output limit plus four times the largest book that is accepted.
 */
const DIRECTORY_FLOOR_BYTES = 64 * 1024 * 1024;
const DIRECTORY_EXPANSION_FACTOR = 64;
const DIRECTORY_CEILING_BYTES = MAX_OUTPUT_BYTES + 4 * MAX_BOOK_BYTES;
const DIRECTORY_MAX_ENTRIES = ARCHIVE_SECURITY_LIMITS.MAX_FILES;
const directoryLimitBytes = (bookBytes: number): number => Math.min(DIRECTORY_CEILING_BYTES, DIRECTORY_FLOOR_BYTES + DIRECTORY_EXPANSION_FACTOR * bookBytes);
const MAX_OEB_BYTES = MAX_DOCUMENT_INFLATE_BYTES;
const DRM_PATTERN = /\bDRMError\b|protected by DRM/i;
/**
 * calibre's CHM reader opens a book from the default topic or the contents file its `#SYSTEM` data names (`calibre/ebooks/chm/reader.py`,
 * `CHMReader`) and stops when the file names neither or the page it names is not in the archive: a help file without pages, or one whose
 * start page was cut out. The reader of calibre 9.21 raises `CHMError` for these cases (`No default topic found in CHM file that has no
 * HHC ToC either`, `The default topic ... could not be found in the CHM file`, `The home page of the CHM file ... could not be found`,
 * `Unable to locate '/#SYSTEM' within CHM file`); older readers stopped with an `AttributeError` on `lstrip` of `None`.
 */
const CHM_NO_START_PAGE_PATTERN =
  /CHMError: (?:No default topic found in CHM file that has no HHC ToC either|The default topic .* could not be found in the CHM file|The home page of the CHM file .* could not be found|Unable to locate '\/#SYSTEM' within CHM file)|chm[\\/]reader\.py[\s\S]*AttributeError: 'NoneType' object has no attribute 'lstrip'/;
const PDB_ENCODING_WINDOWS_1252 = 'cp1252';
const PDB_ENCODING_UTF8 = 'utf-8';

/**
 * Sources calibre has an input plug-in for and that are handed to it unchanged: the Palm, Kindle and Sony families (a PRC is a Mobipocket
 * book under its Palm name), and the CHM, LIT, TCR and SNB books that no other engine of the project reads.
 */
const CALIBRE_NATIVE_SOURCES: ReadonlySet<string> = new Set(['mobi', 'azw', 'azw3', 'pdb', 'lrf', 'prc', ...CALIBRE_ONLY_SOURCES]);

interface OutputSignature {
  offset: number;
  bytes: Buffer;
}
const PALMDB_TYPE_CREATOR_OFFSET = 60;
const MOBIPOCKET_SIGNATURE: OutputSignature = { offset: PALMDB_TYPE_CREATOR_OFFSET, bytes: Buffer.from('BOOKMOBI', 'latin1') };
const OEB_PACKAGE_FILE = /\.opf$/i;
const SVG_EXTENSION = /\.svg$/i;
const SVG_MEDIA_TYPE = 'image/svg+xml';
const EPUB_MIMETYPE_ENTRY = 'mimetype';
const ZIP_EOCD_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const EPUB_FIRST_ENTRY_OFFSET = 30;
/** The first ZIP entry of an EPUB: the local header ends at byte 30, then come the name `mimetype` and its stored content. */
const EPUB_SIGNATURE: OutputSignature = { offset: EPUB_FIRST_ENTRY_OFFSET, bytes: Buffer.from('mimetypeapplication/epub+zip', 'latin1') };

/** What the route runs on: the whole worker conversion of a source into EPUB, and the clean-up of its temporary output. */
export interface CalibreDeps {
  convert(input: Buffer | WorkerVfsPayload, src: string, target: string, options: WorkerEngineOptions, originalFilename: string): Promise<WorkerConversionResult>;
  discardOutput(filePath: string | undefined, input: Buffer | WorkerVfsPayload, options: WorkerEngineOptions): void;
}

export interface CalibreRequest {
  input: Buffer | WorkerVfsPayload;
  src: string;
  tgt: string;
  options: WorkerEngineOptions;
  originalFilename: string;
}

/** What one conversion shares between its calibre runs: the program, the job directory, the environment, and the one deadline of the route. */
interface CalibreRun {
  program: string;
  dir: string;
  environment: Record<string, string>;
  request: CalibreRequest;
  limitMs: number;
  deadlineAt: number;
  /** The most the job directory may hold during a run (`directoryLimitBytes` of the staged book). */
  directoryBytes: number;
}

/** How a target is written: its options, what is decided from the book first, what is made of calibre's output, and what the file must start with. */
interface CalibreTarget {
  args: readonly string[];
  prepare?: (run: CalibreRun, bookPath: string) => Promise<readonly string[]>;
  finalize?: (outputPath: string, run: CalibreRun) => Promise<string>;
  /** The format of the delivered file, when it is not the target (the OEB folder is delivered as a ZIP). */
  deliveredAs?: string;
  /** Whether the writer draws pages with Qt WebEngine, which needs the wide address space above. */
  drawsPages?: boolean;
  signature?: OutputSignature;
}

/** The run limit of the job: its own stage limit, or the default, and never more than the ceiling. */
function runTimeoutMs(options: WorkerEngineOptions): number {
  return Math.min(stageTimeoutMs(options, DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

/**
 * The PDF writer's Chromium refuses to run as the root of a user namespace unless its own sandbox is off (the run is inside the worker's sandbox),
 * makes its shared memory in /dev/shm unless told to use its temporary directory, and drops calibre's own `--webEngineArgs --disable-gpu`
 * whenever QTWEBENGINE_CHROMIUM_FLAGS is set (`calibre.gui2.ensure_app`). Restoring `--disable-gpu` plus the headless flags of
 * `native/capture-website/capture.py` and disabling D-Bus prevents GPU/DRM/bus hangs on headless runners. Only a run that draws pages gets them.
 */
export const CHROMIUM_IN_SANDBOX_FLAGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-domain-reliability',
  '--dns-prefetch-disable',
  '--mute-audio',
  '--no-first-run',
].join(' ');

const CHROMIUM_IN_SANDBOX_ENVIRONMENT: Readonly<Record<string, string>> = {
  QTWEBENGINE_DISABLE_SANDBOX: '1',
  QTWEBENGINE_CHROMIUM_FLAGS: CHROMIUM_IN_SANDBOX_FLAGS,
  DBUS_SESSION_BUS_ADDRESS: 'disabled:',
};

/** The directories and settings calibre gets: all inside the job directory, so no plug-in, setting or cache of another job or of the host reaches it. */
function calibreEnvironment(dir: string, drawsPages: boolean): Record<string, string> {
  const home = path.join(dir, 'home');
  const temp = path.join(dir, 'tmp');
  const config = path.join(dir, 'config');
  const cache = path.join(dir, 'cache');
  const runtime = path.join(dir, 'runtime');
  for (const created of [home, temp, config, cache, runtime]) fs.mkdirSync(created, { mode: 0o700 });
  return {
    HOME: home,
    TMPDIR: temp,
    CALIBRE_TEMP_DIR: temp,
    CALIBRE_CONFIG_DIRECTORY: config,
    CALIBRE_CACHE_DIRECTORY: cache,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: home,
    XDG_RUNTIME_DIR: runtime,
    QT_QPA_PLATFORM: 'offscreen',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    ...(drawsPages ? CHROMIUM_IN_SANDBOX_ENVIRONMENT : {}),
  };
}

/** What stopped a run that the sandbox ended at a limit: the output or file size bound that was passed, or the memory limit and the signal that ended the run (none for the resident-size watch). */
function limitStop(err: SandboxedBufferLimitError | SandboxedMemoryLimitError): string {
  if (err instanceof SandboxedBufferLimitError) return `calibre passed the ${err.kind} limit of ${err.limitBytes} bytes.`;
  return err.signal ? `calibre was ended by ${err.signal} under the memory limit of ${err.limitMb} MB.` : `calibre passed the resident memory limit of ${err.limitMb} MB.`;
}

/** The typed error of a run that failed: its limits, a protected book, or what calibre printed about the file. */
function toCalibreError(err: unknown, run: CalibreRun): unknown {
  const { src, tgt } = run.request;
  if (err instanceof SandboxedTimeoutError) return new CpuTaskTimeoutError(`.${src} to .${tgt} conversion`, run.limitMs);
  if (err instanceof SandboxedBufferLimitError || err instanceof SandboxedMemoryLimitError) {
    // The answer names the limits together; the log tells which one stopped the run (a crash or the kernel's kill under the address space limit reads as a memory limit).
    recordEngineOutput('calibre', `${src}-to-${tgt}`, limitStop(err));
    return new ConversionFailedError(`calibre exceeded its output or memory limit on the .${src} file.`);
  }
  if (err instanceof SandboxedProcessError) {
    if (DRM_PATTERN.test(err.stderr)) return new EncryptedOfficeDocumentError(`The .${src} book is protected by DRM and cannot be converted.`);
    recordEngineOutput('calibre', `${src}-to-${tgt}`, err.stderr);
    if (src === 'chm' && CHM_NO_START_PAGE_PATTERN.test(err.stderr)) {
      return new ConversionFailedError(`The .chm file has no usable start page: its default topic and contents file are missing or name no page in the archive, so it cannot be read as a book.`);
    }
    return new ConversionFailedError(`calibre could not convert the .${src} file to .${tgt}: ${endOfRun(err)}.`);
  }
  return err;
}

/** The time the route has left for a run; a route that has used all of its time starts no run. */
function remainingMsOf(run: CalibreRun): number {
  const remainingMs = run.deadlineAt - Date.now();
  if (remainingMs <= 0) throw new CpuTaskTimeoutError(`.${run.request.src} to .${run.request.tgt} conversion`, run.limitMs);
  return remainingMs;
}

/** Whether Chromium inside a page-drawing run died of a fault; the resident-size watch and the kernel's kill carry no SIGSEGV. */
function isBrowserCrash(err: unknown): boolean {
  return err instanceof SandboxedMemoryLimitError && err.signal === 'SIGSEGV';
}

/**
 * Starts the program, and starts it again when Chromium of a page-drawing run crashed. The browser process of Qt WebEngine runs inside
 * `ebook-convert`; with or without an address-space limit, about 1 run in 100 on 12 parallel runs dies on a null pointer in
 * libQt6WebEngineCore while the first page loads (docs/policy-decisions.md, entry 375), and the next run of the same book converts. Only the
 * crash is repeated, `PAGE_DRAWING_ATTEMPTS` times at most and inside the one deadline; every limit applies to every attempt.
 */
async function launchCalibre(run: CalibreRun, args: readonly string[], limits: Omit<LaunchedExecutionOptions, 'timeoutMs'>): Promise<void> {
  const attempts = CALIBRE_TARGETS[run.request.tgt]?.drawsPages ? PAGE_DRAWING_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      await launchSandboxedBinary(run.program, [...args], { ...limits, timeoutMs: remainingMsOf(run) });
      return;
    } catch (err) {
      if (attempt >= attempts || !isBrowserCrash(err)) throw err;
      recordEngineOutput('calibre', `${run.request.src}-to-${run.request.tgt}`, `Chromium of calibre crashed (attempt ${attempt} of ${attempts}); the run is started again.`);
    }
  }
}

/** One calibre run, held to the time the route has left; a route that has used all of its time starts no run. */
async function runCalibre(run: CalibreRun, args: readonly string[]): Promise<void> {
  const { request } = run;
  const growth = new AbortController();
  const limits: Omit<LaunchedExecutionOptions, 'timeoutMs'> = {
    maxBuffer: request.options.maxBufferBytes || DEFAULT_MAX_BUFFER_BYTES,
    maxFileSize: MAX_OUTPUT_BYTES,
    memoryLimitMb: MEMORY_LIMIT_MB,
    rlimits: {
      // Linux fs/coredump.c (`do_coredump`) still spawns a piped crash collector (apport, systemd-coredump) at RLIMIT_CORE == 0
      // and blocks waitpid until it exits, whereas RLIMIT_CORE == 1 (`cprm.limit == 1`) skips pipe core_pattern and stays below
      // ELF min_coredump (ELF_EXEC_PAGESIZE), writing neither a pipe dump nor a core file when Chromium faults.
      coreBytes: 1,
      ...(CALIBRE_TARGETS[request.tgt]?.drawsPages ? { asBytes: PAGE_DRAWING_ADDRESS_SPACE_BYTES } : {}),
    },
    networkIsolated: true,
    // No PID namespace of its own: the launcher of calibre's release build reads /proc/<its own id>/exe, and /proc (which the sandbox cannot remount)
    // shows the host's processes, so in a namespace it reads another process (or none) and stops with "Failed to read exe path". It keeps the user and
    // network namespaces, the resource limits and the process group kill (docs/policy-decisions.md, entry 203), and pid-init still hides the /proc entries
    // of the other runs from it (entry 208).
    sandboxOptions: { pidNamespace: false },
    signal: request.options.signal ? AbortSignal.any([request.options.signal, growth.signal]) : growth.signal,
    cwd: run.dir,
    workDir: run.dir,
    env: run.environment,
    expectedOutputBytes: EXPECTED_PIPED_OUTPUT_BYTES,
  };
  const stopWatching = watchDirectoryGrowth(run.dir, { maxBytes: run.directoryBytes, maxEntries: DIRECTORY_MAX_ENTRIES }, () => growth.abort());
  try {
    await launchCalibre(run, args, limits);
  } catch (err) {
    if (growth.signal.aborted && !request.options.signal?.aborted) {
      throw new PayloadLimitError(`calibre wrote more than ${run.directoryBytes} bytes or ${DIRECTORY_MAX_ENTRIES} files while it converted the .${request.src} file.`);
    }
    rethrowSandboxUnavailable(err);
    throw toCalibreError(err, run);
  } finally {
    stopWatching();
  }
}

function inputSize(input: Buffer | WorkerVfsPayload): number {
  if (Buffer.isBuffer(input)) return input.length;
  if (input.inputBuffer) return input.inputBuffer.length;
  return input.inputPath ? fs.statSync(input.inputPath).size : 0;
}

function assertBookSize(size: number, description: string): void {
  if (size > MAX_BOOK_BYTES) throw new PayloadLimitError(`${description} is ${size} bytes, more than the ${MAX_BOOK_BYTES} bytes that can be converted.`);
}

/** Puts the e-book calibre reads in the job directory under a name of its own (calibre picks its reader by the extension) and returns its path. */
function stageNativeBook(input: Buffer | WorkerVfsPayload, src: string, dir: string): string {
  assertBookSize(inputSize(input), `The .${src} file`);
  const staged = path.join(dir, `${BOOK_NAME}.${src}`);
  if (!Buffer.isBuffer(input) && !input.inputBuffer && input.inputPath) fs.copyFileSync(input.inputPath, staged);
  else fs.writeFileSync(staged, readRawInputBuffer(input));
  return staged;
}

/**
 * Writes an EPUB source again from the structure of the project's own reader, and puts it in the job directory. Calibre's reader
 * follows the paths a package's manifest names, which nothing here confines to the package (the worker has no mount namespace),
 * so the uploaded package never reaches it: it gets the EPUB the project writes (docs/policy-decisions.md, "E-book pairs").
 */
async function stageRewrittenEpub(request: CalibreRequest, dir: string): Promise<string> {
  const { input, src, originalFilename } = request;
  assertBookSize(inputSize(input), `The .${src} file`);
  // Use STORE compression on the transient staged archive so assertNoVectorImages and calibre skip redundant deflate/inflate work.
  const rewritten = await rewriteEpubFromModel(readRawInputBuffer(input), safeOutputStem(originalFilename), request.options.language, 'STORE');
  assertBookSize(rewritten.length, `The EPUB written from the .${src} file`);
  await assertNoVectorImages(rewritten);
  const staged = path.join(dir, `${BOOK_NAME}.${EPUB_FORMAT}`);
  fs.writeFileSync(staged, rewritten);
  return staged;
}

/** Writes the source as EPUB with the project's converters and puts it in the job directory, from the converter's file when it left one. */
async function stageEpubOfSource(deps: CalibreDeps, request: CalibreRequest, dir: string): Promise<string> {
  const { input, src, options, originalFilename } = request;
  if (src === EPUB_FORMAT) return stageRewrittenEpub(request, dir);
  const source: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? input : { ...input, outputPath: undefined };
  // The dispatcher fails the pair closed because the calibre target has no in-process writer; the EPUB of the first step has one, so the flag is cleared for it.
  const epubOptions = { ...options, outputPath: undefined, inProcessFallback: undefined, libreOfficeFilter: undefined } as WorkerEngineOptions;
  const written = await deps.convert(source, src, EPUB_FORMAT, epubOptions, originalFilename);
  try {
    assertBookSize(written.size, `The EPUB written from the .${src} file`);
    const staged = path.join(dir, `${BOOK_NAME}.${EPUB_FORMAT}`);
    if (written.filePath) {
      const epubBytes = await fs.promises.readFile(written.filePath);
      await assertNoVectorImages(epubBytes);
      await fs.promises.writeFile(staged, epubBytes);
    } else {
      await assertNoVectorImages(written.buffer);
      await fs.promises.writeFile(staged, written.buffer);
    }
    return staged;
  } finally {
    deps.discardOutput(written.filePath, input, options);
  }
}

/** Whether Windows-1252 holds every character of the text file, read in chunks so that a long book is never one string. */
function textFitsWindows1252(textPath: string): boolean {
  const decoder = new StringDecoder('utf8');
  const chunk = Buffer.allocUnsafe(TEXT_SCAN_CHUNK_BYTES);
  const descriptor = fs.openSync(textPath, OUTPUT_READ_FLAGS);
  try {
    for (let read = fs.readSync(descriptor, chunk, 0, chunk.length, null); read > 0; read = fs.readSync(descriptor, chunk, 0, chunk.length, null)) {
      if (!fitsWindows1252(decoder.write(chunk.subarray(0, read)))) return false;
    }
    return fitsWindows1252(decoder.end());
  } finally {
    fs.closeSync(descriptor);
  }
}

/** The encoding option of a PalmDOC book: calibre's default code page when it holds the whole text, else UTF-8 (see the note on PDB above). */
async function pdbEncodingArguments(run: CalibreRun, bookPath: string): Promise<readonly string[]> {
  const scanPath = path.join(run.dir, TEXT_SCAN_NAME);
  await runCalibre(run, [bookPath, scanPath]);
  if (sandboxOutputSize(scanPath) === null) throw new ConversionFailedError(`calibre wrote no text of the .${run.request.src} file.`);
  const fits = textFitsWindows1252(scanPath);
  fs.rmSync(scanPath, { force: true });
  return ['--pdb-output-encoding', fits ? PDB_ENCODING_WINDOWS_1252 : PDB_ENCODING_UTF8];
}

function readHead(filePath: string, length: number): Buffer {
  const head = Buffer.alloc(length);
  const descriptor = fs.openSync(filePath, OUTPUT_READ_FLAGS);
  try {
    return head.subarray(0, fs.readSync(descriptor, head, 0, length, 0));
  } finally {
    fs.closeSync(descriptor);
  }
}

interface OebFile {
  name: string;
  size: number;
}

/** The files of the OEB folder calibre wrote; a link, a device, more files than the archive limit or more bytes than a document may inflate to is refused. */
function listOebFiles(root: string): OebFile[] {
  const files: OebFile[] = [];
  let totalBytes = 0;
  const pending = [''];
  while (pending.length > 0) {
    const relative = pending.pop() as string;
    for (const name of fs.readdirSync(path.join(root, relative)).sort((a, b) => a.localeCompare(b))) {
      const entryPath = relative === '' ? name : `${relative}/${name}`;
      const stat = fs.lstatSync(path.join(root, entryPath));
      if (stat.isDirectory()) pending.push(entryPath);
      else if (!stat.isFile()) throw new ConversionFailedError('calibre wrote an OEB folder that holds something other than files.');
      else files.push({ name: entryPath, size: stat.size });
      totalBytes += stat.isFile() ? stat.size : 0;
      if (files.length > MAX_OEB_FILES || totalBytes > MAX_OEB_BYTES) throw new PayloadLimitError('The OEB folder is larger than a converted document may be.');
    }
  }
  return files;
}

/** Resolves manifest `image/svg+xml` item paths relative to each `.opf` file as lowercase ZIP entry names. */
function collectOpfSvgPaths(opfs: ReadonlyArray<{ path: string; xml: string }>): Set<string> {
  const paths = new Set<string>();
  for (const { path: opfPath, xml } of opfs) {
    const baseDir = path.posix.dirname(opfPath);
    for (const item of safeExtractXmlElements(xml, 'item', { maxElements: MAX_OEB_FILES })) {
      if (item.attrs['media-type']?.trim().toLowerCase() !== SVG_MEDIA_TYPE) continue;
      const href = item.attrs.href?.split('#')[0]?.trim();
      if (!href) continue;
      const resolved = resolveZipPath(baseDir === '.' ? '' : baseDir, href);
      if (resolved) paths.add(resolved.toLowerCase());
    }
  }
  return paths;
}

function isSvgEntry(entryName: string, opfSvgPaths: ReadonlySet<string>): boolean {
  return SVG_EXTENSION.test(entryName) || opfSvgPaths.has(entryName.toLowerCase());
}

function sanitizeSvgBytes(raw: Buffer): Buffer {
  return Buffer.from(sanitizeSvgDocument(raw.toString('utf8')), 'utf8');
}

function assertOebPartSize(size: number): void {
  if (size > MAX_OEB_BYTES) throw new PayloadLimitError('The OEB folder is larger than a converted document may be.');
}

function readOebOpfSvgPaths(root: string, files: readonly OebFile[]): Set<string> {
  const opfs: Array<{ path: string; xml: string }> = [];
  for (const file of files) {
    if (!OEB_PACKAGE_FILE.test(file.name)) continue;
    opfs.push({ path: file.name, xml: readSandboxOutput(path.join(root, file.name), assertOebPartSize).toString('utf8') });
  }
  return collectOpfSvgPaths(opfs);
}

/** The ZIP entries of the OEB files, streaming non-SVG entries one descriptor at a time and sanitizing SVG assets. */
function* oebZipEntries(root: string, files: readonly OebFile[], opfSvgPaths: ReadonlySet<string>): Generator<ZipEntryInput> {
  for (const { name, size } of files) {
    const filePath = path.join(root, name);
    if (isSvgEntry(name, opfSvgPaths)) {
      const sanitized = sanitizeSvgBytes(readSandboxOutput(filePath, assertOebPartSize));
      yield { name, data: sanitized, declaredSize: sanitized.length, method: 'deflate' };
      continue;
    }
    const fd = fs.openSync(filePath, OUTPUT_READ_FLAGS);
    yield { name, data: fs.createReadStream('', { fd }), declaredSize: size, method: 'auto' };
  }
}

/** Packs the OEB folder as one ZIP file and returns the path of the file. */
async function packOebFolder(folder: string, run: CalibreRun): Promise<string> {
  const { src, tgt } = run.request;
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new ConversionFailedError(`calibre wrote no OEB folder for the .${src} file.`);
  const files = listOebFiles(folder);
  if (!files.some((file) => OEB_PACKAGE_FILE.test(file.name))) throw new InvalidConversionOutputError(src, tgt);
  const opfSvgPaths = readOebOpfSvgPaths(folder, files);
  const destination = path.join(run.dir, `${OUTPUT_NAME}.${ZIP_FORMAT}`);
  await writeZipFile(destination, oebZipEntries(folder, files, opfSvgPaths));
  return destination;
}

function assertEpubOutputSize(size: number): void {
  if (size > MAX_OUTPUT_BYTES) throw new PayloadLimitError(`calibre wrote an output file of ${size} bytes, more than the ${MAX_OUTPUT_BYTES}-byte limit.`);
}

async function collectEpubOpfSvgPaths(entries: readonly ZipEntryLike[]): Promise<Set<string>> {
  const budget = new InflateBudget(MAX_DOCUMENT_INFLATE_BYTES);
  const opfs: Array<{ path: string; xml: string }> = [];
  for (const entry of entries) {
    if (!OEB_PACKAGE_FILE.test(entry.name)) continue;
    const bytes = await readZipEntryBytes(entry, { maxBytes: MAX_OEB_BYTES, budget });
    opfs.push({ path: entry.name, xml: bytes.toString('utf8') });
  }
  return collectOpfSvgPaths(opfs);
}

async function* sanitizedEpubEntries(
  entries: readonly ZipEntryLike[],
  opfSvgPaths: ReadonlySet<string>
): AsyncGenerator<ZipEntryInput> {
  const rewriteBudget = new InflateBudget(MAX_DOCUMENT_INFLATE_BYTES);
  const mimetype = entries.find((entry) => entry.name === EPUB_MIMETYPE_ENTRY);
  if (mimetype) {
    const data = await readZipEntryBytes(mimetype, { maxBytes: MAX_ZIP_MEDIA_BYTES, budget: rewriteBudget });
    yield { name: EPUB_MIMETYPE_ENTRY, data, declaredSize: data.length, method: 'store' };
  }
  for (const entry of entries) {
    if (entry.name === EPUB_MIMETYPE_ENTRY) continue;
    const raw = await readZipEntryBytes(entry, { maxBytes: MAX_ZIP_MEDIA_BYTES, budget: rewriteBudget });
    const data = isSvgEntry(entry.name, opfSvgPaths) ? sanitizeSvgBytes(raw) : raw;
    yield { name: entry.name, data, declaredSize: data.length, method: 'auto' };
  }
}

function hasEpubSignature(buffer: Buffer): boolean {
  const end = EPUB_SIGNATURE.offset + EPUB_SIGNATURE.bytes.length;
  return buffer.length >= end && buffer.subarray(EPUB_SIGNATURE.offset, end).equals(EPUB_SIGNATURE.bytes);
}

/**
 * Sanitizes any SVG entry inside a calibre-written EPUB (matched by `.svg` or by `image/svg+xml` in an `.opf` manifest).
 * Archives without SVG items stay untouched so zero recompression occurs on the fast path.
 */
async function sanitizeCalibreEpubOutput(outputPath: string, run: CalibreRun): Promise<string> {
  if (!sandboxOutputSize(outputPath)) return outputPath;
  const rawBuffer = readSandboxOutput(outputPath, assertEpubOutputSize);
  if (!hasEpubSignature(rawBuffer) || rawBuffer.lastIndexOf(ZIP_EOCD_SIGNATURE) < 0) return outputPath;

  let zip: ZipArchiveLike;
  try {
    zip = await ZipArchive.loadAsync(rawBuffer);
  } catch {
    throw new InvalidConversionOutputError(run.request.src, run.request.tgt);
  }

  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > MAX_OEB_FILES) {
    throw new PayloadLimitError(`The EPUB archive holds ${entries.length} files, more than the ${MAX_OEB_FILES} limit.`);
  }
  if (!entries.some((entry) => entry.name === EPUB_MIMETYPE_ENTRY)) {
    throw new InvalidConversionOutputError(run.request.src, run.request.tgt);
  }
  const opfSvgPaths = await collectEpubOpfSvgPaths(entries);
  if (!entries.some((entry) => isSvgEntry(entry.name, opfSvgPaths))) return outputPath;

  const sanitizedPath = path.join(run.dir, `sanitized-${OUTPUT_NAME}.${EPUB_FORMAT}`);
  await writeZipFile(sanitizedPath, sanitizedEpubEntries(entries, opfSvgPaths));
  fs.rmSync(outputPath, { force: true });
  return sanitizedPath;
}

/** Proves that the file calibre wrote is of the format asked for (the PalmDB type and creator, the LRF magic) before it is handed out. */
function assertOutputFormat(outputPath: string, src: string, tgt: string, signature: OutputSignature | undefined): void {
  if (!sandboxOutputSize(outputPath)) throw new ConversionFailedError(`calibre wrote no .${tgt} file for the .${src} file.`);
  if (signature === undefined) return;
  const head = readHead(outputPath, signature.offset + signature.bytes.length);
  if (!head.subarray(signature.offset).equals(signature.bytes)) throw new InvalidConversionOutputError(src, tgt);
}

/**
 * The targets. The PalmDB type and creator (bytes 60 to 67 of the Palm database header) of a Mobipocket book is `BOOKMOBI`,
 * of a PalmDOC book `TEXtREAd`; an LRF book starts with the UTF-16LE magic "LRF".
 */
export const CALIBRE_TARGETS: Readonly<Record<string, CalibreTarget>> = {
  // The four targets the in-process engine also writes: calibre writes them for the books only it reads (CHM, LIT, TCR) with the defaults of its writers.
  epub: { args: [], finalize: sanitizeCalibreEpubOutput, signature: EPUB_SIGNATURE },
  pdf: { args: [], drawsPages: true, signature: { offset: 0, bytes: Buffer.from('%PDF-', 'latin1') } },
  rtf: { args: [], signature: { offset: 0, bytes: Buffer.from('{\\rtf1', 'latin1') } },
  txt: { args: [] },
  mobi: { args: ['--mobi-file-type', 'old', '--no-inline-toc'], signature: MOBIPOCKET_SIGNATURE },
  azw3: { args: ['--no-inline-toc'], signature: MOBIPOCKET_SIGNATURE },
  pdb: {
    args: ['--format', 'doc'],
    prepare: pdbEncodingArguments,
    signature: { offset: PALMDB_TYPE_CREATOR_OFFSET, bytes: Buffer.from('TEXtREAd', 'latin1') },
  },
  lrf: { args: [], signature: { offset: 0, bytes: Buffer.from([0x4c, 0x00, 0x52, 0x00, 0x46, 0x00, 0x00, 0x00]) } },
  oeb: { args: [], finalize: packOebFolder, deliveredAs: ZIP_FORMAT },
};

/**
 * Writes the source as MOBI, AZW3, PDB, LRF or OEB with calibre, or a CHM, LIT or TCR book as EPUB, PDF, RTF or text. `program` is the `ebook-convert` the worker found, or null
 * when it is not installed: the pair then fails with an unavailable engine, before the source is converted.
 */
export async function convertWithCalibre(deps: CalibreDeps, request: CalibreRequest, program: string | null): Promise<WorkerConversionResult> {
  const { input, src, tgt, options, originalFilename } = request;
  if (program === null) throw calibreEngineUnavailable('ebook-convert (calibre) is not installed or not in PATH');
  const target = CALIBRE_TARGETS[tgt];
  if (!target) throw new Error(`Unsupported calibre target format: "${tgt}"`);
  const startTime = Date.now();
  return withSandboxDir(TEMP_PREFIX, async (dir) => {
    const bookPath = CALIBRE_NATIVE_SOURCES.has(src) ? stageNativeBook(input, src, dir) : await stageEpubOfSource(deps, request, dir);
    const limitMs = runTimeoutMs(options);
    const run: CalibreRun = { program, dir, environment: calibreEnvironment(dir, target.drawsPages === true), request, limitMs, deadlineAt: Date.now() + limitMs, directoryBytes: directoryLimitBytes(fs.statSync(bookPath).size) };
    const outputPath = path.join(dir, `${OUTPUT_NAME}.${tgt}`);
    const extraArguments = (await target.prepare?.(run, bookPath)) ?? [];
    await runCalibre(run, [bookPath, outputPath, ...target.args, ...extraArguments]);
    const delivered = target.finalize ? await target.finalize(outputPath, run) : outputPath;
    assertOutputFormat(delivered, src, tgt, target.signature);
    const format = target.deliveredAs ?? tgt;
    const persistedPath = await handOffOutput(delivered, format, options, Buffer.isBuffer(input) ? undefined : input);
    return createConversionResult(persistedPath, format, safeOutputStem(originalFilename), 'native-calibre', Date.now() - startTime);
  });
}

/**
 * E-book sources that LibreOffice opens first (`EBOOK_SOURCES` in `office-suite-sources.ts`) and calibre also reads
 * natively (`CALIBRE_NATIVE_SOURCES`), plus the non-calibre-only targets calibre writes for them.
 */
const CALIBRE_FALLBACK_SOURCES: ReadonlySet<string> = new Set(['pdb', 'lrf']);
const CALIBRE_FALLBACK_TARGETS: ReadonlySet<string> = new Set(['epub', 'pdf', 'rtf', 'txt']);

/** Whether a LibreOffice read refusal on this pair may fall back to calibre `ebook-convert`. */
export function isCalibreFallbackPair(source: string, target: string): boolean {
  return CALIBRE_FALLBACK_SOURCES.has(source.toLowerCase()) && CALIBRE_FALLBACK_TARGETS.has(target.toLowerCase());
}

function withCalibreFallbackChain(result: WorkerConversionResult, reason: string): WorkerConversionResult {
  const descriptors = Object.getOwnPropertyDescriptors(result);
  const chain = [...(result.fallbackChain ?? []), `native-soffice: ${reason}`];
  descriptors.fallbackChain = { value: chain, writable: true, enumerable: true, configurable: true };
  if (result.fallbackReason === undefined) {
    descriptors.fallbackReason = { value: reason, writable: true, enumerable: true, configurable: true };
  }
  return Object.create(Object.getPrototypeOf(result), descriptors) as WorkerConversionResult;
}

/**
 * Retries a PalmDB (`.pdb`) or Sony (`.lrf`) conversion with calibre when LibreOffice refuses the file as unreadable
 * (for example a PalmDOC `.pdb` produced by calibre itself). Spoofed-file errors, explicit non-calibre engine choices,
 * missing-engine errors, timeouts, and aborts are never retried. When calibre is absent or also fails on the file, the
 * original refusal stands unless calibre reports an encrypted book, payload limit, timeout, or missing sandbox.
 */
export async function retryRefusedEbookWithCalibre(
  deps: CalibreDeps,
  request: CalibreRequest,
  refusal: unknown,
  program: string | null,
  runCalibreConversion: typeof convertWithCalibre = convertWithCalibre
): Promise<WorkerConversionResult | undefined> {
  if (!isCalibreFallbackPair(request.src, request.tgt)) return undefined;
  if (request.tgt === 'pdf' && request.options.pdfStandard) return undefined;
  if (!engineAllowsRoute(request.options.engine, 'calibre') || request.options.signal?.aborted) return undefined;
  // Only fall back on plain ConversionFailedError (asUnreadableDocument), never subclasses such as SpoofedFileError or limit errors.
  if (!(refusal instanceof ConversionFailedError) || refusal.constructor !== ConversionFailedError) return undefined;
  if (program === null) return undefined;
  try {
    const converted = await runCalibreConversion(deps, request, program);
    return withCalibreFallbackChain(converted, refusal.message);
  } catch (calibreErr) {
    rethrowSandboxUnavailable(calibreErr);
    if (request.options.signal?.aborted) throw calibreErr;
    if (
      calibreErr instanceof EncryptedOfficeDocumentError ||
      calibreErr instanceof PayloadLimitError ||
      calibreErr instanceof CpuTaskTimeoutError ||
      calibreErr instanceof SvgSanitizationError
    ) {
      throw calibreErr;
    }
    return undefined;
  }
}
