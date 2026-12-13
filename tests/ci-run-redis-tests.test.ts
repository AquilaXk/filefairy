import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mergeLcovFiles } from '../scripts/ci-merge-lcov.mjs';
import {
  batchRedisCommands,
  parseCliArgs,
  parseRedisScriptCommands,
  runRedisTestsWithCoverage,
} from '../scripts/ci-run-redis-tests.mjs';

const REPO_ROOT = path.resolve(__dirname, '..');

describe('CI Redis coverage runner (`scripts/ci-run-redis-tests.mjs`)', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('parses the real package.json test:redis script including quoted -t filters', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const commands = parseRedisScriptCommands(pkg.scripts['test:redis']);
    expect(commands.length).toBeGreaterThanOrEqual(40);
    for (const args of commands) {
      expect(args[0]).toBe('run');
      expect(args[1]).toMatch(/^tests\/.*\.test\.ts$/);
    }
    const filtered = commands.find((args) => args.includes('-t'));
    expect(filtered).toEqual([
      'run',
      'tests/phase-1-queue-sandbox-lifecycle.test.ts',
      '-t',
      'pops waiting jobs|schedules delayed jobs|records and lists dead letters',
    ]);

    const batches = batchRedisCommands(commands);
    // Collapses 50+ consecutive plain suites into <= 3 sequential batches while preserving exact order.
    expect(batches.length).toBeLessThanOrEqual(5);
    expect(batches.length).toBeGreaterThanOrEqual(2);
    const flattenedFiles = batches.flatMap((batch) =>
      batch.filter((arg) => arg.startsWith('tests/') && arg.endsWith('.test.ts'))
    );
    expect(flattenedFiles).toEqual(commands.map((args) => args[1]));
    for (const batch of batches) {
      if (batch.filter((arg) => arg.endsWith('.test.ts')).length > 1) {
        expect(batch).toContain('--no-file-parallelism');
        expect(batch).toContain('--maxWorkers=1');
      }
    }
  });

  it('fails closed on malformed scripts and CLI flags', () => {
    expect(() => parseRedisScriptCommands('')).toThrow(/empty/i);
    expect(() => parseRedisScriptCommands('vitest run tests/a.test.ts &&')).toThrow(/vitest run/i);
    expect(() => parseRedisScriptCommands('node -e "ok"')).toThrow(/vitest run/i);
    expect(() => parseRedisScriptCommands('vitest run tests/a.test.ts && echo bad')).toThrow(/vitest run/i);
    expect(() => parseRedisScriptCommands('vitest run "unterminated')).toThrow(/unterminated/i);

    expect(() => parseCliArgs([])).toThrow(/--coverage-out is required/);
    expect(() => parseCliArgs(['--coverage-out'])).toThrow(/requires a non-empty value/);
    expect(() => parseCliArgs(['--unknown', 'value'])).toThrow(/unknown argument/);
  });

  it('batches consecutive plain suites sequentially, isolates filtered suites, merges hits without clobbering, and round-trips through ci-merge-lcov', () => {
    const root = makeTempDir('ec-redis-runner-');
    const srcDir = path.join(root, 'src', 'lib');
    fs.mkdirSync(srcDir, { recursive: true });
    const srcA = path.join(srcDir, 'alpha.ts');
    const srcB = path.join(srcDir, 'beta.ts');
    fs.writeFileSync(srcA, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(srcB, 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          'test:redis':
            'vitest run tests/one.test.ts && vitest run tests/two.test.ts && vitest run tests/three.test.ts -t "alpha|beta"',
        },
      }),
      'utf8'
    );

    const logFile = path.join(root, 'invocations.jsonl');
    const fakeVitest = path.join(root, 'fake-vitest.mjs');
    fs.writeFileSync(
      fakeVitest,
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');`,
        "const dirArg = args.find((a) => a.startsWith('--coverage.reportsDirectory='));",
        "const outDir = dirArg.slice('--coverage.reportsDirectory='.length);",
        'const isFiltered = args.includes("-t");',
        'const lcov = !isFiltered',
        `  ? 'TN:\\nSF:' + ${JSON.stringify(srcA)} + '\\nFN:1,fnA\\nFNF:1\\nFNH:1\\nFNDA:2,fnA\\nDA:1,2\\nLF:1\\nLH:1\\nend_of_record\\n'`,
        `  : 'TN:\\nSF:' + ${JSON.stringify(srcA)} + '\\nFN:1,fnA\\nFNF:1\\nFNH:1\\nFNDA:3,fnA\\nDA:1,3\\nLF:1\\nLH:1\\nend_of_record\\n'`,
        `    + 'TN:\\nSF:' + ${JSON.stringify(srcB)} + '\\nFN:1,fnB\\nFNF:1\\nFNH:1\\nFNDA:1,fnB\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n';`,
        "fs.writeFileSync(path.join(outDir, 'lcov.info'), lcov, 'utf8');",
      ].join('\n'),
      'utf8'
    );
    fs.chmodSync(fakeVitest, 0o755);

    const mergedRedisOut = path.join(root, 'out', 'lcov-integration-redis.info');
    const summary = runRedisTestsWithCoverage({
      coverageOut: mergedRedisOut,
      root,
      vitestBin: fakeVitest,
    });

    expect(summary.suites).toBe(3);
    expect(summary.batches).toBe(2);
    expect(summary.shards).toBe(2);
    expect(summary.files).toBe(2);
    expect(summary.lines).toEqual({ total: 2, covered: 2, pct: 100 });

    const invocations = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    expect(invocations).toHaveLength(2);
    expect(invocations[0]).toEqual(
      expect.arrayContaining([
        'run',
        '--no-file-parallelism',
        '--maxWorkers=1',
        'tests/one.test.ts',
        'tests/two.test.ts',
        '--coverage',
      ])
    );
    expect(invocations[1]).toEqual(
      expect.arrayContaining(['run', 'tests/three.test.ts', '-t', 'alpha|beta', '--coverage'])
    );

    const written = fs.readFileSync(mergedRedisOut, 'utf8');
    expect(written).toContain('SF:src/lib/alpha.ts');
    expect(written).toContain('DA:1,5');
    expect(written).toContain('FNDA:5,fnA');
    expect(written).toContain('SF:src/lib/beta.ts');
    expect(written).toContain('DA:1,1');

    // Verify merged Redis LCOV merges cleanly a second time in the top-level coverage job.
    const secondPart = path.join(root, 'out', 'lcov-integration-s3.info');
    fs.writeFileSync(
      secondPart,
      'TN:\nSF:src/lib/beta.ts\nFN:1,fnB\nFNF:1\nFNH:1\nFNDA:4,fnB\nDA:1,4\nLF:1\nLH:1\nend_of_record\n',
      'utf8'
    );
    const roundTripped = mergeLcovFiles([mergedRedisOut, secondPart], { expected: 2, root });
    expect(roundTripped.summary.files).toBe(2);
    expect(roundTripped.lcov).toContain('DA:1,5');
    expect(roundTripped.lcov).toContain('FNDA:5,fnB');
  });

  it('fails closed when a suite exits non-zero or omits lcov.info', () => {
    const root = makeTempDir('ec-redis-fail-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'x.ts'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { 'test:redis': 'vitest run tests/fail.test.ts' } }),
      'utf8'
    );

    const failingBin = path.join(root, 'fail-vitest.mjs');
    fs.writeFileSync(failingBin, '#!/usr/bin/env node\nprocess.exit(1);\n', 'utf8');
    fs.chmodSync(failingBin, 0o755);

    expect(() =>
      runRedisTestsWithCoverage({
        coverageOut: path.join(root, 'out.info'),
        root,
        vitestBin: failingBin,
      })
    ).toThrow(/exited with 1/);

    const silentBin = path.join(root, 'silent-vitest.mjs');
    fs.writeFileSync(silentBin, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
    fs.chmodSync(silentBin, 0o755);

    expect(() =>
      runRedisTestsWithCoverage({
        coverageOut: path.join(root, 'out.info'),
        root,
        vitestBin: silentBin,
      })
    ).toThrow(/did not write/);
  });
});
