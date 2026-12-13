/**
 * The probe itself: pick the pairs from the production catalogue, fetch their samples, run the jobs under the governor and
 * return the report. The command line (run.ts) and the tests both call runProbe.
 */
import fs from 'node:fs';
import { type ProbeMode, REPORT_SCHEMA, SAMPLE_CANDIDATES } from './config';
import type { ProbeClient } from './client';
import { executeJob } from './execute';
import { Governor, runLimited, type StopRun, type Clock } from './protect';
import { indexCandidates, loadSample, needsSoundCheck, type LoadedSample, type SampleCandidate } from './samples';
import { CatalogueError, type CatalogueFormat, familyOf, parseCatalogue, selectPairs, splitPair } from './select';
import type { JobRecord, PlannedJob, RunReport, UnavailableSample } from './types';
import type { ProbeTools } from './validate';

const HTTP_OK = 200;

export interface ProbeOptions {
  mode: ProbeMode;
  pairs?: string[];
  limit?: number;
  concurrency: number;
  forceAsync: boolean;
  cacheDir: string;
  creditReserve: number;
  timeCapMs: number;
  pollIntervalMs?: number;
}

export interface ProbeDeps {
  client: ProbeClient;
  tools: ProbeTools;
  candidates: readonly SampleCandidate[];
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
/** Where a pair takes its sample from: its source format, or the source format's files that have sound when the target is audio. */
function sampleSlot(source: string, target: string, categoryOf: (format: string) => string): string {
  return categoryOf(source) === 'video' && categoryOf(target) === 'audio' ? `${source}${SOUND_SLOT}` : source;
}
const SOUND_SLOT = '+sound';

async function resolveSamples(pairs: readonly string[], options: ProbeOptions, deps: ProbeDeps, categoryOf: (format: string) => string): Promise<Resolved> {
  const index = indexCandidates(deps.candidates, options.mode);
  const slots = [...new Set(pairs.map((pair) => { const { source, target } = splitPair(pair); return sampleSlot(source, target, categoryOf); }))];
  const loaded = new Map<string, LoadedSample | null>();
  const unavailable: UnavailableSample[] = [];
  const unreachableFormats: string[] = [];
  const soundCheck = needsSoundCheck(deps.tools.ffprobe);
  const withCandidates = new Set<string>();
  for (const slot of slots) {
    const sound = slot.endsWith(SOUND_SLOT);
    const source = sound ? slot.slice(0, -SOUND_SLOT.length) : slot;
    const candidates = index.get(source);
    if (candidates === undefined) {
      loaded.set(slot, null);
      continue;
    }
    withCandidates.add(source);
    const result = await loadSample(candidates, { cacheDir: options.cacheDir, attempts: SAMPLE_CANDIDATES, unsuitable: sound ? soundCheck : undefined });
    unavailable.push(...result.unavailable);
    // A slot whose candidates were all read but none suits (no video with sound) has no sample; only unread ones make it unreachable.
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

/** Runs the probe against the service `deps.client` points at and returns the report; the gate is judged by the caller. */
export async function runProbe(options: ProbeOptions, deps: ProbeDeps): Promise<RunReport> {
  const log = deps.log ?? (() => undefined);
  const startedAt = new Date();
  const catalogue = await loadCatalogue(deps.client);
  const selection = selectPairs(catalogue, { mode: options.mode, pairs: options.pairs, limit: options.limit });
  const categoryOf = (format: string): string => catalogue.find((entry) => entry.id === format)?.category ?? 'unknown';
  const resolved = await resolveSamples(selection.pairs, options, deps, categoryOf);
  log(`${resolved.jobs.length} jobs planned of ${selection.pairs.length} pairs (${resolved.noSample.length} without a sample), concurrency ${options.concurrency}`);

  const governor = new Governor({
    timeCapMs: options.timeCapMs,
    creditReserve: options.creditReserve,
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
  const { results, rest } = await runLimited(resolved.jobs, options.concurrency, async (job): Promise<JobRecord> => {
    const record = await executeJob(job, fs.readFileSync(resolved.files.get(job.pair)!), {
      client: deps.client,
      governor,
      tools: deps.tools,
      categoryOf,
      family: familyOf(job.pair, catalogue),
      forceAsync: options.forceAsync,
      clock: deps.clock,
      pollIntervalMs: options.pollIntervalMs,
    });
    done += 1;
    log(`[${done}/${resolved.jobs.length}] ${record.pair} ${record.verdict}${record.timing === null ? '' : ` ${Math.round(record.timing.convertMs)} ms`}${record.detail === undefined ? '' : `: ${record.detail}`}`);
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
    planned: resolved.jobs.length,
    notRun: rest.map((job) => job.pair),
    notAdvertised: selection.notAdvertised,
    noSample: resolved.noSample,
    sourceFormats: resolved.sourceFormats,
    unreachableFormats: resolved.unreachableFormats,
    unavailable: resolved.unavailable,
    stopped: stop === null ? null : { reason: stop.reason, message: stop.message },
    tools: Object.fromEntries(Object.entries(deps.tools).map(([name, file]) => [name, file === '' ? 'missing' : file])),
    jobs: results,
  };
}
