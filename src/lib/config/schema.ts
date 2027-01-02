import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { BILLING_ENTRIES } from './schema-billing';
import { AUTH_MAIL_BUDGET_ENTRIES } from './schema-mail-budget';
import { UNVERIFIED_ACCOUNT_PURGE_ENTRIES } from './schema-account-purge';
import { REDIS_SCALE_ENTRIES } from './schema-redis-scale';
import { ANONYMOUS_DAILY_CREDITS, DELIVERED_FILE_RETENTION_MINUTES, PLAN_CONCURRENCY, PLAN_PROCESSING_MINUTES } from '../plan-limits';

/**
 * The configuration schema: every environment variable the application reads, with its parser, default,
 * production requirement and owning area. `index.ts` validates an environment against it at start-up;
 * `render-docs.ts` writes docs/configuration.md and docs/configuration.example.env from it.
 *
 * Names and defaults are those the code uses today. A parser is no stricter than the code that consumes the
 * variable, except where that code silently replaced a malformed value with a default: a set-but-malformed
 * value is an error here in every environment.
 */

// ---------------------------------------------------------------------------------------------------------
// Limits that bound untrusted input
// ---------------------------------------------------------------------------------------------------------

/** Longest value of any variable that is parsed at all (the Linux limit for one environment string). */
export const MAX_RAW_VALUE_LENGTH = 131_072;
/** Longest free-form string, host name or credential value. */
export const MAX_STRING_LENGTH = 4096;
/** Longest executable or directory path (PATH_MAX). */
export const MAX_PATH_LENGTH = 4096;
export const MAX_URL_LENGTH = 2048;
/** Longest secret, in UTF-8 bytes. */
export const MAX_SECRET_BYTES = 4096;
/** Most entries in a CIDR list; the client-address resolver accepts the same number (tests/config-schema.test.ts). */
export const MAX_CIDR_LIST_ENTRIES = 256;
/** One CIDR entry: a bracketed IPv6 address with a port is 53 characters, so this is generous (as in client-ip.ts). */
export const MAX_CIDR_ENTRY_LENGTH = 68;
export const MAX_CIDR_LIST_LENGTH = MAX_CIDR_LIST_ENTRIES * (MAX_CIDR_ENTRY_LENGTH + 1);
/** Longest bare address text the resolver takes. */
const MAX_ADDRESS_TEXT_LENGTH = 64;
/** More digits than any integer variable needs; keeps `Number()` exact and the regex bounded. */
const MAX_INTEGER_DIGITS = 16;

export const MIN_PRODUCTION_SECRET_BYTES = 32;
const INT32_MAX = 2_147_483_647;
/**
 * The longest any job deadline may be set to, the default maximum of the enterprise tier. A job directory of the local
 * driver is removed this long and an hour after it was made (`JOB_STAGING_MAX_AGE_MS`, `deploy.sh sweep`), so no setting
 * may let a job outlive its directory.
 */
export const JOB_DEADLINE_CEILING_MS = 3_600_000;
const TCP_PORT_MAX = 65_535;
const IPV4_BITS = 32;
const IPV6_BITS = 128;
const IPV4_MAPPED_PREFIX_BITS = 96;
const MAX_PORT_DIGITS = 5;
const MAX_PREFIX_DIGITS = 3;
const BYTES_PER_GIB = 1024 * 1024 * 1024;
const BYTES_PER_MIB = 1024 * 1024;

const DECIMAL_DIGITS = new RegExp(`^\\d{1,${MAX_INTEGER_DIGITS}}$`);
const PORT_DIGITS = new RegExp(`^\\d{1,${MAX_PORT_DIGITS}}$`);
const PREFIX_DIGITS = new RegExp(`^\\d{1,${MAX_PREFIX_DIGITS}}$`);
const NONE_KEYWORD = 'none';

// ---------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------

export type ProcessRole = 'web' | 'worker';

export type ConfigArea =
  | 'runtime' | 'network' | 'auth' | 'billing' | 'secrets'
  | 'storage' | 'queue' | 'worker' | 'limits' | 'security' | 'tools';

export type ValueKind =
  | { readonly type: 'integer'; readonly min: number; readonly max: number }
  | {
      readonly type: 'url';
      readonly schemes: readonly string[];
      /** Schemes allowed when NODE_ENV is production; defaults to `schemes`. */
      readonly productionSchemes?: readonly string[];
      readonly rejectUserInfo?: boolean;
    }
  | {
      readonly type: 'secret';
      readonly minBytes: number;
      /** The consumer trims the value before using it. */
      readonly trim: boolean;
      /** The consumer refuses leading or trailing whitespace in production. */
      readonly rejectSurroundingWhitespace: boolean;
    }
  | { readonly type: 'credential' }
  | { readonly type: 'cidrList'; readonly allowNone: boolean }
  | { readonly type: 'enum'; readonly values: readonly string[]; readonly caseInsensitive: boolean }
  | { readonly type: 'executable' }
  | { readonly type: 'absoluteExecutable' }
  | { readonly type: 'path' }
  | { readonly type: 'boolean' }
  | { readonly type: 'string'; readonly maxLength?: number };

/** What a parser returns for each kind. A CIDR list is the entries as written; an empty list is an explicit "none". */
export interface KindValues {
  integer: number;
  url: string;
  secret: string;
  credential: string;
  cidrList: readonly string[];
  enum: string;
  executable: string;
  absoluteExecutable: string;
  path: string;
  boolean: boolean;
  string: string;
}

export type ParsedValue = KindValues[keyof KindValues] | undefined;

export interface VariableSpec {
  readonly name: string;
  readonly area: ConfigArea;
  readonly description: string;
  readonly kind: ValueKind;
  /** Value used when the variable is unset. Parsed values of this kind: number, boolean or string. */
  readonly default?: string | number | boolean;
  /** Value used when unset and NODE_ENV is not production. */
  readonly developmentDefault?: string | number | boolean;
  /** Documentation only: the default is computed by the consumer, so no constant exists. */
  readonly computedDefault?: string;
  /** Start-up fails in production when the variable is unset (in the processes of `roles`). */
  readonly requiredInProduction: boolean;
  /** Required in production only when another variable has this value. */
  readonly requiredWhen?: { readonly variable: string; readonly equals: string };
  /** Setting this variable requires another one to be set. */
  readonly requires?: { readonly variable: string; readonly because: string };
  /** The value is a credential or key: documents show it empty and errors never mention it. */
  readonly secret: boolean;
  /** The processes that read the variable; a production requirement is enforced in these. */
  readonly roles: readonly ProcessRole[];
  /** The platform sets it (not the operator), so the example file leaves it out. */
  readonly platformManaged?: boolean;
}

/** One of these variables must be set in production, in the processes of `roles`. */
export interface AnyOfGroup {
  readonly names: readonly string[];
  readonly roles: readonly ProcessRole[];
  /**
   * The consumer uses the first name that is set and ignores the rest, so the production rules of a name that an
   * earlier name shadows do not apply (a stale value there must not stop a working deployment).
   */
  readonly firstSetWins: boolean;
}

export interface ParseContext {
  readonly production: boolean;
}

/** A value broke the rule of its parser. `rule` is fixed text that never contains any part of the value. */
export class ConfigRuleError extends Error {
  constructor(readonly rule: string) {
    super(rule);
    this.name = 'ConfigRuleError';
  }
}

// ---------------------------------------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------------------------------------

function fail(rule: string): never {
  throw new ConfigRuleError(rule);
}

function parseInteger(raw: string, kind: Extract<ValueKind, { type: 'integer' }>): number {
  const text = raw.trim();
  const rule = `must be a whole number from ${kind.min} to ${kind.max}`;
  if (!DECIMAL_DIGITS.test(text)) return fail(rule);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < kind.min || value > kind.max) return fail(rule);
  return value;
}

function describeSchemes(schemes: readonly string[]): string {
  return schemes.map((scheme) => scheme.replace(/:$/, '')).join(' or ');
}

function parseUrl(raw: string, kind: Extract<ValueKind, { type: 'url' }>, context: ParseContext): string {
  const text = raw.trim();
  if (text.length > MAX_URL_LENGTH) return fail(`must be at most ${MAX_URL_LENGTH} characters`);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return fail(`must be a URL with the scheme ${describeSchemes(kind.schemes)}`);
  }
  if (!kind.schemes.includes(parsed.protocol)) return fail(`must be a URL with the scheme ${describeSchemes(kind.schemes)}`);
  if (context.production && kind.productionSchemes !== undefined && !kind.productionSchemes.includes(parsed.protocol)) {
    return fail(`must use ${describeSchemes(kind.productionSchemes)} in production`);
  }
  if (kind.rejectUserInfo === true && (parsed.username !== '' || parsed.password !== '')) return fail('must not carry user info');
  return text;
}

/**
 * Every consumer of a key secret (job-secret-seal.ts, storage-config.ts, secret-encryption.ts, jwt.ts,
 * webhook-secret-store.ts, credentials-vault.ts, key-store.ts) feeds the UTF-8 bytes of the text to HKDF, SHA-256
 * or HMAC. None of them decodes hex or base64, so the length is measured on the text and never decoded.
 */
function parseSecret(raw: string, kind: Extract<ValueKind, { type: 'secret' }>, context: ParseContext): string {
  const value = kind.trim ? raw.trim() : raw;
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_SECRET_BYTES) return fail(`must be at most ${MAX_SECRET_BYTES} bytes`);
  if (context.production) {
    if (kind.rejectSurroundingWhitespace && value !== value.trim()) return fail('must not start or end with whitespace');
    if (bytes < kind.minBytes) return fail(`must be at least ${kind.minBytes} bytes (UTF-8 text, not decoded) in production`);
  }
  return value;
}

function parseCredential(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_SECRET_BYTES) return fail(`must be at most ${MAX_SECRET_BYTES} bytes`);
  return raw;
}

const CIDR_RULE = 'must be a comma-separated list of IPv4/IPv6 addresses or CIDR ranges';

/** An address with an optional `[...]` and `:port`, as an unranged list entry may be written (client-ip.ts splitNode). */
function hostOfBareEntry(entry: string): string | undefined {
  if (entry.length === 0 || entry.length > MAX_ADDRESS_TEXT_LENGTH) return undefined;
  let host: string;
  let port: string | undefined;
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']');
    if (close < 0) return undefined;
    host = entry.slice(1, close);
    const rest = entry.slice(close + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return undefined;
      port = rest.slice(1);
    }
    // Brackets are IPv6-only.
    if (!host.includes(':')) return undefined;
  } else {
    const firstColon = entry.indexOf(':');
    if (firstColon >= 0 && firstColon === entry.lastIndexOf(':')) {
      host = entry.slice(0, firstColon);
      port = entry.slice(firstColon + 1);
    } else {
      host = entry;
    }
  }
  if (port !== undefined && !(PORT_DIGITS.test(port) && Number(port) <= TCP_PORT_MAX)) return undefined;
  return host;
}

const IPV4_MAPPED_RANGE = new BlockList();
IPV4_MAPPED_RANGE.addSubnet('::ffff:0:0', IPV4_MAPPED_PREFIX_BITS, 'ipv6');

/**
 * One list entry: an address or `address/prefix`. Node's `BlockList` decides whether address and prefix are valid
 * for the family; the extra rules are those of the client-address resolver that will read these lists: no zone
 * ids, an IPv4-mapped range of at least /96, and the port or brackets only on an unranged entry.
 */
function isValidCidrEntry(entry: string): boolean {
  if (entry.length > MAX_CIDR_ENTRY_LENGTH) return false;
  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const host = parts.length === 1 ? hostOfBareEntry(parts[0]) : parts[0];
  if (host === undefined || host.length > MAX_ADDRESS_TEXT_LENGTH || host.includes('%')) return false;
  const family = isIP(host);
  if (family === 0) return false;
  const ipv6 = family === 6;
  let prefix = ipv6 ? IPV6_BITS : IPV4_BITS;
  if (parts.length === 2) {
    if (!PREFIX_DIGITS.test(parts[1])) return false;
    prefix = Number(parts[1]);
    if (ipv6 && IPV4_MAPPED_RANGE.check(host, 'ipv6') && prefix < IPV4_MAPPED_PREFIX_BITS) return false;
  }
  try {
    new BlockList().addSubnet(host, prefix, ipv6 ? 'ipv6' : 'ipv4');
  } catch {
    return false;
  }
  return true;
}

/**
 * A comma-separated list of addresses and ranges, or `none` (an explicit empty set) when the kind allows it.
 * Returns undefined for a list that holds only separators: it declares nothing, as in client-ip.ts.
 */
function parseCidrList(raw: string, kind: Extract<ValueKind, { type: 'cidrList' }>): readonly string[] | undefined {
  const text = raw.trim();
  if (text.length > MAX_CIDR_LIST_LENGTH) return fail(`must be at most ${MAX_CIDR_LIST_LENGTH} characters`);
  if (kind.allowNone && text.toLowerCase() === NONE_KEYWORD) return [];
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.length > MAX_CIDR_LIST_ENTRIES) return fail(`must list at most ${MAX_CIDR_LIST_ENTRIES} ranges`);
  for (const entry of entries) {
    if (!isValidCidrEntry(entry)) return fail(CIDR_RULE);
  }
  return entries.length === 0 ? undefined : entries;
}

function parseEnum(raw: string, kind: Extract<ValueKind, { type: 'enum' }>): string {
  const text = kind.caseInsensitive ? raw.trim().toLowerCase() : raw.trim();
  if (!kind.values.includes(text)) return fail(`must be one of: ${kind.values.join(', ')}`);
  return text;
}

/** An executable or directory path. Whether it exists is the consumer's concern: it may be created later. */
function parsePath(raw: string): string {
  if (raw.includes('\0')) return fail('must not contain a NUL byte');
  if (raw.length > MAX_PATH_LENGTH) return fail(`must be at most ${MAX_PATH_LENGTH} characters`);
  return raw;
}

/** An executable that is only ever run from the path given, never found by name: the path must be absolute. */
function parseAbsolutePath(raw: string): string {
  const value = parsePath(raw);
  if (!path.isAbsolute(value)) return fail('must be an absolute path');
  return value;
}

function parseBoolean(raw: string): boolean {
  const text = raw.trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  return fail('must be true or false');
}

function parseString(raw: string, kind: Extract<ValueKind, { type: 'string' }>): string {
  const limit = kind.maxLength ?? MAX_STRING_LENGTH;
  if (raw.length > limit) return fail(`must be at most ${limit} characters`);
  return raw;
}

/** Parses one non-blank value. Throws ConfigRuleError with a rule that does not contain the value. */
export function parseKind(kind: ValueKind, raw: string, context: ParseContext): ParsedValue {
  if (raw.length > MAX_RAW_VALUE_LENGTH) return fail(`must be at most ${MAX_RAW_VALUE_LENGTH} characters`);
  switch (kind.type) {
    case 'integer':
      return parseInteger(raw, kind);
    case 'url':
      return parseUrl(raw, kind, context);
    case 'secret':
      return parseSecret(raw, kind, context);
    case 'credential':
      return parseCredential(raw);
    case 'cidrList':
      return parseCidrList(raw, kind);
    case 'enum':
      return parseEnum(raw, kind);
    case 'executable':
    case 'path':
      return parsePath(raw);
    case 'absoluteExecutable':
      return parseAbsolutePath(raw);
    case 'boolean':
      return parseBoolean(raw);
    case 'string':
      return parseString(raw, kind);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------------------

const WEB: readonly ProcessRole[] = ['web'];
const WORKER: readonly ProcessRole[] = ['worker'];
const BOTH: readonly ProcessRole[] = ['web', 'worker'];

/** A native tool's executable path: optional, never secret, searched in the standard locations when unset. */
function toolPath<const N extends string>(name: N, description: string, roles: readonly ProcessRole[]) {
  return {
    name,
    area: 'tools',
    description,
    kind: { type: 'executable' },
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

/** Like `toolPath`, for a tool that is run only from the absolute path given (`AVIFENC_PATH`). */
function absoluteToolPath<const N extends string>(name: N, description: string, roles: readonly ProcessRole[]) {
  return {
    name,
    area: 'tools',
    description,
    kind: { type: 'absoluteExecutable' },
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function toolResourcePath<const N extends string>(name: N, description: string, roles: readonly ProcessRole[]) {
  return {
    name,
    area: 'tools',
    description,
    kind: { type: 'path' },
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function autoOffSetting<const N extends string>(name: N, area: ConfigArea, description: string, roles: readonly ProcessRole[]) {
  return {
    name,
    area,
    description,
    kind: { type: 'enum', values: ['auto', 'off'], caseInsensitive: true },
    default: 'auto',
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function boolSetting<const N extends string>(
  name: N,
  area: ConfigArea,
  description: string,
  defaultValue: boolean,
  roles: readonly ProcessRole[] = BOTH
) {
  return {
    name,
    area,
    description,
    kind: { type: 'boolean' },
    default: defaultValue,
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function intSetting<const N extends string>(
  name: N,
  area: ConfigArea,
  description: string,
  bounds: { readonly min: number; readonly max: number; readonly default: number },
  roles: readonly ProcessRole[] = BOTH
) {
  return {
    name,
    area,
    description,
    kind: { type: 'integer', min: bounds.min, max: bounds.max },
    default: bounds.default,
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function intLimit<const N extends string>(
  name: N,
  description: string,
  max: number,
  defaultValue: number,
  roles: readonly ProcessRole[] = BOTH
) {
  return intSetting(name, 'limits', description, { min: 1, max, default: defaultValue }, roles);
}

function computedIntLimit<const N extends string>(
  name: N,
  description: string,
  max: number,
  computedDefault: string,
  roles: readonly ProcessRole[] = BOTH
) {
  return {
    name,
    area: 'limits',
    description,
    kind: { type: 'integer', min: 1, max },
    computedDefault,
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function stringVar<const N extends string>(
  name: N,
  area: ConfigArea,
  description: string,
  maxLength?: number,
  roles: readonly ProcessRole[] = BOTH
) {
  return {
    name,
    area,
    description,
    kind: maxLength === undefined ? { type: 'string' } : { type: 'string', maxLength },
    requiredInProduction: false,
    secret: false,
    roles,
  } as const satisfies VariableSpec;
}

function credentialVar<const N extends string>(name: N, area: ConfigArea, description: string, roles: readonly ProcessRole[] = BOTH) {
  return {
    name,
    area,
    description,
    kind: { type: 'credential' },
    requiredInProduction: false,
    secret: true,
    roles,
  } as const satisfies VariableSpec;
}

const HTTP_SCHEMES = ['http:', 'https:'] as const;
const REDIS_SCHEMES = ['redis:', 'rediss:'] as const;
const HTTPS_ONLY = ['https:'] as const;
const STORAGE_DRIVERS = ['oci', 's3', 'local'] as const;
const FORWARDING_HEADERS = ['x-forwarded-for', 'forwarded'] as const;
const CDN_PROVIDERS = ['cloudflare'] as const;

/** Key material: the consumers hash or derive from the UTF-8 text. */
const KEY_SECRET = { type: 'secret', minBytes: MIN_PRODUCTION_SECRET_BYTES, trim: false, rejectSurroundingWhitespace: false } as const;
/** src/lib/security/job-secret-seal.ts readKek: untrimmed bytes, surrounding whitespace refused in production. */
const SEALING_SECRET = { type: 'secret', minBytes: MIN_PRODUCTION_SECRET_BYTES, trim: false, rejectSurroundingWhitespace: true } as const;
/** src/lib/storage/storage-config.ts readVar and resolveSigningSecret: the value is trimmed, then measured. */
const SIGNING_SECRET = { type: 'secret', minBytes: MIN_PRODUCTION_SECRET_BYTES, trim: true, rejectSurroundingWhitespace: false } as const;

type SecretKind = typeof KEY_SECRET | typeof SEALING_SECRET | typeof SIGNING_SECRET;

function keySecret<const N extends string>(
  name: N,
  area: ConfigArea,
  description: string,
  kind: SecretKind,
  requiredInProduction: boolean,
  roles: readonly ProcessRole[] = BOTH
) {
  return {
    name,
    area,
    description,
    kind,
    requiredInProduction,
    secret: true,
    roles,
  } as const satisfies VariableSpec;
}

/** The description of a job deadline's base for `tier`, which the settings of every tier share. */
const deadlineBase = (tier: string): string =>
  `Wall-clock milliseconds every conversion job of the ${tier} tier starts with, before the allowance for its media seconds and input size. A document does not use it: it gets the maximum of the tier.`;

/** The description of the longest a conversion job of `tier` may run, which the settings of every tier share. */
const deadlineMax = (tier: string): string =>
  `Most wall-clock milliseconds a conversion job of the ${tier} tier may run, the queue job timeout and the limit of the synchronous routes. A job past it is stopped, its processes are killed and it fails with JobTimeoutError (HTTP 504); work of unknown size, and a document (its pages are not known before it is converted), gets this value. At most one hour, since the sweep removes a job directory two hours after it was made.`;

/** The description of the most conversions in flight that `callers` may have, which the settings of every tier share. */
const concurrencyNote = (callers: string): string =>
  `Most conversions ${callers} may have in flight at once, queued and running together, counted on the server. A request that would exceed it is answered 429 (problem type \`concurrency-limit\`, with \`Retry-After\`) and takes no quota.`;

const SCHEMA_ENTRIES = [
  // ---- runtime ----------------------------------------------------------------------------------------
  {
    name: 'NODE_ENV',
    area: 'runtime',
    description:
      'Runtime mode. Only the value `production` switches on production start-up validation and production-only behaviour; any other value is treated as development.',
    kind: { type: 'string', maxLength: 32 },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
    platformManaged: true,
  },
  {
    name: 'NEXT_PHASE',
    area: 'runtime',
    description: 'Set by Next.js. During `next build` (`phase-production-build`) production requirements are not enforced.',
    kind: { type: 'string', maxLength: 64 },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
    platformManaged: true,
  },
  {
    name: 'NEXT_RUNTIME',
    area: 'runtime',
    description: 'Set by Next.js to `nodejs` or `edge`; the start-up hook runs only under `nodejs`.',
    kind: { type: 'string', maxLength: 32 },
    requiredInProduction: false,
    secret: false,
    roles: WEB,
    platformManaged: true,
  },
  {
    name: 'PATH',
    area: 'runtime',
    description: 'Directories searched for the native conversion tools and handed to sandboxed child processes.',
    kind: { type: 'string', maxLength: MAX_RAW_VALUE_LENGTH },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
    platformManaged: true,
  },
  {
    name: 'KUBERNETES_SERVICE_HOST',
    area: 'runtime',
    description: 'Set by Kubernetes. Any non-empty value marks the process as already container-isolated.',
    kind: { type: 'string' },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
    platformManaged: true,
  },
  stringVar('CONTAINER_SANDBOX', 'runtime', 'Any non-empty value declares that the process already runs inside a container sandbox.'),
  {
    name: 'LOG_LEVEL',
    area: 'runtime',
    description:
      'Minimum severity written by the structured JSON server logger (`src/lib/logger.ts`). `debug` and `info` go to stdout, `warn` and `error` go to stderr, and `silent` suppresses all server log lines.',
    kind: { type: 'enum', values: ['debug', 'info', 'warn', 'error', 'silent'], caseInsensitive: true },
    default: 'info',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  {
    name: 'MALLOC_ARENA_MAX',
    area: 'runtime',
    description:
      'glibc allocator arena limit per process. When set (for example to `2` in the worker container), the image pipeline may lease up to 8 threads instead of the unbounded-heap cap of 2.',
    kind: { type: 'integer', min: 1, max: INT32_MAX },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  boolSetting(
    'STRICT_SANDBOX',
    'security',
    'Set to `true` to refuse running native tools without the strict process sandbox: the user and network namespaces, and pid-init with the Landlock ruleset that confines the files of a program to the directory of its job. A run that does not name its job directory, or that this host cannot confine, is refused with a 503 before the program starts.',
    false
  ),
  boolSetting(
    'SANDBOX_PID_NAMESPACE',
    'security',
    'Set to `false` to start sandboxed programs without `pid-init` (on by default): without the PID namespace of their own, and without the Landlock ruleset that refuses them the /proc entries (command line, status) of the other runs. calibre and veraPDF always run outside the PID namespace: calibre\'s launcher reads /proc/<its own id>/exe, which names another process in a namespace whose /proc the sandbox cannot remount; they still get the ruleset.',
    true
  ),
  boolSetting(
    'SANDBOX_HIDE_PROC',
    'security',
    'Set to `false` to start sandboxed programs without the Landlock ruleset that refuses them the /proc entries (command line, status) of the other runs (on by default; `pid-init --keep-proc`). With `STRICT_SANDBOX=true` the process does not start while this is `false` (as with `SANDBOX_CONFINE_FILES=false` and `SANDBOX_PID_NAMESPACE=false`). The PID namespace stays. A single call can opt out with `sandboxOptions.hideProc: false`.',
    true
  ),
  boolSetting(
    'SANDBOX_CONFINE_FILES',
    'security',
    'Set to `false` to start sandboxed programs without the Landlock ruleset that confines their files to the directory of their job (on by default; `pid-init --confine`). Without it a program can read and write every file its user can, such as the stored files of other people. With `STRICT_SANDBOX=true` the process does not start while this is `false` (as with `SANDBOX_PID_NAMESPACE=false`). The PID namespace and the /proc hiding stay.',
    true
  ),
  autoOffSetting(
    'SANDBOX_LAUNCHER',
    'security',
    'Whether sandboxed native tools are started by the persistent low-heap launcher process instead of forked directly from the worker. `auto` (the default) uses the launcher when available and falls back to a direct start; `off` always starts programs directly.',
    BOTH
  ),
  {
    name: 'SANDBOX_SHARP_HELPER',
    area: 'security',
    description:
      'Whether untrusted `sharp` (libvips) metadata and decode/transcode operations run in a secret-free sandboxed child process (`src/lib/conversions/sharp-sandbox-helper.ts`). `auto` (the default) isolates on Linux production containers when `dist/sharp-sandbox-child.js` is built and falls back cleanly in-process in tests and non-Linux development; `on` enables child isolation; `off` always runs `sharp` in-process.',
    kind: { type: 'enum', values: ['auto', 'on', 'off'], caseInsensitive: true },
    default: 'auto',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  autoOffSetting(
    'QPDF_RUNNER',
    'tools',
    'Whether the qpdf jobs of the PDF operations run in a child of `qpdf-runner` (native/qpdf-runner) that has libqpdf loaded already, each in a user and network namespace of its own, instead of starting the `qpdf` program. `auto` (the default) uses the runner when it is installed and starts, and starts the program otherwise (and for any job the runner declines or cannot isolate). `off` always starts the program.',
    BOTH
  ),
  autoOffSetting(
    'TESSERACT_RUNNER',
    'tools',
    'Whether native Tesseract OCR and orientation detection run in the sandboxed persistent `tesseract-runner` worker pool (native/tesseract-runner) with `libtesseract` loaded already instead of WebAssembly or the `tesseract` CLI. `auto` (the default) uses the runner when it is installed and starts, and falls back to WebAssembly and the CLI otherwise (and for any job the runner declines). `off` disables the native runner.',
    BOTH
  ),
  autoOffSetting(
    'EASYCONVERT_PDF_JBIG2',
    'tools',
    'Whether lossless 1-bit bitonal images embedded into searchable PDF and PDF/A-2b/3b outputs use JBIG2 generic-region compression via the sandboxed `jbig2` encoder (`src/lib/conversions/jbig2-encode.ts`). `auto` (the default) encodes bitonal pages losslessly when `jbig2` is installed and produces a smaller stream than CCITT G4 (skipped for PDF/A-1b, which forbids JBIG2); `off` keeps CCITT G4.',
    BOTH
  ),
  autoOffSetting(
    'EASYCONVERT_OCR_ONNX',
    'tools',
    'Whether Korean pages (`kor`, `kor+eng`) are read by the ONNX OCR engine (PP-OCRv5 models in a sandboxed helper process, `src/lib/conversions/ocr-onnx-helper.ts`). `auto` (the default) uses it when the models, the `onnxruntime-node` package and the helper program are present, and reads Korean with Tesseract otherwise (the result carries `engineFallback`). `off` always reads Korean with Tesseract, and also switches off `EASYCONVERT_OCR_ONNX_ENGLISH`.',
    BOTH
  ),
  autoOffSetting(
    'EASYCONVERT_OCR_ONNX_ENGLISH',
    'tools',
    'Whether an English page that Tesseract still reads below a score of 0.75 after both of its preparations is read again by the ONNX OCR engine with the English recognizer (policy decision 302), which needs the files `rec-eng.onnx` and `dict-eng.txt` of the model directory beside those of Korean. `auto` (the default) reads such a page again when the engine is usable and keeps the Tesseract reading when it is not; `off` leaves English to Tesseract. The second readings of a document are limited to 5% of the time it has run (plus 3 s), and the time a second reading takes does not count against the time limit of its page.',
    BOTH
  ),
  {
    name: 'EASYCONVERT_OCR_LAYOUT_ONNX',
    area: 'tools',
    description:
      'Whether the opt-in learned document layout tier (`docling-layout-heron-onnx`, RT-DETR v2 in a sandboxed helper process, `src/lib/conversions/ocr-layout-onnx-helper.ts`, policy decision 548) runs alongside OCR to supply semantic layout regions to DLA fusion. `off` (the default) uses the built-in XY-Cut layout analyzer only; `auto` runs the layout helper when the pinned model files, `onnxruntime-node`, and `ocr-layout-onnx-child.js` are installed, and falls back cleanly to XY-Cut otherwise.',
    kind: { type: 'enum', values: ['auto', 'off'], caseInsensitive: true },
    default: 'off',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  {
    name: 'HTML_IMAGE_FETCH',
    area: 'security',
    description:
      'Whether the public http and https images of an HTML page are fetched and embedded when it is converted to PDF. `on` (the default) fetches them in a separate, credential-free child process that needs outbound TCP 80 and 443 to public addresses (see docker/AIRGAP.md for the network policy). `off` for deployments without egress: no image is fetched, and each external image is left out of the PDF with a warning (a request with `requireResources` is refused).',
    kind: { type: 'enum', values: ['on', 'off'], caseInsensitive: true },
    default: 'on',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },

  // ---- network ----------------------------------------------------------------------------------------
  {
    name: 'APP_URL',
    area: 'network',
    description:
      'Public origin of this application, used to build the URLs of local-driver uploads. Required in production when STORAGE_DRIVER is `local`.',
    kind: { type: 'url', schemes: HTTP_SCHEMES },
    developmentDefault: 'http://localhost:3000',
    requiredInProduction: false,
    requiredWhen: { variable: 'STORAGE_DRIVER', equals: 'local' },
    secret: false,
    roles: WEB,
  },
  {
    name: 'APP_ORIGIN',
    area: 'network',
    description: 'Canonical origin used for OAuth redirects and the same-origin check of the API; takes precedence over NEXT_PUBLIC_APP_URL.',
    kind: { type: 'url', schemes: HTTP_SCHEMES },
    requiredInProduction: false,
    secret: false,
    roles: WEB,
  },
  {
    name: 'METRICS_PORT',
    area: 'network',
    description:
      'Port of the metrics listener (GET /metrics), which every process opens beside its own service. `0` turns the listener off. It is not the web application\'s port and must not be published or proxied (docs/slo.md).',
    kind: { type: 'integer', min: 0, max: TCP_PORT_MAX },
    computedDefault: '9464 in the web process, 9465 in the worker',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  {
    name: 'METRICS_HOST',
    area: 'network',
    description:
      'Address the metrics listener binds to. Defaults to `127.0.0.1` so the listener is unreachable from any bridge when monitoring is disabled. Setting `backend` on Linux binds strictly to the non-default-route internal container interface (used by `--profile monitoring`), failing closed to `127.0.0.1` when no separate internal interface exists.',
    kind: { type: 'string', maxLength: 255 },
    default: '127.0.0.1',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  {
    name: 'NEXT_PUBLIC_APP_URL',
    area: 'network',
    description: 'Public origin exposed to the browser; used when APP_ORIGIN is not set.',
    kind: { type: 'url', schemes: HTTP_SCHEMES },
    requiredInProduction: false,
    secret: false,
    roles: WEB,
  },
  stringVar(
    'DEPLOYMENT_REGION',
    'network',
    'Optional region identifier for this deployment (for example `us-east-1` or `eu-frankfurt-1`). Exposed via `X-FileFairy-Region` and checked fail-closed when callers declare a target region.',
    64,
    BOTH
  ),
  stringVar(
    'NEXT_PUBLIC_RELEASE_SHA',
    'runtime',
    'Commit the build was made from, which a crash report of a page names (docs/policy-decisions.md, entry 384). Next.js writes it into the scripts of the page when it builds, so it is set at build time (the `RELEASE_SHA` build argument of `Dockerfile.web`); a value set on the running server changes nothing. Without it a report names no release.',
    64,
    WEB
  ),
  {
    name: 'TRUSTED_PROXIES',
    area: 'security',
    description:
      'Comma-separated IPv4/IPv6 addresses or CIDR ranges of the reverse proxies in front of the server, or `none` for a directly exposed server. Production should declare one of TRUSTED_PROXIES or TRUSTED_CDN; the edge middleware answers API requests with 503 until it does (docs/client-ip-trust.md).',
    kind: { type: 'cidrList', allowNone: true },
    requiredInProduction: false,
    secret: false,
    roles: WEB,
  },
  {
    name: 'TRUSTED_CDN',
    area: 'security',
    description: 'Name of the CDN whose edge ranges are trusted to forward client addresses.',
    kind: { type: 'enum', values: CDN_PROVIDERS, caseInsensitive: true },
    requiredInProduction: false,
    secret: false,
    roles: WEB,
  },
  {
    name: 'TRUSTED_CDN_RANGES',
    area: 'security',
    description: 'CIDR ranges that replace the built-in edge ranges of TRUSTED_CDN.',
    kind: { type: 'cidrList', allowNone: false },
    requiredInProduction: false,
    requires: { variable: 'TRUSTED_CDN', because: 'to name the provider' },
    secret: false,
    roles: WEB,
  },
  {
    name: 'TRUSTED_PROXY_HEADER',
    area: 'security',
    description: 'The one forwarding header the trusted proxy writes: `x-forwarded-for` (default) or `forwarded`.',
    kind: { type: 'enum', values: FORWARDING_HEADERS, caseInsensitive: true },
    requiredInProduction: false,
    secret: false,
    roles: WEB,
  },

  // ---- auth -------------------------------------------------------------------------------------------
  keySecret(
    'JWT_SECRET',
    'auth',
    'Signs session tokens. At least 32 bytes of UTF-8 text in production; also a legacy decryption fallback key of the credential vault and of API key secret encryption.',
    KEY_SECRET,
    true,
    WEB
  ),
  keySecret(
    'JWT_SECRET_PREVIOUS',
    'auth',
    'The previous JWT_SECRET during a key rotation, so session tokens signed under it still verify while new tokens are signed with JWT_SECRET. Used exactly as set, like JWT_SECRET, without trimming.',
    KEY_SECRET,
    false,
    WEB
  ),
  {
    name: 'GOOGLE_CLIENT_ID',
    area: 'auth',
    description:
      'OAuth client id for Google sign-in. Without it, development uses a local mock sign-in and production refuses to sign in.',
    kind: { type: 'string' },
    requiredInProduction: false,
    requires: { variable: 'GOOGLE_CLIENT_SECRET', because: 'to exchange the authorization code for tokens' },
    secret: false,
    roles: WEB,
  },
  {
    name: 'GOOGLE_CLIENT_SECRET',
    area: 'auth',
    description: 'OAuth client secret for Google sign-in; required together with GOOGLE_CLIENT_ID.',
    kind: { type: 'credential' },
    requiredInProduction: false,
    requires: { variable: 'GOOGLE_CLIENT_ID', because: 'to identify the OAuth client' },
    secret: true,
    roles: WEB,
  },
  {
    name: 'GITHUB_CLIENT_ID',
    area: 'auth',
    description:
      'OAuth client id for GitHub sign-in. Optional; when unset, GitHub sign-in routes answer 503 and the provider is reported as disabled.',
    kind: { type: 'string' },
    requiredInProduction: false,
    requires: { variable: 'GITHUB_CLIENT_SECRET', because: 'to exchange the authorization code for an access token' },
    secret: false,
    roles: WEB,
  },
  {
    name: 'GITHUB_CLIENT_SECRET',
    area: 'auth',
    description: 'OAuth client secret for GitHub sign-in; required together with GITHUB_CLIENT_ID.',
    kind: { type: 'credential' },
    requiredInProduction: false,
    requires: { variable: 'GITHUB_CLIENT_ID', because: 'to identify the OAuth client' },
    secret: true,
    roles: WEB,
  },
  stringVar(
    'SMTP_HOST',
    'auth',
    'SMTP server that sends the password reset and email verification mails (the link of a sign-up and of a resend; STARTTLS is required, a mail is never sent in the clear). Without SMTP_HOST, SMTP_USER and SMTP_PASSWORD, and a public origin (APP_ORIGIN, NEXT_PUBLIC_APP_URL or APP_URL), both features are off: the sign-in page shows no forgot-password link and their routes answer 404, and a sign-up makes its account without a mail, so the account stays unverified. The daily sending limit of the mail account applies: the server counts its mails, warns at 350 a day, stops verification mails at 400 and keeps the rest up to 480 for resets.',
    253,
    WEB
  ),
  intSetting('SMTP_PORT', 'auth', 'Port of SMTP_HOST. 587 (STARTTLS) is the default; 465 connects over TLS from the first byte.', { min: 1, max: TCP_PORT_MAX, default: 587 }, WEB),
  {
    name: 'SMTP_USER',
    area: 'auth',
    description: 'Account that signs in to SMTP_HOST: the full account address (for a mailbox provider, not a short name).',
    kind: { type: 'credential' },
    requiredInProduction: false,
    requires: { variable: 'SMTP_HOST', because: 'to name the server' },
    secret: true,
    roles: WEB,
  },
  {
    name: 'SMTP_PASSWORD',
    area: 'auth',
    description: 'Password of SMTP_USER: an application password, not the sign-in password of the account.',
    kind: { type: 'credential' },
    requiredInProduction: false,
    requires: { variable: 'SMTP_USER', because: 'to name the account' },
    secret: true,
    roles: WEB,
  },
  {
    name: 'MAIL_FROM',
    area: 'auth',
    description: 'Sender of the mails: an address, or `Name <address>`. Defaults to SMTP_USER. A mailbox provider accepts only the account or one of its aliases.',
    kind: { type: 'string', maxLength: 320 },
    requiredInProduction: false,
    requires: { variable: 'SMTP_HOST', because: 'to name the server' },
    secret: false,
    roles: WEB,
  },
  ...AUTH_MAIL_BUDGET_ENTRIES,
  ...UNVERIFIED_ACCOUNT_PURGE_ENTRIES,

  // ---- secrets ----------------------------------------------------------------------------------------
  keySecret(
    'KEY_HASH_PEPPER',
    'secrets',
    'Pepper of the HMAC that hashes API key secrets. At least 32 bytes of UTF-8 text in production. Also a legacy decryption fallback key of API key secret encryption.',
    KEY_SECRET,
    true,
    WEB
  ),
  keySecret(
    'KEY_HASH_PEPPER_PREVIOUS',
    'secrets',
    'The previous KEY_HASH_PEPPER during a rotation, so API keys hashed under it still verify and are re-hashed under KEY_HASH_PEPPER on next use.',
    KEY_SECRET,
    false,
    WEB
  ),
  keySecret(
    'KEY_ENCRYPTION_KEY',
    'secrets',
    'Key that encrypts API key webhook secrets at rest. In production it must be set (at least 32 characters) to encrypt a new secret; without it existing secrets still decrypt under KEY_HASH_PEPPER, KEY_HASH_PEPPER_PREVIOUS or JWT_SECRET. Outside production those keys also encrypt.',
    KEY_SECRET,
    false
  ),
  keySecret(
    'WEBHOOK_SECRET_KEK',
    'secrets',
    'Key-encryption key of the webhook signing secrets. At least 32 bytes of UTF-8 text in production. The web process seals the rotated secrets with it and the worker opens them to sign every delivery, so both need the same value.',
    KEY_SECRET,
    true
  ),
  keySecret(
    'STORAGE_VAULT_KEY',
    'secrets',
    'Master key of the vault that holds customer storage credentials. In production it must be set (at least 32 characters) to store credentials; without it stored credentials still decrypt under KEY_ENCRYPTION_KEY or JWT_SECRET. Outside production those keys also encrypt.',
    KEY_SECRET,
    false
  ),
  keySecret(
    'JOB_SECRET_KEK',
    'secrets',
    'Key-encryption key that seals signed URLs and headers inside queued jobs. At least 32 bytes of UTF-8 text, no surrounding whitespace, in production. Shared by the API and every worker.',
    SEALING_SECRET,
    true
  ),
  keySecret(
    'JOB_SECRET_KEK_PREVIOUS',
    'secrets',
    'The previous JOB_SECRET_KEK during a rotation, so jobs sealed under it can still be opened.',
    SEALING_SECRET,
    false
  ),

  // ---- storage ----------------------------------------------------------------------------------------
  {
    name: 'STORAGE_DRIVER',
    area: 'storage',
    description:
      'Where objects live: `oci` (OCI Object Storage), `s3` (an S3-compatible service) or `local` (disk of this host, for development and single-node use). Must be chosen in production.',
    kind: { type: 'enum', values: STORAGE_DRIVERS, caseInsensitive: true },
    developmentDefault: 'local',
    requiredInProduction: true,
    secret: false,
    roles: BOTH,
  },
  keySecret(
    'STORAGE_SIGNING_SECRET',
    'storage',
    'Signs upload and download URLs. At least 32 bytes of UTF-8 text in production (surrounding whitespace is trimmed). One of STORAGE_SIGNING_SECRET, S3_SIGNING_SECRET or OCI_SIGNING_SECRET is required in production; the first one set wins.',
    SIGNING_SECRET,
    false
  ),
  keySecret('S3_SIGNING_SECRET', 'storage', 'Alternative name of STORAGE_SIGNING_SECRET; used when STORAGE_SIGNING_SECRET is not set.', SIGNING_SECRET, false),
  keySecret(
    'OCI_SIGNING_SECRET',
    'storage',
    'Alternative name of STORAGE_SIGNING_SECRET; used when neither STORAGE_SIGNING_SECRET nor S3_SIGNING_SECRET is set.',
    SIGNING_SECRET,
    false
  ),
  {
    name: 'EASYCONVERT_STORAGE_DIR',
    area: 'storage',
    description: 'Directory of the local storage driver and of the API key, usage and file stores. Share it between the API and the workers.',
    kind: { type: 'path' },
    computedDefault: '.easyconvert/storage under the working directory',
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  intSetting(
    'RESULT_UNDELIVERED_TTL_SECONDS',
    'storage',
    'Seconds a conversion result is kept when nobody has downloaded it completely, counted from the moment it is stored; after that it is deleted and its download answers 410 Gone. The upload a job reads is deleted shortly after the last job that reads it ends (RESULT_DELIVERED_GRACE_SECONDS) and does not wait for this. Applies to every storage driver; a bucket lifecycle rule is only a backstop.',
    { min: 60, max: 86_400, default: 3600 }
  ),
  intSetting(
    'RESULT_DELIVERED_GRACE_SECONDS',
    'storage',
    'Seconds a conversion result stays downloadable after its first complete delivery (one response, or ranges that together cover the whole file), so a second click or a resumed download still works. After that it is deleted and its download answers 410 Gone. A download that stops early does not count as a delivery.',
    { min: 1, max: 3600, default: DELIVERED_FILE_RETENTION_MINUTES * 60 }
  ),
  intSetting(
    'RESULT_DISK_HIGH_PERCENT',
    'storage',
    'Disk use, in percent of the file system that holds EASYCONVERT_STORAGE_DIR, above which the sweep deletes results before their time: delivered results in their grace period first, the earliest delivery first, then undelivered results, the oldest first, until the use is at or below RESULT_DISK_LOW_PERCENT. A pass that deleted nothing, or whose deletions together did not lower the use, waits five minutes unless the use moved. The files of a queued or running job, undelivered results younger than ten minutes and partly downloaded results are never deleted. Such a result answers 410 Gone with the reason `capacity`. Local storage driver only; must be above RESULT_DISK_LOW_PERCENT and below RESULT_DISK_REFUSE_PERCENT.',
    { min: 1, max: 99, default: 85 }
  ),
  intSetting(
    'RESULT_DISK_LOW_PERCENT',
    'storage',
    'Disk use, in percent, at or below which the early deletion that RESULT_DISK_HIGH_PERCENT starts stops again. Local storage driver only; must be below RESULT_DISK_HIGH_PERCENT.',
    { min: 1, max: 99, default: 80 }
  ),
  intSetting(
    'RESULT_DISK_REFUSE_PERCENT',
    'storage',
    'Disk use, in percent, above which new uploads and conversions answer 503 with Retry-After, after an early deletion of results did not bring the use down to it, measured on the fuller of the file system that holds EASYCONVERT_STORAGE_DIR and the temporary directory; the parts, completion and abort of a running upload go on. Local storage driver only; must be above RESULT_DISK_HIGH_PERCENT and at most 99.',
    { min: 1, max: 99, default: 95 }
  ),
  stringVar('OCI_NAMESPACE', 'storage', 'OCI Object Storage namespace (a single DNS label). Required when STORAGE_DRIVER is `oci`; checked when storage is selected.', 64),
  stringVar('OCI_REGION', 'storage', 'OCI region (lowercase letters, digits, hyphens). Required when STORAGE_DRIVER is `oci`.', 64),
  stringVar('OCI_BUCKET', 'storage', 'OCI bucket name. Required when STORAGE_DRIVER is `oci` (OCI_BUCKET_NAME is accepted instead).', 256),
  stringVar('OCI_BUCKET_NAME', 'storage', 'Alternative name of OCI_BUCKET; used when OCI_BUCKET is not set.', 256),
  {
    name: 'OCI_ENDPOINT',
    area: 'storage',
    description: 'Overrides the S3-compatible endpoint derived from the namespace and region (private endpoint, test server). https in production.',
    kind: { type: 'url', schemes: HTTP_SCHEMES, productionSchemes: HTTPS_ONLY, rejectUserInfo: true },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  credentialVar('OCI_ACCESS_KEY_ID', 'storage', 'Customer secret key id of the OCI S3-compatible API. Required when STORAGE_DRIVER is `oci`.'),
  credentialVar('OCI_SECRET_ACCESS_KEY', 'storage', 'Customer secret key of the OCI S3-compatible API. Required when STORAGE_DRIVER is `oci`.'),
  {
    name: 'S3_ENDPOINT',
    area: 'storage',
    description: 'Endpoint of the S3-compatible service. Required when STORAGE_DRIVER is `s3`. https in production.',
    kind: { type: 'url', schemes: HTTP_SCHEMES, productionSchemes: HTTPS_ONLY, rejectUserInfo: true },
    requiredInProduction: false,
    secret: false,
    roles: BOTH,
  },
  stringVar('S3_REGION', 'storage', 'Region of the S3-compatible service (lowercase letters, digits, hyphens). Required when STORAGE_DRIVER is `s3`.', 64),
  stringVar('S3_BUCKET', 'storage', 'Bucket name. Required when STORAGE_DRIVER is `s3` (S3_BUCKET_NAME is accepted instead).', 256),
  stringVar('S3_BUCKET_NAME', 'storage', 'Alternative name of S3_BUCKET; used when S3_BUCKET is not set.', 256),
  credentialVar('S3_ACCESS_KEY_ID', 'storage', 'Access key id of the S3-compatible service. Required when STORAGE_DRIVER is `s3`.'),
  credentialVar('S3_SECRET_ACCESS_KEY', 'storage', 'Secret access key of the S3-compatible service. Required when STORAGE_DRIVER is `s3`.'),
  boolSetting('S3_FORCE_PATH_STYLE', 'storage', 'Path-style bucket addressing. Set to `false` for virtual-hosted-style addressing.', true),
  credentialVar('AWS_ACCESS_KEY_ID', 'storage', 'Deprecated fallback of OCI_ACCESS_KEY_ID and S3_ACCESS_KEY_ID; logs a warning when used.'),
  credentialVar('AWS_SECRET_ACCESS_KEY', 'storage', 'Deprecated fallback of OCI_SECRET_ACCESS_KEY and S3_SECRET_ACCESS_KEY; logs a warning when used.'),
  stringVar('AWS_REGION', 'storage', 'Deprecated fallback of OCI_REGION and S3_REGION; logs a warning when used.', 64),
  stringVar('AWS_BUCKET_NAME', 'storage', 'Deprecated fallback of OCI_BUCKET and S3_BUCKET; logs a warning when used.', 256),
  stringVar(
    'BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST',
    'storage',
    'Comma-separated host:port list of WebDAV, Azure Blob, GCS and import/export URL endpoints that may be plain http or private-address, for a local test server. Honoured only when NODE_ENV is exactly `development`.'
  ),
  stringVar(
    'BYOS_S3_DEV_ENDPOINT_ALLOWLIST',
    'storage',
    'Comma-separated host[:port] list of customer S3 endpoints that may be plain http or private-address. Honoured only when NODE_ENV is exactly `development`.'
  ),
  stringVar(
    'BYOS_SFTP_DEV_ENDPOINT_ALLOWLIST',
    'storage',
    'Comma-separated host:port list of customer SFTP servers that may be private-address, for a local test server. Honoured only when NODE_ENV is exactly `development`.'
  ),
  boolSetting(
    'TUS_SKIP_LEGACY_OWNER_SCAN',
    'storage',
    'Defaults to `true` to skip the legacy full-keyspace Redis SCAN in `idsOfOwner` (owner index `tus:owner:*` is maintained on every session write). Set to `false` only during a temporary migration from pre-index TUS sessions.',
    true,
    WEB
  ),
  stringVar(
    'NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID',
    'storage',
    'Optional public Google OAuth client ID for the browser Google Drive Picker in the workbench file source menu. Must be set together with NEXT_PUBLIC_GOOGLE_PICKER_API_KEY; when unset, the Google Drive menu item is hidden.',
    256,
    WEB
  ),
  stringVar(
    'NEXT_PUBLIC_GOOGLE_PICKER_API_KEY',
    'storage',
    'Optional public Google Picker API key paired with NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID for the browser Google Drive Picker. When unset, the Google Drive menu item is hidden.',
    256,
    WEB
  ),
  stringVar(
    'NEXT_PUBLIC_DROPBOX_APP_KEY',
    'storage',
    'Optional public Dropbox Chooser app key for importing files from Dropbox in the workbench file source menu. When unset, the Dropbox menu item is hidden.',
    256,
    WEB
  ),
  stringVar(
    'NEXT_PUBLIC_ONEDRIVE_CLIENT_ID',
    'storage',
    'Optional public Microsoft application (client) ID for the OneDrive File Picker in the workbench file source menu. When unset, the OneDrive menu item is hidden.',
    256,
    WEB
  ),

  // ---- queue ------------------------------------------------------------------------------------------
  {
    name: 'REDIS_URL',
    area: 'queue',
    description:
      'Redis connection URL (`redis://` or `rediss://`, may carry a password). With neither REDIS_URL, REDIS_STATE_URL, REDIS_QUEUE_URL nor REDIS_HOST set, the queue and stores run in memory (development only).',
    kind: { type: 'url', schemes: REDIS_SCHEMES },
    requiredInProduction: false,
    secret: true,
    roles: BOTH,
  },
  {
    name: 'REDIS_STATE_URL',
    area: 'queue',
    description:
      'Optional Redis connection URL (`redis://` or `rediss://`) dedicated to persistent control-plane state (users, subscriptions, API keys, credit ledger, credentials vault, webhooks, presets, signed URLs, watched sources, retention ledger). Falls back to REDIS_URL when unset.',
    kind: { type: 'url', schemes: REDIS_SCHEMES },
    requiredInProduction: false,
    secret: true,
    roles: BOTH,
  },
  {
    name: 'REDIS_QUEUE_URL',
    area: 'queue',
    description:
      'Optional Redis connection URL (`redis://` or `rediss://`) dedicated to volatile queue and coordination workloads (BullMQ queues, DAG graph scheduler, idempotency locks, TUS upload sessions and staging). Falls back to REDIS_URL when unset.',
    kind: { type: 'url', schemes: REDIS_SCHEMES },
    requiredInProduction: false,
    secret: true,
    roles: BOTH,
  },
  stringVar('REDIS_HOST', 'queue', 'Redis host, used when REDIS_URL is not set.'),
  intSetting('REDIS_PORT', 'queue', 'Redis port, used with REDIS_HOST.', { min: 1, max: TCP_PORT_MAX, default: 6379 }),
  ...REDIS_SCALE_ENTRIES,
  boolSetting('EASYCONVERT_WORKER_ENABLED', 'queue', 'Set to `true` to run the queue worker inside the web process (single-node use).', false, WEB),

  // ---- worker -----------------------------------------------------------------------------------------
  intSetting('WORKER_CONCURRENCY', 'worker', 'Jobs a worker runs at once.', { min: 1, max: 1024, default: 3 }, WORKER),
  intSetting(
    'WORKER_MAX_JOBS',
    'worker',
    'Jobs after which the worker drains and exits so the container manager restarts it. `0` turns recycling by job count off.',
    { min: 0, max: INT32_MAX, default: 1000 },
    WORKER
  ),
  intSetting(
    'WORKER_MAX_RSS_MB',
    'worker',
    'Resident memory in MiB above which the worker drains and exits after a job. `0` turns recycling by memory off.',
    { min: 0, max: 1_048_576, default: 4096 },
    WORKER
  ),
  intSetting(
    'OCR_POOL_MAX_RSS_MB',
    'worker',
    'Resident memory ceiling in MiB above which a completed Tesseract OCR worker is recycled on release to reclaim WebAssembly linear memory. `0` turns recycling by memory off.',
    { min: 0, max: 1_048_576, default: 1536 },
    BOTH
  ),
  intSetting(
    'TESSERACT_RUNNER_MAX_JOBS',
    'worker',
    'OCR jobs a persistent `tesseract-runner` worker serves before it is recycled to bound native memory growth.',
    { min: 1, max: INT32_MAX, default: 50 },
    BOTH
  ),
  intSetting(
    'WORKER_DRAIN_TIMEOUT_MS',
    'worker',
    'Milliseconds a draining worker waits for active jobs before it aborts them.',
    { min: 0, max: INT32_MAX, default: 60_000 },
    WORKER
  ),
  intSetting('WORKER_HEARTBEAT_INTERVAL_MS', 'worker', 'Milliseconds between heartbeat file updates.', { min: 1, max: INT32_MAX, default: 5000 }, WORKER),
  {
    name: 'WORKER_HEARTBEAT_FILE',
    area: 'worker',
    description: 'File the worker writes its heartbeat to; the container health check reads it.',
    kind: { type: 'path' },
    computedDefault: 'worker-heartbeat.json in the operating system temporary directory',
    requiredInProduction: false,
    secret: false,
    roles: WORKER,
  },
  intSetting(
    'WORKER_HEARTBEAT_MAX_STALE_MS',
    'worker',
    'Age in milliseconds after which the container health check (scripts/worker-healthcheck.js) calls the heartbeat stale.',
    { min: 1, max: INT32_MAX, default: 35_000 },
    WORKER
  ),
  boolSetting('CHECK_REDIS', 'worker', 'Set to `false` to skip the Redis connection check of the container health check.', true, WORKER),
  stringVar(
    'WORKER_QUEUES',
    'worker',
    'Comma-separated queues this worker takes jobs from (`default`, `light`, `cpu`, `memory`, `gpu`). All queues when unset.',
    undefined,
    WORKER
  ),
  intSetting(
    'LIBREOFFICE_POOL_READINESS_TIMEOUT_MS',
    'worker',
    'Milliseconds the LibreOffice pool waits for a worker process to become ready (5000 to 40000).',
    { min: 5000, max: 40_000, default: 30_000 },
    WORKER
  ),
  boolSetting(
    'WATCHED_SOURCES_POLL_ENABLED',
    'worker',
    'Set to `false` to disable background polling of customer watched sources on workers. Defaults to `true` when Redis is configured.',
    true,
    WORKER
  ),
  intSetting(
    'WATCHED_SOURCES_POLL_TICK_MS',
    'worker',
    'Milliseconds between worker background polls for due watched sources (1000 to 86400000).',
    { min: 1_000, max: 86_400_000, default: 60_000 },
    WORKER
  ),

  // ---- limits -----------------------------------------------------------------------------------------
  intLimit('MAX_IN_MEMORY_BYTES', 'Largest stored object, in bytes, that may be read into memory instead of streamed.', Number.MAX_SAFE_INTEGER, 512 * BYTES_PER_MIB),
  intLimit('GRAPH_URL_IMPORT_MAX_BYTES', 'Largest body, in bytes, that an `import.url` graph node downloads.', Number.MAX_SAFE_INTEGER, 5 * BYTES_PER_GIB),
  intLimit('EASYCONVERT_MAX_INPUT_PIXELS', 'Largest declared canvas, in pixels, of a still-image input. A larger value is lowered to the built-in ceiling.', Number.MAX_SAFE_INTEGER, 100_000_000),
  computedIntLimit(
    'VIPS_CONCURRENCY',
    'Threads the image pipeline leases per operation. When unset, non-encode operations use 1 thread and AVIF encodes and OCR page preparations lease up to 8 threads (2 when MALLOC_ARENA_MAX is unset).',
    INT32_MAX,
    '1 outside an encode; up to 8 (2 when MALLOC_ARENA_MAX is unset) during an AVIF encode or OCR page preparation'
  ),
  intLimit('EASYCONVERT_PDF_TEXT_DEADLINE_MS', 'Milliseconds the PDF text extraction may run before it is stopped.', INT32_MAX, 60_000),
  intLimit(
    'EASYCONVERT_OCR_PAGE_BUDGET_MS',
    'Milliseconds of work the text recognition (OCR) of one page of a scanned PDF may cost. A document may take three page budgets plus one for each page it reads, so a long scan is never cut at a fixed time, and never more than 90 percent of the job\'s own deadline when it has one; a single page that takes eighteen page budgets (180 s at the default) is refused too. A document or page over its limit is refused with HTTP 413.',
    INT32_MAX,
    10_000
  ),
  intLimit(
    'EASYCONVERT_OCR_PAGE_CONCURRENCY',
    'Most pages of one scanned PDF that text recognition (OCR) prepares and recognizes at once, capped at the built-in per-document ceiling of 4 and the OCR worker pool size.',
    INT32_MAX,
    4
  ),
  computedIntLimit(
    'EASYCONVERT_OCR_ONNX_THREADS',
    'Upper bound on intra-op compute threads leased by each ONNX OCR helper process, capped at the built-in helper thread ceiling (6). Concurrent corpus pools set it so multiple job servers do not oversubscribe the host CPUs.',
    INT32_MAX,
    'floor(CPUs / helper count), capped at 6'
  ),
  computedIntLimit(
    'EASYCONVERT_OCR_LAYOUT_ONNX_THREADS',
    'Upper bound on intra-op compute threads leased by each ONNX layout helper process (`EASYCONVERT_OCR_LAYOUT_ONNX=auto`), capped at the built-in helper thread ceiling (6).',
    INT32_MAX,
    'floor(CPUs / helper count), capped at 6'
  ),
  computedIntLimit(
    'EASYCONVERT_PDF_PAGE_CONCURRENCY',
    'Upper bound on concurrent Poppler page-render processes per conversion request, capped at the built-in page render ceiling (8). Multi-worker corpus pools set it to floor(CPUs / workers) so sibling job servers do not oversubscribe CPU and RAM.',
    INT32_MAX,
    'min(available CPUs, 8)'
  ),
  intLimit('JOB_DEADLINE_BASE_MS_FREE', `${deadlineBase('free')} Must not exceed JOB_DEADLINE_MAX_MS_FREE.`, JOB_DEADLINE_CEILING_MS, 60_000),
  intLimit('JOB_DEADLINE_BASE_MS_PAID', `${deadlineBase('paid')} Must not exceed JOB_DEADLINE_MAX_MS_PAID.`, JOB_DEADLINE_CEILING_MS, 120_000),
  intLimit('JOB_DEADLINE_MAX_MS_FREE', deadlineMax('free'), JOB_DEADLINE_CEILING_MS, PLAN_PROCESSING_MINUTES.free * 60_000),
  intLimit('JOB_DEADLINE_MAX_MS_PAID', deadlineMax('paid'), JOB_DEADLINE_CEILING_MS, PLAN_PROCESSING_MINUTES.paid * 60_000),
  intLimit('JOB_DEADLINE_PER_MIB_MS', 'Milliseconds added to a job deadline for each started MiB of input.', INT32_MAX, 2_000),
  intLimit('JOB_DEADLINE_PER_MEDIA_SECOND_MS', 'Milliseconds added to a job deadline for each second of audio or video, when the length is known.', INT32_MAX, 3_000),
  intLimit(
    'SYNC_DEADLINE_MAX_MS',
    'Most wall-clock milliseconds a synchronous conversion request (`/api/convert`, `/api/v1/convert`, `/api/convert/batch`) may run, held below the job deadline of the tier. A request past it is stopped and answered with 504 and a pointer to the asynchronous API (`POST /api/v1/jobs`), which runs conversions up to the job deadline.',
    INT32_MAX,
    90_000
  ),
  intLimit('CONVERSION_CONCURRENCY_FREE', concurrencyNote('an anonymous or free-tier caller'), INT32_MAX, PLAN_CONCURRENCY.free),
  intLimit('CONVERSION_CONCURRENCY_PAID', concurrencyNote('a caller of a paid account'), INT32_MAX, PLAN_CONCURRENCY.paid),
  intLimit(
    'QUEUE_TENANT_ACTIVE_LIMIT',
    'Most jobs of one account that the `cpu`, `memory` and `gpu` queues run at once, counted across every worker. A job over it stays queued (the request was admitted by the concurrency limit above) and starts when one of the account\'s jobs ends, while other accounts\' jobs go first. The default queue and `light` have no cap. Set a high value (up to 1024) to turn the cap off, or raise it with the number of workers of a class.',
    1024,
    2
  ),
  computedIntLimit(
    'WORKER_TENANT_SLOT_LIMIT',
    'Most slots of one worker (`WORKER_CONCURRENCY`) that jobs of one account may hold at once, so a slot stays free for other accounts. A value at or above the concurrency turns it off.',
    1024,
    'WORKER_CONCURRENCY minus one (no limit for a worker with one slot)'
  ),
  intSetting(
    'JOB_STUCK_RECYCLE_MS',
    'worker',
    'Milliseconds a conversion that ignored its abort at the job deadline may stay unfinished before the worker drains and exits to be restarted (a processor that does not look at its signal cannot be stopped otherwise). The aborted conversion keeps its concurrency slot until it finishes.',
    { min: 1, max: INT32_MAX, default: 30_000 },
    WORKER
  ),
  intLimit(
    'EASYCONVERT_XLS_MAX_GRID_CELLS',
    'Most cells (rows x columns of the used range) of a legacy XLS sheet that an HTML, ODS or XLSX conversion expands to a grid in memory; a larger sheet is refused with HTTP 413. CSV, TSV and JSON are written row by row and are not limited by it.',
    Number.MAX_SAFE_INTEGER,
    4 * 1024 * 1024
  ),
  intLimit(
    'EASYCONVERT_XLS_MAX_PDF_TEXT_CELLS',
    'Most cells holding text of a legacy XLS sheet that the in-process PDF writer lays out as a table (about 3 KB of memory per cell); a sheet with more is refused with HTTP 413. Blank cells are not counted.',
    Number.MAX_SAFE_INTEGER,
    500_000
  ),
  intLimit(
    'EASYCONVERT_XLS_MAX_CELL_TEXT_CHARS',
    'Most characters the cells of a legacy XLS sheet may expand to for an HTML, ODS, XLSX or PDF conversion, shared strings counted once per cell that uses them; a sheet over it is refused with HTTP 413 (protects against one long shared string used by many cells).',
    Number.MAX_SAFE_INTEGER,
    64 * 1024 * 1024
  ),
  intLimit(
    'EASYCONVERT_XLSX_MAX_CELL_TEXT_CHARS',
    'Most characters the cells of an XLSX workbook may expand to, shared strings counted once per cell that uses them; a workbook over it is refused with HTTP 413 (protects against one long shared string used by many cells).',
    Number.MAX_SAFE_INTEGER,
    64 * 1024 * 1024
  ),
  intLimit(
    'EASYCONVERT_MAX_DOCUMENT_MEDIA_BYTES',
    'Most bytes of embedded media (pictures, video) one deck or document may decode to, each part counted once however many pictures use it; a document over it is refused with HTTP 413 (keeps the memory of a deck with large or repeated media within a job share).',
    Number.MAX_SAFE_INTEGER,
    1024 * 1024 * 1024
  ),
  intLimit(
    'ANONYMOUS_DAILY_LIMIT',
    'Conversions per day for an anonymous caller. In the OCI deployment it is the repository variable of the same name, which the deploy writes into the env file of the release; the pages and the 429 answers read it at request time.',
    INT32_MAX,
    ANONYMOUS_DAILY_CREDITS
  ),
  intLimit('ANONYMOUS_BURST_CAPACITY', 'Token bucket size (largest burst of requests) of one anonymous caller.', INT32_MAX, 10, WEB),
  intLimit('ANONYMOUS_BURST_REFILL_RATE', 'Requests per second that refill the token bucket of one anonymous caller.', INT32_MAX, 1, WEB),
  intLimit('ANONYMOUS_UNATTRIBUTED_BURST_CAPACITY', 'Token bucket size shared by every anonymous caller whose address cannot be trusted.', INT32_MAX, 600, WEB),
  intLimit('ANONYMOUS_UNATTRIBUTED_BURST_REFILL_RATE', 'Requests per second that refill the bucket shared by untrusted anonymous callers.', INT32_MAX, 100, WEB),

  // ---- tools ------------------------------------------------------------------------------------------
  toolPath('FFMPEG_PATH', 'Path of the ffmpeg executable; searched in the standard locations when unset.', BOTH),
  toolPath('FFPROBE_PATH', 'Path of the ffprobe executable.', BOTH),
  toolPath('FLUIDSYNTH_PATH', 'Path of the FluidSynth `fluidsynth` executable that renders MIDI files to WAV; searched in the standard locations when unset.', BOTH),
  toolResourcePath(
    'MIDI_SOUNDFONT_PATH',
    'Path of the General MIDI SoundFont (`.sf2` or `.sf3`) handed to FluidSynth; searched in the standard locations when unset.',
    BOTH
  ),
  absoluteToolPath('AVIFENC_PATH', 'Absolute path of the libavif `avifenc` executable that encodes AVIF; searched in the standard locations when unset. The image library encodes when the tool is not installed, is not an executable file or is older than libavif 1.0.0; a value that is not an absolute path is rejected at start-up.', BOTH),
  absoluteToolPath('CJPEGLI_PATH', 'Absolute path of the jpegli `cjpegli` executable that encodes JPEG; only `/usr/local/bin/cjpegli-pinned` (the build of `scripts/install-cjpegli.sh`) is searched when unset. The image library encodes when the tool is not installed or is not an executable file; a value that is not an absolute path is rejected at start-up.', BOTH),
  absoluteToolPath('MAGICK_PATH', 'Absolute path of the ImageMagick executable (`magick`, or `convert` of version 6) that decodes HEIC, HEIF, PSD, XCF, TGA, PCX, DDS, PNM and old-style JPEG TIFF pictures; searched in the standard locations when unset. Those conversions fail with HTTP 503 when the tool is not installed or is not an executable file; a value that is not an absolute path is rejected at start-up.', BOTH),
  absoluteToolPath('OPJ_DECOMPRESS_PATH', 'Absolute path of the OpenJPEG `opj_decompress` executable that decodes JPEG 2000 (JP2, J2K) pictures; searched in the standard locations when unset. Those conversions fail with HTTP 503 when the tool is not installed or is not an executable file; a value that is not an absolute path is rejected at start-up.', BOTH),
  absoluteToolPath('DJXL_PATH', 'Absolute path of the libjxl `djxl` executable that decodes JPEG XL (JXL) pictures; searched in the standard locations when unset. Those conversions fail with HTTP 503 when the tool is not installed or is not an executable file; a value that is not an absolute path is rejected at start-up.', BOTH),
  toolResourcePath(
    'MAGICK_POLICY_DIR',
    'Absolute path of the directory that holds the ImageMagick `policy.xml` every picture decode runs under (all coders and delegates denied except those the decoders use). Searched in `/etc/easyconvert/imagemagick` (the worker image) and `docker/imagemagick` (the repository) when unset; without a policy the conversions that need ImageMagick fail with HTTP 503.',
    BOTH
  ),
  toolPath('P7ZIP_PATH', 'Path of the 7-Zip executable (`7zz`, `7z` or `7za`).', BOTH),
  toolPath('P7Z_PATH', 'Alternative name of P7ZIP_PATH for the archive code paths; used when P7ZIP_PATH is not set.', BOTH),
  toolPath('ZIP_PATH', 'Path of the Info-ZIP `zip` executable.', BOTH),
  toolPath('UNRAR_PATH', 'Path of the `unrar` executable.', BOTH),
  toolPath('LBZIP2_PATH', 'Path of the `lbzip2` executable that compresses bzip2 streams of up to two blocks; searched in the standard locations when unset.', BOTH),
  toolPath('LIBDEFLATE_GZIP_PATH', 'Path of the `libdeflate-gzip` executable that compresses raw deflate streams; searched in the standard locations when unset.', BOTH),
  toolPath('XZ_PATH', 'Path of the `xz` executable that compresses and decompresses XZ streams; searched in the standard locations when unset.', BOTH),
  toolPath('SOFFICE_PATH', 'Path of the LibreOffice `soffice` executable.', BOTH),
  toolPath('PDFINFO_PATH', 'Path of the poppler `pdfinfo` executable.', BOTH),
  toolPath('PDFTOPPM_PATH', 'Path of the poppler `pdftoppm` executable.', BOTH),
  toolPath('PDFTOCAIRO_PATH', 'Path of the poppler `pdftocairo` executable.', BOTH),
  toolPath('PDFTOTEXT_PATH', 'Path of the poppler `pdftotext` executable.', BOTH),
  toolPath('PDFTOPS_PATH', 'Path of the poppler `pdftops` executable.', BOTH),
  toolPath('PS2PDF_PATH', 'Path of the Ghostscript `ps2pdf` executable.', BOTH),
  toolPath('GXPS_PATH', 'Path of the GhostXPS `gxps` executable that draws an XPS or OpenXPS document as a PDF; searched in the standard locations when unset. XPS to PDF and to page images cannot be converted without it (HTTP 503).', BOTH),
  toolPath('DDJVU_PATH', 'Path of the djvulibre `ddjvu` executable that draws a DjVu document as a PDF; searched in the standard locations when unset. DjVu to PDF and to page images cannot be converted without it (HTTP 503).', BOTH),
  toolPath('GS_PATH', 'Path of the Ghostscript `gs` executable that the PDF optimize operation runs.', BOTH),
  toolPath('OPENSSL_PATH', 'Path of the OpenSSL CLI executable (`openssl`) that `pdf.sign` runs under process sandboxing; searched in standard locations when unset.', BOTH),
  toolPath('DCRAW_EMU_PATH', 'Path of the LibRaw `dcraw_emu` executable.', BOTH),
  toolPath('DCRAW_EMU_HE_PATH', 'Path of the `dcraw_emu` of the pinned LibRaw snapshot (scripts/install-libraw-he.sh) that reads Nikon NEF files with High Efficiency or High Efficiency* compression; searched in the standard locations when unset. Without it such a file is refused with the words of the `dcraw_emu` of `DCRAW_EMU_PATH`; every other camera file never uses it.', BOTH),
  absoluteToolPath('EBOOK_CONVERT_PATH', 'Absolute path of the calibre `ebook-convert` executable that writes MOBI, AZW3, PDB, LRF and OEB books and converts CHM, LIT and TCR books to every e-book format, PDF, RTF and text; searched in the standard locations when unset. Those five formats cannot be written, and those three books cannot be read, without it (HTTP 503); a value that is not an absolute path is rejected at start-up.', BOTH),
  absoluteToolPath('PANDOC_PATH', 'Absolute path of the pandoc executable that writes LaTeX from Markdown, plain text and HTML and reStructuredText from Markdown; searched in the standard locations when unset. Those pairs cannot be converted without it (HTTP 503); a value that is not an absolute path is rejected at start-up.', BOTH),
  boolSetting(
    'CAPTURE_WEBSITE_ENABLED',
    'security',
    'Set to `false` to turn off the `capture.website` task, which draws a public web page as a PDF, a PNG or a JPEG with the browser of the worker image inside a relay-only network namespace and Landlock file confinement. On by default after Debian 13 Qt 6.8 CI container check 14 confirmation (docs/policy-decisions.md, entries 270, 436 and 443). Where it is off, a job that holds the task is refused with a 422 (`capture_unavailable`) and `GET /api/formats` says so. Set it on the web and worker processes alike.',
    true
  ),
  absoluteToolPath('CAPTURE_PYTHON_PATH', 'Absolute path of the Python 3 interpreter that runs the website capture driver (native/capture-website) with the PyQt6 WebEngine bindings that calibre brings; searched in the standard locations when unset. A website cannot be captured without it (HTTP 503); a value that is not an absolute path is rejected at start-up.', BOTH),
  absoluteToolPath('CAPTURE_DRIVER_PATH', 'Absolute path of the website capture driver script (native/capture-website/capture.py); `/usr/local/lib/easyconvert/capture-website.py` in the worker image, the file in `native/` in a checkout. A website cannot be captured without it (HTTP 503); a value that is not an absolute path is rejected at start-up.', BOTH),
  toolPath('DWG2DXF_PATH', 'Path of the LibreDWG `dwg2dxf` executable that reads a DWG drawing into a DXF; searched in the standard locations when unset. A DWG cannot be converted without it (HTTP 503).', BOTH),
  toolPath('DXF2DWG_PATH', 'Path of the LibreDWG `dxf2dwg` executable that writes a DXF drawing as a DWG; searched in the standard locations when unset. A DXF or DWG cannot be converted to DWG without it (HTTP 503).', BOTH),
  toolPath('CADKIT_PATH', 'Path of the cadkit executable that reads a DGN drawing into a DXF; searched in the standard locations when unset. A DGN cannot be converted without it (HTTP 503).', BOTH),
  toolPath('VTRACER_PATH', 'Path of the vtracer executable that traces PNG, JPEG, WebP, GIF, BMP and TIFF pictures to SVG; searched in the standard locations when unset. Those pictures cannot be converted to SVG without it (HTTP 503).', BOTH),
  toolPath('OXIPNG_PATH', 'Path of the pinned oxipng executable that optimises a PNG converted to PNG without loss (entry 232); searched in the standard locations when unset. Without it the PNG is written as the image library encodes it.', BOTH),
  toolPath('VTRACER_PIXELS_PATH', 'Path of the vtracer-pixels executable (scripts/vtracer-pixels), the vtracer front-end that reads the raw pixels the worker decoded; searched in the standard locations when unset. When it is found it traces those pictures instead of the vtracer executable; the SVG is the same.', BOTH),
  toolPath('QUANTIZR_PIXELS_PATH', 'Path of the quantizr-pixels executable (scripts/quantizr-pixels) that chooses the palette of an indexed PNG from the raw pixels the worker decoded (entry 253); searched in the standard locations when unset. Without it the image library chooses the palette.', BOTH),
  toolPath('CAD_CONVERT_PATH', 'Path of the `cad-convert` executable (native/cad-convert, linked to the Open CASCADE libraries) that reads and writes STEP and IGES; searched in the standard locations when unset. A STEP or IGES file cannot be converted without it (HTTP 503).', BOTH),
  toolPath('PID_INIT_PATH', 'Path of the `pid-init` executable (native/pid-init) that starts every sandboxed program in a PID namespace of its own, so that one run cannot see or signal another, and refuses them the /proc entries of the other runs (Landlock); searched in the standard locations when unset. Without it, or when the host does not allow a PID namespace, programs run in the user and network namespaces only.', BOTH),
  toolPath('QPDF_RUNNER_PATH', 'Path of the `qpdf-runner` executable (native/qpdf-runner) that runs the qpdf jobs of the PDF operations from a process that holds libqpdf already loaded; searched in the standard locations when unset. Without it, or when it cannot start a job, every job runs the `qpdf` program as before.', BOTH),
  toolResourcePath(
    'QPDF_RUNNER_LIB',
    'Path of the libqpdf shared library handed to `qpdf-runner` (`--lib`); the runner loads the system libqpdf when unset.',
    BOTH
  ),
  toolPath('TESSERACT_RUNNER_PATH', 'Path of the `tesseract-runner` executable (native/tesseract-runner) that runs native `libtesseract` OCR and OSD jobs in sandboxed persistent workers; searched in the standard locations when unset. Without it, or when it declines a job, OCR falls back to WebAssembly and the `tesseract` CLI.', BOTH),
  toolResourcePath(
    'TESSERACT_RUNNER_LIB',
    'Path of the `libtesseract` shared library handed to `tesseract-runner` (`--lib`); the runner loads the system `libtesseract` when unset.',
    BOTH
  ),
  toolPath('JBIG2_PATH', 'Path of the `jbig2` (`jbig2enc`) executable that losslessly compresses 1-bit bitonal images for PDF and PDF/A-2b/3b embedding; searched in the standard locations when unset. Without it, bitonal images keep CCITT G4 compression.', BOTH),
  toolPath('FONTFORGE_PATH', 'Path of the FontForge `fontforge` executable (fontforge-nox) that reads PostScript Type 1 fonts (PFA and PFB); searched in the standard locations when unset. A Type 1 font cannot be converted without it (HTTP 503).', BOTH),
  toolPath('RSVG_CONVERT_PATH', 'Path of the librsvg `rsvg-convert` executable that writes an SVG as a vector PDF.', BOTH),
  toolPath('TESSERACT_PATH', 'Path of the `tesseract` executable.', BOTH),
  toolResourcePath('TESSDATA_PREFIX', 'Directory of the Tesseract language data.', BOTH),
  toolResourcePath('EASYCONVERT_OCR_ONNX_DIR', 'Directory of the ONNX OCR models (`det.onnx`; `rec.onnx` and `dict.txt` for Korean, `rec-eng.onnx` and `dict-eng.txt` for English); `/opt/ocr-onnx` (the worker image) when unset. Installed by `scripts/install-onnx-ocr-models.sh`.', BOTH),
  toolResourcePath('EASYCONVERT_OCR_LAYOUT_ONNX_DIR', 'Directory of the optional ONNX layout model (`model.onnx`, `config.json`, `preprocessor_config.json` from `docling-project/docling-layout-heron-onnx`); `/opt/ocr-layout-onnx` when unset. Installed on demand by `scripts/install-onnx-layout-model.sh`.', BOTH),
  toolPath('VERAPDF_PATH', 'Path of the `verapdf` executable that validates PDF/A output.', BOTH),
  toolPath('QPDF_PATH', 'Path of the `qpdf` executable that encrypts PDF output.', BOTH),
  toolPath('FC_LIST_PATH', 'Path of the fontconfig `fc-list` executable.', BOTH),
  toolResourcePath('JAVA_HOME', 'Java installation handed to LibreOffice for PDF/A export.', BOTH),
  toolResourcePath(
    'ENGINE_VERSIONS_ROOT',
    'Optional directory holding versioned engine manifests or pinned tool shims for deployment inspection; unused when unset.',
    BOTH
  ),
] as const satisfies readonly VariableSpec[];

/** The schema as data, for the loader and the documentation generator. */
export const CONFIG_SCHEMA: readonly VariableSpec[] = [...SCHEMA_ENTRIES, ...BILLING_ENTRIES];

/**
 * Alternatives of which one must be set in production: the signing secret has three names, and the first one set
 * wins (storage-config.ts SIGNING_SECRET_VARIABLES).
 */
export const PRODUCTION_ANY_OF_GROUPS: readonly AnyOfGroup[] = [
  { names: ['STORAGE_SIGNING_SECRET', 'S3_SIGNING_SECRET', 'OCI_SIGNING_SECRET'], roles: BOTH, firstSetWins: true },
];

type SchemaEntry = (typeof SCHEMA_ENTRIES)[number] | (typeof BILLING_ENTRIES)[number];

export type ConfigName = SchemaEntry['name'];

type SchemaValue<E extends SchemaEntry> = KindValues[E['kind']['type']];

/**
 * The parsed configuration: one property per variable. A variable with a default always has a value; any other is
 * undefined when unset (and, for `developmentDefault`, in production).
 */
export type Config = {
  readonly [E in SchemaEntry as E['name']]: E extends { readonly default: string | number | boolean }
    ? SchemaValue<E>
    : SchemaValue<E> | undefined;
};
