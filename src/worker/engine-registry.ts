import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pkg from '../../package.json';
import { FORMAT_REGISTRY } from '../lib/registry';
import { engineSourceFormat } from '../lib/format-aliases';
import { SandboxedProcessError } from '../lib/security/process-sandbox';
import { launchSandboxedBinary } from '../lib/security/sandbox-launcher';
import { isCalibreOnlyPair } from '../lib/conversions/calibre-ebook-targets';
import { isPandocPair } from '../lib/conversions/pandoc-pairs';
import { BUILT_IN_ENGINE, ENGINE_IDS, ENGINE_NAMES, isEngineId, type EngineId } from '../lib/conversions/engine-ids';
import { requiresNativeEngine } from '../lib/conversions/native-engine-pairs';
import { isArchiveRoutePair, isMediaRoutePair } from '../lib/conversions/route-formats';
import { RAW_CAMERA_FORMATS } from '../lib/conversions/raw-formats';
import { isSubtitlePair } from '../lib/conversions/subtitle';
import { EngineNotOfferedError, EngineVersionNotOfferedError } from '../lib/conversions/engine-errors';
import { EngineUnavailableError, type ConversionOptions } from '../lib/types';
import { resolveNativeBinary, type NativeBinaryName } from './engines';
import {
  ENGINE_VERSIONS_ROOT,
  ENGINE_VERSION_BINARIES,
  versionDirectoryBinaries,
  type EngineVersionBinaries,
} from './engines-binary';
import {
  ARCHIVE_EXTRACT_FORMATS,
  ARCHIVE_TARGET_FORMATS,
  IN_PROCESS_RAW_SENSOR_FORMATS,
  ILLUSTRATOR_FORMAT,
  OFFICE_NATIVE_RESAVE_FORMATS,
  PRESENTATION_HTML_SOURCES,
  RAW_PACKAGING_TARGETS,
  SVG_SOURCE,
  HTML_TARGET,
  fixedPageEngineOf,
  isPdfChainTarget,
  isPdfSourceFormat,
} from './native-route-formats';
import { OFFICE_NATIVE_SOURCES, bridgeFormat, interchangeNeeded, isMarkupPageImagePair, officeSuiteWritesTarget, BIFF8_TARGET } from './office-suite-route';
import { siblingGhostscript } from './postscript-gs';
import { TEXT_PDF_SOURCES } from './text-pdf-route';
import { isChromeHtmlPdfAvailable, resolveCapturePrograms } from '../lib/capture/website-capture';
import { createLogger } from '../lib/logger';

const log = createLogger('worker/engine-registry');

/**
 * Which engines convert a pair, and the version of each as installed (docs/policy-decisions.md, entry 267).
 *
 * An engine is listed for a pair only where the worker has a route of it: the rules below read the same format tables as
 * `executeWorkerConversion` and `convertFile`, in the order those try their routes. A pair has at most one program and, where
 * the in-process converter converts it too, the converter as the second engine. The default is the engine that runs when a
 * request names none: the program when the pair has one and it is installed, the converter otherwise (and for text sources,
 * where the program takes only scripts the converter cannot shape).
 */

export interface PairEngine {
  id: EngineId;
  /** Whether this engine runs when a request names none. */
  default: boolean;
}

/** Sources of the media engine that the in-process converter also decodes, and the targets it writes without FFmpeg (WAV and FLAC). */
const PURE_MEDIA_SOURCES: ReadonlySet<string> = new Set(['wav', 'wave', 'aiff', 'aif', 'flac']);
const PURE_MEDIA_TARGETS: ReadonlySet<string> = new Set(['wav', 'flac']);
const SIGMA_RAW_SOURCE = 'x3f';
const PDF_TARGET = 'pdf';
const PDF_TEXT_TARGETS: ReadonlySet<string> = new Set(['txt', 'text']);
/** Text and markup sources the in-process converter renders to PDF unless the text needs the office suite's layout. */
const HTML_SOURCES: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml']);

/** FFmpeg reads and writes subtitles, calibre writes the ebook targets and reads the books no other engine reads, and pandoc writes LaTeX and reStructuredText: routes no other engine has. */
function subtitleOrEbookProgram(src: string, tgt: string): EngineId | undefined {
  if (isSubtitlePair(src, tgt)) return 'ffmpeg';
  if (isPandocPair(src, tgt)) return 'pandoc';
  return isCalibreOnlyPair(src, tgt) ? 'calibre' : undefined;
}

/** The office suite writes an interchange file, a Word 97 or RTF file bridged from a document, or a BIFF8 workbook; Poppler draws the page images of a text source. */
function bridgedProgram(src: string, tgt: string): EngineId | undefined {
  if (interchangeNeeded(src, tgt, isPdfChainTarget(tgt) || ARCHIVE_TARGET_FORMATS.has(tgt)) !== undefined) return 'libreoffice';
  if (bridgeFormat(src, tgt) !== undefined || (tgt === BIFF8_TARGET && src !== tgt)) return 'libreoffice';
  return isMarkupPageImagePair(src, tgt) ? 'poppler' : undefined;
}

/** PostScript, XPS and DjVu are drawn by the program of their own; an Illustrator file is a PDF that Poppler draws, or a PostScript program the interpreter draws. */
function fixedPageProgram(src: string, tgt: string): EngineId | undefined {
  const fixedPage = fixedPageEngineOf(src);
  if (fixedPage && (tgt === PDF_TARGET || isPdfChainTarget(tgt))) return fixedPage;
  return src === ILLUSTRATOR_FORMAT && isPdfChainTarget(tgt) ? 'poppler' : undefined;
}

/** The office suite writes the target in the pass that opens the source, renders a presentation's HTML, saves a drawing again, or renders text and HTML to PDF. */
function officeProgram(src: string, tgt: string): EngineId | undefined {
  const writes = OFFICE_NATIVE_SOURCES.has(src) && (officeSuiteWritesTarget(src, tgt) || isPdfChainTarget(tgt) || (PRESENTATION_HTML_SOURCES.has(src) && tgt === HTML_TARGET));
  const resaves = src === tgt && OFFICE_NATIVE_RESAVE_FORMATS.has(src);
  const rendersText = tgt === PDF_TARGET && TEXT_PDF_SOURCES.has(src);
  return writes || resaves || rendersText ? 'libreoffice' : undefined;
}

/** LibRaw decodes the camera files it opens (Sigma X3F it cannot); librsvg draws an SVG as a vector PDF. */
function pictureProgram(src: string, tgt: string): EngineId | undefined {
  if (RAW_CAMERA_FORMATS.has(src) && !RAW_PACKAGING_TARGETS.has(tgt) && src !== SIGMA_RAW_SOURCE) return 'libraw';
  return src === SVG_SOURCE && tgt === PDF_TARGET ? 'librsvg' : undefined;
}

/** The media engine runs FFmpeg for the pairs the archive engine does not take first. */
function mediaProgram(src: string, tgt: string): EngineId | undefined {
  const category = FORMAT_REGISTRY[src]?.category;
  return !isArchiveRoutePair(category, src, tgt) && isMediaRoutePair(category, tgt) ? 'ffmpeg' : undefined;
}

/** Poppler draws the pages of a PDF and reads its text; 7-Zip converts between the archives of its tables. */
function pdfOrArchiveProgram(src: string, tgt: string): EngineId | undefined {
  if (isPdfSourceFormat(src) && (isPdfChainTarget(tgt) || PDF_TEXT_TARGETS.has(tgt))) return 'poppler';
  return isNativeArchivePair(src, tgt) ? '7zip' : undefined;
}

/** The program that converts the pair, from the route the worker takes first; undefined when the in-process converter is the only engine. */
function programOf(src: string, tgt: string): EngineId | undefined {
  return (
    subtitleOrEbookProgram(src, tgt) ??
    bridgedProgram(src, tgt) ??
    fixedPageProgram(src, tgt) ??
    officeProgram(src, tgt) ??
    pictureProgram(src, tgt) ??
    mediaProgram(src, tgt) ??
    pdfOrArchiveProgram(src, tgt)
  );
}

/** The native 7-Zip route takes a pair of its tables, except Zstandard, which stock 7-Zip builds cannot open or create. */
function isNativeArchivePair(src: string, tgt: string): boolean {
  return ARCHIVE_EXTRACT_FORMATS.has(src) && ARCHIVE_TARGET_FORMATS.has(tgt) && !src.includes('zst') && !tgt.includes('zst');
}

/** Whether the in-process converter converts the pair when no program does. */
function converterConverts(src: string, tgt: string, program: EngineId | undefined): boolean {
  if (requiresNativeEngine(src, tgt)) return false;
  if (program === 'ffmpeg') return PURE_MEDIA_SOURCES.has(src) && PURE_MEDIA_TARGETS.has(tgt);
  if (program === 'libraw') return IN_PROCESS_RAW_SENSOR_FORMATS.has(src);
  // The in-process converter reads the text layer of a PDF, but draws no page: page images, SVG and PostScript need Poppler.
  if (program === 'poppler') return isPdfSourceFormat(src) && PDF_TEXT_TARGETS.has(tgt);
  if (program === 'calibre' || program === 'pandoc' || program === 'ghostscript' || program === 'ghostxps' || program === 'djvulibre') return false;
  if (program === '7zip') return isInProcessArchiveSource(src);
  return true;
}

/** Archive sources the in-process archive engine reads itself; the others need 7-Zip (`NATIVE_SEVEN_ZIP_SOURCES` of archive.ts, and RAR, which it reads only when stored). */
const IN_PROCESS_ARCHIVE_SOURCES: ReadonlySet<string> = new Set(['zip', '7z', 'tar', 'gz', 'gzip', 'tgz', 'tar.gz', 'bz2', 'bzip2', 'tbz2', 'tar.bz2', 'xz', 'txz', 'tar.xz']);
function isInProcessArchiveSource(src: string): boolean {
  return IN_PROCESS_ARCHIVE_SOURCES.has(src);
}

/** Whether the converter, not the program, runs first for the pair when a request names no engine. */
function converterRunsFirst(src: string, tgt: string, program: EngineId | undefined): boolean {
  if (program === 'libraw') return IN_PROCESS_RAW_SENSOR_FORMATS.has(src);
  // Plain text, Markdown and Hangul documents render in-process unless their script needs the office suite's layout.
  if (program === 'libreoffice' && tgt === PDF_TARGET && TEXT_PDF_SOURCES.has(src) && !HTML_SOURCES.has(src)) return true;
  return false;
}

/** The engines of a pair, the default first. Empty for a source or target the registry does not know. */
export function enginesForPair(source: string, target: string): PairEngine[] {
  const declared = source.toLowerCase();
  const tgt = target.toLowerCase();
  if (!FORMAT_REGISTRY[declared]?.targetFormats.includes(tgt)) return [];
  const src = engineSourceFormat(declared);
  const program = programOf(src, tgt);
  const converter = program === undefined || converterConverts(src, tgt, program);
  const ids: EngineId[] = [];
  if (program !== undefined) ids.push(program);
  if (converter) {
    if (converterRunsFirst(src, tgt, program) || program === undefined) ids.unshift(BUILT_IN_ENGINE);
    else ids.push(BUILT_IN_ENGINE);
  }
  if (tgt === PDF_TARGET && HTML_SOURCES.has(src)) ids.push('chrome');
  return ids.map((id, index) => ({ id, default: index === 0 }));
}

/** The programs the media engine and the in-process converter share: a result of a media pair that the converter returned was written by FFmpeg unless FFmpeg was off. */
export function engineOfResult(source: string, target: string, engineUsed: string | undefined, ffmpegRanInProcess: boolean): EngineId {
  const src = engineSourceFormat(source.toLowerCase());
  const tgt = target.toLowerCase();
  const program = programOf(src, tgt);
  if (engineUsed === 'native-calibre') return 'calibre';
  if (engineUsed === 'native-chrome') return 'chrome';
  if (engineUsed !== undefined && engineUsed !== 'internal-fallback' && engineUsed !== 'in-process-raw') return program ?? BUILT_IN_ENGINE;
  if (program === 'ffmpeg' && ffmpegRanInProcess) return 'ffmpeg';
  return BUILT_IN_ENGINE;
}

/** The version of the in-process converter: the release it ships in. */
const BUILT_IN_VERSION: string = pkg.version;

interface VersionProbe {
  /** The binary of the worker's table that reports the version, or a function that finds it. */
  binary: NativeBinaryName | 'ghostscript';
  args: readonly string[];
  /** The version is the first group of this pattern, read from the output of the program. */
  pattern: RegExp;
}

const VERSION_NUMBER = String.raw`(\d+(?:\.\d+)+)`;

/** The engines whose program prints its own version. */
type ProbedEngineId = Exclude<EngineId, 'easyconvert' | 'libraw' | 'chrome'>;
const CHROME_VERSION_PATTERN = new RegExp(`(?:Chromium|QtWebEngine) ${VERSION_NUMBER}`);

const VERSION_PROBES: Readonly<Record<ProbedEngineId, VersionProbe>> = {
  libreoffice: { binary: 'soffice', args: ['--version'], pattern: new RegExp(`LibreOffice ${VERSION_NUMBER}`) },
  ffmpeg: { binary: 'ffmpeg', args: ['-version'], pattern: new RegExp(`ffmpeg version n?${VERSION_NUMBER}`) },
  poppler: { binary: 'pdftoppm', args: ['-v'], pattern: new RegExp(`pdftoppm version ${VERSION_NUMBER}`) },
  '7zip': { binary: 'p7zip', args: [], pattern: new RegExp(String.raw`7-Zip (?:\(\w\) |\[\d+\] )?${VERSION_NUMBER}`) },
  ghostscript: { binary: 'ghostscript', args: ['--version'], pattern: new RegExp(`^${VERSION_NUMBER}`) },
  ghostxps: { binary: 'gxps', args: ['-h'], pattern: new RegExp(`Version: ${VERSION_NUMBER}`) },
  djvulibre: { binary: 'ddjvu', args: ['-help'], pattern: new RegExp(`DjVuLibre-${VERSION_NUMBER}`) },
  calibre: { binary: 'ebookConvert', args: ['--version'], pattern: new RegExp(`calibre ${VERSION_NUMBER}`) },
  pandoc: { binary: 'pandoc', args: ['--version'], pattern: new RegExp(`^pandoc ${VERSION_NUMBER}`) },
  librsvg: { binary: 'rsvgConvert', args: ['--version'], pattern: new RegExp(`version ${VERSION_NUMBER}`) },
};

/** The debian package that carries LibRaw's `dcraw_emu`, which prints no version: its version is the package's (the epoch and the release suffix cut). */
const LIBRAW_PACKAGE = 'libraw-bin';
const DPKG_STATUS_FILE = '/var/lib/dpkg/status';
const MAX_DPKG_STATUS_BYTES = 16 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BYTES = 64 * 1024;
/** A probe that could not run is asked again after this long; a version that was read is kept for the life of the process. */
const FAILED_PROBE_RETRY_MS = 60_000;
/** Default overall deadline for the non-blocking engine version probe run at worker startup. */
export const STARTUP_ENGINE_PROBE_TIMEOUT_MS = 15_000;
const MAX_STARTUP_ENGINE_PROBE_TIMEOUT_MS = 60_000;

interface ProbeState {
  version?: string;
  failedAt?: number;
  pending?: Promise<string | undefined>;
}
const probes = new Map<string, ProbeState>();

function binaryOf(probe: VersionProbe): string | null {
  if (probe.binary !== 'ghostscript') return resolveNativeBinary(probe.binary);
  const ps2pdf = resolveNativeBinary('ps2pdf');
  return ps2pdf === null ? null : siblingGhostscript(ps2pdf);
}

async function runProbeCommand(
  binary: string,
  args: readonly string[],
  pattern: RegExp,
  options: { readDirs?: readonly string[]; extraEnv?: Readonly<Record<string, string>>; allowNonZeroOutput?: boolean } = {}
): Promise<string | undefined> {
  let probeDir: string | undefined;
  let output: string;
  try {
    probeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easyconvert-probe-'));
    const result = await launchSandboxedBinary(binary, [...args], {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BYTES,
      networkIsolated: true,
      cwd: probeDir,
      workDir: null,
      ...(options.readDirs ? { readDirs: options.readDirs } : {}),
      env: {
        HOME: probeDir,
        TMPDIR: probeDir,
        XDG_CACHE_HOME: probeDir,
        XDG_CONFIG_HOME: probeDir,
        ...options.extraEnv,
      },
      expectedOutputBytes: 4096,
      autoStart: false,
      preferDirect: true,
    });
    output = `${result.stdout.toString('utf-8')}\n${result.stderr.toString('utf-8')}`;
  } catch (err) {
    if (!options.allowNonZeroOutput || !(err instanceof SandboxedProcessError) || err.spawnErrorCode !== undefined) {
      return undefined;
    }
    output = `${err.stdout}\n${err.stderr}`;
  } finally {
    if (probeDir !== undefined) {
      await fs.promises.rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return pattern.exec(output)?.[1];
}

function runVersionProbe(binary: string, probe: VersionProbe): Promise<string | undefined> {
  return runProbeCommand(binary, probe.args, probe.pattern, { allowNonZeroOutput: true });
}

/** The version of a package in dpkg's status file, as the upstream release (`4:0.21.4-2` is `0.21.4`); undefined without dpkg or the package. */
export function debianPackageVersion(name: string, statusFile = DPKG_STATUS_FILE): string | undefined {
  let status: string;
  try {
    const stat = fs.statSync(statusFile);
    if (!stat.isFile() || stat.size > MAX_DPKG_STATUS_BYTES) return undefined;
    status = fs.readFileSync(statusFile, 'utf-8');
  } catch {
    return undefined;
  }
  for (const stanza of status.split('\n\n')) {
    if (!stanza.startsWith(`Package: ${name}\n`)) continue;
    const version = /^Version: (?:\d+:)?(\d+(?:\.\d+)+)/m.exec(stanza)?.[1];
    if (version !== undefined) return version;
  }
  return undefined;
}

function runChromeVersionProbe(python: string, driver: string): Promise<string | undefined> {
  return runProbeCommand(python, ['-I', driver, '--version'], CHROME_VERSION_PATTERN, {
    readDirs: [driver],
    extraEnv: { PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' },
  });
}

function cachedVersionProbe(key: string, run: () => Promise<string | undefined>): Promise<string | undefined> {
  let state = probes.get(key);
  if (state === undefined) {
    state = {};
    probes.set(key, state);
  }
  if (state.version !== undefined) return Promise.resolve(state.version);
  if (state.pending !== undefined) return state.pending;
  if (state.failedAt !== undefined && Date.now() - state.failedAt < FAILED_PROBE_RETRY_MS) {
    return Promise.resolve(undefined);
  }
  const settled = state;
  settled.pending = run()
    .catch(() => undefined)
    .then((version) => {
      if (version === undefined) settled.failedAt = Date.now();
      else settled.version = version;
      return version;
    })
    .finally(() => {
      settled.pending = undefined;
    });
  return settled.pending;
}

/** Where an engine's program is installed, or null; the in-process converter is always there. */
function programPath(id: EngineId): string | null {
  if (id === BUILT_IN_ENGINE) return 'in-process';
  if (id === 'libraw') return resolveNativeBinary('dcrawEmu');
  if (id === 'chrome') return isChromeHtmlPdfAvailable() ? (resolveCapturePrograms()?.driver ?? null) : null;
  return binaryOf(VERSION_PROBES[id]);
}

/** Whether the program of the engine is installed here (the converter always is). */
export function isEngineInstalled(id: EngineId): boolean {
  return programPath(id) !== null;
}

async function installedEngineVersionForBinary(id: EngineId, binary: string | null): Promise<string | undefined> {
  if (id === BUILT_IN_ENGINE) return BUILT_IN_VERSION;
  if (binary === null) return undefined;
  if (id === 'libraw') {
    const key = `${id}|${binary}`;
    const known = probes.get(key);
    if (known?.version !== undefined) return known.version;
    const version = debianPackageVersion(LIBRAW_PACKAGE);
    if (version !== undefined) probes.set(key, { version });
    return version;
  }
  if (id === 'chrome') {
    const programs = resolveCapturePrograms();
    if (programs === null) return undefined;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(programs.driver);
    } catch {
      return undefined;
    }
    const key = `${id}|${programs.python}|${programs.driver}|${stat.size}|${stat.mtimeMs}`;
    return cachedVersionProbe(key, () => runChromeVersionProbe(programs.python, programs.driver));
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(binary);
  } catch {
    return undefined;
  }
  const key = `${id}|${binary}|${stat.size}|${stat.mtimeMs}`;
  return cachedVersionProbe(key, () => runVersionProbe(binary, VERSION_PROBES[id]));
}

/** Most co-installed versions of one engine read under `ENGINE_VERSIONS_ROOT`. */
const MAX_ALTERNATE_ENGINE_VERSIONS = 16;

/** Forgets what the probes read (tests that point a program at another file). */
export function resetEngineVersionProbes(): void {
  probes.clear();
}

export interface EngineVersionInfo {
  /** Exact version string to send as `options.engineVersion`. */
  version: string;
  /** Whether this version runs when a request names the engine without `options.engineVersion`. */
  default: boolean;
  /** Whether this version is the newest installed release of the engine. */
  latest: boolean;
}

/** One installed version, with the path overrides that run it when it is a co-installed alternate. */
export interface InstalledEngineVersion extends EngineVersionInfo {
  readonly binaryOverrides?: Readonly<Record<string, string>>;
}

function compareEngineVersions(first: string, second: string): number {
  const parts = (version: string): number[] =>
    version
      .split(/[^0-9]+/)
      .filter((part) => part !== '')
      .slice(0, 4)
      .map(Number);
  const left = parts(first);
  const right = parts(second);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return first.localeCompare(second);
}

function alternateVersionDirectories(id: EngineId, versionsRoot: string): string[] {
  if (ENGINE_VERSION_BINARIES[id] === undefined) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(versionsRoot, id), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((first, second) => first.localeCompare(second))
    .slice(0, MAX_ALTERNATE_ENGINE_VERSIONS)
    .map((name) => path.join(versionsRoot, id, name));
}

/**
 * Every installed version of an engine with its `default` and `latest` flags. The primary program (the environment
 * path or the fixed install location) is the default; co-installed programs under `versionsRoot/<engine>/<label>/`
 * are probed too when a pair needs a second version (docs/policy-decisions.md, entries 267 and 543).
 */
async function installedEngineVersionEntries(id: EngineId, versionsRoot = ENGINE_VERSIONS_ROOT): Promise<InstalledEngineVersion[]> {
  if (id === BUILT_IN_ENGINE) return [{ version: BUILT_IN_VERSION, default: true, latest: true }];
  if (id === 'libraw') {
    const version = await installedEngineVersionForBinary(id, programPath(id));
    return buildEngineVersions(version).map((entry) => ({ ...entry }));
  }
  const primaryBinary = programPath(id);
  const primaryVersion = primaryBinary === null ? undefined : await installedEngineVersionForBinary(id, primaryBinary);
  const byVersion = new Map<string, { version: string; overrides?: Readonly<Record<string, string>> }>();
  if (primaryVersion !== undefined) byVersion.set(primaryVersion, { version: primaryVersion });
  for (const directory of alternateVersionDirectories(id, versionsRoot)) {
    const binaries: EngineVersionBinaries | null = versionDirectoryBinaries(id, directory);
    if (binaries === null) continue;
    const version = await installedEngineVersionForBinary(id, binaries.probeBinary);
    if (version === undefined || byVersion.has(version)) continue;
    byVersion.set(version, { version, overrides: binaries.overrides });
  }
  if (byVersion.size === 0) return [];
  const ordered = [...byVersion.values()].sort((first, second) => compareEngineVersions(second.version, first.version));
  const latest = ordered[0];
  if (!latest) return [];
  const latestVersion = latest.version;
  const defaultVersion = primaryVersion !== undefined && byVersion.has(primaryVersion) ? primaryVersion : latestVersion;
  return ordered.map((entry) => ({
    version: entry.version,
    default: entry.version === defaultVersion,
    latest: entry.version === latestVersion,
    ...(entry.overrides === undefined ? {} : { binaryOverrides: entry.overrides }),
  }));
}

/** The installed versions of an engine, newest first, with `default` and `latest` flags. */
export async function installedEngineVersions(
  id: EngineId,
  options: { versionsRoot?: string } = {}
): Promise<EngineVersionInfo[]> {
  return (await installedEngineVersionEntries(id, options.versionsRoot)).map(({ version, default: isDefault, latest }) => ({
    version,
    default: isDefault,
    latest,
  }));
}

/** The default installed version of an engine, read once from the program and kept; undefined when not installed or unreadable. */
export async function installedEngineVersion(id: EngineId): Promise<string | undefined> {
  if (id === BUILT_IN_ENGINE) return BUILT_IN_VERSION;
  const entries = await installedEngineVersionEntries(id);
  return (entries.find((entry) => entry.default) ?? entries[0])?.version;
}

/** Builds the version list for an engine from one version string or from a list already carrying the flags. */
export function buildEngineVersions(version: string | undefined): EngineVersionInfo[];
export function buildEngineVersions(versions: readonly EngineVersionInfo[] | undefined): EngineVersionInfo[];
export function buildEngineVersions(input: string | readonly EngineVersionInfo[] | undefined): EngineVersionInfo[] {
  if (Array.isArray(input)) {
    return input.map((entry) => ({ version: entry.version, default: entry.default, latest: entry.latest }));
  }
  const trimmed = (input as string | undefined)?.trim();
  return !trimmed ? [] : [{ version: trimmed, default: true, latest: true }];
}

export interface EngineDescription {
  id: EngineId;
  name: string;
  /** Whether the program is installed on this deployment. */
  installed: boolean;
  /** The default installed version; absent when the engine is not installed or its program prints none. */
  version?: string;
  /** Installed versions of this engine with `default` and `latest` flags. Empty when absent or unreadable. */
  versions: EngineVersionInfo[];
}

/** Every engine with its installed versions, in the order of `ENGINE_IDS`. */
export async function describeEngines(options: { versionsRoot?: string } = {}): Promise<EngineDescription[]> {
  return Promise.all(ENGINE_IDS.map(async (id) => {
    const binary = programPath(id);
    if (binary === null) {
      return {
        id,
        name: ENGINE_NAMES[id],
        installed: false,
        versions: [],
      };
    }
    const entries = await installedEngineVersionEntries(id, options.versionsRoot);
    const version = (entries.find((entry) => entry.default) ?? entries[0])?.version;
    return {
      id,
      name: ENGINE_NAMES[id],
      installed: true,
      ...(version === undefined ? {} : { version }),
      versions: buildEngineVersions(entries),
    };
  }));
}

export interface StartupEngineProbeLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

export interface StartupEngineProbeOptions {
  /** Overall deadline in milliseconds. Clamped to [1, 60000]; defaults to 15000. */
  timeoutMs?: number;
  /** Version probe function that returns the default version; kept for callers that probe one version. */
  probeVersion?: (id: EngineId) => Promise<string | undefined>;
  /** Installed version list probe function; defaults to `installedEngineVersions`. */
  probeVersions?: (id: EngineId) => Promise<readonly EngineVersionInfo[]>;
  /** Install check function; defaults to `isEngineInstalled`. */
  checkInstalled?: (id: EngineId) => boolean;
  /** Logger for summary and warnings; defaults to `console.log` and `console.warn`. */
  logger?: StartupEngineProbeLogger;
}

export interface StartupEngineProbeReport {
  engines: EngineDescription[];
  installedCount: number;
  probedVersionCount: number;
  missingVersionIds: EngineId[];
  failedIds: EngineId[];
  timedOutIds: EngineId[];
  timedOut: boolean;
  durationMs: number;
}

function clampStartupProbeTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return STARTUP_ENGINE_PROBE_TIMEOUT_MS;
  return Math.min(MAX_STARTUP_ENGINE_PROBE_TIMEOUT_MS, Math.max(1, Math.trunc(timeoutMs)));
}

function safeCheckInstalled(
  id: EngineId,
  checkInstalled: (engineId: EngineId) => boolean
): { installed: boolean; failed: boolean } {
  try {
    return { installed: Boolean(checkInstalled(id)), failed: false };
  } catch {
    return { installed: false, failed: true };
  }
}

/**
 * Probes every installed engine version at worker startup within a bounded deadline
 * (docs/policy-decisions.md, entry 543). Warms the in-process probe cache without blocking
 * job consumption; a throwing or hung engine is isolated, logged, and never crashes the worker.
 */
export async function probeEngineVersionsAtStartup(
  options: StartupEngineProbeOptions = {}
): Promise<StartupEngineProbeReport> {
  const timeoutMs = clampStartupProbeTimeout(options.timeoutMs);
  const probeVersions =
    options.probeVersions ??
    (options.probeVersion !== undefined
      ? async (id: EngineId) => buildEngineVersions(await options.probeVersion?.(id))
      : (id: EngineId) => installedEngineVersions(id));
  const checkInstalled = options.checkInstalled ?? isEngineInstalled;
  const logger: StartupEngineProbeLogger = options.logger ?? {
    info: (message) => log.info(message),
    warn: (message) => log.warn(message),
  };

  const startedAt = Date.now();
  const installedById = new Map<EngineId, boolean>();
  const versionsById = new Map<EngineId, EngineVersionInfo[]>();
  const failedSet = new Set<EngineId>();
  const settledSet = new Set<EngineId>();

  const tasks: Promise<void>[] = [];
  for (const id of ENGINE_IDS) {
    const check = safeCheckInstalled(id, checkInstalled);
    installedById.set(id, check.installed);
    if (check.failed) {
      failedSet.add(id);
      settledSet.add(id);
      continue;
    }
    if (!check.installed) {
      settledSet.add(id);
      continue;
    }
    const task = Promise.resolve()
      .then(() => probeVersions(id))
      .then((versions) => {
        const clean = buildEngineVersions(
          versions.filter((entry) => typeof entry.version === 'string' && entry.version.trim().length > 0).map((entry) => ({
            ...entry,
            version: entry.version.trim(),
          }))
        );
        if (clean.length > 0) versionsById.set(id, clean);
      })
      .catch(() => {
        failedSet.add(id);
      })
      .finally(() => {
        settledSet.add(id);
      });
    tasks.push(task);
  }

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    timedOut = await Promise.race([
      Promise.all(tasks).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const engines: EngineDescription[] = ENGINE_IDS.map((id) => {
    const installed = installedById.get(id) ?? false;
    const versions = versionsById.get(id) ?? [];
    const version = (versions.find((entry) => entry.default) ?? versions[0])?.version;
    return {
      id,
      name: ENGINE_NAMES[id],
      installed,
      ...(version === undefined ? {} : { version }),
      versions: buildEngineVersions(versions),
    };
  });

  const timedOutIds = ENGINE_IDS.filter((id) => !settledSet.has(id));
  const failedIds = ENGINE_IDS.filter((id) => failedSet.has(id));
  const missingVersionIds = ENGINE_IDS.filter(
    (id) => (installedById.get(id) ?? false) && !versionsById.has(id) && !failedSet.has(id) && settledSet.has(id)
  );
  const installedCount = engines.filter((entry) => entry.installed).length;
  const probedVersionCount = versionsById.size;
  const durationMs = Math.max(0, Date.now() - startedAt);
  const versionSummary = engines
    .filter((entry) => entry.version !== undefined)
    .map((entry) => `${entry.id}@${entry.version}`)
    .join(', ');

  logger.info(
    `[FileFairy OCI Worker] Engine version probe finished in ${durationMs}ms ` +
      `(${installedCount}/${ENGINE_IDS.length} installed, ${probedVersionCount} versioned): ${versionSummary || 'none'}.`
  );
  if (timedOut || failedIds.length > 0) {
    logger.warn(
      `[FileFairy OCI Worker] Engine version probe incomplete ` +
        `(timedOut: ${timedOutIds.join(', ') || 'none'}, failed: ${failedIds.join(', ') || 'none'}).`
    );
  }

  return {
    engines,
    installedCount,
    probedVersionCount,
    missingVersionIds,
    failedIds,
    timedOutIds,
    timedOut,
    durationMs,
  };
}

/** The engine a request chose for a pair, as validated, with the version's path overrides when it differs from the default. */
export interface EngineChoice {
  engine: EngineId;
  version?: string;
  binaryOverrides?: Readonly<Record<string, string>>;
}

/** What a request may carry about its engine: the two options. */
export type EngineChoiceOptions = Pick<ConversionOptions, 'engine' | 'engineVersion'>;

function offeredList(ids: readonly string[]): string {
  return ids.length === 0 ? 'none' : ids.join(', ');
}

/**
 * Checks the engine and the version a request names against the pair: the engine must be one the pair lists (`engine_not_offered`,
 * with the list), and the version must be the one installed (`engine_version_unavailable`, naming it). Returns undefined when the
 * request names neither, so the pair's default runs as it always did. A named engine whose program is not installed is the
 * missing-tool answer (503), as for any engine.
 */
export async function resolveEngineChoice(
  source: string,
  target: string,
  options: EngineChoiceOptions,
  validation: { checkLocalInstall?: boolean; versionsRoot?: string } = {}
): Promise<EngineChoice | undefined> {
  const { engine, engineVersion } = options;
  if (engine === undefined && engineVersion === undefined) return undefined;
  const offered = enginesForPair(source, target).map((entry) => entry.id);
  if (engine === undefined) {
    throw new EngineNotOfferedError(`engineVersion needs an engine: name one of the engines of the .${source} to .${target} conversion (${offeredList(offered)}).`, offered);
  }
  if (!isEngineId(engine) || !offered.includes(engine)) {
    const known = isEngineId(engine) ? `Engine '${engine}' does not convert` : `'${engine}' is not an engine that converts`;
    throw new EngineNotOfferedError(`${known} .${source} to .${target}; one of ${offeredList(offered)} does.`, offered);
  }
  let matched: InstalledEngineVersion | undefined;
  if (validation.checkLocalInstall !== false) {
    if (!isEngineInstalled(engine)) throw new EngineUnavailableError(ENGINE_NAMES[engine], 'the program is not installed on this deployment');
    matched = await matchInstalledVersion(engine, engineVersion, validation.versionsRoot);
  }
  if (engineVersion === undefined) return { engine };
  return {
    engine,
    version: matched?.version ?? engineVersion,
    ...(matched?.binaryOverrides === undefined ? {} : { binaryOverrides: matched.binaryOverrides }),
  };
}

/** Finds a requested version among the installed versions, or refuses it (`engine_version_unavailable`) naming them. */
async function matchInstalledVersion(
  engine: EngineId,
  requested: string | undefined,
  versionsRoot = ENGINE_VERSIONS_ROOT
): Promise<InstalledEngineVersion | undefined> {
  if (requested === undefined) return undefined;
  const entries = await installedEngineVersionEntries(engine, versionsRoot);
  const found = entries.find((entry) => entry.version === requested);
  if (found !== undefined) return found;
  const versions = entries.map((entry) => entry.version);
  let installed: string;
  if (versions.length === 0) installed = 'its version cannot be read, so no version can be named';
  else if (versions.length === 1) installed = `the installed version is ${versions[0]}`;
  else installed = `the installed versions are ${versions.join(', ')}`;
  const defaultVersion = (entries.find((entry) => entry.default) ?? entries[0])?.version;
  throw new EngineVersionNotOfferedError(`Engine '${engine}' has no version ${requested} here: ${installed}.`, engine, defaultVersion);
}

/**
 * The check of a request that cannot say its pair yet (a graph node reads the file an earlier node writes): the engine must be one
 * of the catalogue and the version the installed one. Whether the pair lists the engine is checked when the node runs.
 */
export async function checkEngineNamed(
  options: EngineChoiceOptions,
  validation: { checkLocalInstall?: boolean; versionsRoot?: string } = {}
): Promise<void> {
  const { engine, engineVersion } = options;
  if (engine === undefined && engineVersion === undefined) return;
  if (engine === undefined || !isEngineId(engine)) {
    throw new EngineNotOfferedError(`${engine === undefined ? 'engineVersion needs an engine' : `'${engine}' is not an engine`}: name one of ${ENGINE_IDS.join(', ')}.`, ENGINE_IDS);
  }
  if (validation.checkLocalInstall !== false) {
    await matchInstalledVersion(engine, engineVersion, validation.versionsRoot);
  }
}

