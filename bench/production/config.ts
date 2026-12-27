/** Named limits of the production probe (docs/policy-decisions.md, entry 516). */
import fs from 'node:fs';
import path from 'node:path';
import { RAW_CAMERA_FORMATS } from '../../src/lib/conversions/raw-formats';

export const PRODUCTION_BASE_URL = 'https://convert.aquilaxk.site';
/** The only environment variable that carries the probe's API key. A GitHub secret of the same name feeds it in CI. */
export const API_KEY_ENV = 'EASYCONVERT_PROD_PROBE_API_KEY';

/** Priority order of API key env vars checked by `resolveProductionApiKey` when no explicit var is given. */
export const PRODUCTION_API_KEY_ENV_PRIORITY = [
  API_KEY_ENV,
  'EASYCONVERT_QA_API_KEY',
  'EASYCONVERT_PROBE_API_KEY',
] as const;

export interface ResolvedApiKey {
  readonly apiKey: string;
  readonly source: string;
}

const ENV_LINE_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function stripEnvValueQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  const commentIdx = trimmed.indexOf(' #');
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

/** Safely parses `KEY=VALUE` lines from a `.env` file without executing shell commands. */
export function parseDotEnv(content: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = ENV_LINE_RE.exec(line);
    if (!match) continue;
    entries[match[1]] = stripEnvValueQuotes(match[2]);
  }
  return entries;
}

function primaryCheckoutEnvFile(repoRoot: string): string | null {
  const gitMarker = path.join(repoRoot, '.git');
  try {
    if (!fs.existsSync(gitMarker) || !fs.statSync(gitMarker).isFile()) return null;
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitMarker, 'utf8'));
    if (!match?.[1]) return null;
    const gitDir = path.resolve(repoRoot, match[1].trim());
    if (path.basename(path.dirname(gitDir)) !== 'worktrees') return null;
    const commonGitDir = path.dirname(path.dirname(gitDir));
    return path.join(path.dirname(commonGitDir), '.env');
  } catch {
    return null;
  }
}

function candidateEnvFiles(explicitFile?: string): string[] {
  if (explicitFile !== undefined) return [explicitFile];
  const repoRoot = path.resolve(__dirname, '..', '..');
  const candidates: string[] = [];
  const add = (file: string | null): void => {
    if (file !== null && !candidates.includes(file)) candidates.push(file);
  };
  add(path.join(repoRoot, '.env'));
  add(path.resolve(process.cwd(), '.env'));
  add(primaryCheckoutEnvFile(repoRoot));
  return candidates;
}

/**
 * Resolves the production API key without printing or logging its value:
 * 1. Checks `process.env[preferredEnv]` (if given), else `EASYCONVERT_PROD_PROBE_API_KEY`, `EASYCONVERT_QA_API_KEY`, `EASYCONVERT_PROBE_API_KEY`.
 * 2. Falls back to reading `<repo>/.env` safely (pure text parser, no shell execution) for those same keys in priority order.
 * 3. Fails closed with a clear error naming only the checked variable names when none is set.
 */
export function resolveProductionApiKey(
  preferredEnv?: string,
  options?: { env?: Readonly<Record<string, string | undefined>>; envFile?: string }
): ResolvedApiKey {
  const env = options?.env ?? process.env;
  const preferred = preferredEnv?.trim();
  const names: string[] = preferred && preferred.length > 0 ? [preferred] : [...PRODUCTION_API_KEY_ENV_PRIORITY];

  for (const name of names) {
    const value = env[name]?.trim();
    if (value) {
      return { apiKey: value, source: `env:${name}` };
    }
  }

  for (const envFile of candidateEnvFiles(options?.envFile)) {
    if (!fs.existsSync(envFile)) continue;
    let parsed: Record<string, string>;
    try {
      parsed = parseDotEnv(fs.readFileSync(envFile, 'utf8'));
    } catch {
      continue;
    }
    for (const name of names) {
      const value = parsed[name]?.trim();
      if (value) {
        return { apiKey: value, source: `.env:${name}` };
      }
    }
  }

  throw new Error(
    `No production API key found. Checked environment and .env for: ${names.join(', ')}.`
  );
}

export type ProbeMode = 'daily' | 'weekly' | 'manual';

/** Never more than this many requests in flight against production, whatever `--concurrency` says. */
export const MAX_IN_FLIGHT = 2;
export const DEFAULT_CONCURRENCY: Readonly<Record<ProbeMode, number>> = { daily: 1, weekly: 2, manual: 1 };

/** Largest sample a mode uploads by default: a daily run stays small, the weekly and manual runs stay under the 10 MiB synchronous limit. */
export const MAX_SAMPLE_BYTES: Readonly<Record<ProbeMode, number>> = { daily: 2 * 1024 * 1024, weekly: 8 * 1024 * 1024, manual: 8 * 1024 * 1024 };
/** Largest full-size camera RAW sample allowed in weekly and manual runs: covers the largest fixture and matches the server's 64 MiB single-request file limit. */
export const MAX_RAW_SAMPLE_BYTES = 64 * 1024 * 1024;
/** Largest sample a mode may upload for `format`: full-size camera RAW sensors in weekly and manual runs, else the mode cap. */
export function maxSampleBytes(mode: ProbeMode, format: string): number {
  if (mode !== 'daily' && RAW_CAMERA_FORMATS.has(format)) return MAX_RAW_SAMPLE_BYTES;
  return MAX_SAMPLE_BYTES[mode];
}
/** Samples smaller than this are skipped when a larger one exists: a few bytes of a format are rarely a representative input. */
export const MIN_REPRESENTATIVE_BYTES = 1024;
/** Candidates of one source format tried in turn when a sample cannot be fetched. */
export const SAMPLE_CANDIDATES = 3;

/** Wall-clock budget of a run, checked before each job starts; a job in flight finishes. */
export const TIME_CAP_MS: Readonly<Record<ProbeMode, number>> = { daily: 40 * 60_000, weekly: 150 * 60_000, manual: 30 * 60_000 };
/** One request, upload and conversion together; the server's own synchronous deadline answers 504 well before this. */
export const REQUEST_TIMEOUT_MS = 330_000;
export const HEALTH_TIMEOUT_MS = 15_000;
/** A job that the server queued (202) and does not finish in this time is reported as a hang. */
export const JOB_POLL_TIMEOUT_MS = 10 * 60_000;
export const JOB_POLL_INTERVAL_MS = 1500;
/** Largest response (JSON, result bytes) the probe reads: 256 MiB covers the largest full-size RAW result (a 227 MiB PSD) while staying bounded. */
export const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

/** The run stops after this many answers in a row of 5xx (a 429 or a 503 that asks to wait is not one of them: it is waited out). */
export const MAX_CONSECUTIVE_5XX = 5;
/** A 429 or 503 is retried this many times, each after the wait the server asked for. */
export const MAX_BUSY_RETRIES = 2;
/** The readiness probe runs before the first job and then every this many jobs, and again after every 5xx. */
export const HEALTH_EVERY_JOBS = 20;
/** When the readiness probe is not healthy: wait, doubling, this many times before the run stops. */
export const HEALTH_BACKOFF_START_MS = 30_000;
export const HEALTH_BACKOFF_TRIES = 4;
/** The run stops, as not finished, when the credits left are below this reserve plus the next job's cost. */
export const DEFAULT_CREDIT_RESERVE = 50;
/** Hard ceiling on cumulative credits a single run may spend, regardless of how many credits remain on the account. */
export const DEFAULT_CREDIT_BUDGET: Readonly<Record<ProbeMode, number>> = { daily: 120, weekly: 4_000, manual: 4_000 };

/** Daily set: format categories with 4 to 6 pairs each (pairs.ts); about 50 to 80 jobs. */
export const DAILY_MIN_PAIRS = 50;
export const DAILY_MAX_PAIRS = 80;

/** Gate: a family whose median ratio of convert time to baseline passes this factor fails the run ... */
export const SLOWDOWN_FACTOR = 1.5;
/** ... after this much absolute slack, so a pair of a few hundred milliseconds cannot fail on network noise ... */
export const SLOWDOWN_SLACK_MS = 250;
/** ... and only for a family with at least this many pairs present in both the run and the baseline. */
export const MIN_PAIRS_PER_FAMILY = 3;
/** Gate: a family's pass rate may fall this far (absolute, 0.05 = 5 points) below the baseline's. */
export const PASS_RATE_TOLERANCE = 0.05;
/** Gate: a quality score may fall this far (absolute) below the baseline's, by metric. */
export const QUALITY_TOLERANCE: Readonly<Record<string, number>> = { ssim: 0.02, 'pixel-similarity': 0.02, 'word-f1': 0.03, 'duration-ratio': 0.02 };

export const REPORT_SCHEMA = 1;
export const BASELINE_SCHEMA = 1;
export const CLASSIFICATION_SCHEMA = 1;
