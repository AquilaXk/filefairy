import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  // tsconfig sets jsx to preserve for Next.js; vite 8 (oxc) needs an explicit runtime to compile TSX in tests.
  oxc: { jsx: { runtime: 'automatic' } },
  resolve: {
    alias: [
      { find: /^@\/lib\/conversions$/, replacement: path.resolve(__dirname, './src/lib/conversions/index.ts') },
      { find: /^filefairy-archive$/, replacement: path.resolve(__dirname, './packages/filefairy-archive/src/index.ts') },
      { find: /^filefairy-format-signatures$/, replacement: path.resolve(__dirname, './packages/filefairy-format-signatures/src/index.ts') },
      { find: /^filefairy-internal$/, replacement: path.resolve(__dirname, './packages/internal/src/index.ts') },
      { find: /^filefairy-mcp$/, replacement: path.resolve(__dirname, './packages/filefairy-mcp/src/index.ts') },
      { find: /^filefairy-subtitles$/, replacement: path.resolve(__dirname, './packages/filefairy-subtitles/src/index.ts') },
      { find: '@', replacement: path.resolve(__dirname, './src') },
    ],
    extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'],
  },
  test: {
    environment: 'node',
    env: {
      // Test-harness defaults: honor explicit caller env overrides instead of clobbering them.
      ANONYMOUS_DAILY_LIMIT: process.env.ANONYMOUS_DAILY_LIMIT ?? '10000',
      ANONYMOUS_BURST_CAPACITY: process.env.ANONYMOUS_BURST_CAPACITY ?? '10000',
      ANONYMOUS_BURST_REFILL_RATE: process.env.ANONYMOUS_BURST_REFILL_RATE ?? '10000',
      OCI_NAMESPACE: process.env.OCI_NAMESPACE ?? 'axvym6vk8g7i',
      STORAGE_SIGNING_SECRET: process.env.STORAGE_SIGNING_SECRET ?? 'test-secure-storage-signing-secret',
      S3_SIGNING_SECRET: process.env.S3_SIGNING_SECRET ?? 'test-secure-s3-signing-secret',
      // The tests that count or record the programs a PDF operation starts see the qpdf program; tests/qpdf-runner*.test.ts turn the runner on.
      QPDF_RUNNER: process.env.QPDF_RUNNER ?? 'off',
    },
    setupFiles: ['tests/helpers/isolated-retention-ledger.ts'],
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/.worktrees/**', 'ab-base/**'],
    coverage: {
      provider: 'v8',
      enabled: false,
      include: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.d.ts', 'src/**/vendor/**', 'packages/*/src/**/*.d.ts'],
      reporter: ['json', 'lcovonly', 'text-summary'],
      reportsDirectory: './coverage',
    },
  },
});
