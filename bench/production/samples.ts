/**
 * Sample inputs of the production probe: one real file per source format. The corpus manifest of the real-world run
 * (bench/realworld/manifest.json, fetched and digest-checked by bench/realworld/fetch.ts) comes first; formats it has no file
 * for take a file committed under bench/corpus or tests/fixtures/golden, so the common formats it lacks (ODT, EPUB, SVG, TTF,
 * FLAC, DXF, Parquet) are still probed. Smaller files go first, so a run uploads little; a file under a kilobyte is a last resort.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { getAllFormats, getFormatByExtension } from '../../src/lib/registry';
import { parseToml10 } from '../../src/lib/toml/codec';
import { ensureSample, sha256 as remoteSha256, type PinnedFile, type RemoteManifest, type RemoteSample } from '../corpora';
import type { DiversityAxis, DiversityExpectation, DiversityManifest } from '../corpus/diversity';
import { ToolRunError } from '../errors';
import { ensureCached, testSampleCacheDirectory } from '../realworld/fetch';
import { FORMAT_ALIASES, remoteFormatOf } from '../realworld/format-coverage';
import { runTool } from '../tools';
import type { CorpusFile, CorpusManifest } from '../realworld/manifest';
import { MIN_REPRESENTATIVE_BYTES, maxSampleBytes, type ProbeMode } from './config';
import type { SampleRef, UnavailableSample } from './types';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
/** Committed folders searched for formats the corpus has no file of; the golden files are tiny and well formed. */
const FIXTURE_ROOTS = ['bench/corpus', 'tests/fixtures/golden'];
/** Names that are measurement data or ground-truth text labels of a test, not a file of the format they end in. */
const NOT_A_SAMPLE = /(truth|reference-decoded|manifest|provenance|\.gt\.txt$)/i;
const MPEG_TS_SYNC_BYTE = 0x47;
const MPEG_TS_PACKET_SIZE = 188;
const BDAV_TS_PACKET_SIZE = 192;

/**
 * Distinguishes a real MPEG-TS transport stream from TypeScript source scripts (`bench/corpus/*.ts`) that share the `.ts` extension.
 * Standard TS packets carry sync byte 0x47 every 188 bytes; BDAV/M2TS packets carry a 4-byte timestamp before 0x47 every 192 bytes.
 */
export function isMpegTsFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const probe = Buffer.alloc(BDAV_TS_PACKET_SIZE + 5);
    const read = fs.readSync(fd, probe, 0, probe.length, 0);
    if (read < 4) return false;
    if (probe[0] === MPEG_TS_SYNC_BYTE && (read <= MPEG_TS_PACKET_SIZE || probe[MPEG_TS_PACKET_SIZE] === MPEG_TS_SYNC_BYTE)) {
      return true;
    }
    if (read >= BDAV_TS_PACKET_SIZE + 5 && probe[4] === MPEG_TS_SYNC_BYTE && probe[BDAV_TS_PACKET_SIZE + 4] === MPEG_TS_SYNC_BYTE) {
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface SampleCandidate extends SampleRef {
  format: string;
  emptyInput: boolean;
  /** The real-world corpus file to fetch, remote benchmark sample to fetch, or path of the committed fixture. */
  corpus?: CorpusFile;
  remote?: RemoteSample;
  path?: string;
}

export interface DiversitySampleSpec {
  id: string;
  category: string;
  source: string;
  target: string;
  axis: DiversityAxis;
  expectOutcome: DiversityExpectation;
  expectedHttpStatuses?: number[];
  bytes: number;
  path: string;
}

const CORPUS_DIR = path.join(REPO_ROOT, 'bench', 'corpus');

/** Diversity corpus fixtures (size, encoding, corrupt, boundary) loaded from bench/corpus/diversity-manifest.json. */
export function diversityCandidates(manifest: DiversityManifest, corpusDir: string = CORPUS_DIR): DiversitySampleSpec[] {
  return manifest.entries.map((entry) => ({
    id: entry.id,
    category: entry.category,
    source: entry.format,
    target: entry.sampleTarget,
    axis: entry.axis,
    expectOutcome: entry.expectOutcome,
    ...(entry.expectedHttpStatuses === undefined ? {} : { expectedHttpStatuses: [...entry.expectedHttpStatuses] }),
    bytes: entry.bytes,
    path: path.join(corpusDir, entry.file),
  }));
}

/** The registry id of a file name's extension, trying the two-part extensions (`tar.gz`) first; undefined for a name the registry does not know. */
export function formatOfName(name: string): string | undefined {
  const parts = name.toLowerCase().split('.').slice(1);
  for (let take = Math.min(2, parts.length); take >= 1; take--) {
    const format = getFormatByExtension(parts.slice(-take).join('.'));
    if (format) return format.id;
  }
  return undefined;
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

/**
 * A committed fixture indexed under a probe-only format id instead of its extension: the same-format JPEG quality pair
 * uses a colour photograph, while the generic JPEG sample stays the document scan for OCR and vector targets.
 */
export const JPEG_PHOTO_FORMAT = 'jpegphoto';
const SLOT_FIXTURE_FORMATS: Readonly<Record<string, string>> = {
  'tests/fixtures/golden/media/golden-photo.jpeg': JPEG_PHOTO_FORMAT,
};

/** Committed files that stand in for a format under the name of its related variant. */
const EXTRA_PROBE_FIXTURES: ReadonlyArray<{ id: string; format: string }> = [
  { id: 'tests/fixtures/ace/license1.ace', format: 'ace' },
  { id: 'tests/fixtures/archive-sources/bootable.iso', format: 'iso' },
  { id: 'tests/fixtures/archive-sources/long.txt.Z', format: 'z' },
  { id: 'tests/fixtures/archive-sources/probe.dmg', format: 'dmg' },
  { id: 'tests/fixtures/archive-sources/probe.lzh', format: 'lzh' },
  { id: 'tests/fixtures/archive-sources/probe.rz', format: 'rz' },
  { id: 'tests/fixtures/archive-sources/tree.tar.lzo', format: 'tzo' },
  { id: 'tests/fixtures/ebooks/book-8bit.tcr', format: 'tcr' },
];

/** The committed files that can stand in for a format, by registry id (excludes diversity/ negative & edge fixtures and TypeScript scripts). */
export function fixtureCandidates(root: string = REPO_ROOT): SampleCandidate[] {
  const found: SampleCandidate[] = [];
  for (const base of FIXTURE_ROOTS) {
    for (const file of walk(path.join(root, base))) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (rel.startsWith('bench/corpus/diversity/')) continue;
      if (rel.startsWith('bench/corpus/') && rel.toLowerCase().endsWith('.ts')) continue;
      const name = path.basename(file);
      const format = SLOT_FIXTURE_FORMATS[rel] ?? (NOT_A_SAMPLE.test(name) ? undefined : formatOfName(name));
      if (format === undefined) continue;
      if (format === 'ts' && !isMpegTsFile(file)) continue;
      found.push({ id: rel, origin: 'fixture', bytes: fs.statSync(file).size, format, emptyInput: false, path: file });
    }
  }
  for (const extra of EXTRA_PROBE_FIXTURES) {
    const file = path.join(root, extra.id);
    if (!fs.existsSync(file)) continue;
    found.push({ id: extra.id, origin: 'fixture', bytes: fs.statSync(file).size, format: extra.format, emptyInput: false, path: file });
  }
  return found;
}

/**
 * Corpus files retained in bench/realworld/manifest.json for refusal/recovery regression tests,
 * which are damaged, partial or otherwise unrepresentative inputs and must not be chosen as healthy samples by the
 * production probe. A quality score is only comparable with the baseline over a representative file of the format.
 */
export const DAMAGED_PROBE_SAMPLES: ReadonlyMap<string, string> = new Map([
  ['ffs-01200.m2ts', 'corrupted AAC audio stream (sample_rate 0); clean BDAV stream is bench/corpus/clip.m2ts'],
  ['mspack-encints-32bit-both.chm', 'libmspack directory-encoding test CHM with no default topic/TOC'],
  ['tika-test-documents.dmg', 'internal testPPT.ppt entry has a 7-Zip data error'],
  ['fate-luckynight_cover.ape', 'corrupted APE audio packets'],
  ['lo-tdf138950.jpeg', 'intentionally truncated JPEG regression sample; clean scan is bench/corpus/scan.jpeg'],
  ['tika-brwnims_2014.dif', 'NASA GCMD metadata text file rather than VisiCalc DIF; clean spreadsheet is bench/corpus/data/table.dif'],
  [
    'autocad-mcp-ansi-b-mech.dwt',
    'blank AutoCAD template: dwg2dxf writes an empty ENTITIES section, which the DXF reader rightly refuses; the probe uses autocad-mcp-iso-a3-mech.dwt',
  ],
  [
    'autocad-mcp-ansi-d-arch.dwt',
    'blank AutoCAD template: dwg2dxf writes an empty ENTITIES section, which the DXF reader rightly refuses; the probe uses autocad-mcp-iso-a3-mech.dwt',
  ],
  [
    'autocad-mcp-iso-a1-arch.dwt',
    'blank AutoCAD template: dwg2dxf writes an empty ENTITIES section, which the DXF reader rightly refuses; the probe uses autocad-mcp-iso-a3-mech.dwt',
  ],
  ['fate-matrixbench_mpeg2.lq1.mpg', 'one-second MPEG-2 clip whose 0.96 s container duration is a frame short of the 1.00 s a transcode writes; the probe uses the 14 s fate-t.mpg'],
  ['fate-luckynight-partial.rmvb', '1 MB audio-only cut of a longer RealMedia file; not a video sample and its 60 s header is not its decoded length'],
  ['fate-spygames-2mb.rmvb', '2 MB cut of a 2 h film whose header states 7287 s while only 21.7 s of frames exist; the probe uses tests/fixtures/golden/media/golden-clip.rmvb'],
  ['tika-testmp4.m4a', '4.7 KB AAC test file whose three packets carry 2112 skip samples and whose 0.07 s edit-list duration is not its 0.02 s of audio; the probe uses fate-102400samples_qt-lc-aac.m4a'],
  ['fate-xhe_target_level.m4a', '1 s xHE-AAC profile check; the duration gate uses a standard AAC-LC sample (fate-102400samples_qt-lc-aac.m4a)'],
  ['fate-mp3ac325-4864-small.ts', '512 KB slice of a transport stream with 0.16 s of audio, a 0.62 s container duration and a 43473 s start offset; the probe uses tests/fixtures/golden/media/golden-clip.ts'],
  ['fate-h264_intra_first-small.ts', 'transport-stream fragment starting mid-GOP (missing PPS) with 0.98 s of audio against a 2.48 s container; the probe uses tests/fixtures/golden/media/golden-clip.ts'],
  ['tika-testflv.flv', 'one-second clip whose 1.17 s container runs past its 0.97 s of audio; the audio-target probe uses tests/fixtures/golden/media/golden-clip.flv'],
  ['tika-testwebm.webm', 'one-second clip whose 1.18 s container runs past its 0.98 s of audio; the audio-target probe uses the longer wc-urmia_lake_drought.webm'],
  ['fate-coolitnow-partial.vob', '1 MB partial VOB with an invalid first frame, a 138 s start offset and 0.86 s of audio in a 0.94 s container; the probe uses ffs-title01-angle1.vob'],
  ['fate-dvd_single_frame.vob', 'single-frame 122 KB VOB test clip that causes noisy duration-ratio swings; the probe uses ffs-title01-angle1.vob'],
  ['ffs-ss2.dvr', 'truncated 526 KB DVR-MS capture that causes noisy transcode failures; the probe uses ffs-fps_sample1.dvr'],
  ['fate-1242-small.mkv', '100 KB fragment of a 22 min film whose header states 1331 s while only a fragment exists'],
  ['tika-testmkv.mkv', 'one-second clip whose 1.09 s of audio sits in a 1.17 s container; the audio-target probe uses tests/fixtures/golden/media/golden-clip.mkv'],
  ['fate-embedded-small.mp3', '0.54 s MP3 with an embedded cover picture; the duration gate uses the longer wc-chest-in-chak-language.mp3'],
  ['tika-testvorbis.ogg', '21.8 ms Vorbis metadata clip shorter than one MP3 frame (duration-ratio 0.6522); the probe uses wc-en-au-reach-around.ogg'],
  ['tika-testvorbis_coverart.ogg', '21.8 ms Vorbis cover-art metadata clip shorter than one MP3 frame (duration-ratio 0.6522); the probe uses wc-en-au-reach-around.ogg'],
  ['tika-testwav.wav', '21.8 ms WAV metadata clip shorter than one MP3 frame (duration-ratio 0.4167); the probe uses wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav'],
  ['cc-testaiff.aif', '21.8 ms AIFF metadata clip shorter than one MP3 frame (duration-ratio 0.4167)'],
  ['tika-testau.au', '21.8 ms AU metadata clip shorter than one MP3 frame (duration-ratio 0.4167)'],
  ['tika-testflac.oga', '21.8 ms Ogg FLAC metadata clip shorter than one MP3 frame (duration-ratio 0.4167)'],
  ['tika-testopus.opus', '1 KB Opus metadata clip shorter than representative transcode framing (duration-ratio 0.4561 to 0.6081)'],
  ['tika-testaacid3.aac', '2 KB AAC ID3 metadata clip shorter than representative transcode framing (duration-ratio 0.6900)'],
  ['fate-wma-mega-weird-24bit.wma', 'broken 24-bit WMA test clip whose decoded duration collapses (duration-ratio 0.0025)'],
  ['libsndfile-wav-ms-adpcm.wav', '0.425 s libsndfile MS-ADPCM test clip; the probe uses wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav'],
  ['libsndfile-wav-ulaw.wav', '0.425 s libsndfile u-law test clip; the probe uses wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav'],
  ['libsndfile-wav-pcm24.wav', '0.425 s libsndfile 24-bit PCM test clip; the probe uses wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav'],
  ['libsndfile-wav-pcm32.wav', '0.425 s libsndfile 32-bit PCM test clip; the probe uses wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav'],
  ['libsndfile-wav-float32.wav', '0.425 s libsndfile 32-bit float test clip; the probe uses wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav'],
]);

export function corpusCandidates(manifest: CorpusManifest, excludeIds?: ReadonlySet<string>): SampleCandidate[] {
  return manifest.files
    .filter((file) => !DAMAGED_PROBE_SAMPLES.has(file.id) && !(excludeIds?.has(file.id) ?? false))
    .map((file) => ({ id: file.id, origin: 'corpus', bytes: file.size, format: file.format, emptyInput: file.emptyInput === true, corpus: file }));
}

/** Pinned public samples from bench/corpus/remote-manifest.json whose format is a registry format (e.g. DGN). */
export function remoteManifestCandidates(manifest: RemoteManifest, excludeIds?: ReadonlySet<string>): SampleCandidate[] {
  const known = new Set(getAllFormats().map((def) => def.id));
  const found: SampleCandidate[] = [];
  for (const sample of manifest.samples) {
    if (DAMAGED_PROBE_SAMPLES.has(sample.id) || (excludeIds?.has(sample.id) ?? false)) continue;
    const format = remoteFormatOf(sample, known);
    if (format === null) continue;
    found.push({ id: sample.id, origin: 'corpus', bytes: sample.bytes, format, emptyInput: false, remote: sample });
  }
  return found;
}

/** The pinned camera RAW fixture set (tests/fixtures/raw/manifest.json) as probe fallbacks. */
export const RAW_FIXTURE_SET = 'raw-fixtures';
const RAW_FIXTURE_MANIFEST = path.join('tests', 'fixtures', 'raw', 'manifest.json');

interface RawFixtureEntry {
  format: string;
  filename: string;
  url: string;
  sha256: string;
  bytes: number;
}

/**
 * Camera RAW samples pinned by tests/fixtures/raw/manifest.json, fetched and digest-checked through the remote-sample cache.
 * They are fallbacks after the real-world corpus, committed fixtures and the remote manifest: existing sample choices stay
 * unchanged, and a format the other manifests lack or cap out (such as a full-size camera RAW file) still gets its sample.
 */
export function rawFixtureCandidates(root: string = REPO_ROOT): SampleCandidate[] {
  const manifestPath = path.join(root, RAW_FIXTURE_MANIFEST);
  if (!fs.existsSync(manifestPath)) return [];
  const entries = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RawFixtureEntry[];
  return entries.map((entry) => ({
    id: `raw-fixture-${entry.format}.${entry.format}`,
    origin: 'corpus',
    bytes: entry.bytes,
    format: entry.format,
    emptyInput: false,
    remote: {
      id: `${entry.format}.${entry.format}`,
      family: 'raw',
      class: 'camera-raw',
      set: RAW_FIXTURE_SET,
      description: entry.filename,
      origin: { kind: 'file', url: entry.url },
      bytes: entry.bytes,
      sha256: entry.sha256,
      licence: 'CC0-1.0',
      meta: { format: entry.format },
    },
  }));
}

/**
 * Multi-second representative corpus samples explicitly preferred ahead of smaller corpus siblings of the same format
 * when within the probe mode's byte cap.
 */
export const PREFERRED_PROBE_SAMPLES: Readonly<Record<string, string>> = {
  dvr: 'ffs-fps_sample1.dvr',
  vob: 'ffs-title01-angle1.vob',
};

/** A minimised fuzzer test case: real, but a file nobody would convert, so it is used only when nothing better of the format exists. */
const FUZZER_CASE = /fuzz|minimi[sz]ed/i;
/** Fallback rank offset for remote-manifest samples so they never displace real-world corpus files or committed fixtures. */
const REMOTE_FALLBACK_OFFSET = 8;
/** Fallback rank offset for camera RAW fixture samples so they never displace real-world corpus files, committed fixtures or remote-manifest samples. */
const RAW_FIXTURE_FALLBACK_OFFSET = 16;

/** Rank of a candidate, lower first: preferred representative sample, real-world corpus or committed fixture (representative size, then fuzzer, then <1 KB), then pinned remote-manifest and camera RAW fixture fallbacks. */
function rank(candidate: SampleCandidate): number {
  if (candidate.origin === 'corpus' && candidate.remote === undefined && PREFERRED_PROBE_SAMPLES[candidate.format] === candidate.id) {
    return -1;
  }
  const representative = candidate.bytes >= MIN_REPRESENTATIVE_BYTES;
  const base = (representative ? 0 : 4) + (FUZZER_CASE.test(candidate.id) ? 2 : 0) + (candidate.origin === 'fixture' ? 1 : 0);
  if (candidate.remote === undefined) return base;
  return (candidate.remote.set === RAW_FIXTURE_SET ? RAW_FIXTURE_FALLBACK_OFFSET : REMOTE_FALLBACK_OFFSET) + base;
}

/**
 * Registry formats whose sample is the bytes of another format: alias extensions and variant ids of one container.
 * `weba` (audio-only WebM) is excluded because `.webm` corpus files may be video-only; it uses its own Opus audio fixture.
 */
const { weba: _webaVideoAlias, ...PROBE_FORMAT_ALIASES } = FORMAT_ALIASES;
void _webaVideoAlias;
const SAMPLE_FORMAT_ALIASES: Readonly<Record<string, string>> = {
  ...PROBE_FORMAT_ALIASES,
  pdfa: 'pdf',
  presentation: 'pptx',
  keynotes: 'key',
  webpvideo: 'webp',
  alac: 'm4a',
  'tar.7z': '7z',
  dws: 'dwg',
  dps: 'ppt',
  pot: 'ppt',
};

const compareCandidates = (a: SampleCandidate, b: SampleCandidate): number =>
  rank(a) - rank(b) || a.bytes - b.bytes || a.id.localeCompare(b.id);

/** The candidates of every format that fit the mode's size cap for that format, best first: not empty, better rank, then smaller. */
export function indexCandidates(candidates: readonly SampleCandidate[], mode: ProbeMode): Map<string, SampleCandidate[]> {
  const index = new Map<string, SampleCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.emptyInput || candidate.bytes === 0 || candidate.bytes > maxSampleBytes(mode, candidate.format)) continue;
    const list = index.get(candidate.format) ?? [];
    list.push(candidate);
    index.set(candidate.format, list);
  }
  for (const list of index.values()) list.sort(compareCandidates);
  for (const [alias, canonical] of Object.entries(SAMPLE_FORMAT_ALIASES)) {
    const canonicalList = index.get(canonical);
    if (canonicalList === undefined) continue;
    const existing = index.get(alias);
    if (existing === undefined) {
      index.set(alias, canonicalList);
      continue;
    }
    const seen = new Set(existing.map((candidate) => candidate.id));
    const fallback = canonicalList.filter((candidate) => !seen.has(candidate.id));
    if (existing.some((candidate) => candidate.origin === 'corpus')) {
      index.set(alias, [...existing, ...fallback]);
    } else {
      const merged = [...existing, ...fallback];
      merged.sort(compareCandidates);
      index.set(alias, merged);
    }
  }
  return index;
}

/**
 * Resolves additional read-only remote-sample cache directories (such as `<repo>/.bench-corpora` and, when invoked inside
 * a git worktree, the primary checkout's `.bench-corpora`) so pre-verified remote samples are reused without re-downloading.
 */
export function defaultExtraRemoteCacheDirs(repoRoot: string = REPO_ROOT): string[] {
  const dirs: string[] = [];
  const add = (dir: string): void => {
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved) && fs.existsSync(resolved)) dirs.push(resolved);
  };
  if (process.env.BENCH_CORPUS_CACHE) add(process.env.BENCH_CORPUS_CACHE);
  add(path.join(repoRoot, '.bench-corpora'));
  const gitMarker = path.join(repoRoot, '.git');
  try {
    if (fs.existsSync(gitMarker) && fs.statSync(gitMarker).isFile()) {
      const content = fs.readFileSync(gitMarker, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        const gitDir = path.resolve(repoRoot, match[1].trim());
        const parentName = path.basename(path.dirname(gitDir));
        if (parentName === 'worktrees') {
          const commonGitDir = path.dirname(path.dirname(gitDir));
          add(path.join(path.dirname(commonGitDir), '.bench-corpora'));
        }
      }
    }
  } catch {
    // Unreadable .git pointer is non-fatal; primary remoteCacheDir still handles downloads.
  }
  return dirs;
}

/**
 * Checks whether a remote-manifest sample is already stored and SHA-256-verified in any of `cacheDirs`.
 * Returns the verified path on disk or `undefined` when absent or digest-mismatched.
 */
export function findCachedRemoteSample(sample: PinnedFile, cacheDirs: readonly string[]): string | undefined {
  for (const dir of cacheDirs) {
    const target = path.join(dir, sample.family, sample.sha256);
    if (!fs.existsSync(target)) continue;
    try {
      if (fs.statSync(target).size !== sample.bytes) continue;
      if (remoteSha256(fs.readFileSync(target)) === sample.sha256) return target;
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface LoadedSample {
  candidate: SampleCandidate;
  /** The verified file on disk. */
  file: string;
}

export interface SampleLoaderOptions {
  cacheDir: string;
  /** Optional cache directory for bench/corpus/remote-manifest.json samples (defaults to `<cacheDir>/remote`). */
  remoteCacheDir?: string;
  /** Optional read-only fallback cache directories for remote samples (defaults to `<repo>/.bench-corpora`). */
  extraRemoteCacheDirs?: readonly string[];
  /** How many candidates of a format are tried before the format counts as unreachable. */
  attempts: number;
  /** Why a read file does not suit the pairs it is loaded for (a video with no sound for an audio target), or null when it does. */
  unsuitable?: (file: string) => string | null;
}

/**
 * The first candidate of a format that can be read: a corpus file is fetched and its digest checked, a fixture is found in the
 * repository. Candidates that fail are listed in `unavailable`; `sample` is null when none could be read.
 */
/** How many readable candidates that do not suit the pairs (a video with no sound) are looked at before the format counts as having no sample. */
export const MAX_UNSUITABLE_CANDIDATES = 8;

export interface LoadedSampleResult {
  sample: LoadedSample | null;
  /** Candidates that could not be read: these count against the reachability of the corpus. */
  unavailable: UnavailableSample[];
  /** Candidates that were read but do not suit the pairs: the corpus is fine, the file is the wrong kind. */
  unsuitable: UnavailableSample[];
}

/**
 * The first candidate of a format that can be read and suits the pairs: a corpus file is fetched and its digest checked, a fixture is found
 * in the repository. Only candidates that fail to be read count against `attempts`; a readable one that does not suit is passed over, up to
 * `MAX_UNSUITABLE_CANDIDATES` of them, and is listed apart. `sample` is null when none could be used.
 */
export async function loadSample(candidates: readonly SampleCandidate[], options: SampleLoaderOptions): Promise<LoadedSampleResult> {
  const unavailable: UnavailableSample[] = [];
  const unsuitable: UnavailableSample[] = [];
  for (const candidate of candidates) {
    if (unavailable.length >= options.attempts || unsuitable.length >= MAX_UNSUITABLE_CANDIDATES) break;
    let file: string;
    try {
      if (candidate.corpus !== undefined) {
        file = await ensureCached(candidate.corpus, options.cacheDir);
      } else if (candidate.remote !== undefined) {
        const primaryRemoteDir = options.remoteCacheDir ?? path.join(options.cacheDir, 'remote');
        const readOnlyDirs = options.extraRemoteCacheDirs ?? defaultExtraRemoteCacheDirs();
        const existingRemote = findCachedRemoteSample(candidate.remote, [primaryRemoteDir, ...readOnlyDirs]);
        file = existingRemote ?? (await ensureSample(candidate.remote, { cacheDir: primaryRemoteDir }));
      } else {
        file = candidate.path!;
      }
      fs.accessSync(file, fs.constants.R_OK);
    } catch (error) {
      unavailable.push({ file: candidate.id, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const reason = options.unsuitable?.(file) ?? null;
    if (reason === null) return { sample: { candidate, file }, unavailable, unsuitable };
    unsuitable.push({ file: candidate.id, reason });
  }
  return { sample: null, unavailable, unsuitable };
}

/**
 * A check that a file has a decodable sound stream, for the pairs whose target is an audio format: a video without one (a Dolby Vision test
 * clip) or with an undecodable sample_rate=0 stream cannot give an MP3, and the service rightly refuses it, which the probe would count
 * against the service. Without ffprobe every file passes.
 */
export function needsSoundCheck(ffprobe: string): ((file: string) => string | null) | undefined {
  if (ffprobe === '') return undefined;
  return (file) => {
    try {
      const run = runTool(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index,sample_rate', '-of', 'csv=p=0', file]);
      const lines = run.stdout.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) return 'no audio stream for an audio target';
      const hasValidRate = lines.some((line) => {
        const parts = line.split(',');
        if (parts.length < 2 || parts[1] === '' || parts[1] === 'N/A') return true;
        const rate = Number(parts[1]);
        return Number.isFinite(rate) && rate > 0;
      });
      return hasValidRate ? null : 'no decodable audio stream for an audio target';
    } catch (error) {
      if (error instanceof ToolRunError) return 'unreadable by ffprobe';
      throw error;
    }
  };
}

/**
 * A RIFF/WebP file that declares an animation: a WebP container with a VP8X chunk whose animation flag is set, or an ANIM
 * chunk. FFmpeg 6.1 in the probe runner cannot read the frames of an animated WebP and reports zero dimensions, while
 * FFmpeg 9 in the conversion worker decodes it; the container itself proves the file is an animated image, not audio-only.
 */
export function isAnimatedWebp(file: string): boolean {
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return false;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const id = bytes.toString('latin1', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + size > bytes.length) return false;
      if (id === 'VP8X' && size >= 1 && (bytes[start]! & 0x02) !== 0) return true;
      if (id === 'ANIM') return true;
      offset = start + size + (size % 2);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * A check that a file has a decodable video stream, for video-source pairs whose target is an image or video format: an audio-only
 * MPEG or RMVB clip cannot give a GIF or WebP, and the service rightly refuses it. An animated WebP is accepted from its RIFF
 * container when the runner's older ffprobe reports no dimensions. Without ffprobe every file passes.
 */
export function needsVideoCheck(ffprobe: string): ((file: string) => string | null) | undefined {
  if (ffprobe === '') return undefined;
  return (file) => {
    let lines: string[];
    try {
      const run = runTool(ffprobe, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=index,width,height', '-of', 'csv=p=0', file]);
      lines = run.stdout.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    } catch (error) {
      if (error instanceof ToolRunError) return isAnimatedWebp(file) ? null : 'unreadable by ffprobe';
      throw error;
    }
    if (lines.length === 0) return isAnimatedWebp(file) ? null : 'no video stream for a video or image target';
    const hasValidFrame = lines.some((line) => {
      const parts = line.split(',');
      if (parts.length < 3) return true;
      const w = Number(parts[1]);
      const h = Number(parts[2]);
      return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
    });
    return hasValidFrame || isAnimatedWebp(file) ? null : 'no decodable video stream for a video or image target';
  };
}

function containsNullish(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.some(containsNullish);
  if (typeof value === 'object') return Object.values(value as Record<string, unknown>).some(containsNullish);
  return false;
}

/**
 * A check that a JSON or YAML file can become a TOML document: the root must be a table (object/mapping), and no value
 * may be null because TOML has no null. The probe uses this to pick an object-root sample for `-> toml` pairs without
 * changing the array-root sample that the tabular targets of JSON are probed with.
 */
export function needsTomlRepresentable(source: 'json' | 'yaml'): (file: string) => string | null {
  return (file) => {
    let value: unknown;
    try {
      const text = fs.readFileSync(file, 'utf8');
      value = source === 'json' ? JSON.parse(text) : parseYaml(text);
    } catch (error) {
      return `unreadable as ${source.toUpperCase()}: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return 'top-level value is not an object, which a TOML table root requires';
    }
    if (containsNullish(value)) return 'holds a null value, which TOML cannot represent';
    return null;
  };
}

/** A JSON document for the tabular targets (CSV, XLSX, ODS, PDF): its root must be an array of rows. */
export function needsJsonArrayRoot(): (file: string) => string | null {
  return (file) => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      return Array.isArray(value) ? null : 'top-level JSON value is not an array, which tabular targets require';
    } catch (error) {
      return `unreadable as JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
}

function isTomlTable(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTomlScalar(value: unknown): boolean {
  return !isTomlTable(value) && !Array.isArray(value);
}

function isFlatTomlTable(value: unknown): value is Record<string, unknown> {
  if (!isTomlTable(value)) return false;
  for (const cell of Object.values(value)) {
    if (isTomlTable(cell)) return false;
    if (Array.isArray(cell) && !cell.every(isTomlScalar)) return false;
  }
  return true;
}

const TOML_NESTED_REASON = 'TOML document has nested or multiple tables, which flat CSV cannot represent';

/**
 * A TOML document for flat tabular targets (CSV): mirrors `tomlRecordsForTable` in `src/lib/conversions/data.ts`,
 * accepting a single top-level array of flat tables (`[[rows]]`), a single top-level scalar array, or one flat root table.
 */
export function needsTabularToml(): (file: string) => string | null {
  return (file) => {
    let value: unknown;
    try {
      value = parseToml10(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      return `unreadable as TOML: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!isTomlTable(value)) return 'TOML document root is not a table';
    const keys = Object.keys(value);
    if (keys.length === 0) return 'TOML document is empty, which flat CSV cannot represent';
    if (keys.length === 1) {
      const only = value[keys[0]!];
      if (Array.isArray(only)) {
        if (only.length === 0) return 'TOML array of tables is empty, which flat CSV cannot represent';
        if (only.every(isTomlTable)) return only.every(isFlatTomlTable) ? null : TOML_NESTED_REASON;
        if (only.every(isTomlScalar)) return null;
        return TOML_NESTED_REASON;
      }
    }
    if (isFlatTomlTable(value)) return null;
    return TOML_NESTED_REASON;
  };
}

// ---- Deep scenario samples (internet + deterministic generated) ------------------------------------------------------

export const DEEP_SAMPLES_MANIFEST_SCHEMA = 1;
export const DEEP_SAMPLES_MANIFEST_PATH = path.join(__dirname, 'deep-samples-manifest.json');
export const DEEP_SAMPLES_CACHE_DIR = path.join(testSampleCacheDirectory(), 'deep-samples');
const DEEP_SHA256_HEX = /^[0-9a-f]{64}$/;

export interface DeepInternetSample {
  id: string;
  filename: string;
  format: string;
  scenario: string;
  url: string;
  sha256: string;
  bytes: number;
  license: string;
  source: string;
  description: string;
  verifiedWith?: string;
}

export interface DeepGeneratedSample {
  id: string;
  filename: string;
  format: string;
  scenario: string;
  generator: string;
  description: string;
  params?: Readonly<Record<string, string | number | boolean>>;
}

export interface DeepSamplesManifest {
  schema: number;
  internet: DeepInternetSample[];
  generated: DeepGeneratedSample[];
}

export interface ResolvedDeepSample {
  id: string;
  kind: 'internet' | 'generated';
  format: string;
  scenario: string;
  filename: string;
  path: string;
  bytes: number;
  sha256?: string;
  entry: DeepInternetSample | DeepGeneratedSample;
}

/** Resolves the deep-samples root directory from an optional base or deep-samples cache path. */
export function deepSamplesCacheDir(cacheDir?: string): string {
  if (cacheDir === undefined) return path.join(testSampleCacheDirectory(), 'deep-samples');
  const resolved = path.resolve(cacheDir);
  if (
    path.basename(resolved) === 'deep-samples' ||
    fs.existsSync(path.join(resolved, 'internet')) ||
    fs.existsSync(path.join(resolved, 'generated'))
  ) {
    return resolved;
  }
  return path.join(resolved, 'deep-samples');
}

/** Reads and validates `bench/production/deep-samples-manifest.json`. */
export function readDeepSamplesManifest(file: string = DEEP_SAMPLES_MANIFEST_PATH): DeepSamplesManifest {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DeepSamplesManifest>;
  if (parsed.schema !== DEEP_SAMPLES_MANIFEST_SCHEMA) {
    throw new Error(`${file}: schema ${String(parsed.schema)}, expected ${DEEP_SAMPLES_MANIFEST_SCHEMA}`);
  }
  if (!Array.isArray(parsed.internet) || !Array.isArray(parsed.generated)) {
    throw new Error(`${file}: manifest must contain internet[] and generated[] arrays`);
  }
  const seenIds = new Set<string>();
  for (const item of parsed.internet) {
    if (seenIds.has(item.id)) throw new Error(`${file}: duplicate deep sample id ${item.id}`);
    seenIds.add(item.id);
    if (!item.url.startsWith('https://')) throw new Error(`${file}: ${item.id} url must be https`);
    if (!DEEP_SHA256_HEX.test(item.sha256)) throw new Error(`${file}: ${item.id} invalid sha256`);
    if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0) throw new Error(`${file}: ${item.id} invalid bytes`);
  }
  for (const item of parsed.generated) {
    if (seenIds.has(item.id)) throw new Error(`${file}: duplicate deep sample id ${item.id}`);
    seenIds.add(item.id);
  }
  return parsed as DeepSamplesManifest;
}

/** Disk path of an internet or generated deep sample under the deep-samples cache directory. */
export function deepSamplePath(entry: Pick<DeepInternetSample | DeepGeneratedSample, 'filename'>, kind: 'internet' | 'generated', cacheDir?: string): string {
  return path.join(deepSamplesCacheDir(cacheDir), kind, entry.filename);
}

/**
 * Looks up a deep scenario sample by `id`, `scenario`, or `filename`, returning its verified local path or `null` if absent
 * or digest-mismatched. Internet samples are SHA-256 verified against the manifest (fail-closed).
 */
export function findDeepSample(idOrScenario: string, cacheDir?: string, manifest: DeepSamplesManifest = readDeepSamplesManifest()): ResolvedDeepSample | null {
  const internet = manifest.internet.find((item) => item.id === idOrScenario || item.scenario === idOrScenario || item.filename === idOrScenario);
  if (internet !== undefined) {
    const filePath = deepSamplePath(internet, 'internet', cacheDir);
    if (!fs.existsSync(filePath)) return null;
    const bytes = fs.readFileSync(filePath);
    if (bytes.length !== internet.bytes || remoteSha256(bytes) !== internet.sha256) return null;
    return {
      id: internet.id,
      kind: 'internet',
      format: internet.format,
      scenario: internet.scenario,
      filename: internet.filename,
      path: filePath,
      bytes: bytes.length,
      sha256: internet.sha256,
      entry: internet,
    };
  }
  const generated = manifest.generated.find((item) => item.id === idOrScenario || item.scenario === idOrScenario || item.filename === idOrScenario);
  if (generated !== undefined) {
    const filePath = deepSamplePath(generated, 'generated', cacheDir);
    if (!fs.existsSync(filePath)) return null;
    const size = fs.statSync(filePath).size;
    return {
      id: generated.id,
      kind: 'generated',
      format: generated.format,
      scenario: generated.scenario,
      filename: generated.filename,
      path: filePath,
      bytes: size,
      entry: generated,
    };
  }
  return null;
}

/**
 * Resolves a deep scenario sample by `id`, `scenario`, or `filename` from the local deep-samples cache.
 * Throws an actionable error if the sample is unknown, missing on disk, or fails SHA-256 verification.
 */
export function resolveDeepSample(idOrScenario: string, cacheDir?: string, manifest: DeepSamplesManifest = readDeepSamplesManifest()): ResolvedDeepSample {
  const knownInternet = manifest.internet.find((item) => item.id === idOrScenario || item.scenario === idOrScenario || item.filename === idOrScenario);
  const knownGenerated = manifest.generated.find((item) => item.id === idOrScenario || item.scenario === idOrScenario || item.filename === idOrScenario);
  if (knownInternet === undefined && knownGenerated === undefined) {
    throw new Error(`Unknown deep sample "${idOrScenario}" (not in ${DEEP_SAMPLES_MANIFEST_PATH})`);
  }
  const resolved = findDeepSample(idOrScenario, cacheDir, manifest);
  if (resolved === null) {
    throw new Error(
      `Deep sample "${idOrScenario}" is missing or failed digest verification in ${deepSamplesCacheDir(cacheDir)}. Run: npx tsx bench/production/fetch-samples.ts --deep-only`
    );
  }
  return resolved;
}
