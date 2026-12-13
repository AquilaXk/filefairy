/**
 * The differential judge: the same files through the same pairs on the head and on an earlier run, so a file that converted
 * before and does not now is a regression even when no reference tool can open it. The earlier run is the result set of the last
 * full run, kept as an artifact; a job counts only when both sides ran the same file to the same target.
 */
import type { UnavailableFile } from '../judge';
import { boundUnavailable, evaluate, type GateResult, type JobRecord, knownIssue, type KnownFailure, knownRefusal, type KnownRefusal } from '../report';
import type { Verdict } from '../verdict';

export interface Regression {
  file: string;
  source: string;
  target: string;
  before: Verdict;
  now: Verdict;
  detail?: string;
}

export interface Differential {
  regressions: Regression[];
  /** Jobs present in both result sets. */
  compared: number;
  /** Jobs present in only one result set (a changed target list, a file added to or dropped from the night). */
  notComparable: number;
  /** Jobs that failed or were refused before and convert now. */
  repaired: number;
}

const keyOf = (job: JobRecord): string => `${job.file}\u0000${job.target}`;

export function differential(previous: readonly JobRecord[], current: readonly JobRecord[]): Differential {
  const before = new Map(previous.map((job) => [keyOf(job), job]));
  const regressions: Regression[] = [];
  let compared = 0;
  let repaired = 0;
  for (const job of current) {
    const earlier = before.get(keyOf(job));
    if (earlier === undefined) continue;
    compared++;
    if (earlier.verdict === 'ok' && job.verdict !== 'ok') {
      regressions.push({ file: job.file, source: job.source, target: job.target, before: earlier.verdict, now: job.verdict, ...(job.detail === undefined ? {} : { detail: job.detail }) });
    }
    if (earlier.verdict !== 'ok' && job.verdict === 'ok') repaired++;
  }
  const notComparable = previous.length - compared + (current.length - compared);
  return { regressions, compared, notComparable, repaired };
}

export interface RegressionGate extends GateResult {
  /** Regressions no known failure explains. */
  regressions: Regression[];
  knownRegressions: { regression: Regression; issue: number }[];
  /** Regressions that are typed refusals a known refusal explains: the earlier `ok` was the output of a damaged file, not a conversion. */
  explainedRefusals: { regression: Regression; reason: string }[];
  /** Null when there was no earlier result set to compare with. */
  differential: Differential | null;
  /** Corpus files that could not be fetched, or whose bytes differ from the manifest: the corpus is wrong, not the converter. */
  unavailable: UnavailableFile[];
  /** Why the unavailable files fail the run (more than the bound of `report.ts`); absent when they are within it. */
  unavailableReason?: string;
}

function asJob(regression: Regression): JobRecord {
  return { file: regression.file, source: regression.source, target: regression.target, verdict: regression.now, ms: 0, ...(regression.detail === undefined ? {} : { detail: regression.detail }) };
}

/**
 * The gate of a run: any crash, hang or bad output, and any regression, unless a known failure with an issue explains it or, for a
 * refusal, a known refusal does (file, pair and message); and more unfetchable corpus files than the bound of the real-world run
 * (`MAX_UNAVAILABLE_FILES`, `MAX_UNAVAILABLE_SHARE`): a host down for a night does not fail a run of 20,000 files.
 */
export function evaluateRegression(
  jobs: readonly JobRecord[],
  previous: readonly JobRecord[] | null,
  knownFailures: readonly KnownFailure[],
  unavailable: readonly UnavailableFile[] = [],
  knownRefusals: readonly KnownRefusal[] = []
): RegressionGate {
  const base = evaluate(jobs, null, knownFailures, knownRefusals);
  const result = previous === null ? null : differential(previous, jobs);
  const regressions: Regression[] = [];
  const knownRegressions: RegressionGate['knownRegressions'] = [];
  const explainedRefusals: RegressionGate['explainedRefusals'] = [];
  for (const regression of result?.regressions ?? []) {
    const job = asJob(regression);
    const issue = knownIssue(job, knownFailures);
    const refusal = knownRefusal(job, knownRefusals);
    if (issue !== null) knownRegressions.push({ regression, issue });
    else if (refusal !== null) explainedRefusals.push({ regression, reason: refusal.reason });
    else regressions.push(regression);
  }
  const fetched = boundUnavailable([...unavailable], jobs);
  return {
    ...base,
    pass: base.pass && regressions.length === 0 && fetched.pass,
    regressions,
    knownRegressions,
    explainedRefusals,
    differential: result,
    unavailable: fetched.files,
    ...(fetched.reason === undefined ? {} : { unavailableReason: fetched.reason }),
  };
}
