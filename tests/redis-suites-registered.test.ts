import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ALL_REGISTERED_REDIS_SUITES } from '../scripts/run-redis-tests.mjs';

/**
 * A suite that requires REDIS_URL runs only where REDIS_URL is set. The shards run without it, so the Redis-mode
 * CI step (`npm run test:redis`) is the only place such a suite runs; one missing from that script never runs at all.
 */

const TESTS_DIR = __dirname;
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const SELF_RELATIVE = path.relative(REPO_ROOT, __filename).split(path.sep).join('/');
/** Files that quote the gate as text (fixtures of the guard's self-test) rather than use it. */
const GATE_FIXTURE_FILES = new Set(['tests/guard-anti-cheat-rules.test.ts']);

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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Collects every `*.test.ts` file under `dir` recursively as sorted POSIX paths relative to `root`. */
function collectTestFiles(dir: string, root: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.test.ts')) {
        found.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  walk(dir);
  return found.sort();
}

/** Returns true when `source` gates a test or suite on REDIS_URL being set (skipIf absent or runIf present). */
function hasRedisModeGate(source: string): boolean {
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

/** Checks that `relativePath` appears as a whole whitespace-delimited token in `script`. */
function hasRegisteredSuite(script: string, relativePath: string): boolean {
  const escaped = escapeRegex(relativePath);
  return new RegExp(String.raw`(?:^|\s)${escaped}(?:\s|$)`).test(script);
}

describe('Redis-mode suites', () => {
  it('every file under tests/ that requires REDIS_URL is run by the test:redis script', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    };
    const script = packageJson.scripts['test:redis'];
    expect(script).toContain('scripts/run-redis-tests.mjs');
    const registered = new Set(ALL_REGISTERED_REDIS_SUITES);
    const gated = collectTestFiles(TESTS_DIR, REPO_ROOT)
      .filter((relative) => relative !== SELF_RELATIVE && !GATE_FIXTURE_FILES.has(relative))
      .filter((relative) => hasRedisModeGate(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf-8')));
    expect(gated.length).toBeGreaterThan(0);
    expect(gated).toContain('tests/wait-for-job-failure-fidelity.test.ts');
    const unregistered = gated.filter((relative) => !registered.has(relative));
    expect(unregistered).toEqual([]);
  });

  describe('gate detector and recursive scanner', () => {
    const tempDirs: string[] = [];

    afterAll(() => {
      for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('detects direct skipIf and runIf REDIS_URL gates and local boolean aliases', () => {
      expect(hasRedisModeGate('describe.skipIf(!REDIS_URL)("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('it.skipIf(!process.env.REDIS_URL)("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('describe.skipIf(!Boolean(process.env.REDIS_URL))("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('describe.runIf(Boolean(process.env.REDIS_URL))("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('it.runIf(process.env.REDIS_URL)("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('describe.runIf(!!REDIS_URL)("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('const HAS_REDIS = Boolean(process.env.REDIS_URL);\ndescribe.runIf(HAS_REDIS)("a", () => {});')).toBe(true);
      expect(hasRedisModeGate('const NO_REDIS = !process.env.REDIS_URL;\ndescribe.skipIf(NO_REDIS)("a", () => {});')).toBe(true);
    });

    it('ignores inverse in-memory-only gates and default localhost fallback suites', () => {
      expect(hasRedisModeGate('it.skipIf(Boolean(process.env.REDIS_URL))("mem", () => {});')).toBe(false);
      expect(hasRedisModeGate('const IN_MEMORY_MODE = !process.env.REDIS_URL;\ndescribe.skipIf(!IN_MEMORY_MODE)("mem", () => {});')).toBe(false);
      expect(hasRedisModeGate("const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';")).toBe(false);
    });

    it('discovers nested test files recursively and checks whole-token script registration', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-suites-scan-'));
      tempDirs.push(root);
      const nestedDir = path.join(root, 'tests', 'nested', 'deep');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(root, 'tests', 'top.test.ts'), 'export {};\n');
      fs.writeFileSync(path.join(nestedDir, 'sub.test.ts'), 'export {};\n');
      fs.writeFileSync(path.join(nestedDir, 'helper.ts'), 'export {};\n');

      expect(collectTestFiles(path.join(root, 'tests'), root)).toEqual([
        'tests/nested/deep/sub.test.ts',
        'tests/top.test.ts',
      ]);
      expect(hasRegisteredSuite('vitest run tests/nested/deep/sub.test.ts', 'tests/nested/deep/sub.test.ts')).toBe(true);
      expect(hasRegisteredSuite('vitest run tests/nested/deep/sub.test.ts.extra', 'tests/nested/deep/sub.test.ts')).toBe(false);
    });
  });
});
