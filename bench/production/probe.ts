/**
 * The probe itself: pick the pairs from the production catalogue, fetch their samples, run the jobs under the governor and
 * return the report. The command line (run.ts) and the tests both call runProbe.
 */
import fs from 'node:fs';
import { type ProbeMode, REPORT_SCHEMA, SAMPLE_CANDIDATES } from './config';
import type { ProbeClient } from './client';
import { executeJob } from './execute';
import { Governor, runLimited, type StopRun, type Clock } from './protect';
import {
  indexCandidates,
  JPEG_PHOTO_FORMAT,
  loadSample,
  needsJsonArrayRoot,
  needsSoundCheck,
  needsTabularToml,
  needsTomlRepresentable,
  needsVideoCheck,
  type DiversitySampleSpec,
  type LoadedSample,
  type SampleCandidate,
} from './samples';
import { advertisedPairs, CatalogueError, type CatalogueFormat, familyOf, pairName, parseCatalogue, selectPairs, splitPair } from './select';
import type { JobRecord, PlannedJob, RunReport, UnavailableSample } from './types';
import type { ProbeTools } from './validate';

const HTTP_OK = 200;

export interface ProbeOptions {
  mode: ProbeMode;
  pairs?: string[];
  limit?: number;
  concurrency: number;
  forceAsync: boolean;
  /** Request single-RTT inline binary bytes (`Accept: application/octet-stream`) for synchronous conversions; defaults to false (3-RTT JSON + download + delete). */
  rawSync?: boolean;
  cacheDir: string;
  creditReserve: number;
  /** Optional hard ceiling on cumulative credits spent during one run. */
  creditBudget?: number;
  /** When true, appends the diversity corpus fixtures (size, encoding, corrupt, boundary) to the run. */
  includeDiversity?: boolean;
  timeCapMs: number;
  pollIntervalMs?: number;
}

export interface ProbeDeps {
  client: ProbeClient;
  tools: ProbeTools;
  candidates: readonly SampleCandidate[];
  /** Optional diversity corpus fixtures used when `options.includeDiversity` is true. */
  diversity?: readonly DiversitySampleSpec[];
  commit: string;
  clock?: Clock;
  log?: (line: string) => void;
}

export class ProbeSetupError extends Error {}

async function loadCatalogue(client: ProbeClient): Promise<CatalogueFormat[]> {
  const reply = await client.formats();
  if (reply.status !== HTTP_OK) throw new ProbeSetupError(`GET /api/formats answered HTTP ${reply.status}`);
  try {
    return parseCatalogue(JSON.parse(reply.body.toString('utf8')));
  } catch (error) {
    throw error instanceof CatalogueError ? new ProbeSetupError(error.message) : error;
  }
}

interface Resolved {
  jobs: PlannedJob[];
  files: Map<string, string>;
  noSample: string[];
  unavailable: UnavailableSample[];
  unreachableFormats: string[];
  sourceFormats: number;
}

/** The jobs of `pairs` that have a sample, with the sample files fetched (digest-checked) before anything is sent to the service. */
const SOUND_SLOT = '+sound';
const VIDEO_SLOT = '+video';
const FONT_SLOT = '+font';
const TOML_SLOT = '+toml';
const TOML_TABLE_SLOT = '+table';
const JSON_ARRAY_SLOT = '+array';
const PHOTO_SLOT = '+photo';
const FONT_TARGETS: ReadonlySet<string> = new Set(['eot', 'otf', 'ttf', 'woff', 'woff2']);
const TOML_SOURCES: ReadonlySet<string> = new Set(['json', 'yml', 'yaml']);
const JPEG_FORMATS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'jpe', 'jif', 'jfif']);

/**
 * Where a pair takes its sample from: its source format, or a content-checked slot. A video target (or `weba`, which is
 * WebM audio) needs a sound or video stream; a same-format JPEG pair takes a colour photograph (the generic JPEG sample is
 * a noisy grey scan whose default quality-85 re-encode is below the photograph baseline); an SVG font target needs an SVG
 * font document (the `svgfont` samples); a data -> TOML pair needs an object-root sample without nulls; `toml -> csv` needs
 * a flat tabular TOML document; the other JSON pairs keep an array-root sample because the tabular targets read rows.
 */
export function sampleSlot(source: string, target: string, categoryOf: (format: string) => string): string {
  if (JPEG_FORMATS.has(source) && JPEG_FORMATS.has(target)) return `${source}${PHOTO_SLOT}`;
  if (source === 'weba') return `${source}${SOUND_SLOT}`;
  if (categoryOf(source) === 'video') {
    const targetCat = categoryOf(target);
    if (targetCat === 'audio') return `${source}${SOUND_SLOT}`;
    if (targetCat === 'image' || targetCat === 'video') return `${source}${VIDEO_SLOT}`;
    return source;
  }
  if (source === 'svg' && FONT_TARGETS.has(target)) return `svg${FONT_SLOT}`;
  if (TOML_SOURCES.has(source) && target === 'toml') return `${source}${TOML_SLOT}`;
  if (source === 'toml' && target === 'csv') return `${source}${TOML_TABLE_SLOT}`;
  if (source === 'json') return `${source}${JSON_ARRAY_SLOT}`;
  return source;
}

function sampleSlotSource(slot: string): string {
  return slot.replace(/(?:\+sound|\+video|\+font|\+toml|\+table|\+array|\+photo)$/, '');
}

type SuitabilityCheck = (file: string) => string | null;

function slotSuitability(
  slot: string,
  source: string,
  soundCheck: SuitabilityCheck | undefined,
  videoCheck: SuitabilityCheck | undefined
): SuitabilityCheck | undefined {
  if (slot.endsWith(SOUND_SLOT)) return soundCheck;
  if (slot.endsWith(VIDEO_SLOT)) return videoCheck;
  if (slot.endsWith(TOML_SLOT)) return needsTomlRepresentable(source === 'json' ? 'json' : 'yaml');
  if (slot.endsWith(TOML_TABLE_SLOT)) return needsTabularToml();
  if (slot.endsWith(JSON_ARRAY_SLOT)) return needsJsonArrayRoot();
  return undefined;
}

async function resolveSamples(pairs: readonly string[], options: ProbeOptions, deps: ProbeDeps, categoryOf: (format: string) => string): Promise<Resolved> {
  const index = indexCandidates(deps.candidates, options.mode);
  const slots = [...new Set(pairs.map((pair) => { const { source, target } = splitPair(pair); return sampleSlot(source, target, categoryOf); }))];
  const loaded = new Map<string, LoadedSample | null>();
  const unavailable: UnavailableSample[] = [];
  const unreachableFormats: string[] = [];
  const soundCheck = needsSoundCheck(deps.tools.ffprobe);
  const videoCheck = needsVideoCheck(deps.tools.ffprobe);
  const withCandidates = new Set<string>();
  for (const slot of slots) {
    const font = slot.endsWith(FONT_SLOT);
    const source = sampleSlotSource(slot);
    const candidates = slot.endsWith(PHOTO_SLOT) ? index.get(JPEG_PHOTO_FORMAT) : font ? index.get('svgfont') : index.get(source);
    if (candidates === undefined) {
      loaded.set(slot, null);
      continue;
    }
    withCandidates.add(source);
    const unsuitable = slotSuitability(slot, source, soundCheck, videoCheck);
    const result = await loadSample(candidates, { cacheDir: options.cacheDir, attempts: SAMPLE_CANDIDATES, unsuitable });
    unavailable.push(...result.unavailable);
    // A slot whose candidates were all read but none suits (no matching content) has no sample; only unread ones make it unreachable.
    if (result.sample === null && result.unavailable.length > 0) unreachableFormats.push(slot);
    loaded.set(slot, result.sample);
  }
  const jobs: PlannedJob[] = [];
  const files = new Map<string, string>();
  const noSample: string[] = [];
  for (const pair of pairs) {
    const { source, target } = splitPair(pair);
    const sample = loaded.get(sampleSlot(source, target, categoryOf));
    if (sample === null || sample === undefined) {
      noSample.push(pair);
      continue;
    }
    files.set(pair, sample.file);
    jobs.push({ pair, source, target, emptyInput: sample.candidate.emptyInput, sample: { id: sample.candidate.id, origin: sample.candidate.origin, bytes: sample.candidate.bytes } });
  }
  return { jobs, files, noSample, unavailable, unreachableFormats, sourceFormats: withCandidates.size };
}

function resolveDiversityJobs(
  catalogue: readonly CatalogueFormat[],
  specs: readonly DiversitySampleSpec[],
  filter: { allowedPairs?: ReadonlySet<string>; limit?: number }
): { jobs: PlannedJob[]; files: Map<string, string>; unavailable: UnavailableSample[] } {
  const advertised = new Set(advertisedPairs(catalogue));
  const jobs: PlannedJob[] = [];
  const files = new Map<string, string>();
  const unavailable: UnavailableSample[] = [];
  for (const spec of specs) {
    if (filter.limit !== undefined && jobs.length >= filter.limit) break;
    const pair = pairName(spec.source, spec.target);
    if (!advertised.has(pair)) continue;
    if (filter.allowedPairs !== undefined && !filter.allowedPairs.has(pair)) continue;
    try {
      fs.accessSync(spec.path, fs.constants.R_OK);
    } catch (error) {
      unavailable.push({ file: spec.id, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const key = `${pair}#${spec.id}`;
    files.set(key, spec.path);
    const expectedStatuses = spec.expectedHttpStatuses === undefined ? undefined : [...spec.expectedHttpStatuses];
    jobs.push({
      pair,
      source: spec.source,
      target: spec.target,
      emptyInput: false,
      ...(expectedStatuses === undefined ? {} : { expectedHttpStatuses: expectedStatuses }),
      sample: {
        id: spec.id,
        origin: 'diversity',
        bytes: spec.bytes,
        axis: spec.axis,
        expectOutcome: spec.expectOutcome,
        ...(expectedStatuses === undefined ? {} : { expectedHttpStatuses: expectedStatuses }),
      },
    });
  }
  return { jobs, files, unavailable };
}

/** Runs the probe against the service `deps.client` points at and returns the report; the gate is judged by the caller. */
export async function runProbe(options: ProbeOptions, deps: ProbeDeps): Promise<RunReport> {
  const log = deps.log ?? (() => undefined);
  const startedAt = new Date();
  const catalogue = await loadCatalogue(deps.client);
  const selection = selectPairs(catalogue, { mode: options.mode, pairs: options.pairs, limit: options.limit });
  const categoryOf = (format: string): string => catalogue.find((entry) => entry.id === format)?.category ?? 'unknown';
  const resolved = await resolveSamples(selection.pairs, options, deps, categoryOf);
  const diversity =
    options.includeDiversity === true && deps.diversity !== undefined && deps.diversity.length > 0
      ? resolveDiversityJobs(catalogue, deps.diversity, {
          allowedPairs: options.pairs === undefined ? undefined : new Set(selection.pairs),
          limit: options.limit,
        })
      : { jobs: [], files: new Map<string, string>(), unavailable: [] };
  const allJobs = [...resolved.jobs, ...diversity.jobs];
  const fileFor = (job: PlannedJob): string =>
    job.sample.origin === 'diversity' ? diversity.files.get(`${job.pair}#${job.sample.id}`)! : resolved.files.get(job.pair)!;
  log(
    `${allJobs.length} jobs planned (${resolved.jobs.length} standard of ${selection.pairs.length} pairs, ${diversity.jobs.length} diversity, ${resolved.noSample.length} without a sample), concurrency ${options.concurrency}${options.creditBudget === undefined ? '' : `, credit budget ${options.creditBudget}`}`
  );

  const governor = new Governor({
    timeCapMs: options.timeCapMs,
    creditReserve: options.creditReserve,
    creditBudget: options.creditBudget,
    healthy: async () => {
      try {
        return (await deps.client.health()).status === HTTP_OK;
      } catch {
        return false;
      }
    },
    clock: deps.clock,
  });
  const started = performance.now();
  let done = 0;
  const { results, rest } = await runLimited(allJobs, options.concurrency, async (job): Promise<JobRecord> => {
    const record = await executeJob(job, fs.readFileSync(fileFor(job)), {
      client: deps.client,
      governor,
      tools: deps.tools,
      categoryOf,
      family: familyOf(job.pair, catalogue),
      forceAsync: options.forceAsync,
      rawSync: options.rawSync === true,
      clock: deps.clock,
      pollIntervalMs: options.pollIntervalMs,
    });
    done += 1;
    const tag = job.sample.axis === undefined ? '' : ` [${job.sample.axis}]`;
    log(`[${done}/${allJobs.length}] ${record.pair}${tag} ${record.verdict}${record.timing === null ? '' : ` ${Math.round(record.timing.convertMs)} ms`}${record.detail === undefined ? '' : `: ${record.detail}`}`);
    return record;
  });
  const stop: StopRun | null = governor.stop;
  return {
    schema: REPORT_SCHEMA,
    mode: options.mode,
    baseUrl: deps.client.baseUrl,
    commit: deps.commit,
    startedAt: startedAt.toISOString(),
    elapsedMs: Math.round(performance.now() - started),
    creditsSpent: governor.creditsSpent,
    ...(options.creditBudget === undefined ? {} : { creditBudget: options.creditBudget }),
    planned: allJobs.length,
    notRun: rest.map((job) => (job.sample.origin === 'diversity' ? `${job.pair}#${job.sample.id}` : job.pair)),
    notAdvertised: selection.notAdvertised,
    noSample: resolved.noSample,
    sourceFormats: resolved.sourceFormats,
    unreachableFormats: resolved.unreachableFormats,
    unavailable: [...resolved.unavailable, ...diversity.unavailable],
    stopped: stop === null ? null : { reason: stop.reason, message: stop.message },
    tools: Object.fromEntries(Object.entries(deps.tools).map(([name, file]) => [name, file === '' ? 'missing' : file])),
    jobs: results,
  };
}
