/**
 * Shared runtime helpers, cleanup registry, governor integration, and independent CLI validators
 * for deep production test suites (`bench/production/suite/*`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JOB_POLL_INTERVAL_MS, JOB_POLL_TIMEOUT_MS, MAX_BUSY_RETRIES } from '../config';
import { type RawReply, scrubSecret } from '../client';
import { StopRun } from '../protect';
import { defaultResolver } from '../../tools';
import type { CaseStatus, SuiteCaseResult, SuiteContext, SuiteName, SuiteRunSummary } from './types';

export interface CaseOutcome {
  status?: CaseStatus;
  httpStatus?: number;
  detail?: string;
  validation?: string;
  creditsDelta?: number;
}

/** Thrown ONLY when a feature is explicitly disabled by server configuration (e.g. `capture.website.enabled === false`). */
export class SkipCaseError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'SkipCaseError';
  }
}

/** Thrown when a required local CLI validation tool is not installed. Never silently passes. */
export class MissingValidatorToolError extends Error {
  constructor(toolName: string) {
    super(`Required independent validator CLI tool "${toolName}" is not installed on PATH`);
    this.name = 'MissingValidatorToolError';
  }
}

export class CleanupRegistry {
  private readonly entries: Array<{ label: string; fn: () => Promise<void> }> = [];

  track(label: string, fn: () => Promise<void>): void {
    this.entries.push({ label, fn });
  }

  /** Executes registered cleanups in reverse (LIFO) order, scrubbing `apiKey` from any recorded error. */
  async runAll(apiKey: string, log?: (msg: string) => void): Promise<string[]> {
    const errors: string[] = [];
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      try {
        await entry.fn();
      } catch (error) {
        const msg = scrubSecret(error instanceof Error ? error.message : String(error), apiKey);
        errors.push(`${entry.label}: ${msg}`);
        log?.(`[cleanup-error] ${entry.label}: ${msg}`);
      }
    }
    this.entries.length = 0;
    return errors;
  }
}

/** Creates a suite-scoped child context that collects cleanup callbacks for this suite and also forwards if desired. */
export function createScopedSuiteContext(ctx: SuiteContext): { scopedCtx: SuiteContext; registry: CleanupRegistry } {
  const registry = new CleanupRegistry();
  const scopedCtx: SuiteContext = {
    ...ctx,
    trackCleanup: (label: string, fn: () => Promise<void>) => {
      registry.track(label, fn);
    },
  };
  return { scopedCtx, registry };
}

/** Executes a single test case with timing, structured capture, and secret scrubbing. Never swallows failures. */
export async function runCase(
  ctx: SuiteContext,
  suite: SuiteName,
  id: string,
  title: string,
  fn: () => Promise<CaseOutcome | void>
): Promise<SuiteCaseResult> {
  const started = performance.now();
  try {
    const outcome = (await fn()) ?? {};
    const status: CaseStatus = outcome.status ?? 'pass';
    const result: SuiteCaseResult = {
      suite,
      id,
      title,
      status,
      durationMs: Math.round(performance.now() - started),
      ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
      ...(outcome.detail !== undefined ? { detail: scrubSecret(outcome.detail, ctx.apiKey) } : {}),
      ...(outcome.validation !== undefined ? { validation: scrubSecret(outcome.validation, ctx.apiKey) } : {}),
      ...(outcome.creditsDelta !== undefined ? { creditsDelta: outcome.creditsDelta } : {}),
    };
    ctx.log(`[${suite}] ${status.toUpperCase()} ${id} (${result.durationMs}ms)${result.validation ? ` — ${result.validation}` : ''}`);
    return result;
  } catch (error) {
    if (error instanceof StopRun) throw error;
    const durationMs = Math.round(performance.now() - started);
    if (error instanceof SkipCaseError) {
      const result: SuiteCaseResult = {
        suite,
        id,
        title,
        status: 'skip',
        durationMs,
        ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
        detail: scrubSecret(error.message, ctx.apiKey),
      };
      ctx.log(`[${suite}] SKIP ${id} (${durationMs}ms) — ${result.detail}`);
      return result;
    }
    const errText = scrubSecret(error instanceof Error ? error.message : String(error), ctx.apiKey);
    const result: SuiteCaseResult = {
      suite,
      id,
      title,
      status: 'fail',
      durationMs,
      error: errText,
    };
    ctx.log(`[${suite}] FAIL ${id} (${durationMs}ms) — ${errText}`);
    return result;
  }
}

export function buildSuiteSummary(
  suite: SuiteName,
  startedAtIso: string,
  startedMs: number,
  cases: readonly SuiteCaseResult[],
  cleanupErrors: readonly string[]
): SuiteRunSummary {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const c of cases) {
    if (c.status === 'pass') passed += 1;
    else if (c.status === 'fail') failed += 1;
    else skipped += 1;
  }
  return {
    suite,
    startedAt: startedAtIso,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - startedMs),
    passed,
    failed,
    skipped,
    cases,
    cleanupErrors,
  };
}

/** Parses `X-RateLimit-Remaining` header if present and numeric. */
export function parseRateLimitRemaining(headers: Headers): number | null {
  const raw = headers.get('x-ratelimit-remaining');
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/**
 * Executes a billable or non-billable HTTP request under `ctx.governor` protection:
 * enforces credit reserve/budget, honours 429/503 Retry-After pauses, trips consecutive-5xx breaker,
 * and stops on unexpected 401/403 (unless `allowAuthFailure` is true for negative auth tests).
 */
export async function governedCall<T extends RawReply>(
  ctx: SuiteContext,
  cost: number,
  send: () => Promise<T>,
  opts?: { allowAuthFailure?: boolean; retryBusy?: boolean }
): Promise<T> {
  const retryBusy = opts?.retryBusy ?? true;
  let lastReply: T | null = null;
  for (let attempt = 0; attempt <= (retryBusy ? MAX_BUSY_RETRIES : 0); attempt++) {
    await ctx.governor.admit(cost, { retry: attempt > 0 });
    let reply: T;
    try {
      reply = await send();
    } catch (error) {
      ctx.governor.settle(cost, false);
      ctx.governor.serverFailed(error instanceof Error ? error.message : String(error));
      throw error;
    }
    lastReply = reply;
    const remaining = parseRateLimitRemaining(reply.headers);
    if ((reply.status === 401 || reply.status === 403) && opts?.allowAuthFailure !== true) {
      ctx.governor.settle(cost, false);
      ctx.governor.rejectedKey(reply.status);
    }
    if ((reply.status === 429 || reply.status === 503) && retryBusy && attempt < MAX_BUSY_RETRIES) {
      const retryAfter = reply.headers.get('retry-after');
      if (reply.status === 429 || retryAfter !== null) {
        const pauseMs = ctx.governor.busy(reply.status, retryAfter, attempt);
        ctx.log(`[governor] HTTP ${reply.status} waiting ${Math.round(pauseMs / 1000)}s (attempt ${attempt + 1})`);
        continue;
      }
    }
    const charged = cost > 0 && reply.status >= 200 && reply.status < 300;
    ctx.governor.settle(cost, charged);
    if (reply.status >= 500) {
      ctx.governor.serverFailed(`HTTP ${reply.status}`);
    } else {
      ctx.governor.succeeded(remaining);
    }
    return reply;
  }
  ctx.governor.settle(cost, false);
  return lastReply!;
}

/** Reads the current account remaining credits from `GET /api/keys/usage`. Returns `null` if unavailable. */
export async function readCreditsRemaining(ctx: SuiteContext): Promise<number | null> {
  const res = await ctx.client.requestJson<{
    success?: boolean;
    usage?: { remaining?: number; used?: number; dailyLimit?: number };
  }>({
    method: 'GET',
    path: '/api/keys/usage',
    auth: true,
    timeoutMs: 20_000,
  });
  if (res.status !== 200 || !res.json?.usage) return null;
  const remaining = res.json.usage.remaining;
  return typeof remaining === 'number' && Number.isFinite(remaining) ? remaining : null;
}

/** Safely extracts a decoded storage key from `/api/storage/file/<key>` (handling URL-encoded `%2F`) or returns a raw key. */
export function extractStorageKey(downloadUrlOrKey: string): string {
  const prefix = '/api/storage/file/';
  const raw = downloadUrlOrKey.startsWith(prefix)
    ? downloadUrlOrKey.slice(prefix.length)
    : downloadUrlOrKey.replace(/^\/+/, '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Registers a storage key or `/api/storage/file/...` URL for automatic `DELETE` cleanup in `finally`. */
export function trackStorageCleanup(ctx: SuiteContext, keyOrUrl: string, label?: string): void {
  const key = extractStorageKey(keyOrUrl);
  if (!key) return;
  const deleteTarget = keyOrUrl.startsWith('/api/storage/file/') ? keyOrUrl : encodeURIComponent(key);
  ctx.trackCleanup(label ?? `storage:${key}`, async () => {
    const res = await ctx.client.deleteStorageKey(deleteTarget);
    if (res.status !== 200 && res.status !== 204 && res.status !== 404 && res.status !== 410) {
      throw new Error(`DELETE /api/storage/file/${key} returned HTTP ${res.status}`);
    }
  });
}

/** Registers a `/api/v1/jobs/{id}` job for automatic `DELETE` cleanup in `finally`. */
export function trackJobCleanup(ctx: SuiteContext, jobId: string): void {
  if (!jobId) return;
  ctx.trackCleanup(`job:${jobId}`, async () => {
    const res = await ctx.client.requestRaw({
      method: 'DELETE',
      path: `/api/v1/jobs/${encodeURIComponent(jobId)}`,
      auth: true,
      timeoutMs: 30_000,
    });
    if (res.status !== 200 && res.status !== 204 && res.status !== 404) {
      throw new Error(`DELETE /api/v1/jobs/${jobId} returned HTTP ${res.status}`);
    }
  });
}

export interface PolledJobResult {
  readonly status: string;
  readonly httpStatus: number;
  readonly body: Record<string, unknown>;
}

const TERMINAL_JOB_STATES = new Set(['completed', 'failed', 'cancelled']);

/** Polls a job status endpoint (`/api/v1/jobs/{id}` or `/api/tools/jobs/{id}`) until terminal or timeout. */
export async function pollJobUntilTerminal(
  ctx: SuiteContext,
  statusPath: string,
  opts?: { timeoutMs?: number; intervalMs?: number }
): Promise<PolledJobResult> {
  const timeoutMs = opts?.timeoutMs ?? Math.min(JOB_POLL_TIMEOUT_MS, 180_000);
  const intervalMs = opts?.intervalMs ?? JOB_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let lastHttp = 0;
  let lastBody: Record<string, unknown> = {};
  let lastStatus = 'unknown';

  while (Date.now() < deadline) {
    const res = await ctx.client.requestJson<Record<string, unknown>>({
      method: 'GET',
      path: statusPath,
      auth: true,
      timeoutMs: 30_000,
    });
    lastHttp = res.status;
    if (res.status >= 500) {
      ctx.governor.serverFailed(`GET ${statusPath} -> HTTP ${res.status}`);
      throw new Error(`Polling ${statusPath} returned HTTP ${res.status}`);
    }
    if (res.status === 404) {
      throw new Error(`Job status ${statusPath} returned HTTP 404`);
    }
    if (res.json && typeof res.json === 'object') {
      lastBody = res.json;
      const st = typeof res.json.status === 'string' ? res.json.status : typeof res.json.state === 'string' ? res.json.state : 'unknown';
      lastStatus = st;
      if (TERMINAL_JOB_STATES.has(st)) {
        return { status: st, httpStatus: res.status, body: res.json };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Job ${statusPath} did not reach terminal state within ${timeoutMs}ms (last=${lastStatus}, http=${lastHttp}, body=${JSON.stringify(lastBody).slice(0, 200)})`);
}

/** Resolves a sample file via `ctx.deepSamplePath(id)` first, then optional repo-relative fallbacks. */
export function resolveSampleBytes(
  ctx: SuiteContext,
  deepId: string,
  repoFallbacks: readonly string[] = []
): { path: string; bytes: Buffer; filename: string } {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const candidates: string[] = [];
  try {
    const p = ctx.deepSamplePath(deepId);
    if (p) candidates.push(p);
  } catch {
    // Fall through to repo fallbacks when deep sample id is not present in deep-samples cache.
  }
  for (const rel of repoFallbacks) {
    candidates.push(path.isAbsolute(rel) ? rel : path.join(repoRoot, rel));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { path: candidate, bytes: fs.readFileSync(candidate), filename: path.basename(candidate) };
    }
  }
  throw new Error(`Sample "${deepId}" not found (checked deep-samples and fallbacks: ${repoFallbacks.join(', ')})`);
}

/** Helper to assert a condition and throw an informative error when false. */
export function assertCond(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Returns a short scrubbed preview of a response body for diagnostics. */
export function bodySnippet(reply: RawReply, apiKey = '', maxChars = 240): string {
  const text = reply.body.toString('utf8').replace(/\s+/g, ' ').trim();
  return scrubSecret(text.length > maxChars ? `${text.slice(0, maxChars)}…` : text, apiKey);
}

/* -------------------------------------------------------------------------- */
/* Independent CLI Validation Helpers (Zero Silent Passes!)                    */
/* -------------------------------------------------------------------------- */

const TOOL_RESOLVER = defaultResolver(process.env);
const CLI_TIMEOUT_MS = 20_000;

export function resolveCliTool(name: string): string | null {
  return TOOL_RESOLVER(name);
}

function requireCliTool(name: string, strictTools: boolean): string {
  const bin = resolveCliTool(name);
  if (bin) return bin;
  if (strictTools) throw new MissingValidatorToolError(name);
  throw new MissingValidatorToolError(name);
}

function withTempFile<T>(prefix: string, ext: string, buf: Buffer, fn: (filePath: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const safeExt = ext.startsWith('.') ? ext : `.${ext}`;
  const filePath = path.join(dir, `sample${safeExt}`);
  try {
    fs.writeFileSync(filePath, buf);
    return fn(filePath, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function execCli(bin: string, args: readonly string[], timeoutMs = CLI_TIMEOUT_MS): { stdout: string; stderr: string; exitCode: number } {
  try {
    const out = execFileSync(bin, [...args], {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout: out, stderr: '', exitCode: 0 };
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const stdout = typeof err.stdout === 'string' ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : '';
    return { stdout, stderr: stderr || err.message || 'CLI execution failed', exitCode: typeof err.status === 'number' ? err.status : 1 };
  }
}

export interface PdfValidationResult {
  readonly pages: number;
  readonly encrypted: boolean;
  readonly pageRot: number | null;
  readonly title: string | null;
  readonly author: string | null;
  readonly subject: string | null;
  readonly text: string;
  readonly qpdfOk: boolean;
  readonly qpdfDetail: string;
  readonly rawInfo: string;
}

/** Independently validates a PDF using `pdfinfo`, `pdftotext`, and `qpdf --check`. */
export function validatePdf(
  buf: Buffer,
  opts?: { strictTools?: boolean; password?: string; allowEncrypted?: boolean }
): PdfValidationResult {
  const strict = opts?.strictTools ?? true;
  if (buf.length < 8 || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error(`Invalid PDF magic bytes (size=${buf.length})`);
  }
  const pdfinfoBin = requireCliTool('pdfinfo', strict);
  const pdftotextBin = requireCliTool('pdftotext', strict);
  const qpdfBin = requireCliTool('qpdf', strict);

  return withTempFile('ec-val-pdf-', '.pdf', buf, (filePath) => {
    const infoArgs = opts?.password ? ['-upw', opts.password, filePath] : [filePath];
    const info = execCli(pdfinfoBin, infoArgs);
    const encCheck = execCli(qpdfBin, ['--is-encrypted', filePath]);
    const isEncryptedByQpdf = encCheck.exitCode === 0;

    if (info.exitCode !== 0 && !(opts?.allowEncrypted && isEncryptedByQpdf)) {
      throw new Error(`pdfinfo failed (exit ${info.exitCode}): ${info.stderr.trim()}`);
    }

    const rawInfo = info.stdout;
    const pagesMatch = /^Pages:\s+(\d+)/m.exec(rawInfo);
    const encMatch = /^Encrypted:\s+(.+)$/m.exec(rawInfo);
    const rotMatch = /^Page rot:\s+(-?\d+)/m.exec(rawInfo);
    const titleMatch = /^Title:\s+(.+)$/m.exec(rawInfo);
    const authorMatch = /^Author:\s+(.+)$/m.exec(rawInfo);
    const subjectMatch = /^Subject:\s+(.+)$/m.exec(rawInfo);

    const encrypted = isEncryptedByQpdf || (encMatch !== null && !/^no\b/i.test(encMatch[1].trim()));
    const pages = pagesMatch ? Number(pagesMatch[1]) : 0;

    if (!opts?.allowEncrypted && pages < 1) {
      throw new Error(`pdfinfo reported ${pages} pages`);
    }

    let text = '';
    if (!encrypted || opts?.password) {
      const textArgs = opts?.password ? ['-upw', opts.password, filePath, '-'] : [filePath, '-'];
      const txt = execCli(pdftotextBin, textArgs);
      if (txt.exitCode === 0) text = txt.stdout;
    }

    const qpdfArgs = opts?.password ? [`--password=${opts.password}`, '--check', filePath] : ['--check', filePath];
    const qpdf = execCli(qpdfBin, qpdfArgs);
    // qpdf exit code 0 = no errors/warnings, 3 = warnings only (still valid PDF), 2 = errors (or encrypted without password)
    const qpdfOk = qpdf.exitCode === 0 || qpdf.exitCode === 3 || (Boolean(opts?.allowEncrypted) && encrypted);
    if (!qpdfOk) {
      throw new Error(`qpdf --check failed (exit ${qpdf.exitCode}): ${(qpdf.stderr || qpdf.stdout).trim()}`);
    }

    return {
      pages,
      encrypted,
      pageRot: rotMatch ? Number(rotMatch[1]) : null,
      title: titleMatch ? titleMatch[1].trim() : null,
      author: authorMatch ? authorMatch[1].trim() : null,
      subject: subjectMatch ? subjectMatch[1].trim() : null,
      text,
      qpdfOk,
      qpdfDetail: qpdf.exitCode === 0 ? 'qpdf:ok' : qpdf.exitCode === 3 ? 'qpdf:warnings' : 'qpdf:encrypted',
      rawInfo,
    };
  });
}

export interface PdfFontEntry {
  readonly name: string;
  readonly type: string;
  readonly embedded: boolean;
}

/** Independently inspects embedded fonts in a PDF via `pdffonts`. */
export function validatePdfFonts(buf: Buffer, strictTools = true): PdfFontEntry[] {
  const pdffontsBin = requireCliTool('pdffonts', strictTools);
  return withTempFile('ec-val-fonts-', '.pdf', buf, (filePath) => {
    const res = execCli(pdffontsBin, [filePath]);
    if (res.exitCode !== 0) {
      throw new Error(`pdffonts failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    const lines = res.stdout.split(/\r?\n/).slice(2).filter((line) => line.trim().length > 0);
    const fonts: PdfFontEntry[] = [];
    for (const line of lines) {
      const tokens = line.trim().split(/\s+/);
      if (tokens.length < 5) continue;
      const name = tokens[0];
      const type = tokens[1];
      const yesNoTokens = tokens.filter((t) => t === 'yes' || t === 'no');
      const embedded = yesNoTokens[0] === 'yes';
      fonts.push({ name, type, embedded });
    }
    return fonts;
  });
}

export interface PdfAValidationResult {
  readonly valid: boolean;
  readonly part: string | null;
  readonly conformance: string | null;
  readonly validator: string;
  readonly pages: number;
}

/** Validates PDF/A structure (`qpdf --check` + `pdfinfo`) + XMP `pdfaid:part`/`conformance` (+ `verapdf` if installed). */
export function validatePdfA(buf: Buffer, expectedPart: string, expectedConformance: string, strictTools = true): PdfAValidationResult {
  const pdf = validatePdf(buf, { strictTools });
  const rawLatin = buf.toString('latin1');
  const partMatch =
    /<pdfaid:part>\s*([1-4])\s*<\/pdfaid:part>/i.exec(rawLatin) ??
    /pdfaid:part\s*=\s*["']([1-4])["']/i.exec(rawLatin);
  const confMatch =
    /<pdfaid:conformance>\s*([A-Za-z]+)\s*<\/pdfaid:conformance>/i.exec(rawLatin) ??
    /pdfaid:conformance\s*=\s*["']([A-Za-z]+)["']/i.exec(rawLatin);

  const part = partMatch ? partMatch[1] : null;
  const conformance = confMatch ? confMatch[1].toUpperCase() : null;
  const expectedConfUpper = expectedConformance.toUpperCase();

  const verapdfBin = resolveCliTool('verapdf');
  if (verapdfBin) {
    const veraOut = withTempFile('ec-val-pdfa-', '.pdf', buf, (filePath) => execCli(verapdfBin, ['--format', 'text', filePath], 45_000));
    const passed = veraOut.exitCode === 0 && /PASS\b/i.test(veraOut.stdout);
    if (!passed) {
      throw new Error(`verapdf rejected PDF/A-${expectedPart}${expectedConformance}: ${(veraOut.stdout || veraOut.stderr).trim().slice(0, 300)}`);
    }
    return {
      valid: true,
      part: part ?? expectedPart,
      conformance: conformance ?? expectedConfUpper,
      validator: `verapdf+${pdf.qpdfDetail}+pdfinfo`,
      pages: pdf.pages,
    };
  }

  if (part !== expectedPart || conformance !== expectedConfUpper) {
    throw new Error(
      `PDF/A XMP mismatch: expected pdfaid:part=${expectedPart} conformance=${expectedConfUpper}, got part=${part ?? 'missing'} conformance=${conformance ?? 'missing'} (verapdf not installed)`
    );
  }
  return {
    valid: true,
    part,
    conformance,
    validator: `${pdf.qpdfDetail}+pdfinfo+xmp-pdfaid (verapdf not installed)`,
    pages: pdf.pages,
  };
}

export interface ImageValidationResult {
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
}

/** Independently validates a raster image using ImageMagick `identify`. */
export function validateImage(buf: Buffer, ext = 'png', strictTools = true): ImageValidationResult {
  if (buf.length === 0) throw new Error('Image buffer is empty');
  const identifyBin = requireCliTool('identify', strictTools);
  return withTempFile('ec-val-img-', ext, buf, (filePath) => {
    const res = execCli(identifyBin, ['-format', '%m %w %h\n', filePath]);
    if (res.exitCode !== 0) {
      throw new Error(`identify failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    const lines = res.stdout.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) throw new Error('identify returned no frame info');
    const [format, wStr, hStr] = lines[0].trim().split(/\s+/);
    const width = Number(wStr);
    const height = Number(hStr);
    if (!format || !(width > 0) || !(height > 0)) {
      throw new Error(`identify returned invalid dimensions: "${lines[0]}"`);
    }
    return { format, width, height, frames: lines.length };
  });
}

/** Independently reads metadata/EXIF tags via `exiftool -j`. */
export function validateExif(buf: Buffer, ext = 'jpg', strictTools = true): Record<string, unknown> {
  if (buf.length === 0) throw new Error('Image/media buffer is empty');
  const exiftoolBin = requireCliTool('exiftool', strictTools);
  return withTempFile('ec-val-exif-', ext, buf, (filePath) => {
    const res = execCli(exiftoolBin, ['-j', '-n', filePath]);
    if (res.exitCode !== 0) {
      throw new Error(`exiftool failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    const parsed = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 || typeof parsed[0] !== 'object' || parsed[0] === null) {
      throw new Error('exiftool returned unexpected JSON shape');
    }
    return parsed[0] as Record<string, unknown>;
  });
}

export interface MediaStreamSummary {
  readonly codecType: string;
  readonly codecName: string;
  readonly width?: number;
  readonly height?: number;
  readonly sampleRate?: number;
}

export interface MediaValidationResult {
  readonly formatName: string;
  readonly durationSec: number;
  readonly videoStreams: readonly MediaStreamSummary[];
  readonly audioStreams: readonly MediaStreamSummary[];
  readonly tags: Record<string, string>;
}

/** Independently validates audio/video outputs via `ffprobe`. */
export function validateMedia(buf: Buffer, ext: string, strictTools = true): MediaValidationResult {
  if (buf.length === 0) throw new Error('Media buffer is empty');
  const ffprobeBin = requireCliTool('ffprobe', strictTools);
  return withTempFile('ec-val-media-', ext, buf, (filePath) => {
    const res = execCli(ffprobeBin, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath]);
    if (res.exitCode !== 0) {
      throw new Error(`ffprobe failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    const parsed = JSON.parse(res.stdout) as {
      format?: { format_name?: string; duration?: string; tags?: Record<string, string> };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        sample_rate?: string;
      }>;
    };
    const streams = parsed.streams ?? [];
    const videoStreams: MediaStreamSummary[] = [];
    const audioStreams: MediaStreamSummary[] = [];
    for (const s of streams) {
      const item: MediaStreamSummary = {
        codecType: s.codec_type ?? 'unknown',
        codecName: s.codec_name ?? 'unknown',
        ...(s.width !== undefined ? { width: s.width } : {}),
        ...(s.height !== undefined ? { height: s.height } : {}),
        ...(s.sample_rate !== undefined ? { sampleRate: Number(s.sample_rate) } : {}),
      };
      if (s.codec_type === 'video') videoStreams.push(item);
      else if (s.codec_type === 'audio') audioStreams.push(item);
    }
    const durationSec = Number(parsed.format?.duration ?? '0');
    return {
      formatName: parsed.format?.format_name ?? '',
      durationSec: Number.isFinite(durationSec) ? durationSec : 0,
      videoStreams,
      audioStreams,
      tags: parsed.format?.tags ?? {},
    };
  });
}

export interface ArchiveValidationResult {
  readonly ok: boolean;
  readonly entries: readonly string[];
}

/** Independently verifies ZIP integrity (`unzip -t`) and lists entries (`unzip -Z1` / `unzip -l`). */
export function validateZip(buf: Buffer, strictTools = true): ArchiveValidationResult {
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(`Invalid ZIP magic bytes (size=${buf.length})`);
  }
  const unzipBin = requireCliTool('unzip', strictTools);
  return withTempFile('ec-val-zip-', '.zip', buf, (filePath) => {
    const testRes = execCli(unzipBin, ['-t', filePath]);
    if (testRes.exitCode !== 0) {
      throw new Error(`unzip -t failed (exit ${testRes.exitCode}): ${(testRes.stderr || testRes.stdout).trim()}`);
    }
    const listRes = execCli(unzipBin, ['-Z1', filePath]);
    let entries: string[];
    if (listRes.exitCode === 0) {
      entries = listRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    } else {
      const fallback = execCli(unzipBin, ['-l', filePath]);
      if (fallback.exitCode !== 0) {
        throw new Error(`unzip -l failed (exit ${fallback.exitCode}): ${fallback.stderr.trim()}`);
      }
      entries = fallback.stdout
        .split(/\r?\n/)
        .map((line) => /^\s*\d+\s+\d{2,4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/.exec(line)?.[1]?.trim() ?? '')
        .filter(Boolean);
    }
    return { ok: true, entries };
  });
}

/** Extracts a single entry from a ZIP buffer using `unzip -p` for deeper validation of archive contents. */
export function extractZipEntry(buf: Buffer, entryName: string, strictTools = true): Buffer {
  const unzipBin = requireCliTool('unzip', strictTools);
  return withTempFile('ec-unzip-entry-', '.zip', buf, (filePath) => {
    return execFileSync(unzipBin, ['-p', filePath, entryName], {
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  });
}

/** Independently verifies 7z integrity (`7z t`) and lists entries (`7z l -slt`). */
export function validate7z(buf: Buffer, strictTools = true): ArchiveValidationResult {
  const sevenZipBin = resolveCliTool('7z') ?? resolveCliTool('7zz');
  if (!sevenZipBin) {
    if (strictTools) throw new MissingValidatorToolError('7z');
    throw new MissingValidatorToolError('7z');
  }
  return withTempFile('ec-val-7z-', '.7z', buf, (filePath) => {
    const testRes = execCli(sevenZipBin, ['t', '-y', filePath]);
    if (testRes.exitCode !== 0) {
      throw new Error(`7z t failed (exit ${testRes.exitCode}): ${(testRes.stderr || testRes.stdout).trim()}`);
    }
    const listRes = execCli(sevenZipBin, ['l', '-slt', filePath]);
    if (listRes.exitCode !== 0) {
      throw new Error(`7z l failed (exit ${listRes.exitCode}): ${listRes.stderr.trim()}`);
    }
    const entries: string[] = [];
    let pastHeader = false;
    for (const line of listRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('----------')) {
        pastHeader = true;
        continue;
      }
      if (!pastHeader) continue;
      if (line.startsWith('Path = ')) {
        const entryPath = line.slice('Path = '.length).trim();
        if (entryPath) entries.push(entryPath);
      }
    }
    return { ok: true, entries };
  });
}

/** Generates an ephemeral self-signed RSA-2048 X.509 cert + private key via `openssl` in a temp dir cleaned in `finally`. */
export function generateSelfSignedCert(strictTools = true): { certificatePem: string; privateKeyPem: string } {
  const opensslBin = requireCliTool('openssl', strictTools);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-qa-cert-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    const res = execCli(opensslBin, [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=FileFairy QA Production Test',
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`openssl self-signed cert generation failed: ${res.stderr.trim()}`);
    }
    return {
      certificatePem: fs.readFileSync(certPath, 'utf8'),
      privateKeyPem: fs.readFileSync(keyPath, 'utf8'),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* Deterministic Adversarial & Helper Generators                              */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Builds a tiny valid-CRC PNG whose IHDR declares `width x height` (default 50000x50000 = 2.5B pixels) for pixel-bomb refusal tests. */
export function buildPixelBombPng(width = 50_000, height = 50_000): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // Minimal zlib-compressed single zero byte inside IDAT
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/** Builds a clean minimal multi-page PDF with distinct searchable text per page using pure PDF 1.4 syntax. */
export function buildTextPdf(pageTexts: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageObjIds: number[] = [];
  // 1: Catalog, 2: Pages, 3: Helvetica Font
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(''); // placeholder for Pages
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (const text of pageTexts) {
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const stream = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`;
    const contentId = objects.length + 1;
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`);
    const pageId = objects.length + 1;
    pageObjIds.push(pageId);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

/** Builds a user-password-encrypted PDF locally with `qpdf` when the deep-sample file is not yet cached. */
export function buildEncryptedPdfWithQpdf(plainPdf: Buffer, userPassword: string, ownerPassword: string, strictTools = true): Buffer {
  const qpdfBin = requireCliTool('qpdf', strictTools);
  return withTempFile('ec-make-enc-', '.pdf', plainPdf, (inPath, dir) => {
    const outPath = path.join(dir, 'encrypted.pdf');
    const res = execCli(qpdfBin, ['--encrypt', userPassword, ownerPassword, '256', '--', inPath, outPath]);
    if (res.exitCode !== 0 && res.exitCode !== 3) {
      throw new Error(`qpdf --encrypt failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    return fs.readFileSync(outPath);
  });
}

/** Builds a password-protected ZIP locally using `7z` when the deep-sample archive is not yet cached. */
export function buildEncryptedZipWith7z(entries: ReadonlyArray<{ name: string; content: Buffer }>, password: string, strictTools = true): Buffer {
  const sevenZipBin = resolveCliTool('7z') ?? resolveCliTool('7zz');
  if (!sevenZipBin) {
    if (strictTools) throw new MissingValidatorToolError('7z');
    throw new MissingValidatorToolError('7z');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-make-ezip-'));
  try {
    const outZip = path.join(dir, 'encrypted.zip');
    const names: string[] = [];
    for (const entry of entries) {
      fs.writeFileSync(path.join(dir, entry.name), entry.content);
      names.push(entry.name);
    }
    const res = execFileSync(sevenZipBin, ['a', '-tzip', `-p${password}`, '-y', outZip, ...names], {
      cwd: dir,
      timeout: CLI_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    void res;
    return fs.readFileSync(outZip);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Builds a real JPEG with EXIF Make, Model, and GPS tags locally via `exiftool` if deep sample isn't cached. */
export function ensureExifJpeg(ctx: SuiteContext): { bytes: Buffer; filename: string } {
  try {
    const sample = resolveSampleBytes(ctx, 'exif-jpeg');
    const tags = validateExif(sample.bytes, 'jpg', ctx.strictTools);
    if (tags.Make || tags.Model || tags.GPSLatitude || tags.Orientation) {
      return { bytes: sample.bytes, filename: sample.filename };
    }
  } catch {
    // Fall through to local EXIF tagging of a real repo JPEG fixture.
  }
  const base = resolveSampleBytes(ctx, 'base-jpeg', ['bench/corpus/scan.jpeg', 'bench/corpus/photo-a.jpg']);
  const exiftoolBin = requireCliTool('exiftool', ctx.strictTools);
  const tagged = withTempFile('ec-make-exif-', '.jpg', base.bytes, (filePath) => {
    const res = execCli(exiftoolBin, [
      '-overwrite_original',
      '-Make=FileFairyCamera',
      '-Model=QA-Sensor-2026',
      '-GPSLatitude=37.5665',
      '-GPSLatitudeRef=N',
      '-GPSLongitude=126.9780',
      '-GPSLongitudeRef=E',
      filePath,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`exiftool tagging failed: ${res.stderr.trim()}`);
    }
    return fs.readFileSync(filePath);
  });
  return { bytes: tagged, filename: 'exif-tagged.jpg' };
}

/** Creates a `Blob` from a `Buffer` safely for Node 20+/26 FormData without SharedArrayBuffer type issues. */
export function bufferToBlob(buf: Buffer, mimeType?: string): Blob {
  return new Blob([new Uint8Array(buf)], mimeType ? { type: mimeType } : undefined);
}
