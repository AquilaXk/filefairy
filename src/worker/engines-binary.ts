import fs from 'node:fs';
import path from 'node:path';
import { SEVEN_ZIP_BINARY_CANDIDATES } from '../lib/conversions/archive';
import { readConfigVar, type ConfigName } from '../lib/config';
import type { EngineId } from '../lib/conversions/engine-ids';
import { probeHardwareAcceleration, type HardwareAccelerationCapabilities } from '../lib/conversions/media-ffmpeg-args';
import { activeBinaryOverride } from '../lib/runtime/binary-overrides';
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

export type EngineBinaryRequirement =
  | {
      readonly key: BinaryKey;
      /** Executable names tried in a version directory, first match wins. */
      readonly names: readonly string[];
    }
  | {
      /** Environment variable override name when not mapped via `BINARY_ENV_VARS`. */
      readonly envVar: string;
      /** Executable names tried in a version directory, first match wins. */
      readonly names: readonly string[];
    };

/** Programs that make up one engine, for a co-installed second version under `ENGINE_VERSIONS_ROOT`. */
export const ENGINE_VERSION_BINARIES: Partial<Record<EngineId, readonly EngineBinaryRequirement[]>> = {
  libreoffice: [{ key: 'soffice', names: ['soffice'] }],
  ffmpeg: [{ key: 'ffmpeg', names: ['ffmpeg'] }, { key: 'ffprobe', names: ['ffprobe'] }],
  poppler: [
    { key: 'pdfinfo', names: ['pdfinfo'] },
    { key: 'pdftoppm', names: ['pdftoppm'] },
    { key: 'pdftocairo', names: ['pdftocairo'] },
    { key: 'pdftotext', names: ['pdftotext'] },
    { key: 'pdftops', names: ['pdftops'] },
  ],
  '7zip': [{ key: 'p7zip', names: ['7zz', '7z', '7za', '7zr'] }],
  ghostscript: [{ key: 'ps2pdf', names: ['ps2pdf'] }],
  ghostxps: [{ key: 'gxps', names: ['gxps'] }],
  djvulibre: [
    { key: 'ddjvu', names: ['ddjvu'] },
    { envVar: 'DJVUSED_PATH', names: ['djvused'] },
  ],
  calibre: [{ key: 'ebookConvert', names: ['ebook-convert'] }],
  pandoc: [{ key: 'pandoc', names: ['pandoc'] }],
  librsvg: [{ key: 'rsvgConvert', names: ['rsvg-convert'] }],
};

/** Default root directory where co-installed engine versions live: `<root>/<engine>/<label>/<program>`. */
export const DEFAULT_ENGINE_VERSIONS_ROOT = '/opt/easyconvert/engine-versions';

/** Resolves the co-installed engine versions root, allowing override via `ENGINE_VERSIONS_ROOT`. */
export function resolveEngineVersionsRoot(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const configured = env.ENGINE_VERSIONS_ROOT?.trim();
  return configured && path.isAbsolute(configured) ? configured : DEFAULT_ENGINE_VERSIONS_ROOT;
}

/** Where co-installed engine versions live: `<root>/<engine>/<label>/<program>`. */
export const ENGINE_VERSIONS_ROOT = resolveEngineVersionsRoot();

export interface EngineVersionBinaries {
  /** Environment-variable path overrides consumed by `resolveBinaryFor` and the library resolvers. */
  readonly overrides: Readonly<Record<string, string>>;
  /** The binary of this version that reports its own version. */
  readonly probeBinary: string;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The programs of one engine version installed in `directory`, or null when a required program is absent. */
export function versionDirectoryBinaries(id: EngineId, directory: string): EngineVersionBinaries | null {
  const requirements = ENGINE_VERSION_BINARIES[id];
  if (requirements === undefined || requirements.length === 0) return null;
  const overrides: Record<string, string> = {};
  let probeBinary: string | undefined;
  for (const requirement of requirements) {
    for (const name of requirement.names) {
      const candidate = path.join(directory, name);
      if (!isExecutableFile(candidate)) continue;
      const envKey = 'key' in requirement ? BINARY_ENV_VARS[requirement.key] : requirement.envVar;
      overrides[envKey] = candidate;
      if (requirement === requirements[0]) probeBinary = candidate;
      break;
    }
  }
  return probeBinary === undefined ? null : { overrides, probeBinary };
}

/** Resolves any binary in `BINARY_PATHS` with its validated environment override (or active version override) read dynamically. */
export function resolveBinaryFor(name: BinaryKey): string | null {
  const selected = activeBinaryOverride(BINARY_ENV_VARS[name]);
  if (selected !== undefined) return resolveBinary([], selected);
  return resolveBinary(BINARY_PATHS[name] ?? [], readConfigVar(BINARY_ENV_VARS[name]));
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
