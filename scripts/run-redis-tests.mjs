#!/usr/bin/env node
/**
 * Runs all Redis-backed Vitest suites serially against the shared Redis database:
 * 1) One `vitest run --no-file-parallelism` invocation for all auto-discovered full-file Redis suites
 *    (eliminating redundant Vitest cold starts while preserving strict file-level serial isolation).
 * 2) One `vitest run` invocation per `-t`-filtered Redis suite.
 *
 * Full-file Redis suites are discovered automatically from `tests/**\/*.test.ts` (matching either
 * `*-redis.test.ts` / `*.redis.test.ts` naming or `REDIS_URL`-gated describe/it blocks) plus the small
 * set of dual-mode suites that also exercise Redis when `REDIS_URL` is configured.
 * `tests/redis-suites-registered.test.ts` imports `REDIS_TEST_SUITES` and
 * `FILTERED_REDIS_TEST_SUITES` from this file to enforce coverage.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');

const GATE_FIXTURE_FILES = new Set([
  'tests/redis-suites-registered.test.ts',
  'tests/guard-anti-cheat-rules.test.ts',
]);

/** Dual-mode suites that run without a `REDIS_URL` skip gate but also execute Redis paths when `REDIS_URL` is set. */
const DUAL_MODE_REDIS_SUITES = [
  'tests/billing-erasure.test.ts',
  'tests/billing-subscription-store.test.ts',
  'tests/count-accounts.test.ts',
  'tests/leader-lock-renew.test.ts',
  'tests/named-task-jobs.test.ts',
  'tests/unverified-account-purge.test.ts',
];

export const FILTERED_REDIS_TEST_SUITES = [
  {
    file: 'tests/phase-1-queue-sandbox-lifecycle.test.ts',
    pattern: 'pops waiting jobs|schedules delayed jobs|records and lists dead letters',
  },
  {
    file: 'tests/queue-engine-hardening.test.ts',
    pattern: '2\\. Real Redis Priority ZSET',
  },
];

const FILTERED_SUITE_FILES = new Set(FILTERED_REDIS_TEST_SUITES.map((entry) => entry.file));
const REDIS_SUITE_NAME_RE = /(?:^|\/)[^/]+[-.]redis\.test\.ts$/;
const REDIS_URL_REF = String.raw`(?:process\.env\.)?REDIS_URL`;
const DIRECT_REDIS_GATE = new RegExp(
  [
    String.raw`\bskipIf\(\s*!\s*(?:${REDIS_URL_REF}|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*\)`,
    String.raw`\brunIf\(\s*(?:(?:!!\s*)?${REDIS_URL_REF}|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*\)`,
  ].join('|')
);
const POSITIVE_ALIAS_DECL = new RegExp(
  String.raw`\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:(?:!!\s*)?process\.env\.REDIS_URL|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*;`,
  'g'
);
const NEGATED_ALIAS_DECL = new RegExp(
  String.raw`\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*!\s*(?:${REDIS_URL_REF}|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*;`,
  'g'
);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasRedisModeGate(source) {
  if (DIRECT_REDIS_GATE.test(source)) return true;
  for (const match of source.matchAll(POSITIVE_ALIAS_DECL)) {
    const id = escapeRegex(match[1]);
    const positiveGate = new RegExp(
      String.raw`\bskipIf\(\s*!\s*(?:${id}|Boolean\(\s*${id}\s*\))\s*\)|\brunIf\(\s*(?:(?:!!\s*)?${id}|Boolean\(\s*${id}\s*\))\s*\)`
    );
    if (positiveGate.test(source)) return true;
  }
  for (const match of source.matchAll(NEGATED_ALIAS_DECL)) {
    const id = escapeRegex(match[1]);
    const negatedGate = new RegExp(String.raw`\bskipIf\(\s*${id}\s*\)|\brunIf\(\s*!\s*${id}\s*\)`);
    if (negatedGate.test(source)) return true;
  }
  return false;
}

/** Auto-discovers all full-file Redis test suites under `testsDir`. */
export function discoverRedisTestSuites(testsDir = TESTS_DIR, repoRoot = REPO_ROOT) {
  const discovered = new Set();
  for (const rel of DUAL_MODE_REDIS_SUITES) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      discovered.add(rel);
    }
  }
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.test.ts')) continue;
      const relative = path.relative(repoRoot, full).split(path.sep).join('/');
      if (GATE_FIXTURE_FILES.has(relative) || FILTERED_SUITE_FILES.has(relative)) continue;
      if (REDIS_SUITE_NAME_RE.test(relative) || hasRedisModeGate(fs.readFileSync(full, 'utf8'))) {
        discovered.add(relative);
      }
    }
  };
  if (fs.existsSync(testsDir)) walk(testsDir);
  return [...discovered].sort();
}

export const REDIS_TEST_SUITES = discoverRedisTestSuites();

export const ALL_REGISTERED_REDIS_SUITES = [
  ...REDIS_TEST_SUITES,
  ...FILTERED_REDIS_TEST_SUITES.map((entry) => entry.file),
];

function runVitest(args) {
  const vitestBin = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
  );
  const result = spawnSync(vitestBin, ['run', ...args], {
    stdio: 'inherit',
    env: { ...process.env, EASYCONVERT_REDIS_SUITE_FLUSH: '1' },
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const extraArgs = process.argv.slice(2);
  runVitest(['--no-file-parallelism', ...extraArgs, ...REDIS_TEST_SUITES]);
  for (const suite of FILTERED_REDIS_TEST_SUITES) {
    runVitest(['--no-file-parallelism', ...extraArgs, suite.file, '-t', suite.pattern]);
  }
}
