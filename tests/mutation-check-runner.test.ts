import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitUntilStopped } from './helpers/process-state';
import {
  applyMutant,
  collectMutants,
  DEFAULT_MUTATION_TARGETS,
  parseCliTargets,
  runMutationTarget,
} from '../scripts/run-mutation-check';
import { resolveVitestAliases, VITEST_ALIASES } from '../scripts/vitest-aliases';

const ROOT = path.resolve(__dirname, '..');

describe('AST mutation runner (`scripts/run-mutation-check.ts`)', () => {
  it('enumerates equality, boundary, logical, and boolean mutants while skipping type annotations and imports', () => {
    const sample = [
      `import type { Foo } from './types';`,
      `export type Limit = { ok: true };`,
      `export function allowed(n: number, flag: boolean): boolean {`,
      `  if (n <= 10 && flag === true) return true;`,
      `  return false;`,
      `}`,
    ].join('\n');

    const mutants = collectMutants('sample.ts', sample, 32);
    expect(mutants.map((m) => [m.kind, m.original, m.replacement])).toEqual([
      ['logical', '&&', '||'],
      ['boundary', '<=', '<'],
      ['equality', '===', '!=='],
      ['boolean', 'true', 'false'],
      ['boolean', 'true', 'false'],
      ['boolean', 'false', 'true'],
    ]);

    const firstApplied = applyMutant(sample, mutants[0]);
    expect(firstApplied).toContain('if (n <= 10 || flag === true)');
    expect(firstApplied).toContain('export type Limit = { ok: true };');

    // Enforces maxMutants hard ceiling.
    expect(collectMutants('sample.ts', sample, 2)).toHaveLength(2);
  });

  it('references existing source and test files in DEFAULT_MUTATION_TARGETS with strict kill-rate floors', () => {
    expect(DEFAULT_MUTATION_TARGETS.map((target) => target.sourceFile)).toEqual([
      'src/lib/billing/webhook-signature.ts',
      'src/lib/security/http-headers.ts',
      'src/lib/security/own-page.ts',
      'src/lib/security/ssrf.ts',
      'src/lib/storage/part-admission.ts',
      'src/lib/conversions/archive-extraction-safety.ts',
      'src/lib/auth/session.ts',
    ]);
    for (const target of DEFAULT_MUTATION_TARGETS) {
      expect(fs.existsSync(path.join(ROOT, target.sourceFile)), target.sourceFile).toBe(true);
      expect(target.testFiles.length).toBeGreaterThan(0);
      for (const testFile of target.testFiles) {
        expect(fs.existsSync(path.join(ROOT, testFile)), testFile).toBe(true);
      }
      expect(target.minKillRate).toBeGreaterThanOrEqual(0.8);
      expect(target.minKillRate).toBeLessThanOrEqual(1);
    }
  });

  it('aliases every workspace package in the Vitest config and the mutation overlay from one list', () => {
    const packages = fs
      .readdirSync(path.join(ROOT, 'packages'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => (JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', entry.name, 'package.json'), 'utf8')) as { name: string }).name);
    expect(packages.length).toBeGreaterThan(0);
    const aliases = resolveVitestAliases(ROOT);
    for (const name of packages) {
      expect(VITEST_ALIASES.some((alias) => alias.regex && new RegExp(alias.pattern).test(name)), name).toBe(true);
      expect(aliases.some((alias) => alias.find instanceof RegExp && alias.find.test(name)), name).toBe(true);
    }
  });

  it('kills mutants under a strong test and fails closed when a mutant survives under a weak test', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-mut-selftest-'));
    try {
      const targetSrc = path.join(scratch, 'guard.ts');
      const strongTest = path.join(scratch, 'guard.strong.test.ts');
      const weakTest = path.join(scratch, 'guard.weak.test.ts');

      fs.writeFileSync(
        targetSrc,
        `export function withinLimit(count: number): boolean {\n  return count <= 5;\n}\n`,
        'utf8'
      );
      fs.writeFileSync(
        strongTest,
        [
          `import { expect, it } from 'vitest';`,
          `import { withinLimit } from ${JSON.stringify(targetSrc)};`,
          `it('enforces exact boundary 5', () => {`,
          `  expect(withinLimit(5)).toBe(true);`,
          `  expect(withinLimit(6)).toBe(false);`,
          `});`,
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        weakTest,
        [
          `import { expect, it } from 'vitest';`,
          `import { withinLimit } from ${JSON.stringify(targetSrc)};`,
          `it('misses boundary 5', () => {`,
          `  expect(withinLimit(4)).toBe(true);`,
          `  expect(withinLimit(6)).toBe(false);`,
          `});`,
        ].join('\n'),
        'utf8'
      );

      // Strong test kills the `<= -> <` mutant.
      const strongReport = await runMutationTarget(
        { sourceFile: targetSrc, testFiles: [strongTest], minKillRate: 1.0, maxMutants: 4 },
        { rootDir: ROOT, timeoutMs: 20_000 }
      );
      expect(strongReport.baselinePassed).toBe(true);
      expect(strongReport.total).toBe(1);
      expect(strongReport.killed).toBe(1);
      expect(strongReport.survived).toBe(0);
      expect(strongReport.passed).toBe(true);

      // Weak test misses boundary 5, so the `<= -> <` mutant survives and runner fails closed.
      const weakReport = await runMutationTarget(
        { sourceFile: targetSrc, testFiles: [weakTest], minKillRate: 1.0, maxMutants: 4 },
        { rootDir: ROOT, timeoutMs: 20_000 }
      );
      expect(weakReport.baselinePassed).toBe(true);
      expect(weakReport.total).toBe(1);
      expect(weakReport.killed).toBe(0);
      expect(weakReport.survived).toBe(1);
      expect(weakReport.passed).toBe(false);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('rejects unknown CLI flags and missing --target values fail-closed', () => {
    expect(() => parseCliTargets(['--bogus'])).toThrow(/Unknown CLI argument/);
    expect(() => parseCliTargets(['--target'])).toThrow(/requires a repository-relative source path/);
    expect(() => parseCliTargets(['--target', 'src/does-not-exist.ts'])).toThrow(/Unknown mutation target/);
    expect(parseCliTargets(['--target', 'src/lib/security/own-page.ts'])).toHaveLength(1);
  });

  it('terminates the entire vitest process group when a mutant triggers an infinite loop timeout', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-mut-timeout-'));
    const pidFile = path.join(scratch, 'worker.pid');
    try {
      const targetSrc = path.join(scratch, 'loop.ts');
      const loopTest = path.join(scratch, 'loop.test.ts');
      fs.writeFileSync(
        targetSrc,
        `export function spinIfMutated(): boolean {\n  let stop = true;\n  while (!stop) {}\n  return stop;\n}\n`,
        'utf8'
      );
      fs.writeFileSync(
        loopTest,
        [
          `import fs from 'node:fs';`,
          `import { expect, it } from 'vitest';`,
          `import { spinIfMutated } from ${JSON.stringify(targetSrc)};`,
          `it('stops cleanly on baseline and spins if mutated', () => {`,
          `  fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n', 'utf8');`,
          `  expect(spinIfMutated()).toBe(true);`,
          `});`,
        ].join('\n'),
        'utf8'
      );

      const report = await runMutationTarget(
        { sourceFile: targetSrc, testFiles: [loopTest], minKillRate: 1.0, maxMutants: 1 },
        { rootDir: ROOT, timeoutMs: 3_000 }
      );
      expect(report.baselinePassed).toBe(true);
      expect(report.total).toBe(1);
      expect(report.timedOut).toBe(1);
      expect(report.passed).toBe(true);

      // Confirm the killed process group is no longer running (zombie-aware via helpers/process-state).
      const pids = fs
        .readFileSync(pidFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      expect(pids).toHaveLength(2);
      const mutatedWorkerPid = pids[1];
      expect(await waitUntilStopped(mutatedWorkerPid, 2_000)).toBe(true);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
