/**
 * Shared code-smell ESLint rule definitions used by both `eslint.config.mjs` (IDE / `npm run lint` visibility)
 * and `scripts/guard-code-smells.ts` (strict ratchet against `.github/code-smell-baseline.json`).
 */

export const SMELL_RULES = {
  complexity: ['error', 30],
  'max-depth': ['error', 5],
  'max-lines-per-function': ['error', { max: 250, skipBlankLines: true, skipComments: true }],
  'max-params': ['error', 6],
  'no-nested-ternary': 'error',
  '@typescript-eslint/no-explicit-any': 'error',
  'max-lines': ['error', { max: 1500 }],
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
