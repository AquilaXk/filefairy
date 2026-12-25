/**
 * Shared code-smell ESLint rule definitions used by `scripts/guard-code-smells.ts`
 * (strict ratchet against `.github/code-smell-baseline.json`) and `eslint.config.mjs`.
 *
 * Structural complexity and type-safety rules are ratcheted strictly as errors in `SMELL_RULES`.
 * Raw line-count rules (`max-lines` and `max-lines-per-function`) are intentionally omitted
 * (neither error nor warning).
 */

export const SMELL_RULES = {
  complexity: ['error', 30],
  'max-depth': ['error', 5],
  'max-params': ['error', 6],
  'no-nested-ternary': 'error',
  'no-console': 'error',
  '@typescript-eslint/no-explicit-any': 'error',
};

/** Code copied unmodified from another project (PROVENANCE.md next to it): the upstream's structure is not ours to ratchet. */
export const VENDORED_CODE_PATTERNS = ['src/**/vendor/**'];

/** Explicit non-server browser console sink (policy #141) exempt from `no-console`. */
export const CONSOLE_ALLOWED_PATTERNS = ['src/lib/browser-failure.ts'];

/**
 * Downgrades each smell rule severity from `'error'` to `'warn'` so `eslint.config.mjs` surfaces grandfathered
 * baseline smells in editors and `npm run lint` without failing on existing baseline entries (which `guard:code-smells`
 * ratchets strictly).
 */
export function asWarningRules(rules) {
  const mapped = {};
  for (const [ruleId, config] of Object.entries(rules)) {
    if (Array.isArray(config)) {
      mapped[ruleId] = ['warn', ...config.slice(1)];
    } else if (config === 'error') {
      mapped[ruleId] = 'warn';
    } else {
      mapped[ruleId] = config;
    }
  }
  return mapped;
}
