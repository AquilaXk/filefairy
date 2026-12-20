/**
 * Per-tenant fairness of the queue consumers (docs/policy-decisions.md, entry 591).
 *
 * Waiting jobs are indexed per tenant (`fair_wait:<tenantKey>` / `fair_tenants` in Redis, `waitingByTenant` in memory)
 * and handed out in the order `(priority band, running jobs the owner already has in this queue, round-robin turn, arrival)`:
 * the priority band of a tier still wins, capped or blocked owners are skipped in O(1) regardless of backlog depth,
 * and the round-robin turn ensures fair alternation across tenants even on single-slot workers (`concurrency: 1`).
 * Three bounds sit on top of that order:
 *
 * - a tenant scan window: distinct waiting tenants are paged by `TENANT_FAIR_SCAN_WINDOW` up to `TENANT_FAIR_SCAN_LIMIT`
 *   when earlier tenants are capped or blocked, independent of how many waiting jobs each tenant has;
 * - a queue cap: the resource queues of the heavy classes never run more than `QUEUE_TENANT_ACTIVE_LIMIT` jobs of one owner at once,
 *   whatever the number of workers, and the cap holds back a job without refusing it (the request was admitted by `acquireEnqueueLease`);
 * - a worker cap: one worker never gives more than `WORKER_TENANT_SLOT_LIMIT` of its slots to one owner, so a slot stays free for others.
 *
 * The Redis engine (`POP_NEXT_WAITING_JOB_LUA_SCRIPT`) and the in-memory engine (`Queue._popNextWaiting`) implement the same rules.
 */

/** Distinct waiting tenants inspected per page in score order. */
export const TENANT_FAIR_SCAN_WINDOW = 128;
/** Max distinct waiting tenants inspected when earlier tenants are capped or blocked. */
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
