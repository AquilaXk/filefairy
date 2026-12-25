/** Shared shapes of the production probe: a planned job, what one job recorded, and the report of a run. */
import type { DiversityAxis, DiversityExpectation } from '../corpus/diversity';
import type { ProbeMode } from './config';

/**
 * ok          the conversion answered 200 (or a finished job) and the output passed every check
 * refused     a typed refusal: 4xx, or 503 with an engine that is not installed; the server said why
 * bad-output  the server answered but the output is empty, unreadable, of the wrong type or the wrong size
 * server-error 5xx other than the two above, or no answer at all (network failure)
 * timeout     504, or a queued job that did not finish in time
 * throttled   429 or a 503 that asks to wait, still refused after the retries
 */
export type Verdict = 'ok' | 'refused' | 'bad-output' | 'server-error' | 'timeout' | 'throttled';

/** Verdicts that count as a conversion that broke. */
export const BROKEN_VERDICTS: ReadonlySet<Verdict> = new Set<Verdict>(['bad-output', 'server-error', 'timeout']);

export interface SampleRef {
  /** The corpus manifest id, diversity fixture id, or repository path of a committed fixture. */
  id: string;
  origin: 'corpus' | 'fixture' | 'diversity';
  bytes: number;
  /** Diversity variation axis when `origin === 'diversity'`. */
  axis?: DiversityAxis;
  /** Expected outcome when `origin === 'diversity'` (`typed-error` for corrupt inputs). */
  expectOutcome?: DiversityExpectation;
  /** Allowed 4xx HTTP statuses when `expectOutcome === 'typed-error'`. */
  expectedHttpStatuses?: number[];
}

export interface PlannedJob {
  /** `source->target`, the registry ids. */
  pair: string;
  source: string;
  target: string;
  sample: SampleRef;
  /** The corpus manifest marks the sample as having no content, so zero bytes are its right output. */
  emptyInput: boolean;
  /** Expected 4xx HTTP statuses for negative (`corrupt`) diversity inputs. */
  expectedHttpStatuses?: number[];
}

export interface Timing {
  /** Upload and everything before the server starts work. For the synchronous route it is the request time less the server's own time. */
  uploadMs: number;
  /** Queue and conversion: the server's own time for the synchronous route, the wait for the finished job otherwise. */
  convertMs: number;
  downloadMs: number;
  totalMs: number;
}

export interface Quality {
  metric: string;
  value: number;
}

export interface Validation {
  problem: string | null;
  pages?: number;
  width?: number;
  height?: number;
}

export type Deletion = 'deleted' | 'kept' | 'not-attempted';

export interface JobRecord {
  pair: string;
  source: string;
  target: string;
  family: string;
  input: SampleRef;
  verdict: Verdict;
  httpStatus: number | null;
  transport: 'sync' | 'sync-raw' | 'async';
  /** Requests sent for the conversion: 1, plus one for each wait on a 429 or 503. */
  attempts: number;
  timing: Timing | null;
  outputBytes: number | null;
  mimeType: string | null;
  validation: Validation | null;
  quality: Quality | null;
  deletion: Deletion;
  /** Credits the account reported after the request, when it said. */
  creditsRemaining: number | null;
  detail?: string;
}

export interface UnavailableSample {
  file: string;
  reason: string;
}

export type StopReason = 'time-cap' | 'consecutive-5xx' | 'unhealthy' | 'credits' | 'credit-budget' | 'auth' | 'rate-limit-too-long';

export interface RunReport {
  schema: number;
  mode: ProbeMode;
  baseUrl: string;
  commit: string;
  startedAt: string;
  elapsedMs: number;
  /** Cumulative credits spent by completed jobs in this run, when tracked. */
  creditsSpent?: number;
  /** Hard per-run credit spend cap enforced by the governor, when configured. */
  creditBudget?: number;
  /** Pairs the run planned (every pair with a sample), and those among them left unrun because the run stopped. */
  planned: number;
  notRun: string[];
  /** Pairs the run was asked for that the catalogue does not advertise. */
  notAdvertised: string[];
  /** Pairs of the selection whose source format has no sample file at all. */
  noSample: string[];
  /** Source formats the run took a sample of (or tried to), the unit of entry 512's bound. */
  sourceFormats: number;
  /** Source formats whose candidates all failed to load. */
  unreachableFormats: string[];
  /** Every sample file that could not be read, also where a later candidate of the format stood in. */
  unavailable: UnavailableSample[];
  stopped: { reason: StopReason; message: string } | null;
  tools: Record<string, string>;
  jobs: JobRecord[];
}
