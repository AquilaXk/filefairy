/** Command line of the production probe: the flags, their defaults and the limits they may not pass. */
import os from 'node:os';
import path from 'node:path';
import { ArgumentError, flag, positiveInt } from '../realworld/cli';
import { DEFAULT_CONCURRENCY, DEFAULT_CREDIT_BUDGET, DEFAULT_CREDIT_RESERVE, MAX_IN_FLIGHT, PRODUCTION_BASE_URL, type ProbeMode, TIME_CAP_MS } from './config';
import type { ProbeOptions } from './probe';
import { parsePairList } from './select';

export const DEFAULT_BASELINE = path.join(__dirname, 'baseline.json');
const DEFAULT_CACHE = path.join(os.homedir(), '.cache', 'easyconvert-realworld');

export interface ProbeCommand {
  options: ProbeOptions;
  baseUrl: string;
  out: string;
  baselineFile: string;
  update: boolean;
  strict: boolean;
  apiKeyEnv?: string;
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseMode(value: string | undefined, hasPairs: boolean): ProbeMode {
  if (value === undefined) return hasPairs ? 'manual' : 'daily';
  if (value !== 'daily' && value !== 'weekly') throw new ArgumentError('--mode must be daily or weekly');
  return value;
}

export function parseCommand(args: string[]): ProbeCommand {
  const pairsArg = flag(args, '--pairs');
  const mode = parseMode(flag(args, '--mode'), pairsArg !== undefined);
  const concurrency = positiveInt(flag(args, '--concurrency'), DEFAULT_CONCURRENCY[mode], '--concurrency');
  if (concurrency > MAX_IN_FLIGHT) throw new ArgumentError(`--concurrency is at most ${MAX_IN_FLIGHT}: the probe never has more requests than that in flight`);
  const limitArg = flag(args, '--limit');
  const forceAsync = args.includes('--async');
  const rawSync = args.includes('--raw-sync');
  const update = args.includes('--update-baseline');
  const strict = args.includes('--strict-tools');
  const includeDiversity = args.includes('--include-diversity');
  const rest = args.filter((arg) => !['--async', '--raw-sync', '--update-baseline', '--strict-tools', '--include-diversity'].includes(arg));
  const baseUrl = flag(rest, '--base-url') ?? PRODUCTION_BASE_URL;
  const out = flag(rest, '--out') ?? 'probe-results';
  const baselineFile = flag(rest, '--baseline') ?? DEFAULT_BASELINE;
  const cacheDir = flag(rest, '--cache') ?? process.env.REALWORLD_CACHE ?? DEFAULT_CACHE;
  const creditReserve = positiveInt(flag(rest, '--credit-reserve'), DEFAULT_CREDIT_RESERVE, '--credit-reserve');
  const creditBudget = positiveInt(flag(rest, '--credit-budget'), DEFAULT_CREDIT_BUDGET[mode], '--credit-budget');
  const apiKeyEnv = flag(rest, '--api-key-env');
  if (apiKeyEnv !== undefined && !ENV_VAR_NAME_RE.test(apiKeyEnv)) {
    throw new ArgumentError('--api-key-env must be a valid environment variable name');
  }
  if (rest.length > 0) throw new ArgumentError(`unknown arguments: ${rest.join(' ')}`);
  const options: ProbeOptions = {
    mode,
    pairs: pairsArg === undefined ? undefined : parsePairList(pairsArg),
    limit: limitArg === undefined ? undefined : positiveInt(limitArg, 1, '--limit'),
    concurrency,
    forceAsync,
    rawSync,
    cacheDir,
    creditReserve,
    creditBudget,
    includeDiversity,
    timeCapMs: TIME_CAP_MS[mode],
  };
  return { options, baseUrl, out, baselineFile, update, strict, ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}) };
}
