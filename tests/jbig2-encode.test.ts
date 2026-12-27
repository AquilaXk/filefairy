import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import type { BitonalRaster } from '../src/lib/conversions/ccitt-g4';
import {
  JBIG2_MIN_SOURCE_BYTES,
  encodeBitonalRasterToPbm,
  encodeJbig2Lossless,
  refineBitonalPlanWithJbig2,
  validateJbig2Fragment,
} from '../src/lib/conversions/jbig2-encode';
import { createLosslessSandwichPdfFromImages } from '../src/lib/conversions/ocr-pdf-sandwich';
import { planPngPassthrough } from '../src/lib/conversions/pdf-image-passthrough';
import { embedImagePlan, type PdfImagePlan } from '../src/lib/conversions/pdf-image-xobject';
import { assertPdfJbig2WithinLimits } from '../src/lib/conversions/pdf-jbig2-guard';
import * as sandboxLauncher from '../src/lib/security/sandbox-launcher';
import { sandboxUnavailable } from '../src/lib/security/process-sandbox';
import { SandboxUnavailableError } from '../src/lib/types';

/**
 * Unit and sandboxed-CLI tests for lossless JBIG2 generic-region PDF compression (Item #3).
 *
 * Stub `jbig2` executables stand in for Debian `jbig2 0.30-1` so every refusal-table path,
 * `-p`-only argument check (never `-s`), Page Information Segment type 48 header check,
 * PDF/A-1b prohibition, and `pdf-jbig2-guard.ts` self-ingestion safety runs deterministically
 * on every platform.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let scriptDir: string;

/** Builds a minimal ITU-T T.88 PDF fragment: Page Information Segment (type 48) + End-of-Page (type 49). */
function buildValidJbig2Fragment(width: number, height: number, payloadExtra = 0): Buffer {
  // Segment 0: type 48 (Page Information), short referred count 0, 1-byte page assoc = 1, length = 19
  const seg0Header = Buffer.alloc(11);
  seg0Header.writeUInt32BE(0, 0);
  seg0Header[4] = 48;
  seg0Header[5] = 0;
  seg0Header[6] = 1;
  seg0Header.writeUInt32BE(19, 7);

  const pageInfo = Buffer.alloc(19);
  pageInfo.writeUInt32BE(width, 0);
  pageInfo.writeUInt32BE(height, 4);
  pageInfo.writeUInt32BE(300, 8);
  pageInfo.writeUInt32BE(300, 12);

  // Segment 1: type 38 (Immediate Generic Region) with `payloadExtra` bytes + Segment 2: End-of-Page (49)
  const parts: Buffer[] = [seg0Header, pageInfo];
  if (payloadExtra > 0) {
    const seg1Header = Buffer.alloc(11);
    seg1Header.writeUInt32BE(1, 0);
    seg1Header[4] = 38;
    seg1Header[5] = 0;
    seg1Header[6] = 1;
    seg1Header.writeUInt32BE(payloadExtra, 7);
    parts.push(seg1Header, Buffer.alloc(payloadExtra, 0xaa));
  }
  const eopHeader = Buffer.alloc(11);
  eopHeader.writeUInt32BE(payloadExtra > 0 ? 2 : 1, 0);
  eopHeader[4] = 49;
  eopHeader[5] = 0;
  eopHeader[6] = 1;
  eopHeader.writeUInt32BE(0, 7);
  parts.push(eopHeader);
  return Buffer.concat(parts);
}

function writeStubScript(name: string, body: string): string {
  const filePath = path.join(scriptDir, name);
  fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return filePath;
}

/** Writes a stub `jbig2` script that enforces `-p <pbm>` (refusing `-s`), then emits `payload` to stdout. */
function writeValidJbig2Stub(name: string, payload: Buffer): string {
  const b64 = payload.toString('base64');
  return writeStubScript(
    name,
    [
      'for arg in "$@"; do',
      '  if [ "$arg" = "-s" ] || [ "$arg" = "--symbol-mode" ]; then',
      '    echo "lossy symbol mode forbidden" >&2',
      '    exit 99',
      '  fi',
      'done',
      'if [ "$1" != "-p" ] || [ ! -r "$2" ]; then',
      '  echo "expected -p <readable.pbm>" >&2',
      '  exit 2',
      'fi',
      `printf '%s' '${b64}' | base64 -d`,
    ].join('\n')
  );
}

function pngChunk(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  const typeAndBody = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndBody), 0);
  return Buffer.concat([len, typeAndBody, crc]);
}

/** Builds a 1-bit grayscale PNG whose CCITT G4 and Flate encodings both exceed JBIG2_MIN_SOURCE_BYTES. */
function makeLargeNoisyBitonalPng(width = 512, height = 160): { png: Buffer; raster: BitonalRaster } {
  const rowBytes = Math.ceil(width / 8);
  const rasterData = new Uint8Array(rowBytes * height);
  const scanlines = Buffer.alloc((rowBytes + 1) * height);
  let state = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    scanlines[y * (rowBytes + 1)] = 0;
    for (let x = 0; x < rowBytes; x += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const byte = (state >>> 24) & 0xff;
      rasterData[y * rowBytes + x] = byte;
      scanlines[y * (rowBytes + 1) + 1 + x] = byte;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1;
  ihdr[9] = 0;
  const png = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(scanlines)),
    pngChunk('IEND'),
  ]);
  return { png, raster: { width, height, data: rasterData } };
}

beforeAll(() => {
  scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jbig2-encode-test-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(scriptDir, { recursive: true, force: true });
});

describe('encodeBitonalRasterToPbm and validateJbig2Fragment', () => {
  it('inverts bit polarity from BitonalRaster (1=white) to PBM P4 (1=black) and zeroes trailing padding bits', () => {
    // 10x2 raster: row 0 = 10 white pixels (0xff, 0xc0), row 1 = 10 black pixels (0x00, 0x00)
    const raster: BitonalRaster = {
      width: 10,
      height: 2,
      data: new Uint8Array([0xff, 0xc0, 0x00, 0x00]),
    };
    const pbm = encodeBitonalRasterToPbm(raster);
    const header = 'P4\n10 2\n';
    expect(pbm.subarray(0, header.length).toString('ascii')).toBe(header);
    const body = [...pbm.subarray(header.length)];
    // Row 0 all white -> PBM 0x00, 0x00 (trailing 6 pad bits cleared to 0, never inverted to 1!)
    // Row 1 all black -> PBM 0xff, 0xc0 (first 2 bits = 1 black, trailing 6 pad bits = 0 white)
    expect(body).toEqual([0x00, 0x00, 0xff, 0xc0]);
  });

  it('validates Page Information Segment type 48 dimensions and rejects corrupt or mismatched streams', () => {
    const valid = buildValidJbig2Fragment(200, 100);
    expect(validateJbig2Fragment(valid, 200, 100)).toBe(true);
    expect(validateJbig2Fragment(valid, 201, 100)).toBe(false);
    expect(validateJbig2Fragment(valid, 200, 99)).toBe(false);
    expect(validateJbig2Fragment(Buffer.alloc(0), 200, 100)).toBe(false);
    expect(validateJbig2Fragment(valid.subarray(0, 15), 200, 100)).toBe(false);

    const unknownHeight = Buffer.from(valid);
    unknownHeight.writeUInt32BE(0xffffffff, 11 + 4);
    expect(validateJbig2Fragment(unknownHeight, 200, 100)).toBe(false);
  });
});

describe('encodeJbig2Lossless and refineBitonalPlanWithJbig2 refusal guards', () => {
  it('refines a bitonal plan with strictly smaller valid JBIG2 output and passes assertPdfJbig2WithinLimits', async () => {
    const { png } = makeLargeNoisyBitonalPng(512, 160);
    const plan = planPngPassthrough(png);
    expect(plan).not.toBeNull();
    expect(plan!.data.length).toBeGreaterThanOrEqual(JBIG2_MIN_SOURCE_BYTES);

    const fragment = buildValidJbig2Fragment(512, 160, 128);
    const stub = writeValidJbig2Stub('jbig2-ok', fragment);
    vi.stubEnv('JBIG2_PATH', stub);

    const refined = await refineBitonalPlanWithJbig2(plan);
    expect(refined?.encoding).toBe('jbig2');
    expect(refined?.bitsPerComponent).toBe(1);
    expect(refined?.colors).toBe(1);
    expect(refined?.data.length).toBe(fragment.length);
    expect(refined!.data.length).toBeLessThan(plan!.data.length);

    const doc = await PDFDocument.create();
    const ref = embedImagePlan(doc, refined!);
    const page = doc.addPage([100, 100]);
    page.node.newXObject('Im0', ref);
    const pdfBytes = Buffer.from(await doc.save({ useObjectStreams: false }));
    expect(pdfBytes.toString('latin1')).toContain('/Filter /JBIG2Decode');
    expect(() => assertPdfJbig2WithinLimits(pdfBytes)).not.toThrow();
  });

  it('respects EASYCONVERT_PDF_JBIG2=off and missing JBIG2_PATH silently', async () => {
    const { png } = makeLargeNoisyBitonalPng(256, 200);
    const plan = planPngPassthrough(png)!;
    const stub = writeValidJbig2Stub('jbig2-off-check', buildValidJbig2Fragment(256, 200, 32));

    vi.stubEnv('JBIG2_PATH', stub);
    vi.stubEnv('EASYCONVERT_PDF_JBIG2', 'off');
    expect(await refineBitonalPlanWithJbig2(plan)).toBe(plan);

    vi.stubEnv('EASYCONVERT_PDF_JBIG2', 'on');
    vi.stubEnv('JBIG2_PATH', path.join(scriptDir, 'does-not-exist-jbig2'));
    expect(await refineBitonalPlanWithJbig2(plan)).toBe(plan);
  });

  it('forbids JBIG2 when allowJbig2 is false and when createLosslessSandwichPdfFromImages targets pdfa-1b', async () => {
    const { png } = makeLargeNoisyBitonalPng(512, 160);
    const plan = planPngPassthrough(png)!;
    const stub = writeValidJbig2Stub('jbig2-pdfa1b', buildValidJbig2Fragment(512, 160, 32));
    vi.stubEnv('JBIG2_PATH', stub);

    const kept = await refineBitonalPlanWithJbig2(plan, { allowJbig2: false });
    expect(kept?.encoding).not.toBe('jbig2');

    const pdfa1bPdf = await createLosslessSandwichPdfFromImages([{ image: png }], { pdfa: { conformance: 'pdfa-1b' } }, 'pdfa1b');
    expect(pdfa1bPdf.toString('latin1')).not.toContain('/JBIG2Decode');

    const pdfa2bPdf = await createLosslessSandwichPdfFromImages([{ image: png }], { pdfa: { conformance: 'pdfa-2b' } }, 'pdfa2b');
    expect(pdfa2bPdf.toString('latin1')).toContain('/JBIG2Decode');
  });

  it('skips subprocess invocation below JBIG2_MIN_SOURCE_BYTES and discards JBIG2 output >= plan size', async () => {
    const tinyRaster: BitonalRaster = { width: 16, height: 16, data: new Uint8Array(32).fill(0xff) };
    const smallPlan: PdfImagePlan = {
      encoding: 'ccitt-g4',
      width: 16,
      height: 16,
      bitsPerComponent: 1,
      colors: 1,
      colorSpace: { kind: 'gray' },
      data: new Uint8Array(512),
      bitonalRaster: tinyRaster.data,
    };
    const markerPath = path.join(scriptDir, 'should-not-run.marker');
    const trapStub = writeStubScript('jbig2-trap', `touch "${markerPath}"\nexit 1`);
    vi.stubEnv('JBIG2_PATH', trapStub);

    expect(await refineBitonalPlanWithJbig2(smallPlan)).toBe(smallPlan);
    expect(fs.existsSync(markerPath)).toBe(false);

    // Larger or equal output than source must be discarded
    const { png } = makeLargeNoisyBitonalPng(256, 200);
    const largePlan = planPngPassthrough(png)!;
    const bloated = buildValidJbig2Fragment(256, 200, largePlan.data.length);
    vi.stubEnv('JBIG2_PATH', writeValidJbig2Stub('jbig2-bloated', bloated));
    expect(await refineBitonalPlanWithJbig2(largePlan)).toBe(largePlan);
  });

  it('falls back cleanly on non-zero exit or wrong-dimension JBIG2 output, and rethrows SandboxUnavailableError', async () => {
    const { png, raster } = makeLargeNoisyBitonalPng(256, 200);
    const plan = planPngPassthrough(png)!;

    vi.stubEnv('JBIG2_PATH', writeStubScript('jbig2-fail', 'echo "boom" >&2\nexit 1'));
    expect(await refineBitonalPlanWithJbig2(plan)).toBe(plan);

    const wrongDim = buildValidJbig2Fragment(128, 200, 16);
    vi.stubEnv('JBIG2_PATH', writeValidJbig2Stub('jbig2-wrong-dim', wrongDim));
    expect(await refineBitonalPlanWithJbig2(plan)).toBe(plan);

    // Rethrow SandboxUnavailableError instead of swallowing it as fallback
    vi.stubEnv('JBIG2_PATH', writeValidJbig2Stub('jbig2-sandbox-err', buildValidJbig2Fragment(256, 200, 16)));
    vi.spyOn(sandboxLauncher, 'launchSandboxedBinary').mockRejectedValueOnce(
      sandboxUnavailable('no namespace support')
    );
    const caught = await encodeJbig2Lossless(raster, { maxBytes: 4096 }).then(
      () => null,
      (err: unknown) => err
    );
    expect(caught).toBeInstanceOf(SandboxUnavailableError);
  });
});
