import path from 'node:path';

/**
 * Module aliases of the Vitest configurations: the repository's own Vitest config and the overlay config the mutation
 * runner builds for each target. One list keeps a workspace package alias added to one from missing in the other, where
 * tests that import the app graph fail at baseline before any mutant runs.
 */
export interface VitestAliasSpec {
  /** Literal module name, or the regular-expression source when `regex` is true. */
  readonly pattern: string;
  readonly regex: boolean;
  /** Repository-relative replacement module or directory. */
  readonly target: string;
}

export const VITEST_ALIASES: readonly VitestAliasSpec[] = [
  { pattern: '^@/lib/conversions$', regex: true, target: 'src/lib/conversions/index.ts' },
  { pattern: '^filefairy-archive$', regex: true, target: 'packages/filefairy-archive/src/index.ts' },
  { pattern: '^filefairy-format-signatures$', regex: true, target: 'packages/filefairy-format-signatures/src/index.ts' },
  { pattern: '^filefairy-internal$', regex: true, target: 'packages/internal/src/index.ts' },
  { pattern: '^filefairy-mcp$', regex: true, target: 'packages/filefairy-mcp/src/index.ts' },
  { pattern: '^filefairy-subtitles$', regex: true, target: 'packages/filefairy-subtitles/src/index.ts' },
  { pattern: '@', regex: false, target: 'src' },
];

export interface ResolvedVitestAlias {
  find: string | RegExp;
  replacement: string;
}

export function resolveVitestAliases(rootDir: string): ResolvedVitestAlias[] {
  return VITEST_ALIASES.map(({ pattern, regex, target }) => ({
    find: regex ? new RegExp(pattern) : pattern,
    replacement: path.resolve(rootDir, target),
  }));
}
