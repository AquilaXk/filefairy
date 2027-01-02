import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { recognizeWithCli, runOsdWithCli } from '../src/lib/conversions/ocr-cli';
import { parseOsdOutput } from '../src/lib/conversions/ocr-osd';
import {
  encodeOsdFrame,
  encodeRecognizeFrame,
  isTesseractRunnerAvailable,
  KIND_INIT_FAILED,
  KIND_OK,
  KIND_REJECTED,
  parseBinaryLineMetrics,
  parseNetpbmImage,
  recognizeWithTesseractRunner,
  runOsdWithTesseractRunner,
  startTesseractRunner,
  stopTesseractRunner,
  TESSERACT_RUNNER_ENV,
  TESSERACT_RUNNER_LIB_ENV,
  TESSERACT_RUNNER_MAX_CACHED_SESSIONS,
  TESSERACT_RUNNER_MAX_FRAME_BYTES,
  TESSERACT_RUNNER_MAX_IMAGE_DIM,
  TESSERACT_RUNNER_MAX_JOBS_ENV,
  TESSERACT_RUNNER_MAX_WORKERS,
  TESSERACT_RUNNER_PATH_ENV,
  TesseractReplyReader,
  TesseractRunnerDeclinedError,
  tesseractRunnerPoolSize,
  tesseractRunnerState,
} from '../src/lib/conversions/ocr-tesseract-runner';
import { encodePbm, encodePgm, encodePpm } from '../src/lib/conversions/pnm';
import { OcrEngineUnavailableError } from '../src/lib/types';
import { skipUnless } from './helpers/strict-skip';

const TESSERACT_CLI_CANDIDATES = ['/opt/homebrew/bin/tesseract', '/usr/bin/tesseract', '/usr/local/bin/tesseract'];
const TESSERACT_LIB_CANDIDATES =
  process.platform === 'darwin'
    ? [
        '/opt/homebrew/opt/tesseract/lib/libtesseract.5.dylib',
        '/usr/local/opt/tesseract/lib/libtesseract.5.dylib',
      ]
    : [
        '/usr/lib/x86_64-linux-gnu/libtesseract.so.5',
        '/usr/lib/aarch64-linux-gnu/libtesseract.so.5',
        '/usr/lib/libtesseract.so.5',
      ];
const TESSDATA_CANDIDATES = [
  '/opt/homebrew/opt/tesseract/share/tessdata',
  '/usr/share/tesseract-ocr/5/tessdata',
  '/usr/share/tesseract-ocr/4.00/tessdata',
  '/usr/share/tessdata',
  '/usr/local/share/tessdata',
];

const tesseractCli = TESSERACT_CLI_CANDIDATES.find((p) => fs.existsSync(p));
const tesseractLib = TESSERACT_LIB_CANDIDATES.find((p) => fs.existsSync(p));
const tessdataDir = TESSDATA_CANDIDATES.find((d) => fs.existsSync(path.join(d, 'eng.traineddata')));
const hasOsdData = Boolean(tessdataDir && fs.existsSync(path.join(tessdataDir, 'osd.traineddata')));
const hasCompiler = spawnSync(process.env.CC ?? 'cc', ['--version'], { stdio: 'ignore' }).status === 0;
const canUnshare =
  process.platform === 'linux' &&
  spawnSync('unshare', ['-r', '-n', '--', 'true'], { stdio: 'ignore' }).status === 0;
const hasRealTesseract = Boolean(hasCompiler && tesseractCli && tessdataDir);
const realTesseractMissing = skipUnless('C compiler + tesseract CLI + eng.traineddata', hasRealTesseract);
const osdDataMissing = skipUnless('osd.traineddata', hasOsdData);
const namespacesMissing = skipUnless('Linux unprivileged user and network namespaces (unshare -r -n)', canUnshare);

let scratchDir: string;
let runnerBin: string;

function u32be(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
}

function packStr(s: string): Buffer {
  const data = Buffer.from(s, 'utf8');
  return Buffer.concat([u32be(data.length), data]);
}

function packFrame(type: number, id: number, body: Buffer): Buffer {
  const head = Buffer.alloc(9);
  head.writeUInt32BE(5 + body.length, 0);
  head.writeUInt8(type, 4);
  head.writeUInt32BE(id >>> 0, 5);
  return Buffer.concat([head, body]);
}

function buildRawRecognizeBody(overrides: {
  timeoutMs?: number;
  psm?: number;
  oem?: number;
  dpi?: number;
  flags?: number;
  tessdataDir?: string;
  lang?: string;
  width?: number;
  height?: number;
  pixelFormat?: number;
  stride?: number;
  pixelBytes?: number;
  pixels?: Buffer;
  trailing?: Buffer;
} = {}): Buffer {
  const width = overrides.width ?? 8;
  const height = overrides.height ?? 4;
  const pixelFormat = overrides.pixelFormat ?? 1;
  const stride = overrides.stride ?? width;
  const pixels = overrides.pixels ?? Buffer.alloc(Math.max(0, width * height), 255);
  const pixelBytes = overrides.pixelBytes ?? pixels.length;
  return Buffer.concat([
    u32be(overrides.timeoutMs ?? 5000),
    u32be(overrides.psm ?? 3),
    u32be(overrides.oem ?? 1),
    u32be(overrides.dpi ?? 0),
    u32be(overrides.flags ?? 0),
    packStr(overrides.tessdataDir ?? (tessdataDir ?? '/usr/share/tessdata')),
    packStr(overrides.lang ?? 'eng'),
    u32be(width),
    u32be(height),
    Buffer.from([pixelFormat & 0xff]),
    u32be(stride),
    u32be(pixelBytes),
    pixels,
    overrides.trailing ?? Buffer.alloc(0),
  ]);
}

async function runRawFrames(
  args: string[],
  frames: Buffer[]
): Promise<{ exitCode: number | null; replies: Array<{ type: number; id: number; body: Buffer }>; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(runnerBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const reader = new TesseractReplyReader();
    const replies: Array<{ type: number; id: number; body: Buffer }> = [];
    const errChunks: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => {
      replies.push(...reader.push(chunk));
    });
    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    proc.on('error', reject);
    proc.on('exit', (code) => {
      resolve({ exitCode: code, replies, stderr: Buffer.concat(errChunks).toString('utf8') });
    });
    for (const f of frames) proc.stdin.write(f);
    proc.stdin.end();
  });
}

beforeAll(() => {
  if (!hasCompiler) return;
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tesseract-runner-test-'));
  runnerBin = path.join(scratchDir, 'tesseract-runner');
  execFileSync(path.join(process.cwd(), 'native', 'tesseract-runner', 'build.sh'), [runnerBin], {
    stdio: 'pipe',
  });
});

afterEach(() => {
  stopTesseractRunner();
  delete process.env[TESSERACT_RUNNER_ENV];
  delete process.env[TESSERACT_RUNNER_PATH_ENV];
  delete process.env[TESSERACT_RUNNER_LIB_ENV];
  delete process.env[TESSERACT_RUNNER_MAX_JOBS_ENV];
});

afterAll(() => {
  stopTesseractRunner();
  if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
});

describe('tesseract-runner TypeScript protocol & Netpbm unit tests', () => {
  it('computes pool size as min(cpus, floor(memory / 512 MiB), 8) clamped >= 1', () => {
    const MiB = 1024 * 1024;
    expect(tesseractRunnerPoolSize(16, 16_384 * MiB)).toBe(8);
    expect(tesseractRunnerPoolSize(4, 16_384 * MiB)).toBe(4);
    expect(tesseractRunnerPoolSize(8, 1_536 * MiB)).toBe(3);
    expect(tesseractRunnerPoolSize(4, 256 * MiB)).toBe(1);
    expect(tesseractRunnerPoolSize(0, 0)).toBe(1);
  });

  it('parses valid P4, P5, and P6 Netpbm buffers with comments and rejects invalid inputs', () => {
    // P4 odd width (9x2 -> stride 2 bytes, 4 payload bytes)
    const p4 = encodePbm(new Uint8Array(9 * 2).fill(255), 9, 2);
    const parsedP4 = parseNetpbmImage(p4);
    expect(parsedP4.pixelFormat).toBe(0);
    expect(parsedP4.width).toBe(9);
    expect(parsedP4.height).toBe(2);
    expect(parsedP4.stride).toBe(2);
    expect(parsedP4.pixels.length).toBe(4);

    // P5 with comment in header
    const p5WithComment = Buffer.concat([
      Buffer.from('P5\n# test comment\n4 3\n255\n', 'ascii'),
      Buffer.alloc(12, 128),
    ]);
    const parsedP5 = parseNetpbmImage(p5WithComment);
    expect(parsedP5.pixelFormat).toBe(1);
    expect(parsedP5.width).toBe(4);
    expect(parsedP5.height).toBe(3);
    expect(parsedP5.stride).toBe(4);
    expect(parsedP5.pixels.length).toBe(12);

    // P6 RGB
    const p6 = encodePpm(new Uint8Array(5 * 2 * 3).fill(200), 5, 2);
    const parsedP6 = parseNetpbmImage(p6);
    expect(parsedP6.pixelFormat).toBe(3);
    expect(parsedP6.stride).toBe(15);
    expect(parsedP6.pixels.length).toBe(30);

    // Refusals
    expect(() => parseNetpbmImage(Buffer.from('\x89PNG\r\n\x1a\n1234'))).toThrow(TesseractRunnerDeclinedError);
    expect(() => parseNetpbmImage(Buffer.from('P2\n2 2\n255\n0 0 0 0'))).toThrow(TesseractRunnerDeclinedError);
    expect(() => parseNetpbmImage(Buffer.from('P5\n2 2\n65535\n12345678'))).toThrow(TesseractRunnerDeclinedError);
    expect(() => parseNetpbmImage(Buffer.from('P5\n0 2\n255\n'))).toThrow(TesseractRunnerDeclinedError);
    expect(() => parseNetpbmImage(Buffer.from(`P5\n${TESSERACT_RUNNER_MAX_IMAGE_DIM + 1} 1\n255\n`))).toThrow(
      TesseractRunnerDeclinedError
    );
    expect(() => parseNetpbmImage(Buffer.from('P5\n10000 5001\n255\n'))).toThrow(TesseractRunnerDeclinedError);
    expect(() => parseNetpbmImage(Buffer.from('P5\n4 4\n255\nshort'))).toThrow(TesseractRunnerDeclinedError);
    expect(() => parseNetpbmImage(Buffer.concat([Buffer.from('P5\n2 2\n255\n'), Buffer.alloc(5)]))).toThrow(
      TesseractRunnerDeclinedError
    );
  });

  it('validates recognize and OSD frame encoders at boundaries', () => {
    const validPixels = { width: 4, height: 2, pixelFormat: 1 as const, stride: 4, pixels: Buffer.alloc(8) };
    const encoded = encodeRecognizeFrame(7, {
      timeoutMs: 1000,
      psm: 3,
      oem: 1,
      dpi: 300,
      tessdataDir: '/usr/share/tessdata',
      lang: 'eng',
      image: validPixels,
    });
    const flat = Buffer.concat(encoded);
    expect(flat.readUInt32BE(0)).toBe(flat.length - 4);
    expect(flat.readUInt8(4)).toBe(1);
    expect(flat.readUInt32BE(5)).toBe(7);

    expect(() =>
      encodeRecognizeFrame(1, {
        timeoutMs: 1000,
        psm: 14,
        oem: 1,
        dpi: 0,
        tessdataDir: '/usr/share/tessdata',
        lang: 'eng',
        image: validPixels,
      })
    ).toThrow(TesseractRunnerDeclinedError);

    expect(() =>
      encodeRecognizeFrame(1, {
        timeoutMs: 1000,
        psm: 3,
        oem: 1,
        dpi: 0,
        tessdataDir: 'relative/path',
        lang: 'eng',
        image: validPixels,
      })
    ).toThrow(TesseractRunnerDeclinedError);

    expect(() =>
      encodeOsdFrame(2, {
        timeoutMs: 1000,
        tessdataDir: '/bad\0path',
        image: validPixels,
      })
    ).toThrow(TesseractRunnerDeclinedError);
  });

  it('parses chunked big-endian reply frames byte-by-byte and rejects impossible lengths', () => {
    const reader = new TesseractReplyReader();
    const f1 = packFrame(10, 0, Buffer.from('hello'));
    const f2 = packFrame(11, 42, Buffer.from('world!'));
    const combined = Buffer.concat([f1, f2]);
    const out: Array<{ type: number; id: number; body: Buffer }> = [];
    for (let i = 0; i < combined.length; i++) {
      out.push(...reader.push(combined.subarray(i, i + 1)));
    }
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ type: 10, id: 0, body: Buffer.from('hello') });
    expect(out[1]).toEqual({ type: 11, id: 42, body: Buffer.from('world!') });

    expect(() => new TesseractReplyReader().push(u32be(4))).toThrow(/invalid frame length/);
    expect(() => new TesseractReplyReader().push(u32be(0xffff_ffff))).toThrow(/invalid frame length/);
  });

  it('respects TESSERACT_RUNNER=off', async () => {
    process.env[TESSERACT_RUNNER_ENV] = 'off';
    if (runnerBin) process.env[TESSERACT_RUNNER_PATH_ENV] = runnerBin;
    expect(isTesseractRunnerAvailable()).toBe(false);
    expect(await startTesseractRunner()).toBe(false);
  });

  it('keeps MAX_CACHED_SESSIONS at 3 in both C runner and TypeScript host affinity tracker', () => {
    expect(TESSERACT_RUNNER_MAX_CACHED_SESSIONS).toBe(3);
    const cSource = fs.readFileSync(path.join(process.cwd(), 'native', 'tesseract-runner', 'tesseract-runner.c'), 'utf8');
    expect(cSource).toContain('#define MAX_CACHED_SESSIONS 3');
  });
});

describe.skipIf(realTesseractMissing)('tesseract-runner native binary CLI, protocol refusal, and libtesseract parity', () => {
  const libArgs = tesseractLib ? ['--lib', tesseractLib] : [];

  it('supports --check, --self-test, and rejects unknown flags, bad libs, and invalid --tessdata-dir', () => {
    const check = spawnSync(runnerBin, ['--check', ...libArgs], { encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);
    const cliVer = execFileSync(tesseractCli!, ['--version'], { encoding: 'utf8' }).split('\n')[0];
    expect(cliVer).toContain(check.stdout.trim());

    const selfTest = spawnSync(runnerBin, ['--self-test', ...libArgs], { encoding: 'utf8' });
    expect(selfTest.status, selfTest.stderr).toBe(0);
    expect(selfTest.stdout.trim()).toBe('self-test ok');

    const badFlag = spawnSync(runnerBin, ['--no-such-flag'], { encoding: 'utf8' });
    expect(badFlag.status).toBe(2);

    const badLib = spawnSync(runnerBin, ['--check', '--lib', '/nonexistent/libtesseract.so.99'], { encoding: 'utf8' });
    expect(badLib.status).toBe(3);

    const relDir = spawnSync(runnerBin, ['--tessdata-dir', 'relative/dir'], { encoding: 'utf8' });
    expect(relDir.status).toBe(2);

    const tooManyDirs = spawnSync(
      runnerBin,
      ['--tessdata-dir', '/a', '--tessdata-dir', '/b', '--tessdata-dir', '/c', '--tessdata-dir', '/d', '--tessdata-dir', '/e'],
      { encoding: 'utf8' }
    );
    expect(tooManyDirs.status).toBe(2);

    if (process.platform === 'darwin') {
      const macRequire = spawnSync(runnerBin, ['--require', ...libArgs], { encoding: 'utf8' });
      expect(macRequire.status).toBe(125);
    }
  });

  it('enforces protocol refusals and keeps the worker alive across rejected frames', async () => {
    // 1. Frame length < 5 exits with status 2
    const shortLen = await runRawFrames(libArgs, [u32be(4)]);
    expect(shortLen.exitCode).toBe(2);

    // 2. Multiple malformed/rejected frames followed by a valid frame on the same connection
    const badFrames: Buffer[] = [
      packFrame(99, 10, Buffer.from('abc')), // unknown frame type
      packFrame(1, 11, buildRawRecognizeBody({ width: 0 })), // width == 0
      packFrame(1, 12, buildRawRecognizeBody({ height: 0 })), // height == 0
      packFrame(1, 13, buildRawRecognizeBody({ width: 32769, height: 1, stride: 32769, pixelBytes: 0, pixels: Buffer.alloc(0) })),
      packFrame(1, 14, buildRawRecognizeBody({ width: 10000, height: 5001, stride: 10000, pixelBytes: 0, pixels: Buffer.alloc(0) })),
      packFrame(1, 15, buildRawRecognizeBody({ stride: 8, pixelBytes: 31, pixels: Buffer.alloc(31) })), // stride*h != pixelBytes
      packFrame(1, 16, buildRawRecognizeBody({ pixelFormat: 2 })), // invalid pixel_format
      packFrame(1, 17, buildRawRecognizeBody({ psm: 14 })), // invalid psm
      packFrame(1, 18, buildRawRecognizeBody({ oem: 4 })), // invalid oem
      packFrame(1, 19, buildRawRecognizeBody({ dpi: 10001 })), // dpi > MAX_DPI
      packFrame(1, 20, buildRawRecognizeBody({ flags: 3 })), // both hocr and alto
      packFrame(1, 26, buildRawRecognizeBody({ flags: 5 })), // both hocr and binary metrics
      packFrame(1, 27, buildRawRecognizeBody({ flags: 8 })), // unknown flag bit
      packFrame(1, 21, buildRawRecognizeBody({ tessdataDir: 'relative/path' })), // non-absolute
      packFrame(1, 22, buildRawRecognizeBody({ lang: '../eng' })), // traversal lang
      packFrame(1, 23, buildRawRecognizeBody({ trailing: Buffer.from([0x42]) })), // trailing garbage
      packFrame(1, 24, buildRawRecognizeBody({ lang: 'nonexistent_lang_xyz' })), // init failure -> KIND_INIT_FAILED
      packFrame(1, 25, buildRawRecognizeBody({ lang: 'eng' })), // valid tiny blank image -> KIND_OK
      packFrame(1, 28, buildRawRecognizeBody({ lang: 'eng', flags: 4 })), // valid FLAG_METRICS -> KIND_OK
    ];

    const res = await runRawFrames(libArgs, badFrames);
    expect(res.exitCode, res.stderr).toBe(0);
    // replies[0] is FRAME_READY
    expect(res.replies[0].type).toBe(10);
    const byId = new Map(res.replies.slice(1).map((r) => [r.id, r]));
    for (const id of [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 26, 27]) {
      const reply = byId.get(id);
      expect(reply, `missing reply for id=${id}`).toBeDefined();
      expect(reply!.body.readUInt32BE(0), `expected KIND_REJECTED for id=${id}`).toBe(KIND_REJECTED);
    }
    expect(byId.get(24)!.body.readUInt32BE(0)).toBe(KIND_INIT_FAILED);
    expect(byId.get(25)!.body.readUInt32BE(0)).toBe(KIND_OK);
    const metricsReply = byId.get(28)!;
    expect(metricsReply.body.readUInt32BE(0)).toBe(KIND_OK);
    const mUtf8 = metricsReply.body.readUInt32BE(8);
    const mTsv = metricsReply.body.readUInt32BE(12);
    const mMarkup = metricsReply.body.readUInt32BE(16);
    const mBytes = metricsReply.body.subarray(24 + mUtf8 + mTsv, 24 + mUtf8 + mTsv + mMarkup);
    expect(mBytes.subarray(0, 4).toString('ascii')).toBe('LM01');
  });

  it('rejects oversized frame > MAX_FRAME_BYTES without allocating it and exits cleanly on --max-jobs', async () => {
    const oversizedHeader = Buffer.alloc(9);
    oversizedHeader.writeUInt32BE(TESSERACT_RUNNER_MAX_FRAME_BYTES + 1, 0);
    oversizedHeader.writeUInt8(1, 4);
    oversizedHeader.writeUInt32BE(77, 5);

    const overRes = await runRawFrames(libArgs, [oversizedHeader, Buffer.from('tail')]);
    expect(overRes.replies.length).toBeGreaterThanOrEqual(2);
    expect(overRes.replies[1].id).toBe(77);
    expect(overRes.replies[1].body.readUInt32BE(0)).toBe(KIND_REJECTED);

    // --max-jobs 1 stops cleanly after 1 valid job even if another frame follows
    const maxJobsRes = await runRawFrames([...libArgs, '--max-jobs', '1'], [
      packFrame(1, 1, buildRawRecognizeBody({ lang: 'eng' })),
      packFrame(1, 2, buildRawRecognizeBody({ lang: 'eng' })),
    ]);
    expect(maxJobsRes.exitCode).toBe(0);
    expect(maxJobsRes.replies.filter((r) => r.type === 11)).toHaveLength(1);
    expect(maxJobsRes.replies[1].id).toBe(1);
  });

  it('matches tesseract CLI on bench/corpus/scan.png for P5 gray8, P4 1-bit PBM (including odd width), P6 RGB, and hOCR/ALTO markup', async () => {
    process.env[TESSERACT_RUNNER_PATH_ENV] = runnerBin;
    if (tesseractLib) process.env[TESSERACT_RUNNER_LIB_ENV] = tesseractLib;

    expect(await startTesseractRunner({ tessdataDir })).toBe(true);
    expect(isTesseractRunnerAvailable()).toBe(true);
    expect(tesseractRunnerState().readyWorkers).toBeGreaterThanOrEqual(1);

    const scanPath = path.join(process.cwd(), 'bench/corpus/scan.png');
    const scanPng = fs.readFileSync(scanPath);

    // 1. P5 grayscale parity vs CLI
    const { data: gray, info: grayInfo } = await sharp(scanPng).grayscale().raw().toBuffer({ resolveWithObject: true });
    const pgm = encodePgm(gray, grayInfo.width, grayInfo.height);
    const [cliGray, runnerGray] = await Promise.all([
      recognizeWithCli({ cliPath: tesseractCli!, tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pgm }),
      recognizeWithTesseractRunner({ tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pgm }),
    ]);
    expect(runnerGray.text).toBe(cliGray.text);
    expect(runnerGray.wordCount).toBe(cliGray.wordCount);
    expect(runnerGray.wordCount).toBeGreaterThan(20);
    expect(runnerGray.lines).toEqual(cliGray.lines);
    expect(runnerGray.confidence).toBeCloseTo(cliGray.confidence ?? 0, 4);

    // 2. P4 1-bit PBM parity vs CLI (crop width to odd non-multiple of 8 to test padding bits & polarity inversion!)
    const oddWidth = grayInfo.width - 3; // 840 - 3 = 837 (837 % 8 === 5)
    const { data: binGray, info: binInfo } = await sharp(scanPng)
      .extract({ left: 0, top: 0, width: oddWidth, height: grayInfo.height })
      .grayscale()
      .threshold(160)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pbm = encodePbm(binGray, binInfo.width, binInfo.height);
    const [cliPbm, runnerPbm] = await Promise.all([
      recognizeWithCli({ cliPath: tesseractCli!, tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pbm }),
      recognizeWithTesseractRunner({ tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pbm }),
    ]);
    expect(runnerPbm.text).toBe(cliPbm.text);
    expect(runnerPbm.wordCount).toBe(cliPbm.wordCount);
    expect(runnerPbm.wordCount).toBeGreaterThan(20);

    // 3. P6 RGB parity vs CLI
    const { data: rgb, info: rgbInfo } = await sharp(scanPng)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const ppm = encodePpm(rgb, rgbInfo.width, rgbInfo.height);
    const [cliRgb, runnerRgb] = await Promise.all([
      recognizeWithCli({ cliPath: tesseractCli!, tessdataDir: tessdataDir!, tesseractLang: 'eng', image: ppm }),
      recognizeWithTesseractRunner({ tessdataDir: tessdataDir!, tesseractLang: 'eng', image: ppm }),
    ]);
    expect(runnerRgb.text).toBe(cliRgb.text);
    expect(runnerRgb.wordCount).toBe(cliRgb.wordCount);

    // 4. hOCR and ALTO engine markup
    const hocrRes = await recognizeWithTesseractRunner({
      tessdataDir: tessdataDir!,
      tesseractLang: 'eng',
      image: pgm,
      engineMarkup: 'hocr',
    });
    expect(hocrRes.engineMarkup?.format).toBe('hocr');
    expect(hocrRes.engineMarkup?.content).toContain('ocr_page');
    expect(hocrRes.engineMarkup?.content).toContain('ocrx_word');

    // 4b. Default FLAG_METRICS binary line metrics parity against FLAG_HOCR on bench/corpus/scan.png
    expect(runnerGray.engineMarkup).toBeUndefined();
    expect(runnerGray.lineBlocks?.length).toBe(hocrRes.lineBlocks?.length);
    for (let i = 0; i < (hocrRes.lineBlocks?.length ?? 0); i++) {
      const a = runnerGray.lineBlocks![i];
      const b = hocrRes.lineBlocks![i];
      expect(a.text).toBe(b.text);
      expect(a.bbox).toEqual(b.bbox);
      if (b.baseline) {
        expect(a.baseline).toBeDefined();
        expect(Math.abs(a.baseline!.y0 - b.baseline.y0)).toBeLessThanOrEqual(2);
        expect(Math.abs(a.baseline!.y1 - b.baseline.y1)).toBeLessThanOrEqual(2);
      }
      if (b.rowHeight !== undefined) {
        expect(a.rowHeight).toBeDefined();
        expect(Math.abs(a.rowHeight! - b.rowHeight)).toBeLessThan(0.05);
      }
      if (b.ascenders !== undefined) {
        expect(a.ascenders).toBeDefined();
        expect(Math.abs(a.ascenders! - b.ascenders)).toBeLessThan(0.05);
      }
      if (b.descenders !== undefined) {
        expect(a.descenders).toBeDefined();
        expect(Math.abs(a.descenders! - b.descenders)).toBeLessThan(0.05);
      }
    }

    // Fail-closed malformed binary metrics rejection
    expect(parseBinaryLineMetrics(Buffer.from('NOPE'))).toEqual([]);
    expect(parseBinaryLineMetrics(Buffer.concat([Buffer.from('LM01'), u32be(1)]))).toEqual([]);
    expect(parseBinaryLineMetrics(Buffer.concat([Buffer.from('LM01'), u32be(999_999)]))).toEqual([]);

    const altoRes = await recognizeWithTesseractRunner({
      tessdataDir: tessdataDir!,
      tesseractLang: 'eng',
      image: pgm,
      engineMarkup: 'alto',
    });
    expect(altoRes.engineMarkup?.format).toBe('alto');
    expect(altoRes.engineMarkup?.content).toContain('<Page');
    expect(altoRes.engineMarkup?.content).toContain('<String');
  }, 60_000);

  it.skipIf(osdDataMissing)('matches tesseract CLI on OSD orientation and handles blank images cleanly', async () => {
    process.env[TESSERACT_RUNNER_PATH_ENV] = runnerBin;
    if (tesseractLib) process.env[TESSERACT_RUNNER_LIB_ENV] = tesseractLib;

    // Synthesize a crisp 800x600 multi-line Latin text image rotated 180 degrees for unambiguous OSD
    const lines = Array.from({ length: 12 }, (_, i) =>
      `<text x="40" y="${60 + i * 42}" font-family="DejaVu Sans, Helvetica, Arial, sans-serif" font-size="28" fill="#000">The quick brown fox jumps over the lazy dog line ${i + 1}.</text>`
    ).join('');
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="600"><rect width="100%" height="100%" fill="#fff"/>${lines}</svg>`
    );
    const { data: rot180, info: rotInfo } = await sharp(svg)
      .rotate(180)
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pgm180 = encodePgm(rot180, rotInfo.width, rotInfo.height);

    const [cliRaw, runnerOsd] = await Promise.all([
      runOsdWithCli({ cliPath: tesseractCli!, tessdataDir: tessdataDir!, image: pgm180 }),
      runOsdWithTesseractRunner({ tessdataDir: tessdataDir!, image: pgm180 }),
    ]);
    expect(cliRaw).not.toBeNull();
    const cliOsd = parseOsdOutput(cliRaw!);
    expect(runnerOsd).not.toBeNull();
    expect(runnerOsd!.rotateDegrees).toBe(cliOsd.rotateDegrees);
    expect(runnerOsd!.script).toBe(cliOsd.script);
    expect(runnerOsd!.rotateDegrees).toBe(180);

    // Repeat OSD 3 more times on the SAME persistent worker session to verify script_name is never freed/corrupted
    for (let repeat = 0; repeat < 3; repeat++) {
      const again = await runOsdWithTesseractRunner({ tessdataDir: tessdataDir!, image: pgm180 });
      expect(again).not.toBeNull();
      expect(again!.rotateDegrees).toBe(180);
      expect(again!.script).toBe('Latin');
    }

    // Blank image -> returns null (KIND_TOO_FEW_CHARS)
    const blankPgm = encodePgm(new Uint8Array(200 * 200).fill(255), 200, 200);
    expect(await runOsdWithTesseractRunner({ tessdataDir: tessdataDir!, image: blankPgm })).toBeNull();
  }, 60_000);

  it('recycles workers after TESSERACT_RUNNER_MAX_JOBS, supports parallel jobs, and surfaces missing language errors', async () => {
    process.env[TESSERACT_RUNNER_PATH_ENV] = runnerBin;
    if (tesseractLib) process.env[TESSERACT_RUNNER_LIB_ENV] = tesseractLib;
    process.env[TESSERACT_RUNNER_MAX_JOBS_ENV] = '2';

    const scanPng = fs.readFileSync(path.join(process.cwd(), 'bench/corpus/scan.png'));
    const { data: gray, info } = await sharp(scanPng).grayscale().raw().toBuffer({ resolveWithObject: true });
    const pgm = encodePgm(gray, info.width, info.height);

    // Run 3 parallel/sequential jobs across max-jobs=2 recycle boundary
    const [r1, r2, r3] = await Promise.all([
      recognizeWithTesseractRunner({ tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pgm }),
      recognizeWithTesseractRunner({ tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pgm }),
      recognizeWithTesseractRunner({ tessdataDir: tessdataDir!, tesseractLang: 'eng', image: pgm }),
    ]);
    expect(r1.text).toBe(r2.text);
    expect(r2.text).toBe(r3.text);
    expect(r1.lineBlocks?.[0]?.baseline).toBeDefined();
    expect(r1.lineBlocks?.[0]?.rowHeight).toBeGreaterThan(0);
    expect(tesseractRunnerState().ran).toBeGreaterThanOrEqual(3);

    // Missing traineddata -> OcrEngineUnavailableError (KIND_INIT_FAILED)
    await expect(
      recognizeWithTesseractRunner({
        tessdataDir: tessdataDir!,
        tesseractLang: 'nonexistent_lang_xyz',
        image: pgm,
      })
    ).rejects.toBeInstanceOf(OcrEngineUnavailableError);

    // Pre-aborted signal fails cleanly
    const controller = new AbortController();
    controller.abort(new Error('cancelled-by-test'));
    await expect(
      recognizeWithTesseractRunner({
        tessdataDir: tessdataDir!,
        tesseractLang: 'eng',
        image: pgm,
        signal: controller.signal,
      })
    ).rejects.toThrow('cancelled-by-test');

    stopTesseractRunner();
    expect(tesseractRunnerState().workers).toBe(0);
  }, 60_000);

  it('bounds native runner pool concurrency to tesseractRunnerPoolSize() under oversubscribed parallel jobs', async () => {
    process.env[TESSERACT_RUNNER_PATH_ENV] = runnerBin;
    if (tesseractLib) process.env[TESSERACT_RUNNER_LIB_ENV] = tesseractLib;

    const scanPng = fs.readFileSync(path.join(process.cwd(), 'bench/corpus/scan.png'));
    const { data: gray, info } = await sharp(scanPng).grayscale().raw().toBuffer({ resolveWithObject: true });
    const pgm = encodePgm(gray, info.width, info.height);

    const expectedPoolSize = tesseractRunnerPoolSize();
    expect(expectedPoolSize).toBeGreaterThanOrEqual(1);
    expect(expectedPoolSize).toBeLessThanOrEqual(TESSERACT_RUNNER_MAX_WORKERS);

    // Oversubscribe the pool with more concurrent jobs than maxWorkers so Semaphore queuing is exercised.
    const totalJobs = expectedPoolSize + 2;
    let peakWorkers = 0;
    const results = await Promise.all(
      Array.from({ length: totalJobs }, async () => {
        const res = await recognizeWithTesseractRunner({
          tessdataDir: tessdataDir!,
          tesseractLang: 'eng',
          image: pgm,
        });
        peakWorkers = Math.max(peakWorkers, tesseractRunnerState().workers);
        return res;
      })
    );

    const state = tesseractRunnerState();
    expect(state.maxWorkers).toBe(expectedPoolSize);
    expect(state.workers).toBeLessThanOrEqual(expectedPoolSize);
    expect(peakWorkers).toBeGreaterThanOrEqual(1);
    expect(peakWorkers).toBeLessThanOrEqual(expectedPoolSize);
    expect(state.ran).toBeGreaterThanOrEqual(totalJobs);
    for (const res of results) {
      expect(res.text).toBe(results[0].text);
      expect(res.wordCount).toBeGreaterThan(20);
    }

    stopTesseractRunner();
    expect(tesseractRunnerState().workers).toBe(0);
  }, 60_000);

  it.skipIf(namespacesMissing)('enforces Linux namespace + Landlock read-only confinement with --confine --require', async () => {
    const confinedSelf = spawnSync(
      runnerBin,
      ['--self-test', '--confine', '--require', '--tessdata-dir', tessdataDir!, ...libArgs],
      { encoding: 'utf8' }
    );
    expect(confinedSelf.status, confinedSelf.stderr).toBe(0);
    expect(confinedSelf.stdout.trim()).toBe('self-test ok');

    // A confined worker given ONLY an empty temp tessdata dir cannot read tessdata from a sibling temp dir
    const allowedDir = fs.mkdtempSync(path.join(scratchDir, 'allowed-'));
    const blockedDir = fs.mkdtempSync(path.join(scratchDir, 'blocked-'));
    fs.copyFileSync(path.join(tessdataDir!, 'eng.traineddata'), path.join(blockedDir, 'eng.traineddata'));
    const confinedRes = await runRawFrames(
      ['--confine', '--require', '--tessdata-dir', allowedDir, ...libArgs],
      [packFrame(1, 1, buildRawRecognizeBody({ tessdataDir: blockedDir, lang: 'eng' }))]
    );
    expect(confinedRes.exitCode, confinedRes.stderr).toBe(0);
    // Landlock blocks reading blockedDir/eng.traineddata -> KIND_INIT_FAILED (6)
    expect(confinedRes.replies[1].body.readUInt32BE(0)).toBe(KIND_INIT_FAILED);
  });
});
