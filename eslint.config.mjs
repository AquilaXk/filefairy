import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FlatCompat } from '@eslint/eslintrc';
import tsPlugin from '@typescript-eslint/eslint-plugin';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
  {
    ignores: ['.next/**', 'ab-base/**'],
  },
  ...compat.extends('next/core-web-vitals'),
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/**/vendor/**'],
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      complexity: ['warn', 30],
      'max-depth': ['warn', 5],
      'max-lines-per-function': ['warn', { max: 250, skipBlankLines: true, skipComments: true }],
      'max-params': ['warn', 6],
      'no-nested-ternary': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      'max-lines': ['warn', { max: 1500 }],
    },
  },
];

export default eslintConfig;
