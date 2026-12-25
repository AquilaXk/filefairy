import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describeFetchFailure } from '../bench/http-retry';
import { fetchBytes, retryDelayMs } from '../bench/realworld/http';
import { inflateEntry, localHeaderLength, locateCentralDirectory, parseCentralDirectory, ZipRangeError } from '../bench/realworld/zip-range';
import { ManifestError, MANIFEST_PATH, parseManifest, readManifest, type CorpusFile, type CorpusManifest } from '../bench/realworld/manifest';
import { DEFAULT_PER_FILE, planJobs, shardJobs } from '../bench/realworld/plan';
import { answeredStatus, crashDetail, exitSummary, isTypedRefusal } from '../bench/realworld/verdict';
import { SandboxedProcessError } from '../src/lib/security/process-sandbox';
import { evaluate, knownRefusal, mergeShards, pairStats, readKnownFailures, readKnownRefusals, renderMarkdown, REPORT_SCHEMA, type JobRecord, type ShardReport } from '../bench/realworld/report';
import { ocrPageCount } from '../bench/realworld/ocr-path';
import { outputProblem, PAGE_TARGETS } from '../bench/realworld/output-check';
import { ANSWER_GRACE_MS, answerWindowMs, childOcrOnnxThreads, childOcrPageBudgetMs, childOcrPageConcurrency, childPdfPageConcurrency, descendantPids, JobPool, MAX_JOB_DEADLINE_MS, MAX_REGRESSION_JOB_DEADLINE_MS, NIGHTLY_WORKERS, poolChildEnv, REGRESSION_SHARD_TIMEOUT_MS, REGRESSION_TOLERATED_HUNG_JOBS, scaledDeadlineMs, TOLERATED_HUNG_JOBS } from '../bench/realworld/pool';
import { PDF_PAGE_CONCURRENCY_ENV } from '../src/worker/poppler-ppm';
import { ONNX_MAX_HELPER_THREADS, ONNX_OCR_THREADS_ENV } from '../src/lib/conversions/ocr-onnx-helper';
import { OCR_PAGE_CONCURRENCY_ENV } from '../src/lib/conversions/ocr-page-batch';
import { OCR_JOB_DEADLINE_SHARE, OCR_PAGE_BUDGET_MS, ocrRequiredDeadlineMs } from '../src/lib/conversions/ocr-work-budget';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { getAvailableTargetFormats } from '../src/lib/registry';
import { captureError } from './helpers/capture-error';
import { getOracleToolPath } from './helpers/differential-oracle';
import { runConvert } from './helpers/imagemagick';
import { oracleTest } from './helpers/oracle-test';
import { authorWithReferenceSuite } from './helpers/office-pair-fixtures';
import { waitUntilStopped } from './helpers/process-state';

/**
 * The real-world corpus runner (bench/realworld): range reads out of ZIP archives, manifest validation, the job plan
 * and sharding, verdicts, the gate, and the isolated job pool. ZIP archives come from JSZip, an independent writer, so
 * the reader is checked against bytes it did not produce.
 */

const SHA = 'a'.repeat(64);
const PAYLOAD_TEXT = 'real-world corpus payload '.repeat(200);
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const HANG_DEADLINE_MS = 1;
const JOB_DEADLINE_MS = 120_000;
/** How long the input of a slow job is held back: far past the pool deadline, however fast the host. */
const HELD_BACK_MS = 100;
/** A wrong pool that waits on a pipe nobody writes would hold the case until its timeout: the pipe is written to after this long. */
const RELEASE_AFTER_MS = 5_000;
const RELEASE_POLL_MS = 100;
const POOL_TEST_TIMEOUT_MS = 240_000;
const HEAP_MB = 1024;
const MIN_CORPUS_FILES = 5000;

/**
 * A file name whose read blocks until a writer opens it (a named pipe). The job server reads its input first, so a job on
 * this name cannot answer before the test lets it: a deadline that must beat the answer does so on any host, where a job on
 * a real file races the deadline against the conversion.
 */
function pipeInput(dir: string, name: string): string {
  const pipe = path.join(dir, name);
  execFileSync('mkfifo', [pipe]);
  return pipe;
}

/**
 * Writes `data` to every reader that waits on `pipe` from RELEASE_AFTER_MS on, so that a pool that ignores a deadline gets an
 * answer, fails the case on its verdict within seconds and reaches the case's `finally`. A pool that kills the job at its
 * deadline has no reader left, and a write end opened without blocking finds none.
 */
function releaseReaders(pipe: string, data: Buffer): () => void {
  let timer = setTimeout(poll, RELEASE_AFTER_MS);
  function poll(): void {
    try {
      const fd = fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      fs.writeSync(fd, data);
      fs.closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;
    }
    timer = setTimeout(poll, RELEASE_POLL_MS);
  }
  return () => clearTimeout(timer);
}

async function zipOf(files: Record<string, Buffer>, compression: 'STORE' | 'DEFLATE', comment?: string): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) zip.file(name, data);
  return zip.generateAsync({ type: 'nodebuffer', compression, comment });
}

/** Reads every entry of `archive` the way the fetcher does: tail, central directory, local header, data. */
function readEntries(archive: Buffer): Map<string, Buffer> {
  const tail = archive.subarray(Math.max(0, archive.length - 65_557));
  const location = locateCentralDirectory(tail);
  const entries = parseCentralDirectory(archive.subarray(location.offset, location.offset + location.size), location.entries);
  const out = new Map<string, Buffer>();
  for (const entry of entries) {
    const start = entry.localHeaderOffset + localHeaderLength(archive.subarray(entry.localHeaderOffset, entry.localHeaderOffset + 30));
    out.set(entry.name, inflateEntry(entry, archive.subarray(start, start + entry.compressedSize)));
  }
  return out;
}

describe('ZIP range reader', () => {
  const files = { 'a/report.pdf': Buffer.from(PAYLOAD_TEXT), 'b.bin': Buffer.from([0, 1, 2, 3, 255]), 'empty.txt': Buffer.alloc(0) };

  for (const compression of ['STORE', 'DEFLATE'] as const) {
    it(`extracts every ${compression.toLowerCase()} entry byte for byte`, async () => {
      const entries = readEntries(await zipOf(files, compression));
      expect([...entries.keys()].sort()).toEqual(Object.keys(files).sort());
      for (const [name, data] of Object.entries(files)) expect(entries.get(name)?.equals(data)).toBe(true);
    });
  }

  it('finds the end record behind an archive comment', async () => {
    const entries = readEntries(await zipOf(files, 'DEFLATE', 'x'.repeat(5000)));
    expect(entries.get('b.bin')).toEqual(Buffer.from([0, 1, 2, 3, 255]));
  });

  it('refuses a tail without an end record, a ZIP64 marker and a wrong data length', async () => {
    expect(() => locateCentralDirectory(Buffer.alloc(100))).toThrow(ZipRangeError);
    const archive = await zipOf(files, 'STORE');
    const tail = Buffer.from(archive.subarray(archive.length - 22));
    tail.writeUInt32LE(0xffffffff, 16);
    expect(() => locateCentralDirectory(tail)).toThrow(/ZIP64/);
    expect(() => inflateEntry({ name: 'x', method: 0, compressedSize: 4, size: 4, localHeaderOffset: 0 }, Buffer.alloc(3))).toThrow(/expected 4/);
    expect(() => localHeaderLength(Buffer.alloc(30))).toThrow(/local file header/);
  });
});

describe('corpus manifest', () => {
  const base = (files: unknown[]): string =>
    JSON.stringify({ schema: 1, sources: [{ id: 'src', description: 'd', licence: 'Apache License 2.0' }], files });
  const file = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'src-one.pdf',
    source: 'src',
    format: 'pdf',
    size: 10,
    sha256: SHA,
    origin: { kind: 'file', url: 'https://example.org/one.pdf' },
    ...overrides,
  });

  it('accepts a well-formed manifest', () => {
    expect(parseManifest(base([file()])).files.map((f) => f.id)).toEqual(['src-one.pdf']);
  });

  for (const [label, entry, message] of [
    ['a path-traversal id', file({ id: '../etc/passwd' }), /safe file name/],
    ['a short digest', file({ sha256: 'abc' }), /sha256/],
    ['an unknown source', file({ source: 'other' }), /unknown source/],
    ['a plain-http origin', file({ origin: { kind: 'file', url: 'http://example.org/x' } }), /https/],
    ['a zip origin without an offset', file({ origin: { kind: 'zip', archive: 'https://example.org/a.zip', entry: 'x', compressedSize: 1, method: 8 } }), /offset/],
  ] as const) {
    it(`refuses ${label}`, async () => {
      const error = await captureError(async () => parseManifest(base([entry])));
      expect(error).toBeInstanceOf(ManifestError);
      expect((error as Error).message).toMatch(message);
    });
  }

  it('refuses duplicate ids and a source without a licence', () => {
    expect(() => parseManifest(base([file(), file()]))).toThrow(/duplicate/);
    expect(() => parseManifest(JSON.stringify({ schema: 1, sources: [{ id: 'src', description: '', licence: ' ' }], files: [] }))).toThrow(/licence/);
  });
});

describe('job plan and shards', () => {
  const corpusFile = (id: string, format: string): CorpusFile => ({ id, source: 's', format, size: 1, sha256: SHA, origin: { kind: 'file', url: 'https://x/y' } });
  const files = [...Array.from({ length: 7 }, (_, i) => corpusFile(`p${i}`, 'pdf')), corpusFile('t0', 'txt'), corpusFile('none', 'zzz')];
  const targets: Record<string, string[]> = { pdf: ['docx', 'html', 'png', 'txt', 'jpg'], txt: ['pdf'] };
  const jobs = planJobs(files, (format) => targets[format] ?? [], 2);

  it('covers every advertised target and skips formats without targets', () => {
    expect(jobs).toHaveLength(7 * 2 + 1);
    expect(new Set(jobs.filter((j) => j.file.format === 'pdf').map((j) => j.target))).toEqual(new Set(targets.pdf));
    expect(jobs.some((j) => j.file.id === 'none')).toBe(false);
    expect(new Set(jobs.filter((j) => j.file.id === 'p0').map((j) => j.target)).size).toBe(2);
  });

  it('puts each file with all its jobs in exactly one shard', () => {
    const shards = [0, 1, 2].map((s) => shardJobs(jobs, s, 3));
    expect(shards.flat()).toHaveLength(jobs.length);
    const owner = new Map<string, number>();
    shards.forEach((shard, s) => shard.forEach((job) => {
      expect(owner.get(job.file.id) ?? s).toBe(s);
      owner.set(job.file.id, s);
    }));
    expect(() => shardJobs(jobs, 3, 3)).toThrow(RangeError);
  });
});

describe('verdicts and gate', () => {
  it('maps errors to the status the API answers', () => {
    expect(answeredStatus({ typed: false, status: null })).toBe(500);
    expect(answeredStatus({ typed: true, status: null })).toBe(400);
    expect(isTypedRefusal({ typed: true, status: 413 })).toBe(true);
    expect(isTypedRefusal({ typed: true, status: 503 })).toBe(true);
    expect(isTypedRefusal({ typed: true, status: 500 })).toBe(false);
    expect(isTypedRefusal({ typed: false, status: null })).toBe(false);
  });

  const record = (verdict: JobRecord['verdict'], i: number): JobRecord => ({ file: `f${i}`, source: 'pdf', target: 'txt', verdict, ms: i });

  it('fails on a crash and on a refusal rate above the baseline', () => {
    const clean = Array.from({ length: 30 }, (_, i) => record(i < 3 ? 'refused' : 'ok', i));
    expect(evaluate(clean, { schema: REPORT_SCHEMA, refusalRate: { 'pdf->txt': 0.1 } }).pass).toBe(true);
    expect(evaluate([...clean, record('crash', 99)], null).fatal.map((j) => j.file)).toEqual(['f99']);
    const worse = Array.from({ length: 30 }, (_, i) => record(i < 9 ? 'refused' : 'ok', i));
    expect(evaluate(worse, { schema: REPORT_SCHEMA, refusalRate: { 'pdf->txt': 0.1 } }).refusalRegressions).toEqual([{ pair: 'pdf->txt', baseline: 0.1, now: 0.3 }]);
    expect(pairStats(worse)[0]).toMatchObject({ pair: 'pdf->txt', jobs: 30, refusalRate: 0.3, p95Ms: 28 });
  });

  it('reports a tracked failure without failing on it, and still fails on an untracked one', () => {
    const tracked: JobRecord = { file: 'k', source: 'ppt', target: 'odp', verdict: 'crash', ms: 1, detail: 'Error: Unsupported conversion from PPT to odp' };
    const untracked: JobRecord = { ...tracked, file: 'u', detail: 'TypeError: cannot read properties of undefined' };
    const known = [{ pair: '*', verdict: 'crash' as const, detail: '^Error: Unsupported conversion from ', issue: 631 }];
    const gate = evaluate([tracked, untracked], null, known);
    expect(gate.known).toEqual([{ job: tracked, issue: 631 }]);
    expect(gate.fatal.map((j) => j.file)).toEqual(['u']);
    expect(gate.pass).toBe(false);
    expect(evaluate([tracked], null, known).pass).toBe(true);
  });

  it('matches a known failure to one corpus file when it names the file, so the same crash in another file still fails the gate', () => {
    const tracked: JobRecord = { file: 'office-document-attachments.docx', source: 'docx', target: 'jpg', verdict: 'crash', ms: 1, detail: 'SandboxedProcessError: exit 139' };
    const other: JobRecord = { ...tracked, file: 'another.docx' };
    const known = [{ pair: 'docx->jpg', verdict: 'crash' as const, detail: '^SandboxedProcessError: ', file: 'office-document-attachments.docx', issue: 760 }];
    const gate = evaluate([tracked, other], null, known);
    expect(gate.known).toEqual([{ job: tracked, issue: 760 }]);
    expect(gate.fatal.map((j) => j.file)).toEqual(['another.docx']);
  });

  it('names how a sandboxed process ended in the detail of a crash, so a known failure can pin it', () => {
    expect(exitSummary(new SandboxedProcessError('Warning: failed to launch javaldx', 139, 'Warning: failed to launch javaldx'))).toBe('exit 139');
    expect(exitSummary(new SandboxedProcessError('Process terminated by signal SIGSEGV', null, '', 'SIGSEGV'))).toBe('signal SIGSEGV');
    expect(exitSummary(new TypeError('x is undefined'))).toBeNull();
    expect(crashDetail('SandboxedProcessError', 'Warning: failed', 'exit 139')).toBe('SandboxedProcessError (exit 139): Warning: failed');
    expect(crashDetail('TypeError', 'x is undefined', null)).toBe('TypeError: x is undefined');
  });

  it('excuses the tracked office suite crash of a file only with its exit 139 or SIGSEGV, so another failure of that file still fails the gate', () => {
    const stderr = 'Warning: failed to launch javaldx - java may not function correctly\n';
    const job = (target: string, file: string, exit: string): JobRecord => ({
      file,
      source: 'docx',
      target,
      verdict: 'crash',
      ms: 1,
      detail: crashDetail('SandboxedProcessError', stderr, exit),
    });
    const tracked = 'office-document-wordwithattachments.docx';
    // The entries the list held for this file until its crash was fixed (#783), kept here as the example of the exit-status match.
    const entry = (pair: string) => ({ pair, verdict: 'crash', detail: '^SandboxedProcessError \\((exit 139|signal SIGSEGV)\\): Warning: failed to launch javaldx', file: tracked, issue: 760 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-known-'));
    const listFile = path.join(dir, 'known-failures.json');
    fs.writeFileSync(listFile, JSON.stringify([entry('docx->jpg'), entry('docx->png')]));
    const jobs = [
      job('jpg', tracked, 'exit 139'),
      job('png', tracked, 'signal SIGSEGV'),
      job('jpg', tracked, 'exit 1'),
      job('png', tracked, 'signal SIGKILL'),
      job('jpg', 'another.docx', 'exit 139'),
    ];
    const known = readKnownFailures(listFile);
    fs.rmSync(dir, { recursive: true, force: true });
    const gate = evaluate(jobs, null, known);
    expect(gate.known.map((k) => [k.job.target, k.job.detail?.slice(0, 40), k.issue])).toEqual([
      ['jpg', 'SandboxedProcessError (exit 139): Warnin', 760],
      ['png', 'SandboxedProcessError (signal SIGSEGV): ', 760],
    ]);
    expect(gate.fatal).toEqual(jobs.slice(2));
  });

  it('accepts only known failures that name their tracking issue and a failing verdict', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-known-'));
    const write = (body: unknown): string => {
      const file = path.join(dir, `${Math.random()}.json`);
      fs.writeFileSync(file, JSON.stringify(body));
      return file;
    };
    expect(() => readKnownFailures(write([{ pair: '*', verdict: 'crash', detail: 'x' }]))).toThrow(/issue/);
    expect(() => readKnownFailures(write([{ pair: '*', verdict: 'ok', detail: 'x', issue: 1 }]))).toThrow(/not a failure/);
    expect(readKnownFailures().every((k) => k.issue > 0)).toBe(true);
  });

  it('explains a typed refusal of a named file by its reason without changing the gate, and leaves other refusals unexplained', () => {
    const refused = (file: string, detail: string): JobRecord => ({ file, source: 'dds', target: 'png', verdict: 'refused', ms: 1, detail });
    const explained = refused('texture.dds', 'ConversionFailedError: Invalid image: the DDS picture could not be decoded');
    const otherFile = refused('other.dds', explained.detail as string);
    const otherAnswer = refused('texture.dds', 'ConversionFailedError: Invalid image: it could not be decoded');
    const converted: JobRecord = { ...explained, verdict: 'ok', detail: undefined };
    const list = [{ file: 'texture.dds', detail: '^ConversionFailedError: Invalid image: the DDS picture could not be decoded$', reason: 'CI runner only: ImageMagick 6 has no BC7 reader.', issue: 783 }];
    const jobs = [explained, otherFile, otherAnswer, converted];
    const gate = evaluate(jobs, null, [], list);
    expect(gate.knownRefusals).toEqual([{ job: explained, reason: 'CI runner only: ImageMagick 6 has no BC7 reader.' }]);
    expect(gate.pass).toBe(evaluate(jobs, null).pass);
    expect(renderMarkdown(jobs, gate)).toContain('| texture.dds | 1 | CI runner only: ImageMagick 6 has no BC7 reader. |');
    expect(renderMarkdown(jobs, evaluate(jobs, null))).not.toContain('Known refusals');
  });

  it('accepts only known refusals that name their issue and their reason, for files the manifest has', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-refusals-'));
    const write = (body: unknown): string => {
      const file = path.join(dir, `${Math.random()}.json`);
      fs.writeFileSync(file, JSON.stringify(body));
      return file;
    };
    expect(() => readKnownRefusals(write([{ file: 'a', detail: 'x', reason: 'r' }]))).toThrow(/issue/);
    expect(() => readKnownRefusals(write([{ file: 'a', detail: 'x', reason: ' ', issue: 1 }]))).toThrow(/reason/);
    fs.rmSync(dir, { recursive: true, force: true });
    const manifestFiles = new Set((JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as { files: { id: string }[] }).files.map((file) => file.id));
    const listed = readKnownRefusals();
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((entry) => !manifestFiles.has(entry.file))).toEqual([]);
  });

  describe('a known refusal that names its pair', () => {
    const message = 'CorruptStreamError: Invalid PDF document: missing %PDF- header';
    const refused = (source: string, target: string, file = 'damaged.pdf'): JobRecord => ({ file, source, target, verdict: 'refused', ms: 1, detail: message });
    const row = { file: 'damaged.pdf', detail: '^CorruptStreamError: Invalid PDF document: missing %PDF- header$', reason: 'Damaged.', issue: 783 };
    const named = [{ ...row, source: 'pdf', target: ['docx', 'html'] }];

    it('explains the same file and message in the pairs it names, and in no other pair', () => {
      expect(knownRefusal(refused('pdf', 'docx'), named)).not.toBeNull();
      expect(knownRefusal(refused('pdf', 'html'), named)).not.toBeNull();
      expect(knownRefusal(refused('pdf', 'txt'), named), 'another target').toBeNull();
      expect(knownRefusal(refused('ps', 'docx'), named), 'another source').toBeNull();
      expect(knownRefusal(refused('pdf', 'docx', 'other.pdf'), named), 'another file').toBeNull();
      expect(evaluate([refused('pdf', 'txt')], null, [], named).knownRefusals).toEqual([]);
    });

    it('keeps a row without a pair valid for every pair, and one with a single target or only a source narrower', () => {
      expect(knownRefusal(refused('pdf', 'txt'), [row])).not.toBeNull();
      expect(knownRefusal(refused('pdf', 'txt'), [{ ...row, target: 'txt' }])).not.toBeNull();
      expect(knownRefusal(refused('pdf', 'png'), [{ ...row, target: 'txt' }])).toBeNull();
      expect(knownRefusal(refused('pdf', 'png'), [{ ...row, source: 'pdf' }])).not.toBeNull();
      expect(knownRefusal(refused('ps', 'png'), [{ ...row, source: 'pdf' }])).toBeNull();
    });

    it('refuses a pair that is empty or not text when the list is read', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-pairs-'));
      const read = (body: unknown): unknown => {
        const file = path.join(dir, `${Math.random()}.json`);
        fs.writeFileSync(file, JSON.stringify([body]));
        return readKnownRefusals(file);
      };
      try {
        expect(() => read({ ...row, source: '' })).toThrow(/source/);
        expect(() => read({ ...row, target: [] })).toThrow(/target/);
        expect(() => read({ ...row, target: ['docx', ''] })).toThrow(/target/);
        expect(() => read({ ...row, target: 7 })).toThrow(/target/);
        expect(read({ ...row, source: 'pdf', target: ['docx'] })).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is set on the six PDF rows and the Word row of the refusal tail, whose messages differ by target', () => {
      const tail = [
        ...['qpdf-issue-263', 'qpdf-issue-101', 'qpdf-issue-99', 'qpdf-issue-120', 'qpdf-issue-141b'].map((id) => `${id}.pdf`),
        'pdfjs-bug1020226.pdf',
        'office-document-59378.docx',
      ];
      const byFile = new Map(readKnownRefusals().map((entry) => [entry.file, entry]));
      for (const file of tail) {
        const entry = byFile.get(file);
        expect(entry?.source, `${file} source`).toBe(path.extname(file).slice(1));
        expect(entry?.target, `${file} target`).not.toBeUndefined();
      }
    });

    it('is advertised by the registry and planned for its file, for every row that names a target', () => {
      const { files: corpus } = readManifest();
      const planned = planJobs(corpus, (format) => getAvailableTargetFormats(format).map((def) => def.id), DEFAULT_PER_FILE);
      const files = new Map(corpus.map((file) => [file.id, file]));
      const stale: string[] = [];
      for (const entry of readKnownRefusals().filter((row) => row.target !== undefined)) {
        const format = files.get(entry.file)?.format;
        const source = entry.source ?? format;
        for (const target of [entry.target].flat()) {
          const advertised = getAvailableTargetFormats(source ?? '').some((def) => def.id === target);
          const runs = planned.some((job) => job.file.id === entry.file && job.target === target);
          if (!advertised || !runs) stale.push(`${entry.file} ${source}->${target}: advertised ${advertised}, planned ${runs}`);
        }
      }
      expect(stale).toEqual([]);
    });

    it('refuses a source or a target that is no format of the registry when the list is read', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-names-'));
      const read = (body: unknown): unknown => {
        const file = path.join(dir, `${Math.random()}.json`);
        fs.writeFileSync(file, JSON.stringify([body]));
        return readKnownRefusals(file);
      };
      try {
        expect(() => read({ ...row, source: 'pfd' })).toThrow(/source/);
        expect(() => read({ ...row, target: 'dcox' })).toThrow(/target/);
        expect(() => read({ ...row, target: ['docx', 'nosuchformat'] })).toThrow(/target/);
        expect(() => read({ ...row, target: 'constructor' })).toThrow(/target/);
        expect(read({ ...row, source: 'pdf', target: ['docx', 'html'] })).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('renders the pair table, the untracked failures with escaped details, and the tracked ones by issue', () => {
    const jobs: JobRecord[] = [
      { file: 'a', source: 'pdf', target: 'txt', verdict: 'ok', ms: 10 },
      { file: 'b', source: 'pdf', target: 'txt', verdict: 'crash', ms: 20, detail: 'TypeError: x | y' },
      { file: 'c', source: 'ppt', target: 'odp', verdict: 'crash', ms: 30, detail: 'Error: Unsupported conversion from PPT to odp' },
    ];
    const gate = evaluate(jobs, null, [{ pair: 'ppt->odp', verdict: 'crash', detail: '^Error: Unsupported', issue: 631 }]);
    const lines = renderMarkdown(jobs, gate).split('\n');
    expect(lines).toContain('Gate: **fail**. Jobs: 3. ok 1, refused 0, bad-output 0, crash 2, hang 0.');
    expect(lines).toContain('| pdf->txt | 2 | 1 | 0 | 0 | 1 | 0 | 20 |');
    expect(lines).toContain('| b | pdf->txt | crash | TypeError: x \\| y |');
    expect(lines).toContain('| #631 | 1 |');
    expect(lines.some((line) => line.startsWith('| c |'))).toBe(false);
  });

  it('refuses to merge an incomplete set of shards', () => {
    const shard = (n: number): ShardReport => ({ schema: REPORT_SCHEMA, shard: n, shards: 2, commit: 'c', jobs: [record('ok', n)] });
    expect(mergeShards([shard(0), shard(1)])).toHaveLength(2);
    expect(() => mergeShards([shard(0)])).toThrow(/1 of 2/);
  });
});

describe('isolated job pool', () => {
  let dir: string;
  let good: string;
  let broken: string;
  let blocked: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-pool-'));
    good = path.join(dir, 'good.png');
    broken = path.join(dir, 'broken.png');
    fs.writeFileSync(good, PNG_1X1);
    fs.writeFileSync(broken, Buffer.concat([PNG_1X1.subarray(0, 40), Buffer.alloc(16)]));
    blocked = pipeInput(dir, 'blocked.png');
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('converts a valid file, refuses a corrupt one with a typed error, and survives a hang', async () => {
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({ workers: 1, deadlineMs: JOB_DEADLINE_MS, heapMb: HEAP_MB, env });
    try {
      const [ok, refused] = await pool.runAll([
        { path: good, name: 'good.png', format: 'png', target: 'bmp' },
        { path: broken, name: 'broken.png', format: 'png', target: 'bmp' },
      ]);
      expect(ok.verdict).toBe('ok');
      expect(ok.bytes).toBeGreaterThan(54);
      expect(refused.verdict).toBe('refused');
    } finally {
      pool.stop();
    }
    const hanging = await JobPool.start({ workers: 1, deadlineMs: HANG_DEADLINE_MS, answerGraceMs: 0, heapMb: HEAP_MB, env });
    const stopReleasing = releaseReaders(blocked, PNG_1X1);
    try {
      const [first, second] = await hanging.runAll([
        { path: blocked, name: 'blocked.png', format: 'png', target: 'bmp' },
        { path: blocked, name: 'blocked.png', format: 'png', target: 'bmp' },
      ]);
      expect(first.verdict).toBe('hang');
      expect(second.verdict).toBe('hang');
      expect(first.detail).toMatch(/no answer within 1 ms/);
    } finally {
      stopReleasing();
      hanging.stop();
    }
  }, POOL_TEST_TIMEOUT_MS);
});

describe('the answer window of a job', () => {
  it('is the deadline the product holds the job to plus the time the product needs to answer after it stops the job', () => {
    expect(answerWindowMs(180_000)).toBe(180_000 + ANSWER_GRACE_MS);
    expect(answerWindowMs(180_000, 0)).toBe(180_000);
    // The job server aborts the job 2 s before its deadline and then kills the office suite and answers: the grace is longer than that.
    expect(ANSWER_GRACE_MS).toBeGreaterThan(2_000);
  });

  it('does not report a job as hung before the window, though its own deadline has passed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-window-'));
    const blocked = pipeInput(dir, 'blocked.png');
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const graceMs = 1_500;
    const pool = await JobPool.start({ workers: 1, deadlineMs: HANG_DEADLINE_MS, answerGraceMs: graceMs, heapMb: HEAP_MB, env });
    const stopReleasing = releaseReaders(blocked, PNG_1X1);
    try {
      const [hung] = await pool.runAll([{ path: blocked, name: 'blocked.png', format: 'png', target: 'bmp' }]);
      expect(hung.verdict).toBe('hang');
      expect(hung.ms).toBeGreaterThanOrEqual(graceMs);
      expect(hung.detail).toBe(`no answer within ${HANG_DEADLINE_MS + graceMs} ms`);
    } finally {
      stopReleasing();
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);
});

describe('what a hung job leaves behind', () => {
  const TABLE = ['    1     0', '  100     1', '  200   100', '  201   200', '  300     1', '  400   201', ' 5000  4999'].join('\n');

  it('lists every process below a job server, whatever the depth, and no other', () => {
    expect(descendantPids(100, TABLE).sort((a, b) => a - b)).toEqual([200, 201, 400]);
    expect(descendantPids(300, TABLE)).toEqual([]);
    expect(descendantPids(777, TABLE)).toEqual([]);
  });
});

describe('job deadline by size', () => {
  const BASE_MS = 180_000;
  const SHARD_PAGES = 20;

  it('is the base deadline for a file without OCR pages, and grows for the converter page budget and its output share', () => {
    expect(scaledDeadlineMs(BASE_MS, 0)).toBe(BASE_MS);
    expect(scaledDeadlineMs(BASE_MS, 1)).toBe(ocrRequiredDeadlineMs(1, OCR_PAGE_BUDGET_MS));
    expect(scaledDeadlineMs(BASE_MS, 1)).toBeGreaterThan(BASE_MS + OCR_PAGE_BUDGET_MS);
    expect(scaledDeadlineMs(BASE_MS, SHARD_PAGES)).toBe(Math.max(BASE_MS + SHARD_PAGES * OCR_PAGE_BUDGET_MS, ocrRequiredDeadlineMs(SHARD_PAGES, OCR_PAGE_BUDGET_MS)));
  });

  it('grows by the page budget the job server works to when that is not the default', () => {
    const pageBudget = 4 * OCR_PAGE_BUDGET_MS;
    expect(scaledDeadlineMs(BASE_MS, SHARD_PAGES, pageBudget)).toBe(
      Math.min(MAX_JOB_DEADLINE_MS, Math.max(BASE_MS + SHARD_PAGES * pageBudget, ocrRequiredDeadlineMs(SHARD_PAGES, pageBudget)))
    );
  });

  it('leaves a long OCR document its whole document budget below the regression corpus deadline cap', () => {
    const pageBudget = 4 * OCR_PAGE_BUDGET_MS;
    for (const pages of [38, 79]) {
      const deadline = scaledDeadlineMs(BASE_MS, pages, pageBudget, 0, MAX_REGRESSION_JOB_DEADLINE_MS);
      expect(deadline, `${pages} pages`).toBeLessThanOrEqual(MAX_REGRESSION_JOB_DEADLINE_MS);
      expect(Math.floor(deadline * OCR_JOB_DEADLINE_SHARE), `${pages} pages`).toBeGreaterThanOrEqual(
        Math.max((3 + pages) * pageBudget, 18 * pageBudget)
      );
    }
  });

  it('adds the page-loop budget for a PDF drawn page by page, 3 s for each page', () => {
    expect(scaledDeadlineMs(BASE_MS, 0, OCR_PAGE_BUDGET_MS, 92)).toBe(BASE_MS + 92 * 3_000);
    expect(scaledDeadlineMs(BASE_MS, 0, OCR_PAGE_BUDGET_MS, 100_000)).toBe(MAX_JOB_DEADLINE_MS);
  });

  it('stops growing at the longest a job may run, and never goes below the base deadline', () => {
    expect(scaledDeadlineMs(BASE_MS, 100_000)).toBe(MAX_JOB_DEADLINE_MS);
    expect(scaledDeadlineMs(2 * MAX_JOB_DEADLINE_MS, 100_000)).toBe(2 * MAX_JOB_DEADLINE_MS);
  });

  it('keeps TOLERATED_HUNG_JOBS jobs hung at the longest deadline inside half of the nightly shard timeout', () => {
    const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'nightly.yml'), 'utf8');
    const realworld = workflow.slice(workflow.indexOf('\n  realworld:'), workflow.indexOf('\n  realworld-gate:'));
    const minutes = Number(/timeout-minutes:\s*(\d+)/.exec(realworld)?.[1]);
    expect(minutes, 'timeout-minutes of the realworld job').toBeGreaterThan(0);
    const holdMs = (TOLERATED_HUNG_JOBS * answerWindowMs(MAX_JOB_DEADLINE_MS)) / NIGHTLY_WORKERS;
    expect(holdMs).toBeLessThanOrEqual((minutes * 60_000) / 2);
    expect(answerWindowMs(MAX_JOB_DEADLINE_MS)).toBe(540_000);
  });

  it('keeps REGRESSION_TOLERATED_HUNG_JOBS hung at the regression deadline inside half of the 90-minute shard timeout', () => {
    const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'regression-corpus.yml'), 'utf8');
    const shard = workflow.slice(workflow.indexOf('\n  shard:'), workflow.indexOf('\n  gate:'));
    const minutes = Number(/timeout-minutes:\s*(\d+)/.exec(shard)?.[1]);
    expect(minutes * 60_000).toBe(REGRESSION_SHARD_TIMEOUT_MS);
    const holdMs = (REGRESSION_TOLERATED_HUNG_JOBS * answerWindowMs(MAX_REGRESSION_JOB_DEADLINE_MS)) / NIGHTLY_WORKERS;
    expect(holdMs).toBeLessThanOrEqual((minutes * 60_000) / 2);
    expect(answerWindowMs(MAX_REGRESSION_JOB_DEADLINE_MS)).toBe(4_050_000);
  });

  it('gives each job server its share of the runner cores for per-page OCR concurrency, and at least one page', () => {
    expect(childOcrPageConcurrency(3, 4)).toBe(1);
    expect(childOcrPageConcurrency(4, 4)).toBe(1);
    expect(childOcrPageConcurrency(2, 4)).toBe(2);
    expect(childOcrPageConcurrency(1, 4)).toBe(4);
  });

  it('gives each job server a page budget that grows by the share of the OCR parallelism it gives up', () => {
    expect(childOcrPageBudgetMs(1, 4)).toBe(OCR_PAGE_BUDGET_MS);
    expect(childOcrPageBudgetMs(2, 4)).toBe(2 * OCR_PAGE_BUDGET_MS);
    expect(childOcrPageBudgetMs(3, 4)).toBe(4 * OCR_PAGE_BUDGET_MS);
    expect(childOcrPageBudgetMs(1, 64)).toBe(OCR_PAGE_BUDGET_MS);
  });

  it('bounds each job server to its fair share of host CPUs for ONNX OCR helper threads', () => {
    expect(childOcrOnnxThreads(3, 4)).toBe(1);
    expect(childOcrOnnxThreads(3, 8)).toBe(2);
    expect(childOcrOnnxThreads(1, 4)).toBe(4);
    expect(childOcrOnnxThreads(1, 16)).toBe(ONNX_MAX_HELPER_THREADS);
  });

  describe('which files are read by OCR', () => {
    async function pdfOf(pages: Array<'text' | 'picture'>): Promise<Buffer> {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const picture = await doc.embedPng(await sharp({ create: { width: 64, height: 64, channels: 3, background: '#808080' } }).png().toBuffer());
      for (const kind of pages) {
        const page = doc.addPage([612, 792]);
        if (kind === 'text') page.drawText('The committee reviewed the quarterly report and approved the budget for the water project.', { x: 36, y: 700, size: 12, font });
        else page.drawImage(picture, { x: 36, y: 36, width: 540, height: 720 });
      }
      return Buffer.from(await doc.save());
    }

    it('counts every page of a PDF that has no text, the pages the converter recognizes', async () => {
      expect(await ocrPageCount(await pdfOf(['picture', 'picture', 'picture']))).toBe(3);
    });

    it('counts none of a PDF that has text, which the converter reads without OCR, even when some pages are pictures, unless the target is hOCR or ALTO', async () => {
      expect(await ocrPageCount(await pdfOf(['text', 'text']))).toBe(0);
      expect(await ocrPageCount(await pdfOf(['text', 'picture', 'picture']))).toBe(0);
      expect(await ocrPageCount(await pdfOf(['text', 'picture', 'picture']), 'alto')).toBe(2);
      expect(await ocrPageCount(await pdfOf(['text', 'picture', 'picture']), 'hocr')).toBe(2);
    });

    it('counts none of a file the PDF reader cannot open', async () => {
      expect(await ocrPageCount(Buffer.from('not a pdf'))).toBe(0);
    });
  });

  it('takes the deadline of a job in place of the pool deadline, so a job given time is not reported as hung', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-deadline-'));
    const blocked = pipeInput(dir, 'blocked.png');
    const held = pipeInput(dir, 'held.png');
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({ workers: 1, deadlineMs: HANG_DEADLINE_MS, answerGraceMs: 0, heapMb: HEAP_MB, env });
    // The file of the second job is written HELD_BACK_MS after the job server opens it: 100 times the pool deadline.
    const written = fs.promises
      .open(held, 'w')
      .then(async (handle) => {
        await new Promise((resolve) => setTimeout(resolve, HELD_BACK_MS));
        await handle.writeFile(PNG_1X1);
        await handle.close();
      })
      .catch(() => undefined);
    const stopReleasing = releaseReaders(blocked, PNG_1X1);
    try {
      const [notGiven, given] = await pool.runAll([
        { path: blocked, name: 'blocked.png', format: 'png', target: 'bmp' },
        { path: held, name: 'held.png', format: 'png', target: 'bmp', deadlineMs: JOB_DEADLINE_MS },
      ]);
      expect(notGiven.verdict).toBe('hang');
      expect(notGiven.detail).toMatch(/no answer within 1 ms/);
      expect(given.verdict).toBe('ok');
    } finally {
      stopReleasing();
      pool.stop();
      // A reader releases a writer that no job server opened, so the pending open does not outlive a failed test.
      fs.closeSync(fs.openSync(held, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
      await written;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);
});

describe('healthy worker recycling', () => {
  it('replaces a healthy job server after maxJobsPerWorker completions so native memory caches do not grow across a shard', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-recycle-'));
    const input = path.join(dir, 'tiny.png');
    fs.writeFileSync(input, PNG_1X1);
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({ workers: 1, deadlineMs: JOB_DEADLINE_MS, heapMb: HEAP_MB, env, maxJobsPerWorker: 2 });
    try {
      const initialPids = pool.workerPids;
      expect(initialPids).toHaveLength(1);
      const batch1 = await pool.runAll([
        { path: input, name: 'tiny.png', format: 'png', target: 'bmp' },
        { path: input, name: 'tiny.png', format: 'png', target: 'bmp' },
      ]);
      expect(batch1.map((o) => o.verdict)).toEqual(['ok', 'ok']);
      const recycledPids = pool.workerPids;
      expect(recycledPids).toHaveLength(1);
      expect(recycledPids[0]).not.toBe(initialPids[0]);
      const batch2 = await pool.runAll([{ path: input, name: 'tiny.png', format: 'png', target: 'bmp' }]);
      expect(batch2[0].verdict).toBe('ok');
      expect(pool.workerPids).toEqual(recycledPids);
    } finally {
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);

  it('replaces a healthy job server immediately when its RSS reaches maxWorkerRssBytes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-rss-recycle-'));
    const input = path.join(dir, 'tiny.png');
    fs.writeFileSync(input, PNG_1X1);
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({
      workers: 1,
      deadlineMs: JOB_DEADLINE_MS,
      heapMb: HEAP_MB,
      env,
      maxJobsPerWorker: 100,
      maxWorkerRssBytes: 1,
    });
    try {
      const [initialPid] = pool.workerPids;
      expect(initialPid).toBeGreaterThan(0);
      const [outcome] = await pool.runAll([{ path: input, name: 'tiny.png', format: 'png', target: 'bmp' }]);
      expect(outcome.verdict).toBe('ok');
      expect(pool.workerPids).toHaveLength(1);
      expect(pool.workerPids[0]).not.toBe(initialPid);
    } finally {
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);

  it('replaces a job server immediately after a crash verdict so a poisoned slot does not cascade crashes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-crash-recycle-'));
    const input = path.join(dir, 'tiny.png');
    fs.writeFileSync(input, PNG_1X1);
    const missingReader = path.join(dir, 'missing-identify');
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: missingReader };
    const pool = await JobPool.start({
      workers: 1,
      deadlineMs: JOB_DEADLINE_MS,
      heapMb: HEAP_MB,
      env,
      maxJobsPerWorker: 100,
      maxWorkerRssBytes: 0,
    });
    try {
      const [initialPid] = pool.workerPids;
      expect(initialPid).toBeGreaterThan(0);
      const [outcome] = await pool.runAll([{ path: input, name: 'tiny.png', format: 'png', target: 'png' }]);
      expect(outcome.verdict).toBe('crash');
      expect(outcome.detail).toContain('reference reader identify cannot run: ENOENT');
      expect(pool.workerPids).toHaveLength(1);
      expect(pool.workerPids[0]).not.toBe(initialPid);
    } finally {
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);

  it('ignores empty or non-positive OCR and PDF concurrency env overrides in poolChildEnv instead of forwarding invalid values', () => {
    const fallback = poolChildEnv({
      workers: 3,
      deadlineMs: JOB_DEADLINE_MS,
      heapMb: HEAP_MB,
      env: { NODE_ENV: 'test', [ONNX_OCR_THREADS_ENV]: '', [OCR_PAGE_CONCURRENCY_ENV]: 'invalid', [PDF_PAGE_CONCURRENCY_ENV]: '0' },
    });
    expect(fallback[ONNX_OCR_THREADS_ENV]).toBe(String(childOcrOnnxThreads(3)));
    expect(fallback[OCR_PAGE_CONCURRENCY_ENV]).toBe(String(childOcrPageConcurrency(3)));
    expect(fallback[PDF_PAGE_CONCURRENCY_ENV]).toBe(String(childPdfPageConcurrency(3)));

    const explicit = poolChildEnv({
      workers: 3,
      deadlineMs: JOB_DEADLINE_MS,
      heapMb: HEAP_MB,
      env: { NODE_ENV: 'test', [ONNX_OCR_THREADS_ENV]: '2', [OCR_PAGE_CONCURRENCY_ENV]: '3', [PDF_PAGE_CONCURRENCY_ENV]: '2' },
    });
    expect(explicit[ONNX_OCR_THREADS_ENV]).toBe('2');
    expect(explicit[OCR_PAGE_CONCURRENCY_ENV]).toBe('3');
    expect(explicit[PDF_PAGE_CONCURRENCY_ENV]).toBe('2');
  });

  it('recovers when an idle child dies externally instead of crashing runAll on ERR_IPC_CHANNEL_CLOSED', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-dead-slot-'));
    const input = path.join(dir, 'tiny.png');
    fs.writeFileSync(input, PNG_1X1);
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({ workers: 1, deadlineMs: JOB_DEADLINE_MS, heapMb: HEAP_MB, env });
    try {
      const [deadPid] = pool.workerPids;
      expect(deadPid).toBeGreaterThan(0);
      process.kill(deadPid, 'SIGKILL');
      for (let i = 0; i < 40 && pool.workerPids.length > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(pool.workerPids).toEqual([]);
      const [recovered] = await pool.runAll([{ path: input, name: 'tiny.png', format: 'png', target: 'bmp' }]);
      expect(recovered.verdict).toBe('ok');
      expect(pool.workerPids).toHaveLength(1);
      expect(pool.workerPids[0]).not.toBe(deadPid);
    } finally {
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);

  it('settles in-flight runAll calls and clears workerPids when stop() interrupts a job', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-stop-'));
    const blocked = pipeInput(dir, 'blocked.png');
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({ workers: 1, deadlineMs: JOB_DEADLINE_MS, heapMb: HEAP_MB, env });
    const stopReleasing = releaseReaders(blocked, PNG_1X1);
    try {
      const [pid] = pool.workerPids;
      expect(pid).toBeGreaterThan(0);
      const pending = pool.runAll([{ path: blocked, name: 'blocked.png', format: 'png', target: 'bmp' }]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      pool.stop();
      const [outcome] = await pending;
      expect(outcome.verdict).toBe('crash');
      expect(outcome.detail).toBe('job pool stopped');
      expect(pool.workerPids).toEqual([]);
      expect(await waitUntilStopped(pid, 2000, 50)).toBe(true);
    } finally {
      stopReleasing();
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);
});

describe('empty output in the job server', () => {
  const WORKBOOK =
    '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const RELS = '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>';

  async function workbookOf(sheetData: string): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('xl/workbook.xml', WORKBOOK);
    zip.file('xl/_rels/workbook.xml.rels', RELS);
    zip.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData>${sheetData}</sheetData></worksheet>`);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }

  it('accepts the zero bytes of a sheet with no cells only when the manifest marks it, although the conversion declares every blank result empty', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-empty-'));
    const blank = path.join(dir, 'blank.xlsx');
    fs.writeFileSync(blank, await workbookOf(''));
    const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
    const pool = await JobPool.start({ workers: 1, deadlineMs: JOB_DEADLINE_MS, heapMb: HEAP_MB, env });
    try {
      const [marked, unmarked] = await pool.runAll([
        { path: blank, name: 'blank.xlsx', format: 'xlsx', target: 'csv', emptyInput: true },
        { path: blank, name: 'blank.xlsx', format: 'xlsx', target: 'csv' },
      ]);
      expect(marked.detail).toBeUndefined();
      expect(marked.verdict).toBe('ok');
      expect(marked.bytes).toBe(0);
      expect(unmarked.verdict).toBe('bad-output');
      expect(unmarked.detail).toBe('empty output');
    } finally {
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, POOL_TEST_TIMEOUT_MS);
});

describe('output check', () => {
  const NO_READERS = { pdfinfo: '', identify: '' };
  const ZIP_MIME = 'application/zip';
  const check = (buffer: Buffer, target: string, mimeType?: string) => outputProblem(buffer, target, os.tmpdir(), { ...NO_READERS, mimeType });

  it('accepts the ZIP of page images a multi-page document converts to, and nothing else dressed as an image', async () => {
    const pages = await zipOf({ 'doc-1.png': PNG_1X1, 'doc-2.png': PNG_1X1 }, 'DEFLATE');
    expect(await check(pages, 'png', ZIP_MIME)).toBeNull();
    expect(await check(pages, 'png')).toBe('output bytes do not match png');
    expect(await check(PNG_1X1, 'png')).toBeNull();
    const eps = Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 10 10\nshowpage\n');
    expect(await check(await zipOf({ 'doc-1.eps': eps, 'doc-2.eps': eps }, 'DEFLATE'), 'eps', ZIP_MIME)).toBeNull();
  });

  it('accepts the ZIP of page metafiles a multi-page drawing converts to, by the signature of each page', async () => {
    // Header of a real Enhanced Metafile written for a page of a Visio drawing: record type 1, header size 88, " EMF" at offset 40.
    const emf = Buffer.alloc(88);
    emf.writeUInt32LE(1, 0);
    emf.writeUInt32LE(88, 4);
    emf.write(' EMF', 40, 'latin1');
    // A placeable Windows Metafile starts with the key 0x9AC6CDD7.
    const wmf = Buffer.alloc(40);
    wmf.writeUInt32LE(0x9ac6cdd7, 0);
    expect(await check(await zipOf({ 'doc-p001.emf': emf, 'doc-p002.emf': emf }, 'DEFLATE'), 'emf', ZIP_MIME)).toBeNull();
    expect(await check(await zipOf({ 'doc-p001.wmf': wmf, 'doc-p002.wmf': wmf }, 'DEFLATE'), 'wmf', ZIP_MIME)).toBeNull();
    expect(await check(await zipOf({ 'doc-p001.emf': emf, 'doc-p002.emf': Buffer.from('not a metafile') }, 'DEFLATE'), 'emf', ZIP_MIME)).toBe(
      'page doc-p002.emf: output bytes do not match emf'
    );
  });

  it('accepts an empty output only for an input the corpus manifest marks as having no content, and for no other', async () => {
    const empty = Buffer.alloc(0);
    expect(await outputProblem(empty, 'csv', os.tmpdir(), { ...NO_READERS, emptyInput: true })).toBeNull();
    expect(await outputProblem(empty, 'csv', os.tmpdir(), { ...NO_READERS, emptyInput: false })).toBe('empty output');
    expect(await check(empty, 'csv')).toBe('empty output');
    // A marked input does not excuse a picture: its bytes are still read.
    expect(await outputProblem(Buffer.from('not an image'), 'png', os.tmpdir(), { ...NO_READERS, emptyInput: true })).toBe('output bytes do not match png');
  });

  it('rejects a page archive that is empty, holds a page of another type, or is not a ZIP', async () => {
    expect(await check(await zipOf({}, 'STORE'), 'png', ZIP_MIME)).toBe('png page archive has no pages');
    const mixed = await zipOf({ 'doc-1.png': PNG_1X1, 'doc-2.png': Buffer.from('not an image') }, 'DEFLATE');
    expect(await check(mixed, 'png', ZIP_MIME)).toBe('page doc-2.png: output bytes do not match png');
    expect(await check(Buffer.from('plain text, no archive'), 'png', ZIP_MIME)).toBe('png page archive is not a readable ZIP');
    expect(await check(Buffer.alloc(0), 'png', ZIP_MIME)).toBe('empty output');
  });

  describe('against what the converter delivers page by page', () => {
    /** Two 8 x 8 pages, red and blue, written by ImageMagick. */
    const twoPageTiff = (): Buffer => runConvert(['(', '-size', '8x8', 'xc:red', ')', '(', '-size', '8x8', 'xc:blue', ')', 'tif:-']);

    oracleTest('names every target a multi-page TIFF is split into a ZIP of pages for', ['identify', 'vtracer'], async () => {
      const source = twoPageTiff();
      const split: string[] = [];
      for (const { id } of getAvailableTargetFormats('tiff')) {
        // The ZIP target holds the file itself, not its pages.
        if (id !== 'zip' && (await dispatchConversion(source, 'tiff', id, {}, 'pages.tiff')).mimeType === ZIP_MIME) split.push(id);
      }
      expect(split).toContain('psd');
      expect(split.filter((id) => !PAGE_TARGETS.has(id))).toEqual([]);
    }, POOL_TEST_TIMEOUT_MS);

    oracleTest('reads each page of a PSD archive with ImageMagick, and refuses a page it cannot read', ['identify'], async () => {
      const identify = getOracleToolPath('identify') ?? '';
      const archive = (await dispatchConversion(twoPageTiff(), 'tiff', 'psd', {}, 'pages.tiff')).buffer;
      expect(await outputProblem(archive, 'psd', os.tmpdir(), { pdfinfo: '', identify, mimeType: ZIP_MIME })).toBeNull();
      const signatureOnly = await zipOf({ 'pages-p001.psd': Buffer.from('8BPS\u0000\u0001', 'latin1') }, 'DEFLATE');
      expect(await outputProblem(signatureOnly, 'psd', os.tmpdir(), { pdfinfo: '', identify, mimeType: ZIP_MIME })).toMatch(/^page pages-p001\.psd: reference reader refused the output/);
    }, POOL_TEST_TIMEOUT_MS);
  });

  it('does not take a ZIP for a target that is not delivered page by page', async () => {
    const archive = await zipOf({ 'a.txt': Buffer.from('x') }, 'STORE');
    expect(await check(archive, 'pdf', ZIP_MIME)).toBe('output bytes do not match pdf');
  });
});

describe('production conversion path', () => {
  // ppt -> odp is converted only by the LibreOffice pool behind the dispatcher; the in-process converter refuses it.
  oracleTest(
    'a job server converts ppt to odp, a pair only the dispatcher can answer',
    ['soffice'],
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-prod-'));
      const file = path.join(dir, 'slides.ppt');
      fs.writeFileSync(file, authorWithReferenceSuite('ppt'));
      const env = { ...process.env, REALWORLD_PDFINFO: '', REALWORLD_IDENTIFY: '' };
      const pool = await JobPool.start({ workers: 1, deadlineMs: JOB_DEADLINE_MS, heapMb: HEAP_MB, env });
      try {
        const [outcome] = await pool.runAll([{ path: file, name: 'slides.ppt', format: 'ppt', target: 'odp' }]);
        expect(outcome.detail).toBeUndefined();
        expect(outcome.verdict).toBe('ok');
        expect(outcome.bytes).toBeGreaterThan(0);
      } finally {
        pool.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    POOL_TEST_TIMEOUT_MS
  );
});

describe('manifest file', () => {
  it('lists only licensed sources, unique ids and verified digests', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'bench', 'realworld', 'manifest.json'), 'utf8')) as CorpusManifest;
    const parsed = parseManifest(JSON.stringify(manifest));
    expect(parsed.files.length).toBeGreaterThanOrEqual(MIN_CORPUS_FILES);
    expect(new Set(parsed.files.map((f) => f.source))).toEqual(new Set(parsed.sources.map((s) => s.id)));
  });
});

describe('empty inputs in the manifest', () => {
  const file = (extra: Record<string, unknown>): string =>
    JSON.stringify({
      schema: 1,
      sources: [{ id: 's', description: 'd', licence: 'l' }],
      files: [{ id: 'a.xlsx', source: 's', origin: { kind: 'file', url: 'https://example.org/a.xlsx' }, format: 'xlsx', size: 10, sha256: SHA, ...extra }],
    });

  it('takes an empty-input mark that gives its reason, and refuses a mark without one or a reason without a mark', () => {
    expect(parseManifest(file({ emptyInput: true, emptyInputReason: 'sheetData holds no row' })).files[0].emptyInput).toBe(true);
    expect(() => parseManifest(file({ emptyInput: true }))).toThrow(ManifestError);
    expect(() => parseManifest(file({ emptyInput: true, emptyInputReason: ' ' }))).toThrow(ManifestError);
    expect(() => parseManifest(file({ emptyInput: false, emptyInputReason: 'x' }))).toThrow(ManifestError);
    expect(() => parseManifest(file({ emptyInputReason: 'x' }))).toThrow(ManifestError);
  });

  it('marks exactly the 62 corpus files that hold no content, each with the reason read from the file', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'bench', 'realworld', 'manifest.json'), 'utf8')) as CorpusManifest;
    const marked = manifest.files.filter((f) => f.emptyInput === true).map((f) => f.id).sort();
    expect(marked).toEqual([
      'govdocs1-000058.html',
      'govdocs1-000798.html',
      'govdocs1-001421.html',
      'govdocs1-001422.html',
      'govdocs1-001721.html',
      'govdocs1-001781.html',
      'govdocs1-001782.html',
      'govdocs1-002007.html',
      'govdocs1-002028.html',
      'lo-ole-img.xhtml',
      'office-document-51921-word-crash067.docx',
      'office-document-59378.docx',
      'office-document-emptydocumentwithheaderfooter.docx',
      'office-document-issue_51265_1.docx',
      'office-document-issue_51265_3.docx',
      'office-document-tika-3388.docx',
      'office-document-zero-length.docx',
      'office-slideshow-bug55732.ppt',
      'office-slideshow-empty.ppt',
      'office-slideshow-missing-blip-fill.pptx',
      'office-spreadsheet-24207.xls',
      'office-spreadsheet-29675.xls',
      'office-spreadsheet-37376.xls',
      'office-spreadsheet-37684-1.xls',
      'office-spreadsheet-39234.xls',
      'office-spreadsheet-39512.xls',
      'office-spreadsheet-42844.xls',
      'office-spreadsheet-44643.xls',
      'office-spreadsheet-45565.xls',
      'office-spreadsheet-47034.xls',
      'office-spreadsheet-47504.xlsx',
      'office-spreadsheet-48325.xls',
      'office-spreadsheet-49237.xls',
      'office-spreadsheet-51675.xls',
      'office-spreadsheet-53972.xls',
      'office-spreadsheet-54500.xls',
      'office-spreadsheet-55341_cellstyleborder.xls',
      'office-spreadsheet-55668.xls',
      'office-spreadsheet-57456.xls',
      'office-spreadsheet-60273.xls',
      'office-spreadsheet-60825.xlsx',
      'office-spreadsheet-blankworkbook.xls',
      'office-spreadsheet-bug64512_embed.xlsx',
      'office-spreadsheet-colwidth.xls',
      'office-spreadsheet-dbcsheader.xls',
      'office-spreadsheet-dg-text.xls',
      'office-spreadsheet-drawingcontinue.xls',
      'office-spreadsheet-drawings.xls',
      'office-spreadsheet-empty.xls',
      'office-spreadsheet-ex42564-21503.xls',
      'office-spreadsheet-noheaderfooter47244.xls',
      'office-spreadsheet-sheetwithdrawing.xls',
      'office-spreadsheet-simplewithimages-mac.xls',
      'office-spreadsheet-simplewithimages.xls',
      'office-spreadsheet-solvercontainerafterspgr.xls',
      'office-spreadsheet-template.xlsx',
      'okular-pdf_with_internal_links.tex',
      'pdf-pdfbox-test_pagelabels.pdf',
      'pdf-pdfjs-issue17333.pdf',
      'pdf-vera-pdfa1b-devicen.pdf',
      'pdfjs-empty_protected.pdf',
      'qpdf-encrypted-with-images.pdf',
    ]);
    for (const f of manifest.files.filter((candidate) => candidate.emptyInput === true)) expect(f.emptyInputReason?.length ?? 0).toBeGreaterThan(20);
  });
});

describe('the pause before a retry of a real-world download', () => {
  it('doubles with the attempt for an ordinary failure', () => {
    expect([0, 1, 2].map((attempt) => retryDelayMs(attempt, null, null))).toEqual([2000, 4000, 8000]);
    expect(retryDelayMs(0, 500, '10')).toBe(2000);
  });

  it('follows the Retry-After seconds of a rate limit or an overloaded host, bounded and never shorter than the ordinary pause', () => {
    expect(retryDelayMs(0, 429, '30')).toBe(30_000);
    expect(retryDelayMs(0, 503, '7')).toBe(7000);
    expect(retryDelayMs(5, 429, '1')).toBe(64_000);
    expect(retryDelayMs(0, 429, '86400')).toBe(120_000);
  });

  it('gives a rate limit that names no time the default pause', () => {
    expect(retryDelayMs(0, 429, null)).toBe(30_000);
    expect(retryDelayMs(0, 429, 'soon')).toBe(30_000);
  });
});

describe('a real-world download from a host that limits its rate', () => {
  it('waits for the Retry-After seconds of a 429 and then reads the body', async () => {
    const times: number[] = [];
    const server = http.createServer((request, response) => {
      times.push(Date.now());
      if (times.length === 1) response.writeHead(429, { 'retry-after': '1' }).end();
      else response.writeHead(206, { 'content-length': 4 }).end(request.headers.range === 'bytes=2-5' ? 'body' : 'nope');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`;
      const body = await fetchBytes(url, [2, 5], 1024);
      expect(body.toString('latin1')).toBe('body');
      expect(times).toHaveLength(2);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(1900);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});

describe('what a failed download reports', () => {
  it('names the reason fetch keeps in its cause, so a log tells an unreachable host from a refusing one', () => {
    const cause = Object.assign(new Error('connect ETIMEDOUT 95.216.19.17:443'), { code: 'ETIMEDOUT' });
    expect(describeFetchFailure(new TypeError('fetch failed', { cause }))).toBe('fetch failed (ETIMEDOUT: connect ETIMEDOUT 95.216.19.17:443)');
  });

  it('names a cause without an error code by its message, and leaves an error with no cause as it is', () => {
    expect(describeFetchFailure(new TypeError('fetch failed', { cause: new Error('bad port') }))).toBe('fetch failed (bad port)');
    expect(describeFetchFailure(new Error('HTTP 404, expected 200'))).toBe('HTTP 404, expected 200');
    expect(describeFetchFailure('plain text')).toBe('plain text');
  });
});
