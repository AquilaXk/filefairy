/**
 * Sample inputs of the production probe: one real file per source format. The corpus manifest of the real-world run
 * (bench/realworld/manifest.json, fetched and digest-checked by bench/realworld/fetch.ts) comes first; formats it has no file
 * for take a file committed under bench/corpus or tests/fixtures/golden, so the common formats it lacks (ODT, EPUB, SVG, TTF,
 * FLAC, DXF, Parquet) are still probed. Smaller files go first, so a run uploads little; a file under a kilobyte is a last resort.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getAllFormats, getFormatByExtension } from '../../src/lib/registry';
import { ensureSample, type RemoteManifest, type RemoteSample } from '../corpora';
import type { DiversityAxis, DiversityExpectation, DiversityManifest } from '../corpus/diversity';
import { ToolRunError } from '../errors';
import { ensureCached } from '../realworld/fetch';
import { remoteFormatOf } from '../realworld/format-coverage';
import { runTool } from '../tools';
import type { CorpusFile, CorpusManifest } from '../realworld/manifest';
import { MAX_SAMPLE_BYTES, MIN_REPRESENTATIVE_BYTES, type ProbeMode } from './config';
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

/** The committed files that can stand in for a format, by registry id (excludes diversity/ negative & edge fixtures). */
export function fixtureCandidates(root: string = REPO_ROOT): SampleCandidate[] {
  const found: SampleCandidate[] = [];
  for (const base of FIXTURE_ROOTS) {
    for (const file of walk(path.join(root, base))) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (rel.startsWith('bench/corpus/diversity/')) continue;
      const name = path.basename(file);
      const format = NOT_A_SAMPLE.test(name) ? undefined : formatOfName(name);
      if (format === undefined) continue;
      found.push({ id: rel, origin: 'fixture', bytes: fs.statSync(file).size, format, emptyInput: false, path: file });
    }
  }
  return found;
}

export function corpusCandidates(manifest: CorpusManifest): SampleCandidate[] {
  return manifest.files.map((file) => ({ id: file.id, origin: 'corpus', bytes: file.size, format: file.format, emptyInput: file.emptyInput === true, corpus: file }));
}

/** Pinned public samples from bench/corpus/remote-manifest.json whose format is a registry format (e.g. DGN). */
export function remoteManifestCandidates(manifest: RemoteManifest): SampleCandidate[] {
  const known = new Set(getAllFormats().map((def) => def.id));
  const found: SampleCandidate[] = [];
  for (const sample of manifest.samples) {
    const format = remoteFormatOf(sample, known);
    if (format === null) continue;
    found.push({ id: sample.id, origin: 'corpus', bytes: sample.bytes, format, emptyInput: false, remote: sample });
  }
  return found;
}

/** A minimised fuzzer test case: real, but a file nobody would convert, so it is used only when nothing better of the format exists. */
const FUZZER_CASE = /fuzz|minimi[sz]ed/i;
/** Fallback rank offset for remote-manifest samples so they never displace real-world corpus files or committed fixtures. */
const REMOTE_FALLBACK_OFFSET = 8;

/** Rank of a candidate, lower first: real-world corpus or committed fixture (representative size, then fuzzer, then <1 KB), then pinned remote-manifest fallbacks. */
function rank(candidate: SampleCandidate): number {
  const representative = candidate.bytes >= MIN_REPRESENTATIVE_BYTES;
  const base = (representative ? 0 : 4) + (FUZZER_CASE.test(candidate.id) ? 2 : 0) + (candidate.origin === 'fixture' ? 1 : 0);
  return candidate.remote !== undefined ? REMOTE_FALLBACK_OFFSET + base : base;
}

/** The candidates of every format that fit `mode`'s size cap, best first: not empty, better rank, then smaller. */
export function indexCandidates(candidates: readonly SampleCandidate[], mode: ProbeMode): Map<string, SampleCandidate[]> {
  const index = new Map<string, SampleCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.emptyInput || candidate.bytes === 0 || candidate.bytes > MAX_SAMPLE_BYTES[mode]) continue;
    const list = index.get(candidate.format) ?? [];
    list.push(candidate);
    index.set(candidate.format, list);
  }
  for (const list of index.values()) list.sort((a, b) => rank(a) - rank(b) || a.bytes - b.bytes || a.id.localeCompare(b.id));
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
 * A check that a file has a sound stream, for the pairs whose target is an audio format: a video without one (a Dolby Vision test
 * clip) cannot give an MP3, and the service rightly refuses it, which the probe would count against the service. Without ffprobe
 * every file passes.
 */
export function needsSoundCheck(ffprobe: string): ((file: string) => string | null) | undefined {
  if (ffprobe === '') return undefined;
  return (file) => {
    try {
      const run = runTool(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file]);
      return run.stdout.toString('utf8').trim() === '' ? 'no audio stream for an audio target' : null;
    } catch (error) {
      if (error instanceof ToolRunError) return 'unreadable by ffprobe';
      throw error;
    }
  };
}
