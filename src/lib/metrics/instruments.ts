import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from './prometheus';
import {
  AUTH_MAIL_BUDGET_LEVELS,
  BILLING_RESULTS,
  BILLING_SOURCES,
  CLIENT_ERROR_KINDS,
  FAMILIES,
  LEGACY_FALLBACK_SCOPES,
  OUTCOMES,
  QUEUE_DEPTH_STATES,
  QUEUE_NAMES,
  REDIS_ROLES,
  REQUEST_ROUTES,
  SPAWN_FAILURE_REASONS,
  onList,
  type AuthMailBudgetLevel,
  type BillingResult,
  type BillingSource,
  type ClientErrorKind,
  type Family,
  type MetricRedisRole,
  type Outcome,
  type QueueDepthState,
  type QueueName,
  type RequestRoute,
  type SpawnFailureReason,
} from './labels';

/**
 * The service metrics (docs/slo.md). One registry per process, kept on `globalThis`: the framework builds the server hook and
 * each route into separate bundles, and a module-level registry would then be one registry per bundle, with the scrape
 * endpoint answering from an empty one. Every recorder puts its labels through the closed lists of `./labels`.
 */

const REGISTRY_KEY = Symbol.for('easyconvert.metrics.instruments');

const REQUEST_SECONDS_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 180];
const JOB_SECONDS_BUCKETS = [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600];
const MS_PER_SECOND = 1000;

export interface Instruments {
  readonly registry: Registry;
  readonly requests: Counter<'route' | 'family' | 'outcome'>;
  readonly requestSeconds: Histogram<'route' | 'family' | 'outcome'>;
  readonly jobs: Counter<'family' | 'outcome'>;
  readonly jobSeconds: Histogram<'family' | 'outcome'>;
  readonly queueJobs: Gauge<'queue' | 'state'>;
  readonly queueOldestWaitingSeconds: Gauge<'queue'>;
  readonly queueSampleFailures: Counter;
  readonly sandboxSpawnFailures: Counter<'reason'>;
  readonly billingEvents: Counter<'source' | 'result'>;
  readonly authMailBudgetEvents: Counter<'level'>;
  readonly clientErrors: Counter<'kind'>;
  readonly redisUp: Gauge<'role'>;
  readonly redisUsedMemoryBytes: Gauge<'role'>;
  readonly redisMaxmemoryBytes: Gauge<'role'>;
  readonly redisAofLastWriteOk: Gauge<'role'>;
  readonly redisAofLastBgrewriteOk: Gauge<'role'>;
  readonly legacyScopeFallbacks: Counter<'scope'>;
}

function createInstruments(): Instruments {
  const registry = new Registry();
  // process_start_time_seconds, process_cpu_*, process_resident_memory_bytes and the Node.js runtime metrics: a restart is a change of
  // the start time.
  collectDefaultMetrics({ register: registry });
  const authMailBudgetEvents = new Counter({
    name: 'easyconvert_auth_mail_budget_events_total',
    help: 'Daily authentication mail budget threshold events, by level (warn, verify_cap, hard_cap).',
    labelNames: ['level'] as const,
    registers: [registry],
  });
  for (const level of AUTH_MAIL_BUDGET_LEVELS) {
    authMailBudgetEvents.inc({ level }, 0);
  }
  return {
    registry,
    requests: new Counter({
      name: 'easyconvert_http_requests_total',
      help: 'Answers of the convert routes, by route, family of the source format and outcome.',
      labelNames: ['route', 'family', 'outcome'] as const,
      registers: [registry],
    }),
    requestSeconds: new Histogram({
      name: 'easyconvert_http_request_duration_seconds',
      help: 'Seconds from the start of a convert request to its answer, by route, family and outcome.',
      labelNames: ['route', 'family', 'outcome'] as const,
      buckets: REQUEST_SECONDS_BUCKETS,
      registers: [registry],
    }),
    jobs: new Counter({
      name: 'easyconvert_jobs_total',
      help: 'Queue jobs that ended, by family of the source format and outcome. A job that is retried counts once, when it ends.',
      labelNames: ['family', 'outcome'] as const,
      registers: [registry],
    }),
    jobSeconds: new Histogram({
      name: 'easyconvert_job_duration_seconds',
      help: 'Seconds the last attempt of a job ran, by family and outcome.',
      labelNames: ['family', 'outcome'] as const,
      buckets: JOB_SECONDS_BUCKETS,
      registers: [registry],
    }),
    queueJobs: new Gauge({
      name: 'easyconvert_queue_jobs',
      help: 'Jobs in a queue, by queue and state (waiting, active, delayed). Read from the queue when scraped.',
      labelNames: ['queue', 'state'] as const,
      registers: [registry],
    }),
    queueOldestWaitingSeconds: new Gauge({
      name: 'easyconvert_queue_oldest_waiting_age_seconds',
      help: 'Seconds the job that has waited longest in a queue has waited; 0 when none waits. Read from the queue when scraped.',
      labelNames: ['queue'] as const,
      registers: [registry],
    }),
    queueSampleFailures: new Counter({
      name: 'easyconvert_queue_sample_failures_total',
      help: 'Scrapes in which the queue could not be read, so its gauges were left out.',
      registers: [registry],
    }),
    sandboxSpawnFailures: new Counter({
      name: 'easyconvert_sandbox_spawn_failures_total',
      help: 'Programs the sandbox did not start, by reason: the operating system refused the start, or the host cannot confine the program.',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    billingEvents: new Counter({
      name: 'easyconvert_billing_events_total',
      help: 'Subscription changes, by source (webhook or reconcile) and result. unattributed and unknown_user are a paid subscription that no account holds.',
      labelNames: ['source', 'result'] as const,
      registers: [registry],
    }),
    authMailBudgetEvents,
    clientErrors: new Counter({
      name: 'easyconvert_client_errors_total',
      help: 'Accepted browser crash reports, by kind (error, unhandledrejection, boundary).',
      labelNames: ['kind'] as const,
      registers: [registry],
    }),
    redisUp: new Gauge({
      name: 'easyconvert_redis_up',
      help: 'Whether the process answered PING from the configured Redis for each role when scraped (1) or not (0).',
      labelNames: ['role'] as const,
      registers: [registry],
    }),
    redisUsedMemoryBytes: new Gauge({
      name: 'easyconvert_redis_used_memory_bytes',
      help: 'used_memory of the configured Redis in bytes for each role when scraped.',
      labelNames: ['role'] as const,
      registers: [registry],
    }),
    redisMaxmemoryBytes: new Gauge({
      name: 'easyconvert_redis_maxmemory_bytes',
      help: 'maxmemory of the configured Redis in bytes for each role when scraped; 0 means unlimited.',
      labelNames: ['role'] as const,
      registers: [registry],
    }),
    redisAofLastWriteOk: new Gauge({
      name: 'easyconvert_redis_aof_last_write_ok',
      help: 'Whether Redis reported aof_last_write_status:ok when AOF is enabled for each role (1) or err (0).',
      labelNames: ['role'] as const,
      registers: [registry],
    }),
    redisAofLastBgrewriteOk: new Gauge({
      name: 'easyconvert_redis_aof_last_bgrewrite_ok',
      help: 'Whether Redis reported aof_last_bgrewrite_status:ok when AOF is enabled for each role (1) or err (0).',
      labelNames: ['role'] as const,
      registers: [registry],
    }),
    legacyScopeFallbacks: new Counter({
      name: 'easyconvert_legacy_scope_fallback_total',
      help: 'Requests authorized via deprecated convert:read/convert:write scope fallback for pre-v2 API keys, by required granular scope.',
      labelNames: ['scope'] as const,
      registers: [registry],
    }),
  };
}

type Holder = { [REGISTRY_KEY]?: Instruments };

export function instruments(): Instruments {
  const holder = globalThis as Holder;
  holder[REGISTRY_KEY] ??= createInstruments();
  return holder[REGISTRY_KEY];
}

/** Counts one answer of a convert route and times it. */
export function observeRequest(route: string, family: Family, outcome: Outcome, durationMs: number): void {
  const labels = {
    route: onList<RequestRoute>([...REQUEST_ROUTES, 'other'], route, 'other'),
    family: onList(FAMILIES, family, 'unknown'),
    outcome: onList(OUTCOMES, outcome, 'failed'),
  };
  const { requests, requestSeconds } = instruments();
  requests.inc(labels);
  requestSeconds.observe(labels, Math.max(0, durationMs) / MS_PER_SECOND);
}

/** Counts one job that ended, and times its last attempt when its run is known. */
export function observeJob(family: Family, outcome: Outcome, durationMs: number | undefined): void {
  const labels = { family: onList(FAMILIES, family, 'unknown'), outcome: onList(OUTCOMES, outcome, 'failed') };
  const { jobs, jobSeconds } = instruments();
  jobs.inc(labels);
  if (durationMs !== undefined && Number.isFinite(durationMs)) jobSeconds.observe(labels, Math.max(0, durationMs) / MS_PER_SECOND);
}

/** Counts one program the sandbox did not start. */
export function observeSandboxSpawnFailure(reason: SpawnFailureReason): void {
  // Called on the way to settling a spawn: a counter that throws must not leave the run unsettled until its timeout.
  try {
    instruments().sandboxSpawnFailures.inc({ reason: onList(SPAWN_FAILURE_REASONS, reason, 'spawn_error') });
  } catch { /* Metric recording is best-effort and must never fail the caller. */ }
}

/** Counts one subscription change of the provider and what became of it. */
export function observeBillingEvent(source: BillingSource, result: BillingResult): void {
  // Called after a subscription was written: a counter that throws must not turn an applied event into a 500 the provider retries.
  try {
    instruments().billingEvents.inc({ source: onList(BILLING_SOURCES, source, 'webhook'), result: onList(BILLING_RESULTS, result, 'ignored') });
  } catch { /* Metric recording is best-effort and must never fail the caller. */ }
}

/** Counts one authentication mail daily budget threshold crossing. */
export function observeAuthMailBudgetEvent(level: AuthMailBudgetLevel): void {
  try {
    instruments().authMailBudgetEvents.inc({ level: onList(AUTH_MAIL_BUDGET_LEVELS, level, 'warn') });
  } catch { /* Metric recording is best-effort and must never fail the caller. */ }
}

/** Counts one accepted browser crash report by its closed kind. */
export function observeClientError(kind: string): void {
  try {
    instruments().clientErrors.inc({ kind: onList<ClientErrorKind>(CLIENT_ERROR_KINDS, kind, 'error') });
  } catch { /* Metric recording is best-effort and must never fail the caller. */ }
}

/** Counts one deprecated legacy API key scope fallback acceptance by the required granular scope. */
export function observeLegacyScopeFallback(scope: string): void {
  try {
    instruments().legacyScopeFallbacks.inc({ scope: onList(LEGACY_FALLBACK_SCOPES, scope, 'other') });
  } catch { /* Metric recording is best-effort and must never fail the caller. */ }
}

export interface RedisHealthOptions {
  readonly role?: MetricRedisRole;
  readonly aofLastWriteOk?: boolean;
  readonly aofLastBgrewriteOk?: boolean;
}

/** Records the Redis reachability, memory, and AOF status reading of a scrape for `role`; a failed reading drops the detail gauges so no old value stays. */
export function setRedisHealth(
  up: boolean,
  usedMemoryBytes = 0,
  maxmemoryBytes = 0,
  options: RedisHealthOptions = {}
): void {
  const { redisUp, redisUsedMemoryBytes, redisMaxmemoryBytes, redisAofLastWriteOk, redisAofLastBgrewriteOk } = instruments();
  const role = onList(REDIS_ROLES, options.role, 'state');
  redisUp.set({ role }, up ? 1 : 0);
  if (!up) {
    redisUsedMemoryBytes.remove({ role });
    redisMaxmemoryBytes.remove({ role });
    redisAofLastWriteOk.remove({ role });
    redisAofLastBgrewriteOk.remove({ role });
    return;
  }
  redisUsedMemoryBytes.set({ role }, Math.max(0, Number.isFinite(usedMemoryBytes) ? usedMemoryBytes : 0));
  redisMaxmemoryBytes.set({ role }, Math.max(0, Number.isFinite(maxmemoryBytes) ? maxmemoryBytes : 0));
  if (options.aofLastWriteOk === undefined) {
    redisAofLastWriteOk.remove({ role });
  } else {
    redisAofLastWriteOk.set({ role }, options.aofLastWriteOk ? 1 : 0);
  }
  if (options.aofLastBgrewriteOk === undefined) {
    redisAofLastBgrewriteOk.remove({ role });
  } else {
    redisAofLastBgrewriteOk.set({ role }, options.aofLastBgrewriteOk ? 1 : 0);
  }
}

/** Removes all Redis health series for `role` (used when dual-role Redis is not active so no stale `queue` series lingers). */
export function clearRedisRoleHealth(role: MetricRedisRole): void {
  const { redisUp, redisUsedMemoryBytes, redisMaxmemoryBytes, redisAofLastWriteOk, redisAofLastBgrewriteOk } = instruments();
  const resolved = onList(REDIS_ROLES, role, 'state');
  redisUp.remove({ role: resolved });
  redisUsedMemoryBytes.remove({ role: resolved });
  redisMaxmemoryBytes.remove({ role: resolved });
  redisAofLastWriteOk.remove({ role: resolved });
  redisAofLastBgrewriteOk.remove({ role: resolved });
}

/** Sets the gauges of one queue from a reading. */
export function setQueueGauges(queue: QueueName, counts: Readonly<Record<QueueDepthState, number>>, oldestWaitingSeconds: number): void {
  const { queueJobs, queueOldestWaitingSeconds } = instruments();
  const name = onList(QUEUE_NAMES, queue, 'default');
  for (const state of QUEUE_DEPTH_STATES) queueJobs.set({ queue: name, state }, counts[state]);
  queueOldestWaitingSeconds.set({ queue: name }, oldestWaitingSeconds);
}

/** Forgets the readings of the queue gauges (the queue could not be read, and an old reading must not pass for a current one). */
export function clearQueueGauges(): void {
  const { queueJobs, queueOldestWaitingSeconds, queueSampleFailures } = instruments();
  queueJobs.reset();
  queueOldestWaitingSeconds.reset();
  queueSampleFailures.inc();
}
