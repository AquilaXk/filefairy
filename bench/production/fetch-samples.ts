/**
 * Sample audit, deep-sample fetcher/generator, and canonical corpus prefetcher for the production probe.
 *
 *   npx tsx bench/production/fetch-samples.ts --audit [--strict] [--mode weekly|daily] [--cache DIR] [--json]
 *   npx tsx bench/production/fetch-samples.ts --deep-only [--cache DIR]
 *   npx tsx bench/production/fetch-samples.ts --all [--mode weekly|daily] [--concurrency N] [--cache DIR]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { getAllFormats } from '../../src/lib/registry';
import { ensureSample, readRemoteManifest } from '../corpora';
import { ensureCached, findCached, mapLimit, testSampleCacheDirectory } from '../realworld/fetch';
import { fetchBytes } from '../realworld/http';
import { readManifest } from '../realworld/manifest';
import { readKnownRefusals } from '../realworld/report';
import { type ProbeMode } from './config';
import {
  corpusCandidates,
  deepSamplePath,
  deepSamplesCacheDir,
  defaultExtraRemoteCacheDirs,
  findCachedRemoteSample,
  findDeepSample,
  fixtureCandidates,
  indexCandidates,
  isAnimatedWebp,
  rawFixtureCandidates,
  readDeepSamplesManifest,
  remoteManifestCandidates,
  type DeepGeneratedSample,
  type DeepInternetSample,
  type DeepSamplesManifest,
  type SampleCandidate,
} from './samples';

const MAX_DEEP_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const EXIT_OK = 0;
const EXIT_FAIL = 1;

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function execCli(cmd: string, args: readonly string[], cwd?: string): string {
  return execFileSync(cmd, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryExecCli(cmd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execCli(cmd, args);
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const err = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout = typeof err.stdout === 'string' ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : (err.message ?? String(error));
    return { ok: false, stdout, stderr };
  }
}

// ---- PNG builder (CRC-32) for deterministic spoof & pixel-bomb fixtures ---------------------------------------------

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function buildPng(width: number, height: number, bitDepth: number, colorType: number, compressedIdat: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressedIdat), pngChunk('IEND', Buffer.alloc(0))]);
}

function buildValid1x1Png(): Buffer {
  const scanline = Buffer.from([0, 0x20, 0x60, 0xc0]);
  return buildPng(1, 1, 8, 2, zlib.deflateSync(scanline));
}

function buildPixelBombPng(width: number, height: number): Buffer {
  // Minimal valid zlib stream inside IDAT paired with a valid-CRC IHDR declaring huge dimensions.
  const compressed = zlib.deflateSync(Buffer.alloc(64));
  return buildPng(width, height, 1, 0, compressed);
}

// ---- Deterministic generated deep sample builders --------------------------------------------------------------------

async function writeTextPagesPdf(outPath: string, pages: readonly string[][]): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([612, 792]);
    let y = 720;
    for (const line of lines) {
      page.drawText(line, { x: 72, y, size: 14, font, color: rgb(0.1, 0.1, 0.1) });
      y -= 28;
    }
  }
  const bytes = Buffer.from(await doc.save());
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, bytes);
}

async function generateEncryptedPdf(entry: DeepGeneratedSample, outPath: string): Promise<void> {
  const userPw = String(entry.params?.userPassword ?? 'FileFairyTest2026!');
  const ownerPw = String(entry.params?.ownerPassword ?? 'FileFairyOwner2026!');
  const bits = String(entry.params?.encryptionBits ?? 256);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-deep-pdf-'));
  try {
    const plain = path.join(tmpDir, 'plain.pdf');
    await writeTextPagesPdf(plain, [
      ['FileFairy Production Probe — Encrypted PDF Fixture', 'UNLOCK_VERIFIED_TOKEN_2026', 'This document requires a non-empty user password to open.'],
    ]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const partial = `${outPath}.${process.pid}.part`;
    execCli('qpdf', ['--encrypt', userPw, ownerPw, bits, '--', plain, partial]);
    fs.renameSync(partial, outPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function prepareArchivePayloadDir(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-deep-arc-'));
  fs.writeFileSync(path.join(tmpDir, 'readme.txt'), 'FileFairy encrypted archive fixture\nARCHIVE_UNLOCK_OK_2026\n', 'utf8');
  fs.mkdirSync(path.join(tmpDir, 'notes'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'notes', 'data.json'),
    `${JSON.stringify({ fixture: 'encrypted-archive', marker: 'ARCHIVE_JSON_OK_2026', count: 2 }, null, 2)}\n`,
    'utf8'
  );
  return tmpDir;
}

function generateEncryptedZip(entry: DeepGeneratedSample, outPath: string): void {
  const password = String(entry.params?.password ?? 'FileFairyZip2026!');
  const tmpDir = prepareArchivePayloadDir();
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const partial = `${outPath}.${process.pid}.part.zip`;
    if (fs.existsSync(partial)) fs.unlinkSync(partial);
    execCli('zip', ['-q', '-P', password, '-r', partial, 'readme.txt', 'notes/data.json'], tmpDir);
    fs.renameSync(partial, outPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function generateEncrypted7z(entry: DeepGeneratedSample, outPath: string): void {
  const password = String(entry.params?.password ?? 'FileFairyZip2026!');
  const tmpDir = prepareArchivePayloadDir();
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const partial = `${outPath}.${process.pid}.part.7z`;
    if (fs.existsSync(partial)) fs.unlinkSync(partial);
    execCli('7z', ['a', '-t7z', `-p${password}`, '-bd', '-y', partial, 'readme.txt', 'notes/data.json'], tmpDir);
    fs.renameSync(partial, outPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function generateDeepSample(entry: DeepGeneratedSample, outPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  switch (entry.generator) {
    case 'encrypted-pdf':
      await generateEncryptedPdf(entry, outPath);
      return;
    case 'encrypted-zip':
      generateEncryptedZip(entry, outPath);
      return;
    case 'encrypted-7z':
      generateEncrypted7z(entry, outPath);
      return;
    case 'redact-target-pdf': {
      const token = String(entry.params?.token ?? 'CONFIDENTIAL-QA-TOKEN-9941');
      const email = String(entry.params?.email ?? 'qa.secret@example.test');
      await writeTextPagesPdf(outPath, [
        ['Page 1 — Redaction Probe Document', `Sensitive Token: ${token}`, `Contact Email: ${email}`, 'Public footer text remains visible on page 1.'],
        ['Page 2 — Redaction Probe Document', `Repeated Reference: ${token}`, `Secondary Contact: ${email}`, 'Public summary text remains visible on page 2.'],
        ['Page 3 — Redaction Probe Document', `Audit Identifier: ${token}`, `Escalation Email: ${email}`, 'Public closing note remains visible on page 3.'],
      ]);
      return;
    }
    case 'multipage-3p-pdf': {
      const p1 = String(entry.params?.page1 ?? 'PAGE_ONE_ALPHA');
      const p2 = String(entry.params?.page2 ?? 'PAGE_TWO_BETA');
      const p3 = String(entry.params?.page3 ?? 'PAGE_THREE_GAMMA');
      await writeTextPagesPdf(outPath, [
        ['FileFairy Multi-Page Fixture — Page 1', p1, 'First page body content for PDF operations verification.'],
        ['FileFairy Multi-Page Fixture — Page 2', p2, 'Second page body content for PDF operations verification.'],
        ['FileFairy Multi-Page Fixture — Page 3', p3, 'Third page body content for PDF operations verification.'],
      ]);
      return;
    }
    case 'empty-file':
      fs.writeFileSync(outPath, Buffer.alloc(0));
      return;
    case 'spoof-png-as-pdf':
      fs.writeFileSync(outPath, buildValid1x1Png());
      return;
    case 'spoof-html-as-png':
      fs.writeFileSync(outPath, '<!DOCTYPE html><html><head><title>Spoof Fixture</title></head><body><h1>Not a PNG</h1></body></html>\n', 'utf8');
      return;
    case 'pixel-bomb-png': {
      const width = Number(entry.params?.width ?? 50_000);
      const height = Number(entry.params?.height ?? 50_000);
      fs.writeFileSync(outPath, buildPixelBombPng(width, height));
      return;
    }
    default:
      throw new Error(`Unknown deep sample generator: ${entry.generator}`);
  }
}

// ---- Independent CLI validators for every deep sample ----------------------------------------------------------------

interface DeepVerifyResult {
  id: string;
  scenario: string;
  kind: 'internet' | 'generated';
  bytes: number;
  ok: boolean;
  detail: string;
}

function verifyInternetSampleCli(entry: DeepInternetSample, filePath: string): { ok: boolean; detail: string } {
  switch (entry.scenario) {
    case 'exif-jpeg': {
      const res = tryExecCli('exiftool', ['-Make', '-Model', '-Orientation', '-GPSLatitude', '-GPSLongitude', filePath]);
      if (!res.ok) return { ok: false, detail: `exiftool failed: ${res.stderr.trim()}` };
      const hasOrientation = /Orientation\s*:/i.test(res.stdout);
      const hasGps = /GPS Latitude\s*:/i.test(res.stdout) && /GPS Longitude\s*:/i.test(res.stdout);
      return hasOrientation && hasGps
        ? { ok: true, detail: 'exiftool verified EXIF + Orientation + GPS' }
        : { ok: false, detail: `missing EXIF/GPS/Orientation tags: ${res.stdout.trim()}` };
    }
    case 'animated-gif': {
      const res = tryExecCli('identify', [filePath]);
      if (!res.ok) return { ok: false, detail: `identify failed: ${res.stderr.trim()}` };
      const frames = res.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
      return frames > 1
        ? { ok: true, detail: `identify verified ${frames} GIF frames` }
        : { ok: false, detail: `expected >1 GIF frames, found ${frames}` };
    }
    case 'animated-webp': {
      if (!isAnimatedWebp(filePath)) return { ok: false, detail: 'RIFF container lacks VP8X animation flag / ANIM chunk' };
      const res = tryExecCli('webpinfo', [filePath]);
      if (!res.ok) return { ok: false, detail: `webpinfo failed: ${res.stderr.trim()}` };
      const anmfCount = (res.stdout.match(/Chunk ANMF/g) ?? []).length;
      return anmfCount > 1
        ? { ok: true, detail: `webpinfo verified VP8X Animation + ${anmfCount} ANMF frames` }
        : { ok: false, detail: `expected >1 ANMF chunks, found ${anmfCount}` };
    }
    case 'alac-m4a': {
      const res = tryExecCli('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'csv=p=0', filePath]);
      if (!res.ok) return { ok: false, detail: `ffprobe failed: ${res.stderr.trim()}` };
      const line = res.stdout.trim().split(/\r?\n/)[0] ?? '';
      return line.startsWith('alac,')
        ? { ok: true, detail: `ffprobe verified ALAC audio (${line})` }
        : { ok: false, detail: `expected alac codec, got "${line}"` };
    }
    case 'ultrahdr-jpg': {
      const res = tryExecCli('exiftool', ['-G1', '-XMP-hdrgm:all', '-XMP-GContainer:all', '-MPF:NumberOfImages', filePath]);
      if (!res.ok) return { ok: false, detail: `exiftool failed: ${res.stderr.trim()}` };
      const hasGainMap = /GainMap/i.test(res.stdout) && /Number Of Images\s*:\s*2/i.test(res.stdout);
      return hasGainMap
        ? { ok: true, detail: 'exiftool verified UltraHDR hdrgm + GainMap + MPF 2 images' }
        : { ok: false, detail: `missing UltraHDR metadata: ${res.stdout.trim()}` };
    }
    case 'pdfa-2b':
    case 'pdfa-3b': {
      const expectedPart = entry.scenario === 'pdfa-2b' ? '2' : '3';
      const info = tryExecCli('pdfinfo', [filePath]);
      if (!info.ok) return { ok: false, detail: `pdfinfo failed: ${info.stderr.trim()}` };
      const xmp = tryExecCli('exiftool', ['-XMP-pdfaid:Part', '-XMP-pdfaid:Conformance', filePath]);
      if (!xmp.ok) return { ok: false, detail: `exiftool failed: ${xmp.stderr.trim()}` };
      const partOk = new RegExp(`Part\\s*:\\s*${expectedPart}\\b`).test(xmp.stdout);
      const confOk = /Conformance\s*:\s*B\b/i.test(xmp.stdout);
      const check = tryExecCli('qpdf', ['--check', filePath]);
      if (!check.ok) return { ok: false, detail: `qpdf --check failed: ${check.stderr.trim()}` };
      return partOk && confOk
        ? { ok: true, detail: `pdfinfo + exiftool + qpdf verified PDF/A-${expectedPart}b` }
        : { ok: false, detail: `expected PDF/A-${expectedPart}b, got: ${xmp.stdout.trim()}` };
    }
    case 'ocr-en-scan': {
      const idRes = tryExecCli('identify', [filePath]);
      if (!idRes.ok) return { ok: false, detail: `identify failed: ${idRes.stderr.trim()}` };
      const tess = tryExecCli('tesseract', [filePath, 'stdout', '-l', 'eng']);
      if (!tess.ok) return { ok: false, detail: `tesseract failed: ${tess.stderr.trim()}` };
      const hasText = /12 point text/i.test(tess.stdout) && /quick brown/i.test(tess.stdout);
      return hasText
        ? { ok: true, detail: 'identify + tesseract(-l eng) verified English OCR scan' }
        : { ok: false, detail: `unexpected OCR output: ${tess.stdout.slice(0, 120)}` };
    }
    case 'ocr-ko-scan': {
      const idRes = tryExecCli('identify', [filePath]);
      if (!idRes.ok) return { ok: false, detail: `identify failed: ${idRes.stderr.trim()}` };
      const hasPng = /PNG\s+629x420/.test(idRes.stdout);
      return hasPng
        ? { ok: true, detail: 'identify verified 629x420 PNG Korean signage scan' }
        : { ok: false, detail: `unexpected identify output: ${idRes.stdout.trim()}` };
    }
    case 'multitrack-video': {
      const res = tryExecCli('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', filePath]);
      if (!res.ok) return { ok: false, detail: `ffprobe failed: ${res.stderr.trim()}` };
      const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
      const hasV = lines.some((l) => l.includes('video'));
      const hasA = lines.some((l) => l.includes('audio'));
      const hasS = lines.some((l) => l.includes('subtitle'));
      return hasV && hasA && hasS
        ? { ok: true, detail: `ffprobe verified ${lines.length} streams (${lines.join('; ')})` }
        : { ok: false, detail: `expected video+audio+subtitle, got: ${lines.join('; ')}` };
    }
    case 'real-man': {
      const text = fs.readFileSync(filePath, 'utf8');
      const ok = /^\.(Dd|Dt|Sh|TH)\b/m.test(text);
      return ok ? { ok: true, detail: 'verified troff/mdoc manual page macros' } : { ok: false, detail: 'missing troff/mdoc macros' };
    }
    case 'real-log': {
      const text = fs.readFileSync(filePath, 'utf8');
      const ok = text.includes('INFO:') && text.split(/\r?\n/).length >= 10;
      return ok ? { ok: true, detail: 'verified structured log entries' } : { ok: false, detail: 'unexpected log file content' };
    }
    case 'real-tab': {
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.length > 0 && !l.startsWith('#'));
      const tabbed = lines.filter((l) => l.split('\t').length >= 10).length;
      return tabbed >= 50
        ? { ok: true, detail: `verified ${tabbed} tab-delimited data rows` }
        : { ok: false, detail: `expected >=50 tab-delimited rows, found ${tabbed}` };
    }
    default:
      return { ok: true, detail: 'sha256 verified' };
  }
}

function verifyGeneratedSampleCli(entry: DeepGeneratedSample, filePath: string): { ok: boolean; detail: string } {
  switch (entry.generator) {
    case 'encrypted-pdf': {
      const userPw = String(entry.params?.userPassword ?? 'FileFairyTest2026!');
      const isEnc = tryExecCli('qpdf', ['--is-encrypted', filePath]);
      if (!isEnc.ok) return { ok: false, detail: 'qpdf --is-encrypted returned non-zero' };
      const noPw = tryExecCli('qpdf', ['--check', filePath]);
      if (noPw.ok) return { ok: false, detail: 'PDF opened without user password (expected user-password lock)' };
      const withPw = tryExecCli('qpdf', [`--password=${userPw}`, '--check', filePath]);
      return withPw.ok
        ? { ok: true, detail: 'qpdf verified AES-256 user-password encryption & unlock' }
        : { ok: false, detail: `qpdf unlock failed: ${withPw.stderr.trim()}` };
    }
    case 'encrypted-zip':
    case 'encrypted-7z': {
      const pw = String(entry.params?.password ?? 'FileFairyZip2026!');
      const wrong = tryExecCli('7z', ['t', '-pWrongPassword123', filePath]);
      if (wrong.ok) return { ok: false, detail: 'archive tested OK with wrong password' };
      const right = tryExecCli('7z', ['t', `-p${pw}`, filePath]);
      return right.ok
        ? { ok: true, detail: `7z verified password-protected ${entry.format.toUpperCase()} archive (2 entries)` }
        : { ok: false, detail: `7z test failed: ${right.stderr.trim()}` };
    }
    case 'redact-target-pdf': {
      const token = String(entry.params?.token ?? 'CONFIDENTIAL-QA-TOKEN-9941');
      const email = String(entry.params?.email ?? 'qa.secret@example.test');
      const info = tryExecCli('pdfinfo', [filePath]);
      if (!info.ok || !/Pages:\s+3\b/.test(info.stdout)) return { ok: false, detail: `pdfinfo expected 3 pages: ${info.stdout.trim()}` };
      const txt = tryExecCli('pdftotext', [filePath, '-']);
      if (!txt.ok) return { ok: false, detail: `pdftotext failed: ${txt.stderr.trim()}` };
      const tokenHits = txt.stdout.split(token).length - 1;
      const emailHits = txt.stdout.split(email).length - 1;
      return tokenHits === 3 && emailHits === 3
        ? { ok: true, detail: `pdfinfo + pdftotext verified 3 pages, 3x token & 3x email` }
        : { ok: false, detail: `expected 3x token & 3x email, found ${tokenHits} & ${emailHits}` };
    }
    case 'multipage-3p-pdf': {
      const p1 = String(entry.params?.page1 ?? 'PAGE_ONE_ALPHA');
      const p2 = String(entry.params?.page2 ?? 'PAGE_TWO_BETA');
      const p3 = String(entry.params?.page3 ?? 'PAGE_THREE_GAMMA');
      const info = tryExecCli('pdfinfo', [filePath]);
      if (!info.ok || !/Pages:\s+3\b/.test(info.stdout)) return { ok: false, detail: `pdfinfo expected 3 pages: ${info.stdout.trim()}` };
      const txt = tryExecCli('pdftotext', [filePath, '-']);
      if (!txt.ok) return { ok: false, detail: `pdftotext failed: ${txt.stderr.trim()}` };
      const ok = txt.stdout.includes(p1) && txt.stdout.includes(p2) && txt.stdout.includes(p3);
      return ok
        ? { ok: true, detail: 'pdfinfo + pdftotext verified 3 pages with distinct markers' }
        : { ok: false, detail: 'missing expected per-page markers in pdftotext output' };
    }
    case 'empty-file': {
      const size = fs.statSync(filePath).size;
      return size === 0 ? { ok: true, detail: 'verified 0-byte empty file' } : { ok: false, detail: `expected 0 bytes, got ${size}` };
    }
    case 'spoof-png-as-pdf': {
      const head = fs.readFileSync(filePath).subarray(0, 8);
      const isPngMagic = head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return isPngMagic ? { ok: true, detail: 'verified PNG magic bytes with .pdf extension' } : { ok: false, detail: 'missing PNG magic bytes' };
    }
    case 'spoof-html-as-png': {
      const text = fs.readFileSync(filePath, 'utf8');
      return text.startsWith('<!DOCTYPE html>') ? { ok: true, detail: 'verified HTML payload with .png extension' } : { ok: false, detail: 'unexpected HTML spoof bytes' };
    }
    case 'pixel-bomb-png': {
      const res = tryExecCli('identify', ['-ping', '-format', '%wx%h', filePath]);
      if (!res.ok) return { ok: false, detail: `identify -ping failed: ${res.stderr.trim()}` };
      const dims = res.stdout.trim();
      return dims === '50000x50000'
        ? { ok: true, detail: `identify -ping verified 50000x50000 IHDR (${fs.statSync(filePath).size} bytes)` }
        : { ok: false, detail: `expected 50000x50000, got "${dims}"` };
    }
    default:
      return { ok: true, detail: 'generated' };
  }
}

// ---- Deep sample download + generation runner ------------------------------------------------------------------------

async function ensureInternetDeepSample(entry: DeepInternetSample, cacheDir: string): Promise<string> {
  const target = deepSamplePath(entry, 'internet', cacheDir);
  if (fs.existsSync(target)) {
    const existing = fs.readFileSync(target);
    if (existing.length === entry.bytes && sha256Hex(existing) === entry.sha256) {
      return target;
    }
  }
  const bytes = await fetchBytes(entry.url, null, MAX_DEEP_DOWNLOAD_BYTES);
  const digest = sha256Hex(bytes);
  if (bytes.length !== entry.bytes || digest !== entry.sha256) {
    throw new Error(`${entry.id}: downloaded ${bytes.length} bytes (${digest}), manifest pins ${entry.bytes} bytes (${entry.sha256})`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const partial = `${target}.${process.pid}.part`;
  fs.writeFileSync(partial, bytes);
  fs.renameSync(partial, target);
  return target;
}

export async function runDeepOnly(cacheDir: string, manifest: DeepSamplesManifest = readDeepSamplesManifest()): Promise<DeepVerifyResult[]> {
  const results: DeepVerifyResult[] = [];
  const deepDir = deepSamplesCacheDir(cacheDir);
  fs.mkdirSync(path.join(deepDir, 'internet'), { recursive: true });
  fs.mkdirSync(path.join(deepDir, 'generated'), { recursive: true });

  const internetFiles = await mapLimit(manifest.internet, DEFAULT_CONCURRENCY, async (entry): Promise<DeepVerifyResult> => {
    try {
      const filePath = await ensureInternetDeepSample(entry, cacheDir);
      const verify = verifyInternetSampleCli(entry, filePath);
      return { id: entry.id, scenario: entry.scenario, kind: 'internet', bytes: entry.bytes, ok: verify.ok, detail: verify.detail };
    } catch (error) {
      return {
        id: entry.id,
        scenario: entry.scenario,
        kind: 'internet',
        bytes: entry.bytes,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  });
  results.push(...internetFiles);

  for (const entry of manifest.generated) {
    const target = deepSamplePath(entry, 'generated', cacheDir);
    try {
      await generateDeepSample(entry, target);
      const verify = verifyGeneratedSampleCli(entry, target);
      const size = fs.existsSync(target) ? fs.statSync(target).size : 0;
      results.push({ id: entry.id, scenario: entry.scenario, kind: 'generated', bytes: size, ok: verify.ok, detail: verify.detail });
    } catch (error) {
      results.push({
        id: entry.id,
        scenario: entry.scenario,
        kind: 'generated',
        bytes: 0,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

// ---- Canonical 333-format audit & prefetch ---------------------------------------------------------------------------

interface FormatAuditRow {
  format: string;
  topCandidateId: string | null;
  topOrigin: 'corpus' | 'remote' | 'fixture' | 'none';
  topCached: boolean;
  anyCached: boolean;
  anyRealCached: boolean;
  cachedCandidateId: string | null;
  cachedPath: string | null;
}

export interface AuditSummary {
  mode: ProbeMode;
  cacheDir: string;
  remoteCacheDirs: string[];
  totalFormats: number;
  topCachedCount: number;
  anyCachedCount: number;
  anyRealCachedCount: number;
  fixtureOnlyCachedCount: number;
  uncachedFormats: string[];
  uncachedTopFormats: string[];
  deepInternetTotal: number;
  deepInternetCached: number;
  deepGeneratedTotal: number;
  deepGeneratedPresent: number;
  missingDeepSamples: string[];
  rows: FormatAuditRow[];
}

function buildCanonicalIndex(mode: ProbeMode): Map<string, SampleCandidate[]> {
  const excluded = new Set(readKnownRefusals().filter((entry) => entry.target === undefined).map((entry) => entry.file));
  const candidates = [
    ...corpusCandidates(readManifest(), excluded),
    ...remoteManifestCandidates(readRemoteManifest(), excluded),
    ...rawFixtureCandidates(),
    ...fixtureCandidates(),
  ];
  return indexCandidates(candidates, mode);
}

function candidateOriginKind(candidate: SampleCandidate): 'corpus' | 'remote' | 'fixture' {
  if (candidate.corpus !== undefined) return 'corpus';
  if (candidate.remote !== undefined) return 'remote';
  return 'fixture';
}

function findCandidateLocalPath(candidate: SampleCandidate, cacheDir: string, remoteCacheDirs: readonly string[]): string | undefined {
  if (candidate.corpus !== undefined) return findCached(candidate.corpus, cacheDir);
  if (candidate.remote !== undefined) return findCachedRemoteSample(candidate.remote, remoteCacheDirs);
  if (candidate.path !== undefined && fs.existsSync(candidate.path)) return candidate.path;
  return undefined;
}

export function runAudit(mode: ProbeMode, cacheDir: string): AuditSummary {
  const remoteCacheDirs = [path.join(cacheDir, 'remote'), ...defaultExtraRemoteCacheDirs()];
  const index = buildCanonicalIndex(mode);
  const canonicalFormats = getAllFormats().map((def) => def.id);
  const rows: FormatAuditRow[] = [];

  for (const format of canonicalFormats) {
    const candidates = index.get(format) ?? [];
    const top = candidates[0];
    const topPath = top === undefined ? undefined : findCandidateLocalPath(top, cacheDir, remoteCacheDirs);
    let anyCachedPath: string | undefined = topPath;
    let anyCachedCandidate: SampleCandidate | undefined = topPath !== undefined ? top : undefined;
    let anyRealCached = top !== undefined && topPath !== undefined && candidateOriginKind(top) !== 'fixture';

    for (const candidate of candidates) {
      const localPath = candidate === top ? topPath : findCandidateLocalPath(candidate, cacheDir, remoteCacheDirs);
      if (localPath === undefined) continue;
      if (anyCachedPath === undefined) {
        anyCachedPath = localPath;
        anyCachedCandidate = candidate;
      }
      if (candidateOriginKind(candidate) !== 'fixture') {
        anyRealCached = true;
        break;
      }
    }

    rows.push({
      format,
      topCandidateId: top?.id ?? null,
      topOrigin: top === undefined ? 'none' : candidateOriginKind(top),
      topCached: topPath !== undefined,
      anyCached: anyCachedPath !== undefined,
      anyRealCached,
      cachedCandidateId: anyCachedCandidate?.id ?? null,
      cachedPath: anyCachedPath ?? null,
    });
  }

  const deepManifest = readDeepSamplesManifest();
  const missingDeepSamples: string[] = [];
  let deepInternetCached = 0;
  for (const item of deepManifest.internet) {
    if (findDeepSample(item.id, cacheDir, deepManifest) !== null) deepInternetCached++;
    else missingDeepSamples.push(item.id);
  }
  let deepGeneratedPresent = 0;
  for (const item of deepManifest.generated) {
    if (findDeepSample(item.id, cacheDir, deepManifest) !== null) deepGeneratedPresent++;
    else missingDeepSamples.push(item.id);
  }

  const uncachedFormats = rows.filter((row) => !row.anyCached).map((row) => row.format);
  const uncachedTopFormats = rows.filter((row) => !row.topCached).map((row) => row.format);
  const anyRealCachedCount = rows.filter((row) => row.anyRealCached).length;
  const anyCachedCount = rows.filter((row) => row.anyCached).length;

  return {
    mode,
    cacheDir,
    remoteCacheDirs,
    totalFormats: canonicalFormats.length,
    topCachedCount: rows.filter((row) => row.topCached).length,
    anyCachedCount,
    anyRealCachedCount,
    fixtureOnlyCachedCount: anyCachedCount - anyRealCachedCount,
    uncachedFormats,
    uncachedTopFormats,
    deepInternetTotal: deepManifest.internet.length,
    deepInternetCached,
    deepGeneratedTotal: deepManifest.generated.length,
    deepGeneratedPresent,
    missingDeepSamples,
    rows,
  };
}

interface PrefetchFailure {
  format: string;
  candidateId: string;
  reason: string;
}

interface PrefetchReport {
  fetchedFormats: number;
  alreadyCachedFormats: number;
  failedFormats: string[];
  deadCandidates: PrefetchFailure[];
}

async function prefetchCanonicalFormats(mode: ProbeMode, cacheDir: string, concurrency: number): Promise<PrefetchReport> {
  const primaryRemoteDir = path.join(cacheDir, 'remote');
  const remoteCacheDirs = [primaryRemoteDir, ...defaultExtraRemoteCacheDirs()];
  const index = buildCanonicalIndex(mode);
  const canonicalFormats = getAllFormats().map((def) => def.id);
  const deadCandidates: PrefetchFailure[] = [];
  const failedFormats: string[] = [];
  let alreadyCachedFormats = 0;
  let fetchedFormats = 0;

  // Deduplicate downloads of the same candidate id across format aliases (e.g. jpg/jfif/jpe).
  const inFlight = new Map<string, Promise<string>>();
  const downloadCandidateOnce = (candidate: SampleCandidate): Promise<string> => {
    const existing = inFlight.get(candidate.id);
    if (existing !== undefined) return existing;
    const task = (async (): Promise<string> => {
      const localPath = findCandidateLocalPath(candidate, cacheDir, remoteCacheDirs);
      if (localPath !== undefined) return localPath;
      if (candidate.corpus !== undefined) return ensureCached(candidate.corpus, cacheDir);
      if (candidate.remote !== undefined) return ensureSample(candidate.remote, { cacheDir: primaryRemoteDir });
      if (candidate.path !== undefined && fs.existsSync(candidate.path)) return candidate.path;
      throw new Error(`fixture not found on disk: ${candidate.id}`);
    })();
    inFlight.set(candidate.id, task);
    return task;
  };

  await mapLimit(canonicalFormats, concurrency, async (format) => {
    const candidates = index.get(format) ?? [];
    if (candidates.length === 0) {
      failedFormats.push(format);
      return;
    }
    const top = candidates[0]!;
    if (findCandidateLocalPath(top, cacheDir, remoteCacheDirs) !== undefined) {
      alreadyCachedFormats++;
      return;
    }
    let resolved = false;
    for (const candidate of candidates) {
      try {
        await downloadCandidateOnce(candidate);
        fetchedFormats++;
        resolved = true;
        break;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        deadCandidates.push({ format, candidateId: candidate.id, reason });
      }
    }
    if (!resolved) failedFormats.push(format);
  });

  return { fetchedFormats, alreadyCachedFormats, failedFormats, deadCandidates };
}

// ---- CLI formatting & argument parsing -------------------------------------------------------------------------------

function printAuditSummary(summary: AuditSummary): void {
  const lines = [
    `=== Production Sample Coverage Audit (mode=${summary.mode}) ===`,
    `Cache directory:      ${summary.cacheDir}`,
    `Remote lookup dirs:   ${summary.remoteCacheDirs.join(', ')}`,
    `Canonical formats:    ${summary.totalFormats}`,
    `  #1 candidate ready: ${summary.topCachedCount} / ${summary.totalFormats}`,
    `  Any local ready:    ${summary.anyCachedCount} / ${summary.totalFormats} (${summary.anyRealCachedCount} real corpus/remote + ${summary.fixtureOnlyCachedCount} fixture-only)`,
    `  Completely uncached:${summary.uncachedFormats.length}`,
    `Deep scenario samples:`,
    `  Internet verified:  ${summary.deepInternetCached} / ${summary.deepInternetTotal}`,
    `  Generated present:  ${summary.deepGeneratedPresent} / ${summary.deepGeneratedTotal}`,
  ];
  if (summary.uncachedFormats.length > 0) {
    lines.push(`Uncached canonical formats (${summary.uncachedFormats.length}): ${summary.uncachedFormats.join(', ')}`);
  }
  if (summary.missingDeepSamples.length > 0) {
    lines.push(`Missing deep samples (${summary.missingDeepSamples.length}): ${summary.missingDeepSamples.join(', ')}`);
  }
  console.log(lines.join('\n'));
}

function printDeepResults(results: readonly DeepVerifyResult[]): void {
  console.log('=== Deep Scenario Sample Verification ===');
  for (const row of results) {
    const status = row.ok ? 'PASS' : 'FAIL';
    console.log(`[${status}] (${row.kind.padEnd(9)}) ${row.id.padEnd(34)} ${String(row.bytes).padStart(9)} B  ${row.detail}`);
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`Deep samples summary: ${passed} / ${results.length} passed`);
}

interface CliFlags {
  modeAction: 'audit' | 'deep-only' | 'all';
  probeMode: ProbeMode;
  cacheDir: string;
  strict: boolean;
  json: boolean;
  concurrency: number;
}

function parseFlags(argv: readonly string[]): CliFlags {
  const args = [...argv];
  const takeFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx === -1) return undefined;
    const value = args[idx + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
    args.splice(idx, 2);
    return value;
  };
  const takeBool = (name: string): boolean => {
    const idx = args.indexOf(name);
    if (idx === -1) return false;
    args.splice(idx, 1);
    return true;
  };

  const isAudit = takeBool('--audit');
  const isDeepOnly = takeBool('--deep-only');
  const isAll = takeBool('--all');
  const modeCount = Number(isAudit) + Number(isDeepOnly) + Number(isAll);
  if (modeCount !== 1) {
    throw new Error('Specify exactly one mode: --audit, --deep-only, or --all');
  }
  const strict = takeBool('--strict');
  const json = takeBool('--json');
  const modeRaw = takeFlag('--mode') ?? 'weekly';
  if (modeRaw !== 'daily' && modeRaw !== 'weekly' && modeRaw !== 'manual') {
    throw new Error(`Invalid --mode "${modeRaw}" (expected daily, weekly, or manual)`);
  }
  const cacheDir = path.resolve(takeFlag('--cache') ?? testSampleCacheDirectory());
  const concRaw = takeFlag('--concurrency');
  const concurrency = concRaw === undefined ? DEFAULT_CONCURRENCY : Number(concRaw);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error(`Invalid --concurrency "${String(concRaw)}" (expected integer 1..${MAX_CONCURRENCY})`);
  }
  if (args.length > 0) {
    throw new Error(`Unknown arguments: ${args.join(' ')}`);
  }
  return {
    modeAction: isAudit ? 'audit' : isDeepOnly ? 'deep-only' : 'all',
    probeMode: modeRaw,
    cacheDir,
    strict,
    json,
    concurrency,
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const flags = parseFlags(argv);
  if (flags.modeAction === 'audit') {
    const summary = runAudit(flags.probeMode, flags.cacheDir);
    if (flags.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      printAuditSummary(summary);
    }
    if (flags.strict && (summary.uncachedFormats.length > 0 || summary.missingDeepSamples.length > 0)) {
      return EXIT_FAIL;
    }
    return EXIT_OK;
  }

  if (flags.modeAction === 'deep-only') {
    const results = await runDeepOnly(flags.cacheDir);
    printDeepResults(results);
    return results.every((r) => r.ok) ? EXIT_OK : EXIT_FAIL;
  }

  // --all
  const deepResults = await runDeepOnly(flags.cacheDir);
  printDeepResults(deepResults);
  const prefetch = await prefetchCanonicalFormats(flags.probeMode, flags.cacheDir, flags.concurrency);
  console.log(
    `\nCanonical prefetch complete: ${prefetch.fetchedFormats} newly fetched, ${prefetch.alreadyCachedFormats} already cached, ${prefetch.failedFormats.length} failed`
  );
  if (prefetch.deadCandidates.length > 0) {
    console.log(`Skipped/dead upstream candidates (${prefetch.deadCandidates.length}):`);
    for (const dead of prefetch.deadCandidates) {
      console.log(`  - [${dead.format}] ${dead.candidateId}: ${dead.reason}`);
    }
  }
  const after = runAudit(flags.probeMode, flags.cacheDir);
  printAuditSummary(after);
  return deepResults.every((r) => r.ok) && prefetch.failedFormats.length === 0 ? EXIT_OK : EXIT_FAIL;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`fetch-samples failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(EXIT_FAIL);
    }
  );
}
