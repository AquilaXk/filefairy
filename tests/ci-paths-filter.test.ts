import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  buildImportGraph,
  FULL_TEST_SHARDS,
  isDocsOnlyPath,
  loadPathsFilterConfig,
  MAX_CHANGED_PATHS,
  MAX_PATH_LENGTH,
  PathsFilterError,
  PATHS_FILTER_CONFIG_FILE,
  selectImpactedTests,
  validatePathsFilterConfig,
} from '../scripts/ci-paths-filter.mjs';
import { listShardedTests, loadDurations } from '../scripts/ci-test-shards.mjs';
import { skipUnless } from './helpers/strict-skip';

const ROOT = path.resolve(__dirname, '..');
const FILTER_CLI = path.join(ROOT, 'scripts', 'ci-paths-filter.mjs');
const SHARD_CLI = path.join(ROOT, 'scripts', 'ci-test-shards.mjs');
const CONFIG = loadPathsFilterConfig();
const GRAPH = buildImportGraph(ROOT);
const SHARDED = listShardedTests(ROOT);
const DURATIONS = loadDurations();

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function classify(paths: string[], options: { forceFull?: boolean; forceFullReason?: string } = {}) {
  return selectImpactedTests(paths, CONFIG, {
    root: ROOT,
    graph: GRAPH,
    shardedTests: SHARDED,
    durations: DURATIONS,
    ...options,
  });
}

describe('paths-filter configuration validation and bounds', () => {
  it('loads the repository paths-filter config with 8 full shards and a promotion threshold', () => {
    expect(PATHS_FILTER_CONFIG_FILE.endsWith(path.join('.github', 'ci', 'paths-filter.json'))).toBe(true);
    expect(CONFIG.fullTestShards).toBe(FULL_TEST_SHARDS);
    expect(CONFIG.fullTestShards).toBe(8);
    expect(CONFIG.fullPromoteShardThreshold).toBeGreaterThanOrEqual(5);
    expect(CONFIG.fullPromoteShardThreshold).toBeLessThanOrEqual(8);
  });

  it.each<[string, unknown, RegExp]>([
    ['non-object config', [], /must be an object/],
    ['wrong schemaVersion', { schemaVersion: 2 }, /schemaVersion/],
    ['out-of-range fullTestShards', { schemaVersion: 1, fullTestShards: 0 }, /fullTestShards/],
    ['invalid threshold', { schemaVersion: 1, fullTestShards: 8, fullPromoteShardThreshold: 9 }, /fullPromoteShardThreshold/],
    [
      'duplicate domain names',
      {
        schemaVersion: 1,
        fullTestShards: 8,
        fullPromoteShardThreshold: 7,
        barrierHubs: [],
        docsOnly: { directories: ['^docs/'], markdownPattern: '\\.md$', markdownInputDirectories: ['^src/'], generatedCodeDocs: ['^NOTICE$'] },
        fullScopePatterns: ['^package\\.json$'],
        domains: [
          { name: 'dup', match: '^a/', testPatterns: [], runConformance: false, runIntegration: false },
          { name: 'dup', match: '^b/', testPatterns: [], runConformance: false, runIntegration: false },
        ],
      },
      /unique lowercase kebab/,
    ],
    [
      'invalid regex pattern',
      {
        schemaVersion: 1,
        fullTestShards: 8,
        fullPromoteShardThreshold: 7,
        barrierHubs: [],
        docsOnly: { directories: ['^docs/'], markdownPattern: '\\.md$', markdownInputDirectories: ['^src/'], generatedCodeDocs: ['^NOTICE$'] },
        fullScopePatterns: ['[unclosed'],
        domains: [{ name: 'ok', match: '^a/', testPatterns: [], runConformance: false, runIntegration: false }],
      },
      /invalid/,
    ],
  ])('fails closed on %s with PathsFilterError', (_label, raw, expectedMessage) => {
    expect(() => validatePathsFilterConfig(raw)).toThrow(PathsFilterError);
    expect(() => validatePathsFilterConfig(raw)).toThrow(expectedMessage);
  });

  it('refuses oversized changed path lists and overly long paths fail-closed', () => {
    const tooMany = Array.from({ length: MAX_CHANGED_PATHS + 1 }, (_, i) => `docs/f-${i}.md`);
    expect(() => selectImpactedTests(tooMany, CONFIG, { graph: GRAPH, shardedTests: SHARDED, durations: DURATIONS })).toThrow(PathsFilterError);
    expect(() =>
      selectImpactedTests([`src/${'a'.repeat(MAX_PATH_LENGTH)}.ts`], CONFIG, { graph: GRAPH, shardedTests: SHARDED, durations: DURATIONS })
    ).toThrow(PathsFilterError);
  });
});

describe('docs-only and fail-open invariants', () => {
  it.each(['README.md', 'CHANGELOG.md', 'docs/deploy-oci.md', 'docs/operations/alerts.md', 'native/qpdf-runner/README.md'])(
    'treats %s as docs-only with zero heavy shards',
    (file) => {
      expect(isDocsOnlyPath(file, CONFIG.docsOnly)).toBe(true);
      const res = classify([file]);
      expect(res.code).toBe(false);
      expect(res.scope).toBe('none');
      expect(res.shardCount).toBe(0);
      expect(res.testShards).toEqual([1]);
      expect(res.conformanceRun).toBe(false);
      expect(res.integrationRun).toBe(false);
      expect(res.coverageRun).toBe(false);
    }
  );

  it.each(['docs/legal/privacy.en.md', 'docs/legal/terms.ko.md', 'THIRD_PARTY_NOTICES.md', 'docs/configuration.md', 'docs/licensing.md'])(
    'never treats generated or legal doc %s as docs-only',
    (file) => {
      expect(isDocsOnlyPath(file, CONFIG.docsOnly)).toBe(false);
      const res = classify([file]);
      expect(res.code).toBe(true);
      expect(res.shardCount).toBeGreaterThanOrEqual(1);
    }
  );

  it('fails open to full mode on empty diff, forceFull, core hub files, and unclassified paths', () => {
    for (const [label, res] of [
      ['empty diff', classify([])],
      ['forced full', classify(['README.md'], { forceFull: true, forceFullReason: 'scheduled-full' })],
      ['package.json', classify(['package.json'])],
      ['ci.yml', classify(['.github/workflows/ci.yml'])],
      ['ci-setup action', classify(['.github/actions/ci-setup/install-tools.sh'])],
      ['registry.ts', classify(['src/lib/registry.ts'])],
      ['packages/internal/src/conversion-errors.ts', classify(['packages/internal/src/conversion-errors.ts'])],
      ['packages/filefairy-format-signatures/src/format-signatures.ts', classify(['packages/filefairy-format-signatures/src/format-signatures.ts'])],
      ['dispatch.ts', classify(['src/lib/conversions/dispatch.ts'])],
      ['output-check.ts', classify(['src/lib/conversions/output-check.ts'])],
      ['process-sandbox.ts', classify(['src/lib/security/process-sandbox.ts'])],
      ['Dockerfile.worker', classify(['Dockerfile.worker'])],
      ['unclassified top-level file', classify(['brand-new-root-config.toml'])],
    ] as const) {
      expect(res.code, label).toBe(true);
      expect(res.scope, label).toBe('full');
      expect(res.shardCount, label).toBe(8);
      expect(res.testShards, label).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(res.conformanceRun, label).toBe(true);
      expect(res.integrationRun, label).toBe(true);
      expect(res.coverageRun, label).toBe(true);
      expect(res.testFiles, label).toEqual(SHARDED);
    }
  });
});

describe('domain impact scoping and job gating', () => {
  it('scopes a unit test-only change to 1 shard without conformance, integration, or coverage', () => {
    const res = classify(['tests/ci-workflows.test.ts']);
    expect(res.scope).toBe('scoped');
    expect(res.shardCount).toBe(1);
    expect(res.testShards).toEqual([1]);
    expect(res.testFiles).toContain('tests/ci-workflows.test.ts');
    expect(res.conformanceRun).toBe(false);
    expect(res.integrationRun).toBe(false);
    expect(res.coverageRun).toBe(false);
  });

  it('enables integration for Redis-registered test files even when their filename omits -redis', () => {
    const res = classify(['tests/erase-account.test.ts']);
    expect(res.scope).toBe('scoped');
    expect(res.integrationRun).toBe(true);
    expect(res.conformanceRun).toBe(false);
    expect(res.testFiles).toContain('tests/erase-account.test.ts');
  });

  it('enables integration for S3 and Parquet integration tests while still selecting sharded companion tests', () => {
    const s3 = classify(['tests/s3-minio-integration.test.ts']);
    expect(s3.scope).toBe('scoped');
    expect(s3.integrationRun).toBe(true);
    expect(s3.conformanceRun).toBe(false);
    expect(s3.testFiles).toContain('tests/s3-storage-adapter.test.ts');

    const pq = classify(['tests/parquet-writer-conformance.test.ts']);
    expect(pq.scope).toBe('scoped');
    expect(pq.integrationRun).toBe(true);
    expect(pq.conformanceRun).toBe(false);
    expect(pq.testFiles).toContain('tests/parquet-codec.test.ts');
  });

  it('scopes UI/i18n/legal asset changes to affected tests including literal asset readers and skips conformance and integration', () => {
    const msg = classify(['messages/ko.json']);
    expect(msg.scope).toBe('scoped');
    expect(msg.conformanceRun).toBe(false);
    expect(msg.integrationRun).toBe(false);
    expect(msg.testFiles).toContain('tests/i18n-messages.test.ts');
    expect(msg.testFiles).toContain('tests/web-font-licenses.test.ts');

    const legal = classify(['docs/legal/terms.ko.md']);
    expect(legal.scope).toBe('scoped');
    expect(legal.conformanceRun).toBe(false);
    expect(legal.integrationRun).toBe(false);
    expect(legal.testFiles).toContain('tests/legal-pages.test.ts');
    expect(legal.testFiles).toContain('tests/web-font-licenses.test.ts');
  });

  it('scopes SDK and deploy-ops changes without triggering conformance or integration', () => {
    const sdk = classify(['sdk/typescript/src/client.ts']);
    expect(sdk.scope).toBe('scoped');
    expect(sdk.conformanceRun).toBe(false);
    expect(sdk.integrationRun).toBe(false);
    expect(sdk.shardCount).toBe(1);
    expect(sdk.testFiles).toContain('tests/sdk-compatibility-and-coverage.test.ts');

    for (const pkgPath of [
      'packages/filefairy-archive/src/index.ts',
      'packages/filefairy-archive/README.md',
      'packages/filefairy-subtitles/package.json',
      'scripts/build-feature-package.mjs',
    ]) {
      const pkgScope = classify([pkgPath]);
      expect(pkgScope.code, pkgPath).toBe(true);
      expect(pkgScope.scope, pkgPath).toBe('scoped');
      expect(pkgScope.conformanceRun, pkgPath).toBe(false);
      expect(pkgScope.integrationRun, pkgPath).toBe(false);
      expect(pkgScope.testFiles, pkgPath).toContain('tests/feature-packages.test.ts');
    }

    const deploy = classify(['deploy/oci/nginx-easyconvert.conf', 'docker-compose.prod.yml']);
    expect(deploy.scope).toBe('scoped');
    expect(deploy.conformanceRun).toBe(false);
    expect(deploy.integrationRun).toBe(false);
    expect(deploy.testFiles).toContain('tests/oci-deploy.test.ts');
    expect(deploy.testFiles).toContain('tests/compose-hardening.test.ts');
  });

  it('runs integration but skips conformance on API/billing/auth changes', () => {
    const billing = classify(['src/lib/billing/parse-money.ts']);
    expect(billing.scope).toBe('scoped');
    expect(billing.conformanceRun).toBe(false);
    expect(billing.integrationRun).toBe(true);
    expect(billing.shardCount).toBeLessThan(8);
  });

  it('runs conformance (and integration when archive/data) on scoped conversion engine changes', () => {
    const cad = classify(['src/lib/conversions/cad-dwf-writer.ts']);
    expect(cad.scope).toBe('scoped');
    expect(cad.conformanceRun).toBe(true);
    expect(cad.integrationRun).toBe(false);
    expect(cad.shardCount).toBeLessThan(8);
    expect(cad.testFiles).toContain('tests/cad-dwf-writer.test.ts');

    const arch = classify(['src/lib/conversions/zstd-encoder.ts']);
    expect(arch.scope).toBe('scoped');
    expect(arch.conformanceRun).toBe(true);
    expect(arch.integrationRun).toBe(true);
    expect(arch.shardCount).toBeLessThan(8);
  });

  it('runs both conformance and integration when graph/conversion bridge files change', () => {
    const bridge = classify(['src/lib/queue/graph/node-executor.ts']);
    expect(bridge.scope).toBe('scoped');
    expect(bridge.conformanceRun).toBe(true);
    expect(bridge.integrationRun).toBe(true);
  });

  it('resolves all conditional #intl package imports so react-server.tsx reaches #intl consumers', () => {
    const reactServerImporters = GRAPH.reverseImports.get('src/lib/i18n/react-server.tsx');
    expect(reactServerImporters && reactServerImporters.size).toBeGreaterThan(0);
    const res = classify(['src/lib/i18n/react-server.tsx']);
    expect(res.scope).toBe('scoped');
    expect(res.testFiles.length).toBeGreaterThan(50);
  });

  it('honors custom config.fullTestShards in full fallback results', () => {
    const customConfig = { ...CONFIG, fullTestShards: 6, fullPromoteShardThreshold: 5 };
    const res = selectImpactedTests([], customConfig, {
      root: ROOT,
      graph: GRAPH,
      shardedTests: SHARDED,
      durations: DURATIONS,
    });
    expect(res.scope).toBe('full');
    expect(res.shardCount).toBe(6);
    expect(res.testShards).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('clamps shardCount to testFiles.length so no shard is ever empty', () => {
    const syntheticDurations = { 'tests/heavy-a.test.ts': 5000, 'tests/heavy-b.test.ts': 5000 };
    const tinySharded = ['tests/heavy-a.test.ts', 'tests/heavy-b.test.ts'];
    const emptyGraph = { reverseImports: new Map(), testSources: new Map() };
    const res = selectImpactedTests(['tests/heavy-a.test.ts', 'tests/heavy-b.test.ts'], CONFIG, {
      graph: emptyGraph,
      shardedTests: tinySharded,
      durations: syntheticDurations,
    });
    expect(res.scope).toBe('scoped');
    expect(res.shardCount).toBe(2);
    expect(res.testShards).toEqual([1, 2]);
  });
});

describe('CLI integration with ci-paths-filter.mjs and ci-test-shards.mjs --impacted', () => {
  it('prints key=value outputs and supports --full', () => {
    const full = spawnSync('node', [FILTER_CLI, '--full', '--reason', 'manual-full'], { encoding: 'utf-8' });
    expect(full.status, full.stderr).toBe(0);
    expect(full.stdout).toContain('code=true\n');
    expect(full.stdout).toContain('test_scope=full\n');
    expect(full.stdout).toContain('test_shards=[1,2,3,4,5,6,7,8]\n');
    expect(full.stdout).toContain('conformance_run=true\n');
    expect(full.stdout).toContain('integration_run=true\n');
    expect(full.stdout).toContain('coverage_run=true\n');

    const scoped = spawnSync('node', [FILTER_CLI], { input: 'tests/ci-workflows.test.ts\n', encoding: 'utf-8' });
    expect(scoped.status, scoped.stderr).toBe(0);
    expect(scoped.stdout).toContain('test_scope=scoped\n');
    expect(scoped.stdout).toContain('test_shards=[1]\n');
    expect(scoped.stdout).toContain('coverage_run=false\n');
  });

  it('partitions impacted tests disjointly across all dynamic shards via ci-test-shards.mjs --impacted', () => {
    const input = 'src/lib/billing/parse-money.ts\n';
    const meta = spawnSync('node', [FILTER_CLI, '--json'], { input, encoding: 'utf-8' });
    expect(meta.status, meta.stderr).toBe(0);
    const parsed = JSON.parse(meta.stdout) as { shardCount: number; testFiles: string[] };
    expect(parsed.shardCount).toBeGreaterThanOrEqual(1);
    const collected: string[] = [];
    for (let i = 1; i <= parsed.shardCount; i += 1) {
      const shardRun = spawnSync('node', [SHARD_CLI, String(i), String(parsed.shardCount), '--impacted'], {
        input,
        encoding: 'utf-8',
      });
      expect(shardRun.status, shardRun.stderr).toBe(0);
      const files = shardRun.stdout.trim().split('\n').filter(Boolean);
      expect(files.length).toBeGreaterThan(0);
      collected.push(...files);
    }
    expect(collected.sort()).toEqual([...parsed.testFiles].sort());
  });

  it('refuses --impacted when docs-only input yields zero test files, stdin is empty, or full fallback mismatches shard count', () => {
    const docsRun = spawnSync('node', [SHARD_CLI, '1', '1', '--impacted'], {
      input: 'README.md\n',
      encoding: 'utf-8',
    });
    expect(docsRun.status).toBe(1);
    expect(docsRun.stderr).toContain('no test files');

    const emptyRun = spawnSync('node', [SHARD_CLI, '1', '1', '--impacted'], {
      input: '\n',
      encoding: 'utf-8',
    });
    expect(emptyRun.status).toBe(1);
    expect(emptyRun.stderr).toContain('at least one changed path');

    const mismatchRun = spawnSync('node', [SHARD_CLI, '1', '2', '--impacted'], {
      input: 'package.json\n',
      encoding: 'utf-8',
    });
    expect(mismatchRun.status).toBe(1);
    expect(mismatchRun.stderr).toContain('promoted to full');
  });
});

describe('the scope step of ci.yml executed on real git history', () => {
  const gitOk = spawnSync('git', ['--version'], { encoding: 'utf-8' }).status === 0;
  const bashOk = spawnSync('bash', ['--version'], { encoding: 'utf-8' }).status === 0;
  const ci = parse(readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8')) as {
    jobs: { changes: { env: Record<string, string>; steps: Array<{ id?: string; run?: string }> } };
  };
  const filterEnv = ci.jobs.changes.env;
  const filterScript = ci.jobs.changes.steps.find((step) => step.id === 'filter')?.run ?? '';
  const scopeScript = ci.jobs.changes.steps.find((step) => step.id === 'scope')?.run ?? '';

  function runChangesSteps(
    files: string[],
    envOverrides: Record<string, string>,
    options: { shallow?: boolean } = {}
  ): { filter: Record<string, string>; scope: Record<string, string> } {
    const origin = mkdtempSync(path.join(tmpdir(), 'ci-scope-origin-'));
    const checkout = mkdtempSync(path.join(tmpdir(), 'ci-scope-checkout-'));
    tempDirs.push(origin, checkout);
    const runGit = (cwd: string, args: string[]): string => {
      const res = spawnSync('git', ['-C', cwd, '-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        encoding: 'utf-8',
      });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
      return res.stdout.trim();
    };
    runGit(origin, ['init', '-q', '-b', 'main']);
    runGit(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    mkdirSync(path.join(origin, 'scripts'), { recursive: true });
    mkdirSync(path.join(origin, '.github', 'ci'), { recursive: true });
    mkdirSync(path.join(origin, 'tests'), { recursive: true });
    cpSync(path.join(ROOT, 'scripts', 'ci-paths-filter.mjs'), path.join(origin, 'scripts', 'ci-paths-filter.mjs'));
    cpSync(path.join(ROOT, 'scripts', 'ci-test-shards.mjs'), path.join(origin, 'scripts', 'ci-test-shards.mjs'));
    cpSync(path.join(ROOT, 'scripts', 'run-redis-tests.mjs'), path.join(origin, 'scripts', 'run-redis-tests.mjs'));
    cpSync(path.join(ROOT, '.github', 'ci', 'paths-filter.json'), path.join(origin, '.github', 'ci', 'paths-filter.json'));
    cpSync(path.join(ROOT, '.github', 'ci', 'test-durations.json'), path.join(origin, '.github', 'ci', 'test-durations.json'));
    writeFileSync(path.join(origin, 'tests', 'sample.test.ts'), 'export {};\n');
    writeFileSync(path.join(origin, 'README.md'), 'base\n');
    runGit(origin, ['add', '.']);
    runGit(origin, ['commit', '-q', '-m', 'base']);
    const baseSha = runGit(origin, ['rev-parse', 'HEAD']);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(origin, file)), { recursive: true });
      writeFileSync(path.join(origin, file), `// ${file}\n`);
    }
    if (files.length > 0) {
      runGit(origin, ['add', '.']);
      runGit(origin, ['commit', '-q', '-m', 'change']);
    }
    const cloneArgs = options.shallow ? ['clone', '-q', '--depth=1', `file://${origin}`, checkout] : ['clone', '-q', origin, checkout];
    runGit(origin, cloneArgs);

    const parseOutput = (filePath: string) =>
      Object.fromEntries(
        readFileSync(filePath, 'utf-8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );

    const filterOut = path.join(checkout, 'filter-output.txt');
    writeFileSync(filterOut, '');
    const filterRes = spawnSync('bash', ['-c', filterScript], {
      cwd: checkout,
      encoding: 'utf-8',
      env: {
        ...process.env,
        ...filterEnv,
        EVENT_NAME: 'push',
        INPUT_SCOPE: '',
        PR_BASE_SHA: baseSha,
        PUSH_BEFORE_SHA: baseSha,
        GITHUB_OUTPUT: filterOut,
        ...envOverrides,
      },
    });
    expect(filterRes.status, filterRes.stderr).toBe(0);
    const filterParsed = parseOutput(filterOut);

    const scopeOut = path.join(checkout, 'scope-output.txt');
    writeFileSync(scopeOut, '');
    const scopeRes = spawnSync('bash', ['-c', scopeScript], {
      cwd: checkout,
      encoding: 'utf-8',
      env: {
        ...process.env,
        EVENT_NAME: 'push',
        INPUT_SCOPE: '',
        CODE_CHANGED: filterParsed.code ?? 'true',
        PR_BASE_SHA: baseSha,
        PUSH_BEFORE_SHA: baseSha,
        GITHUB_OUTPUT: scopeOut,
        ...envOverrides,
      },
    });
    expect(scopeRes.status, scopeRes.stderr).toBe(0);
    return { filter: filterParsed, scope: parseOutput(scopeOut) };
  }

  const runScopeStep = (files: string[], envOverrides: Record<string, string>) =>
    runChangesSteps(files, envOverrides, { shallow: true }).scope;

  it.skipIf(skipUnless('git and bash', gitOk && bashOk))('resolves parent SHA on depth-1 shallow clones for workflow_dispatch scope=changed (both code and docs-only)', () => {
    const codeRun = runChangesSteps(
      ['tests/sample.test.ts'],
      { EVENT_NAME: 'workflow_dispatch', INPUT_SCOPE: 'changed', PUSH_BEFORE_SHA: '', PR_BASE_SHA: '' },
      { shallow: true }
    );
    expect(codeRun.filter.code).toBe('true');
    expect(codeRun.scope.test_scope).toBe('scoped');
    expect(codeRun.scope.test_shards).toBe('[1]');
    expect(codeRun.scope.base_sha).toMatch(/^[0-9a-f]{40}$/);

    const docsRun = runChangesSteps(
      ['docs/guide.md'],
      { EVENT_NAME: 'workflow_dispatch', INPUT_SCOPE: 'changed', PUSH_BEFORE_SHA: '', PR_BASE_SHA: '' },
      { shallow: true }
    );
    expect(docsRun.filter.code).toBe('false');
    expect(docsRun.scope).toMatchObject({
      test_scope: 'none',
      test_shards: '[1]',
      conformance_run: 'false',
      integration_run: 'false',
      coverage_run: 'false',
      base_sha: '',
    });
  });

  it.skipIf(skipUnless('git and bash', gitOk && bashOk))('forces full 8-shard sweep on schedule and manual full workflow_dispatch', () => {
    const sched = runScopeStep(['tests/sample.test.ts'], { EVENT_NAME: 'schedule', PUSH_BEFORE_SHA: '' });
    expect(sched).toMatchObject({
      test_scope: 'full',
      test_shards: '[1,2,3,4,5,6,7,8]',
      conformance_run: 'true',
      integration_run: 'true',
      coverage_run: 'true',
      base_sha: '',
    });

    const manual = runScopeStep(['tests/sample.test.ts'], { EVENT_NAME: 'workflow_dispatch', INPUT_SCOPE: 'full', PUSH_BEFORE_SHA: '' });
    expect(manual).toMatchObject({
      test_scope: 'full',
      test_shards: '[1,2,3,4,5,6,7,8]',
      conformance_run: 'true',
      integration_run: 'true',
      coverage_run: 'true',
      base_sha: '',
    });
  });

  it.skipIf(skipUnless('git and bash', gitOk && bashOk))('produces scoped 1-shard outputs on narrow push and skips all on docs-only', () => {
    const scoped = runScopeStep(['tests/sample.test.ts'], { EVENT_NAME: 'push', CODE_CHANGED: 'true' });
    expect(scoped.test_scope).toBe('scoped');
    expect(scoped.test_shards).toBe('[1]');
    expect(scoped.conformance_run).toBe('false');
    expect(scoped.integration_run).toBe('false');
    expect(scoped.coverage_run).toBe('false');
    expect(scoped.base_sha).toMatch(/^[0-9a-f]{40}$/);

    const docs = runScopeStep(['docs/guide.md'], { EVENT_NAME: 'push', CODE_CHANGED: 'false' });
    expect(docs).toMatchObject({
      test_scope: 'none',
      test_shards: '[1]',
      conformance_run: 'false',
      integration_run: 'false',
      coverage_run: 'false',
      base_sha: '',
    });
  });

  it.skipIf(skipUnless('git and bash', gitOk && bashOk))('fails open to full when base SHA is missing or zero', () => {
    const missing = runScopeStep(['tests/sample.test.ts'], { EVENT_NAME: 'push', PUSH_BEFORE_SHA: '0'.repeat(40) });
    expect(missing).toMatchObject({
      test_scope: 'full',
      test_shards: '[1,2,3,4,5,6,7,8]',
      conformance_run: 'true',
      integration_run: 'true',
      coverage_run: 'true',
      base_sha: '',
    });
  });
});
