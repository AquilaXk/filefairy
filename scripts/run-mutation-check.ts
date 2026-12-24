/**
 * Deterministic AST mutation tester for security-critical guards and contract modules.
 *
 * Applies StrykerJS-style operator mutants (Apache-2.0 taxonomy: equality, boundary, logical,
 * and boolean flips) via an isolated Vite `load()` overlay in `os.tmpdir()` so tracked repository
 * files are never modified on disk. Fails closed (exit code 1) if baseline tests fail or if the
 * kill rate falls below a target's configured floor.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { VITEST_ALIASES } from './vitest-aliases';

export type MutantKind = 'equality' | 'boundary' | 'logical' | 'boolean';

export interface SourceMutant {
  id: string;
  file: string;
  line: number;
  column: number;
  kind: MutantKind;
  start: number;
  end: number;
  original: string;
  replacement: string;
}

export interface MutationTarget {
  /** Repository-relative source file path to mutate. */
  sourceFile: string;
  /** Repository-relative test files that must kill the mutants. */
  testFiles: readonly string[];
  /** Minimum fraction of mutants killed or timed out (`[0, 1]`). */
  minKillRate: number;
  /** Deterministic upper bound on mutants evaluated for this target. */
  maxMutants?: number;
}

export interface MutantOutcome {
  mutant: SourceMutant;
  status: 'killed' | 'survived' | 'timeout';
  durationMs: number;
}

export interface MutationTargetReport {
  target: MutationTarget;
  baselinePassed: boolean;
  total: number;
  killed: number;
  survived: number;
  timedOut: number;
  killRate: number;
  passed: boolean;
  outcomes: MutantOutcome[];
}

export const DEFAULT_MAX_MUTANTS_PER_TARGET = 32;
export const DEFAULT_MUTANT_TIMEOUT_MS = 20_000;
const VITEST_BIN_REL = path.join('node_modules', '.bin', 'vitest');

export const DEFAULT_MUTATION_TARGETS: readonly MutationTarget[] = [
  {
    sourceFile: 'src/lib/billing/webhook-signature.ts',
    testFiles: ['tests/billing-webhook-signature.test.ts'],
    minKillRate: 0.9,
    maxMutants: 32,
  },
  {
    sourceFile: 'src/lib/security/http-headers.ts',
    testFiles: ['tests/http-header-guards.test.ts'],
    minKillRate: 0.85,
    maxMutants: 20,
  },
  {
    sourceFile: 'src/lib/security/own-page.ts',
    testFiles: ['tests/daily-activity.test.ts', 'tests/client-errors-route.test.ts'],
    minKillRate: 0.8,
    maxMutants: 20,
  },
  {
    sourceFile: 'src/lib/security/ssrf.ts',
    testFiles: ['tests/ssrf-safe-lookup.test.ts'],
    minKillRate: 0.85,
    maxMutants: 24,
  },
  {
    sourceFile: 'src/lib/storage/part-admission.ts',
    testFiles: ['tests/part-admission-policy.test.ts'],
    minKillRate: 0.85,
    maxMutants: 24,
  },
  {
    sourceFile: 'src/lib/conversions/archive-extraction-safety.ts',
    testFiles: ['tests/archive-extraction-safety-policy.test.ts'],
    minKillRate: 0.85,
    maxMutants: 24,
  },
  {
    sourceFile: 'src/lib/auth/session.ts',
    testFiles: ['tests/session-cookie-and-oauth-hardening.test.ts', 'tests/session-gate.test.ts'],
    minKillRate: 0.85,
    maxMutants: 24,
  },
];

const BINARY_MUTATIONS: ReadonlyMap<ts.SyntaxKind, { kind: MutantKind; original: string; replacement: string }> = new Map([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, { kind: 'equality', original: '===', replacement: '!==' }],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, { kind: 'equality', original: '!==', replacement: '===' }],
  [ts.SyntaxKind.LessThanToken, { kind: 'boundary', original: '<', replacement: '<=' }],
  [ts.SyntaxKind.LessThanEqualsToken, { kind: 'boundary', original: '<=', replacement: '<' }],
  [ts.SyntaxKind.GreaterThanToken, { kind: 'boundary', original: '>', replacement: '>=' }],
  [ts.SyntaxKind.GreaterThanEqualsToken, { kind: 'boundary', original: '>=', replacement: '>' }],
  [ts.SyntaxKind.AmpersandAmpersandToken, { kind: 'logical', original: '&&', replacement: '||' }],
  [ts.SyntaxKind.BarBarToken, { kind: 'logical', original: '||', replacement: '&&' }],
]);

function isNonExecutableNode(node: ts.Node): boolean {
  return (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node)
  );
}

/** Enumerates deterministic executable AST mutants for `sourceText`, capped at `maxMutants`. */
export function collectMutants(
  filePath: string,
  sourceText: string,
  maxMutants: number = DEFAULT_MAX_MUTANTS_PER_TARGET
): SourceMutant[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: SourceMutant[] = [];

  const pushMutant = (kind: MutantKind, start: number, end: number, original: string, replacement: string): void => {
    if (found.length >= maxMutants) return;
    const pos = sf.getLineAndCharacterOfPosition(start);
    found.push({
      id: `${filePath}:${pos.line + 1}:${pos.character + 1}:${kind}:${found.length + 1}`,
      file: filePath,
      line: pos.line + 1,
      column: pos.character + 1,
      kind,
      start,
      end,
      original,
      replacement,
    });
  };

  const visit = (node: ts.Node): void => {
    if (found.length >= maxMutants || isNonExecutableNode(node)) return;

    if (ts.isBinaryExpression(node)) {
      const op = BINARY_MUTATIONS.get(node.operatorToken.kind);
      if (op) {
        const start = node.operatorToken.getStart(sf);
        const end = node.operatorToken.getEnd();
        pushMutant(op.kind, start, end, op.original, op.replacement);
      }
    } else if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const isTrue = node.kind === ts.SyntaxKind.TrueKeyword;
      pushMutant('boolean', start, end, isTrue ? 'true' : 'false', isTrue ? 'false' : 'true');
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

/** Applies one AST mutant span cleanly to `sourceText`. */
export function applyMutant(sourceText: string, mutant: SourceMutant): string {
  const slice = sourceText.slice(mutant.start, mutant.end);
  if (slice !== mutant.original) {
    throw new Error(`Mutant span mismatch for ${mutant.id}: expected "${mutant.original}", saw "${slice}"`);
  }
  return `${sourceText.slice(0, mutant.start)}${mutant.replacement}${sourceText.slice(mutant.end)}`;
}

function resolveRealPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function writeOverlayConfig(
  rootDir: string,
  overlayDir: string,
  testFiles: readonly string[],
  overlay?: { targetAbs: string; mutantPath: string }
): string {
  const configPath = path.join(overlayDir, overlay ? 'vitest.mutant.config.mjs' : 'vitest.baseline.config.mjs');
  const resolvedRoot = resolveRealPath(rootDir);
  const resolvedTests = testFiles.map((f) => resolveRealPath(path.resolve(resolvedRoot, f)));
  const allInsideRoot = resolvedTests.every((f) => f.startsWith(`${resolvedRoot}${path.sep}`));
  const testDir = allInsideRoot ? resolvedRoot : path.dirname(resolvedTests[0]);
  const includePatterns = resolvedTests.map((f) => path.relative(testDir, f));
  const pluginBlock = overlay
    ? [
        `  plugins: [{`,
        `    name: 'easyconvert-mutant-overlay',`,
        `    enforce: 'pre',`,
        `    load(id) {`,
        `      let clean = id.split('?')[0];`,
        `      try { clean = fs.realpathSync(clean); } catch {}`,
        `      if (clean === ${JSON.stringify(overlay.targetAbs)}) return fs.readFileSync(${JSON.stringify(overlay.mutantPath)}, 'utf8');`,
        `      return null;`,
        `    },`,
        `  }],`,
      ]
    : [];
  const aliasLines = VITEST_ALIASES.map(({ pattern, regex, target }) => {
    const find = regex ? `new RegExp(${JSON.stringify(pattern)})` : JSON.stringify(pattern);
    return `      { find: ${find}, replacement: path.resolve(ROOT, ${JSON.stringify(target)}) },`;
  });
  const content = [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `const ROOT = ${JSON.stringify(resolvedRoot)};`,
    `export default {`,
    `  oxc: { jsx: { runtime: 'automatic' } },`,
    ...pluginBlock,
    `  resolve: {`,
    `    alias: [`,
    ...aliasLines,
    `    ],`,
    `    extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'],`,
    `  },`,
    `  test: {`,
    `    root: ROOT,`,
    `    dir: ${JSON.stringify(testDir)},`,
    `    environment: 'node',`,
    `    include: ${JSON.stringify(includePatterns)},`,
    `    env: {`,
    `      ANONYMOUS_DAILY_LIMIT: '10000',`,
    `      ANONYMOUS_BURST_CAPACITY: '10000',`,
    `      ANONYMOUS_BURST_REFILL_RATE: '10000',`,
    `      OCI_NAMESPACE: 'axvym6vk8g7i',`,
    `      STORAGE_SIGNING_SECRET: 'test-secure-storage-signing-secret',`,
    `      S3_SIGNING_SECRET: 'test-secure-s3-signing-secret',`,
    `      QPDF_RUNNER: 'off',`,
    `    },`,
    `    setupFiles: [path.resolve(ROOT, 'tests/helpers/isolated-retention-ledger.ts')],`,
    `  },`,
    `};`,
  ].join('\n');
  fs.writeFileSync(configPath, content, 'utf8');
  return configPath;
}

function killProcessGroup(child: ChildProcess): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to direct child kill if the process group already exited.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}

function runVitestSubprocess(
  rootDir: string,
  testFiles: readonly string[],
  timeoutMs: number,
  configPath?: string
): Promise<{ status: number | null; timedOut: boolean; durationMs: number }> {
  const vitestBin = path.join(rootDir, VITEST_BIN_REL);
  const args = ['run', '--maxWorkers=1', '--bail', '1', '--no-file-parallelism'];
  if (configPath) args.push('--config', configPath);
  args.push(...testFiles);

  const startedAt = Date.now();
  return new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const child = spawn(vitestBin, args, {
      cwd: rootDir,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true' },
    });

    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, timedOut, durationMs: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);
    timer.unref?.();

    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (timedOut) killProcessGroup(child);
      finish(code);
    });
  });
}

/** Runs baseline verification and every collected mutant for one target without modifying tracked files. */
export async function runMutationTarget(
  target: MutationTarget,
  options: { rootDir?: string; timeoutMs?: number; maxMutants?: number } = {}
): Promise<MutationTargetReport> {
  const rootDir = resolveRealPath(options.rootDir ?? path.resolve(__dirname, '..'));
  const timeoutMs = options.timeoutMs ?? DEFAULT_MUTANT_TIMEOUT_MS;
  const maxMutants = options.maxMutants ?? target.maxMutants ?? DEFAULT_MAX_MUTANTS_PER_TARGET;
  const sourceAbs = resolveRealPath(path.resolve(rootDir, target.sourceFile));
  const sourceText = fs.readFileSync(sourceAbs, 'utf8');

  const overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-mutation-'));
  const mutantPath = path.join(overlayDir, 'mutant.ts');
  const outcomes: MutantOutcome[] = [];
  const resolvedTestArgs = target.testFiles.map((f) => resolveRealPath(path.resolve(rootDir, f)));

  try {
    const baselineConfig = writeOverlayConfig(rootDir, overlayDir, target.testFiles);
    const baseline = await runVitestSubprocess(rootDir, resolvedTestArgs, timeoutMs * 2, baselineConfig);
    if (baseline.timedOut || baseline.status !== 0) {
      return {
        target,
        baselinePassed: false,
        total: 0,
        killed: 0,
        survived: 0,
        timedOut: 0,
        killRate: 0,
        passed: false,
        outcomes: [],
      };
    }

    const mutants = collectMutants(target.sourceFile, sourceText, maxMutants);
    const configPath = writeOverlayConfig(rootDir, overlayDir, target.testFiles, { targetAbs: sourceAbs, mutantPath });
    for (const mutant of mutants) {
      fs.writeFileSync(mutantPath, applyMutant(sourceText, mutant), 'utf8');
      const run = await runVitestSubprocess(rootDir, resolvedTestArgs, timeoutMs, configPath);
      const outcomeStatus: MutantOutcome['status'] = run.timedOut
        ? 'timeout'
        : run.status === 0
          ? 'survived'
          : 'killed';
      outcomes.push({ mutant, status: outcomeStatus, durationMs: run.durationMs });
    }
  } finally {
    fs.rmSync(overlayDir, { recursive: true, force: true });
  }

  const killed = outcomes.filter((o) => o.status === 'killed').length;
  const timedOut = outcomes.filter((o) => o.status === 'timeout').length;
  const survived = outcomes.filter((o) => o.status === 'survived').length;
  const total = outcomes.length;
  const killRate = total === 0 ? 0 : (killed + timedOut) / total;
  return {
    target,
    baselinePassed: true,
    total,
    killed,
    survived,
    timedOut,
    killRate,
    passed: total > 0 && killRate >= target.minKillRate,
    outcomes,
  };
}

export function parseCliTargets(argv: readonly string[]): MutationTarget[] {
  if (argv.length === 0) return [...DEFAULT_MUTATION_TARGETS];
  const requested: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg !== '--target') {
      throw new Error(`Unknown CLI argument "${arg}"`);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      throw new Error('--target requires a repository-relative source path');
    }
    requested.push(value);
    i += 1;
  }
  const matched = requested.flatMap((file) => {
    const found = DEFAULT_MUTATION_TARGETS.filter((t) => t.sourceFile === file);
    if (found.length === 0) throw new Error(`Unknown mutation target "${file}"`);
    return found;
  });
  return matched;
}

async function main(): Promise<void> {
  const targets = parseCliTargets(process.argv.slice(2));
  let allPassed = true;

  for (const target of targets) {
    const report = await runMutationTarget(target);
    const pct = (report.killRate * 100).toFixed(1);
    const reqPct = (target.minKillRate * 100).toFixed(1);
    const statusLabel = report.passed ? 'PASS' : 'FAIL';
    console.log(
      `[mutation] ${statusLabel} ${target.sourceFile}: killed=${report.killed} timeout=${report.timedOut} survived=${report.survived} total=${report.total} (${pct}% >= ${reqPct}%)`
    );
    if (!report.baselinePassed) {
      console.error(`[mutation] Baseline tests failed before mutation for ${target.sourceFile}`);
    }
    for (const entry of report.outcomes.filter((o) => o.status === 'survived')) {
      console.error(
        `  SURVIVED ${entry.mutant.id}: ${entry.mutant.original} -> ${entry.mutant.replacement}`
      );
    }
    if (!report.passed) allPassed = false;
  }

  if (!allPassed) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main().catch((err) => {
    console.error(`[mutation] ERROR ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
