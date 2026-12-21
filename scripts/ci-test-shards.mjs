#!/usr/bin/env node
// Splits the sharded vitest files into shards of about equal duration.
//
// `vitest --shard=i/n` splits by file count and ignores recorded run time, so one shard can hold several slow files and
// set the wall time of the CI run. This planner packs files longest-first into the lightest shard. For test shards, it
// adds FILE_OVERHEAD_SECONDS (1.5 s) per file to cover Vitest startup cost and prevent 0 s files from piling onto one shard.
//
//   node scripts/ci-test-shards.mjs <index> <count>      prints the test files of shard <index> (1-based), one per line
//   node scripts/ci-test-shards.mjs --summary <count>    prints the planned load of every shard
//   node scripts/ci-test-shards.mjs --check              fails closed when unrecorded test files exceed MAX_UNRECORDED_SHARE
//   node scripts/ci-test-shards.mjs --update <report>... merges vitest JSON reports (--reporter=json) into the table
//
// Durations live in .github/ci/test-durations.json (seconds per file). A file without an entry is planned with the
// median duration, so a new test file is spread like an average one until the table is refreshed. Every shard of the
// `tests` job uploads its JSON report as the artifact `test-report-<shard>`; the table is refreshed from the reports of
// one main run:
//
//   gh run download <run id> --pattern 'test-report-*' --dir <dir>
//   node scripts/ci-test-shards.mjs --update <dir>/test-report-*/*.json
//
// An update also drops the entries of files the job no longer runs (deleted or moved out of the shards).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = 'tests';
const DURATIONS_FILE = path.join(ROOT, '.github', 'ci', 'test-durations.json');
const TEST_SUFFIX = '.test.ts';
/**
 * Files the sharded job does not run: the timing suites run nightly, the conformance gate has its own jobs, the
 * real-server storage tests run in the one job that starts the S3 test server (the `integration` job of ci.yml), and the
 * Parquet writer conformance runs in that job too, in strict mode, so a runtime without zstd in node:zlib (Node 22.15 or newer has it) fails the ZSTD rows.
 */
const EXCLUDED_SUFFIXES = ['.perf.test.ts'];
const EXCLUDED_FILES = new Set([
  'tests/registry-engine-conformance.test.ts',
  'tests/s3-minio-integration.test.ts',
  'tests/s3-object-client.test.ts',
  'tests/parquet-writer-conformance.test.ts',
]);
/** Upper bound on the shard count: a larger value is a typo, not a plan. */
export const MAX_SHARDS = 64;
/** Maximum share of sharded test files allowed to lack a recorded CI duration before failing closed. */
export const MAX_UNRECORDED_SHARE = 0.02;
/**
 * Fixed per-file Vitest worker overhead in seconds (transform, setup, import, and environment cost).
 * Measured from CI runner logs to stop 0 s files from piling onto one shard (docs/policy-decisions.md, entry 544).
 */
export const FILE_OVERHEAD_SECONDS = 1.5;
const MS_PER_SECOND = 1000;
const DURATION_DECIMALS = 10;
const FALLBACK_SECONDS = 1;
const LOAD_TIE_EPSILON = 1e-9;

export class ShardPlanError extends Error {}

/** The sharded files that have no entry in the table: each is planned at the median, whatever it really takes. */
export function unrecordedFiles(files, durations) {
  return files.filter((file) => !Object.hasOwn(durations, file));
}

/**
 * Verifies that unrecorded sharded test files stay within `maxShare` of `files.length`.
 * Throws `ShardPlanError` with an actionable refresh command when the duration table is stale.
 */
export function assertDurationTableCoverage(files, durations, maxShare = MAX_UNRECORDED_SHARE) {
  const missing = unrecordedFiles(files, durations);
  const limit = Math.floor(files.length * maxShare);
  if (missing.length > limit) {
    throw new ShardPlanError(
      `${missing.length} of ${files.length} sharded files have no recorded duration (limit ${limit}); ` +
        'download the test-report-* artifacts of a recent main run and run `node scripts/ci-test-shards.mjs --update <reports>`:\n' +
        missing.join('\n')
    );
  }
  return { missing, total: files.length, limit };
}

/** The table without the entries of files the sharded job does not run (deleted, renamed or moved out of the shards). */
export function dropUnshardedEntries(durations, files) {
  const sharded = new Set(files);
  return Object.fromEntries(Object.entries(durations).filter(([file]) => sharded.has(file)));
}

/** Test files the sharded job runs, as repository-relative POSIX paths, sorted. */
export function listShardedTests(root = ROOT) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(relative);
      else if (entry.name.endsWith(TEST_SUFFIX) && !EXCLUDED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        if (!EXCLUDED_FILES.has(relative)) found.push(relative);
      }
    }
  };
  walk(TESTS_DIR);
  return found.sort();
}

export function loadDurations(file = DURATIONS_FILE) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ShardPlanError(`${file} must hold an object of file -> seconds`);
  }
  for (const [name, seconds] of Object.entries(parsed)) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      throw new ShardPlanError(`${file}: the duration of ${name} must be a non-negative number`);
    }
  }
  return parsed;
}

function median(values) {
  if (values.length === 0) return FALLBACK_SECONDS;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function pickLightestShard(shards) {
  let minLoad = shards[0].load;
  for (let i = 1; i < shards.length; i += 1) {
    if (shards[i].load < minLoad) minLoad = shards[i].load;
  }
  const tieCeiling = minLoad + LOAD_TIE_EPSILON;
  let lightest = shards[0];
  let bestCount = Number.POSITIVE_INFINITY;
  for (const shard of shards) {
    if (shard.load <= tieCeiling && shard.files.length < bestCount) {
      lightest = shard;
      bestCount = shard.files.length;
    }
  }
  return lightest;
}

/**
 * Packs `files` into `count` shards: longest item first, always into the shard with the least load (breaking ties by
 * fewest items, then lowest index). `baseLoads` gives shard i work it carries whatever the items are (the conformance
 * gate's part 1 also runs the registry-wide checks), so the packing leaves room for it; a missing entry is 0.
 * `itemOverhead` adds a fixed per-item cost in seconds to every entry.
 */
export function planShards(files, durations, count, baseLoads = [], itemOverhead = 0) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SHARDS) {
    throw new ShardPlanError(`the shard count must be an integer from 1 to ${MAX_SHARDS}, got ${count}`);
  }
  if (!Array.isArray(baseLoads) || baseLoads.length > count || baseLoads.some((load) => typeof load !== 'number' || !Number.isFinite(load) || load < 0)) {
    throw new ShardPlanError(`the base loads must be at most ${count} non-negative numbers`);
  }
  if (typeof itemOverhead !== 'number' || !Number.isFinite(itemOverhead) || itemOverhead < 0) {
    throw new ShardPlanError(`the item overhead must be a non-negative finite number, got ${itemOverhead}`);
  }
  const fallback = median(files.filter((file) => Object.hasOwn(durations, file)).map((file) => durations[file]));
  const weighted = files.map((file) => ({
    file,
    seconds: (Object.hasOwn(durations, file) ? durations[file] : fallback) + itemOverhead,
  }));
  weighted.sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const shards = Array.from({ length: count }, (_, index) => ({ load: baseLoads[index] ?? 0, files: [] }));
  for (const item of weighted) {
    const lightest = pickLightestShard(shards);
    lightest.load += item.seconds;
    lightest.files.push(item.file);
  }
  for (const shard of shards) shard.files.sort();
  return shards;
}

/**
 * Packs sharded Vitest files into `count` shards with `fileOverhead` seconds per file.
 * Budgets per-file startup cost and stops 0 s files from piling onto one shard (docs/policy-decisions.md, entry 544).
 */
export function planTestShards(files, durations, count, fileOverhead = FILE_OVERHEAD_SECONDS) {
  return planShards(files, durations, count, [], fileOverhead);
}

/**
 * The file of `testFiles` that the absolute path `reported` names, or undefined. A report written on the CI runner holds
 * the runner's checkout path, not this one, so a file is recognised by its repository-relative path at the end.
 */
function reportedTestFile(reported, testFiles) {
  const posix = reported.split(path.sep).join('/');
  return testFiles.find((file) => posix === file || posix.endsWith(`/${file}`));
}

/**
 * Merges the per-file wall time of vitest JSON reports into the duration table, for the files of `testFiles`. Throws when
 * no report names one of them, since an update that matched nothing would leave the table silently unchanged.
 */
export function mergeReports(durations, reports, testFiles) {
  const merged = { ...durations };
  let matched = 0;
  for (const report of reports) {
    for (const result of report.testResults ?? []) {
      const file = typeof result.name === 'string' ? reportedTestFile(result.name, testFiles) : undefined;
      if (file === undefined || typeof result.startTime !== 'number' || typeof result.endTime !== 'number') continue;
      const seconds = Math.round(((result.endTime - result.startTime) / MS_PER_SECOND) * DURATION_DECIMALS) / DURATION_DECIMALS;
      merged[file] = Math.max(0, seconds);
      matched += 1;
    }
  }
  if (matched === 0) throw new ShardPlanError(`no report names one of the ${testFiles.length} sharded test files`);
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function main(argv) {
  const [first, ...rest] = argv;
  if (first === '--update') {
    if (rest.length === 0) throw new ShardPlanError('--update needs at least one vitest JSON report');
    const reports = rest.map((file) => JSON.parse(readFileSync(file, 'utf8')));
    const files = listShardedTests();
    const merged = dropUnshardedEntries(mergeReports(loadDurations(), reports, files), files);
    writeFileSync(DURATIONS_FILE, `${JSON.stringify(merged, null, 2)}\n`);
    return;
  }
  const files = listShardedTests();
  const durations = loadDurations();
  if (first === '--check') {
    if (rest.length !== 0) {
      throw new ShardPlanError(`usage: ci-test-shards.mjs --check, got ${argv.join(' ')}`);
    }
    const { missing, total, limit } = assertDurationTableCoverage(files, durations);
    console.log(`test-durations ok: ${missing.length}/${total} sharded files unrecorded (limit ${limit})`);
    return;
  }
  if (first === '--summary') {
    if (rest.length !== 1) {
      throw new ShardPlanError(`usage: ci-test-shards.mjs --summary <count>, got ${argv.join(' ')}`);
    }
    const shards = planTestShards(files, durations, Number(rest[0]));
    shards.forEach((shard, index) => console.log(`shard ${index + 1}: ${shard.files.length} files, ${shard.load.toFixed(1)} s`));
    console.log(`${unrecordedFiles(files, durations).length} of ${files.length} files have no recorded duration`);
    return;
  }
  const impacted = rest.length === 2 && rest[1] === '--impacted';
  const index = Number(first);
  const count = Number(rest[0]);
  if ((!impacted && rest.length !== 1) || !Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count) {
    throw new ShardPlanError(`usage: ci-test-shards.mjs <index> <count>, got ${argv.join(' ')}`);
  }
  let targetFiles = files;
  if (impacted) {
    const { loadPathsFilterConfig, selectImpactedTests } = await import('./ci-paths-filter.mjs');
    const changedPaths = readFileSync(0, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (changedPaths.length === 0) {
      throw new ShardPlanError('impacted mode requires at least one changed path on stdin');
    }
    const selection = selectImpactedTests(changedPaths, loadPathsFilterConfig(), {
      shardedTests: files,
      durations,
    });
    if (selection.testFiles.length === 0) {
      throw new ShardPlanError(`impacted selection returned no test files (${selection.reason})`);
    }
    if (selection.scope === 'full' && count < selection.shardCount) {
      throw new ShardPlanError(
        `impacted selection promoted to full (${selection.reason}) requiring ${selection.shardCount} shards, got ${count}`
      );
    }
    targetFiles = selection.testFiles;
  }
  const shardFiles = planTestShards(targetFiles, durations, count)[index - 1].files;
  if (shardFiles.length === 0) {
    throw new ShardPlanError(`shard ${index}/${count} has no test files to run`);
  }
  console.log(shardFiles.join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
