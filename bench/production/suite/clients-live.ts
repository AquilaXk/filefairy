/**
 * Live production client verification suite covering:
 * - FileFairy CLI (`sdk/cli/bin/filefairy.mjs`)
 * - TypeScript SDK (`sdk/typescript/src/index.ts`, `FileFairyClient`)
 * - FileFairy MCP Server (`packages/filefairy-mcp/bin/filefairy-mcp.mjs`) over both stdio and Streamable HTTP
 *
 * Security & hygiene invariants:
 * - API keys are passed via child env (`FILEFAIRY_API_KEY`) or SDK constructor, never on argv and never logged.
 * - Every temporary file lives under `os.tmpdir()` and is removed in `finally`.
 * - Every spawned child process is terminated by PID in `finally`.
 * - Every remote resource created (presets, jobs, storage outputs) is deleted in `finally`.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileFairyClient, type ConversionAccepted, type ConversionResponse } from '../../../sdk/typescript/src/index';
import { StopRun } from '../protect';
import type { SuiteCaseResult, SuiteContext, SuiteRunSummary } from './types';

const SUITE_NAME = 'clients' as const;
const MAX_CHILD_OUTPUT_BYTES = 4 * 1024 * 1024;
const CHILD_KILL_GRACE_MS = 2_000;
const CLI_DEFAULT_TIMEOUT_MS = 30_000;
const CLI_CONVERT_TIMEOUT_MS = 90_000;
const MCP_REQUEST_TIMEOUT_MS = 60_000;
const MCP_HTTP_STARTUP_TIMEOUT_MS = 15_000;
const SDK_TIMEOUT_MS = 60_000;
const JOB_WAIT_TIMEOUT_MS = 90_000;

export const EXPECTED_MCP_TOOLS = [
  'list_formats',
  'convert_file',
  'create_job',
  'get_job',
  'wait_for_job',
  'list_jobs',
  'cancel_job',
  'download_result',
] as const;

const SAMPLE_CSV_CONTENT = 'name,role,score\nAlice,QA,98\nBob,Eng,95\n';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI_BIN_PATH = path.join(REPO_ROOT, 'sdk/cli/bin/filefairy.mjs');
const MCP_BIN_PATH = path.join(REPO_ROOT, 'packages/filefairy-mcp/bin/filefairy-mcp.mjs');
const MCP_DIST_PATH = path.join(REPO_ROOT, 'packages/filefairy-mcp/dist/index.mjs');
const BUILD_PKG_SCRIPT = path.join(REPO_ROOT, 'scripts/build-feature-package.mjs');

interface CaseOutcome {
  httpStatus?: number;
  detail?: string;
  validation?: string;
  creditsDelta?: number;
}

interface ChildRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolCallResult {
  content?: Array<{ type?: string; text?: string; resource?: { uri?: string; mimeType?: string; blob?: string } }>;
  isError?: boolean;
}

function scrub(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('[REDACTED]');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildClientEnv(apiKey: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FILEFAIRY_API_KEY: apiKey };
  delete env.FILEFAIRY_BASE_URL;
  return env;
}

function extractSameOriginStoragePath(downloadUrl: string | undefined, baseUrl: string): string | undefined {
  if (!downloadUrl) return undefined;
  const trimmed = downloadUrl.trim();
  if (trimmed.startsWith('/api/storage/file/')) {
    return trimmed.split(/[?#]/, 1)[0];
  }
  try {
    const parsed = new URL(trimmed);
    const base = new URL(baseUrl);
    if (parsed.origin === base.origin && parsed.pathname.startsWith('/api/storage/file/')) {
      return parsed.pathname;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function decodeDataUri(dataUri: string): Buffer {
  const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataUri);
  if (!match) throw new Error('Invalid data URI returned by conversion endpoint');
  const payload = match[3] ?? '';
  if (match[2] === ';base64') return Buffer.from(payload, 'base64');
  return Buffer.from(decodeURIComponent(payload), 'utf8');
}

function validateConvertedCsvJson(rawText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Converted CSV->JSON output is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) {
    throw new Error(`Expected 2 JSON rows from CSV conversion, got ${Array.isArray(parsed) ? parsed.length : typeof parsed}`);
  }
  const [row0, row1] = parsed;
  if (!isRecord(row0) || !isRecord(row1)) {
    throw new Error('Expected JSON array of row objects from CSV conversion');
  }
  const name0 = String(row0.name ?? '');
  const role0 = String(row0.role ?? '');
  const score0 = String(row0.score ?? '');
  const name1 = String(row1.name ?? '');
  const role1 = String(row1.role ?? '');
  const score1 = String(row1.score ?? '');
  if (name0 !== 'Alice' || role0 !== 'QA' || score0 !== '98') {
    throw new Error(`Unexpected row 0 in CSV->JSON output: ${JSON.stringify(row0)}`);
  }
  if (name1 !== 'Bob' || role1 !== 'Eng' || score1 !== '95') {
    throw new Error(`Unexpected row 1 in CSV->JSON output: ${JSON.stringify(row1)}`);
  }
  return `JSON.parse verified 2 rows (Alice/QA/98, Bob/Eng/95; ${Buffer.byteLength(rawText, 'utf8')} bytes)`;
}

function isConversionAccepted(value: ConversionResponse | ConversionAccepted | ArrayBuffer): value is ConversionAccepted {
  return (
    !(value instanceof ArrayBuffer) &&
    isRecord(value) &&
    'status' in value &&
    value.status === 'accepted' &&
    'jobId' in value &&
    typeof value.jobId === 'string'
  );
}

function extractMcpTextPayload(toolResult: unknown, label: string): string {
  if (!isRecord(toolResult)) {
    throw new Error(`${label}: expected object result`);
  }
  const typed = toolResult as McpToolCallResult;
  const textEntry = Array.isArray(typed.content)
    ? typed.content.find((entry) => entry?.type === 'text' && typeof entry.text === 'string')
    : undefined;
  if (typed.isError === true) {
    throw new Error(`${label} returned isError=true: ${textEntry?.text ?? JSON.stringify(toolResult)}`);
  }
  if (!textEntry?.text) {
    throw new Error(`${label}: missing text content in MCP tool result`);
  }
  return textEntry.text;
}

function resolveZipFixturePath(): string {
  const candidates = [
    path.join(REPO_ROOT, 'bench/corpus/diversity/archive/zip-encoding-utf8.zip'),
    path.join(REPO_ROOT, 'bench/corpus/diversity/archive/zip-size-20entries.zip'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No committed ZIP fixture found at: ${candidates.join(', ')}`);
}

function ensureMcpDistBuilt(): void {
  if (existsSync(MCP_DIST_PATH)) return;
  execFileSync(process.execPath, [BUILD_PKG_SCRIPT, 'filefairy-mcp'], {
    cwd: REPO_ROOT,
    timeout: 30_000,
    stdio: 'pipe',
  });
  if (!existsSync(MCP_DIST_PATH)) {
    throw new Error(`Expected built MCP bundle at ${MCP_DIST_PATH} after running build-feature-package.mjs`);
  }
}

async function killChildProcess(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Process exited between check and SIGKILL.
          }
        }
        resolve();
      }, CHILD_KILL_GRACE_MS);
      timer.unref();
    }),
  ]);
}

async function runCliChild(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<ChildRunResult> {
  const child = spawn(process.execPath, [CLI_BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;

  const collect = (target: Buffer[], chunk: Buffer, getTotal: () => number, setTotal: (next: number) => void): void => {
    const remaining = MAX_CHILD_OUTPUT_BYTES - getTotal();
    if (remaining <= 0) return;
    const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    target.push(slice);
    setTotal(getTotal() + slice.byteLength);
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    collect(stdoutChunks, chunk, () => stdoutBytes, (n) => {
      stdoutBytes = n;
    });
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    collect(stderrChunks, chunk, () => stderrBytes, (n) => {
      stderrBytes = n;
    });
  });

  try {
    const outcome = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        void killChildProcess(child).finally(() => resolve({ exitCode: child.exitCode, signal: child.signalCode }));
      }, timeoutMs);
      timer.unref();

      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ exitCode: code, signal });
      });
    });

    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
      stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
      timedOut,
    };
  } finally {
    await killChildProcess(child);
  }
}

class McpStdioClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    number,
    {
      resolve: (msg: JsonRpcResponseMessage) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextId = 1;
  private lineBuffer = '';
  private stderrLog = '';
  private closed = false;

  constructor(baseUrl: string, apiKey: string) {
    this.child = spawn(process.execPath, [MCP_BIN_PATH, '--base-url', baseUrl], {
      cwd: REPO_ROOT,
      env: buildClientEnv(apiKey),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      if (this.stderrLog.length < 16_384) {
        this.stderrLog += chunk.slice(0, 16_384 - this.stderrLog.length);
      }
    });
    this.child.once('error', (err) => {
      this.rejectAll(new Error(`MCP stdio child error: ${err.message}`));
    });
    this.child.once('exit', (code, signal) => {
      if (!this.closed) {
        this.rejectAll(
          new Error(`MCP stdio child exited unexpectedly (code=${String(code)}, signal=${String(signal)}): ${this.stderrLog.trim()}`)
        );
      }
    });
  }

  private handleStdoutChunk(chunk: string): void {
    this.lineBuffer += chunk;
    for (;;) {
      const nl = this.lineBuffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.lineBuffer.slice(0, nl).trim();
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (!line) continue;
      let parsed: JsonRpcResponseMessage;
      try {
        parsed = JSON.parse(line) as JsonRpcResponseMessage;
      } catch {
        continue;
      }
      if (typeof parsed.id === 'number') {
        const entry = this.pending.get(parsed.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(parsed.id);
          entry.resolve(parsed);
        }
      }
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('MCP stdio stdin is not writable');
    }
    const payload = params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = MCP_REQUEST_TIMEOUT_MS): Promise<JsonRpcResponseMessage> {
    if (!this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('MCP stdio stdin is not writable'));
    }
    const id = this.nextId++;
    const payload = params !== undefined ? { jsonrpc: '2.0', id, method, params } : { jsonrpc: '2.0', id, method };
    return new Promise<JsonRpcResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP stdio request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin!.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(new Error('MCP stdio client closed'));
    if (this.child.stdin && !this.child.stdin.destroyed) {
      this.child.stdin.end();
    }
    await killChildProcess(this.child);
  }
}

interface McpHttpServerHandle {
  url: string;
  close: () => Promise<void>;
}

async function startMcpHttpServer(baseUrl: string, apiKey: string): Promise<McpHttpServerHandle> {
  const child = spawn(
    process.execPath,
    [MCP_BIN_PATH, '--transport', 'http', '--host', '127.0.0.1', '--port', '0', '--base-url', baseUrl],
    {
      cwd: REPO_ROOT,
      env: buildClientEnv(apiKey),
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let stderrBuf = '';
  let listeningUrl: string | undefined;
  let exitFailure: string | undefined;

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrBuf.length < 16_384) {
      stderrBuf += chunk.slice(0, 16_384 - stderrBuf.length);
    }
    const match = /listening on (http:\/\/[^\s]+)/i.exec(stderrBuf);
    if (match?.[1]) {
      listeningUrl = match[1];
    }
  });
  child.once('error', (err) => {
    exitFailure = `MCP HTTP spawn error: ${err.message}`;
  });
  child.once('exit', (code, signal) => {
    if (!listeningUrl) {
      exitFailure = `MCP HTTP child exited early (code=${String(code)}, signal=${String(signal)}): ${stderrBuf.trim()}`;
    }
  });

  const pollIntervalMs = 50;
  const maxIterations = Math.ceil(MCP_HTTP_STARTUP_TIMEOUT_MS / pollIntervalMs);
  for (let i = 0; i < maxIterations; i += 1) {
    if (listeningUrl) {
      return {
        url: listeningUrl,
        close: () => killChildProcess(child),
      };
    }
    if (exitFailure) {
      await killChildProcess(child);
      throw new Error(scrub(exitFailure, apiKey));
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  await killChildProcess(child);
  throw new Error(
    scrub(`MCP HTTP server did not report listening URL within ${MCP_HTTP_STARTUP_TIMEOUT_MS}ms (${stderrBuf.trim()})`, apiKey)
  );
}

async function deleteStorageIfPresent(
  ctx: SuiteContext,
  downloadUrl: string | undefined,
  cleanupErrors: string[],
  label: string
): Promise<void> {
  const storagePath = extractSameOriginStoragePath(downloadUrl, ctx.baseUrl);
  if (!storagePath) return;
  try {
    const reply = await ctx.client.deleteResult(storagePath);
    if (reply.status >= 400 && reply.status !== 404 && reply.status !== 410) {
      cleanupErrors.push(`${label}: DELETE ${storagePath} returned HTTP ${reply.status}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    cleanupErrors.push(`${label}: DELETE ${storagePath} threw ${scrub(message, ctx.apiKey)}`);
  }
}

export async function runClientsSuite(ctx: SuiteContext): Promise<SuiteRunSummary> {
  const startedAt = new Date().toISOString();
  const suiteStartMs = performance.now();
  const cases: SuiteCaseResult[] = [];
  const cleanupErrors: string[] = [];

  const runCase = async (id: string, title: string, fn: () => Promise<CaseOutcome>): Promise<void> => {
    if (ctx.governor.stop) {
      cases.push({
        suite: SUITE_NAME,
        id,
        title,
        status: 'skip',
        durationMs: 0,
        detail: `Skipped after governor stop (${ctx.governor.stop.reason}): ${scrub(ctx.governor.stop.message, ctx.apiKey)}`,
      });
      return;
    }
    const caseStartMs = performance.now();
    try {
      const outcome = await fn();
      const durationMs = Math.round(performance.now() - caseStartMs);
      cases.push({
        suite: SUITE_NAME,
        id,
        title,
        status: 'pass',
        durationMs,
        ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
        ...(outcome.detail ? { detail: scrub(outcome.detail, ctx.apiKey) } : {}),
        ...(outcome.validation ? { validation: scrub(outcome.validation, ctx.apiKey) } : {}),
        ...(outcome.creditsDelta !== undefined ? { creditsDelta: outcome.creditsDelta } : {}),
      });
      ctx.log(`[clients] PASS ${id} (${durationMs}ms)${outcome.detail ? ` — ${scrub(outcome.detail, ctx.apiKey)}` : ''}`);
    } catch (err) {
      const durationMs = Math.round(performance.now() - caseStartMs);
      if (err instanceof StopRun) {
        cases.push({
          suite: SUITE_NAME,
          id,
          title,
          status: 'skip',
          durationMs,
          detail: `Skipped on governor stop (${err.reason}): ${scrub(err.message, ctx.apiKey)}`,
        });
        ctx.log(`[clients] SKIP ${id} (${err.reason})`);
        return;
      }
      const message = scrub(err instanceof Error ? err.message : String(err), ctx.apiKey);
      cases.push({
        suite: SUITE_NAME,
        id,
        title,
        status: 'fail',
        durationMs,
        error: message,
      });
      ctx.log(`[clients] FAIL ${id} (${durationMs}ms): ${message}`);
    }
  };

  const admitBillable = async (cost: number): Promise<void> => {
    await ctx.governor.admit(cost);
  };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `ff-prod-clients-${ctx.runId}-`));
  try {
    const csvSamplePath = path.join(tmpDir, 'probe-sample.csv');
    await fs.writeFile(csvSamplePath, SAMPLE_CSV_CONTENT, 'utf8');
    const cliEnv = buildClientEnv(ctx.apiKey);

    // -------------------------------------------------------------------------
    // 1. CLI Suite (`node sdk/cli/bin/filefairy.mjs`)
    // -------------------------------------------------------------------------
    await runCase('cli-formats', 'CLI formats --from png --to jpg --json', async () => {
      await admitBillable(0);
      const res = await runCliChild(
        ['formats', '--from', 'png', '--to', 'jpg', '--json', '--base-url', ctx.baseUrl],
        cliEnv,
        CLI_DEFAULT_TIMEOUT_MS
      );
      if (res.timedOut || res.exitCode !== 0) {
        throw new Error(`CLI formats failed (exit=${String(res.exitCode)}, timedOut=${res.timedOut}): ${res.stderr || res.stdout}`);
      }
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      const pairs = Array.isArray(parsed.pairs) ? parsed.pairs : [];
      if (parsed.success !== true || pairs.length === 0) {
        throw new Error(`Expected success=true and non-empty pairs for png->jpg, got ${res.stdout.slice(0, 200)}`);
      }
      return {
        httpStatus: 200,
        detail: `${pairs.length} pair entry returned for png->jpg`,
        validation: 'JSON stdout parsed with success=true and non-empty pairs',
      };
    });

    await runCase('cli-convert-csv-json', 'CLI convert CSV -> JSON with --out validation', async () => {
      await admitBillable(1);
      const outPath = path.join(tmpDir, 'cli-converted.json');
      let queuedJobId: string | undefined;
      let charged = false;
      try {
        const res = await runCliChild(
          ['convert', csvSamplePath, '--to', 'json', '--out', outPath, '--base-url', ctx.baseUrl],
          cliEnv,
          CLI_CONVERT_TIMEOUT_MS
        );
        if (res.timedOut || res.exitCode !== 0) {
          throw new Error(`CLI convert failed (exit=${String(res.exitCode)}, timedOut=${res.timedOut}): ${res.stderr || res.stdout}`);
        }
        charged = true;
        const meta = JSON.parse(res.stdout) as Record<string, unknown>;
        if (typeof meta.jobId === 'string') {
          queuedJobId = meta.jobId;
        }
        if (meta.success !== true || typeof meta.bytes !== 'number' || meta.bytes <= 0) {
          throw new Error(`Unexpected CLI convert metadata: ${res.stdout.slice(0, 200)}`);
        }
        const outText = await fs.readFile(outPath, 'utf8');
        const validation = validateConvertedCsvJson(outText);
        return {
          httpStatus: 200,
          detail: `wrote ${meta.bytes} bytes to temp output`,
          validation,
          creditsDelta: 1,
        };
      } finally {
        ctx.governor.settle(1, charged);
        if (queuedJobId) {
          const del = await runCliChild(['jobs', 'delete', queuedJobId, '--base-url', ctx.baseUrl], cliEnv, CLI_DEFAULT_TIMEOUT_MS);
          if (del.exitCode !== 0) {
            cleanupErrors.push(`cli-convert-csv-json: jobs delete ${queuedJobId} failed: ${scrub(del.stderr, ctx.apiKey)}`);
          }
        }
      }
    });

    await runCase('cli-ocr-languages', 'CLI ocr-languages --json', async () => {
      await admitBillable(0);
      const res = await runCliChild(['ocr-languages', '--json', '--base-url', ctx.baseUrl], cliEnv, CLI_DEFAULT_TIMEOUT_MS);
      if (res.timedOut || res.exitCode !== 0) {
        throw new Error(`CLI ocr-languages failed (exit=${String(res.exitCode)}): ${res.stderr || res.stdout}`);
      }
      const parsed = JSON.parse(res.stdout) as {
        success?: boolean;
        languages?: Array<{ code?: string; traineddata?: string; installed?: boolean }>;
      };
      const languages = Array.isArray(parsed.languages) ? parsed.languages : [];
      const eng = languages.find(
        (lang) => lang?.traineddata === 'eng' || lang?.code === 'en' || lang?.code === 'eng'
      );
      if (parsed.success !== true || languages.length === 0 || !eng || eng.installed === false) {
        throw new Error(`Expected non-empty OCR languages containing installed "eng", got count=${languages.length}`);
      }
      return {
        httpStatus: 200,
        detail: `${languages.length} OCR languages reported`,
        validation: 'JSON verified success=true and eng pack listed',
      };
    });

    await runCase('cli-usage', 'CLI usage --json', async () => {
      await admitBillable(0);
      const res = await runCliChild(['usage', '--json', '--base-url', ctx.baseUrl], cliEnv, CLI_DEFAULT_TIMEOUT_MS);
      if (res.timedOut || res.exitCode !== 0) {
        throw new Error(`CLI usage failed (exit=${String(res.exitCode)}): ${res.stderr || res.stdout}`);
      }
      const parsed = JSON.parse(res.stdout) as { success?: boolean; usage?: Record<string, unknown> };
      if (parsed.success !== true || !isRecord(parsed.usage)) {
        throw new Error(`Unexpected CLI usage payload: ${res.stdout.slice(0, 200)}`);
      }
      return {
        httpStatus: 200,
        detail: 'Account usage quota metadata returned',
        validation: 'JSON verified success=true and usage object present',
      };
    });

    await runCase('cli-archives-inspect', 'CLI archives inspect <zip> --json', async () => {
      await admitBillable(0);
      const zipPath = resolveZipFixturePath();
      const res = await runCliChild(
        ['archives', 'inspect', zipPath, '--json', '--base-url', ctx.baseUrl],
        cliEnv,
        CLI_DEFAULT_TIMEOUT_MS
      );
      if (res.timedOut || res.exitCode !== 0) {
        throw new Error(`CLI archives inspect failed (exit=${String(res.exitCode)}): ${res.stderr || res.stdout}`);
      }
      const parsed = JSON.parse(res.stdout) as { success?: boolean; entries?: unknown[]; format?: string };
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      if (parsed.success !== true || entries.length === 0) {
        throw new Error(`Expected non-empty archive entries, got ${res.stdout.slice(0, 200)}`);
      }
      return {
        httpStatus: 200,
        detail: `inspected ${path.basename(zipPath)} (${entries.length} entries)`,
        validation: `JSON verified format=${String(parsed.format ?? 'zip')} with ${entries.length} entries`,
      };
    });

    await runCase('cli-presets-crud', 'CLI presets create -> list -> get -> delete', async () => {
      await admitBillable(0);
      const presetName = `qa-prod-test-${ctx.runId}-cli-preset`;
      const presetFile = path.join(tmpDir, 'cli-preset.json');
      await fs.writeFile(
        presetFile,
        JSON.stringify({
          name: presetName,
          description: 'Live production probe preset (auto-deleted)',
          kind: 'convert',
          sourceFormat: 'csv',
          targetFormat: 'json',
        }),
        'utf8'
      );

      let presetId: string | undefined;
      let deleted = false;
      try {
        const createdRes = await runCliChild(
          ['presets', 'create', '--file', presetFile, '--json', '--base-url', ctx.baseUrl],
          cliEnv,
          CLI_DEFAULT_TIMEOUT_MS
        );
        if (createdRes.timedOut || createdRes.exitCode !== 0) {
          throw new Error(`presets create failed (exit=${String(createdRes.exitCode)}): ${createdRes.stderr || createdRes.stdout}`);
        }
        const created = JSON.parse(createdRes.stdout) as { preset?: { id?: string; name?: string }; id?: string };
        presetId = created.preset?.id ?? created.id;
        if (!presetId) {
          throw new Error(`presets create returned no preset id: ${createdRes.stdout.slice(0, 200)}`);
        }

        const listRes = await runCliChild(['presets', 'list', '--json', '--base-url', ctx.baseUrl], cliEnv, CLI_DEFAULT_TIMEOUT_MS);
        if (listRes.timedOut || listRes.exitCode !== 0) {
          throw new Error(`presets list failed (exit=${String(listRes.exitCode)}): ${listRes.stderr || listRes.stdout}`);
        }
        const listed = JSON.parse(listRes.stdout) as { presets?: Array<{ id?: string }> };
        if (!Array.isArray(listed.presets) || !listed.presets.some((item) => item?.id === presetId)) {
          throw new Error(`Created preset ${presetId} missing from presets list`);
        }

        const getRes = await runCliChild(
          ['presets', 'get', presetId, '--json', '--base-url', ctx.baseUrl],
          cliEnv,
          CLI_DEFAULT_TIMEOUT_MS
        );
        if (getRes.timedOut || getRes.exitCode !== 0) {
          throw new Error(`presets get failed (exit=${String(getRes.exitCode)}): ${getRes.stderr || getRes.stdout}`);
        }
        const fetched = JSON.parse(getRes.stdout) as { preset?: { id?: string; name?: string } };
        if (fetched.preset?.id !== presetId || fetched.preset?.name !== presetName) {
          throw new Error(`presets get mismatch: ${getRes.stdout.slice(0, 200)}`);
        }

        const delRes = await runCliChild(
          ['presets', 'delete', presetId, '--json', '--base-url', ctx.baseUrl],
          cliEnv,
          CLI_DEFAULT_TIMEOUT_MS
        );
        if (delRes.timedOut || delRes.exitCode !== 0) {
          throw new Error(`presets delete failed (exit=${String(delRes.exitCode)}): ${delRes.stderr || delRes.stdout}`);
        }
        deleted = true;
        return {
          httpStatus: 200,
          detail: `preset ${presetId} created, listed, fetched, and deleted`,
          validation: 'Full CLI CRUD round-trip verified',
        };
      } finally {
        if (presetId && !deleted) {
          const cleanupRes = await runCliChild(
            ['presets', 'delete', presetId, '--json', '--base-url', ctx.baseUrl],
            cliEnv,
            CLI_DEFAULT_TIMEOUT_MS
          );
          if (cleanupRes.exitCode !== 0) {
            cleanupErrors.push(`cli-presets-crud: failed to delete preset ${presetId}: ${scrub(cleanupRes.stderr, ctx.apiKey)}`);
          }
        }
      }
    });

    await runCase('cli-error-redaction', 'CLI error output redacts FILEFAIRY_API_KEY', async () => {
      await admitBillable(0);
      const liveErr = await runCliChild(
        ['presets', 'get', `qa-prod-nonexistent-${ctx.runId}`, '--base-url', ctx.baseUrl],
        cliEnv,
        CLI_DEFAULT_TIMEOUT_MS
      );
      if (liveErr.timedOut || liveErr.exitCode === 0) {
        throw new Error(`Expected non-zero exit for nonexistent preset, got exit=${String(liveErr.exitCode)}`);
      }
      if (liveErr.stdout.includes(ctx.apiKey) || liveErr.stderr.includes(ctx.apiKey)) {
        throw new Error('CLI live error output leaked FILEFAIRY_API_KEY');
      }

      const sentinelKey = `ff_redact_sentinel_${ctx.runId}_${crypto.randomBytes(6).toString('hex')}`;
      const redactEnv = buildClientEnv(sentinelKey);
      const activeErr = await runCliChild(
        ['formats', '--base-url', `invalid-url-${sentinelKey}`],
        redactEnv,
        CLI_DEFAULT_TIMEOUT_MS
      );
      if (activeErr.timedOut || activeErr.exitCode === 0) {
        throw new Error(`Expected non-zero exit for invalid --base-url, got exit=${String(activeErr.exitCode)}`);
      }
      if (activeErr.stdout.includes(sentinelKey) || activeErr.stderr.includes(sentinelKey)) {
        throw new Error('CLI redactCliText failed to strip FILEFAIRY_API_KEY from error stderr');
      }
      if (!activeErr.stderr.includes('***')) {
        throw new Error(`Expected redacted "***" marker in CLI stderr, got: ${activeErr.stderr.trim()}`);
      }
      return {
        httpStatus: 404,
        detail: 'Live 404 error clean and active sentinel redaction replaced key with ***',
        validation: 'Verified zero key leakage on live error + active "***" substitution',
      };
    });

    // -------------------------------------------------------------------------
    // 2. TypeScript SDK Suite (`FileFairyClient`)
    // -------------------------------------------------------------------------
    const sdk = new FileFairyClient({
      apiKey: ctx.apiKey,
      baseUrl: ctx.baseUrl,
      timeoutMs: SDK_TIMEOUT_MS,
    });
    const makeCsvBlob = (): Blob => new Blob([SAMPLE_CSV_CONTENT], { type: 'text/csv' });

    await runCase('sdk-convert-json', 'SDK convert() JSON response + byte validation + cleanup', async () => {
      await admitBillable(1);
      let storageUrl: string | undefined;
      let queuedJobId: string | undefined;
      let charged = false;
      try {
        const result = await sdk.convert({
          file: makeCsvBlob(),
          filename: 'sdk-probe.csv',
          targetFormat: 'json',
        });
        charged = true;

        let outBuf: Buffer;
        if (isConversionAccepted(result)) {
          queuedJobId = result.jobId;
          const job = await sdk.waitForJob(result.jobId, { intervalMs: 500, timeoutMs: JOB_WAIT_TIMEOUT_MS });
          if (job.status !== 'completed' || !job.result?.downloadUrl) {
            throw new Error(`SDK async convert job ${result.jobId} failed with status=${String(job.status)}`);
          }
          storageUrl = job.result.downloadUrl;
          outBuf = Buffer.from(await sdk.download(storageUrl));
        } else if (result instanceof ArrayBuffer) {
          outBuf = Buffer.from(result);
        } else if (typeof result.downloadUrl === 'string' && result.downloadUrl.length > 0) {
          storageUrl = result.downloadUrl;
          outBuf = Buffer.from(await sdk.download(storageUrl));
        } else if (typeof result.dataUri === 'string' && result.dataUri.length > 0) {
          outBuf = decodeDataUri(result.dataUri);
        } else {
          throw new Error('SDK convert() returned neither downloadUrl nor dataUri');
        }

        const validation = validateConvertedCsvJson(outBuf.toString('utf8'));
        return {
          httpStatus: 200,
          detail: `downloaded ${outBuf.byteLength} bytes via SDK`,
          validation,
          creditsDelta: 1,
        };
      } finally {
        ctx.governor.settle(1, charged);
        await deleteStorageIfPresent(ctx, storageUrl, cleanupErrors, 'sdk-convert-json');
        if (queuedJobId) {
          try {
            await sdk.cancelJob(queuedJobId);
          } catch (err) {
            cleanupErrors.push(`sdk-convert-json: cancelJob(${queuedJobId}) failed: ${scrub(err instanceof Error ? err.message : String(err), ctx.apiKey)}`);
          }
        }
      }
    });

    await runCase('sdk-convert-raw', 'SDK convert({ raw: true }) inline bytes validation', async () => {
      await admitBillable(1);
      let storageUrl: string | undefined;
      let queuedJobId: string | undefined;
      let charged = false;
      try {
        const result = await sdk.convert({
          file: makeCsvBlob(),
          filename: 'sdk-raw.csv',
          targetFormat: 'json',
          raw: true,
        });
        charged = true;

        let outBuf: Buffer;
        if (result instanceof ArrayBuffer) {
          outBuf = Buffer.from(result);
        } else if (isConversionAccepted(result)) {
          queuedJobId = result.jobId;
          const job = await sdk.waitForJob(result.jobId, { intervalMs: 500, timeoutMs: JOB_WAIT_TIMEOUT_MS });
          if (job.status !== 'completed' || !job.result?.downloadUrl) {
            throw new Error(`SDK raw convert async job ${result.jobId} failed with status=${String(job.status)}`);
          }
          storageUrl = job.result.downloadUrl;
          outBuf = Buffer.from(await sdk.download(storageUrl));
        } else {
          throw new Error('Expected ArrayBuffer from SDK convert({ raw: true })');
        }

        const validation = validateConvertedCsvJson(outBuf.toString('utf8'));
        return {
          httpStatus: 200,
          detail: `received ${outBuf.byteLength} raw inline bytes`,
          validation,
          creditsDelta: 1,
        };
      } finally {
        ctx.governor.settle(1, charged);
        await deleteStorageIfPresent(ctx, storageUrl, cleanupErrors, 'sdk-convert-raw');
        if (queuedJobId) {
          try {
            await sdk.cancelJob(queuedJobId);
          } catch (err) {
            cleanupErrors.push(`sdk-convert-raw: cancelJob(${queuedJobId}) failed: ${scrub(err instanceof Error ? err.message : String(err), ctx.apiKey)}`);
          }
        }
      }
    });

    await runCase('sdk-jobs-lifecycle', 'SDK createJob() + waitForJob() + download() + cleanup', async () => {
      await admitBillable(1);
      let jobId: string | undefined;
      let storageUrl: string | undefined;
      let charged = false;
      try {
        const created = await sdk.createJob({
          file: makeCsvBlob(),
          filename: 'sdk-job.csv',
          targetFormat: 'json',
        });
        jobId = created.jobId;
        charged = true;

        const completed = await sdk.waitForJob(jobId, { intervalMs: 500, timeoutMs: JOB_WAIT_TIMEOUT_MS });
        if (completed.status !== 'completed') {
          throw new Error(`Job ${jobId} finished with status=${String(completed.status)} (${completed.failedReason ?? 'no reason'})`);
        }
        storageUrl = completed.result?.downloadUrl;
        if (!storageUrl) {
          throw new Error(`Completed job ${jobId} returned no result.downloadUrl`);
        }

        const bytes = Buffer.from(await sdk.download(storageUrl));
        const validation = validateConvertedCsvJson(bytes.toString('utf8'));
        return {
          httpStatus: 200,
          detail: `job ${jobId} completed and downloaded (${bytes.byteLength} bytes)`,
          validation,
          creditsDelta: 1,
        };
      } finally {
        ctx.governor.settle(1, charged);
        await deleteStorageIfPresent(ctx, storageUrl, cleanupErrors, 'sdk-jobs-lifecycle');
        if (jobId) {
          try {
            await sdk.cancelJob(jobId);
          } catch (err) {
            cleanupErrors.push(`sdk-jobs-lifecycle: cancelJob(${jobId}) failed: ${scrub(err instanceof Error ? err.message : String(err), ctx.apiKey)}`);
          }
        }
      }
    });

    await runCase('sdk-idempotency-replay', 'SDK Idempotency-Key replay sets lastIdempotentReplayed', async () => {
      await admitBillable(1);
      const idempotencyKey = `qa-prod-idem-${ctx.runId}-${crypto.randomUUID()}`;
      const cleanupUrls = new Set<string>();
      const cleanupJobIds = new Set<string>();
      let charged = false;
      try {
        const first = await sdk.convert({
          file: makeCsvBlob(),
          filename: 'sdk-idem.csv',
          targetFormat: 'json',
          idempotencyKey,
        });
        charged = true;
        const firstReplayed: boolean = sdk.lastIdempotentReplayed;
        if (isConversionAccepted(first)) {
          cleanupJobIds.add(first.jobId);
        } else if (!(first instanceof ArrayBuffer) && first.downloadUrl) {
          cleanupUrls.add(first.downloadUrl);
        }
        if (firstReplayed) {
          throw new Error('Expected lastIdempotentReplayed=false on initial idempotent request');
        }

        const second = await sdk.convert({
          file: makeCsvBlob(),
          filename: 'sdk-idem.csv',
          targetFormat: 'json',
          idempotencyKey,
        });
        const secondReplayed: boolean = sdk.lastIdempotentReplayed;
        if (isConversionAccepted(second)) {
          cleanupJobIds.add(second.jobId);
        } else if (!(second instanceof ArrayBuffer) && second.downloadUrl) {
          cleanupUrls.add(second.downloadUrl);
        }
        if (!secondReplayed) {
          throw new Error('Expected lastIdempotentReplayed=true on replayed Idempotency-Key request');
        }

        return {
          httpStatus: 200,
          detail: `key=${idempotencyKey} replayed cleanly without double-execution`,
          validation: 'first lastIdempotentReplayed=false, replay lastIdempotentReplayed=true',
          creditsDelta: 1,
        };
      } finally {
        ctx.governor.settle(1, charged);
        for (const url of cleanupUrls) {
          await deleteStorageIfPresent(ctx, url, cleanupErrors, 'sdk-idempotency-replay');
        }
        for (const jobId of cleanupJobIds) {
          try {
            await sdk.cancelJob(jobId);
          } catch (err) {
            cleanupErrors.push(`sdk-idempotency-replay: cancelJob(${jobId}) failed: ${scrub(err instanceof Error ? err.message : String(err), ctx.apiKey)}`);
          }
        }
      }
    });

    await runCase('sdk-api-operations', "SDK api.GET('/api/v1/operations')", async () => {
      await admitBillable(0);
      const { data, error, response } = await sdk.api.GET('/api/v1/operations');
      if (error !== undefined || response.status !== 200 || !data?.success || !Array.isArray(data.operations) || data.operations.length === 0) {
        throw new Error(`GET /api/v1/operations failed (status=${response.status})`);
      }
      return {
        httpStatus: response.status,
        detail: `${data.operations.length} DAG operations returned`,
        validation: 'Typed OpenAPI client verified success=true and non-empty operations[]',
      };
    });

    await runCase('sdk-api-ocr-languages', "SDK api.GET('/api/v1/ocr/languages')", async () => {
      await admitBillable(0);
      const { data, error, response } = await sdk.api.GET('/api/v1/ocr/languages');
      if (error !== undefined || response.status !== 200 || !data?.success || !Array.isArray(data.languages) || data.languages.length === 0) {
        throw new Error(`GET /api/v1/ocr/languages failed (status=${response.status})`);
      }
      return {
        httpStatus: response.status,
        detail: `${data.languages.length} OCR languages returned`,
        validation: 'Typed OpenAPI client verified success=true and non-empty languages[]',
      };
    });

    // -------------------------------------------------------------------------
    // 3. MCP Server Suite — Stdio JSON-RPC Transport
    // -------------------------------------------------------------------------
    ensureMcpDistBuilt();

    const stdioClient = new McpStdioClient(ctx.baseUrl, ctx.apiKey);
    try {
      await runCase('mcp-stdio-handshake-and-tools', 'MCP stdio initialize -> tools/list (8 tools) -> list_formats', async () => {
        await admitBillable(0);
        const initRes = await stdioClient.request('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'filefairy-prod-probe', version: '1.0.0' },
        });
        if (initRes.error || !isRecord(initRes.result)) {
          throw new Error(`MCP stdio initialize failed: ${JSON.stringify(initRes.error ?? initRes)}`);
        }
        const serverInfo = isRecord(initRes.result.serverInfo) ? initRes.result.serverInfo : undefined;
        if (serverInfo?.name !== 'filefairy-mcp') {
          throw new Error(`Unexpected MCP serverInfo.name: ${String(serverInfo?.name)}`);
        }

        stdioClient.notify('notifications/initialized');

        const listRes = await stdioClient.request('tools/list');
        if (listRes.error || !isRecord(listRes.result) || !Array.isArray(listRes.result.tools)) {
          throw new Error(`MCP stdio tools/list failed: ${JSON.stringify(listRes.error ?? listRes)}`);
        }
        const toolNames = listRes.result.tools
          .map((tool) => (isRecord(tool) && typeof tool.name === 'string' ? tool.name : ''))
          .filter(Boolean);
        const missingTools = EXPECTED_MCP_TOOLS.filter((expected) => !toolNames.includes(expected));
        if (missingTools.length > 0 || toolNames.length !== EXPECTED_MCP_TOOLS.length) {
          throw new Error(`MCP stdio tools/list mismatch: found [${toolNames.join(', ')}], missing [${missingTools.join(', ')}]`);
        }

        const formatsRes = await stdioClient.request('tools/call', {
          name: 'list_formats',
          arguments: { source: 'png', target: 'jpg' },
        });
        if (formatsRes.error) {
          throw new Error(`MCP stdio list_formats JSON-RPC error: ${formatsRes.error.message}`);
        }
        const formatsPayload = JSON.parse(extractMcpTextPayload(formatsRes.result, 'mcp-stdio list_formats')) as {
          success?: boolean;
          pairs?: unknown[];
        };
        if (formatsPayload.success !== true || !Array.isArray(formatsPayload.pairs) || formatsPayload.pairs.length === 0) {
          throw new Error('MCP stdio list_formats returned empty pairs for png->jpg');
        }
        return {
          httpStatus: 200,
          detail: `${toolNames.length} tools verified + list_formats returned ${formatsPayload.pairs.length} pair`,
          validation: `All ${EXPECTED_MCP_TOOLS.length} MCP tools present and list_formats succeeded`,
        };
      });

      await runCase('mcp-stdio-convert-file', 'MCP stdio convert_file CSV -> JSON to outputPath', async () => {
        await admitBillable(1);
        const outPath = path.join(tmpDir, 'mcp-stdio-converted.json');
        let storageUrl: string | undefined;
        let charged = false;
        try {
          const callRes = await stdioClient.request(
            'tools/call',
            {
              name: 'convert_file',
              arguments: {
                filePath: csvSamplePath,
                targetFormat: 'json',
                outputPath: outPath,
              },
            },
            CLI_CONVERT_TIMEOUT_MS
          );
          if (callRes.error) {
            throw new Error(`MCP stdio convert_file JSON-RPC error: ${callRes.error.message}`);
          }
          const payload = JSON.parse(extractMcpTextPayload(callRes.result, 'mcp-stdio convert_file')) as Record<string, unknown>;
          charged = true;
          if (typeof payload.downloadUrl === 'string') {
            storageUrl = payload.downloadUrl;
          }
          const outText = await fs.readFile(outPath, 'utf8');
          const validation = validateConvertedCsvJson(outText);
          return {
            httpStatus: 200,
            detail: `saved converted JSON to temp output (${Buffer.byteLength(outText, 'utf8')} bytes)`,
            validation,
            creditsDelta: 1,
          };
        } finally {
          ctx.governor.settle(1, charged);
          await deleteStorageIfPresent(ctx, storageUrl, cleanupErrors, 'mcp-stdio-convert-file');
        }
      });

      await runCase('mcp-stdio-job-lifecycle', 'MCP stdio create_job + wait_for_job + download_result + cleanup', async () => {
        await admitBillable(1);
        const outPath = path.join(tmpDir, 'mcp-stdio-job-output.json');
        let jobId: string | undefined;
        let storageUrl: string | undefined;
        let charged = false;
        try {
          const createRes = await stdioClient.request('tools/call', {
            name: 'create_job',
            arguments: {
              filePath: csvSamplePath,
              targetFormat: 'json',
              tag: `qa-prod-test-${ctx.runId}-mcp`,
            },
          });
          if (createRes.error) {
            throw new Error(`MCP stdio create_job error: ${createRes.error.message}`);
          }
          const created = JSON.parse(extractMcpTextPayload(createRes.result, 'mcp-stdio create_job')) as { jobId?: string };
          if (!created.jobId) {
            throw new Error('MCP stdio create_job returned no jobId');
          }
          jobId = created.jobId;
          charged = true;

          let terminalStatus = 'waiting';
          const maxWaitRounds = 3;
          for (let round = 0; round < maxWaitRounds; round += 1) {
            const waitRes = await stdioClient.request(
              'tools/call',
              { name: 'wait_for_job', arguments: { jobId, timeoutSeconds: 30 } },
              45_000
            );
            if (waitRes.error) {
              throw new Error(`MCP stdio wait_for_job error: ${waitRes.error.message}`);
            }
            const waitData = JSON.parse(extractMcpTextPayload(waitRes.result, 'mcp-stdio wait_for_job')) as {
              status?: string;
              result?: { downloadUrl?: string };
              downloadUrl?: string;
            };
            terminalStatus = String(waitData.status ?? 'unknown');
            if (waitData.result?.downloadUrl) storageUrl = waitData.result.downloadUrl;
            else if (waitData.downloadUrl) storageUrl = waitData.downloadUrl;
            if (terminalStatus === 'completed' || terminalStatus === 'failed' || terminalStatus === 'cancelled') {
              break;
            }
          }
          if (terminalStatus !== 'completed') {
            throw new Error(`MCP stdio job ${jobId} did not complete (status=${terminalStatus})`);
          }

          const dlRes = await stdioClient.request('tools/call', {
            name: 'download_result',
            arguments: { jobId, outputPath: outPath },
          });
          if (dlRes.error) {
            throw new Error(`MCP stdio download_result error: ${dlRes.error.message}`);
          }
          extractMcpTextPayload(dlRes.result, 'mcp-stdio download_result');
          const outText = await fs.readFile(outPath, 'utf8');
          const validation = validateConvertedCsvJson(outText);
          return {
            httpStatus: 200,
            detail: `job ${jobId} completed and downloaded via MCP stdio`,
            validation,
            creditsDelta: 1,
          };
        } finally {
          ctx.governor.settle(1, charged);
          await deleteStorageIfPresent(ctx, storageUrl, cleanupErrors, 'mcp-stdio-job-lifecycle');
          if (jobId) {
            try {
              const cancelRes = await stdioClient.request('tools/call', {
                name: 'cancel_job',
                arguments: { jobId },
              });
              if (cancelRes.error) {
                cleanupErrors.push(`mcp-stdio-job-lifecycle: cancel_job(${jobId}) RPC error: ${cancelRes.error.message}`);
              }
            } catch (err) {
              cleanupErrors.push(
                `mcp-stdio-job-lifecycle: cancel_job(${jobId}) failed: ${scrub(err instanceof Error ? err.message : String(err), ctx.apiKey)}`
              );
            }
          }
        }
      });
    } finally {
      await stdioClient.close();
    }

    // -------------------------------------------------------------------------
    // 4. MCP Server Suite — Streamable HTTP Transport
    // -------------------------------------------------------------------------
    let httpHandle: McpHttpServerHandle | undefined;
    try {
      httpHandle = await startMcpHttpServer(ctx.baseUrl, ctx.apiKey);
      const mcpUrl = httpHandle.url;
      let sessionId: string | undefined;

      await runCase('mcp-http-initialize-and-list', 'MCP Streamable HTTP initialize (Mcp-Session-Id) + tools/list', async () => {
        await admitBillable(0);
        const initRes = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'filefairy-prod-probe-http', version: '1.0.0' },
            },
          }),
          signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
        });
        if (initRes.status !== 200) {
          throw new Error(`MCP HTTP initialize returned HTTP ${initRes.status}: ${await initRes.text()}`);
        }
        const headerSession = initRes.headers.get('mcp-session-id')?.trim();
        if (!headerSession) {
          throw new Error('MCP HTTP initialize response missing Mcp-Session-Id header');
        }
        sessionId = headerSession;

        const listRes = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
          signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
        });
        if (listRes.status !== 200) {
          throw new Error(`MCP HTTP tools/list returned HTTP ${listRes.status}: ${await listRes.text()}`);
        }
        const listBody = (await listRes.json()) as JsonRpcResponseMessage;
        const tools = isRecord(listBody.result) && Array.isArray(listBody.result.tools) ? listBody.result.tools : [];
        const toolNames = tools
          .map((tool) => (isRecord(tool) && typeof tool.name === 'string' ? tool.name : ''))
          .filter(Boolean);
        const missing = EXPECTED_MCP_TOOLS.filter((expected) => !toolNames.includes(expected));
        if (missing.length > 0 || toolNames.length !== EXPECTED_MCP_TOOLS.length) {
          throw new Error(`MCP HTTP tools/list mismatch: found [${toolNames.join(', ')}], missing [${missing.join(', ')}]`);
        }

        return {
          httpStatus: listRes.status,
          detail: `session ${sessionId} initialized with ${toolNames.length} tools`,
          validation: `Mcp-Session-Id issued and all ${EXPECTED_MCP_TOOLS.length} tools listed`,
        };
      });

      await runCase('mcp-http-call-list-formats', 'MCP Streamable HTTP tools/call list_formats', async () => {
        await admitBillable(0);
        if (!sessionId) throw new Error('MCP HTTP session was not initialized');
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'list_formats', arguments: { source: 'png', target: 'jpg' } },
          }),
          signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
        });
        if (res.status !== 200) {
          throw new Error(`MCP HTTP list_formats returned HTTP ${res.status}: ${await res.text()}`);
        }
        const rpcBody = (await res.json()) as JsonRpcResponseMessage;
        if (rpcBody.error) {
          throw new Error(`MCP HTTP list_formats JSON-RPC error: ${rpcBody.error.message}`);
        }
        const parsed = JSON.parse(extractMcpTextPayload(rpcBody.result, 'mcp-http list_formats')) as {
          success?: boolean;
          pairs?: unknown[];
        };
        if (parsed.success !== true || !Array.isArray(parsed.pairs) || parsed.pairs.length === 0) {
          throw new Error('MCP HTTP list_formats returned empty pairs for png->jpg');
        }
        return {
          httpStatus: res.status,
          detail: `list_formats returned ${parsed.pairs.length} pair over Streamable HTTP`,
          validation: 'JSON-RPC 2.0 tool result verified',
        };
      });

      await runCase('mcp-http-dns-rebinding-origin', 'MCP Streamable HTTP rejects untrusted Origin with 403', async () => {
        await admitBillable(0);
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Origin: 'https://evil.example',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
          signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
        });
        const bodyText = await res.text();
        if (res.status !== 403) {
          throw new Error(`Expected HTTP 403 for untrusted Origin https://evil.example, got HTTP ${res.status}: ${bodyText}`);
        }
        return {
          httpStatus: res.status,
          detail: 'Untrusted Origin https://evil.example rejected with 403 Forbidden',
          validation: 'DNS-rebinding Origin guard enforced',
        };
      });

      await runCase('mcp-http-session-delete', 'MCP Streamable HTTP DELETE /mcp session teardown', async () => {
        await admitBillable(0);
        if (!sessionId) throw new Error('MCP HTTP session was not initialized');
        const delRes = await fetch(mcpUrl, {
          method: 'DELETE',
          headers: {
            'Mcp-Session-Id': sessionId,
          },
          signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
        });
        if (delRes.status !== 204) {
          throw new Error(`Expected HTTP 204 from DELETE /mcp, got HTTP ${delRes.status}: ${await delRes.text()}`);
        }

        const afterDelRes = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
          signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
        });
        if (afterDelRes.status !== 404) {
          throw new Error(`Expected HTTP 404 after session teardown, got HTTP ${afterDelRes.status}`);
        }
        return {
          httpStatus: delRes.status,
          detail: `session ${sessionId} torn down (204) and subsequent request rejected (404)`,
          validation: 'Session lifecycle teardown verified',
        };
      });
    } catch (err) {
      const message = scrub(err instanceof Error ? err.message : String(err), ctx.apiKey);
      cases.push({
        suite: SUITE_NAME,
        id: 'mcp-http-startup',
        title: 'MCP Streamable HTTP server startup',
        status: 'fail',
        durationMs: 0,
        error: message,
      });
      ctx.log(`[clients] FAIL mcp-http-startup: ${message}`);
    } finally {
      if (httpHandle) {
        await httpHandle.close();
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch((err) => {
      cleanupErrors.push(`temp dir cleanup failed: ${scrub(err instanceof Error ? err.message : String(err), ctx.apiKey)}`);
    });
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.round(performance.now() - suiteStartMs);
  const passed = cases.filter((c) => c.status === 'pass').length;
  const failed = cases.filter((c) => c.status === 'fail').length;
  const skipped = cases.filter((c) => c.status === 'skip').length;

  return {
    suite: SUITE_NAME,
    startedAt,
    finishedAt,
    durationMs,
    passed,
    failed,
    skipped,
    cases,
    cleanupErrors,
  };
}
