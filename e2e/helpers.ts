import { expect, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, crcInput, crc]);
}

/** Builds a valid RGB PNG image without external image dependencies. */
export function makeValidPngBuffer(width = 16, height = 16): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = (x * 16) & 0xff;
      raw[px + 1] = (y * 16) & 0xff;
      raw[px + 2] = 180;
    }
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Builds a valid single-image 16x16 BGRA ICO payload for stubbed route tests. */
export function makeValidIcoBuffer(width = 16, height = 16): Buffer {
  const xorBytes = width * height * 4;
  const maskRowBytes = Math.ceil(width / 32) * 4;
  const andBytes = maskRowBytes * height;
  const dibSize = 40 + xorBytes + andBytes;
  const out = Buffer.alloc(6 + 16 + dibSize);

  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // icon type
  out.writeUInt16LE(1, 4); // count

  out[6] = width;
  out[7] = height;
  out.writeUInt16LE(1, 10); // planes
  out.writeUInt16LE(32, 12); // bpp
  out.writeUInt32LE(dibSize, 14);
  out.writeUInt32LE(22, 18); // offset

  const dib = 22;
  out.writeUInt32LE(40, dib);
  out.writeInt32LE(width, dib + 4);
  out.writeInt32LE(height * 2, dib + 8);
  out.writeUInt16LE(1, dib + 12);
  out.writeUInt16LE(32, dib + 14);
  out.writeUInt32LE(xorBytes + andBytes, dib + 20);
  for (let i = dib + 40; i < dib + 40 + xorBytes; i += 4) {
    out[i] = 200;
    out[i + 1] = 112;
    out[i + 2] = 24;
    out[i + 3] = 255;
  }
  return out;
}

export interface RuntimeErrorTracker {
  pageErrors: string[];
  consoleErrors: string[];
  assertClean: () => void;
}

/** Attaches pageerror and console error listeners so Playwright fails on uncaught UI errors. */
export function trackRuntimeErrors(
  page: Page,
  ignoreConsolePatterns: readonly RegExp[] = []
): RuntimeErrorTracker {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (ignoreConsolePatterns.some((pattern) => pattern.test(text))) return;
    consoleErrors.push(text);
  });
  return {
    pageErrors,
    consoleErrors,
    assertClean: () => {
      expect(pageErrors, `Uncaught pageerror events: ${pageErrors.join(' | ')}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join(' | ')}`).toEqual([]);
    },
  };
}

export interface FileUploadInput {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

/** Uploads a file into `#main-file-input`, optionally picks a target format and video codec, and starts queue conversion. */
export async function uploadFileAndStartConvert(
  page: Page,
  fileInput: string | FileUploadInput,
  options?: { targetFormat?: string; videoCodec?: string }
): Promise<void> {
  const input = page.locator('#main-file-input');
  await input.waitFor({ state: 'attached' });
  await input.setInputFiles(fileInput);

  if (options?.targetFormat) {
    await page.getByTestId('queue-target-format-btn').click();
    const targetOption = page.locator(`dialog[open] [data-format="${options.targetFormat}"]`);
    await targetOption.waitFor({ state: 'visible' });
    await targetOption.click();
    await expect(targetOption).toBeHidden();
  }

  if (options?.videoCodec) {
    await page.getByTestId('queue-options-btn').click();
    const codecSelect = page.locator('#opt-video-codec');
    await codecSelect.waitFor({ state: 'visible' });
    await codecSelect.selectOption(options.videoCodec);
    await page.getByRole('button', { name: 'Apply Options', exact: true }).click();
    await expect(codecSelect).toBeHidden();
  }

  const convertBtn = page.getByRole('button', { name: 'Convert', exact: true });
  await expect(convertBtn).toBeEnabled();
  await convertBtn.click();
}

/** Clicks a completed download anchor and returns its suggested filename and real downloaded bytes. */
export async function captureAnchorDownload(
  page: Page,
  downloadAnchor: Locator
): Promise<{ suggestedFilename: string; bytes: Buffer }> {
  await expect(downloadAnchor).toBeVisible({ timeout: 45_000 });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-e2e-dl-'));
  try {
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30_000 }),
      downloadAnchor.click(),
    ]);
    const targetPath = path.join(tempDir, download.suggestedFilename() || 'output.bin');
    await download.saveAs(targetPath);
    return {
      suggestedFilename: download.suggestedFilename(),
      bytes: fs.readFileSync(targetPath),
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function assertWebpBytes(bytes: Buffer): void {
  expect(bytes.length).toBeGreaterThanOrEqual(12);
  expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(bytes.subarray(8, 12).toString('ascii')).toBe('WEBP');
}

export function assertIcoBytes(bytes: Buffer): void {
  expect(bytes.length).toBeGreaterThanOrEqual(22);
  expect(bytes.readUInt16LE(0)).toBe(0);
  expect(bytes.readUInt16LE(2)).toBe(1);
  expect(bytes.readUInt16LE(4)).toBeGreaterThanOrEqual(1);
}
