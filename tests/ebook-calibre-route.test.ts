import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { captureEngineOutput } from './helpers/engine-output-log';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { convertFile } from '../src/lib/conversions';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { requiresNativeEngine } from '../src/lib/conversions/native-engine-pairs';
import { CALIBRE_EBOOK_TARGETS } from '../src/lib/conversions/calibre-ebook-targets';
import { writeEbookTargetFromText } from '../src/lib/conversions/office';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { CALIBRE_TARGETS, CHROMIUM_IN_SANDBOX_FLAGS, convertWithCalibre, isCalibreFallbackPair, retryRefusedEbookWithCalibre, type CalibreDeps, type CalibreRequest } from '../src/worker/ebook-calibre';
import { executeWorkerConversion } from '../src/worker/engines';
import { engineOfResult } from '../src/worker/engine-registry';
import {
  ConversionFailedError,
  CpuTaskTimeoutError,
  EncryptedOfficeDocumentError,
  EngineMissingError,
  EngineUnavailableError,
  InvalidConversionOutputError,
  PayloadLimitError,
  SvgSanitizationError,
  UnsupportedTargetError,
} from '../src/lib/types';
import type { WorkerConversionResult } from '../src/worker/worker-types';
import { executeSandboxedBinary, getPrlimitCapability, getUnshareCapability, SandboxedProcessError } from '../src/lib/security/process-sandbox';
import { withMissingBinary } from './helpers/native-tools';
import { skipUnless } from './helpers/strict-skip';
import { resolveLocalStagingDir } from '../src/lib/storage/storage-config';
import { runWithoutFileConfinement } from './helpers/unconfined-files';

// The stand-in programs of this suite write their records outside the job directory, which the file confinement refuses (policy 248).
runWithoutFileConfinement();

/**
 * The route of the calibre targets (MOBI, AZW3, PDB, LRF, OEB) without calibre: the typed answer of a worker that lacks
 * the program, the in-process engine that has no writer, and the route itself against small stand-in programs that record
 * how they were started (arguments, environment, working directory) and write what a test needs them to. The files that
 * the real program writes are read back by tests/ebook-calibre-writers.test.ts.
 */

const TARGETS = [...CALIBRE_EBOOK_TARGETS].sort();
const PLAIN_TEXT = Buffer.from('A short book.\n\nWith two paragraphs.\n', 'utf-8');
const HANGUL = '안녕하세요 한글 문장입니다.';
const FAKE_TEXT_NAME = 'fake-text.txt';
const TIME_LIMIT_MS = 1500;
/** The slow run of a stand-in lasts this long: far past TIME_LIMIT_MS, so that the run is killed by the limit and not by how fast the host is. */
const SLOW_RUN_MS = 3000;
/** The EPUB step of the slow-staging test lasts this long and the run after it a part of it, together more than TIME_LIMIT_MS and each far less. */
const SLOW_STAGING_MS = 1200;
const QUICK_RUN_MS = 600;
const PROCESS_END_WAIT_MS = 3000;
const PROCESS_POLL_MS = 50;
const SRC_ROOT = path.join(__dirname, '..', 'src');

let workDir: string;
let logPath: string;
/** The EPUB a stand-in converter leaves: a real book, because the staging reads it before calibre starts. */
let bookEpub: Buffer;

beforeAll(async () => {
  bookEpub = (await convertFile(PLAIN_TEXT, 'txt', 'epub', {}, 'book.txt')).buffer;
});

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calibre-route-test-'));
  logPath = path.join(workDir, 'runs.jsonl');
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

interface Run {
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

/**
 * A stand-in for `ebook-convert`, a Node script that appends how it was started to a log and then runs `behavior`, a body that
 * sees `input`, `output`, `rest` (the arguments after the two paths) and `fs`.
 */
function fakeProgram(behavior: string): string {
  const program = path.join(workDir, 'ebook-convert');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const [input, output, ...rest] = process.argv.slice(2);
const env = Object.fromEntries(['HOME', 'TMPDIR', 'CALIBRE_CONFIG_DIRECTORY', 'CALIBRE_CACHE_DIRECTORY', 'CALIBRE_TEMP_DIR', 'QT_QPA_PLATFORM', 'QTWEBENGINE_DISABLE_SANDBOX', 'QTWEBENGINE_CHROMIUM_FLAGS', 'DBUS_SESSION_BUS_ADDRESS', 'HTTPS_PROXY', 'EBOOK_CONVERT_PATH', 'DATABASE_URL', 'SECRET_TOKEN'].map((name) => [name, process.env[name]]));
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env }) + '\\n');
${behavior}
`;
  fs.writeFileSync(program, script, { mode: 0o755 });
  return program;
}

function runsOf(): Run[] {
  return fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as Run) : [];
}

/** What a stand-in writes for the target: the head a Palm database of the format starts with, the LRF magic, an OEB folder, or the text of the scan. */
function validOutput(): string {
  return `
const heads = { mobi: [60, 'BOOKMOBI'], azw3: [60, 'BOOKMOBI'], pdb: [60, 'TEXtREAd'] };
const target = output.split('.').pop();
if (target === 'txt') fs.copyFileSync(${JSON.stringify(fakeTextPath())}, output);
else if (target === 'epub') { const book = Buffer.alloc(80); book.write('PK\\x03\\x04', 0, 'latin1'); book.write('mimetypeapplication/epub+zip', 30, 'latin1'); fs.writeFileSync(output, book); }
else if (target === 'pdf') fs.writeFileSync(output, '%PDF-1.4\\n%%EOF\\n');
else if (target === 'rtf') fs.writeFileSync(output, '{\\\\rtf1\\\\ansi A book.}');
else if (target === 'oeb') { fs.mkdirSync(output + '/OEBPS', { recursive: true }); fs.writeFileSync(output + '/content.opf', '<package/>'); fs.writeFileSync(output + '/OEBPS/c1.xhtml', '<html/>'); }
else if (target === 'lrf') fs.writeFileSync(output, Buffer.from([0x4c, 0, 0x52, 0, 0x46, 0, 0, 0, 1, 2, 3]));
else { const [at, magic] = heads[target]; const book = Buffer.alloc(80); book.write(magic, at, 'latin1'); fs.writeFileSync(output, book); }
`;
}

function fakeTextPath(): string {
  return path.join(workDir, FAKE_TEXT_NAME);
}

function setScannedText(text: string): void {
  fs.writeFileSync(fakeTextPath(), text);
}

function deps(
  epub: Buffer = bookEpub,
  written: Partial<WorkerConversionResult> = {}
): CalibreDeps & { converted: Array<{ src: string; tgt: string }>; discarded: Array<string | undefined> } {
  const converted: Array<{ src: string; tgt: string }> = [];
  const discarded: Array<string | undefined> = [];
  return {
    converted,
    discarded,
    async convert(_input, src, target) {
      converted.push({ src, tgt: target });
      return { buffer: epub, mimeType: 'application/epub+zip', filename: 'book.epub', size: epub.length, engineUsed: 'internal-fallback', executionTimeMs: 0, ...written };
    },
    discardOutput(filePath) {
      discarded.push(filePath);
    },
  };
}

function request(src: string, tgt: string, input: Buffer = PLAIN_TEXT, options: CalibreRequest['options'] = {}): CalibreRequest {
  return { input, src, tgt, options, originalFilename: `book.${src}` };
}

/** Whether the process is gone or only waits to be reaped (a zombie still answers a signal of 0, `ps` lists it as Z). */
function hasEnded(pid: number): boolean {
  const listed = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' });
  const state = listed.stdout.trim();
  return listed.status !== 0 || state === '' || state.startsWith('Z');
}

async function endsWithin(pid: number, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (!hasEnded(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS));
  return hasEnded(pid);
}

describe('a worker without ebook-convert', () => {
  it.each(TARGETS)('answers an unavailable engine for .%s and never writes a file of its own', async (target) => {
    const run = withMissingBinary('EBOOK_CONVERT_PATH', () => dispatchConversion(PLAIN_TEXT, 'txt', target, {}, 'book.txt'));
    await expect(run).rejects.toBeInstanceOf(EngineUnavailableError);
    await expect(run).rejects.toMatchObject({ engineName: 'ebook-convert' });
    await expect(run).rejects.toBeInstanceOf(EngineMissingError);
  });

  it.each(TARGETS)('does not read the source of a .%s conversion before it knows the program is missing', async (target) => {
    const unread = deps();
    await expect(convertWithCalibre(unread, request('txt', target), null)).rejects.toBeInstanceOf(EngineUnavailableError);
    expect(unread.converted).toEqual([]);
  });

  it.each(TARGETS)('has no in-process writer for .%s', async (target) => {
    const failure = await convertFile(PLAIN_TEXT, 'txt', target, {}, 'book.txt').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(EngineUnavailableError);
    expect((failure as Error).message).toBe(`Engine 'ebook-convert' is unavailable: Writing .${target} needs the native ebook-convert (calibre) engine; the in-process engine has no writer for it.`);
  });

  it('does not write a calibre target in-process from the text of a book, whatever the caller asks', async () => {
    const failure = await writeEbookTargetFromText('A short book.', 'pml', 'mobi', {}, 'book').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UnsupportedTargetError);
    expect((failure as Error).message).toBe("Cannot write the text of a .pml book as '.mobi'.");
  });

  it('marks every pair that ends in a calibre target as native-engine only, for every source the registry advertises', () => {
    const pairs = Object.entries(FORMAT_REGISTRY).flatMap(([source, def]) => def.targetFormats.filter((target) => CALIBRE_EBOOK_TARGETS.has(target)).map((target) => [source, target] as const));
    expect(pairs.length).toBeGreaterThan(CALIBRE_EBOOK_TARGETS.size);
    expect(pairs.filter(([source, target]) => !requiresNativeEngine(source, target))).toEqual([]);
  });

  it('keeps no placeholder text in the sources', () => {
    const found: string[] = [];
    const pending = [SRC_ROOT];
    while (pending.length > 0) {
      const dir = pending.pop() as string;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) pending.push(full);
        else if (/\.tsx?$/.test(entry.name) && fs.readFileSync(full, 'utf-8').includes('Extracted content from')) found.push(path.relative(SRC_ROOT, full));
      }
    }
    expect(found).toEqual([]);
  });
});

describe('the calibre route against a stand-in program', () => {
  it.each([
    ['mobi', ['--mobi-file-type', 'old', '--no-inline-toc']],
    ['azw3', ['--no-inline-toc']],
    ['lrf', []],
    ['oeb', []],
  ])('starts ebook-convert for .%s with the options of the target', async (target, options) => {
    setScannedText('unused');
    const program = fakeProgram(validOutput());
    const result = await convertWithCalibre(deps(), request('txt', target), program);
    const [run] = runsOf();
    expect(runsOf()).toHaveLength(1);
    expect(path.basename(run.args[0])).toBe('book.epub');
    expect(path.basename(run.args[1])).toBe(`converted.${target}`);
    expect(run.args.slice(2)).toEqual(options);
    expect(result.engineUsed).toBe('native-calibre');
    expect(result.filename).toBe(target === 'oeb' ? 'book.zip' : `book.${target}`);
    fs.rmSync(result.filePath as string, { force: true });
  });

  it('writes the source as EPUB with the project converters unless calibre reads the source itself', async () => {
    const program = fakeProgram(validOutput());
    setScannedText('unused');
    const converters = deps();
    const results = [];
    for (const src of ['txt', 'html', 'pdf', 'docx', 'rb']) results.push(await convertWithCalibre(converters, request(src, 'mobi'), program));
    expect(converters.converted).toEqual(['txt', 'html', 'pdf', 'docx', 'rb'].map((src) => ({ src, tgt: 'epub' })));
    expect(converters.discarded).toHaveLength(5);
    expect(runsOf().map((run) => path.basename(run.args[0]))).toEqual(Array(5).fill('book.epub'));
    for (const result of results) fs.rmSync(result.filePath as string, { force: true });
  });

  it.each(['mobi', 'azw', 'azw3', 'pdb', 'lrf'])('hands a .%s book to calibre as it is, under a name with its extension', async (src) => {
    const program = fakeProgram(validOutput());
    setScannedText('unused');
    const converters = deps();
    const book = Buffer.from(`${src} book bytes`);
    const result = await convertWithCalibre(converters, request(src, src === 'mobi' ? 'azw3' : 'mobi', book), program);
    expect(converters.converted).toEqual([]);
    const [run] = runsOf();
    expect(path.basename(run.args[0])).toBe(`book.${src}`);
    fs.rmSync(result.filePath as string, { force: true });
  });

  it.each(['chm', 'lit', 'tcr'].flatMap((src) => ['epub', 'pdf', 'rtf', 'txt', 'mobi'].map((tgt) => [src, tgt])))(
    'hands the .%s book to calibre as it is and has calibre write the .%s with the defaults of its writer',
    async (src, target) => {
      setScannedText('A book of a few words.');
      const program = fakeProgram(validOutput());
      const converters = deps();
      const result = await convertWithCalibre(converters, request(src, target, Buffer.from(`${src} book bytes`)), program);
      expect(converters.converted).toEqual([]);
      const [run] = runsOf();
      expect(runsOf()).toHaveLength(1);
      expect(path.basename(run.args[0])).toBe(`book.${src}`);
      expect(path.basename(run.args[1])).toBe(`converted.${target}`);
      expect(run.args.slice(2)).toEqual(target === 'mobi' ? ['--mobi-file-type', 'old', '--no-inline-toc'] : []);
      expect(result.engineUsed).toBe('native-calibre');
      expect(result.filename).toBe(`book.${target}`);
      fs.rmSync(result.filePath as string, { force: true });
    }
  );

  it.each([
    ['pdf', '1', CHROMIUM_IN_SANDBOX_FLAGS, 'disabled:'],
    ['txt', undefined, undefined, undefined],
    ['epub', undefined, undefined, undefined],
    ['mobi', undefined, undefined, undefined],
  ])('starts calibre for .%s with Chromium headless sandbox flags only when it draws pages (%s)', async (target, sandbox, flags, dbus) => {
    setScannedText('unused');
    const result = await convertWithCalibre(deps(), request('tcr', target, Buffer.from('tcr book bytes')), fakeProgram(validOutput()));
    const [run] = runsOf();
    expect(run.env.QTWEBENGINE_DISABLE_SANDBOX).toBe(sandbox);
    expect(run.env.QTWEBENGINE_CHROMIUM_FLAGS).toBe(flags);
    expect(run.env.DBUS_SESSION_BUS_ADDRESS).toBe(dbus);
    fs.rmSync(result.filePath as string, { force: true });
  });

  it('stops a run whose files outgrow the job directory limit, and kills the program', async () => {
    // A book of 15 bytes may hold 64 MiB and what the program unpacks from it; this one writes a file of 8 MiB every 100 ms.
    const pidFile = path.join(workDir, 'grower.pid');
    const program = fakeProgram(`
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      let n = 0;
      setInterval(() => { fs.writeFileSync('unpacked-' + n++, Buffer.alloc(8 * 1024 * 1024, 1)); }, 100);
    `);
    const failure = await convertWithCalibre(deps(), request('chm', 'txt', Buffer.from('chm book bytes')), program).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PayloadLimitError);
    expect((failure as Error).message).toMatch(/^calibre wrote more than \d+ bytes or \d+ files while it converted the \.chm file\.$/);
    expect(await endsWithin(Number(fs.readFileSync(pidFile, 'utf-8')), PROCESS_END_WAIT_MS)).toBe(true);
  }, 30_000);

  it('does not stop a run that stays under the limit', async () => {
    setScannedText('unused');
    const program = fakeProgram(`fs.writeFileSync('unpacked', Buffer.alloc(8 * 1024 * 1024, 1));\n${validOutput()}`);
    const result = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('chm book bytes')), program);
    expect(result.engineUsed).toBe('native-calibre');
    fs.rmSync(result.filePath as string, { force: true });
  });


  it('gives calibre a configuration, cache and temporary directory of the job, no network and no secret of the worker', async () => {
    const program = fakeProgram(validOutput());
    setScannedText('unused');
    process.env.SECRET_TOKEN = 'must-not-reach-calibre';
    process.env.DATABASE_URL = 'postgres://must-not-reach-calibre';
    try {
      const first = await convertWithCalibre(deps(), request('txt', 'mobi'), program);
      const second = await convertWithCalibre(deps(), request('txt', 'mobi'), program);
      const [a, b] = runsOf();
      for (const run of [a, b]) {
        const jobDir = path.dirname(run.args[0]);
        expect(path.basename(jobDir)).toMatch(/^easyconvert-calibre-/);
        expect(jobDir.startsWith(resolveLocalStagingDir() + path.sep), 'the job runs in the staging folder of the storage directory').toBe(true);
        for (const name of ['HOME', 'TMPDIR', 'CALIBRE_CONFIG_DIRECTORY', 'CALIBRE_CACHE_DIRECTORY', 'CALIBRE_TEMP_DIR'] as const) {
          expect(run.env[name]?.startsWith(jobDir + path.sep), name).toBe(true);
        }
        expect(run.env.QT_QPA_PLATFORM).toBe('offscreen');
        expect(run.env.HTTPS_PROXY).toBe('http://127.0.0.1:0');
        expect(run.env.SECRET_TOKEN).toBeUndefined();
        expect(run.env.DATABASE_URL).toBeUndefined();
      }
      expect(path.dirname(a.args[0])).not.toBe(path.dirname(b.args[0]));
      expect(a.env.CALIBRE_CONFIG_DIRECTORY).not.toBe(b.env.CALIBRE_CONFIG_DIRECTORY);
      expect(fs.existsSync(path.dirname(a.args[0]))).toBe(false);
      for (const result of [first, second]) fs.rmSync(result.filePath as string, { force: true });
    } finally {
      delete process.env.SECRET_TOKEN;
      delete process.env.DATABASE_URL;
    }
  });

  it('packs the OEB folder as a ZIP file named for what it is, with its OPF package and XHTML', async () => {
    const program = fakeProgram(validOutput());
    const result = await convertWithCalibre(deps(), request('txt', 'oeb'), program);
    expect(result.mimeType).toBe('application/zip');
    expect(result.filename).toBe('book.zip');
    const zip = await JSZip.loadAsync(result.buffer);
    expect(Object.keys(zip.files).sort()).toEqual(['OEBPS/', 'OEBPS/c1.xhtml', 'content.opf'].filter((name) => !name.endsWith('/')));
    fs.rmSync(result.filePath as string, { force: true });
  });

  it.each([
    ['A short book with café and naïve.', 'cp1252'],
    [HANGUL, 'utf-8'],
    ['Euro € and “quotes” — all in Windows-1252', 'cp1252'],
    ['An emoji 😀 is past U+FFFF', 'utf-8'],
  ])('writes a PalmDOC book in an encoding that keeps the text of %j (%s)', async (text, encoding) => {
    setScannedText(text);
    const program = fakeProgram(validOutput());
    const result = await convertWithCalibre(deps(), request('txt', 'pdb'), program);
    const [scan, write] = runsOf();
    expect(path.basename(scan.args[1])).toBe('text-scan.txt');
    expect(scan.args.slice(2)).toEqual([]);
    expect(write.args.slice(2)).toEqual(['--format', 'doc', '--pdb-output-encoding', encoding]);
    fs.rmSync(result.filePath as string, { force: true });
  });

  it('gives the two runs of a PDB book one time limit between them, not one each', async () => {
    setScannedText('A short book.');
    const slowSecondRun = fakeProgram(`if (output.endsWith('.txt')) {${validOutput()}} else setTimeout(() => {${validOutput()}}, ${SLOW_RUN_MS});`);
    const startedAt = Date.now();
    const outcome = await convertWithCalibre(deps(), request('txt', 'pdb', PLAIN_TEXT, { timeoutMs: TIME_LIMIT_MS }), slowSecondRun).catch((error: unknown) => error);
    const elapsedMs = Date.now() - startedAt;
    expect(runsOf()).toHaveLength(2);
    expect(outcome).toBeInstanceOf(CpuTaskTimeoutError);
    expect((outcome as Error).message).toContain(`${TIME_LIMIT_MS} ms`);
    expect(elapsedMs).toBeLessThan(2 * TIME_LIMIT_MS);
  }, 30_000);

  it('gives calibre its full time limit however long the source took to write as EPUB', async () => {
    const program = fakeProgram(`setTimeout(() => {${validOutput()}}, ${QUICK_RUN_MS});`);
    const slowStaging = deps();
    const quick = slowStaging.convert;
    slowStaging.convert = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, SLOW_STAGING_MS));
      return quick(...args);
    };
    const result = await convertWithCalibre(slowStaging, request('txt', 'mobi', PLAIN_TEXT, { timeoutMs: TIME_LIMIT_MS }), program);
    expect(runsOf()).toHaveLength(1);
    expect(result.engineUsed).toBe('native-calibre');
    fs.rmSync(result.filePath as string, { force: true });
  }, 30_000);

  it('keeps the options and output signatures of each target in step with the image build and the container check', () => {
    const shellFiles = ['Dockerfile.worker', path.join('scripts', 'verify-worker-container.sh')].map((name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf-8'));
    const printable = (bytes: Buffer): string => (bytes.every((byte) => byte >= 0x20 && byte < 0x7f) ? bytes.toString('latin1') : bytes.toString('hex'));
    const expected = Object.entries(CALIBRE_TARGETS).flatMap(([target, definition]) => [
      ...(definition.args.length > 0 ? [`${target} options: ${definition.args.join(' ')}`] : []),
      ...(definition.signature ? [`${target} signature: ${printable(definition.signature.bytes)}`] : [`${target} package: *.opf`]),
    ]);
    const missing = shellFiles.flatMap((text, index) => expected.filter((line) => !text.includes(line.slice(line.indexOf(': ') + 2))).map((line) => `${index === 0 ? 'Dockerfile.worker' : 'verify-worker-container.sh'}: ${line}`));
    expect(missing).toEqual([]);
  });

  it('answers a book protected by DRM with the typed 422 error', async () => {
    const program = fakeProgram(`process.stderr.write('Traceback...\\ncalibre.ebooks.DRMError: This book is locked by DRM\\n'); process.exit(1);`);
    const error = await convertWithCalibre(deps(), request('mobi', 'azw3', Buffer.from('book')), program).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EncryptedOfficeDocumentError);
    expect(error).not.toBeInstanceOf(EngineMissingError);
    expect(error).toMatchObject({ status: 422, message: 'The .mobi book is protected by DRM and cannot be converted.' });
  });

  it('answers a CHM whose start page calibre cannot find with the typed error', async () => {
    const program = fakeProgram(`process.stderr.write('Traceback...\\ncalibre.ebooks.chm.reader.CHMError: No default topic found in CHM file that has no HHC ToC either\\n'); process.exit(1);`);
    const error = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('ITSF-book')), program).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConversionFailedError);
    expect((error as Error).message).toBe('The .chm file has no usable start page: its default topic and contents file are missing or name no page in the archive, so it cannot be read as a book.');
  });

  it('answers a failed run with a typed error that names the exit status, and keeps what calibre printed in the server log', async () => {
    const program = fakeProgram(`process.stderr.write('Traceback (most recent call last):\\n  File "x"\\nValueError: bad record at ' + input + '\\n'); process.exit(1);`);
    const log = captureEngineOutput();
    const error = await convertWithCalibre(deps(), request('mobi', 'azw3', Buffer.from('book')), program).catch((caught: unknown) => caught);
    const printed = log.outputs().join('\n');
    log.restore();
    expect(error).toBeInstanceOf(ConversionFailedError);
    expect(error).not.toBeInstanceOf(EngineMissingError);
    expect((error as Error).message).toBe('calibre could not convert the .mobi file to .azw3: it exited with status 1.');
    expect(printed).toContain('ValueError: bad record at');
    expect(printed).toContain('Traceback (most recent call last)');
  });

  it('keeps the signal that ended a run under its memory limit in the server log, and answers the limits together', async () => {
    const program = fakeProgram(`process.kill(process.pid, 'SIGKILL');`);
    const log = captureEngineOutput();
    const error = await convertWithCalibre(deps(), request('mobi', 'azw3', Buffer.from('book')), program).catch((caught: unknown) => caught);
    const recorded = log.outputs().join('\n');
    log.restore();
    expect(error).toBeInstanceOf(ConversionFailedError);
    expect((error as Error).message).toBe('calibre exceeded its output or memory limit on the .mobi file.');
    expect(recorded).toBe('calibre was ended by SIGKILL under the memory limit of 4096 MB.');
  });

  describe('Chromium crashing in a run that draws pages', () => {
    const CRASH = `process.kill(process.pid, 'SIGSEGV'); setInterval(() => {}, 1000);`;
    /** Crashes in the first `crashes` runs, then writes the PDF; the runs are counted in a file because every run is a new process. */
    const crashesThenWrites = (crashes: number): string => `
      const counter = ${JSON.stringify(path.join(workDir, 'starts'))};
      const started = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf-8')) : 0;
      fs.writeFileSync(counter, String(started + 1));
      if (started < ${crashes}) { ${CRASH} } else { ${validOutput()} }
    `;

    it('starts the run again after a SIGSEGV and delivers the PDF of the run that lived', async () => {
      const log = captureEngineOutput();
      const result = await convertWithCalibre(deps(), request('tcr', 'pdf', Buffer.from('tcr book bytes')), fakeProgram(crashesThenWrites(2)));
      const recorded = log.outputs();
      log.restore();
      expect(runsOf()).toHaveLength(3);
      expect(recorded).toEqual([
        'Chromium of calibre crashed (attempt 1 of 3); the run is started again.',
        'Chromium of calibre crashed (attempt 2 of 3); the run is started again.',
      ]);
      expect(result.engineUsed).toBe('native-calibre');
      fs.rmSync(result.filePath as string, { force: true });
    });

    it('stops after three starts when every run crashes, and answers with the memory-limit error that names the signal in the log', async () => {
      const log = captureEngineOutput();
      const error = await convertWithCalibre(deps(), request('tcr', 'pdf', Buffer.from('tcr book bytes')), fakeProgram(CRASH)).catch((caught: unknown) => caught);
      const recorded = log.outputs();
      log.restore();
      expect(runsOf()).toHaveLength(3);
      expect(error).toBeInstanceOf(ConversionFailedError);
      expect((error as Error).message).toBe('calibre exceeded its output or memory limit on the .tcr file.');
      expect(recorded.at(-1)).toBe('calibre was ended by SIGSEGV under the memory limit of 4096 MB.');
    });

    it.each([
      ['a run that does not draw pages', 'txt', CRASH],
      ['an ordinary failure of a run that draws pages', 'pdf', `process.stderr.write('ValueError: bad record\\n'); process.exit(1);`],
      ['the kernel killing a run that draws pages', 'pdf', `process.kill(process.pid, 'SIGKILL'); setInterval(() => {}, 1000);`],
    ])('does not start %s again', async (_what, target, behavior) => {
      const error = await convertWithCalibre(deps(), request('tcr', target, Buffer.from('tcr book bytes')), fakeProgram(behavior)).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConversionFailedError);
      expect(runsOf()).toHaveLength(1);
    });

    // skip-ok: prlimit is Linux-only; skipUnless fails the run under ORACLE_STRICT_MODE=1 without prlimit on Linux.
    it.skipIf(skipUnless('Linux prlimit (RLIMIT_CORE = 1)', process.platform === 'linux' && getPrlimitCapability().available))('runs both page-drawing and non-page-drawing targets with RLIMIT_CORE set to 1 byte', async () => {
      const limitsFile = path.join(workDir, 'proc-limits.txt');
      setScannedText('core limit ok');
      const program = fakeProgram(`
        const match = /^Max core file size\\s+(\\S+)/m.exec(fs.readFileSync('/proc/self/limits', 'utf8'));
        fs.appendFileSync(${JSON.stringify(limitsFile)}, output.split('.').pop() + ':' + (match ? match[1] : 'missing') + '\\n');
        ${validOutput()}
      `);
      const pdfResult = await convertWithCalibre(deps(), request('tcr', 'pdf', Buffer.from('tcr book bytes')), program);
      const txtResult = await convertWithCalibre(deps(), request('tcr', 'txt', Buffer.from('tcr book bytes')), program);
      expect(fs.readFileSync(limitsFile, 'utf8').trim().split('\n')).toEqual(['pdf:1', 'txt:1']);
      if (pdfResult.filePath) fs.rmSync(pdfResult.filePath, { force: true });
      if (txtResult.filePath) fs.rmSync(txtResult.filePath, { force: true });
    });
  });

  it.each([
    ['mobi', 'writes a file that is not a Palm database', `fs.writeFileSync(output, 'plain text');`],
    ['lrf', 'writes a file without the LRF magic', `fs.writeFileSync(output, 'plain text, not a BBeB book');`],
    ['pdb', 'writes a Mobipocket book for a PalmDOC target', `const book = Buffer.alloc(80); book.write('BOOKMOBI', 60, 'latin1'); fs.writeFileSync(output, book);`],
  ])('refuses a .%s that calibre %s', async (target, _what, behavior) => {
    setScannedText('text');
    const program = fakeProgram(`if (output.endsWith('.txt')) fs.copyFileSync(${JSON.stringify(fakeTextPath())}, output); else { ${behavior} }`);
    const failure = await convertWithCalibre(deps(), request('txt', target), program).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InvalidConversionOutputError);
    expect((failure as Error).message).toBe(`The conversion of the .txt file to .${target} produced bytes that are not a .${target} file.`);
  });

  it.each([
    ['epub', 'a ZIP whose first entry is not the media type', `fs.writeFileSync(output, 'PK\\x03\\x04' + 'x'.repeat(80));`],
    ['pdf', 'text for a PDF', `fs.writeFileSync(output, 'plain text, not a PDF');`],
    ['rtf', 'a PDF for an RTF', `fs.writeFileSync(output, '%PDF-1.4');`],
  ])('refuses a .%s of a TCR book that calibre writes as %s', async (target, _what, behavior) => {
    const failure = await convertWithCalibre(deps(), request('tcr', target, Buffer.from('tcr book bytes')), fakeProgram(behavior)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InvalidConversionOutputError);
    expect((failure as Error).message).toBe(`The conversion of the .tcr file to .${target} produced bytes that are not a .${target} file.`);
  });

  it('refuses a text book that calibre leaves empty, which is what its readers do for a file they cannot read', async () => {
    const failure = await convertWithCalibre(deps(), request('lit', 'txt', Buffer.from('lit book bytes')), fakeProgram(`fs.writeFileSync(output, '');`)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConversionFailedError);
    expect((failure as Error).message).toBe('calibre wrote no .txt file for the .lit file.');
  });

  it('refuses a run that wrote no file, and an OEB folder with no package', async () => {
    const quiet = fakeProgram('process.exit(0);');
    const nothing = await convertWithCalibre(deps(), request('txt', 'mobi'), quiet).catch((error: unknown) => error);
    expect(nothing).toBeInstanceOf(ConversionFailedError);
    expect((nothing as Error).message).toBe('calibre wrote no .mobi file for the .txt file.');
    const folderOnly = fakeProgram(`fs.mkdirSync(output); fs.writeFileSync(output + '/notes.txt', 'no package');`);
    const noPackage = await convertWithCalibre(deps(), request('txt', 'oeb'), folderOnly).catch((error: unknown) => error);
    expect(noPackage).toBeInstanceOf(InvalidConversionOutputError);
    expect((noPackage as Error).message).toBe('The conversion of the .txt file to .oeb produced bytes that are not a .oeb file.');
  });

  it('refuses an e-book larger than a document may be before calibre starts', async () => {
    const program = fakeProgram(validOutput());
    const oversized = { inputPath: path.join(workDir, 'huge.mobi') };
    fs.writeFileSync(oversized.inputPath, '');
    fs.truncateSync(oversized.inputPath, 257 * 1024 * 1024);
    const error = await convertWithCalibre(deps(), { ...request('mobi', 'azw3'), input: oversized }, program).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PayloadLimitError);
    expect(runsOf()).toEqual([]);
  });

  it('takes the EPUB of another source from the file the converter left, and refuses one larger than a document may be', async () => {
    const staged = path.join(workDir, 'staged-copy.epub');
    const program = fakeProgram(`${validOutput()}\nif (input.endsWith('.epub')) fs.copyFileSync(input, ${JSON.stringify(staged)});`);
    const epubPath = path.join(workDir, 'written.epub');
    fs.writeFileSync(epubPath, bookEpub);
    const converters = deps(Buffer.from('the buffer, not the file'), { filePath: epubPath, size: bookEpub.length });
    const result = await convertWithCalibre(converters, request('txt', 'mobi'), program);
    expect(fs.readFileSync(staged).equals(bookEpub)).toBe(true);
    expect(converters.discarded).toEqual([epubPath]);
    fs.rmSync(result.filePath as string, { force: true });

    const oversized = deps(Buffer.from('the buffer, not the file'), { filePath: epubPath, size: 257 * 1024 * 1024 });
    const error = await convertWithCalibre(oversized, request('txt', 'mobi'), program).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PayloadLimitError);
    expect((error as Error).message).toMatch(/^The EPUB written from the \.txt file is /);
    expect(oversized.discarded).toEqual([epubPath]);
    expect(runsOf()).toHaveLength(1);
  });
});

describe('SVG sanitization of calibre EPUB and OEB outputs', () => {
  const CANARY_URI = 'file:///nonexistent-canary.txt';
  const HOSTILE_SVG = [
    `<!DOCTYPE svg [<!ENTITY ex SYSTEM "${CANARY_URI}">]>`,
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">`,
    `<script>alert(2)</script>`,
    `<image xlink:href="${CANARY_URI}"/>`,
    `<rect width="10" height="10"/>`,
    `</svg>`,
  ].join('');
  const CONTAINER_XML = '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
  const CHAPTER_XHTML = '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Book body</p></body></html>';

  function manifestPackage(extraItems: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">x</dc:identifier><dc:title>Book</dc:title><dc:language>en</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>${extraItems}</manifest><spine><itemref idref="c1"/></spine></package>`;
  }

  async function packageEpub(manifestItems: string, extraEntries: ReadonlyArray<[string, string | Buffer]>): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE', createFolders: false });
    zip.file('META-INF/container.xml', CONTAINER_XML, { createFolders: false });
    zip.file('OEBPS/content.opf', manifestPackage(manifestItems), { createFolders: false });
    zip.file('OEBPS/c1.xhtml', CHAPTER_XHTML, { createFolders: false });
    for (const [entryName, content] of extraEntries) {
      zip.file(entryName, content, { createFolders: false });
    }
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  function assertSanitizedSvgText(svg: string): void {
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('onload');
    expect(svg).not.toContain('<!DOCTYPE');
    expect(svg).not.toContain('<!ENTITY');
    expect(svg).not.toContain('nonexistent-canary.txt');
    expect(svg).not.toContain('file:');
    expect(svg).toContain('<rect width="10" height="10"');
  }

  it('sanitizes .svg files and manifest image/svg+xml items in calibre-written .epub while preserving the EPUB signature', async () => {
    const fixture = await packageEpub(
      '<item id="svg1" href="diagram.svg" media-type="image/svg+xml"/><item id="svg2" href="vector-asset" media-type="image/svg+xml"/>',
      [
        ['OEBPS/diagram.svg', HOSTILE_SVG],
        ['OEBPS/vector-asset', HOSTILE_SVG],
      ]
    );
    const fixturePath = path.join(workDir, 'with-svg.epub');
    fs.writeFileSync(fixturePath, fixture);
    const program = fakeProgram(`fs.copyFileSync(${JSON.stringify(fixturePath)}, output);`);

    const result = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('ITSF-book')), program);
    expect(result.buffer.subarray(30, 58).toString('latin1')).toBe('mimetypeapplication/epub+zip');

    const zip = await JSZip.loadAsync(result.buffer);
    expect(Object.keys(zip.files)[0]).toBe('mimetype');
    expect(await zip.file('mimetype')?.async('string')).toBe('application/epub+zip');
    expect(await zip.file('OEBPS/c1.xhtml')?.async('string')).toBe(CHAPTER_XHTML);
    expect(await zip.file('OEBPS/content.opf')?.async('string')).toContain('media-type="image/svg+xml"');
    assertSanitizedSvgText((await zip.file('OEBPS/diagram.svg')?.async('string')) ?? '');
    assertSanitizedSvgText((await zip.file('OEBPS/vector-asset')?.async('string')) ?? '');
    fs.rmSync(result.filePath as string, { force: true });
  });

  it('leaves calibre-written .epub bytes untouched on the fast path when the archive holds no SVG items', async () => {
    const fixture = await packageEpub('', []);
    const fixturePath = path.join(workDir, 'without-svg.epub');
    fs.writeFileSync(fixturePath, fixture);
    const program = fakeProgram(`fs.copyFileSync(${JSON.stringify(fixturePath)}, output);`);

    const result = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('ITSF-book')), program);
    expect(result.buffer.equals(fixture)).toBe(true);
    fs.rmSync(result.filePath as string, { force: true });
  });

  it('sanitizes .svg files and manifest image/svg+xml items when packing an OEB folder', async () => {
    const opfXml = manifestPackage('<item id="svg1" href="diagram.svg" media-type="image/svg+xml"/><item id="svg2" href="../assets/vector-asset" media-type="image/svg+xml"/>');
    const program = fakeProgram(`
      fs.mkdirSync(output + '/OEBPS', { recursive: true });
      fs.mkdirSync(output + '/assets', { recursive: true });
      fs.writeFileSync(output + '/OEBPS/content.opf', ${JSON.stringify(opfXml)});
      fs.writeFileSync(output + '/OEBPS/c1.xhtml', ${JSON.stringify(CHAPTER_XHTML)});
      fs.writeFileSync(output + '/OEBPS/diagram.svg', ${JSON.stringify(HOSTILE_SVG)});
      fs.writeFileSync(output + '/assets/vector-asset', ${JSON.stringify(HOSTILE_SVG)});
    `);

    const result = await convertWithCalibre(deps(), request('txt', 'oeb'), program);
    const zip = await JSZip.loadAsync(result.buffer);
    expect(await zip.file('OEBPS/content.opf')?.async('string')).toBe(opfXml);
    expect(await zip.file('OEBPS/c1.xhtml')?.async('string')).toBe(CHAPTER_XHTML);
    assertSanitizedSvgText((await zip.file('OEBPS/diagram.svg')?.async('string')) ?? '');
    assertSanitizedSvgText((await zip.file('assets/vector-asset')?.async('string')) ?? '');
    fs.rmSync(result.filePath as string, { force: true });
  });

  it('fails closed when a calibre-written .epub or OEB folder holds an SVG that cannot be sanitized safely', async () => {
    const nested = `<svg>${'<scr'.repeat(20)}<script>${'ipt>'.repeat(20)}</svg>`;
    const fixture = await packageEpub('<item id="svg1" href="nested.svg" media-type="image/svg+xml"/>', [['OEBPS/nested.svg', nested]]);
    const fixturePath = path.join(workDir, 'unsanitizable-svg.epub');
    fs.writeFileSync(fixturePath, fixture);
    const epubProgram = fakeProgram(`fs.copyFileSync(${JSON.stringify(fixturePath)}, output);`);
    const epubFailure = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('ITSF-book')), epubProgram).catch((error: unknown) => error);
    expect(epubFailure).toBeInstanceOf(SvgSanitizationError);
    expect((epubFailure as Error).message).toBe('SVG contains nested markup that cannot be sanitized safely.');

    const opfXml = manifestPackage('<item id="svg1" href="nested" media-type="image/svg+xml"/>');
    const oebProgram = fakeProgram(`
      fs.mkdirSync(output + '/OEBPS', { recursive: true });
      fs.writeFileSync(output + '/OEBPS/content.opf', ${JSON.stringify(opfXml)});
      fs.writeFileSync(output + '/OEBPS/nested', ${JSON.stringify(nested)});
    `);
    const oebFailure = await convertWithCalibre(deps(), request('txt', 'oeb'), oebProgram).catch((error: unknown) => error);
    expect(oebFailure).toBeInstanceOf(SvgSanitizationError);
    expect((oebFailure as Error).message).toBe('SVG contains nested markup that cannot be sanitized safely.');
  });

  it('refuses a corrupt EPUB archive that carries an EOCD signature without a readable central directory', async () => {
    const corruptProgram = fakeProgram(`
      const book = Buffer.alloc(120);
      book.write('PK\\x03\\x04', 0, 'latin1');
      book.write('mimetypeapplication/epub+zip', 30, 'latin1');
      book.write('PK\\x05\\x06', 90, 'latin1');
      book.writeUInt16LE(1, 100);
      book.writeUInt32LE(0x00ffffff, 106);
      fs.writeFileSync(output, book);
    `);
    const corruptFailure = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('ITSF-book')), corruptProgram).catch((error: unknown) => error);
    expect(corruptFailure).toBeInstanceOf(InvalidConversionOutputError);
    expect((corruptFailure as Error).message).toBe('The conversion of the .chm file to .epub produced bytes that are not a .epub file.');

    const emptyCdProgram = fakeProgram(`
      const book = Buffer.alloc(120);
      book.write('PK\\x03\\x04', 0, 'latin1');
      book.write('mimetypeapplication/epub+zip', 30, 'latin1');
      book.write('PK\\x05\\x06', 90, 'latin1');
      fs.writeFileSync(output, book);
    `);
    const emptyCdFailure = await convertWithCalibre(deps(), request('chm', 'epub', Buffer.from('ITSF-book')), emptyCdProgram).catch((error: unknown) => error);
    expect(emptyCdFailure).toBeInstanceOf(InvalidConversionOutputError);
    expect((emptyCdFailure as Error).message).toBe('The conversion of the .chm file to .epub produced bytes that are not a .epub file.');
  });
});

describe('the calibre route stops a run that outlasts its limit', () => {
  it('kills the program and its child and answers CpuTaskTimeoutError', async () => {
    const pidFile = path.join(workDir, 'pids');
    const program = fakeProgram(`
const { spawn } = require('node:child_process');
const child = spawn('sleep', ['60'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
setInterval(() => undefined, 1000);
`);
    const error = await convertWithCalibre(deps(), request('mobi', 'azw3', Buffer.from('book'), { timeoutMs: TIME_LIMIT_MS }), program).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CpuTaskTimeoutError);
    const pids = fs.readFileSync(pidFile, 'utf-8').split(' ').map(Number);
    expect(pids).toHaveLength(2);
    for (const pid of pids) expect(await endsWithin(pid, PROCESS_END_WAIT_MS), `pid ${pid} has ended`).toBe(true);
  }, 30_000);
});

/**
 * The launcher of calibre's release build reads `/proc/<its own id>/exe` and stops with "Failed to read exe path" when it cannot. In a PID namespace
 * its own id is one of the namespace, and /proc (the sandbox cannot remount it: `mount` is denied) names the host's process of that number, so the read
 * fails. The stand-in does the same read; calibre is the one program the sandbox runs outside the PID namespace (docs/policy-decisions.md, entry 203).
 */
// skip-ok: pid-init (native/pid-init) is built by the image and the CI setup; skipUnless fails the run under ORACLE_STRICT_MODE=1 without it.
describe.skipIf(skipUnless('pid-init (the PID namespace of every run)', getUnshareCapability().pidInitPath !== ''))('the calibre route runs calibre outside the PID namespace', () => {
  const READS_OWN_EXE = `fs.readlinkSync('/proc/' + process.pid + '/exe');`;

  it('control: a program that reads /proc/<its id>/exe fails in the PID namespace every other run gets', async () => {
    const program = fakeProgram(READS_OWN_EXE);
    const failure = await executeSandboxedBinary(program, ['in', 'out'], { timeoutMs: 15_000 }).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(SandboxedProcessError);
    expect((failure as SandboxedProcessError).stderr).toMatch(/ENOENT|EACCES|ESRCH/);
  });

  it('runs a program that reads /proc/<its id>/exe, so that calibre can read its path', async () => {
    const program = fakeProgram(`${READS_OWN_EXE}\n${validOutput()}`);
    const result = await convertWithCalibre(deps(), request('txt', 'mobi'), program);
    expect(result.engineUsed).toBe('native-calibre');
    expect(runsOf()).toHaveLength(1);
  });
});

describe('calibre fallback when LibreOffice refuses a PalmDB (.pdb) or Sony (.lrf) book', () => {
  it('identifies the exact fallback pairs and reports calibre as the engine for native-calibre results', () => {
    for (const src of ['pdb', 'lrf']) {
      for (const tgt of ['txt', 'epub', 'pdf', 'rtf']) {
        expect(isCalibreFallbackPair(src, tgt)).toBe(true);
      }
      expect(isCalibreFallbackPair(src, 'zip')).toBe(false);
      expect(isCalibreFallbackPair(src, 'mobi')).toBe(false);
    }
    expect(isCalibreFallbackPair('docx', 'txt')).toBe(false);
    expect(engineOfResult('pdb', 'txt', 'native-calibre', false)).toBe('calibre');
    expect(engineOfResult('pdb', 'epub', 'native-calibre', false)).toBe('calibre');
    expect(engineOfResult('pdb', 'pdf', 'native-calibre', false)).toBe('calibre');
  });

  it('retries pdb -> txt, epub, pdf, and rtf via calibre on plain LibreOffice ConversionFailedError and preserves lazy buffer getters', async () => {
    const refusal = new ConversionFailedError('LibreOffice could not read the .pdb file: it is damaged or not a valid PDB document.');
    for (const tgt of ['txt', 'epub', 'pdf', 'rtf'] as const) {
      let getterCalls = 0;
      const runFake: typeof convertWithCalibre = async (_deps, req) => {
        const res = {
          mimeType: 'application/octet-stream',
          filename: `book.${req.tgt}`,
          size: 5,
          engineUsed: 'native-calibre',
          executionTimeMs: 12,
        } as unknown as WorkerConversionResult;
        Object.defineProperty(res, 'buffer', {
          enumerable: true,
          configurable: true,
          get() {
            getterCalls += 1;
            return Buffer.from('hello');
          },
        });
        return res;
      };
      const retried = await retryRefusedEbookWithCalibre(deps(), request('pdb', tgt, Buffer.from('TEXtREAd')), refusal, '/usr/bin/ebook-convert', runFake);
      expect(retried).toBeDefined();
      expect(getterCalls).toBe(0);
      expect(retried!.engineUsed).toBe('native-calibre');
      expect(retried!.fallbackReason).toBe(refusal.message);
      expect(retried!.fallbackChain).toEqual([`native-soffice: ${refusal.message}`]);
      expect(retried!.buffer.toString('utf-8')).toBe('hello');
      expect(getterCalls).toBe(1);
    }
  });

  it('does not fall back on subclasses, explicit non-calibre engine choice, missing calibre, or aborted signals', async () => {
    let calls = 0;
    const runSpy: typeof convertWithCalibre = async () => {
      calls += 1;
      throw new Error('should not run');
    };
    const plainRefusal = new ConversionFailedError('LibreOffice could not read the .pdb file.');
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'txt'), new EngineUnavailableError('soffice', 'missing'), '/usr/bin/ebook-convert', runSpy)).toBeUndefined();
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'txt'), new PayloadLimitError('too big'), '/usr/bin/ebook-convert', runSpy)).toBeUndefined();
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'txt', Buffer.from('x'), { engine: 'libreoffice' }), plainRefusal, '/usr/bin/ebook-convert', runSpy)).toBeUndefined();
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'txt', Buffer.from('x'), { engine: 'easyconvert' }), plainRefusal, '/usr/bin/ebook-convert', runSpy)).toBeUndefined();
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'pdf', Buffer.from('x'), { pdfStandard: 'pdfa-2b' }), plainRefusal, '/usr/bin/ebook-convert', runSpy)).toBeUndefined();
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'txt', Buffer.from('x'), { signal: controller.signal }), plainRefusal, '/usr/bin/ebook-convert', runSpy)).toBeUndefined();
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'txt'), plainRefusal, null, runSpy)).toBeUndefined();
    expect(calls).toBe(0);
  });

  it('keeps the original refusal when calibre also fails to read the book, but propagates encrypted/limit/timeout/svg-sanitization verdicts from calibre', async () => {
    const plainRefusal = new ConversionFailedError('LibreOffice could not read the .pdb file.');
    const failPlain: typeof convertWithCalibre = async () => {
      throw new ConversionFailedError('calibre could not read');
    };
    expect(await retryRefusedEbookWithCalibre(deps(), request('pdb', 'pdf'), plainRefusal, '/usr/bin/ebook-convert', failPlain)).toBeUndefined();

    const failDrm: typeof convertWithCalibre = async () => {
      throw new EncryptedOfficeDocumentError('DRM protected');
    };
    await expect(
      retryRefusedEbookWithCalibre(deps(), request('pdb', 'pdf'), plainRefusal, '/usr/bin/ebook-convert', failDrm)
    ).rejects.toBeInstanceOf(EncryptedOfficeDocumentError);

    const failSvg: typeof convertWithCalibre = async () => {
      throw new SvgSanitizationError('disallowed script in epub svg');
    };
    await expect(
      retryRefusedEbookWithCalibre(deps(), request('pdb', 'epub'), plainRefusal, '/usr/bin/ebook-convert', failSvg)
    ).rejects.toBeInstanceOf(SvgSanitizationError);
  });

  it('falls back through executeWorkerConversion from a refusing soffice to calibre for both direct (pdb -> txt) and interchange (pdb -> epub) routes', async () => {
    const palmDoc = Buffer.alloc(80);
    palmDoc.write('SampleBook', 0, 'latin1');
    palmDoc.write('TEXtREAd', 60, 'latin1');
    palmDoc.writeUInt16BE(1, 76);

    const failingSoffice = path.join(workDir, 'soffice-refuse');
    fs.writeFileSync(
      failingSoffice,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('--version')) process.exit(0);
const outIdx = args.indexOf('--outdir');
const inputArg = args[args.length - 1] ?? '';
if (outIdx !== -1 && path.basename(inputArg) === 'probe.txt') {
  fs.writeFileSync(path.join(args[outIdx + 1], 'probe.pdf'), '%PDF-1.4\\n%%EOF\\n');
  process.exit(0);
}
process.stderr.write('Error: source file could not be loaded\\n');
process.exit(1);
`,
      { mode: 0o755 }
    );
    setScannedText('PalmDOC fallback body');
    const fakeCalibre = fakeProgram(validOutput());

    const prevSoffice = process.env.SOFFICE_PATH;
    const prevCalibre = process.env.EBOOK_CONVERT_PATH;
    process.env.SOFFICE_PATH = failingSoffice;
    process.env.EBOOK_CONVERT_PATH = fakeCalibre;
    try {
      const txtResult = await executeWorkerConversion(palmDoc, 'pdb', 'txt', {}, 'sample.pdb');
      expect(txtResult.engineUsed).toBe('native-calibre');
      expect(txtResult.buffer.toString('utf-8')).toBe('PalmDOC fallback body');
      expect(txtResult.fallbackChain?.[0]).toContain('native-soffice: LibreOffice could not read the .pdb file');

      const epubResult = await executeWorkerConversion(palmDoc, 'pdb', 'epub', {}, 'sample.pdb');
      expect(epubResult.engineUsed).toBe('native-calibre');
      expect(epubResult.buffer.subarray(30, 58).toString('latin1')).toBe('mimetypeapplication/epub+zip');
      expect(epubResult.fallbackChain?.[0]).toContain('native-soffice: LibreOffice could not read the .pdb file');
    } finally {
      if (prevSoffice === undefined) delete process.env.SOFFICE_PATH;
      else process.env.SOFFICE_PATH = prevSoffice;
      if (prevCalibre === undefined) delete process.env.EBOOK_CONVERT_PATH;
      else process.env.EBOOK_CONVERT_PATH = prevCalibre;
    }
  });
});
