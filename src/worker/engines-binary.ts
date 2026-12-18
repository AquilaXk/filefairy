import fs from 'node:fs';
import path from 'node:path';
import { SEVEN_ZIP_BINARY_CANDIDATES } from '../lib/conversions/archive';
import { probeHardwareAcceleration, type HardwareAccelerationCapabilities } from '../lib/conversions/media-ffmpeg-args';
import type { WorkerEngineOptions, WorkerVfsPayload } from './worker-types';

// Fixed standard locations for native CLI binaries (hardened against injection)
export const BINARY_PATHS: Record<string, string[]> = {
  soffice: [...(process.env.SOFFICE_PATH ? [process.env.SOFFICE_PATH] : []), '/usr/bin/soffice', '/usr/local/bin/soffice', '/opt/homebrew/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'],
  ffmpeg: [...(process.env.FFMPEG_PATH ? [process.env.FFMPEG_PATH] : []), '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg'],
  // Same names and order as the library (7zz first, then the p7zip names). 7zr reads 7z only, and the worker also needs zip, tar and rar, so it is not a candidate here.
  p7zip: [...(process.env.P7ZIP_PATH ? [process.env.P7ZIP_PATH] : []), ...SEVEN_ZIP_BINARY_CANDIDATES.filter((candidate) => !candidate.endsWith('/7zr'))],
  ffprobe: [...(process.env.FFPROBE_PATH ? [process.env.FFPROBE_PATH] : []), '/usr/bin/ffprobe', '/usr/local/bin/ffprobe', '/opt/homebrew/bin/ffprobe'],
  pdfinfo: [...(process.env.PDFINFO_PATH ? [process.env.PDFINFO_PATH] : []), '/usr/bin/pdfinfo', '/usr/local/bin/pdfinfo', '/opt/homebrew/bin/pdfinfo'],
  pdftoppm: [...(process.env.PDFTOPPM_PATH ? [process.env.PDFTOPPM_PATH] : []), '/usr/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm'],
  pdftocairo: [...(process.env.PDFTOCAIRO_PATH ? [process.env.PDFTOCAIRO_PATH] : []), '/usr/bin/pdftocairo', '/usr/local/bin/pdftocairo', '/opt/homebrew/bin/pdftocairo'],
  pdftotext: [...(process.env.PDFTOTEXT_PATH ? [process.env.PDFTOTEXT_PATH] : []), '/usr/bin/pdftotext', '/usr/local/bin/pdftotext', '/opt/homebrew/bin/pdftotext'],
  pdftops: [...(process.env.PDFTOPS_PATH ? [process.env.PDFTOPS_PATH] : []), '/usr/bin/pdftops', '/usr/local/bin/pdftops', '/opt/homebrew/bin/pdftops'],
  rsvgConvert: [...(process.env.RSVG_CONVERT_PATH ? [process.env.RSVG_CONVERT_PATH] : []), '/usr/bin/rsvg-convert', '/usr/local/bin/rsvg-convert', '/opt/homebrew/bin/rsvg-convert'],
  dcrawEmu: [...(process.env.DCRAW_EMU_PATH ? [process.env.DCRAW_EMU_PATH] : []), '/usr/bin/dcraw_emu', '/usr/local/bin/dcraw_emu', '/opt/homebrew/bin/dcraw_emu'],
  dcrawEmuHe: [...(process.env.DCRAW_EMU_HE_PATH ? [process.env.DCRAW_EMU_HE_PATH] : []), '/usr/local/bin/dcraw_emu_he', '/opt/libraw-he/bin/dcraw_emu'],
  ps2pdf: [...(process.env.PS2PDF_PATH ? [process.env.PS2PDF_PATH] : []), '/usr/bin/ps2pdf', '/usr/local/bin/ps2pdf', '/opt/homebrew/bin/ps2pdf'],
  gxps: [...(process.env.GXPS_PATH ? [process.env.GXPS_PATH] : []), '/usr/local/bin/gxps', '/usr/bin/gxps', '/opt/homebrew/bin/gxps'],
  ddjvu: [...(process.env.DDJVU_PATH ? [process.env.DDJVU_PATH] : []), '/usr/local/bin/ddjvu', '/usr/bin/ddjvu', '/opt/homebrew/bin/ddjvu'],
  ebookConvert: [...(process.env.EBOOK_CONVERT_PATH ? [process.env.EBOOK_CONVERT_PATH] : []), '/usr/bin/ebook-convert', '/usr/local/bin/ebook-convert', '/opt/homebrew/bin/ebook-convert'],
  pandoc: [...(process.env.PANDOC_PATH ? [process.env.PANDOC_PATH] : []), '/usr/local/bin/pandoc', '/usr/bin/pandoc', '/opt/homebrew/bin/pandoc'],
  cadkit: [...(process.env.CADKIT_PATH ? [process.env.CADKIT_PATH] : []), '/usr/local/bin/cadkit', '/usr/bin/cadkit', '/opt/homebrew/bin/cadkit'],
  tesseract: [...(process.env.TESSERACT_PATH ? [process.env.TESSERACT_PATH] : []), '/usr/bin/tesseract', '/usr/local/bin/tesseract', '/opt/homebrew/bin/tesseract'],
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
  const cacheKey = `${candidates.join('|')}\0${process.env.PATH ?? ''}`;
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
const NATIVE_BINARY_ENV_VARS: Readonly<Record<NativeBinaryName, string>> = {
  soffice: 'SOFFICE_PATH', ffmpeg: 'FFMPEG_PATH', ffprobe: 'FFPROBE_PATH', p7zip: 'P7ZIP_PATH', pdftoppm: 'PDFTOPPM_PATH',
  pdftotext: 'PDFTOTEXT_PATH', tesseract: 'TESSERACT_PATH', ps2pdf: 'PS2PDF_PATH', gxps: 'GXPS_PATH', ddjvu: 'DDJVU_PATH',
  rsvgConvert: 'RSVG_CONVERT_PATH', dcrawEmu: 'DCRAW_EMU_PATH', dcrawEmuHe: 'DCRAW_EMU_HE_PATH', ebookConvert: 'EBOOK_CONVERT_PATH', pandoc: 'PANDOC_PATH',
  cadkit: 'CADKIT_PATH',
};

/**
 * Where the worker finds a native CLI: the environment override when one is set, otherwise the
 * fixed install locations, or null. Reads the environment on every call and runs nothing.
 */
export function resolveNativeBinary(name: NativeBinaryName): string | null {
  return resolveBinary(BINARY_PATHS[name], process.env[NATIVE_BINARY_ENV_VARS[name]]);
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
  const ffmpegPath = resolveBinary(BINARY_PATHS.ffmpeg, process.env.FFMPEG_PATH);
  return {
    soffice: resolveBinary(BINARY_PATHS.soffice, process.env.SOFFICE_PATH) !== null,
    ffmpeg: ffmpegPath !== null,
    p7zip: resolveBinary(BINARY_PATHS.p7zip, process.env.P7ZIP_PATH) !== null,
    pdftoppm: resolveBinary(BINARY_PATHS.pdftoppm, process.env.PDFTOPPM_PATH) !== null,
    pdftotext: resolveBinary(BINARY_PATHS.pdftotext, process.env.PDFTOTEXT_PATH) !== null,
    tesseract: resolveBinary(BINARY_PATHS.tesseract, process.env.TESSERACT_PATH) !== null,
    dcrawEmu: resolveBinary(BINARY_PATHS.dcrawEmu, process.env.DCRAW_EMU_PATH) !== null,
    ebookConvert: resolveBinary(BINARY_PATHS.ebookConvert, process.env.EBOOK_CONVERT_PATH) !== null,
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
