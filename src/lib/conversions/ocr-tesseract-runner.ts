import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigVar } from '../config';
import { createLogger } from '../logger';
import {
  fileConfinementDisabled,
  getProcessRssMb,
  getSanitizedEnvironment,
  killProcessGroup,
  sandboxUnavailable,
  strictSandboxEnabled,
} from '../security/process-sandbox';
import { OcrEngineUnavailableError, SandboxUnavailableError } from '../types';
import { availableCpus, availableMemoryBytes } from '../workers/available-cpus';
import { Semaphore } from '../workers/semaphore';
import {
  OCR_CLI_TIMEOUT_MS,
  ocrQueue,
  parseTesseractTsv,
  type OcrEngineMarkupFormat,
} from './ocr-cli';
import { fallbackReadsMore, ocrFallbackPageSegMode, ocrSegmentationFor } from './ocr-config';
import {
  assessKoreanLayoutCoherence,
  includesKoreanLanguage,
  scoreKoreanNeuralCandidate,
} from './ocr-neural';
import { normalizeOsdReading, OSD_TIMEOUT_MS, type OsdReading } from './ocr-osd';
import type { OcrResult } from './ocr-pdf-combiner';
import { resolveBinaryPath } from './pdf-postprocess/utils';

const log = createLogger('conversions/ocr-tesseract-runner');

export const TESSERACT_RUNNER_ENV = 'TESSERACT_RUNNER';
export const TESSERACT_RUNNER_PATH_ENV = 'TESSERACT_RUNNER_PATH';
export const TESSERACT_RUNNER_LIB_ENV = 'TESSERACT_RUNNER_LIB';
export const TESSERACT_RUNNER_MAX_JOBS_ENV = 'TESSERACT_RUNNER_MAX_JOBS';

export const TESSERACT_RUNNER_MAX_WORKERS = 8;
export const TESSERACT_RUNNER_MEMORY_PER_WORKER_BYTES = 512 * 1024 * 1024;
export const TESSERACT_RUNNER_MAX_RSS_MB = 512;
export const TESSERACT_RUNNER_DEFAULT_MAX_JOBS = 50;
export const TESSERACT_RUNNER_IDLE_TTL_MS = 60_000;

export const TESSERACT_RUNNER_MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const TESSERACT_RUNNER_MAX_IMAGE_DIM = 32_768;
export const TESSERACT_RUNNER_MAX_IMAGE_PIXELS = 50_000_000;
export const TESSERACT_RUNNER_MAX_STRING_BYTES = 4_096;
export const TESSERACT_RUNNER_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
export const TESSERACT_RUNNER_MAX_CACHED_SESSIONS = 2;

const RUNNER_CANDIDATES = ['/usr/local/bin/tesseract-runner', '/usr/bin/tesseract-runner'];
const STANDARD_TESSDATA_CANDIDATES = [
  '/usr/share/tesseract-ocr/5/tessdata',
  '/usr/share/tesseract-ocr/4.00/tessdata',
  '/usr/share/tessdata',
  '/opt/homebrew/opt/tesseract/share/tessdata',
  '/usr/local/share/tessdata',
];

const FRAME_RECOGNIZE = 1;
const FRAME_OSD = 2;
const FRAME_READY = 10;
const FRAME_RESULT = 11;
const FRAME_OSD_RESULT = 12;
const FRAME_PREFIX_BYTES = 5;
const MAX_REPLY_BYTES = TESSERACT_RUNNER_MAX_OUTPUT_BYTES + 64 * 1024;

export const KIND_OK = 0;
export const KIND_TIMEOUT = 1;
export const KIND_OUTPUT_LIMIT = 2;
export const KIND_TOO_FEW_CHARS = 3;
export const KIND_ENGINE_ERROR = 4;
export const KIND_REJECTED = 5;
export const KIND_INIT_FAILED = 6;

const FLAG_HOCR = 1;
const FLAG_ALTO = 2;
const FLAG_METRICS = 4;
const METRICS_MAGIC = Buffer.from('LM01', 'ascii');
const METRICS_HEADER_BYTES = 8;
const METRICS_RECORD_BYTES = 48;
const METRICS_REC_HAS_BASELINE = 1;
const METRICS_REC_HAS_ROW_ATTRS = 2;
const MAX_METRICS_LINES = 65_536;
const MAX_DPI = 10_000;
const MAX_PSM = 13;
const MAX_OEM = 3;
const MAX_U32 = 0xffff_ffff;
const EXIT_CONFINE_FAILED = 125;

const BOOT_TIMEOUT_MS = 10_000;
const RESTART_BACKOFF_MS = 30_000;
const TIMEOUT_BACKSTOP_MS = 2_000;
const STOP_GRACE_MS = 2_000;
const MEMORY_POLL_MS = 200;
const MAX_QUEUED_JOBS = 64;
const MAX_STDERR_BYTES = 2_048;
const RLIMIT_AS_MB = 2_048;
const FULL_TURN_DEGREES = 360;

const TSV_HEADER =
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';

/**
 * Raised when the native tesseract-runner cannot serve a job (disabled, missing, protocol/input
 * declined, or worker unavailable) so callers can cleanly fall back to WASM or CLI.
 */
export class TesseractRunnerDeclinedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TesseractRunnerDeclinedError';
  }
}

// --- Configuration & Sizing ----------------------------------------------------------------------------------

export function tesseractRunnerEnabled(): boolean {
  return readConfigVar(TESSERACT_RUNNER_ENV)?.trim() !== 'off';
}

export function resolveTesseractRunnerMaxJobs(
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  const raw = env[TESSERACT_RUNNER_MAX_JOBS_ENV]?.trim();
  if (!raw) return TESSERACT_RUNNER_DEFAULT_MAX_JOBS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : TESSERACT_RUNNER_DEFAULT_MAX_JOBS;
}

/**
 * Computes pool size as `min(availableCpus, floor(availableMemoryBytes / 512 MiB), 8)`, clamped >= 1.
 */
export function tesseractRunnerPoolSize(
  cpus: number = availableCpus(),
  memoryBytes: number = availableMemoryBytes()
): number {
  const cpuBound = Math.max(1, Math.floor(Number.isFinite(cpus) ? cpus : 1));
  const memBound =
    Number.isFinite(memoryBytes) && memoryBytes > 0
      ? Math.max(1, Math.floor(memoryBytes / TESSERACT_RUNNER_MEMORY_PER_WORKER_BYTES))
      : 1;
  return Math.max(1, Math.min(cpuBound, memBound, TESSERACT_RUNNER_MAX_WORKERS));
}

function runnerBinaryPath(): string | null {
  return resolveBinaryPath(TESSERACT_RUNNER_PATH_ENV, RUNNER_CANDIDATES, 'tesseract-runner');
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

// --- Netpbm (P4 / P5 / P6) Zero-Copy Parser ------------------------------------------------------------------

export type TesseractPixelFormat = 0 | 1 | 3;

export interface DecodedRawPixels {
  width: number;
  height: number;
  pixelFormat: TesseractPixelFormat;
  stride: number;
  pixels: Buffer;
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0c || byte === 0x0b;
}

function nextNetpbmToken(buf: Buffer, start: number): { token: string; nextOffset: number } {
  let at = start;
  while (at < buf.length) {
    const ch = buf[at];
    if (isAsciiWhitespace(ch)) {
      at++;
    } else if (ch === 0x23) {
      while (at < buf.length && buf[at] !== 0x0a) at++;
    } else {
      break;
    }
  }
  const tokenStart = at;
  while (at < buf.length && !isAsciiWhitespace(buf[at]) && buf[at] !== 0x23) at++;
  if (at === tokenStart) throw new TesseractRunnerDeclinedError('Truncated Netpbm header');
  return { token: buf.toString('ascii', tokenStart, at), nextOffset: at };
}

function skipSingleNetpbmSeparator(buf: Buffer, offset: number): number {
  let at = offset;
  while (at < buf.length && buf[at] === 0x23) {
    while (at < buf.length && buf[at] !== 0x0a) at++;
  }
  if (at >= buf.length || !isAsciiWhitespace(buf[at])) {
    throw new TesseractRunnerDeclinedError('Missing Netpbm header terminator whitespace');
  }
  return at + 1;
}

function parsePositiveHeaderInt(raw: string, field: string): number {
  if (!/^\d+$/.test(raw)) throw new TesseractRunnerDeclinedError(`Invalid Netpbm ${field}`);
  const val = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(val) || val < 1) {
    throw new TesseractRunnerDeclinedError(`Out-of-range Netpbm ${field}`);
  }
  return val;
}

/**
 * Parses a Netpbm P4 (1-bit PBM), P5 (8-bit PGM), or P6 (24-bit PPM) buffer without decoding or
 * copying the pixel payload. Rejects unsupported formats, invalid headers, and over-limit images.
 */
export function parseNetpbmImage(buffer: Buffer): DecodedRawPixels {
  if (buffer.length < 7 || buffer[0] !== 0x50) {
    throw new TesseractRunnerDeclinedError('Input image is not a Netpbm P4/P5/P6 buffer');
  }
  const magic = buffer.toString('ascii', 0, 2);
  if (magic !== 'P4' && magic !== 'P5' && magic !== 'P6') {
    throw new TesseractRunnerDeclinedError(`Unsupported Netpbm magic '${magic}'`);
  }
  const wTok = nextNetpbmToken(buffer, 2);
  const hTok = nextNetpbmToken(buffer, wTok.nextOffset);
  const width = parsePositiveHeaderInt(wTok.token, 'width');
  const height = parsePositiveHeaderInt(hTok.token, 'height');
  if (width > TESSERACT_RUNNER_MAX_IMAGE_DIM || height > TESSERACT_RUNNER_MAX_IMAGE_DIM) {
    throw new TesseractRunnerDeclinedError('Image dimension exceeds tesseract-runner limit');
  }
  if (width * height > TESSERACT_RUNNER_MAX_IMAGE_PIXELS) {
    throw new TesseractRunnerDeclinedError('Image pixel count exceeds tesseract-runner limit');
  }

  let dataOffset: number;
  let pixelFormat: TesseractPixelFormat;
  let stride: number;
  if (magic === 'P4') {
    dataOffset = skipSingleNetpbmSeparator(buffer, hTok.nextOffset);
    pixelFormat = 0;
    stride = Math.ceil(width / 8);
  } else {
    const maxTok = nextNetpbmToken(buffer, hTok.nextOffset);
    const maxVal = parsePositiveHeaderInt(maxTok.token, 'maxval');
    if (maxVal !== 255) {
      throw new TesseractRunnerDeclinedError(`Unsupported Netpbm maxval ${maxVal}`);
    }
    dataOffset = skipSingleNetpbmSeparator(buffer, maxTok.nextOffset);
    pixelFormat = magic === 'P5' ? 1 : 3;
    stride = magic === 'P5' ? width : width * 3;
  }

  const expectedBytes = stride * height;
  const pixels = buffer.subarray(dataOffset);
  if (pixels.length !== expectedBytes) {
    throw new TesseractRunnerDeclinedError(
      `Netpbm payload length ${pixels.length} does not match expected ${expectedBytes} bytes`
    );
  }
  return { width, height, pixelFormat, stride, pixels };
}

// --- Binary Framing ------------------------------------------------------------------------------------------

function u32be(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
}

function encodeString(value: string, field: string): Buffer[] {
  if (value.includes('\0')) throw new TesseractRunnerDeclinedError(`${field} contains a NUL byte`);
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length === 0 || bytes.length > TESSERACT_RUNNER_MAX_STRING_BYTES) {
    throw new TesseractRunnerDeclinedError(`${field} length ${bytes.length} is out of range`);
  }
  return [u32be(bytes.length), bytes];
}

function buildFrame(type: number, id: number, body: Buffer[]): Buffer[] {
  let bodyLen = 0;
  for (const part of body) bodyLen += part.length;
  const frameLen = FRAME_PREFIX_BYTES + bodyLen;
  if (frameLen > TESSERACT_RUNNER_MAX_FRAME_BYTES) {
    throw new TesseractRunnerDeclinedError(`Frame length ${frameLen} exceeds MAX_FRAME_BYTES`);
  }
  const head = Buffer.allocUnsafe(9);
  head.writeUInt32BE(frameLen, 0);
  head.writeUInt8(type, 4);
  head.writeUInt32BE(id >>> 0, 5);
  return [head, ...body.filter((part) => part.length > 0)];
}

function validateRawPixelsForFrame(pixels: DecodedRawPixels): void {
  const { width, height, pixelFormat, stride } = pixels;
  if (width < 1 || height < 1 || width > TESSERACT_RUNNER_MAX_IMAGE_DIM || height > TESSERACT_RUNNER_MAX_IMAGE_DIM) {
    throw new TesseractRunnerDeclinedError('Image dimensions are out of range');
  }
  if (width * height > TESSERACT_RUNNER_MAX_IMAGE_PIXELS) {
    throw new TesseractRunnerDeclinedError('Image pixel count exceeds limit');
  }
  let minStride: number;
  if (pixelFormat === 0) minStride = Math.ceil(width / 8);
  else if (pixelFormat === 1) minStride = width;
  else if (pixelFormat === 3) minStride = width * 3;
  else throw new TesseractRunnerDeclinedError(`Unsupported pixel format ${String(pixelFormat)}`);
  if (stride < minStride || stride * height !== pixels.pixels.length) {
    throw new TesseractRunnerDeclinedError('Invalid image stride or pixel byte length');
  }
}

export interface EncodedRecognizeInput {
  timeoutMs: number;
  psm: number;
  oem: number;
  dpi: number;
  engineMarkup?: OcrEngineMarkupFormat;
  /** Request compact binary line metrics (`FLAG_METRICS`) instead of full hOCR/ALTO markup. */
  lineMetrics?: boolean;
  tessdataDir: string;
  lang: string;
  image: DecodedRawPixels;
}

export function encodeRecognizeFrame(id: number, req: EncodedRecognizeInput): Buffer[] {
  if (!Number.isInteger(req.timeoutMs) || req.timeoutMs < 0 || req.timeoutMs > MAX_U32) {
    throw new TesseractRunnerDeclinedError('timeoutMs out of range');
  }
  if (!Number.isInteger(req.psm) || req.psm < 0 || req.psm > MAX_PSM) {
    throw new TesseractRunnerDeclinedError('psm out of range');
  }
  if (!Number.isInteger(req.oem) || req.oem < 0 || req.oem > MAX_OEM) {
    throw new TesseractRunnerDeclinedError('oem out of range');
  }
  if (!Number.isInteger(req.dpi) || req.dpi < 0 || req.dpi > MAX_DPI) {
    throw new TesseractRunnerDeclinedError('dpi out of range');
  }
  if (!req.tessdataDir.startsWith('/')) {
    throw new TesseractRunnerDeclinedError('tessdataDir must be an absolute path');
  }
  validateRawPixelsForFrame(req.image);

  let flags = 0;
  if (req.engineMarkup === 'hocr') flags = FLAG_HOCR;
  else if (req.engineMarkup === 'alto') flags = FLAG_ALTO;
  else if (req.lineMetrics) flags = FLAG_METRICS;

  const meta = Buffer.allocUnsafe(20);
  meta.writeUInt32BE(req.timeoutMs, 0);
  meta.writeUInt32BE(req.psm, 4);
  meta.writeUInt32BE(req.oem, 8);
  meta.writeUInt32BE(req.dpi, 12);
  meta.writeUInt32BE(flags, 16);

  const imgHead = Buffer.allocUnsafe(17);
  imgHead.writeUInt32BE(req.image.width, 0);
  imgHead.writeUInt32BE(req.image.height, 4);
  imgHead.writeUInt8(req.image.pixelFormat, 8);
  imgHead.writeUInt32BE(req.image.stride, 9);
  imgHead.writeUInt32BE(req.image.pixels.length, 13);

  return buildFrame(FRAME_RECOGNIZE, id, [
    meta,
    ...encodeString(req.tessdataDir, 'tessdataDir'),
    ...encodeString(req.lang, 'lang'),
    imgHead,
    req.image.pixels,
  ]);
}

export interface EncodedOsdInput {
  timeoutMs: number;
  tessdataDir: string;
  image: DecodedRawPixels;
}

export function encodeOsdFrame(id: number, req: EncodedOsdInput): Buffer[] {
  if (!Number.isInteger(req.timeoutMs) || req.timeoutMs < 0 || req.timeoutMs > MAX_U32) {
    throw new TesseractRunnerDeclinedError('timeoutMs out of range');
  }
  if (!req.tessdataDir.startsWith('/')) {
    throw new TesseractRunnerDeclinedError('tessdataDir must be an absolute path');
  }
  validateRawPixelsForFrame(req.image);

  const imgHead = Buffer.allocUnsafe(17);
  imgHead.writeUInt32BE(req.image.width, 0);
  imgHead.writeUInt32BE(req.image.height, 4);
  imgHead.writeUInt8(req.image.pixelFormat, 8);
  imgHead.writeUInt32BE(req.image.stride, 9);
  imgHead.writeUInt32BE(req.image.pixels.length, 13);

  return buildFrame(FRAME_OSD, id, [
    u32be(req.timeoutMs),
    ...encodeString(req.tessdataDir, 'tessdataDir'),
    imgHead,
    req.image.pixels,
  ]);
}

export interface RawReplyFrame {
  type: number;
  id: number;
  body: Buffer;
}

export class TesseractReplyReader {
  private chunks: Buffer[] = [];
  private total = 0;
  private needed = 0;

  push(chunk: Buffer): RawReplyFrame[] {
    this.chunks.push(chunk);
    this.total += chunk.length;
    const replies: RawReplyFrame[] = [];
    for (;;) {
      if (this.needed === 0) {
        if (this.total < 4) break;
        const length = this.peekLength();
        if (length < FRAME_PREFIX_BYTES || length > MAX_REPLY_BYTES) {
          throw new Error(`tesseract-runner sent invalid frame length ${length}`);
        }
        this.needed = 4 + length;
      }
      if (this.total < this.needed) break;
      const joined = this.join();
      replies.push({
        type: joined.readUInt8(4),
        id: joined.readUInt32BE(5),
        body: joined.subarray(9, this.needed),
      });
      const rest = joined.subarray(this.needed);
      this.chunks = rest.length > 0 ? [rest] : [];
      this.total = rest.length;
      this.needed = 0;
    }
    return replies;
  }

  private peekLength(): number {
    let length = 0;
    let read = 0;
    for (const chunk of this.chunks) {
      for (let at = 0; at < chunk.length && read < 4; at++, read++) {
        length = length * 256 + chunk[at];
      }
      if (read === 4) break;
    }
    return length;
  }

  private join(): Buffer {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.total)];
    return this.chunks[0];
  }
}

interface DecodedReady {
  version: string;
  pid: number;
}

function decodeReady(body: Buffer): DecodedReady {
  if (body.length < 8) throw new Error('Malformed FRAME_READY');
  const len = body.readUInt32BE(0);
  if (body.length !== 8 + len) throw new Error('Malformed FRAME_READY length');
  return {
    version: body.toString('utf8', 4, 4 + len),
    pid: body.readUInt32BE(4 + len),
  };
}

interface DecodedResult {
  kind: number;
  meanConf: number;
  utf8: string;
  tsv: string;
  markup: string;
  markupBytes: Buffer;
  err: string;
}

function decodeResult(body: Buffer): DecodedResult {
  if (body.length < 24) throw new Error('Malformed FRAME_RESULT header');
  const kind = body.readUInt32BE(0);
  const meanConf = body.readInt32BE(4);
  const utf8Len = body.readUInt32BE(8);
  const tsvLen = body.readUInt32BE(12);
  const markupLen = body.readUInt32BE(16);
  const errLen = body.readUInt32BE(20);
  if (body.length !== 24 + utf8Len + tsvLen + markupLen + errLen) {
    throw new Error('Malformed FRAME_RESULT payload size');
  }
  let at = 24;
  const utf8 = body.toString('utf8', at, at + utf8Len);
  at += utf8Len;
  const tsv = body.toString('utf8', at, at + tsvLen);
  at += tsvLen;
  const markupBytes = body.subarray(at, at + markupLen);
  const isBinaryMetrics =
    markupBytes.length >= METRICS_HEADER_BYTES &&
    markupBytes.subarray(0, 4).equals(METRICS_MAGIC);
  const markup = isBinaryMetrics ? '' : body.toString('utf8', at, at + markupLen);
  at += markupLen;
  const err = body.toString('utf8', at, at + errLen);
  return { kind, meanConf, utf8, tsv, markup, markupBytes, err };
}

interface DecodedOsdResult {
  kind: number;
  orientDeg: number;
  orientConf: number;
  scriptConf: number;
  scriptName: string;
  err: string;
}

function decodeOsdResult(body: Buffer): DecodedOsdResult {
  if (body.length < 24) throw new Error('Malformed FRAME_OSD_RESULT header');
  const kind = body.readUInt32BE(0);
  const orientDeg = body.readInt32BE(4);
  const orientConf = body.readFloatBE(8);
  const scriptConf = body.readFloatBE(12);
  const scriptLen = body.readUInt32BE(16);
  if (20 + scriptLen + 4 > body.length) throw new Error('Malformed FRAME_OSD_RESULT script');
  const scriptName = body.toString('utf8', 20, 20 + scriptLen);
  const errLenOffset = 20 + scriptLen;
  const errLen = body.readUInt32BE(errLenOffset);
  if (errLenOffset + 4 + errLen !== body.length) throw new Error('Malformed FRAME_OSD_RESULT err');
  const err = body.toString('utf8', errLenOffset + 4, errLenOffset + 4 + errLen);
  return { kind, orientDeg, orientConf, scriptConf, scriptName, err };
}

// --- Runner Process Wrapper ----------------------------------------------------------------------------------

type UnreffableHandle = { ref?: () => void; unref?: () => void } | null | undefined;

interface RunnerProcessOptions {
  binary: string;
  tessdataDirs: readonly string[];
  maxJobs: number;
  idleTtlMs: number;
  maxRssMb: number;
}

class TesseractRunnerProcess {
  readonly process: ChildProcess;
  readonly allowedTessdataDirs: ReadonlySet<string>;
  readonly confined: boolean;
  private readonly reader = new TesseractReplyReader();
  private readonly recentKeys: string[] = [];
  private readonly idleTtlMs: number;
  private readonly maxRssMb: number;
  private nextId = 1;
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private bootWaiters: Array<(ok: boolean) => void> = [];
  private waiting: { id: number; resolve: (frame: RawReplyFrame) => void; reject: (err: unknown) => void } | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private memoryTimer: NodeJS.Timeout | null = null;
  private referenced = true;

  version = '';
  runnerPid = 0;
  exitCode: number | null = null;
  jobs = 0;
  busy = false;
  claimed = false;
  ready = false;
  ended = false;
  onEnd: () => void = () => undefined;

  constructor(options: RunnerProcessOptions) {
    this.idleTtlMs = options.idleTtlMs;
    this.maxRssMb = options.maxRssMb;
    const realDirs = [...new Set(options.tessdataDirs.map((dir) => safeRealpath(dir)))];
    this.allowedTessdataDirs = new Set(realDirs);

    const args: string[] = [];
    const customLib = readConfigVar(TESSERACT_RUNNER_LIB_ENV)?.trim();
    if (customLib) args.push('--lib', customLib);
    for (const dir of realDirs) args.push('--tessdata-dir', dir);
    args.push('--max-jobs', String(options.maxJobs));

    const confineLinux = process.platform === 'linux' && !fileConfinementDisabled();
    this.confined = confineLinux;
    if (confineLinux) {
      args.push('--confine');
      if (strictSandboxEnabled()) args.push('--require');
      args.push('--rlimit-as-mb', String(RLIMIT_AS_MB));
    }

    this.process = spawn(options.binary, args, {
      cwd: os.tmpdir(),
      env: getSanitizedEnvironment({ OMP_THREAD_LIMIT: '1' }, true),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });
    this.process.stdin?.on('error', () => undefined);
    this.process.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.process.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    this.process.once('exit', (code) => {
      this.exitCode = code;
      this.end(new TesseractRunnerDeclinedError(`tesseract-runner exited (${code ?? 'signal'})`));
    });
    this.process.once('error', (err) => {
      this.end(new TesseractRunnerDeclinedError(`tesseract-runner failed to start: ${err.message}`));
    });
  }

  get stderrText(): string {
    return Buffer.concat(this.stderrChunks, this.stderrBytes).toString('utf8').trim();
  }

  canServeTessdata(realTessdataDir: string): boolean {
    if (!this.confined) return true;
    return this.allowedTessdataDirs.has(realTessdataDir);
  }

  hasAffinity(affinityKey: string): boolean {
    return this.recentKeys.includes(affinityKey);
  }

  recordAffinity(affinityKey: string): void {
    const idx = this.recentKeys.indexOf(affinityKey);
    if (idx >= 0) this.recentKeys.splice(idx, 1);
    this.recentKeys.unshift(affinityKey);
    if (this.recentKeys.length > TESSERACT_RUNNER_MAX_CACHED_SESSIONS) {
      this.recentKeys.length = TESSERACT_RUNNER_MAX_CACHED_SESSIONS;
    }
  }

  exceedsRssLimit(): boolean {
    const pid = this.process.pid;
    if (!pid || this.maxRssMb <= 0) return false;
    const rss = getProcessRssMb(pid);
    return rss !== null && rss > this.maxRssMb;
  }

  whenReady(signal?: AbortSignal): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    if (this.ended) return Promise.resolve(false);
    signal?.throwIfAborted();
    return new Promise<boolean>((resolve, reject) => {
      const bootTimer = setTimeout(() => {
        this.kill(new TesseractRunnerDeclinedError('tesseract-runner boot timed out'));
        resolve(false);
      }, BOOT_TIMEOUT_MS);
      bootTimer.unref();
      const onAbort = (): void => {
        clearTimeout(bootTimer);
        this.bootWaiters = this.bootWaiters.filter((fn) => fn !== wake);
        reject(signal?.reason ?? new Error('The operation was aborted'));
      };
      const wake = (ok: boolean): void => {
        clearTimeout(bootTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      this.bootWaiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async sendRequest(
    encode: (id: number) => Buffer[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<RawReplyFrame> {
    if (this.ended) throw new TesseractRunnerDeclinedError('tesseract-runner ended before request');
    this.busy = true;
    this.setReferenced(true);
    this.clearIdleTimer();
    const id = this.nextId++;
    const parts = encode(id);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      return await new Promise<RawReplyFrame>((resolve, reject) => {
        this.waiting = { id, resolve, reject };
        timer = setTimeout(() => {
          this.kill(new OcrEngineUnavailableError(`Tesseract runner did not finish within ${timeoutMs} ms.`));
        }, timeoutMs + TIMEOUT_BACKSTOP_MS);
        onAbort = (): void => {
          this.kill(signal?.reason ?? new Error('The operation was aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.memoryTimer = setInterval(() => {
          if (this.exceedsRssLimit()) {
            this.kill(
              new OcrEngineUnavailableError(`Tesseract runner exceeded its ${this.maxRssMb} MB memory limit.`)
            );
          }
        }, MEMORY_POLL_MS);
        this.memoryTimer.unref();
        const stdin = this.process.stdin;
        if (!stdin || stdin.destroyed) {
          this.kill(new TesseractRunnerDeclinedError('tesseract-runner stdin closed'));
          return;
        }
        stdin.cork();
        for (const part of parts) stdin.write(part);
        stdin.uncork();
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (this.memoryTimer) clearInterval(this.memoryTimer);
      this.memoryTimer = null;
      this.waiting = null;
      this.busy = false;
      this.claimed = false;
      if (!this.ended) {
        this.armIdle();
        this.setReferenced(false);
      }
    }
  }

  private onStderr(chunk: Buffer): void {
    if (this.stderrBytes >= MAX_STDERR_BYTES) return;
    const slice = chunk.subarray(0, MAX_STDERR_BYTES - this.stderrBytes);
    this.stderrChunks.push(slice);
    this.stderrBytes += slice.length;
  }

  private onStdout(chunk: Buffer): void {
    let frames: RawReplyFrame[];
    try {
      frames = this.reader.push(chunk);
    } catch (err) {
      this.kill(new TesseractRunnerDeclinedError(err instanceof Error ? err.message : 'invalid reply frame'));
      return;
    }
    for (const frame of frames) {
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: RawReplyFrame): void {
    if (frame.type === FRAME_READY) {
      try {
        const info = decodeReady(frame.body);
        this.version = info.version;
        this.runnerPid = info.pid;
      } catch (err) {
        this.kill(new TesseractRunnerDeclinedError(err instanceof Error ? err.message : 'malformed ready frame'));
        return;
      }
      this.ready = true;
      const waiters = this.bootWaiters;
      this.bootWaiters = [];
      for (const wake of waiters) wake(true);
      if (!this.claimed) {
        this.busy = false;
        this.armIdle();
        this.setReferenced(false);
      }
      return;
    }
    if (this.waiting && frame.id === this.waiting.id) {
      const pending = this.waiting;
      this.waiting = null;
      pending.resolve(frame);
      return;
    }
    this.kill(new TesseractRunnerDeclinedError(`Unexpected reply frame id=${frame.id} type=${frame.type}`));
  }

  private setReferenced(on: boolean): void {
    if (on === this.referenced) return;
    this.referenced = on;
    const handles: UnreffableHandle[] = [
      this.process,
      this.process.stdin as UnreffableHandle,
      this.process.stdout as UnreffableHandle,
      this.process.stderr as UnreffableHandle,
    ];
    for (const h of handles) {
      if (on) h?.ref?.();
      else h?.unref?.();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdle(): void {
    this.clearIdleTimer();
    if (this.idleTtlMs <= 0) return;
    this.idleTimer = setTimeout(() => this.stop(), this.idleTtlMs);
    this.idleTimer.unref();
  }

  private end(error: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.ready = false;
    this.clearIdleTimer();
    if (this.memoryTimer) clearInterval(this.memoryTimer);
    this.memoryTimer = null;
    const waiters = this.bootWaiters;
    this.bootWaiters = [];
    for (const wake of waiters) wake(false);
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error);
    this.onEnd();
  }

  kill(error: unknown): void {
    this.end(error);
    killProcessGroup(this.process.pid, 'SIGKILL');
    try {
      this.process.kill('SIGKILL');
    } catch {
      // already exited
    }
  }

  stop(): void {
    this.end(new TesseractRunnerDeclinedError('tesseract-runner stopped'));
    try {
      this.process.stdin?.end();
    } catch {
      // already closed
    }
    const child = this.process;
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killProcessGroup(child.pid, 'SIGKILL');
      }
    }, STOP_GRACE_MS).unref();
  }
}

// --- Persistent Worker Pool ----------------------------------------------------------------------------------

class TesseractRunnerPool {
  private readonly workers = new Set<TesseractRunnerProcess>();
  private readonly slots: Semaphore;
  private readonly maxWorkers: number;
  private retryAfter = 0;
  private ranCount = 0;
  private fallbackCount = 0;

  constructor(maxWorkers: number = tesseractRunnerPoolSize()) {
    this.maxWorkers = maxWorkers;
    this.slots = new Semaphore(maxWorkers, ocrQueue(MAX_QUEUED_JOBS, 'native tesseract runs'));
  }

  get state(): {
    available: boolean;
    maxWorkers: number;
    workers: number;
    readyWorkers: number;
    ran: number;
    fallbacks: number;
  } {
    let readyWorkers = 0;
    for (const w of this.workers) {
      if (w.ready && !w.ended) readyWorkers++;
    }
    return {
      available: this.isAvailable(),
      maxWorkers: this.maxWorkers,
      workers: this.workers.size,
      readyWorkers,
      ran: this.ranCount,
      fallbacks: this.fallbackCount,
    };
  }

  isAvailable(): boolean {
    if (!tesseractRunnerEnabled()) return false;
    if (Date.now() < this.retryAfter) return false;
    return runnerBinaryPath() !== null;
  }

  idleWorkersFor(tessdataDir: string, lang: string, oem: number): number {
    const realDir = safeRealpath(tessdataDir);
    const key = `${realDir}\u0000${lang}\u0000${oem}`;
    let count = 0;
    for (const w of this.workers) {
      if (!w.busy && !w.ended && w.ready && w.canServeTessdata(realDir) && w.hasAffinity(key)) {
        count++;
      }
    }
    return count;
  }

  async warmOne(tessdataDir?: string): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const binary = runnerBinaryPath();
    if (!binary) return false;
    const dir = tessdataDir ?? STANDARD_TESSDATA_CANDIDATES.find((d) => fs.existsSync(d));
    const dirs = dir ? [dir] : [];
    for (const w of this.workers) {
      if (!w.ended && w.ready && (!dir || w.canServeTessdata(safeRealpath(dir)))) return true;
    }
    const worker = this.spawnWorker(binary, dirs);
    const ok = await worker.whenReady();
    if (!ok) {
      if (worker.exitCode === EXIT_CONFINE_FAILED && strictSandboxEnabled()) {
        throw sandboxUnavailable(
          `tesseract-runner failed confinement (${worker.stderrText || 'exit 125'})`
        );
      }
      this.retryAfter = Date.now() + RESTART_BACKOFF_MS;
      return false;
    }
    return true;
  }

  private spawnWorker(binary: string, tessdataDirs: readonly string[]): TesseractRunnerProcess {
    const maxJobs = resolveTesseractRunnerMaxJobs();
    const worker = new TesseractRunnerProcess({
      binary,
      tessdataDirs,
      maxJobs,
      idleTtlMs: TESSERACT_RUNNER_IDLE_TTL_MS,
      maxRssMb: TESSERACT_RUNNER_MAX_RSS_MB,
    });
    this.workers.add(worker);
    worker.onEnd = () => this.workers.delete(worker);
    return worker;
  }

  private evictExpiredIdle(maxJobs: number): void {
    for (const w of [...this.workers]) {
      if (w.busy || w.ended) continue;
      if (w.jobs >= maxJobs || w.exceedsRssLimit()) w.stop();
    }
  }

  private pickIdleWorker(realDir: string, affinityKey: string): TesseractRunnerProcess | null {
    let fallback: TesseractRunnerProcess | null = null;
    for (const w of this.workers) {
      if (w.busy || w.ended || !w.ready || !w.canServeTessdata(realDir)) continue;
      if (w.hasAffinity(affinityKey)) return w;
      if (fallback === null) fallback = w;
    }
    return fallback;
  }

  private async acquire(realDir: string, affinityKey: string, signal?: AbortSignal): Promise<TesseractRunnerProcess> {
    if (!tesseractRunnerEnabled()) {
      throw new TesseractRunnerDeclinedError('TESSERACT_RUNNER is disabled');
    }
    if (Date.now() < this.retryAfter) {
      throw new TesseractRunnerDeclinedError('tesseract-runner is in restart backoff');
    }
    const binary = runnerBinaryPath();
    if (!binary) {
      throw new TesseractRunnerDeclinedError('tesseract-runner binary not found');
    }
    const maxJobs = resolveTesseractRunnerMaxJobs();
    this.evictExpiredIdle(maxJobs);

    const idle = this.pickIdleWorker(realDir, affinityKey);
    if (idle) {
      idle.busy = true;
      idle.claimed = true;
      return idle;
    }

    if (this.workers.size >= this.maxWorkers) {
      for (const w of [...this.workers]) {
        if (!w.busy && !w.ended) {
          w.stop();
          break;
        }
      }
    }

    const worker = this.spawnWorker(binary, [realDir]);
    worker.busy = true;
    worker.claimed = true;
    let ok: boolean;
    try {
      ok = await worker.whenReady(signal);
    } catch (err) {
      worker.claimed = false;
      if (worker.ready && !worker.ended) worker.busy = false;
      throw err;
    }
    if (!ok) {
      if (worker.exitCode === EXIT_CONFINE_FAILED && strictSandboxEnabled()) {
        throw sandboxUnavailable(
          `tesseract-runner failed confinement (${worker.stderrText || 'exit 125'})`
        );
      }
      this.retryAfter = Date.now() + RESTART_BACKOFF_MS;
      const detail = worker.stderrText ? `: ${worker.stderrText}` : '';
      log.warn(`[ocr] tesseract-runner failed to start${detail}`);
      throw new TesseractRunnerDeclinedError(`tesseract-runner failed to start${detail}`);
    }
    return worker;
  }

  async runJob<T>(
    tessdataDir: string,
    affinityKey: string,
    fn: (worker: TesseractRunnerProcess) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const realDir = safeRealpath(tessdataDir);
    return this.slots.run(async () => {
      signal?.throwIfAborted();
      const worker = await this.acquire(realDir, affinityKey, signal);
      try {
        const result = await fn(worker);
        worker.jobs++;
        worker.recordAffinity(affinityKey);
        this.ranCount++;
        const maxJobs = resolveTesseractRunnerMaxJobs();
        if (!worker.ended && (worker.jobs >= maxJobs || worker.exceedsRssLimit())) {
          worker.stop();
        }
        return result;
      } catch (err) {
        if (err instanceof TesseractRunnerDeclinedError) this.fallbackCount++;
        throw err;
      }
    }, signal);
  }

  stopAll(): void {
    this.retryAfter = 0;
    for (const worker of [...this.workers]) worker.stop();
    this.workers.clear();
  }
}

let sharedPool: TesseractRunnerPool | null = null;

function getPool(): TesseractRunnerPool {
  sharedPool ??= new TesseractRunnerPool();
  return sharedPool;
}

export function startTesseractRunner(options?: { tessdataDir?: string }): Promise<boolean> {
  return getPool().warmOne(options?.tessdataDir);
}

export function stopTesseractRunner(): void {
  if (sharedPool) {
    sharedPool.stopAll();
    sharedPool = null;
  }
}

export function isTesseractRunnerAvailable(): boolean {
  return getPool().isAvailable();
}

export function tesseractRunnerState(): {
  available: boolean;
  maxWorkers: number;
  workers: number;
  readyWorkers: number;
  ran: number;
  fallbacks: number;
} {
  return getPool().state;
}

export function idleTesseractRunnerWorkers(tessdataDir: string, lang: string, oem: number): number {
  return sharedPool ? sharedPool.idleWorkersFor(tessdataDir, lang, oem) : 0;
}

// --- High-Level Recognition & OSD ----------------------------------------------------------------------------

export interface TesseractRunnerRecognizeRequest {
  tessdataDir: string;
  tesseractLang: string;
  /** Netpbm P4/P5/P6 buffer (from preprocessOcrImage / sliceNetpbmRows). */
  image: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
  pageSegMode?: string;
  engineMode?: number;
  dpi?: number;
  imageHeight?: number;
  textRows?: number;
  engineMarkup?: OcrEngineMarkupFormat;
  /** Skip single-block fallback retry (for example when recognizing horizontal page bands). */
  skipFallbackRetry?: boolean;
}

function normalizeTsvWithHeader(rawTsv: string): string {
  const trimmed = rawTsv.trimStart();
  if (trimmed.startsWith('level\tpage_num\t')) return rawTsv;
  return `${TSV_HEADER}\n${rawTsv}`;
}

function assertRecognizeResult(decoded: DecodedResult, timeoutMs: number): void {
  switch (decoded.kind) {
    case KIND_OK:
      return;
    case KIND_TIMEOUT:
      throw new OcrEngineUnavailableError(`Tesseract runner did not finish within ${timeoutMs} ms.`);
    case KIND_OUTPUT_LIMIT:
      throw new OcrEngineUnavailableError('Tesseract runner produced more output than the allowed limit.');
    case KIND_INIT_FAILED:
      throw new OcrEngineUnavailableError(`Tesseract runner failed to initialize language data: ${decoded.err}`);
    case KIND_REJECTED:
      throw new TesseractRunnerDeclinedError(`Tesseract runner rejected request: ${decoded.err}`);
    case KIND_ENGINE_ERROR:
    default:
      throw new TesseractRunnerDeclinedError(`Tesseract runner failed: ${decoded.err || `kind ${decoded.kind}`}`);
  }
}

const HOCR_LINE_SPAN_RE =
  /<span\b[^>]*class=['"](?:ocr_line|ocr_header|ocr_caption|ocr_textfloat)['"][^>]*title=['"]([^'"]+)['"]/g;
const HOCR_BBOX_RE = /\bbbox\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/;
const HOCR_BASELINE_RE = /\bbaseline\s+(-?[\d.]+)\s+(-?[\d.]+)/;
const HOCR_XSIZE_RE = /\bx_size\s+(-?[\d.]+)/;
const HOCR_XDESC_RE = /\bx_descenders\s+(-?[\d.]+)/;
const HOCR_XASC_RE = /\bx_ascenders\s+(-?[\d.]+)/;

interface HocrLineMetrics {
  bboxKey: string;
  baseline?: { x0: number; y0: number; x1: number; y1: number };
  rowHeight?: number;
  ascenders?: number;
  descenders?: number;
}

function parseHocrLineMetrics(hocr: string): HocrLineMetrics[] {
  const out: HocrLineMetrics[] = [];
  if (!hocr) return out;
  HOCR_LINE_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HOCR_LINE_SPAN_RE.exec(hocr)) !== null) {
    const title = match[1];
    const bbox = HOCR_BBOX_RE.exec(title);
    if (!bbox) continue;
    const left = Number(bbox[1]);
    const top = Number(bbox[2]);
    const right = Number(bbox[3]);
    const bottom = Number(bbox[4]);
    const entry: HocrLineMetrics = {
      bboxKey: `${left},${top},${Math.max(1, right - left)},${Math.max(1, bottom - top)}`,
    };
    const bl = HOCR_BASELINE_RE.exec(title);
    if (bl && right > left) {
      const slope = Number(bl[1]);
      const offset = Number(bl[2]);
      if (Number.isFinite(slope) && Number.isFinite(offset)) {
        entry.baseline = {
          x0: left,
          y0: bottom + offset,
          x1: right,
          y1: bottom + offset + slope * (right - left),
        };
      }
    }
    const xs = HOCR_XSIZE_RE.exec(title);
    if (xs && Number.isFinite(Number(xs[1]))) entry.rowHeight = Number(xs[1]);
    const xd = HOCR_XDESC_RE.exec(title);
    if (xd && Number.isFinite(Number(xd[1]))) entry.descenders = Number(xd[1]);
    const xa = HOCR_XASC_RE.exec(title);
    if (xa && Number.isFinite(Number(xa[1]))) entry.ascenders = Number(xa[1]);
    out.push(entry);
  }
  return out;
}

function hasBinaryLineMetricsMagic(buf: Buffer): boolean {
  return buf.length >= METRICS_HEADER_BYTES && buf.subarray(0, 4).equals(METRICS_MAGIC);
}

/**
 * Decodes the binary `LM01` line metrics payload produced by `tesseract-runner` (`FLAG_METRICS`).
 * Mirrors `TessBaseAPI::GetHOCRText` (`hocrrenderer.cpp`) sign conventions: `RowAttributes`
 * returns `descenders` negative (below baseline), so `descenders` is negated to match hOCR `x_descenders`.
 */
export function parseBinaryLineMetrics(buf: Buffer): HocrLineMetrics[] {
  if (!hasBinaryLineMetricsMagic(buf)) return [];
  const count = buf.readUInt32BE(4);
  if (count > MAX_METRICS_LINES || buf.length !== METRICS_HEADER_BYTES + count * METRICS_RECORD_BYTES) {
    return [];
  }
  const out: HocrLineMetrics[] = [];
  for (let i = 0; i < count; i++) {
    const off = METRICS_HEADER_BYTES + i * METRICS_RECORD_BYTES;
    const left = buf.readInt32BE(off);
    const top = buf.readInt32BE(off + 4);
    const right = buf.readInt32BE(off + 8);
    const bottom = buf.readInt32BE(off + 12);
    const recFlags = buf.readUInt32BE(off + 16);
    const entry: HocrLineMetrics = {
      bboxKey: `${left},${top},${Math.max(1, right - left)},${Math.max(1, bottom - top)}`,
    };
    if ((recFlags & METRICS_REC_HAS_BASELINE) !== 0) {
      const x0 = buf.readInt32BE(off + 20);
      const y0 = buf.readInt32BE(off + 24);
      const x1 = buf.readInt32BE(off + 28);
      const y1 = buf.readInt32BE(off + 32);
      if (x1 > x0) {
        entry.baseline = { x0, y0, x1, y1 };
      }
    }
    if ((recFlags & METRICS_REC_HAS_ROW_ATTRS) !== 0) {
      const rowHeight = buf.readFloatBE(off + 36);
      const rawDesc = buf.readFloatBE(off + 40);
      const ascenders = buf.readFloatBE(off + 44);
      if (Number.isFinite(rowHeight)) entry.rowHeight = rowHeight;
      if (Number.isFinite(rawDesc)) entry.descenders = rawDesc < 0 ? -rawDesc : rawDesc;
      if (Number.isFinite(ascenders)) entry.ascenders = ascenders;
    }
    out.push(entry);
  }
  return out;
}

function attachLineMetricsList(lineBlocks: OcrResult['lineBlocks'], metrics: HocrLineMetrics[]): void {
  if (!lineBlocks || lineBlocks.length === 0 || metrics.length === 0) return;
  const byBox = new Map<string, HocrLineMetrics[]>();
  for (const m of metrics) {
    let list = byBox.get(m.bboxKey);
    if (!list) {
      list = [];
      byBox.set(m.bboxKey, list);
    }
    list.push(m);
  }
  for (let i = 0; i < lineBlocks.length; i++) {
    const block = lineBlocks[i];
    const key = `${block.bbox.x},${block.bbox.y},${block.bbox.width},${block.bbox.height}`;
    const list = byBox.get(key);
    let m: HocrLineMetrics | undefined;
    if (list && list.length > 0) {
      m = list.shift();
    } else if (metrics.length === lineBlocks.length) {
      m = metrics[i];
    }
    if (!m) continue;
    if (m.baseline) block.baseline = m.baseline;
    if (m.rowHeight !== undefined) block.rowHeight = m.rowHeight;
    if (m.ascenders !== undefined) block.ascenders = m.ascenders;
    if (m.descenders !== undefined) block.descenders = m.descenders;
  }
}

function attachHocrLineMetrics(lineBlocks: OcrResult['lineBlocks'], hocr: string): void {
  if (!lineBlocks || lineBlocks.length === 0 || !hocr) return;
  attachLineMetricsList(lineBlocks, parseHocrLineMetrics(hocr));
}

async function runSingleRecognition(
  request: TesseractRunnerRecognizeRequest,
  rawPixels: DecodedRawPixels,
  pageSegMode: string,
  engineMode: number
): Promise<OcrResult> {
  const timeoutMs = request.timeoutMs ?? OCR_CLI_TIMEOUT_MS;
  const psm = Number.parseInt(pageSegMode, 10);
  if (!Number.isInteger(psm) || psm < 0 || psm > MAX_PSM) {
    throw new TesseractRunnerDeclinedError(`Invalid pageSegMode '${pageSegMode}'`);
  }
  const realDir = safeRealpath(request.tessdataDir);
  const affinityKey = `${realDir}\u0000${request.tesseractLang}\u0000${engineMode}`;
  const explicitMarkup = request.engineMarkup;

  const frame = await getPool().runJob(
    realDir,
    affinityKey,
    (worker) =>
      worker.sendRequest(
        (id) =>
          encodeRecognizeFrame(id, {
            timeoutMs,
            psm,
            oem: engineMode,
            dpi: request.dpi ?? 0,
            engineMarkup: explicitMarkup,
            lineMetrics: explicitMarkup === undefined,
            tessdataDir: realDir,
            lang: request.tesseractLang,
            image: rawPixels,
          }),
        timeoutMs,
        request.signal
      ),
    request.signal
  );

  if (frame.type !== FRAME_RESULT) {
    throw new TesseractRunnerDeclinedError(`Unexpected reply frame type ${frame.type}`);
  }
  const decoded = decodeResult(frame.body);
  assertRecognizeResult(decoded, timeoutMs);

  const parsed = parseTesseractTsv(
    normalizeTsvWithHeader(decoded.tsv),
    request.tesseractLang,
    decoded.utf8
  );
  if (hasBinaryLineMetricsMagic(decoded.markupBytes)) {
    attachLineMetricsList(parsed.lineBlocks, parseBinaryLineMetrics(decoded.markupBytes));
  } else if ((explicitMarkup === 'hocr' || explicitMarkup === undefined) && decoded.markup) {
    attachHocrLineMetrics(parsed.lineBlocks, decoded.markup);
  }
  if (explicitMarkup) {
    return { ...parsed, engineMarkup: { format: explicitMarkup, content: decoded.markup } };
  }
  return parsed;
}

/**
 * Recognizes a Netpbm P4/P5/P6 image using the persistent native `tesseract-runner` worker pool.
 * Applies the same small-crop segmentation and single-block fallback retry policy as `recognizeWithCli`
 * and parses TSV via `parseTesseractTsv` so calibration tables match 100%.
 */
export async function recognizeWithTesseractRunner(
  request: TesseractRunnerRecognizeRequest
): Promise<OcrResult> {
  const rawPixels = parseNetpbmImage(request.image);
  const baseSeg = ocrSegmentationFor(request.tesseractLang);
  const engineMode = request.engineMode ?? baseSeg.engineMode;
  const imageMode = ocrSegmentationFor(request.tesseractLang, request.imageHeight, request.textRows).pageSegMode;

  if (!request.pageSegMode && imageMode !== baseSeg.pageSegMode) {
    return runSingleRecognition(request, rawPixels, imageMode, engineMode);
  }

  const chosenMode = request.pageSegMode ?? baseSeg.pageSegMode;
  const first = await runSingleRecognition(request, rawPixels, chosenMode, engineMode);
  const fallbackMode = ocrFallbackPageSegMode(request.tesseractLang);
  if (request.skipFallbackRetry || !fallbackMode || request.pageSegMode) return first;

  const koreanFragmented =
    includesKoreanLanguage(request.tesseractLang) &&
    assessKoreanLayoutCoherence(first, first.imageWidth).fragmented;
  if (first.wordCount > 0 && !koreanFragmented) return first;

  const retry = await runSingleRecognition(request, rawPixels, fallbackMode, engineMode);
  if (koreanFragmented) {
    return scoreKoreanNeuralCandidate(retry, 'cli', retry.imageWidth) >
      scoreKoreanNeuralCandidate(first, 'cli', first.imageWidth)
      ? retry
      : first;
  }
  return fallbackReadsMore(first.wordCount, retry.wordCount) ? retry : first;
}

export interface TesseractRunnerOsdRequest {
  tessdataDir: string;
  /** Netpbm P4/P5/P6 image buffer (e.g. from `densestTextWindow`). */
  image: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs orientation and script detection (`osd` / `OEM_TESSERACT_ONLY`) via the native runner pool.
 * Returns `null` when Tesseract reports too few characters; converts `orient_deg` to clockwise
 * `rotateDegrees = (360 - orient_deg) % 360` matching `parseOsdOutput`.
 */
export async function runOsdWithTesseractRunner(
  request: TesseractRunnerOsdRequest
): Promise<OsdReading | null> {
  const rawPixels = parseNetpbmImage(request.image);
  const timeoutMs = request.timeoutMs ?? OSD_TIMEOUT_MS;
  const realDir = safeRealpath(request.tessdataDir);
  const affinityKey = `${realDir}\u0000osd\u00000`;

  const frame = await getPool().runJob(
    realDir,
    affinityKey,
    (worker) =>
      worker.sendRequest(
        (id) =>
          encodeOsdFrame(id, {
            timeoutMs,
            tessdataDir: realDir,
            image: rawPixels,
          }),
        timeoutMs,
        request.signal
      ),
    request.signal
  );

  if (frame.type !== FRAME_OSD_RESULT) {
    throw new TesseractRunnerDeclinedError(`Unexpected OSD reply frame type ${frame.type}`);
  }
  const decoded = decodeOsdResult(frame.body);
  if (decoded.kind === KIND_TOO_FEW_CHARS) return null;
  if (decoded.kind === KIND_INIT_FAILED) {
    throw new OcrEngineUnavailableError(`Tesseract runner failed to initialize OSD data: ${decoded.err}`);
  }
  if (decoded.kind === KIND_TIMEOUT) {
    throw new OcrEngineUnavailableError(`Tesseract runner OSD did not finish within ${timeoutMs} ms.`);
  }
  if (decoded.kind !== KIND_OK) {
    throw new TesseractRunnerDeclinedError(`Tesseract runner OSD failed (${decoded.kind}): ${decoded.err}`);
  }
  if (decoded.scriptName.trim() === '') return null;

  const normalizedOrient = ((decoded.orientDeg % FULL_TURN_DEGREES) + FULL_TURN_DEGREES) % FULL_TURN_DEGREES;
  const rotateDegrees = (FULL_TURN_DEGREES - normalizedOrient) % FULL_TURN_DEGREES;
  return normalizeOsdReading({
    rotateDegrees,
    orientationConfidence: decoded.orientConf,
    script: decoded.scriptName,
    scriptConfidence: decoded.scriptConf,
  });
}

// Re-export SandboxUnavailableError guard check for callers
export { SandboxUnavailableError };
