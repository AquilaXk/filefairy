import fs from 'node:fs';
import path from 'node:path';
import { SEVEN_ZIP_BINARY_CANDIDATES } from '../lib/conversions/archive';
import { readConfigVar, type ConfigName } from '../lib/config';
import { probeHardwareAcceleration, type HardwareAccelerationCapabilities } from '../lib/conversions/media-ffmpeg-args';
import type { WorkerEngineOptions, WorkerVfsPayload } from './worker-types';

// Fixed standard locations for native CLI binaries (hardened against injection).
// Environment overrides are read dynamically via `readConfigVar` in `resolveBinaryFor` / `resolveNativeBinary`.
export const BINARY_PATHS: Record<string, string[]> = {
  soffice: ['/usr/bin/soffice', '/usr/local/bin/soffice', '/opt/homebrew/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'],
  ffmpeg: ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg'],
  // Same names and order as the library (7zz first, then the p7zip names). 7zr reads 7z only, and the worker also needs zip, tar and rar, so it is not a candidate here.
  p7zip: SEVEN_ZIP_BINARY_CANDIDATES.filter((candidate) => !candidate.endsWith('/7zr')),
  ffprobe: ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe', '/opt/homebrew/bin/ffprobe'],
  pdfinfo: ['/usr/bin/pdfinfo', '/usr/local/bin/pdfinfo', '/opt/homebrew/bin/pdfinfo'],
  pdftoppm: ['/usr/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm'],
  pdftocairo: ['/usr/bin/pdftocairo', '/usr/local/bin/pdftocairo', '/opt/homebrew/bin/pdftocairo'],
  pdftotext: ['/usr/bin/pdftotext', '/usr/local/bin/pdftotext', '/opt/homebrew/bin/pdftotext'],
  pdftops: ['/usr/bin/pdftops', '/usr/local/bin/pdftops', '/opt/homebrew/bin/pdftops'],
  rsvgConvert: ['/usr/bin/rsvg-convert', '/usr/local/bin/rsvg-convert', '/opt/homebrew/bin/rsvg-convert'],
  dcrawEmu: ['/usr/bin/dcraw_emu', '/usr/local/bin/dcraw_emu', '/opt/homebrew/bin/dcraw_emu'],
  dcrawEmuHe: ['/usr/local/bin/dcraw_emu_he', '/opt/libraw-he/bin/dcraw_emu'],
  ps2pdf: ['/usr/bin/ps2pdf', '/usr/local/bin/ps2pdf', '/opt/homebrew/bin/ps2pdf'],
  gxps: ['/usr/local/bin/gxps', '/usr/bin/gxps', '/opt/homebrew/bin/gxps'],
  ddjvu: ['/usr/local/bin/ddjvu', '/usr/bin/ddjvu', '/opt/homebrew/bin/ddjvu'],
  ebookConvert: ['/usr/bin/ebook-convert', '/usr/local/bin/ebook-convert', '/opt/homebrew/bin/ebook-convert'],
  pandoc: ['/usr/local/bin/pandoc', '/usr/bin/pandoc', '/opt/homebrew/bin/pandoc'],
  cadkit: ['/usr/local/bin/cadkit', '/usr/bin/cadkit', '/opt/homebrew/bin/cadkit'],
  tesseract: ['/usr/bin/tesseract', '/usr/local/bin/tesseract', '/opt/homebrew/bin/tesseract'],
};

const SAFE_ALPHANUMERIC_REGEX = /^[a-zA-Z0-9.-]{1,16}$/;

export function validateFormat(format: string): string {
  const sanitized = format.trim().toLowerCase();
  if (!SAFE_ALPHANUMERIC_REGEX.test(sanitized)) throw new Error(`Invalid format identifier: "${format}"`);
  return sanitized;
}

const BINARY_CACHE_TTL_MS = 60_000;
const SYSTEM_BINARY_PREFIXES = ['/usr/', '/opt/', '/bin/', '/Applications/'];
const resolvedBinaryCache = new Map<string, { resolved: string | null; expiresAt: number }>();

/** Clears cached native binary locations for dynamic environment overrides. */
export function resetNativeBinaryCache(): void { resolvedBinaryCache.clear(); }

function isCachedBinaryValid(resolved: string): boolean {
  return SYSTEM_BINARY_PREFIXES.some((prefix) => resolved.startsWith(prefix)) || fs.existsSync(resolved);
}

export function resolveBinary(candidates: string[], envOverride?: string): string | null {
  const usable = (candidate: string): boolean => path.isAbsolute(candidate) && fs.existsSync(candidate);
  const now = Date.now();
  if (envOverride !== undefined && envOverride !== '' && envOverride !== 'undefined') {
    const overrideKey = `override\0${envOverride}`;
    const cached = resolvedBinaryCache.get(overrideKey);
    if (cached && cached.expiresAt > now && cached.resolved !== null && isCachedBinaryValid(cached.resolved)) return cached.resolved;
    const found = usable(envOverride) ? envOverride : null;
    if (found !== null) resolvedBinaryCache.set(overrideKey, { resolved: found, expiresAt: now + BINARY_CACHE_TTL_MS });
    else resolvedBinaryCache.delete(overrideKey);
    return found;
  }
  const cacheKey = `${candidates.join('|')}\0${readConfigVar('PATH') ?? ''}`;
  const cached = resolvedBinaryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    if (cached.resolved === null) return null;
    if (isCachedBinaryValid(cached.resolved)) return cached.resolved;
  }
  const found = candidates.find(usable) ?? null;
  resolvedBinaryCache.set(cacheKey, { resolved: found, expiresAt: now + BINARY_CACHE_TTL_MS });
  return found;
}

/** Native CLIs a health check can ask about, keyed as in BINARY_PATHS. */
export type NativeBinaryName =
  | 'soffice' | 'ffmpeg' | 'ffprobe' | 'p7zip' | 'pdftoppm' | 'pdftotext' | 'tesseract'
  | 'ps2pdf' | 'gxps' | 'ddjvu' | 'rsvgConvert' | 'dcrawEmu' | 'dcrawEmuHe' | 'ebookConvert' | 'pandoc' | 'cadkit';

/** The environment variable that overrides each native CLI's location. */
const BINARY_ENV_VARS = {
  soffice: 'SOFFICE_PATH', ffmpeg: 'FFMPEG_PATH', ffprobe: 'FFPROBE_PATH', p7zip: 'P7ZIP_PATH',
  pdfinfo: 'PDFINFO_PATH', pdftoppm: 'PDFTOPPM_PATH', pdftocairo: 'PDFTOCAIRO_PATH', pdftotext: 'PDFTOTEXT_PATH', pdftops: 'PDFTOPS_PATH',
  tesseract: 'TESSERACT_PATH', ps2pdf: 'PS2PDF_PATH', gxps: 'GXPS_PATH', ddjvu: 'DDJVU_PATH',
  rsvgConvert: 'RSVG_CONVERT_PATH', dcrawEmu: 'DCRAW_EMU_PATH', dcrawEmuHe: 'DCRAW_EMU_HE_PATH', ebookConvert: 'EBOOK_CONVERT_PATH', pandoc: 'PANDOC_PATH',
  cadkit: 'CADKIT_PATH',
} as const satisfies Record<string, ConfigName>;

export type BinaryKey = keyof typeof BINARY_ENV_VARS;

/** Resolves any binary in `BINARY_PATHS` with its validated environment override read dynamically. */
export function resolveBinaryFor(name: BinaryKey): string | null {
  return resolveBinary(BINARY_PATHS[name], readConfigVar(BINARY_ENV_VARS[name]));
}

/**
 * Where the worker finds a native CLI: the environment override when one is set, otherwise the
 * fixed install locations, or null. Reads the environment on every call and runs nothing.
 */
export function resolveNativeBinary(name: NativeBinaryName): string | null {
  return resolveBinaryFor(name);
}

/**
 * Checks availability of native conversion engines in the execution environment.
 */
export function probeNativeEngines(): {
  soffice: boolean;
  ffmpeg: boolean;
  p7zip: boolean;
  pdftoppm: boolean;
  pdftotext: boolean;
  tesseract: boolean;
  dcrawEmu: boolean;
  ebookConvert: boolean;
  hardwareAcceleration?: HardwareAccelerationCapabilities;
} {
  const ffmpegPath = resolveBinaryFor('ffmpeg');
  return {
    soffice: resolveBinaryFor('soffice') !== null,
    ffmpeg: ffmpegPath !== null,
    p7zip: resolveBinaryFor('p7zip') !== null,
    pdftoppm: resolveBinaryFor('pdftoppm') !== null,
    pdftotext: resolveBinaryFor('pdftotext') !== null,
    tesseract: resolveBinaryFor('tesseract') !== null,
    dcrawEmu: resolveBinaryFor('dcrawEmu') !== null,
    ebookConvert: resolveBinaryFor('ebookConvert') !== null,
    hardwareAcceleration: probeHardwareAcceleration(ffmpegPath),
  };
}


/** Deletes an engine's temporary output file unless it is the destination the caller asked for. */
export function discardPersistedOutput(filePath: string | undefined, input: Buffer | WorkerVfsPayload, options: WorkerEngineOptions): void {
  if (!filePath) return;
  const requestedOutput = (Buffer.isBuffer(input) ? undefined : input.outputPath) || (options as { outputPath?: string }).outputPath;
  if (filePath === requestedOutput) return;
  fs.rmSync(filePath, { force: true });
}
