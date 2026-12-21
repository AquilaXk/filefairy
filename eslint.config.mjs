import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FlatCompat } from '@eslint/eslintrc';
import {
  ADVISORY_SMELL_RULES,
  asWarningRules,
  SMELL_RULES,
  VENDORED_CODE_PATTERNS,
} from './scripts/lib/smell-rules.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const includeSmellWarnings = process.env.ESLINT_INCLUDE_SMELL_WARNINGS === '1';

const eslintConfig = [
  {
    ignores: ['.next/**', 'ab-base/**', '.worktrees/**', 'dist/**', 'sdk/**', 'docs-site/**'],
  },
  ...compat.extends('next/core-web-vitals'),
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: VENDORED_CODE_PATTERNS,
    rules: {
      ...(includeSmellWarnings
        ? asWarningRules(
            Object.fromEntries(Object.entries(SMELL_RULES).filter(([ruleId]) => !ruleId.startsWith('@typescript-eslint/')))
          )
        : {}),
      ...ADVISORY_SMELL_RULES,
    },
  },
];

export default eslintConfig;
