import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-conversion binary paths selected for an engine version (imported by the native tool resolvers). */
const overrides = new AsyncLocalStorage<Readonly<Record<string, string>>>();

/** The binary path selected for `envVarName` in this conversion, or undefined when none was selected. */
export function activeBinaryOverride(envVarName: string): string | undefined {
  return overrides.getStore()?.[envVarName];
}

/** Runs `operation` with the given environment-variable path overrides visible to the resolvers of its async context. */
export function withBinaryOverrides<T>(paths: Readonly<Record<string, string>> | undefined, operation: () => T): T {
  if (paths === undefined || Object.keys(paths).length === 0) return operation();
  return overrides.run(paths, operation);
}
