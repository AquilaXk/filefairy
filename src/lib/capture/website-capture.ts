import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigVar } from '../config';
import { currentEnv } from '../config/env-parse';
import { startCaptureGate, type CaptureGate, type CaptureGateOptions } from '../security/capture-gate';
import { sandboxUnavailable } from '../security/process-sandbox';
import { OUTPUT_READ_FLAGS } from '../security/sandbox-output';
import { assertPublicOutboundUrl, OutboundRequestBlockedError } from '../security/safe-fetch';
import {
  rethrowSandboxUnavailable,
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  withWorkerSandbox,
} from '../../worker/sandbox';
import {
  ConversionFailedError,
  CpuTaskTimeoutError,
  EngineUnavailableError,
  PayloadLimitError,
  type ConversionOptions,
} from '../types';
import { validateCaptureOptions, type WebsiteCapturePdfOptions } from '../capture-options';
import { decodeHtmlInput } from '../conversions/html-encoding';
import { clampToJobRemaining } from '../conversions/job-time';
import { extractPdfPages } from '../conversions/pdf-postprocess/page-ops';
import { loadPdfLibDocument } from '../conversions/pdf-lib-load';
import { PDF_LIB_OBJECTS_PER_TICK } from '../conversions/pdf-access';
import { rgb, StandardFonts } from 'pdf-lib';
import { captureUrlProblem } from '../jobs/capture-url';
import { websiteCaptureEnabled } from './capture-flag';
import { createLogger } from '../logger';

const log = createLogger('capture/website-capture');
import { CaptureFailedError, CaptureTargetBlockedError, CaptureUnavailableError } from './website-capture-errors';

/**
 * Website capture: a public page as a PDF, a PNG or a JPEG, drawn by Chromium as Qt WebEngine, which the worker image already carries
 * (calibre depends on it; nothing is added to the image). The browser runs inside an isolated network, user, and PID namespace with
 * Landlock file confinement (`native/capture-website/capture.py`); its only route across the network namespace boundary is the gate's
 * AF_UNIX socket (`capture-gate.ts`), so every navigation, redirect, subresource, frame, fetch, and WebSocket passes the project's
 * SSRF checks and pinned-address dialing while direct TCP/UDP from Chromium fails at the kernel.
 *
 * The first address is also refused before a browser is started (`assertPublicOutboundUrl`, ports 80 and 443 only, no credentials in
 * the URL), so a request for a private address costs nothing. A page that cannot be loaded because the gate refused a hop of its
 * own navigation (a redirect to an internal address) is answered as blocked, not as a failed load.
 */

export const CAPTURE_FORMATS: ReadonlySet<string> = new Set(['pdf', 'png', 'jpg']);

const DRIVER_FILE_NAME = 'capture.py';
const PYTHON_VARIABLE = 'CAPTURE_PYTHON_PATH';
const DRIVER_VARIABLE = 'CAPTURE_DRIVER_PATH';
const GATE_DIR_PREFIX = 'easyconvert-gate-';
const GATE_SOCKET_NAME = 'g.sock';
const PYTHON_CANDIDATES = ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'];
/** Where the worker image puts the driver; a checkout runs the one in `native/`. */
const DRIVER_CANDIDATES = ['/usr/local/lib/easyconvert/capture-website.py', path.resolve(process.cwd(), 'native', 'capture-website', DRIVER_FILE_NAME)];
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 180_000;
/** Time beyond the page's own limit for the browser to start and to write the file before the process is stopped. */
const PROCESS_GRACE_MS = 20_000;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
export const MAX_OFFLINE_HTML_BYTES = 16 * 1024 * 1024;
export const MAX_OFFLINE_PDF_BYTES = MAX_OUTPUT_BYTES;
const OFFLINE_INPUT_FILENAME = 'input.html';
const MARGIN_PRESET_MM: Readonly<Record<'narrow' | 'normal' | 'wide', number>> = {
  narrow: 6,
  normal: 10,
  wide: 20,
};
const MAX_STDOUT_BYTES = 1024 * 1024;
/** Resident memory cap enforced by the sandbox RSS monitor while RLIMIT_AS stays wide enough for Chromium's V8 cage. */
const MAX_MEMORY_MB = 2048;
/** Chromium reserves tens of GiB on arm64 and ~1.4 TiB per V8 sandbox on x86_64 (policy 307/375); 2 TiB keeps the V8 cage intact while RSS is watched. */
const ADDRESS_SPACE_BYTES = 2048 * 1024 * 1024 * 1024;
/** Skip Linux piped crash collectors (apport/systemd-coredump) on Chromium faults without writing core dumps (policy 401). */
const CORE_LIMIT_BYTES = 1;
const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const MIME_TYPES: Readonly<Record<string, string>> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg' };

export type CaptureOptions = NonNullable<ConversionOptions['capture']>;

export interface WebsiteCaptureRequest {
  url: string;
  format: string;
  options?: CaptureOptions;
  signal?: AbortSignal;
  /** The time the page has to load and be drawn, in milliseconds. */
  timeoutMs?: number;
  /** Parts of the gate that a test replaces. Nothing in the product passes it. */
  gate?: CaptureGateOptions;
}

export interface WebsiteCaptureResult {
  buffer: Buffer;
  mimeType: string;
  filename: string;
  /** The URL the page ended on after its redirects. */
  finalUrl: string;
  title: string;
  /** What the capture left out, one line each. */
  warnings: string[];
}

function resolveProgram(variable: typeof PYTHON_VARIABLE | typeof DRIVER_VARIABLE, candidates: readonly string[]): string | null {
  if (currentEnv()[variable] !== undefined) {
    const named = readConfigVar(variable);
    return named && fs.existsSync(named) ? named : null;
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** Resolves the Python 3 interpreter and Chromium capture driver script, or null if either is absent. */
export function resolveCapturePrograms(): { python: string; driver: string } | null {
  const python = resolveProgram(PYTHON_VARIABLE, PYTHON_CANDIDATES);
  const driver = resolveProgram(DRIVER_VARIABLE, DRIVER_CANDIDATES);
  return python !== null && driver !== null ? { python, driver } : null;
}

/** Whether opt-in Chromium HTML-to-PDF rendering is enabled and its Python driver is present on disk. */
export function isChromeHtmlPdfAvailable(): boolean {
  return websiteCaptureEnabled() && resolveCapturePrograms() !== null;
}

/**
 * Refuses a URL the capture will not load, before anything starts: a scheme other than http and https, credentials in the address,
 * a port other than 80 and 443, or a host that is not public now (the gate checks again for every request the browser makes).
 */
export async function assertCaptureUrl(raw: string): Promise<URL> {
  const problem = captureUrlProblem(raw);
  if (problem !== undefined) throw new CaptureTargetBlockedError(problem);
  const url = new URL(raw);
  try {
    await assertPublicOutboundUrl(url.href);
  } catch (error) {
    if (error instanceof OutboundRequestBlockedError) throw new CaptureTargetBlockedError(`The address of ${url.origin} is not a public one, so it cannot be captured.`);
    throw error;
  }
  return url;
}

interface DriverReport {
  ok: boolean;
  output?: string;
  finalUrl?: string;
  title?: string;
  blocked?: string[];
  code?: string;
  detail?: string;
}

function parseReport(stdout: string): DriverReport {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  try {
    const parsed = JSON.parse(line) as DriverReport;
    return typeof parsed === 'object' && parsed !== null ? parsed : { ok: false, code: 'capture_failed' };
  } catch {
    return { ok: false, code: 'capture_failed', detail: 'The browser gave no result.' };
  }
}

function hasMagic(file: Buffer, format: string): boolean {
  const magic = { pdf: PDF_MAGIC, png: PNG_MAGIC, jpg: JPEG_MAGIC }[format];
  return magic !== undefined && file.length >= magic.length && file.subarray(0, magic.length).equals(magic);
}

/** The environment of the browser: every directory it writes is inside the directory of this capture. */
function browserEnvironment(dir: string): Record<string, string> {
  const dirs = Object.fromEntries(['home', 'config', 'cache', 'runtime'].map((name) => [name, path.join(dir, name)]));
  for (const created of Object.values(dirs)) fs.mkdirSync(created, { mode: 0o700 });
  return {
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_CACHE_HOME: dirs.cache,
    XDG_DATA_HOME: dirs.home,
    XDG_RUNTIME_DIR: dirs.runtime,
    DBUS_SESSION_BUS_ADDRESS: 'disabled:',
    QT_QPA_PLATFORM: 'offscreen',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
  };
}

function createGateSocketDir(): { gateDir: string; socketPath: string } {
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), GATE_DIR_PREFIX));
  try {
    fs.chmodSync(gateDir, 0o700);
  } catch {
    // Filesystem may ignore chmod (e.g. non-POSIX TMPDIR); mkdtempSync already applies 0o700.
  }
  return { gateDir, socketPath: path.join(gateDir, GATE_SOCKET_NAME) };
}

/**
 * Captures `request.url` as `request.format`. Throws CaptureTargetBlockedError (422) for a first address that is not public, CaptureFailedError
 * (422) for a page that cannot be loaded or drawn (a redirect to an internal name or address is one: it is not told apart from a name that
 * does not resolve), CpuTaskTimeoutError (422) past the time
 * limit, and EngineUnavailableError (503) on a worker without the browser.
 */
export async function captureWebsite(request: WebsiteCaptureRequest): Promise<WebsiteCaptureResult> {
  const format = request.format;
  if (!websiteCaptureEnabled()) throw new CaptureUnavailableError();
  if (!CAPTURE_FORMATS.has(format)) throw new CaptureFailedError(`A page is captured as pdf, png or jpg, not "${format}".`);
  const parsedUrl = await assertCaptureUrl(request.url);
  validateCaptureOptions(request.options, parsedUrl);
  return runCapture(parsedUrl, request);
}

/** The capture of an address that has been checked: the browser, the gate and the report. Exported for the test of the real browser on a machine of its own. */
export async function runCapture(url: URL, request: WebsiteCaptureRequest): Promise<WebsiteCaptureResult> {
  const format = request.format;
  validateCaptureOptions(request.options, url);
  const python = resolveProgram(PYTHON_VARIABLE, PYTHON_CANDIDATES);
  const driver = resolveProgram(DRIVER_VARIABLE, DRIVER_CANDIDATES);
  if (python === null || driver === null) throw new EngineUnavailableError('capture-website', 'The browser driver or its Python interpreter is not installed.');
  request.signal?.throwIfAborted();

  const timeoutMs = Math.min(request.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  let gateDir: string | undefined;
  let gate: CaptureGate | undefined;
  try {
    try {
      const created = createGateSocketDir();
      gateDir = created.gateDir;
      gate = await startCaptureGate({ socketPath: created.socketPath, ...request.gate });
    } catch (error) {
      if (request.gate?.socketPath === undefined) {
        const message = error instanceof Error ? error.message : String(error);
        throw sandboxUnavailable(`Website capture gate socket could not be created (${message}).`);
      }
      throw error;
    }
    const proxySocket = gate.socketPath;
    return await withWorkerSandbox(
      async (sandbox) => {
        const outputName = `capture.${format}`;
        const requestFile = path.join(sandbox.sandboxDir, 'request.json');
        fs.writeFileSync(
          requestFile,
          JSON.stringify({ ...request.options, url: url.href, format, proxySocket, proxyPort: undefined, timeoutMs, output: outputName })
        );
        let stdout: string;
        try {
          const run = await sandbox.execute(python, ['-I', driver, requestFile], {
            timeoutMs: timeoutMs + PROCESS_GRACE_MS,
            maxBuffer: MAX_STDOUT_BYTES,
            maxFileSize: MAX_OUTPUT_BYTES,
            memoryLimitMb: MAX_MEMORY_MB,
            rlimits: { asBytes: ADDRESS_SPACE_BYTES, coreBytes: CORE_LIMIT_BYTES },
            env: browserEnvironment(sandbox.sandboxDir),
            readDirs: [driver],
            allowLoopbackTcp: true,
            signal: request.signal,
          });
          stdout = run.stdout.toString('utf-8');
        } catch (error) {
          rethrowSandboxUnavailable(error);
          if (error instanceof SandboxedTimeoutError) throw new CpuTaskTimeoutError('website capture', timeoutMs);
          if (error instanceof SandboxedBufferLimitError || error instanceof SandboxedMemoryLimitError) throw new CaptureFailedError('The page used more output or memory than a capture may.');
          if (error instanceof SandboxedProcessError) throw new CaptureFailedError('The browser stopped before it drew the page.');
          throw error;
        }
        return await finish({
          report: parseReport(stdout),
          dir: sandbox.sandboxDir,
          format,
          refusals: gate!.refusals,
          url,
          timeoutMs,
          options: request.options,
        });
      }
    );
  } finally {
    await gate?.close();
    if (gateDir !== undefined) fs.rmSync(gateDir, { recursive: true, force: true });
  }
}

/**
 * The bytes of the file the browser wrote, by the name this run gave it. The browser runs on page content, so the name may be a link to a
 * file of the worker: it is opened without following a link and must be a regular file.
 */
function readCapturedFile(file: string, maxBytes: number = MAX_OUTPUT_BYTES): Buffer {
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, OUTPUT_READ_FLAGS);
  } catch {
    throw new CaptureFailedError('The browser wrote no file.');
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new CaptureFailedError('The browser wrote no file.');
    if (stat.size > maxBytes) {
      throw new PayloadLimitError(`Rendered output is ${stat.size} bytes, which exceeds the ${maxBytes}-byte limit.`);
    }
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Whether the gate refused the address, the port or the name of a request, as against a limit or a failure to connect. A name that does
 * not resolve counts with one that resolves to a private address: told apart, a page that redirects to a name of its choice would
 * show which internal host names exist.
 */
function isAddressRefusal(refusal: { reason: string }): boolean {
  return refusal.reason === 'blocked' || refusal.reason === 'port' || refusal.reason === 'unresolved';
}

/** One line for the operator: the host of the hop that the gate refused and why. The address asked for is its origin; its path and query are not logged. */
function logNavigationRefusal(url: URL, refusal: { host: string; port: number; reason: string }): void {
  log.warn('capture-navigation-refused', {
    event: 'capture-navigation-refused',
    origin: url.origin,
    host: refusal.host,
    port: refusal.port,
    reason: refusal.reason,
  });
}

/** Renders a sanitized header/footer template string by substituting Chrome-standard tokens and stripping HTML tags. */
export function renderCaptureTemplateText(
  template: string,
  ctx: { pageNumber: number; totalPages: number; title: string; url: string; date: string }
): string {
  const substituted = template
    .replace(/<span[^>]*class=["'][^"']*\bpageNumber\b[^"']*["'][^>]*>.*?<\/span>/gi, String(ctx.pageNumber))
    .replace(/<span[^>]*class=["'][^"']*\btotalPages\b[^"']*["'][^>]*>.*?<\/span>/gi, String(ctx.totalPages))
    .replace(/<span[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>.*?<\/span>/gi, ctx.title)
    .replace(/<span[^>]*class=["'][^"']*\burl\b[^"']*["'][^>]*>.*?<\/span>/gi, ctx.url)
    .replace(/<span[^>]*class=["'][^"']*\bdate\b[^"']*["'][^>]*>.*?<\/span>/gi, ctx.date)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Restrict to WinAnsi-safe ASCII printable range for StandardFonts.Helvetica.
  return substituted.replace(/[^\x20-\x7e]/g, ' ').slice(0, 240);
}

/** Applies PDF `pageRanges` and `displayHeaderFooter` (`headerTemplate`/`footerTemplate`) post-processing to a captured PDF. */
export async function postProcessCapturedPdf(
  pdfBuffer: Buffer,
  options: CaptureOptions | undefined,
  meta: { title: string; url: string }
): Promise<Buffer> {
  const pdfOpts = options?.pdf;
  if (!pdfOpts) return pdfBuffer;
  let result = pdfBuffer;
  if (pdfOpts.pageRanges) {
    result = await extractPdfPages(result, pdfOpts.pageRanges);
  }
  if (pdfOpts.displayHeaderFooter) {
    const headerTpl = pdfOpts.headerTemplate ?? '<span class="title"></span>';
    const footerTpl = pdfOpts.footerTemplate ?? '<span class="pageNumber"></span> / <span class="totalPages"></span>';
    const doc = await loadPdfLibDocument(result, { updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pages = doc.getPages();
    const totalPages = pages.length;
    const dateStr = new Date().toISOString().slice(0, 10);
    const fontSize = 8;
    const color = rgb(0.35, 0.35, 0.35);
    for (let i = 0; i < totalPages; i++) {
      const page = pages[i];
      const { width, height } = page.getSize();
      const ctx = { pageNumber: i + 1, totalPages, title: meta.title, url: meta.url, date: dateStr };
      const headerText = renderCaptureTemplateText(headerTpl, ctx);
      if (headerText.length > 0) {
        const tw = font.widthOfTextAtSize(headerText, fontSize);
        page.drawText(headerText, { x: Math.max(18, (width - tw) / 2), y: Math.max(10, height - 18), size: fontSize, font, color });
      }
      const footerText = renderCaptureTemplateText(footerTpl, ctx);
      if (footerText.length > 0) {
        const tw = font.widthOfTextAtSize(footerText, fontSize);
        page.drawText(footerText, { x: Math.max(18, (width - tw) / 2), y: 10, size: fontSize, font, color });
      }
    }
    result = Buffer.from(await doc.save({ objectsPerTick: PDF_LIB_OBJECTS_PER_TICK }));
  }
  return result;
}

async function finish(ctx: {
  report: DriverReport;
  dir: string;
  format: string;
  refusals: ReadonlyArray<{ host: string; port: number; reason: string }>;
  url: URL;
  timeoutMs: number;
  options?: CaptureOptions;
}): Promise<WebsiteCaptureResult> {
  const { report, dir, format, refusals, url, timeoutMs, options } = ctx;
  if (!report.ok) {
    if (report.code === 'timeout') throw new CpuTaskTimeoutError('website capture', timeoutMs);
    // A refusal at a hop of the page's own navigation (a redirect to an internal name or address) answers like any other load that
    // fails: the reason for it (a private address, a name that does not resolve) stays in the log of the worker.
    const navigation = report.code === 'load_failed' ? refusals.find(isAddressRefusal) : undefined;
    if (navigation) logNavigationRefusal(url, navigation);
    throw new CaptureFailedError(report.code === 'load_failed' ? `The page at ${url.origin} could not be loaded.` : `The page at ${url.origin} could not be drawn.`);
  }
  let buffer = readCapturedFile(path.join(dir, `capture.${format}`));
  if (!hasMagic(buffer, format)) throw new CaptureFailedError(`The browser wrote a file that is not a ${format.toUpperCase()}.`);
  const finalUrl = report.finalUrl ?? url.href;
  const title = report.title ?? '';
  if (format === 'pdf' && (options?.pdf?.pageRanges || options?.pdf?.displayHeaderFooter)) {
    buffer = await postProcessCapturedPdf(buffer, options, { title, url: finalUrl });
  }
  const warnings: string[] = [];
  const blocked = refusals.filter(isAddressRefusal);
  if (blocked.length > 0) warnings.push(`${blocked.length} request(s) of the page to addresses that are not public or do not resolve were refused and left out.`);
  if (report.blocked && report.blocked.length > 0) warnings.push(`${report.blocked.length} request(s) of the page for a resource that is not on the web (file, ftp, ...) were refused.`);
  return {
    buffer,
    mimeType: MIME_TYPES[format],
    filename: `${safeName(url)}.${format}`,
    finalUrl,
    title,
    warnings,
  };
}

/** A file name from the host and path of the URL: letters, digits, dots and dashes only. */
function safeName(url: URL): string {
  const collapsed = `${url.hostname}${url.pathname}`.replace(/[^A-Za-z0-9.-]+/g, '-');
  let start = 0;
  while (start < collapsed.length && collapsed.charCodeAt(start) === 0x2d) start++;
  let end = collapsed.length;
  while (end > start && collapsed.charCodeAt(end - 1) === 0x2d) end--;
  const base = collapsed.slice(start, end).slice(0, 80);
  return base === '' ? 'capture' : base;
}

export interface OfflineHtmlPdfRequest {
  /** Raw HTML bytes or decoded HTML markup to render offline. */
  html: Buffer | string;
  /** Document title fallback for optional PDF header/footer templates. */
  title?: string;
  options?: ConversionOptions;
  signal?: AbortSignal;
  /** Explicit per-render timeout ceiling in milliseconds (clamped to job deadline and MAX_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Override maximum output PDF size in bytes (bounded by MAX_OFFLINE_PDF_BYTES). */
  maxOutputBytes?: number;
}

export interface OfflineHtmlPdfResult {
  buffer: Buffer;
  title: string;
  warnings: string[];
}

function buildOfflinePdfSpec(options: ConversionOptions | undefined): WebsiteCapturePdfOptions {
  const capturePdf = options?.capture?.pdf;
  const presetMargin = options?.margin ? MARGIN_PRESET_MM[options.margin] : undefined;
  return {
    ...(presetMargin !== undefined ? { margin: presetMargin } : {}),
    ...(options?.orientation !== undefined ? { landscape: options.orientation === 'landscape' } : {}),
    ...capturePdf,
  };
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function normalizeOfflineHtmlBytes(html: Buffer | string): Buffer {
  const rawBytes = Buffer.isBuffer(html) ? html.byteLength : Buffer.byteLength(html, 'utf-8');
  if (rawBytes > MAX_OFFLINE_HTML_BYTES) {
    throw new PayloadLimitError(
      `HTML input is ${rawBytes} bytes, which exceeds the ${MAX_OFFLINE_HTML_BYTES}-byte Chromium offline rendering limit.`
    );
  }
  const decoded = Buffer.isBuffer(html) ? decodeHtmlInput(html) : html;
  const utf8 = Buffer.from(decoded, 'utf-8');
  const withBom = utf8.length >= 3 && utf8.subarray(0, 3).equals(UTF8_BOM) ? utf8 : Buffer.concat([UTF8_BOM, utf8]);
  if (withBom.byteLength > MAX_OFFLINE_HTML_BYTES) {
    throw new PayloadLimitError(
      `Decoded HTML input is ${withBom.byteLength} bytes, which exceeds the ${MAX_OFFLINE_HTML_BYTES}-byte Chromium offline rendering limit.`
    );
  }
  return withBom;
}

function resolveOfflinePdfTimeoutMs(request: OfflineHtmlPdfRequest): number {
  const requested = request.timeoutMs ?? request.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bounded = Math.max(1000, Math.min(requested, MAX_TIMEOUT_MS));
  return clampToJobRemaining(request.options, bounded);
}

function mapOfflineDriverFailure(report: DriverReport, timeoutMs: number): never {
  if (report.code === 'engine_unavailable') {
    throw new EngineUnavailableError('Chromium', report.detail || 'Qt WebEngine (Chromium) is not installed on this deployment.');
  }
  if (report.code === 'timeout') {
    throw new CpuTaskTimeoutError('Chromium HTML to PDF', timeoutMs);
  }
  if (report.code === 'output_too_large') {
    throw new PayloadLimitError(report.detail || 'The rendered PDF exceeded the maximum output byte limit.');
  }
  throw new ConversionFailedError(report.detail || 'Chromium could not render the HTML document to PDF.');
}

/**
 * Renders a local HTML document to PDF with Chromium (Qt WebEngine) under strict offline isolation:
 * no network proxy or loopback relay, kernel network namespace isolation, `--host-resolver-rules="MAP * ~NOTFOUND"`,
 * URL/navigation blocking of every external scheme and every `file://` path outside the single staged input file,
 * and JavaScript disabled by default. Fails closed when Chromium is disabled or unavailable without silent fallback.
 */
export async function renderHtmlToPdfWithChromium(request: OfflineHtmlPdfRequest): Promise<OfflineHtmlPdfResult> {
  if (!websiteCaptureEnabled()) {
    throw new EngineUnavailableError('Chromium', 'Chromium HTML-to-PDF rendering is disabled on this server.');
  }
  const programs = resolveCapturePrograms();
  if (programs === null) {
    throw new EngineUnavailableError('Chromium', 'The browser driver or its Python interpreter is not installed.');
  }
  const signal = request.signal ?? request.options?.signal;
  signal?.throwIfAborted();
  if (request.options?.capture !== undefined) {
    validateCaptureOptions(request.options.capture);
  }
  const htmlBytes = normalizeOfflineHtmlBytes(request.html);
  const timeoutMs = resolveOfflinePdfTimeoutMs(request);
  const maxOutputBytes = Math.max(1024, Math.min(request.maxOutputBytes ?? MAX_OFFLINE_PDF_BYTES, MAX_OFFLINE_PDF_BYTES));
  const pdfSpec = buildOfflinePdfSpec(request.options);

  return withWorkerSandbox(async (sandbox) => {
    const inputPath = path.join(sandbox.sandboxDir, OFFLINE_INPUT_FILENAME);
    const outputName = 'capture.pdf';
    const requestFile = path.join(sandbox.sandboxDir, 'request.json');
    fs.writeFileSync(inputPath, htmlBytes, { mode: 0o600 });
    fs.writeFileSync(
      requestFile,
      JSON.stringify({
        mode: 'offline_html',
        inputFile: OFFLINE_INPUT_FILENAME,
        format: 'pdf',
        javascriptEnabled: false,
        timeoutMs,
        maxOutputBytes,
        pdf: pdfSpec,
        output: outputName,
      }),
      { mode: 0o600 }
    );

    let stdout: string;
    try {
      const run = await sandbox.execute(programs.python, ['-I', programs.driver, requestFile], {
        timeoutMs: timeoutMs + PROCESS_GRACE_MS,
        maxBuffer: MAX_STDOUT_BYTES,
        maxFileSize: maxOutputBytes,
        memoryLimitMb: MAX_MEMORY_MB,
        rlimits: { asBytes: ADDRESS_SPACE_BYTES, coreBytes: CORE_LIMIT_BYTES },
        env: browserEnvironment(sandbox.sandboxDir),
        readDirs: [programs.driver],
        networkIsolated: true,
        allowLoopbackTcp: false,
        signal,
      });
      stdout = run.stdout.toString('utf-8');
    } catch (error) {
      rethrowSandboxUnavailable(error);
      if (error instanceof SandboxedTimeoutError) throw new CpuTaskTimeoutError('Chromium HTML to PDF', timeoutMs);
      if (error instanceof SandboxedBufferLimitError || error instanceof SandboxedMemoryLimitError) {
        throw new PayloadLimitError('The HTML document exceeded Chromium output or memory limits.');
      }
      if (error instanceof SandboxedProcessError) {
        if (
          error.signal === 'SIGXFSZ' ||
          /File too large|File size limit exceeded|EFBIG|Errno 27/i.test(error.stderr ?? '')
        ) {
          throw new PayloadLimitError('The HTML document exceeded Chromium output size limits.');
        }
        throw new ConversionFailedError('Chromium stopped before it finished rendering the HTML to PDF.');
      }
      throw error;
    }

    const report = parseReport(stdout);
    if (!report.ok) mapOfflineDriverFailure(report, timeoutMs);

    let buffer = readCapturedFile(path.join(sandbox.sandboxDir, outputName), maxOutputBytes);
    if (!hasMagic(buffer, 'pdf')) {
      throw new ConversionFailedError('Chromium wrote output that is not a valid PDF document.');
    }
    const title = report.title || request.title || '';
    if (pdfSpec.pageRanges || pdfSpec.displayHeaderFooter) {
      buffer = await postProcessCapturedPdf(buffer, { ...request.options?.capture, pdf: pdfSpec }, { title, url: '' });
    }
    const warnings: string[] = [];
    if (report.blocked && report.blocked.length > 0) {
      warnings.push(
        `${report.blocked.length} blocked external or local resource request(s) were refused during offline Chromium HTML rendering.`
      );
    }
    return { buffer, title, warnings };
  });
}
