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
import { ensureSample, type RemoteManifest, type RemoteSample } from '../corpora';
import type { DiversityAxis, DiversityExpectation, DiversityManifest } from '../corpus/diversity';
import { ToolRunError } from '../errors';
import { ensureCached } from '../realworld/fetch';
import { FORMAT_ALIASES, remoteFormatOf } from '../realworld/format-coverage';
import { runTool } from '../tools';
import type { CorpusFile, CorpusManifest } from '../realworld/manifest';
import { MIN_REPRESENTATIVE_BYTES, maxSampleBytes, type ProbeMode } from './config';
import type { SampleRef, UnavailableSample } from './types';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
/** Committed folders searched for formats the corpus has no file of; the golden files are tiny and well formed. */
const FIXTURE_ROOTS = ['bench/corpus', 'tests/fixtures/golden'];
/** Names that are measurement data of a test, not a file of the format they end in. */
const NOT_A_SAMPLE = /(truth|reference-decoded|manifest|provenance)/i;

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

/** A minimised fuzzer test case: real, but a file nobody would convert, so it is used only when nothing better of the format exists. */
const FUZZER_CASE = /fuzz|minimi[sz]ed/i;
/** Fallback rank offset for remote-manifest samples so they never displace real-world corpus files or committed fixtures. */
const REMOTE_FALLBACK_OFFSET = 8;
/** Fallback rank offset for camera RAW fixture samples so they never displace real-world corpus files, committed fixtures or remote-manifest samples. */
const RAW_FIXTURE_FALLBACK_OFFSET = 16;

/** Rank of a candidate, lower first: real-world corpus or committed fixture (representative size, then fuzzer, then <1 KB), then pinned remote-manifest and camera RAW fixture fallbacks. */
function rank(candidate: SampleCandidate): number {
  const representative = candidate.bytes >= MIN_REPRESENTATIVE_BYTES;
  const base = (representative ? 0 : 4) + (FUZZER_CASE.test(candidate.id) ? 2 : 0) + (candidate.origin === 'fixture' ? 1 : 0);
  if (candidate.remote === undefined) return base;
  return (candidate.remote.set === RAW_FIXTURE_SET ? RAW_FIXTURE_FALLBACK_OFFSET : REMOTE_FALLBACK_OFFSET) + base;
}

/** Registry formats whose sample is the bytes of another format: alias extensions and variant ids of one container. */
const SAMPLE_FORMAT_ALIASES: Readonly<Record<string, string>> = {
  ...FORMAT_ALIASES,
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

/** The candidates of every format that fit the mode's size cap for that format, best first: not empty, better rank, then smaller. */
export function indexCandidates(candidates: readonly SampleCandidate[], mode: ProbeMode): Map<string, SampleCandidate[]> {
  const index = new Map<string, SampleCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.emptyInput || candidate.bytes === 0 || candidate.bytes > maxSampleBytes(mode, candidate.format)) continue;
    const list = index.get(candidate.format) ?? [];
    list.push(candidate);
    index.set(candidate.format, list);
  }
  for (const list of index.values()) list.sort((a, b) => rank(a) - rank(b) || a.bytes - b.bytes || a.id.localeCompare(b.id));
  for (const [alias, canonical] of Object.entries(SAMPLE_FORMAT_ALIASES)) {
    if (index.has(alias)) continue;
    const list = index.get(canonical);
    if (list !== undefined) index.set(alias, list);
  }
  return index;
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
      file =
        candidate.corpus !== undefined
          ? await ensureCached(candidate.corpus, options.cacheDir)
          : candidate.remote !== undefined
            ? await ensureSample(candidate.remote, { cacheDir: options.remoteCacheDir ?? path.join(options.cacheDir, 'remote') })
            : candidate.path!;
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
