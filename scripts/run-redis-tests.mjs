#!/usr/bin/env node
/**
 * Runs all Redis-backed Vitest suites serially against the shared Redis database:
 * 1) One `vitest run --no-file-parallelism` invocation for all 52 full-file Redis suites
 *    (eliminating 51 Vitest cold starts while preserving strict file-level serial isolation).
 * 2) One `vitest run` invocation per `-t`-filtered Redis suite.
 *
 * `tests/redis-suites-registered.test.ts` imports `REDIS_TEST_SUITES` and
 * `FILTERED_REDIS_TEST_SUITES` from this file to enforce that every `REDIS_URL`-gated suite
 * under `tests/` is registered here.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REDIS_TEST_SUITES = [
  'tests/job-lifecycle-redis.test.ts',
  'tests/job-graph-redis-e2e.test.ts',
  'tests/byos-secret-sealing-redis.test.ts',
  'tests/job-failure-redis.test.ts',
  'tests/result-retention-redis.test.ts',
  'tests/graph-scheduler-corrupt-state.test.ts',
  'tests/redis-first-command-redis.test.ts',
  'tests/quota-accounting-redis.test.ts',
  'tests/credit-ledger-redis.test.ts',
  'tests/promo-credits-redis.test.ts',
  'tests/grant-event-credits.test.ts',
  'tests/queue-lists-redis.test.ts',
  'tests/queue-oldest-waiting-redis.test.ts',
  'tests/job-record-retention-redis.test.ts',
  'tests/erase-account.test.ts',
  'tests/auth-token-store-redis.test.ts',
  'tests/mail-budget-redis.test.ts',
  'tests/webhook-rotated-secret-jobs.test.ts',
  'tests/webhook-outbox-redis.test.ts',
  'tests/account-file-history-redis.test.ts',
  'tests/graph-user-index-redis.test.ts',
  'tests/graph-ended-node-jobs-redis.test.ts',
  'tests/graph-output-history-redis.test.ts',
  'tests/webhook-dlq-index-redis.test.ts',
  'tests/credentials-vault-index-redis.test.ts',
  'tests/user-job-list-redis.test.ts',
  'tests/retention-availability-batch-redis.test.ts',
  'tests/webhook-rotate-authorization.test.ts',
  'tests/webhook-secret-sealing.test.ts',
  'tests/erase-account-completeness.test.ts',
  'tests/credentials-vault-listing-redis.test.ts',
  'tests/webhook-dlq-page-fill-redis.test.ts',
  'tests/ended-jobs-scan-redis.test.ts',
  'tests/redis-query-paths-redis.test.ts',
  'tests/dead-letter-index-redis.test.ts',
  'tests/billing-subscription-store.test.ts',
  'tests/billing-erasure.test.ts',
  'tests/named-task-jobs.test.ts',
  'tests/adversarial-queue-storage-queries.test.ts',
  'tests/password-hash-iterations.test.ts',
  'tests/unverified-account-purge.test.ts',
  'tests/count-accounts.test.ts',
  'tests/leader-lock-renew.test.ts',
  'tests/credentials-vault-limit-redis.test.ts',
  'tests/sftp-host-key-store-redis.test.ts',
  'tests/tool-job-store-redis.test.ts',
  'tests/api-key-limit-redis.test.ts',
  'tests/queue-evalsha-redis.test.ts',
  'tests/daily-activity-redis.test.ts',
  'tests/wait-for-job-failure-fidelity.test.ts',
  'tests/watched-sources-api.test.ts',
  'tests/presets-store-redis.test.ts',
  'tests/part-admission-redis.test.ts',
  'tests/tenant-fair-queue-redis.test.ts',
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
