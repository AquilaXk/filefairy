import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { baselineGrowth, runBaseCheck, runCodeSmellGuard, type SmellEntry } from '../scripts/guard-code-smells';

/** ESLint start-up dominates each case; the default 5 s fails on a loaded CI shard. */
const GUARD_TEST_TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: GUARD_TEST_TIMEOUT_MS });

const BASELINE_FILE = path.join('.github', 'code-smell-baseline.json');

/** Four parameters over a limit of six cannot trip; seven can: this function has exactly one max-params violation. */
const SEVEN_PARAMETERS = 'export function wide(a: number, b: number, c: number, d: number, e: number, f: number, g: number) { return a + b + c + d + e + f + g; }\n';
const CLEAN_FUNCTION = 'export function narrow(a: number) { return a; }\n';

describe('code smell ratchet guard (#774)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'smell-guard-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeSource = (name: string, content: string): void => fs.writeFileSync(path.join(root, 'src', name), content);
  const run = (update = false, allowGrowth = false): Promise<number> => runCodeSmellGuard({ root, update, allowGrowth });
  const readBaseline = (): SmellEntry[] => JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8'));
  const warnOutput = (): string => vi.mocked(console.warn).mock.calls.map((call) => call.join(' ')).join('\n');
  const errorOutput = (): string => vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');

  async function baselineWith(source: string): Promise<void> {
    writeSource('a.ts', source);
    expect(await run(true, true)).toBe(0);
  }

  it('records a known violation under file, rule and function, with its measured value', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    expect(readBaseline()).toEqual([{ file: 'src/a.ts', rule: 'max-params', function: 'wide', count: 1, maxValue: 7 }]);
  });

  it('passes when the code matches the baseline', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    expect(await run()).toBe(0);
  });

  it('fails when a count rises, naming file, function, rule and measured value', async () => {
    await baselineWith('export function f(x: any) { return x; }\n');
    writeSource('a.ts', 'export function f(x: any, y: any) { return [x, y]; }\n');
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/GREW src\/a\.ts :: f :: @typescript-eslint\/no-explicit-any \(count 2\)/);
  });

  it('fails when a measured value rises with the count unchanged', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    writeSource('a.ts', SEVEN_PARAMETERS.replace('g: number)', 'g: number, h: number)'));
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/GREW src\/a\.ts :: wide :: max-params \(count 1, worst measured 8\)/);
  });

  it('fails on a new function with a violation and on a new file', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    writeSource('a.ts', SEVEN_PARAMETERS + 'export const other = (a: number) => (a ? (a > 1 ? 1 : 2) : 3);\n');
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/NEW {2}src\/a\.ts :: other :: no-nested-ternary/);

    writeSource('a.ts', SEVEN_PARAMETERS);
    writeSource('b.ts', SEVEN_PARAMETERS);
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/NEW {2}src\/b\.ts :: wide :: max-params/);
  });

  it('keeps keys stable when lines are inserted above the violation', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    writeSource('a.ts', `\n\n// unrelated comment\nconst unrelated = 1;\n\n${SEVEN_PARAMETERS}`);
    expect(await run()).toBe(0);
  });

  it('attributes a violation in an anonymous callback to the named function around it', async () => {
    await baselineWith('export function outer(items: unknown[]) { return items.map((item: any) => item); }\n');
    expect(readBaseline()).toEqual([
      { file: 'src/a.ts', rule: '@typescript-eslint/no-explicit-any', function: 'outer', count: 1 },
    ]);
  });

  it('ignores inline eslint-disable comments', async () => {
    writeSource('a.ts', '// eslint-disable-next-line @typescript-eslint/no-explicit-any\nexport const value: any = 1;\n');
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/NEW {2}src\/a\.ts :: <module> :: @typescript-eslint\/no-explicit-any/);
  });

  it('skips a vendor directory, whose code is the upstream\'s, and still reads the rest of src', async () => {
    fs.mkdirSync(path.join(root, 'src', 'lib', 'vendor', 'copied'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'lib', 'vendor', 'copied', 'wide.ts'), SEVEN_PARAMETERS);
    writeSource('b.ts', CLEAN_FUNCTION);
    expect(await run()).toBe(0);
    writeSource('a.ts', SEVEN_PARAMETERS);
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/NEW {2}src\/a\.ts :: wide :: max-params/);
    expect(errorOutput()).not.toMatch(/vendor/);
  });

  it('fails when a violation is removed without updating the baseline, and passes after --update', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    writeSource('a.ts', CLEAN_FUNCTION);
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/GONE src\/a\.ts :: wide :: max-params/);
    expect(await run(true)).toBe(0);
    expect(readBaseline()).toEqual([]);
    expect(await run()).toBe(0);
  });

  it('refuses to raise the baseline with --update unless growth is allowed', async () => {
    await baselineWith(SEVEN_PARAMETERS);
    writeSource('b.ts', SEVEN_PARAMETERS);
    expect(await run(true)).toBe(1);
    expect(readBaseline()).toHaveLength(1);
  });

  it('preserves a recorded reason through --update', async () => {
    await baselineWith(SEVEN_PARAMETERS + 'export function two(x: any) { return x; }\n');
    const entries = readBaseline().map((entry) => (entry.function === 'wide' ? { ...entry, reason: 'hot codec loop' } : entry));
    fs.writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify(entries));
    writeSource('a.ts', SEVEN_PARAMETERS);
    expect(await run(true)).toBe(0);
    expect(readBaseline()).toEqual([{ file: 'src/a.ts', rule: 'max-params', function: 'wide', count: 1, maxValue: 7, reason: 'hot codec loop' }]);
  });

  it('allows files above 1500 lines without max-lines errors, warnings, or baseline entries', async () => {
    writeSource('big.ts', 'export const x = 1;\n'.repeat(1501));
    expect(await run(true, true)).toBe(0);
    expect(readBaseline()).toEqual([]);
    expect(await run()).toBe(0);
    expect(warnOutput()).toBe('');
    expect(errorOutput()).toBe('');
  });

  it('allows functions above 250 lines without errors, warnings, or baseline entries, while still blocking structural smells', async () => {
    const body = Array.from({ length: 260 }, (_, idx) => `  total += ${idx};`).join('\n');
    writeSource('flat-long.ts', `export function flatLong(seed: number): number {\n  let total = seed;\n${body}\n  return total;\n}\n`);
    expect(await run(true, true)).toBe(0);
    expect(readBaseline()).toEqual([]);
    expect(await run()).toBe(0);
    expect(warnOutput()).toBe('');
    expect(errorOutput()).toBe('');

    writeSource(
      'deep.ts',
      'export function deep(a: boolean) { if (a) { if (a) { if (a) { if (a) { if (a) { if (a) { return 1; } } } } } } return 0; }\n'
    );
    expect(await run()).toBe(1);
    expect(errorOutput()).toMatch(/NEW {2}src\/deep\.ts :: deep :: max-depth/);
  });

  it('does not enforce max-lines or max-lines-per-function in eslint.config.mjs (errors or warnings)', async () => {
    const { ESLint } = require('eslint') as {
      ESLint: new (opts: { cwd: string }) => {
        lintText(
          code: string,
          opts: { filePath: string }
        ): Promise<Array<{ errorCount: number; warningCount: number; messages: Array<{ ruleId: string | null; severity: number }> }>>;
      };
    };
    const repoRoot = path.resolve(__dirname, '..');
    const eslint = new ESLint({ cwd: repoRoot });

    const longFile = 'export const n = 1;\n'.repeat(1501);
    const [fileRes] = await eslint.lintText(longFile, { filePath: path.join(repoRoot, 'src/lib/__synthetic-long-file.ts') });
    expect(fileRes.errorCount).toBe(0);
    expect(fileRes.warningCount).toBe(0);
    expect(fileRes.messages.filter((m) => m.ruleId === 'max-lines')).toEqual([]);

    const longFnBody = Array.from({ length: 251 }, (_, idx) => `  total += ${idx};`).join('\n');
    const longFn = `export function syntheticLong(seed: number): number {\n  let total = seed;\n${longFnBody}\n  return total;\n}\n`;
    const [fnRes] = await eslint.lintText(longFn, { filePath: path.join(repoRoot, 'src/lib/__synthetic-long-fn.ts') });
    expect(fnRes.errorCount).toBe(0);
    expect(fnRes.warningCount).toBe(0);
    expect(fnRes.messages.filter((m) => m.ruleId === 'max-lines-per-function')).toEqual([]);

    const [vendorRes] = await eslint.lintText(longFn, {
      filePath: path.join(repoRoot, 'src/lib/vendor/__synthetic-vendor-long.ts'),
    });
    expect(vendorRes.errorCount).toBe(0);
    expect(vendorRes.warningCount).toBe(0);
    expect(vendorRes.messages.filter((m) => m.ruleId === 'max-lines-per-function')).toEqual([]);
  });

  describe('comparison with the base branch baseline', () => {
    const entry = (fn: string, count: number, maxValue?: number, file = 'src/a.ts', rule = 'complexity'): SmellEntry => ({ file, rule, function: fn, count, maxValue });
    const base = [entry('f', 2, 40)];

    it('passes an identical or smaller baseline', () => {
      expect(baselineGrowth(base, base)).toEqual([]);
      expect(baselineGrowth(base, [entry('f', 1, 35)])).toEqual([]);
      expect(baselineGrowth(base, [])).toEqual([]);
    });

    it('fails a raised count', () => {
      expect(baselineGrowth(base, [entry('f', 3, 40)])).toEqual([expect.stringContaining('GREW src/a.ts :: complexity (count 3')]);
    });

    it('fails a raised maxValue', () => {
      expect(baselineGrowth(base, [entry('f', 2, 41)])).toEqual([expect.stringContaining('worst 41); base has count 2, worst 40')]);
    });

    it('fails a file and rule pair the base does not have', () => {
      expect(baselineGrowth(base, [...base, entry('g', 1, 31, 'src/b.ts')])).toEqual([expect.stringContaining('NEW PAIR src/b.ts :: complexity')]);
      expect(baselineGrowth(base, [...base, entry('g', 1, undefined, 'src/a.ts', 'max-params')])).toEqual([expect.stringContaining('NEW PAIR src/a.ts :: max-params')]);
    });

    it('passes a function moved to another file with no more violations, and fails a moved one that got worse or was copied', () => {
      expect(baselineGrowth(base, [entry('f', 2, 40, 'src/split/a-part.ts')])).toEqual([]);
      expect(baselineGrowth(base, [entry('f', 1, 40, 'src/split/a-part.ts'), entry('f', 1, 38, 'src/split/b-part.ts')])).toEqual([]);
      expect(baselineGrowth(base, [entry('f', 2, 41, 'src/split/a-part.ts')])).toEqual([expect.stringContaining('NEW PAIR src/split/a-part.ts :: complexity')]);
      expect(baselineGrowth(base, [...base, entry('f', 2, 40, 'src/split/a-part.ts')])).toEqual([expect.stringContaining('NEW PAIR src/split/a-part.ts :: complexity')]);
      expect(baselineGrowth(base, [entry('f', 2, 40, 'src/split/a-part.ts', 'max-depth')])).toEqual([expect.stringContaining('NEW PAIR src/split/a-part.ts :: max-depth')]);
    });

    it('passes a rename within one file and rule', () => {
      expect(baselineGrowth(base, [entry('renamed', 2, 40)])).toEqual([]);
    });

    it('passes when the base branch has no baseline file, and fails growth from a base file', () => {
      expect(runBaseCheck(root, path.join(root, 'missing-base.json'))).toBe(0);
      fs.mkdirSync(path.join(root, '.github'), { recursive: true });
      fs.writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify([entry('f', 3, 40)]));
      const baseFile = path.join(root, 'base.json');
      fs.writeFileSync(baseFile, JSON.stringify(base));
      expect(runBaseCheck(root, baseFile)).toBe(1);
      fs.writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify([entry('f', 2, 40)]));
      expect(runBaseCheck(root, baseFile)).toBe(0);
    });
  });
});
