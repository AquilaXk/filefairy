/**
 * Pure, runtime-agnostic environment parsing helpers shared by Edge/client-safe modules
 * (such as `plan-limits.ts`) and Node configuration modules (`config/index.ts`).
 *
 * Every parser is fail-closed: blank or unset values return the fallback, while any set
 * malformed value throws instead of silently returning `NaN` or falling back.
 */

export type EnvRecord = Readonly<Record<string, string | undefined>>;

const STRICT_INT_PATTERN = /^-?\d{1,16}$/;

export interface StrictIntEnvOptions {
  readonly min: number;
  readonly max?: number;
  readonly fallback: number;
}

/**
 * Parses an integer environment variable strictly within `[min, max]`.
 * Blank or unset values yield `fallback`; malformed values throw an `Error` naming the variable without echoing its value.
 */
export function parseStrictIntEnv(env: EnvRecord, name: string, options: StrictIntEnvOptions): number {
  const raw = env[name];
  if (raw === undefined) return options.fallback;
  const trimmed = raw.trim();
  if (trimmed === '') return options.fallback;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (!STRICT_INT_PATTERN.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${options.min} and ${max}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < options.min || value > max) {
    throw new Error(`${name} must be an integer between ${options.min} and ${max}.`);
  }
  return value;
}
