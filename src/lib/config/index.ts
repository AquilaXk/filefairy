import { PACKAGE_SIZES, SUBSCRIPTION_SIZES, priceIdVariable } from '../billing/credits';
import {
  CONFIG_SCHEMA,
  PRODUCTION_ANY_OF_GROUPS,
  ConfigRuleError,
  parseKind,
  type Config,
  type ConfigName,
  type ParsedValue,
  type ProcessRole,
  type VariableSpec,
} from './schema';

export { CONFIG_SCHEMA, PRODUCTION_ANY_OF_GROUPS } from './schema';
export type { Config, ConfigName, ProcessRole, VariableSpec } from './schema';

/**
 * Typed, validated configuration. `loadConfig` reads the environment once, checks every variable of the schema
 * and freezes the result. Start-up code calls it so that a bad configuration stops the process before it
 * connects to anything: the web server from src/instrumentation.ts, the worker from src/worker/index.ts.
 *
 * Rules:
 * - An unset or blank variable takes its default. Blank counts as unset because compose files and shells pass
 *   unused variables as empty strings.
 * - A set variable that does not parse is an error in every environment; it never falls back to the default.
 * - With NODE_ENV=production a variable marked `requiredInProduction` (and the alternatives of
 *   PRODUCTION_ANY_OF_GROUPS) must be set. `next build` runs with NODE_ENV=production and
 *   NEXT_PHASE=phase-production-build and has no runtime environment, so requirements are not enforced there.
 * - Every failing variable is collected into one ConfigurationError that names the variable and the rule, never
 *   the value.
 */

const PRODUCTION = 'production';
/** Tiers whose job deadline base must not exceed their maximum (src/lib/queue/job-deadline.ts). */
const JOB_DEADLINE_TIERS = ['FREE', 'PAID'] as const;
const PRODUCTION_BUILD_PHASE = 'phase-production-build';
/** Disk thresholds that must rise strictly (src/lib/storage/result-capacity.ts). */
const DISK_THRESHOLD_ORDER = [
  ['RESULT_DISK_LOW_PERCENT', 'RESULT_DISK_HIGH_PERCENT'],
  ['RESULT_DISK_HIGH_PERCENT', 'RESULT_DISK_REFUSE_PERCENT'],
] as const;
/** Daily authentication mail caps that must be non-decreasing (src/lib/auth/mail-budget.ts). */
const MAIL_BUDGET_ORDER = [
  ['AUTH_MAIL_DAILY_WARN', 'AUTH_MAIL_DAILY_VERIFY_CAP'],
  ['AUTH_MAIL_DAILY_VERIFY_CAP', 'AUTH_MAIL_DAILY_HARD_CAP'],
] as const;

type Env = Readonly<Record<string, string | undefined>>;

export interface ConfigFailure {
  readonly variable: string;
  /** Fixed text describing the rule that was broken; never contains the value. */
  readonly rule: string;
}

/** One or more variables are missing or malformed. The message lists each variable and its rule, not its value. */
export class ConfigurationError extends Error {
  readonly failures: readonly ConfigFailure[];

  constructor(failures: readonly ConfigFailure[]) {
    const lines = failures.map((failure) => `  - ${failure.variable}: ${failure.rule}`);
    super(
      `Invalid configuration, ${failures.length} ${failures.length === 1 ? 'problem' : 'problems'}:\n${lines.join('\n')}\n` +
        'docs/configuration.md lists every variable with its rule.'
    );
    this.name = 'ConfigurationError';
    this.failures = failures;
  }

  /** The names of the failing variables. */
  get variables(): readonly string[] {
    return this.failures.map((failure) => failure.variable);
  }
}

export interface LoadConfigOptions {
  /**
   * The process that loads the configuration. Production requirements apply to the variables read by that
   * process; without a role every requirement applies.
   */
  readonly role?: ProcessRole;
}

function isBlank(raw: string | undefined): boolean {
  return raw === undefined || raw.trim() === '';
}

function defaultFor(spec: VariableSpec, production: boolean): ParsedValue {
  if (spec.default !== undefined) return spec.default;
  if (!production && spec.developmentDefault !== undefined) return spec.developmentDefault;
  return undefined;
}

/** Names that a set name earlier in the same first-set-wins group shadows. */
function shadowedNames(env: Env): ReadonlySet<string> {
  const shadowed = new Set<string>();
  for (const group of PRODUCTION_ANY_OF_GROUPS) {
    if (!group.firstSetWins) continue;
    const winner = group.names.findIndex((name) => !isBlank(env[name]));
    if (winner < 0) continue;
    for (const name of group.names.slice(winner + 1)) shadowed.add(name);
  }
  return shadowed;
}

function appliesTo(roles: readonly ProcessRole[], role: ProcessRole | undefined): boolean {
  return role === undefined || roles.includes(role);
}

function orderedThresholdFailures(values: ReadonlyMap<string, ParsedValue>): ConfigFailure[] {
  const failures: ConfigFailure[] = [];
  for (const tier of JOB_DEADLINE_TIERS) {
    const base = values.get(`JOB_DEADLINE_BASE_MS_${tier}`);
    const max = values.get(`JOB_DEADLINE_MAX_MS_${tier}`);
    if (typeof base === 'number' && typeof max === 'number' && base > max) {
      failures.push({ variable: `JOB_DEADLINE_BASE_MS_${tier}`, rule: `must not exceed JOB_DEADLINE_MAX_MS_${tier}` });
    }
  }
  for (const [lower, upper] of DISK_THRESHOLD_ORDER) {
    const below = values.get(lower);
    const above = values.get(upper);
    if (typeof below === 'number' && typeof above === 'number' && below >= above) {
      failures.push({ variable: lower, rule: `must be below ${upper}` });
    }
  }
  for (const [lower, upper] of MAIL_BUDGET_ORDER) {
    const below = values.get(lower);
    const above = values.get(upper);
    if (typeof below === 'number' && typeof above === 'number' && below > above) {
      failures.push({ variable: lower, rule: `must not exceed ${upper}` });
    }
  }
  return failures;
}

/**
 * A strict sandbox refuses a program it cannot confine, so a switch that lets programs run without the PID namespace, without /proc hiding, or without the confinement
 * of their files would either be ignored or reopen the fail-open that STRICT_SANDBOX is there to close: the process does not start.
 */
function strictSandboxFailures(values: ReadonlyMap<string, ParsedValue>): ConfigFailure[] {
  if (values.get('STRICT_SANDBOX') !== true) return [];
  return ['SANDBOX_CONFINE_FILES', 'SANDBOX_PID_NAMESPACE', 'SANDBOX_HIDE_PROC']
    .filter((name) => values.get(name) === false)
    .map((name) => ({ variable: name, rule: 'must not be false while STRICT_SANDBOX is true: a strict sandbox does not run a program without it' }));
}

/** The price id variables, one for each package and each subscription size. */
const PRICE_ID_VARIABLES = [
  ...PACKAGE_SIZES.map((credits) => priceIdVariable('package', credits)),
  ...SUBSCRIPTION_SIZES.map((credits) => priceIdVariable('subscription', credits)),
];

/** The variables that turn packages and subscriptions on; they work only together (src/lib/billing/config.ts). */
const BILLING_VARIABLES = ['PADDLE_API_KEY', 'PADDLE_WEBHOOK_SECRET', 'PADDLE_CLIENT_TOKEN', 'PADDLE_ENVIRONMENT', ...PRICE_ID_VARIABLES] as const;

/** The price ids that repeat an earlier one: one price cannot tell two products apart. */
function samePriceFailures(values: ReadonlyMap<string, ParsedValue>): ConfigFailure[] {
  const failures: ConfigFailure[] = [];
  const seen = new Map<unknown, string>();
  for (const name of PRICE_ID_VARIABLES) {
    const earlier = seen.get(values.get(name));
    if (earlier) failures.push({ variable: name, rule: `must differ from ${earlier}: one price cannot tell two products apart` });
    else seen.set(values.get(name), name);
  }
  return failures;
}

/** A part of the billing variables would leave the purchases off without saying why, so the process does not start. */
function billingFailures(isSet: ReadonlySet<string>, values: ReadonlyMap<string, ParsedValue>): ConfigFailure[] {
  const missing = BILLING_VARIABLES.filter((name) => !isSet.has(name));
  if (missing.length === 0) return samePriceFailures(values);
  if (missing.length === BILLING_VARIABLES.length) return [];
  return missing.map((variable) => ({ variable, rule: `is required when any other PADDLE_ variable is set: packages and subscriptions need all ${BILLING_VARIABLES.length}` }));
}

const HOST_PORT_TOKEN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/;

function isValidHostPortList(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const entries = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (entries.length === 0 || entries.length > 64) return false;
  for (const entry of entries) {
    const match = HOST_PORT_TOKEN.exec(entry);
    if (!match) return false;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  }
  return true;
}

/** Validates Redis Sentinel/Cluster topology consistency and queue-only Web requirements fail-closed. */
function redisAndExecutionModeFailures(
  isSet: ReadonlySet<string>,
  values: ReadonlyMap<string, ParsedValue>,
  production: boolean,
  role: ProcessRole | undefined
): ConfigFailure[] {
  const failures: ConfigFailure[] = [];
  const mode = values.get('REDIS_MODE') ?? 'standalone';

  if (mode === 'sentinel') {
    if (!isSet.has('REDIS_SENTINELS')) {
      failures.push({ variable: 'REDIS_SENTINELS', rule: 'is required when REDIS_MODE is sentinel' });
    } else if (!isValidHostPortList(values.get('REDIS_SENTINELS'))) {
      failures.push({ variable: 'REDIS_SENTINELS', rule: 'must be a comma-separated list of host:port endpoints' });
    }
    if (!isSet.has('REDIS_SENTINEL_NAME')) {
      failures.push({ variable: 'REDIS_SENTINEL_NAME', rule: 'is required when REDIS_MODE is sentinel' });
    }
    if (isSet.has('REDIS_CLUSTER_NODES')) {
      failures.push({ variable: 'REDIS_CLUSTER_NODES', rule: 'must not be set when REDIS_MODE is sentinel' });
    }
  } else if (mode === 'cluster') {
    if (!isSet.has('REDIS_CLUSTER_NODES')) {
      failures.push({ variable: 'REDIS_CLUSTER_NODES', rule: 'is required when REDIS_MODE is cluster' });
    } else if (!isValidHostPortList(values.get('REDIS_CLUSTER_NODES'))) {
      failures.push({ variable: 'REDIS_CLUSTER_NODES', rule: 'must be a comma-separated list of host:port endpoints' });
    }
    for (const sentinelVar of ['REDIS_SENTINELS', 'REDIS_SENTINEL_NAME', 'REDIS_SENTINEL_PASSWORD'] as const) {
      if (isSet.has(sentinelVar)) {
        failures.push({ variable: sentinelVar, rule: 'must not be set when REDIS_MODE is cluster' });
      }
    }
  } else {
    for (const nonStandalone of ['REDIS_SENTINELS', 'REDIS_SENTINEL_NAME', 'REDIS_SENTINEL_PASSWORD', 'REDIS_CLUSTER_NODES'] as const) {
      if (isSet.has(nonStandalone)) {
        failures.push({ variable: nonStandalone, rule: 'requires REDIS_MODE to be sentinel or cluster' });
      }
    }
  }

  const hasRedis =
    isSet.has('REDIS_URL') ||
    isSet.has('REDIS_HOST') ||
    mode === 'sentinel' ||
    mode === 'cluster';
  if (production && role !== 'worker' && values.get('WEB_EXECUTION_MODE') === 'queue-only' && !hasRedis) {
    failures.push({
      variable: 'WEB_EXECUTION_MODE',
      rule: 'queue-only requires Redis configuration (REDIS_URL, REDIS_HOST, Sentinel, or Cluster) in production',
    });
  }
  return failures;
}

/** Validates `env` against the schema without caching. Throws ConfigurationError listing every failing variable. */
export function parseConfig(env: Env, options: LoadConfigOptions = {}): Config {
  const production = env.NODE_ENV === PRODUCTION && env.NEXT_PHASE !== PRODUCTION_BUILD_PHASE;
  const values = new Map<string, ParsedValue>();
  const isSet = new Set<string>();
  const failures: ConfigFailure[] = [];
  const shadowed = shadowedNames(env);

  for (const spec of CONFIG_SCHEMA) {
    const raw = env[spec.name];
    if (isBlank(raw)) {
      values.set(spec.name, defaultFor(spec, production));
      continue;
    }
    isSet.add(spec.name);
    try {
      values.set(spec.name, parseKind(spec.kind, raw as string, { production: production && !shadowed.has(spec.name) }));
    } catch (error) {
      if (!(error instanceof ConfigRuleError)) throw error;
      failures.push({ variable: spec.name, rule: error.rule });
    }
  }

  for (const spec of CONFIG_SCHEMA) {
    const unset = !isSet.has(spec.name);
    if (spec.requires !== undefined && !unset && !isSet.has(spec.requires.variable)) {
      failures.push({ variable: spec.name, rule: `requires ${spec.requires.variable} ${spec.requires.because}` });
    }
    if (!production || !unset || !appliesTo(spec.roles, options.role)) continue;
    if (spec.requiredInProduction) {
      failures.push({ variable: spec.name, rule: 'is required in production' });
    } else if (spec.requiredWhen !== undefined && values.get(spec.requiredWhen.variable) === spec.requiredWhen.equals) {
      failures.push({
        variable: spec.name,
        rule: `is required in production when ${spec.requiredWhen.variable} is ${spec.requiredWhen.equals}`,
      });
    }
  }

  if (production) {
    for (const group of PRODUCTION_ANY_OF_GROUPS) {
      if (!appliesTo(group.roles, options.role) || group.names.some((name) => isSet.has(name))) continue;
      failures.push({ variable: group.names[0], rule: `one of ${group.names.join(', ')} is required in production` });
    }
  }

  failures.push(...orderedThresholdFailures(values));
  failures.push(...strictSandboxFailures(values));
  failures.push(...billingFailures(isSet, values));
  failures.push(...redisAndExecutionModeFailures(isSet, values, production, options.role));

  if (failures.length > 0) throw new ConfigurationError(failures);
  return Object.freeze(Object.fromEntries(values)) as Config;
}

const SPEC_BY_NAME: ReadonlyMap<string, VariableSpec> = new Map(CONFIG_SCHEMA.map((spec) => [spec.name, spec]));

/**
 * Reads and validates a single schema-registered variable from `env` (default `process.env`) using the
 * exact same `parseKind` rules and defaults as `loadConfig()`. Throws `ConfigurationError` on malformed
 * values (fail-closed, never silent `NaN` or default fallback), and re-reads `env` dynamically so tests
 * that stub environment variables observe fresh values without clearing the process-wide startup cache.
 */
export function readConfigVar<K extends ConfigName>(name: K, env: Env = process.env): Config[K] {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) {
    throw new ConfigurationError([{ variable: name, rule: 'is not registered in CONFIG_SCHEMA' }]);
  }
  const production = env.NODE_ENV === PRODUCTION && env.NEXT_PHASE !== PRODUCTION_BUILD_PHASE;
  const raw = env[name];
  if (isBlank(raw)) {
    return defaultFor(spec, production) as Config[K];
  }
  try {
    return parseKind(spec.kind, raw as string, { production }) as Config[K];
  } catch (error) {
    if (!(error instanceof ConfigRuleError)) throw error;
    throw new ConfigurationError([{ variable: name, rule: error.rule }]);
  }
}

/**
 * Like {@link readConfigVar}, but returns `undefined` when the variable is unset or blank instead of
 * applying `default` or `developmentDefault`. Still validates set values strictly via `parseKind`.
 */
export function readExplicitConfigVar<K extends ConfigName>(name: K, env: Env = process.env): Config[K] | undefined {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) {
    throw new ConfigurationError([{ variable: name, rule: 'is not registered in CONFIG_SCHEMA' }]);
  }
  const raw = env[name];
  if (isBlank(raw)) {
    return undefined;
  }
  const production = env.NODE_ENV === PRODUCTION && env.NEXT_PHASE !== PRODUCTION_BUILD_PHASE;
  try {
    return parseKind(spec.kind, raw as string, { production }) as Config[K];
  } catch (error) {
    if (!(error instanceof ConfigRuleError)) throw error;
    throw new ConfigurationError([{ variable: name, rule: error.rule }]);
  }
}

let cached: Config | undefined;

/**
 * Parses the environment once and returns the same frozen object on every later call. A failure is not cached.
 * Defaults to `process.env`; this is the only place the application reads the whole environment.
 */
export function loadConfig(env: Env = process.env, options: LoadConfigOptions = {}): Config {
  cached ??= parseConfig(env, options);
  return cached;
}

/** Forgets the cached configuration; for tests. */
export function resetConfigCache(): void {
  cached = undefined;
}
