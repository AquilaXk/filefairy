/**
 * The gate of a run and the baseline it reads. The baseline (bench/production/baseline.json) keeps, for every pair the probe has seen,
 * the verdict, the median of its last convert times and its quality score; the families sum those up as pass rate and p50.
 * A run fails on:
 *   regression    a pair that was ok in the baseline is refused, broken, timed out or answers bad output now
 *   slower        the median over a family's pairs of (convert time / baseline convert time) is above SLOWDOWN_FACTOR, and the
 *                 medians differ by more than SLOWDOWN_SLACK_MS (network noise on a pair of a few hundred milliseconds)
 *   quality       a score below the baseline's by more than QUALITY_TOLERANCE of its metric
 *   pass-rate     a family's pass rate is more than PASS_RATE_TOLERANCE below the baseline's
 *   incomplete    the run stopped (5xx streak, unhealthy service, credits, time cap, key refused) or left pairs unrun
 *   samples       too many corpus files unreachable (entry 512's bound, see sampleBound)
 * A baseline with no pairs is the bootstrap: only `incomplete` and `samples` can fail, and the report says no baseline was read.
 * Throttled jobs (429 after the retries) are the service protecting itself: listed, left out of every rate.
 */
import { median } from '../stats';
import { MAX_UNAVAILABLE_FILES, MAX_UNAVAILABLE_SHARE } from '../realworld/report';
import { isExpectedTypedError } from './classify';
import { BASELINE_SCHEMA, MIN_PAIRS_PER_FAMILY, PASS_RATE_TOLERANCE, QUALITY_TOLERANCE, SLOWDOWN_FACTOR, SLOWDOWN_SLACK_MS } from './config';
import type { JobRecord, Quality, RunReport, Verdict } from './types';

/** Convert times kept per pair; the baseline value is their median. */
export const BASELINE_SAMPLES = 5;

export interface BaselinePair {
  verdict: Verdict;
  family: string;
  /** Convert times of the last runs that were ok, oldest first. */
  samplesMs: number[];
  quality: Quality | null;
}

export interface BaselineFamily {
  pairs: number;
  passRate: number;
  p50ConvertMs: number | null;
}

export interface Baseline {
  schema: number;
  commit: string | null;
  updatedAt: string | null;
  pairs: Record<string, BaselinePair>;
  families: Record<string, BaselineFamily>;
}

export class BaselineError extends Error {}

export const emptyBaseline = (): Baseline => ({ schema: BASELINE_SCHEMA, commit: null, updatedAt: null, pairs: {}, families: {} });

export function parseBaseline(text: string): Baseline {
  const value = JSON.parse(text) as Partial<Baseline>;
  if (value.schema !== BASELINE_SCHEMA || typeof value.pairs !== 'object' || value.pairs === null || typeof value.families !== 'object' || value.families === null) {
    throw new BaselineError(`the baseline is not a schema ${BASELINE_SCHEMA} probe baseline`);
  }
  for (const [pair, entry] of Object.entries(value.pairs)) {
    if (typeof entry?.verdict !== 'string' || typeof entry.family !== 'string' || !Array.isArray(entry.samplesMs) || !entry.samplesMs.every((ms) => typeof ms === 'number')) {
      throw new BaselineError(`the baseline entry of ${pair} is malformed`);
    }
  }
  return value as Baseline;
}

const baselineMs = (entry: BaselinePair): number | null => (entry.samplesMs.length === 0 ? null : median(entry.samplesMs));
const counted = (job: JobRecord): boolean => job.verdict !== 'throttled';

function summariseFamilies(pairs: Record<string, BaselinePair>): Record<string, BaselineFamily> {
  const byFamily = new Map<string, BaselinePair[]>();
  for (const entry of Object.values(pairs)) byFamily.set(entry.family, [...(byFamily.get(entry.family) ?? []), entry]);
  return Object.fromEntries(
    [...byFamily].sort(([a], [b]) => a.localeCompare(b)).map(([family, entries]) => {
      const times = entries.map(baselineMs).filter((ms): ms is number => ms !== null);
      return [family, { pairs: entries.length, passRate: entries.filter((entry) => entry.verdict === 'ok').length / entries.length, p50ConvertMs: times.length === 0 ? null : Math.round(median(times)) }];
    })
  );
}

/** The baseline after `report`: pairs it ran take their new state, the others keep the old one (diversity fixtures never pollute the baseline). */
export function updateBaseline(previous: Baseline, report: RunReport): Baseline {
  const pairs: Record<string, BaselinePair> = { ...previous.pairs };
  for (const job of report.jobs.filter((entry) => entry.input.origin !== 'diversity' && counted(entry))) {
    const before = pairs[job.pair];
    const samples = job.verdict === 'ok' && job.timing !== null ? [...(before?.samplesMs ?? []), Math.round(job.timing.convertMs)].slice(-BASELINE_SAMPLES) : (before?.samplesMs ?? []);
    pairs[job.pair] = { verdict: job.verdict, family: job.family, samplesMs: samples, quality: job.verdict === 'ok' ? job.quality : null };
  }
  const sorted = Object.fromEntries(Object.entries(pairs).sort(([a], [b]) => a.localeCompare(b)));
  return { schema: BASELINE_SCHEMA, commit: report.commit, updatedAt: report.startedAt, pairs: sorted, families: summariseFamilies(sorted) };
}

export type FailureKind = 'regression' | 'slower' | 'quality' | 'pass-rate' | 'incomplete' | 'samples' | 'diversity';

export interface GateFailure {
  kind: FailureKind;
  subject: string;
  message: string;
}

export interface FamilyOutcome {
  family: string;
  pairs: number;
  passRate: number;
  p50ConvertMs: number | null;
  /** Median over the pairs present in the baseline of convert time over baseline convert time. */
  medianRatio: number | null;
}

export interface GateResult {
  pass: boolean;
  bootstrap: boolean;
  failures: GateFailure[];
  throttled: string[];
  families: FamilyOutcome[];
}

/** Entry 512's bound on unreachable corpus files: at most MAX_UNAVAILABLE_SHARE of the files planned and at most MAX_UNAVAILABLE_FILES. */
export function sampleBound(unreachable: number, planned: number): { pass: boolean; limit: number } {
  const limit = Math.min(MAX_UNAVAILABLE_FILES, planned * MAX_UNAVAILABLE_SHARE);
  return { pass: unreachable <= limit, limit };
}

function checkJob(job: JobRecord, base: BaselinePair): GateFailure[] {
  if (base.verdict !== 'ok' || !counted(job)) return [];
  if (job.verdict !== 'ok') return [{ kind: 'regression', subject: job.pair, message: `was ok in the baseline, now ${job.verdict}${job.httpStatus === null ? '' : ` (HTTP ${job.httpStatus})`}: ${job.detail ?? ''}`.trim() }];
  const was = base.quality;
  const tolerance = was === null ? undefined : QUALITY_TOLERANCE[was.metric];
  if (was !== null && tolerance !== undefined && job.quality?.metric === was.metric && job.quality.value < was.value - tolerance) {
    return [{ kind: 'quality', subject: job.pair, message: `${was.metric} ${job.quality.value.toFixed(4)}, baseline ${was.value.toFixed(4)}, tolerance ${tolerance}` }];
  }
  return [];
}

/** Pass rate (throttled jobs left out) and p50 convert time of the jobs that were ok, of one family. */
function familyStats(jobs: readonly JobRecord[]): Pick<FamilyOutcome, 'passRate' | 'p50ConvertMs'> {
  const rated = jobs.filter(counted);
  const times = rated.filter((job) => job.verdict === 'ok' && job.timing !== null).map((job) => job.timing!.convertMs);
  return { passRate: rated.length === 0 ? 1 : rated.filter((job) => job.verdict === 'ok').length / rated.length, p50ConvertMs: times.length === 0 ? null : Math.round(median(times)) };
}

function checkFamily(family: string, jobs: JobRecord[], baseline: Baseline): { outcome: FamilyOutcome; failures: GateFailure[] } {
  const { passRate, p50ConvertMs } = familyStats(jobs);
  const ratios: number[] = [];
  const pairs: { now: number; was: number }[] = [];
  for (const job of jobs.filter(counted)) {
    const was = job.verdict === 'ok' && job.timing !== null && baseline.pairs[job.pair]?.verdict === 'ok' ? baselineMs(baseline.pairs[job.pair]) : null;
    if (was !== null && job.timing !== null) {
      ratios.push(job.timing.convertMs / Math.max(was, 1));
      pairs.push({ now: job.timing.convertMs, was });
    }
  }
  const outcome: FamilyOutcome = { family, pairs: jobs.length, passRate, p50ConvertMs, medianRatio: ratios.length === 0 ? null : median(ratios) };
  const failures: GateFailure[] = [];
  const slackOver = pairs.length > 0 && median(pairs.map((p) => p.now)) - median(pairs.map((p) => p.was)) > SLOWDOWN_SLACK_MS;
  if (ratios.length >= MIN_PAIRS_PER_FAMILY && outcome.medianRatio! > SLOWDOWN_FACTOR && slackOver) {
    failures.push({ kind: 'slower', subject: family, message: `median convert time is ${outcome.medianRatio!.toFixed(2)} times the baseline's over ${ratios.length} pairs, limit ${SLOWDOWN_FACTOR}` });
  }
  const was = baseline.families[family];
  if (was !== undefined && jobs.length >= MIN_PAIRS_PER_FAMILY && passRate < was.passRate - PASS_RATE_TOLERANCE) {
    failures.push({ kind: 'pass-rate', subject: family, message: `pass rate ${(passRate * 100).toFixed(0)}%, baseline ${(was.passRate * 100).toFixed(0)}%, tolerance ${PASS_RATE_TOLERANCE * 100} points` });
  }
  return { outcome, failures };
}

function checkDiversityJob(job: JobRecord): GateFailure[] {
  if (!counted(job)) return [];
  const subject = `${job.pair} [${job.input.id}]`;
  if (job.input.expectOutcome === 'typed-error') {
    if (isExpectedTypedError(job)) return [];
    const expected = job.input.expectedHttpStatuses?.join('/') ?? '400/413/415/422';
    return [
      {
        kind: 'diversity',
        subject,
        message: `corrupt fixture expected a typed ${expected} refusal, got ${job.verdict}${job.httpStatus === null ? '' : ` (HTTP ${job.httpStatus})`}: ${job.detail ?? ''}`.trim(),
      },
    ];
  }
  if (job.verdict !== 'ok') {
    return [
      {
        kind: 'diversity',
        subject,
        message: `diversity fixture (${job.input.axis ?? 'unknown'}) expected ok, got ${job.verdict}${job.httpStatus === null ? '' : ` (HTTP ${job.httpStatus})`}: ${job.detail ?? ''}`.trim(),
      },
    ];
  }
  return [];
}

export function evaluateGate(report: RunReport, baseline: Baseline): GateResult {
  const bootstrap = Object.keys(baseline.pairs).length === 0;
  const failures: GateFailure[] = [];
  const families: FamilyOutcome[] = [];
  const byFamily = new Map<string, JobRecord[]>();
  const diversityJobs: JobRecord[] = [];
  for (const job of report.jobs) {
    if (job.input.origin === 'diversity') {
      diversityJobs.push(job);
    } else {
      byFamily.set(job.family, [...(byFamily.get(job.family) ?? []), job]);
    }
  }
  for (const [family, jobs] of [...byFamily].sort(([a], [b]) => a.localeCompare(b))) {
    if (bootstrap) {
      families.push({ family, pairs: jobs.length, ...familyStats(jobs), medianRatio: null });
      continue;
    }
    for (const job of jobs) if (baseline.pairs[job.pair] !== undefined) failures.push(...checkJob(job, baseline.pairs[job.pair]));
    const checked = checkFamily(family, jobs, baseline);
    families.push(checked.outcome);
    failures.push(...checked.failures);
  }
  for (const job of diversityJobs) failures.push(...checkDiversityJob(job));
  if (report.stopped !== null) failures.push({ kind: 'incomplete', subject: report.stopped.reason, message: report.stopped.message });
  else if (report.notRun.length > 0) failures.push({ kind: 'incomplete', subject: 'not-run', message: `${report.notRun.length} planned pairs did not run` });
  const bound = sampleBound(report.unreachableFormats.length, report.sourceFormats);
  if (!bound.pass) failures.push({ kind: 'samples', subject: 'corpus', message: `${report.unreachableFormats.length} source formats had no reachable sample file, more than ${bound.limit.toFixed(1)} (entry 512)` });
  return { pass: failures.length === 0, bootstrap, failures, throttled: report.jobs.filter((job) => job.verdict === 'throttled').map((job) => job.pair), families };
}
