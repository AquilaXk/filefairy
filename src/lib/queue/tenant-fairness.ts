/**
 * Per-tenant fairness of the queue consumers (docs/policy-decisions.md, entry 591).
 *
 * A queue hands out its waiting jobs in the order (priority band, running jobs the owner already has in this queue, arrival):
 * the band of a tier still wins, and within a band the owner with the fewest running jobs goes first, so one account's backlog
 * does not stand in front of another's single job. Three bounds sit on top of that order:
 *
 * - a window: only the first `TENANT_FAIR_SCAN_WINDOW` waiting jobs are looked at per pop (`TENANT_FAIR_SCAN_LIMIT` when none of them
 *   may start), so a pop costs a bounded number of reads;
 * - a queue cap: the resource queues of the heavy classes never run more than `QUEUE_TENANT_ACTIVE_LIMIT` jobs of one owner at once,
 *   whatever the number of workers, and the cap holds back a job without refusing it (the request was admitted by `mayEnqueue`);
 * - a worker cap: one worker never gives more than `WORKER_TENANT_SLOT_LIMIT` of its slots to one owner, so a slot stays free for others.
 *
 * The Redis engine (`POP_NEXT_WAITING_JOB_LUA_SCRIPT`) and the in-memory engine (`Queue._popNextWaiting`) implement the same rules.
 */

/** Waiting jobs a pop looks at first, in score order. A job further back is reached as the ones before it start. */
export const TENANT_FAIR_SCAN_WINDOW = 128;
/** Waiting jobs a pop looks at when none of the first window may start now (owners at their cap): it goes on window by window up to this many. */
export const TENANT_FAIR_SCAN_LIMIT = 1024;

export const QUEUE_TENANT_ACTIVE_LIMIT_ENV = 'QUEUE_TENANT_ACTIVE_LIMIT';
export const WORKER_TENANT_SLOT_LIMIT_ENV = 'WORKER_TENANT_SLOT_LIMIT';
/** Most jobs of one owner a heavy resource queue runs at once, in every worker together. */
export const DEFAULT_QUEUE_TENANT_ACTIVE_LIMIT = 2;
/** The queues that carry the heavy classes (`easyconvert-jobs:<class>`): the default queue and `light` carry short jobs and have no cap. */
const CAPPED_QUEUE_SUFFIXES: readonly string[] = [':cpu', ':memory', ':gpu'];
const MAX_LIMIT = 1024;
const LIMIT_PATTERN = /^\d+$/;

type Env = Record<string, string | undefined>;

/** An integer setting from 1 to `MAX_LIMIT` (a blank value is unset and gives `defaultValue`); a set value outside that range is an error, never a default. */
function readLimit(env: Env, name: string, defaultValue: number): number {
  const text = env[name]?.trim();
  if (!text) return defaultValue;
  const value = LIMIT_PATTERN.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new RangeError(`${name} must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return value;
}

/** The most jobs of one owner that queue `queueName` runs at once, or 0 for a queue without a cap. */
export function tenantActiveLimitFor(queueName: string, env: Env = process.env): number {
  if (!CAPPED_QUEUE_SUFFIXES.some((suffix) => queueName.endsWith(suffix))) return 0;
  return readLimit(env, QUEUE_TENANT_ACTIVE_LIMIT_ENV, DEFAULT_QUEUE_TENANT_ACTIVE_LIMIT);
}

/**
 * The most slots of one worker an owner may hold: `WORKER_TENANT_SLOT_LIMIT`, or one less than the concurrency when unset, so that
 * a worker with two slots or more always has a slot another owner can take. Undefined (no cap) for a worker with a single slot.
 */
export function workerTenantSlotLimit(concurrency: number, env: Env = process.env): number | undefined {
  const configured = readLimit(env, WORKER_TENANT_SLOT_LIMIT_ENV, 0);
  if (configured > 0) return configured >= concurrency ? undefined : configured;
  return concurrency >= 2 ? concurrency - 1 : undefined;
}

/** Worker options of the tenant cap of a worker with `concurrency` slots (spread into `WorkerOptions`). */
export function tenantSlotOptions(concurrency: number, env: Env = process.env): { maxTenantConcurrency?: number } {
  const limit = workerTenantSlotLimit(concurrency, env);
  return limit === undefined ? {} : { maxTenantConcurrency: limit };
}
