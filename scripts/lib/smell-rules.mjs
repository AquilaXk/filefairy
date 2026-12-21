/**
 * Shared code-smell ESLint rule definitions used by `scripts/guard-code-smells.ts`
 * (strict ratchet against `.github/code-smell-baseline.json`) and `eslint.config.mjs`.
 *
 * Structural complexity and type-safety rules are ratcheted strictly as errors in `SMELL_RULES`.
 * File-level `max-lines` is intentionally omitted (neither error nor warning).
 * `max-lines-per-function` stays in `ADVISORY_SMELL_RULES` as a non-blocking warning only so
 * long functions remain visible in ESLint and `guard:code-smells` without blocking CI or
 * churning `.github/code-smell-baseline.json`.
 */

export const SMELL_RULES = {
  complexity: ['error', 30],
  'max-depth': ['error', 5],
  'max-params': ['error', 6],
  'no-nested-ternary': 'error',
  '@typescript-eslint/no-explicit-any': 'error',
};

export const ADVISORY_SMELL_RULES = {
  'max-lines-per-function': ['warn', { max: 250, skipBlankLines: true, skipComments: true }],
};

/** Code copied unmodified from another project (PROVENANCE.md next to it): the upstream's structure is not ours to ratchet. */
export const VENDORED_CODE_PATTERNS = ['src/**/vendor/**'];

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
