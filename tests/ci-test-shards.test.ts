import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FILE_OVERHEAD_SECONDS,
  MAX_SHARDS,
  MAX_UNRECORDED_SHARE,
  ShardPlanError,
  assertDurationTableCoverage,
  dropUnshardedEntries,
  listShardedTests,
  loadDurations,
  mergeReports,
  planShards,
  planTestShards,
  unrecordedFiles,
} from '../scripts/ci-test-shards.mjs';

/**
 * The shard planner decides which CI job runs which test file, so a file it drops is a file CI never runs. Its
 * output is checked against the file system and against the longest-processing-time bound of list scheduling
 * (Graham 1969): the heaviest shard is at most the mean plus the largest item, which holds for any correct packing
 * that always fills the lightest shard.
 */

const ROOT = path.resolve(__dirname, '..');
const PLANNER = path.join(ROOT, 'scripts', 'ci-test-shards.mjs');
const CI_SHARDS = 8;
const FILES = listShardedTests();
const DURATIONS: Record<string, number> = loadDurations();
const ci = readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8');
/** The files that read the S3 test server: they run in the one job that starts it, not in a shard. */
const S3_SERVER_FILES = ['tests/s3-minio-integration.test.ts', 'tests/s3-object-client.test.ts'];
/** The Parquet writer conformance runs in strict mode in the integration job, not in a shard. */
const STRICT_MODE_FILES = ['tests/parquet-writer-conformance.test.ts'];

const load = (shard: { load: number }): number => shard.load;

describe('which files the sharded job runs', () => {
  it('lists the test files of tests/ without the timing suites, the conformance gate and the S3 server tests', () => {
    expect(FILES.length).toBeGreaterThan(400);
    expect(FILES.every((file) => file.startsWith('tests/') && file.endsWith('.test.ts'))).toBe(true);
    expect(FILES.filter((file) => file.endsWith('.perf.test.ts'))).toEqual([]);
    expect(FILES).not.toContain('tests/registry-engine-conformance.test.ts');
    for (const file of [...S3_SERVER_FILES, ...STRICT_MODE_FILES]) expect(FILES, file).not.toContain(file);
    expect(FILES).toContain('tests/ci-test-shards.test.ts');
    expect([...FILES].sort()).toEqual(FILES);
  });

  it('matches what vitest would collect, minus the exclusions', () => {
    const collected = spawnSync('npx', ['--no-install', 'vitest', 'list', '--filesOnly'], { cwd: ROOT, encoding: 'utf-8' });
    expect(collected.status, collected.stderr).toBe(0);
    const all = collected.stdout
      .split('\n')
      .map((line) => path.relative(ROOT, line.trim()).split(path.sep).join('/'))
      .filter((file) => file.endsWith('.test.ts'));
    const excluded = new Set(['tests/registry-engine-conformance.test.ts', ...S3_SERVER_FILES, ...STRICT_MODE_FILES]);
    const expected = all.filter((file) => !file.endsWith('.perf.test.ts') && !excluded.has(file)).sort();
    expect(FILES).toEqual(expected);
  }, 120_000);
});

describe.each([1, 2, 3, 4, 5, 6, 7, 8, 12])('a plan of %i shards', (count) => {
  const shards = planTestShards(FILES, DURATIONS, count);

  it('runs every file exactly once', () => {
    expect(shards).toHaveLength(count);
    const planned = shards.flatMap((shard) => shard.files).sort();
    expect(planned).toEqual(FILES);
  });

  it('keeps the heaviest shard within the list-scheduling bound of the mean', () => {
    const weightOf = (file: string): number => (DURATIONS[file] ?? 0) + FILE_OVERHEAD_SECONDS;
    const total = shards.map(load).reduce((sum, value) => sum + value, 0);
    const largest = Math.max(...FILES.map(weightOf));
    const bound = total / count + largest * (1 - 1 / count);
    expect(Math.max(...shards.map(load))).toBeLessThanOrEqual(bound + 1e-6);
  });

  it('is the same plan every time', () => {
    expect(planTestShards(FILES, DURATIONS, count)).toEqual(shards);
  });
});

describe('the plan of the CI shards', () => {
  const shards = planTestShards(FILES, DURATIONS, CI_SHARDS);

  it('uses the shard count of the tests job', () => {
    expect(ci).toMatch(/shard: \$\{\{ fromJSON\(needs\.changes\.outputs\.test_shards\) \}\}/);
    expect(shards).toHaveLength(CI_SHARDS);
  });

  it('keeps every shard within 5% of the mean planned duration and raw test duration', () => {
    const mean = shards.map(load).reduce((sum, value) => sum + value, 0) / CI_SHARDS;
    for (const shard of shards) expect(Math.abs(shard.load - mean) / mean).toBeLessThan(0.05);

    const rawLoads = shards.map((shard) => shard.files.reduce((sum, file) => sum + (DURATIONS[file] ?? 0), 0));
    const meanRaw = rawLoads.reduce((sum, value) => sum + value, 0) / CI_SHARDS;
    for (const raw of rawLoads) expect(Math.abs(raw - meanRaw) / meanRaw).toBeLessThan(0.05);
  });

  it('keeps every shard within 5% of the mean file count so 0 s files cannot pile onto one shard', () => {
    const meanFiles = FILES.length / CI_SHARDS;
    for (const shard of shards) expect(Math.abs(shard.files.length - meanFiles) / meanFiles).toBeLessThan(0.05);
  });

  it('keeps the heaviest single file below half of a shard, so no file sets the wall time alone', () => {
    const mean = shards.map(load).reduce((sum, value) => sum + value, 0) / CI_SHARDS;
    expect(Math.max(...Object.values(DURATIONS)) + FILE_OVERHEAD_SECONDS).toBeLessThan(mean / 2);
  });
});

describe('per-file overhead and tie-breaking', () => {
  it('spreads 0 s files evenly even when one shard starts slightly lighter than the others', () => {
    const seed = {
      'tests/s1.test.ts': 10.0,
      'tests/s2.test.ts': 10.0,
      'tests/s3.test.ts': 10.0,
      'tests/s4.test.ts': 9.9,
      'tests/s5.test.ts': 10.0,
      'tests/s6.test.ts': 10.0,
    };
    const zeroFiles = Array.from({ length: 354 }, (_, i) => `tests/zero-${String(i).padStart(3, '0')}.test.ts`);
    const durations: Record<string, number> = { ...seed, ...Object.fromEntries(zeroFiles.map((file) => [file, 0])) };
    const shards = planTestShards([...Object.keys(seed), ...zeroFiles], durations, 6);
    const counts = shards.map((shard) => shard.files.length);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(360);
  });

  it('budgets per-file Vitest overhead when packing one heavy file against many 0 s files', () => {
    const zeroFiles = Array.from({ length: 200 }, (_, i) => `tests/fast-${String(i).padStart(3, '0')}.test.ts`);
    const durations: Record<string, number> = {
      'tests/heavy.test.ts': 200,
      ...Object.fromEntries(zeroFiles.map((file) => [file, 0])),
    };
    const shards = planTestShards(['tests/heavy.test.ts', ...zeroFiles], durations, 2);
    const loads = shards.map(load).sort((a, b) => a - b);
    expect(loads[1] - loads[0]).toBeLessThanOrEqual(FILE_OVERHEAD_SECONDS + 1e-6);
    expect(loads[0] + loads[1]).toBeCloseTo(200 + 201 * FILE_OVERHEAD_SECONDS, 6);
  });

  it('breaks equal-load ties by fewest assigned items even with zero overhead and IEEE 754 drift', () => {
    const durations: Record<string, number> = {
      'tests/a.test.ts': 0.3,
      'tests/b.test.ts': 0.2,
      'tests/c.test.ts': 0.1,
      ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`tests/z-${String(i).padStart(2, '0')}.test.ts`, 0])),
    };
    const shards = planShards(Object.keys(durations), durations, 2, [], 0);
    // Shard 1 gets 0.3 (1 file); shard 2 gets 0.2 + 0.1 = 0.30000000000000004 (2 files); the 12 zero-second files balance counts.
    expect(shards.map((shard) => shard.files.length).sort((a, b) => a - b)).toEqual([7, 8]);
  });

  it('bounds tie-breaking to the true minimum load instead of chaining epsilon drift across shards', () => {
    // Before 'probe' (0.5 s), shards hold loads [9, 9+0.8e-9, 9+1.6e-9, 9+2.4e-9] with [3, 2, 1, 0] items.
    // Only shards 1 and 2 sit within 1e-9 s of the true minimum load (9), so shard 2 must win over shard 4.
    const shards = planShards(
      ['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'probe'],
      { x1: 5, x2: 4, x3: 3, x4: 2, x5: 1, x6: 1, probe: 0.5 },
      4,
      [0, 4 + 0.8e-9, 7 + 1.6e-9, 9 + 2.4e-9],
      0
    );
    expect(shards[1].files).toContain('probe');
    expect(shards[3].files).toEqual([]);
  });

  it('ignores inherited Object.prototype keys when checking recorded durations', () => {
    expect(unrecordedFiles(['toString', 'tests/a.test.ts'], { 'tests/a.test.ts': 1 })).toEqual(['toString']);
    const shards = planShards(['toString', 'tests/a.test.ts'], { 'tests/a.test.ts': 1 }, 2, [], FILE_OVERHEAD_SECONDS);
    expect(shards.map(load)).toEqual([1 + FILE_OVERHEAD_SECONDS, 1 + FILE_OVERHEAD_SECONDS]);
  });

  it('returns empty zero-load shards when given no files', () => {
    expect(planTestShards([], {}, 3)).toEqual([
      { load: 0, files: [] },
      { load: 0, files: [] },
      { load: 0, files: [] },
    ]);
  });
});

describe('files without a recorded duration', () => {
  it('are planned with the median of the recorded ones, and still run exactly once', () => {
    const known = { 'tests/a.test.ts': 10, 'tests/b.test.ts': 30, 'tests/c.test.ts': 20 };
    const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/new.test.ts'];
    const shards = planShards(files, known, 2);
    // The new file weighs 20, the median of 10, 20 and 30; packing the longest first gives 30 + 10 | 20 + 20.
    expect(shards.map((shard) => shard.load).sort((a, b) => a - b)).toEqual([40, 40]);
    expect(shards.flatMap((shard) => shard.files).sort()).toEqual([...files].sort());
  });

  it('weigh one second each when nothing is recorded at all', () => {
    const shards = planShards(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'], {}, 3);
    expect(shards.map((shard) => shard.load)).toEqual([1, 1, 1]);
  });
});

describe('how complete the duration table is', () => {
  it('lists the files that have no entry', () => {
    expect(unrecordedFiles(['tests/a.test.ts', 'tests/b.test.ts'], { 'tests/a.test.ts': 3 })).toEqual(['tests/b.test.ts']);
  });

  it('covers nearly every sharded file, so that the median stands for few of them', () => {
    const missing = unrecordedFiles(FILES, DURATIONS);
    expect(
      missing.length,
      `${missing.length} of ${FILES.length} sharded files have no recorded duration and are planned at the median, which unbalances the shards; ` +
        'download the test-report-* artifacts of a recent main run and run `node scripts/ci-test-shards.mjs --update <reports>`:\n' +
        missing.join('\n')
    ).toBeLessThanOrEqual(Math.floor(FILES.length * MAX_UNRECORDED_SHARE));
  });

  it('exposes --check and assertDurationTableCoverage so local gates catch stale duration tables early', () => {
    const check = spawnSync('node', [PLANNER, '--check'], { encoding: 'utf-8' });
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toMatch(/test-durations ok:/);

    const extra = spawnSync('node', [PLANNER, '--check', 'extra'], { encoding: 'utf-8' });
    expect(extra.status).toBe(1);
    expect(extra.stderr).toMatch(/usage: ci-test-shards\.mjs --check/);

    const syntheticFiles = Array.from({ length: 100 }, (_, i) => `tests/f-${i}.test.ts`);
    const staleDurations = Object.fromEntries(syntheticFiles.slice(0, 97).map((f) => [f, 1]));
    expect(() => assertDurationTableCoverage(syntheticFiles, staleDurations)).toThrow(ShardPlanError);
  });

  it('drops the entries of files the job no longer runs when the table is updated', () => {
    const table = { 'tests/a.test.ts': 3, 'tests/gone.test.ts': 9 };
    expect(dropUnshardedEntries(table, ['tests/a.test.ts', 'tests/b.test.ts'])).toEqual({ 'tests/a.test.ts': 3 });
  });
});

describe('the reports of the tests job', () => {
  it('are written as JSON and uploaded by every shard, so that the table can be refreshed from real CI numbers', () => {
    expect(ci).toMatch(/--reporter=json --outputFile\.json="\$TEST_REPORT"/);
    expect(ci).toMatch(/name: test-report-\$\{\{ matrix\.shard \}\}/);
  });
});

describe('invalid input', () => {
  it.each([0, -1, 1.5, Number.NaN, MAX_SHARDS + 1])('refuses a shard count of %s with a typed error', (count) => {
    expect(() => planShards(FILES, DURATIONS, count)).toThrow(ShardPlanError);
  });

  it.each([-0.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1.5' as unknown as number])(
    'refuses an invalid per-item overhead of %s with a typed error',
    (overhead) => {
      expect(() => planShards(FILES, DURATIONS, CI_SHARDS, [], overhead)).toThrow(ShardPlanError);
      expect(() => planTestShards(FILES, DURATIONS, CI_SHARDS, overhead)).toThrow(ShardPlanError);
    }
  );

  it.each([null, '12', 42, {}])('refuses non-array baseLoads %j with a typed error', (baseLoads) => {
    expect(() => planShards(['tests/a.test.ts'], { 'tests/a.test.ts': 1 }, 2, baseLoads as unknown as number[])).toThrow(ShardPlanError);
  });

  it('refuses a shard index outside the count or extra arguments on the command line', () => {
    for (const args of [['0', '6'], ['7', '6'], ['x', '6'], ['1'], ['1', '6', 'extra']]) {
      const result = spawnSync('node', [PLANNER, ...args], { encoding: 'utf-8' });
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr).toMatch(/usage: ci-test-shards\.mjs <index> <count>/);
    }
    for (const args of [['--summary'], ['--summary', '6', 'extra']]) {
      const result = spawnSync('node', [PLANNER, ...args], { encoding: 'utf-8' });
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr).toMatch(/usage: ci-test-shards\.mjs --summary <count>/);
    }
  });

  it('prints one path per line for a valid shard', () => {
    const result = spawnSync('node', [PLANNER, '2', String(CI_SHARDS)], { encoding: 'utf-8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(planTestShards(FILES, DURATIONS, CI_SHARDS)[1].files);
  });

  it('prints the planned balanced file counts and loads for --summary', () => {
    const result = spawnSync('node', [PLANNER, '--summary', String(CI_SHARDS)], { encoding: 'utf-8' });
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split('\n');
    const expected = planTestShards(FILES, DURATIONS, CI_SHARDS);
    expect(lines).toHaveLength(CI_SHARDS + 1);
    for (let i = 0; i < CI_SHARDS; i += 1) {
      expect(lines[i]).toBe(`shard ${i + 1}: ${expected[i].files.length} files, ${expected[i].load.toFixed(1)} s`);
    }
    expect(lines[CI_SHARDS]).toBe(`${unrecordedFiles(FILES, DURATIONS).length} of ${FILES.length} files have no recorded duration`);
  });
});

describe('the duration table', () => {
  it('holds a non-negative number of seconds for each entry', () => {
    for (const [file, seconds] of Object.entries(DURATIONS)) {
      expect(file.startsWith('tests/'), file).toBe(true);
      expect(Number.isFinite(seconds) && seconds >= 0, file).toBe(true);
    }
  });

  it('merges vitest JSON reports by file, in seconds, and keeps the entries a report does not mention', () => {
    const report = {
      testResults: [
        { name: path.join(ROOT, 'tests', 'x.test.ts'), startTime: 1_000, endTime: 3_450 },
        { name: path.join(ROOT, 'src', 'not-a-test.ts'), startTime: 0, endTime: 10_000 },
        { name: path.join(ROOT, 'tests', 'unfinished.test.ts') },
      ],
    };
    const merged = mergeReports({ 'tests/kept.test.ts': 4, 'tests/x.test.ts': 99 }, [report], ['tests/x.test.ts', 'tests/unfinished.test.ts']);
    expect(merged).toEqual({ 'tests/kept.test.ts': 4, 'tests/x.test.ts': 2.5 });
  });

  it('reads the reports of the CI runner, whose checkout lies at another path than this one', () => {
    const runnerRoot = '/home/runner/work/easyconvert/easyconvert';
    const report = {
      testResults: [
        { name: `${runnerRoot}/tests/x.test.ts`, startTime: 1_000, endTime: 3_450 },
        { name: `${runnerRoot}/tests/nested/y.test.ts`, startTime: 0, endTime: 1_200 },
        { name: `${runnerRoot}/tests/gone.test.ts`, startTime: 0, endTime: 9_000 },
      ],
    };
    const merged = mergeReports({ 'tests/x.test.ts': 99 }, [report], ['tests/x.test.ts', 'tests/nested/y.test.ts']);
    expect(merged).toEqual({ 'tests/nested/y.test.ts': 1.2, 'tests/x.test.ts': 2.5 });
  });

  it('refuses an update in which no report names a known test file, rather than leaving the table as it was', () => {
    const report = { testResults: [{ name: '/elsewhere/src/a.ts', startTime: 0, endTime: 1_000 }] };
    expect(() => mergeReports({}, [report], ['tests/x.test.ts'])).toThrow(ShardPlanError);
  });
});
