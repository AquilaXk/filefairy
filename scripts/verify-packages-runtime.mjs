#!/usr/bin/env node
/**
 * Zero-dependency runtime verification suite for all six publishable npm packages.
 *
 * Uses only Node 20.0.0+ built-ins (no Vitest, no tsx, no external npm dependencies).
 * Unpacks the six packed `.tgz` tarballs and the offline runtime dependency bundle into
 * an isolated temporary `node_modules/`, then exercises dual CJS `require()` + ESM
 * `import()`, real functional code paths, fail-closed error handling, and CLI binaries.
 *
 * Usage:
 *   node scripts/verify-packages-runtime.mjs \
 *     --tarballs-dir <dir> \
 *     [--deps-dir <dir>] \
 *     [--fixtures-dir <dir>]
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_PACKAGES = [
  'filefairy-sdk',
  'filefairy-cli',
  'filefairy-archive',
  'filefairy-format-signatures',
  'filefairy-subtitles',
  'filefairy-mcp',
];

const RUNTIME_DEPS = ['openapi-fetch', 'openapi-typescript-helpers', 'iconv-lite', 'safer-buffer'];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function ieeeCrc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function rawCrc32(data) {
  let crc = 0;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

function parseCliArgs(argv) {
  const opts = {
    tarballsDir: null,
    depsDir: null,
    fixturesDir: path.join(ROOT, 'tests', 'fixtures'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readNext = (flag) => {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`${flag} requires a path`);
      i += 1;
      return value;
    };
    if (arg === '--tarballs-dir') opts.tarballsDir = path.resolve(readNext(arg));
    else if (arg.startsWith('--tarballs-dir=')) opts.tarballsDir = path.resolve(arg.slice('--tarballs-dir='.length));
    else if (arg === '--deps-dir') opts.depsDir = path.resolve(readNext(arg));
    else if (arg.startsWith('--deps-dir=')) opts.depsDir = path.resolve(arg.slice('--deps-dir='.length));
    else if (arg === '--fixtures-dir') opts.fixturesDir = path.resolve(readNext(arg));
    else if (arg.startsWith('--fixtures-dir=')) opts.fixturesDir = path.resolve(arg.slice('--fixtures-dir='.length));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.tarballsDir) {
    throw new Error('Missing required --tarballs-dir <dir> argument');
  }
  return opts;
}

function findTarball(tarballsDir, pkgName) {
  const entries = fs.readdirSync(tarballsDir).filter((name) => name.endsWith('.tgz')).sort();
  const prefix = `${pkgName}-`;
  const matches = entries.filter((name) => name.startsWith(prefix) && /^\d+\./.test(name.slice(prefix.length)));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one tarball matching ${prefix}<semver>.tgz in ${tarballsDir}, found [${matches.join(', ')}]`
    );
  }
  return path.join(tarballsDir, matches[0]);
}

function extractTarball(tgzPath, destDir) {
  const stage = fs.mkdtempSync(path.join(path.dirname(destDir), '.stage-'));
  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', stage], { stdio: 'pipe' });
    const unpacked = path.join(stage, 'package');
    if (!fs.existsSync(unpacked)) {
      throw new Error(`Tarball ${tgzPath} did not contain top-level package/ directory`);
    }
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.renameSync(unpacked, destDir);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function installOfflineDeps(depsDir, nodeModulesDir) {
  if (!depsDir) return;
  const archive = path.join(depsDir, 'runtime-deps.tar.gz');
  if (fs.existsSync(archive)) {
    execFileSync('tar', ['-xzf', archive, '-C', nodeModulesDir], { stdio: 'pipe' });
  } else {
    for (const dep of RUNTIME_DEPS) {
      const src = path.join(depsDir, dep);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(nodeModulesDir, dep), { recursive: true });
      }
    }
  }
  for (const dep of RUNTIME_DEPS) {
    const installed = path.join(nodeModulesDir, dep, 'package.json');
    if (!fs.existsSync(installed)) {
      throw new Error(`Missing required offline runtime dependency "${dep}" in ${nodeModulesDir}`);
    }
  }
}

function buildSyntheticStoredRar4(filename, payload) {
  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const seal = (header) => {
    header.writeUInt16LE(ieeeCrc32(header.subarray(2)) & 0xffff, 0);
    return header;
  };
  const main = Buffer.alloc(13);
  main.writeUInt8(0x73, 2);
  main.writeUInt16LE(0, 3);
  main.writeUInt16LE(13, 5);

  const nameBuf = Buffer.from(filename, 'latin1');
  const fileHeader = Buffer.alloc(32 + nameBuf.length);
  fileHeader.writeUInt8(0x74, 2);
  fileHeader.writeUInt16LE(0x8000, 3);
  fileHeader.writeUInt16LE(fileHeader.length, 5);
  fileHeader.writeUInt32LE(payload.length, 7);
  fileHeader.writeUInt32LE(payload.length, 11);
  fileHeader.writeUInt8(3, 15);
  fileHeader.writeUInt32LE(ieeeCrc32(payload), 16);
  fileHeader.writeUInt32LE(((2024 - 1980) << 25) | (1 << 21) | (1 << 16), 20);
  fileHeader.writeUInt8(29, 24);
  fileHeader.writeUInt8(0x30, 25);
  fileHeader.writeUInt16LE(nameBuf.length, 26);
  fileHeader.writeUInt32LE(0o100644, 28);
  nameBuf.copy(fileHeader, 32);

  const end = Buffer.alloc(7);
  end.writeUInt8(0x7b, 2);
  end.writeUInt16LE(0x4000, 3);
  end.writeUInt16LE(7, 5);

  return Buffer.concat([marker, seal(main), seal(fileHeader), payload, seal(end)]);
}

function buildSyntheticStoredAlz(filename, payload) {
  const fileHeader = Buffer.alloc(8);
  fileHeader.writeUInt32LE(0x015a4c41, 0); // ALZ\x01
  fileHeader.writeUInt32LE(0, 4);

  const nameBuf = Buffer.from(filename, 'utf8');
  // 4 (sig) + 9 (fixed) + 2 (method+reserved) + 4 (crc) + 4 (comp) + 4 (uncomp) + nameLen
  const local = Buffer.alloc(4 + 9 + 2 + 4 + 4 + 4 + nameBuf.length);
  let off = 0;
  local.writeUInt32LE(0x015a4c42, off); // BLZ\x01
  off += 4;
  local.writeUInt16LE(nameBuf.length, off);
  off += 2;
  local.writeUInt8(0, off); // attribute
  off += 1;
  local.writeUInt32LE(0, off); // dosDateTime
  off += 4;
  local.writeUInt8(0x40, off); // 4-byte size fields, unencrypted
  off += 1;
  local.writeUInt8(0, off); // reserved
  off += 1;
  local.writeUInt8(0, off); // method=STORE
  off += 1;
  local.writeUInt8(0, off); // reserved
  off += 1;
  local.writeUInt32LE(ieeeCrc32(payload), off);
  off += 4;
  local.writeUInt32LE(payload.length, off);
  off += 4;
  local.writeUInt32LE(payload.length, off);
  off += 4;
  nameBuf.copy(local, off);

  const centralDir = Buffer.alloc(12);
  centralDir.writeUInt32LE(0x015a4c43, 0); // CLZ\x01

  const endCentral = Buffer.alloc(4);
  endCentral.writeUInt32LE(0x025a4c43, 0); // CLZ\x02

  return Buffer.concat([fileHeader, local, payload, centralDir, endCentral]);
}

function buildSyntheticRawRz(payload) {
  // Header: 24 bytes: 'RZIP', major=2, minor=1, low32 BE, high32 BE, 10 zero bytes
  const header = Buffer.alloc(24);
  header.write('RZIP', 0, 'latin1');
  header[4] = 2;
  header[5] = 1;
  header.writeUInt32BE(payload.length >>> 0, 6);
  header.writeUInt32BE(0, 10);

  // Control stream: [type=0 (literal), len u16 LE] + [type=0, len=0 (end)] + rawCrc32 u32 LE
  const control = Buffer.alloc(3 + 3 + 4);
  control[0] = 0;
  control.writeUInt16LE(payload.length, 1);
  control[3] = 0;
  control.writeUInt16LE(0, 4);
  control.writeUInt32LE(rawCrc32(payload), 6);

  // Chunk layout:
  // +0: sentinel 0 (control) -> nextRel = 26
  // +13: sentinel 1 (literal) -> nextRel = 26 + 13 + control.length
  const controlBlockRel = 26;
  const literalBlockRel = controlBlockRel + 13 + control.length;

  const makeBlockHeader = (type, cLen, uLen, nextRel) => {
    const h = Buffer.alloc(13);
    h[0] = type;
    h.writeUInt32LE(cLen, 1);
    h.writeUInt32LE(uLen, 5);
    h.writeUInt32LE(nextRel, 9);
    return h;
  };

  const sentinelControl = makeBlockHeader(3, 0, 0, controlBlockRel);
  const sentinelLiteral = makeBlockHeader(3, 0, 0, literalBlockRel);
  const controlBlock = Buffer.concat([makeBlockHeader(3, control.length, control.length, 0), control]);
  const literalBlock = Buffer.concat([makeBlockHeader(3, payload.length, payload.length, 0), payload]);

  return Buffer.concat([header, sentinelControl, sentinelLiteral, controlBlock, literalBlock]);
}

async function verifySdk(cjsMod, esmMod) {
  for (const [label, mod] of [
    ['cjs', cjsMod],
    ['esm', esmMod],
  ]) {
    assert.equal(typeof mod.FileFairyClient, 'function', `filefairy-sdk (${label}): FileFairyClient missing`);
    assert.equal(mod.EasyConvertClient, mod.FileFairyClient, `filefairy-sdk (${label}): EasyConvertClient alias mismatch`);
    assert.equal(mod.EasyConvertApiError, mod.FileFairyApiError, `filefairy-sdk (${label}): EasyConvertApiError alias mismatch`);
    assert.equal(typeof mod.parseRetryAfterMs, 'function', `filefairy-sdk (${label}): parseRetryAfterMs missing`);

    const client = new mod.FileFairyClient({ apiKey: 'ff_test_key', baseUrl: 'https://example.invalid' });
    const legacyClient = new mod.EasyConvertClient({ apiKey: 'ff_test_key', baseUrl: 'https://example.invalid' });
    assert.ok(client instanceof mod.FileFairyClient, `filefairy-sdk (${label}): FileFairyClient instanceof failed`);
    assert.ok(legacyClient instanceof mod.FileFairyClient, `filefairy-sdk (${label}): EasyConvertClient instanceof failed`);

    assert.equal(mod.parseRetryAfterMs('3'), 3000, `filefairy-sdk (${label}): Retry-After seconds parsing`);
    assert.equal(mod.parseRetryAfterMs(null, 1, 250), 500, `filefairy-sdk (${label}): exponential backoff`);

    const nowSec = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({ event: 'job.completed', jobId: 'job_123' });
    const deliveryId = 'msg_smoke_1';
    const rawKey = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
    const whsec = `whsec_${rawKey.toString('base64')}`;
    const expectedB64 = crypto.createHmac('sha256', rawKey).update(`${deliveryId}.${nowSec}.${payload}`).digest('base64');

    const validStd = await mod.FileFairyClient.verifyWebhookSignature(payload, `v1,${expectedB64}`, nowSec, whsec, {
      deliveryId,
      toleranceSeconds: 300,
    });
    assert.equal(validStd, true, `filefairy-sdk (${label}): Standard Webhooks HMAC verification failed`);

    const invalidStd = await mod.FileFairyClient.verifyWebhookSignature(payload, 'v1,AAAA', nowSec, whsec, {
      deliveryId,
      toleranceSeconds: 300,
    });
    assert.equal(invalidStd, false, `filefairy-sdk (${label}): tampered webhook signature must fail`);

    const legacySecret = 'legacy-secret-key';
    const legacyHex = crypto.createHmac('sha256', legacySecret).update(`${nowSec}.${payload}`).digest('hex');
    const validLegacy = await mod.FileFairyClient.verifyWebhookSignature(
      payload,
      `sha256=${legacyHex}`,
      nowSec,
      legacySecret
    );
    assert.equal(validLegacy, true, `filefairy-sdk (${label}): legacy HMAC verification failed`);
  }
}

async function verifyArchive(cjsMod, esmMod, fixturesDir) {
  const payload = Buffer.from('hello-filefairy-runtime-check\n', 'utf8');
  const rarBuf = buildSyntheticStoredRar4('hello.txt', payload);
  const alzBuf = buildSyntheticStoredAlz('hello.txt', payload);
  const rzBuf = buildSyntheticRawRz(payload);

  for (const [label, mod] of [
    ['cjs', cjsMod],
    ['esm', esmMod],
  ]) {
    assert.equal(mod.hasRar4Marker(rarBuf), true, `filefairy-archive (${label}): RAR4 marker detection failed`);
    const rarEntries = mod.readStoredRar4(rarBuf, 10);
    assert.ok(Array.isArray(rarEntries) && rarEntries.length === 1, `filefairy-archive (${label}): RAR4 entry count`);
    assert.equal(rarEntries[0].name, 'hello.txt');
    assert.deepEqual(Buffer.from(rarEntries[0].data), payload);

    assert.equal(mod.isAlzArchive(alzBuf), true, `filefairy-archive (${label}): ALZ detection failed`);
    const alzEntries = await mod.extractAlzArchive(alzBuf);
    assert.equal(alzEntries.length, 1, `filefairy-archive (${label}): ALZ entry count`);
    assert.equal(alzEntries[0].filename, 'hello.txt');
    assert.deepEqual(Buffer.from(alzEntries[0].buffer), payload);

    const rzOut = mod.decompressRz(rzBuf, 1024);
    assert.deepEqual(Buffer.from(rzOut), payload, `filefairy-archive (${label}): RZ decompression mismatch`);

    assert.throws(
      () => mod.decompressRz(Buffer.from('not-a-valid-rz-stream'), 1024),
      (err) => err instanceof mod.CorruptStreamError,
      `filefairy-archive (${label}): malformed RZ must throw CorruptStreamError`
    );
    assert.throws(
      () => mod.readAceArchive(Buffer.from('not-an-ace-archive')),
      (err) => err instanceof mod.CorruptStreamError,
      `filefairy-archive (${label}): malformed ACE must throw CorruptStreamError`
    );

    if (fixturesDir) {
      const aceFixture = path.join(fixturesDir, 'ace', 'license1.ace');
      if (fs.existsSync(aceFixture)) {
        const aceBytes = fs.readFileSync(aceFixture);
        assert.equal(mod.isAceArchive(aceBytes), true, `filefairy-archive (${label}): license1.ace detection`);
        const extracted = await mod.extractAceArchive(aceBytes);
        assert.ok(extracted.length >= 1 && extracted[0].buffer.length > 0, `filefairy-archive (${label}): license1.ace extract`);
      }
      const alzFixture = path.join(fixturesDir, 'alz', 'store.alz');
      if (fs.existsSync(alzFixture)) {
        const alzBytes = fs.readFileSync(alzFixture);
        const extracted = await mod.extractAlzArchive(alzBytes);
        assert.ok(extracted.length >= 1, `filefairy-archive (${label}): store.alz extract`);
      }
      const arcFixture = path.join(fixturesDir, 'arc', 'store.arc');
      if (fs.existsSync(arcFixture)) {
        const arcBytes = fs.readFileSync(arcFixture);
        assert.equal(mod.isArcArchive(arcBytes), true, `filefairy-archive (${label}): store.arc detection`);
        const extracted = await mod.extractArcArchive(arcBytes);
        assert.ok(extracted.length >= 1, `filefairy-archive (${label}): store.arc extract`);
      }
    }
  }
}

function verifyFormatSignatures(cjsMod, esmMod) {
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'ascii');
  const elfBuf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const machOBuf = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01, 0x03, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
  const utf16LeBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello FileFairy UTF-16LE text\n', 'utf16le')]);

  for (const [label, mod] of [
    ['cjs', cjsMod],
    ['esm', esmMod],
  ]) {
    assert.equal(mod.sniffMimeTypeFromMagicBytes(pngBuf), 'image/png', `format-signatures (${label}): PNG`);
    assert.equal(mod.sniffMimeTypeFromMagicBytes(pdfBuf), 'application/pdf', `format-signatures (${label}): PDF`);
    assert.equal(mod.sniffMimeTypeFromMagicBytes(elfBuf), 'application/x-elf', `format-signatures (${label}): ELF`);
    assert.equal(mod.isMachO(machOBuf), true, `format-signatures (${label}): Mach-O`);
    assert.equal(mod.isUtf16LeText(utf16LeBuf), true, `format-signatures (${label}): UTF-16LE`);
    assert.throws(
      () => mod.assertNotSpoofedFile(pngBuf, 'pdf', 'fake.pdf'),
      (err) => err instanceof mod.FileExtensionSpoofError,
      `format-signatures (${label}): spoofed extension must throw FileExtensionSpoofError`
    );
  }
}

function verifySubtitles(cjsMod, esmMod) {
  const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld\n';
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello WebVTT\n';

  for (const [label, mod] of [
    ['cjs', cjsMod],
    ['esm', esmMod],
  ]) {
    assert.equal(mod.hasSubtitleHeader('srt', srt), true, `filefairy-subtitles (${label}): SRT header`);
    assert.equal(mod.countSubtitleCues('srt', srt), 2, `filefairy-subtitles (${label}): SRT cue count`);
    assert.equal(mod.hasSubtitleHeader('vtt', vtt), true, `filefairy-subtitles (${label}): VTT header`);
    assert.equal(mod.countSubtitleCues('vtt', vtt), 1, `filefairy-subtitles (${label}): VTT cue count`);
  }
}

async function verifyMcp(cjsMod, esmMod, mcpDir) {
  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/api/formats')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ formats: [{ id: 'pdf', category: 'document' }, { id: 'png', category: 'image' }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'filefairy-mcp: stub HTTP server address missing');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    for (const [label, mod] of [
      ['cjs', cjsMod],
      ['esm', esmMod],
    ]) {
      const mcp = mod.createMcpServer({ apiKey: 'ff_test_mcp', baseUrl });
      const initRes = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'runtime-smoke', version: '1.0.0' },
        },
      });
      assert.equal(initRes.result.serverInfo.name, 'filefairy-mcp', `filefairy-mcp (${label}): initialize`);

      const listRes = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes('list_formats'), `filefairy-mcp (${label}): tools/list missing list_formats`);
      assert.ok(toolNames.length >= 8, `filefairy-mcp (${label}): expected >= 8 tools`);

      const callRes = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_formats', arguments: {} },
      });
      assert.equal(callRes.error, undefined, `filefairy-mcp (${label}): tools/call error`);
      assert.notEqual(callRes.result.isError, true, `filefairy-mcp (${label}): tools/call isError`);
      assert.ok(callRes.result.content[0].text.includes('pdf'), `filefairy-mcp (${label}): stub payload missing`);
    }

    const binPath = path.join(mcpDir, 'bin', 'filefairy-mcp.mjs');
    const verRun = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(verRun.status, 0, `filefairy-mcp --version failed: ${verRun.stderr}`);
    assert.match(verRun.stdout.trim(), /^\d+\.\d+\.\d+/, 'filefairy-mcp --version must output semver');

    const helpRun = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(helpRun.status, 0, `filefairy-mcp --help failed: ${helpRun.stderr}`);
    assert.ok(helpRun.stdout.includes('FileFairy MCP Server'), 'filefairy-mcp --help output');

    const stdioInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    ].join('\n') + '\n';
    const stdioRun = spawnSync(process.execPath, [binPath, '--base-url', baseUrl], {
      input: stdioInput,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(stdioRun.status, 0, `filefairy-mcp stdio failed: ${stdioRun.stderr}`);
    const lines = stdioRun.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 2, 'filefairy-mcp stdio must emit 2 JSON-RPC responses');
    assert.equal(lines[0].id, 1);
    assert.deepEqual(lines[0].result, {});
    assert.equal(lines[1].id, 2);
    assert.ok(Array.isArray(lines[1].result.tools) && lines[1].result.tools.length >= 8);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function verifyCli(esmMod, cliDir) {
  assert.equal(typeof esmMod.signSignedUrl, 'function', 'filefairy-cli: signSignedUrl export');
  assert.equal(typeof esmMod.parseArgs, 'function', 'filefairy-cli: parseArgs export');
  assert.equal(typeof esmMod.runCli, 'function', 'filefairy-cli: runCli export');

  const binPath = path.join(cliDir, 'bin', 'filefairy.mjs');
  const helpRun = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(helpRun.status, 0, `filefairy --help failed: ${helpRun.stderr}`);
  assert.ok(helpRun.stdout.includes('FileFairy CLI'), 'filefairy --help output');

  const jobJson = '{"tasks":{"convert":{"operation":"convert","output_format":"pdf"}}}';
  const signRun = spawnSync(
    process.execPath,
    [binPath, 'signed-url', 'sign', '--json', '--base-id', 'base_smoke', '--secret', 'test-secret', '--job', jobJson, '--exp', '1999999999'],
    { encoding: 'utf8', timeout: 15_000 }
  );
  assert.equal(signRun.status, 0, `filefairy signed-url sign failed: ${signRun.stderr}`);
  const signed = JSON.parse(signRun.stdout);
  assert.equal(signed.baseId, 'base_smoke');
  assert.equal(signed.exp, 1999999999);
  assert.match(signed.signature, /^[0-9a-f]{64}$/);
  assert.ok(signed.url.includes('/api/v1/signed-urls/base_smoke/run?'), 'signed URL path mismatch');

  const rawJobParam = Buffer.from(jobJson, 'utf8').toString('base64url');
  const expectedSig = crypto
    .createHmac('sha256', 'test-secret')
    .update(`base_smoke\n${rawJobParam}\n\n1999999999`)
    .digest('hex');
  assert.equal(signed.signature, expectedSig, 'signed URL HMAC mismatch');
}

export async function runPackageRuntimeVerification(options) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-pkg-runtime-'));
  const nodeModulesDir = path.join(scratch, 'node_modules');
  fs.mkdirSync(nodeModulesDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(scratch, 'package.json'), JSON.stringify({ name: 'runtime-smoke', type: 'module' }));
    fs.writeFileSync(path.join(scratch, 'esm-loader.mjs'), 'export const load = (spec) => import(spec);\n');
    fs.writeFileSync(path.join(scratch, 'cjs-loader.cjs'), 'module.exports = require;\n');

    for (const pkgName of EXPECTED_PACKAGES) {
      const tgzPath = findTarball(options.tarballsDir, pkgName);
      extractTarball(tgzPath, path.join(nodeModulesDir, pkgName));
    }
    installOfflineDeps(options.depsDir, nodeModulesDir);

    const cjsRequire = createRequire(path.join(scratch, 'cjs-loader.cjs'));
    const { load: esmLoad } = await import(pathToFileURL(path.join(scratch, 'esm-loader.mjs')).href);

    await verifySdk(cjsRequire('filefairy-sdk'), await esmLoad('filefairy-sdk'));
    await verifyArchive(cjsRequire('filefairy-archive'), await esmLoad('filefairy-archive'), options.fixturesDir);
    verifyFormatSignatures(cjsRequire('filefairy-format-signatures'), await esmLoad('filefairy-format-signatures'));
    verifySubtitles(cjsRequire('filefairy-subtitles'), await esmLoad('filefairy-subtitles'));
    await verifyMcp(
      cjsRequire('filefairy-mcp'),
      await esmLoad('filefairy-mcp'),
      path.join(nodeModulesDir, 'filefairy-mcp')
    );
    verifyCli(await esmLoad('filefairy-cli'), path.join(nodeModulesDir, 'filefairy-cli'));

    console.log(
      `verify-packages-runtime: ok (node=${process.version}, packages=${EXPECTED_PACKAGES.length}: ${EXPECTED_PACKAGES.join(', ')})`
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    await runPackageRuntimeVerification(opts);
  } catch (err) {
    console.error(`verify-packages-runtime: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    process.exitCode = 1;
  }
}
