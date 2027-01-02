import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { listShardedTests } from '../scripts/ci-test-shards.mjs';
import { skipUnless } from './helpers/strict-skip';

/**
 * The CI workflows are read as YAML; the rules they must follow (one run per pull request, a timeout on every
 * job, no timing suites in the pull request gate, pinned actions, a nightly run that reports its failures) are
 * written out here, not taken from the files under test. The two shell steps that decide what runs (the
 * documentation filter and the `verify` gate) are executed against real git repositories and result sets.
 */

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Job {
  name?: string;
  'runs-on'?: unknown;
  uses?: string;
  needs?: string | string[];
  if?: string;
  'timeout-minutes'?: number;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  environment?: { name?: string; url?: string };
  services?: Record<string, unknown>;
  strategy?: { matrix?: Record<string, unknown[]> };
  steps: Step[];
}

interface Workflow {
  on: Record<string, unknown>;
  env?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: string | boolean };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const SETUP_ACTION = path.join(ROOT, '.github', 'actions', 'ci-setup', 'action.yml');
const read = (file: string): string => readFileSync(file, 'utf-8');
const ciText = read(path.join(WORKFLOWS, 'ci.yml'));
const e2eText = read(path.join(WORKFLOWS, 'e2e-browser.yml'));
const nightlyText = read(path.join(WORKFLOWS, 'nightly.yml'));
const regressionText = read(path.join(WORKFLOWS, 'regression-corpus.yml'));
const uptimeText = read(path.join(WORKFLOWS, 'uptime.yml'));
const docsText = read(path.join(WORKFLOWS, 'deploy-docs.yml'));
const probeText = read(path.join(WORKFLOWS, 'production-probe.yml'));
const publishSdkText = read(path.join(WORKFLOWS, 'publish-sdk.yml'));
const rerunText = read(path.join(WORKFLOWS, 'rerun-unacquired.yml'));
const setupText = read(SETUP_ACTION);
const TEST_SAMPLES_ACTION = './.github/actions/test-samples';
const testSamples = parse(read(path.join(ROOT, '.github', 'actions', 'test-samples', 'action.yml'))) as { runs: { steps: Step[] } };
const runsVitest = (step: Step): boolean => (step.run ?? '').includes('vitest run');
const fetchesTestSamplesBeforeVitest = (steps: Step[]): boolean => {
  const fetchAt = steps.findIndex((step) => step.uses === TEST_SAMPLES_ACTION);
  return fetchAt > -1 && fetchAt < steps.findIndex(runsVitest);
};
const ci = parse(ciText) as Workflow;
const e2e = parse(e2eText) as Workflow;
const nightly = parse(nightlyText) as Workflow;
const regression = parse(regressionText) as Workflow;
const uptimeWorkflow = parse(uptimeText) as Workflow;
const docsWorkflow = parse(docsText) as Workflow & { on: { push: { branches: string[]; paths: string[] } } };
const probeWorkflow = parse(probeText) as Workflow;
const publishSdkWorkflow = parse(publishSdkText) as Workflow;
const rerunWorkflow = parse(rerunText) as Workflow;
const setup = parse(setupText) as { inputs?: Record<string, { default?: string; required?: boolean }>; runs: { steps: Step[] } };

/** The longest a job may be allowed to run: a hung job must not hold a runner for hours. */
const MAX_JOB_TIMEOUT_MINUTES = 60;
/** Full-mode weekly regression-corpus shards run 24-way with a 90-minute ceiling for slow-tail PDFs. */
const MAX_REGRESSION_JOB_TIMEOUT_MINUTES = 90;
const FULL_SHA = /^[0-9a-f]{40}$/;
const SHA_PINNED_COMMENT = /^uses:\s*\S+@[0-9a-f]{40}\s+#\s*v\d+(\.\d+)*\s*$/;

function stepsOf(workflow: Workflow): Array<{ job: string; step: Step }> {
  return Object.entries(workflow.jobs).flatMap(([job, definition]) => (definition.steps ?? []).map((step) => ({ job, step })));
}

function stepRun(workflow: Workflow, job: string, id: string): string {
  const step = workflow.jobs[job].steps.find((candidate) => candidate.id === id || candidate.name === id);
  if (!step?.run) throw new Error(`no run step ${id} in ${job}`);
  return step.run;
}

describe('concurrency and triggers of ci.yml', () => {
  it('keys the group on the pull request number and cancels only pull request runs', () => {
    expect(ci.concurrency?.group).toBe('${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}');
    expect(ci.concurrency?.['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
  });

  it('runs on every push to main, on pull requests, on daily full schedule, and by manual dispatch', () => {
    expect(ci.on.push).toEqual({ branches: ['main'] });
    // No label decides a verdict of this workflow, so a label change does not run it again.
    expect(ci.on.pull_request).toEqual({ branches: ['main'], types: ['opened', 'synchronize', 'reopened'] });
    expect(ci.on.schedule).toEqual([{ cron: '17 4 * * *' }]);
    expect('workflow_dispatch' in ci.on).toBe(true);
  });

  it('reads the repository and nothing else', () => {
    expect(ci.permissions).toEqual({ contents: 'read' });
  });
});

describe.each([
  ['ci.yml', ci, MAX_JOB_TIMEOUT_MINUTES],
  ['e2e-browser.yml', e2e, MAX_JOB_TIMEOUT_MINUTES],
  ['nightly.yml', nightly, MAX_JOB_TIMEOUT_MINUTES],
  ['publish-sdk.yml', publishSdkWorkflow, MAX_JOB_TIMEOUT_MINUTES],
  ['regression-corpus.yml', regression, MAX_REGRESSION_JOB_TIMEOUT_MINUTES],
  ['rerun-unacquired.yml', rerunWorkflow, MAX_JOB_TIMEOUT_MINUTES],
])('jobs of %s', (_name, workflow, maxTimeoutMinutes) => {
  it('has a timeout-minutes on every job that runs steps (a job that calls a workflow gets its limit from the called one)', () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (job.uses !== undefined) continue;
      const minutes = job['timeout-minutes'];
      expect(typeof minutes, `${name} needs timeout-minutes`).toBe('number');
      expect(minutes, name).toBeGreaterThan(0);
      expect(minutes, name).toBeLessThanOrEqual(maxTimeoutMinutes);
    }
  });
});

describe('the pull request workflow', () => {
  it('does not run the timing suites', () => {
    for (const { job, step } of stepsOf(ci)) {
      expect(step.run ?? '', `${job}: ${step.name}`).not.toMatch(/\.perf\.test|perf suites|--no-file-parallelism/i);
      expect(step.name ?? '', job).not.toMatch(/performance/i);
    }
  });

  it('runs the conformance gate in parts and the other suites in duration-balanced dynamic shards', () => {
    expect(ci.jobs.tests.strategy?.matrix?.shard).toBe('${{ fromJSON(needs.changes.outputs.test_shards) }}');
    expect(ci.jobs.conformance.strategy?.matrix?.part).toEqual([1, 2, 3, 4]);
    const run = stepRun(ci, 'tests', 'Run unit and integration tests');
    expect(run).toContain('scripts/ci-test-shards.mjs');
    expect(run).not.toContain('--shard');
  });

  it('runs the Parquet writer conformance in strict mode on a Node.js with zstd in node:zlib (22.15 or newer), and in no shard', () => {
    const file = 'tests/parquet-writer-conformance.test.ts';
    expect(listShardedTests(), 'the strict-mode run is the only run of the ZSTD rows').not.toContain(file);
    const steps = ci.jobs.integration.steps;
    const at = steps.findIndex((step) => (step.run ?? '').includes(file));
    expect(at, 'a step of the integration job runs the file').toBeGreaterThan(-1);
    expect(steps[at].env?.ORACLE_STRICT_MODE).toBe('1');
    const nodeSteps = steps.slice(0, at).filter((step) => String(step.uses ?? '').startsWith('actions/setup-node@'));
    expect(nodeSteps, 'one Node.js setup serves every step of the job, the worker runtime').toHaveLength(1);
    expect(Number(nodeSteps[0]?.with?.['node-version']), 'the Node.js setup before the step').toBeGreaterThanOrEqual(22);
  });

  it('verifies all five multi-language SDK runtimes before running sharded tests in strict mode', () => {
    expect(listShardedTests()).toContain('tests/sdk-multilang.test.ts');
    const steps = ci.jobs.tests.steps;
    const verifyAt = steps.findIndex((step) => step.name === 'Verify multi-language SDK runtimes');
    const vitestAt = steps.findIndex((step) => step.name === 'Run unit and integration tests');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeLessThan(vitestAt);
    const run = steps[verifyAt].run ?? '';
    for (const cmd of ['javac -version', 'java -version', 'ruby -v', 'go version', 'php -v', 'dotnet --version']) {
      expect(run, `runtime check missing ${cmd}`).toContain(cmd);
    }
    expect(steps[vitestAt].env?.ORACLE_STRICT_MODE).toBe('1');
  });

  it('does not install the test tools for the static gates and runs Semgrep strictly over src, scripts, deploy, and Dockerfiles', () => {
    const uses = ci.jobs.checks.steps.map((step) => step.uses ?? '');
    expect(uses).not.toContain('./.github/actions/ci-setup');
    expect(ci.jobs.checks.steps.map((step) => step.run)).toEqual(
      expect.arrayContaining([
        'npm run guard:anti-cheat',
        'npm run guard:api-surface',
        'npm run guard:code-smells',
        'npm run guard:lockfile',
        'npm run lint',
        'npm run build',
      ])
    );
    const semgrep = ci.jobs.checks.steps.find((step) => (step.run ?? '').includes('semgrep scan'));
    expect(semgrep).toBeDefined();
    expect(semgrep!.run).toMatch(/semgrep\/semgrep:[0-9.]+@sha256:[0-9a-f]{64}/);
    expect(semgrep!.run).toContain('Dockerfile Dockerfile.*');
    expect(semgrep!.run).toContain('--strict');
    expect(semgrep!.run).toContain('--config p/dockerfile');
    expect(semgrep!.run).toContain('--timeout 120');
    expect(semgrep!.run).toContain('--error');
    expect(semgrep!.run).toContain('/src/src /src/scripts /src/deploy');
    expect(semgrep!.run).toContain('/dockerfiles');
  });

  it('gives the heavy jobs a dependency on the change filter and gates them on its verdict', () => {
    for (const name of ['checks', 'integration', 'package-tarballs']) expect(ci.jobs[name].needs, name).toBe('changes');
    expect(ci.jobs['package-runtime-matrix'].needs).toEqual(['changes', 'package-tarballs']);
    // The suites that convert pictures also wait for the libvips build of the worker image.
    for (const name of ['tests', 'conformance']) expect(ci.jobs[name].needs, name).toEqual(['changes', 'sharp-libvips']);
    expect(ci.jobs.coverage.needs).toEqual(['changes', 'tests', 'conformance', 'integration']);
    for (const name of ['checks', 'tests']) {
      expect(ci.jobs[name].if, name).toBe("needs.changes.outputs.code == 'true'");
    }
    for (const name of ['package-tarballs', 'package-runtime-matrix']) {
      expect(ci.jobs[name].if, name).toBe("needs.changes.outputs.sdk == 'true' || needs.changes.outputs.feature_packages == 'true'");
    }
    expect(ci.jobs['package-runtime-matrix'].strategy?.matrix?.['node-version']).toEqual(['20', '22', '24']);
    expect(ci.jobs.conformance.if).toBe("needs.changes.outputs.conformance_run == 'true'");
    expect(ci.jobs.integration.if).toBe("needs.changes.outputs.integration_run == 'true'");
    expect(ci.jobs.coverage.if).toBe("needs.changes.outputs.coverage_run == 'true'");
  });

  it('collects V8 LCOV coverage in every test shard, conformance part, and integration suite on full sweeps and merges all 13 shards in the coverage job', () => {
    const pathsFilterConfig = JSON.parse(read(path.join(ROOT, '.github', 'ci', 'paths-filter.json'))) as { fullTestShards: number };
    const testShardCount = pathsFilterConfig.fullTestShards;
    const conformancePartCount = ci.jobs.conformance.strategy?.matrix?.part?.length ?? 0;
    const integrationShardCount = 1;
    const expectedShardCount = testShardCount + conformancePartCount + integrationShardCount;
    expect(expectedShardCount).toBe(13);

    const testRun = stepRun(ci, 'tests', 'Run unit and integration tests');
    expect(testRun).toContain('--coverage --coverage.reporter=lcovonly --coverage.reportsDirectory="$COVERAGE_DIR"');
    expect(testRun).toContain('mv "$COVERAGE_DIR/lcov.info" "$COVERAGE_DIR/lcov-tests-$SHARD.info"');
    const testUpload = ci.jobs.tests.steps.find((step) => step.name === 'Upload shard LCOV coverage');
    expect(testUpload?.if).toBe("needs.changes.outputs.coverage_run == 'true'");
    expect(testUpload?.with?.name).toBe('coverage-shard-tests-${{ matrix.shard }}');
    expect(testUpload?.with?.path).toBe('${{ runner.temp }}/coverage-tests-${{ matrix.shard }}/lcov-tests-${{ matrix.shard }}.info');
    expect(testUpload?.with?.['if-no-files-found']).toBe('error');

    const confRun = stepRun(ci, 'conformance', 'Run the registry conformance gate');
    expect(confRun).toContain('--coverage --coverage.reporter=lcovonly --coverage.reportsDirectory="$COVERAGE_DIR"');
    expect(confRun).toContain('mv "$COVERAGE_DIR/lcov.info" "$COVERAGE_DIR/lcov-conformance-$PART.info"');
    const confUpload = ci.jobs.conformance.steps.find((step) => step.name === 'Upload conformance part LCOV coverage');
    expect(confUpload?.if).toBe("needs.changes.outputs.coverage_run == 'true'");
    expect(confUpload?.with?.name).toBe('coverage-shard-conformance-${{ matrix.part }}');
    expect(confUpload?.with?.path).toBe('${{ runner.temp }}/coverage-conformance-${{ matrix.part }}/lcov-conformance-${{ matrix.part }}.info');
    expect(confUpload?.with?.['if-no-files-found']).toBe('error');

    const s3Run = stepRun(ci, 'integration', 'Run the S3 storage tests against the real server');
    expect(s3Run).toContain('--coverage --coverage.reporter=lcovonly --coverage.reportsDirectory="$COVERAGE_DIR"');
    expect(s3Run).toContain('mv "$COVERAGE_DIR/lcov.info" "$COVERAGE_PARTS_DIR/lcov-integration-s3.info"');
    expect(s3Run).toContain('else\n  npx --no-install vitest run tests/s3-minio-integration.test.ts tests/s3-object-client.test.ts\nfi');
    const archiveRun = stepRun(ci, 'integration', 'Run archive tests against pinned 7-Zip');
    expect(archiveRun).toContain('--coverage --coverage.reporter=lcovonly --coverage.reportsDirectory="$COVERAGE_DIR"');
    expect(archiveRun).toContain('mv "$COVERAGE_DIR/lcov.info" "$COVERAGE_PARTS_DIR/lcov-integration-archive.info"');
    const redisRun = stepRun(ci, 'integration', 'Run Redis-mode queue tests');
    expect(redisRun).toContain('node scripts/ci-run-redis-tests.mjs --coverage-out "$COVERAGE_PARTS_DIR/lcov-integration-redis.info"');
    const parquetRun = stepRun(ci, 'integration', 'Run the Parquet writer conformance with ZSTD pages');
    expect(parquetRun).toContain('--coverage --coverage.reporter=lcovonly --coverage.reportsDirectory="$COVERAGE_DIR"');
    expect(parquetRun).toContain('mv "$COVERAGE_DIR/lcov.info" "$COVERAGE_PARTS_DIR/lcov-integration-parquet.info"');
    const integrationMerge = stepRun(ci, 'integration', 'Merge integration LCOV coverage');
    expect(integrationMerge).toContain('node scripts/ci-merge-lcov.mjs');
    expect(integrationMerge).toContain('--expected 4');
    expect(integrationMerge).toContain('--out "$COVERAGE_OUT_DIR/lcov-integration.info"');
    const integrationUpload = ci.jobs.integration.steps.find((step) => step.name === 'Upload integration LCOV coverage');
    expect(integrationUpload?.if).toBe("needs.changes.outputs.coverage_run == 'true'");
    expect(integrationUpload?.with?.name).toBe('coverage-shard-integration');
    expect(integrationUpload?.with?.path).toBe('${{ runner.temp }}/coverage-integration/lcov-integration.info');
    expect(integrationUpload?.with?.['if-no-files-found']).toBe('error');

    const coverageUses = ci.jobs.coverage.steps.map((step) => step.uses ?? '');
    const coverageRuns = ci.jobs.coverage.steps.map((step) => step.run ?? '').join('\n');
    expect(coverageUses).not.toContain('./.github/actions/ci-setup');
    expect(coverageRuns).not.toContain('npm ci');

    const download = ci.jobs.coverage.steps.find((step) => step.name === 'Download shard LCOV reports');
    expect(download?.with?.pattern).toBe('coverage-shard-*');
    expect(download?.with?.['merge-multiple']).toBe(true);
    const mergeRun = stepRun(ci, 'coverage', 'Merge and validate LCOV coverage');
    expect(mergeRun).toContain('node scripts/ci-merge-lcov.mjs');
    expect(mergeRun).toContain(`--expected ${expectedShardCount}`);
    expect(mergeRun).toContain('--out coverage/lcov.info');
    expect(mergeRun).toContain('--summary-json coverage/coverage-summary.json');
    expect(mergeRun).toContain('--summary-md "$GITHUB_STEP_SUMMARY"');
    const mergedUpload = ci.jobs.coverage.steps.find((step) => step.name === 'Upload merged LCOV coverage');
    expect(mergedUpload?.with?.name).toBe('coverage-lcov');
    expect(mergedUpload?.with?.['if-no-files-found']).toBe('error');

    const checkout = ci.jobs.coverage.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(0);
    expect(checkout?.with?.['fetch-tags']).toBe(true);

    const mergeIdx = ci.jobs.coverage.steps.findIndex((step) => step.name === 'Merge and validate LCOV coverage');
    const versionIdx = ci.jobs.coverage.steps.findIndex((step) => step.id === 'sonar-version');
    const sonarIdx = ci.jobs.coverage.steps.findIndex((step) => step.name === 'Scan and report coverage to SonarCloud');
    expect(versionIdx).toBeGreaterThan(mergeIdx);
    expect(sonarIdx).toBeGreaterThan(versionIdx);
    const sonarVersionStep = ci.jobs.coverage.steps[versionIdx];
    expect(sonarVersionStep.run).toContain("git describe --tags --abbrev=0 --match 'v[0-9]*'");
    const sonar = ci.jobs.coverage.steps[sonarIdx];
    expect(sonar.uses).toBe('SonarSource/sonarqube-scan-action@70bad232163b09d998ea0707ee80c0ec80798c16');
    expect(sonar.with?.args).toBe('-Dsonar.projectVersion=${{ steps.sonar-version.outputs.version }}');
    expect(sonar.env?.SONAR_TOKEN).toBe('${{ secrets.SONAR_TOKEN }}');
    expect(sonar.if).toBe("github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository");

    const sonarConfigPath = path.join(ROOT, 'sonar-project.properties');
    expect(existsSync(sonarConfigPath)).toBe(true);
    expect(existsSync(path.join(ROOT, '.sonarcloud.properties'))).toBe(false);
    const sonarConfig = read(sonarConfigPath);
    expect(sonarConfig).toContain('sonar.organization=aquilaxk');
    expect(sonarConfig).toContain('sonar.projectKey=AquilaXk_easyconvert');
    const sonarSources = sonarConfig.match(/^sonar\.sources=(.+)$/m)?.[1]?.split(',') ?? [];
    expect(sonarSources.length).toBeGreaterThan(0);
    expect(sonarSources).toContain('packages/filefairy-mcp/src');
    for (const source of sonarSources) {
      expect(existsSync(path.join(ROOT, source)), `sonar.sources entry ${source} exists`).toBe(true);
    }
    expect(sonarConfig).toContain('sonar.test.exclusions=tests/fixtures/**');
    expect(sonarConfig).toContain('sonar.exclusions=src/**/vendor/**');
    expect(sonarConfig).not.toContain('public/**');
    expect(sonarConfig).not.toContain('scripts/**');
    expect(sonarConfig).not.toContain('sdk/**');
    expect(sonarConfig).not.toContain(',app/**');
    expect(sonarConfig).toContain('sonar.qualitygate.wait=true');
    expect(sonarConfig).toContain('sonar.qualitygate.timeout=300');
    expect(sonarConfig).toContain('sonar.scanner.connectTimeout=30');
    expect(sonarConfig).toContain('sonar.scanner.socketTimeout=300');
    expect(sonarConfig).toContain('sonar.scanner.responseTimeout=300');
    expect(sonarConfig).toContain('sonar.javascript.node.maxspace=8192');
    expect(ci.jobs.coverage['timeout-minutes']).toBe(30);
    expect(sonarConfig).toContain('sonar.javascript.lcov.reportPaths=coverage/lcov.info');
    expect(sonarConfig).not.toContain('sonar.coverage.exclusions=**');
    expect(sonarConfig).toContain('sonar.issue.ignore.multicriteria=e1,e2,e3');
    expect(sonarConfig).toContain('sonar.issue.ignore.multicriteria.e2.ruleKey=typescript:S2187');
    expect(sonarConfig).toContain('sonar.issue.ignore.multicriteria.e2.resourceKey=tests/**/*.test.ts');
    expect(sonarConfig).toContain('sonar.issue.ignore.multicriteria.e3.ruleKey=typescript:S5332');
    expect(sonarConfig).toContain('sonar.issue.ignore.multicriteria.e3.resourceKey=src/lib/conversions/pdfa-srgb-icc.ts');

    const vitestConfig = read(path.join(ROOT, 'vitest.config.ts'));
    expect(vitestConfig).toContain("'src/**/vendor/**'");
  });

  it('makes verify wait for every other job', () => {
    const others = Object.keys(ci.jobs).filter((name) => name !== 'verify');
    expect([...(ci.jobs.verify.needs as string[])].sort()).toEqual([...others].sort());
    expect(ci.jobs.verify.if).toBe('always()');
  });

  it('fetches the real-world test files through the shared action before any step that runs vitest', () => {
    // A job that calls a workflow has no steps of its own.
    const jobsRunningVitest = Object.entries(ci.jobs).filter(([, job]) => (job.steps ?? []).some(runsVitest));
    expect(jobsRunningVitest.map(([name]) => name).sort()).toEqual(['checks', 'conformance', 'integration', 'tests']);
    // The checks job runs only the Python SDK round trip, which talks to a stub server and reads no corpus file.
    const checksVitest = (ci.jobs.checks.steps ?? []).filter(runsVitest).map((step) => step.run ?? '');
    expect(checksVitest).toEqual([expect.stringContaining('npx vitest run tests/sdk-python-roundtrip.test.ts')]);
    expect(checksVitest[0].match(/tests\/\S+\.test\.ts/g)).toEqual(['tests/sdk-python-roundtrip.test.ts']);
    for (const [name, job] of jobsRunningVitest.filter(([jobName]) => jobName !== 'checks')) {
      expect(fetchesTestSamplesBeforeVitest(job.steps), `${name} fetches the test samples before vitest`).toBe(true);
    }
  });

  it('lists the samples the tests name, keys the corpus cache on the list, and saves it only after a complete strict prefetch', () => {
    const steps = testSamples.runs.steps;
    const at = (predicate: (step: Step) => boolean): number => steps.findIndex(predicate);
    const listAt = at((step) => (step.run ?? '').includes('npm run -s list:test-samples > .test-sample-list'));
    const restoreAt = at((step) => step.uses === 'actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830');
    const prefetchAt = at((step) => step.run === 'npm run prefetch:test-samples');
    const saveAt = at((step) => step.uses === 'actions/cache/save@0057852bfaa89a56745cba8c7296529d2fc39830');
    expect([listAt, restoreAt, prefetchAt, saveAt]).toEqual([0, 1, 2, 3]);
    expect(steps[listAt].run).toContain('test -s .test-sample-list');
    const key = "test-samples-${{ hashFiles('.test-sample-list') }}";
    expect(steps[restoreAt].with).toEqual({ path: '~/.cache/easyconvert-realworld', key, 'restore-keys': 'test-samples-' });
    expect(steps[prefetchAt].env?.ORACLE_STRICT_MODE).toBe('1');
    expect(steps[restoreAt].id).toBeTruthy();
    expect(steps[saveAt].if).toBe(`steps.${steps[restoreAt].id}.outputs.cache-hit != 'true'`);
    expect(steps[saveAt].with).toEqual({ path: '~/.cache/easyconvert-realworld', key });
  });
});

describe('the nightly workflow', () => {
  it('is scheduled once a day at an off-peak minute, and can be started by hand', () => {
    const schedule = nightly.on.schedule as Array<{ cron: string }>;
    expect(schedule).toHaveLength(1);
    const [minute, hour, dayOfMonth, month, dayOfWeek] = schedule[0].cron.split(' ');
    expect(Number(minute)).toBeGreaterThan(0);
    expect(Number(minute)).not.toBe(30);
    expect(Number(hour)).toBeGreaterThanOrEqual(0);
    expect([dayOfMonth, month, dayOfWeek]).toEqual(['*', '*', '*']);
    expect('workflow_dispatch' in nightly.on).toBe(true);
  });

  it('runs the timing suites one file at a time in strict oracle mode', () => {
    const step = nightly.jobs.perf.steps.find((candidate) => candidate.name === 'Run performance suites');
    expect(step?.run).toBe('npx --no-install vitest run --no-file-parallelism .perf.test.ts');
    expect(step?.env?.ORACLE_STRICT_MODE).toBe('1');
  });

  it('runs the nightly ZIP64 threshold and media transcoder conformance suites in strict oracle mode', () => {
    const job = nightly.jobs['nightly-suites'];
    expect(job.if).toBe("inputs.ab_base_ref == ''");
    expect(job['timeout-minutes']).toBeLessThanOrEqual(45);
    const zip64 = job.steps.find((candidate) => candidate.name === 'Run ZIP64 multi-gigabyte threshold suites');
    expect(zip64?.env).toEqual({ ORACLE_STRICT_MODE: '1', ZIP64_NIGHTLY: '1' });
    expect(zip64?.run).toBe('npx --no-install vitest run tests/zip64-writer.test.ts -t "ZIP64 at its real thresholds"');
    const media = job.steps.find((candidate) => candidate.name === 'Run media transcoder conformance pairs');
    expect(media?.env).toEqual({ ORACLE_STRICT_MODE: '1', REGISTRY_CONFORMANCE_MEDIA: '1' });
    expect(media?.run).toBe(
      'npx --no-install vitest run tests/registry-engine-conformance.test.ts -t "audio and video sources routed through the media transcoder"'
    );
    const mutation = job.steps.find((candidate) => candidate.name === 'Run security guard mutation tests');
    expect(mutation?.run).toBe('npx --no-install tsx scripts/run-mutation-check.ts');
    const fuzzer = job.steps.find((candidate) => candidate.name === 'Run qpdf-runner frame fuzzer under ASan/UBSan');
    expect(fuzzer?.run).toBe('python3 native/qpdf-runner/fuzz-frames.py 200 1');
    const fuzzSource = read(path.join(ROOT, 'native', 'qpdf-runner', 'fuzz-frames.py'));
    expect(fuzzSource).toMatch(/if bad:\s*\n\s+sys\.exit\(1\)/);
    const tessFuzzer = job.steps.find((candidate) => candidate.name === 'Run tesseract-runner frame fuzzer under ASan/UBSan');
    expect(tessFuzzer?.run).toBe('python3 native/tesseract-runner/fuzz-frames.py 200 1');
    const tessFuzzSource = read(path.join(ROOT, 'native', 'tesseract-runner', 'fuzz-frames.py'));
    expect(tessFuzzSource).toMatch(/if bad:\s*\n\s+sys\.exit\(1\)/);
  });

  it('guards every non-A/B nightly job on empty ab_base_ref while keeping sharp-libvips unguarded for bench-ab-speed', () => {
    const guardedJobs = [
      'perf',
      'nightly-suites',
      'bench',
      'bench-parity-quality',
      'bench-parity-office-image',
      'bench-parity-speed',
      'licenses',
      'libreoffice-backports',
      'trivy',
      'realworld',
    ];
    expect(Object.keys(nightly.jobs).sort()).toEqual(['sharp-libvips', 'bench-ab-speed', 'realworld-gate', ...guardedJobs].sort());
    expect(nightly.jobs['sharp-libvips'].if).toBeUndefined();
    expect(nightly.jobs['bench-ab-speed'].if).toBe("inputs.ab_base_ref != ''");
    for (const name of guardedJobs) {
      expect(nightly.jobs[name]?.if, name).toBe("inputs.ab_base_ref == ''");
    }
    expect(nightly.jobs['realworld-gate'].if).toBe("always() && inputs.ab_base_ref == ''");
  });

  it('runs the benchmark and the licence gate only when their scripts exist, and says so when they do not', () => {
    const guarded = (script: string, body: string, skipped: string): string =>
      `if node -e "process.exit(require('./package.json').scripts?.['${script}'] ? 0 : 1)"; then\n${body}\nelse\n  echo "skipped: ${skipped}"\nfi\n`;
    const bench = nightly.jobs.bench.steps.find((step) => step.name === 'Run the quality benchmark');
    const benchBody = [
      '  rc=0',
      '  npm run bench:quality -- --family "$RUNNER_FAMILIES" --out bench-results/runner || rc=$?',
      '  PATH="/opt/libreoffice26.8/program:$PATH" SOFFICE_PATH=/opt/libreoffice26.8/program/soffice \\',
      '    npm run bench:quality -- --family "$OFFICE_FAMILIES" --baseline bench/baseline-office-image.json --out bench-results/office-image || rc=$?',
      '  exit "$rc"',
    ].join('\n');
    expect(bench?.run).toBe(guarded('bench:quality', benchBody, 'package.json has no bench:quality script'));
    expect(bench?.env?.ORACLE_STRICT_MODE).toBe('1');
    const licences = nightly.jobs.licenses.steps.find((step) => step.name === 'Check dependency licences');
    expect(licences?.run).toBe(guarded('licenses:check', '  npm run licenses:check', 'package.json has no licenses:check script yet'));
  });

  it('declares Redis service containers only on the CI jobs that talk to Redis, and never in nightly.yml or conformance', () => {
    const ciRedisJobs = Object.entries(ci.jobs)
      .filter(([, job]) => Boolean(job.services?.redis))
      .map(([name]) => name)
      .sort();
    expect(ciRedisJobs).toEqual(['integration', 'tests']);
    const nightlyRedisJobs = Object.entries(nightly.jobs)
      .filter(([, job]) => Boolean(job.services?.redis))
      .map(([name]) => name);
    expect(nightlyRedisJobs).toEqual([]);
  });

  it('fetches the real-world test files through the shared action before the timing suites read them', () => {
    expect(fetchesTestSamplesBeforeVitest(nightly.jobs.perf.steps)).toBe(true);
  });

  it('checks the Dockerfile.worker LibreOffice and Orcus pins against trixie-backports on amd64 and arm64', () => {
    const job = nightly.jobs['libreoffice-backports'];
    expect(job.if).toBe("inputs.ab_base_ref == ''");
    expect(job['timeout-minutes']).toBeLessThanOrEqual(15);
    expect(job.steps.map((step) => step.run ?? '')).toContain('node scripts/check-libreoffice-backports.mjs');
  });

  it('scans the repository filesystem and promoted arm64 production images nightly with isolated Trivy image cache', () => {
    const job = nightly.jobs.trivy;
    expect(job).toBeDefined();
    expect(job.if).toBe("inputs.ab_base_ref == ''");
    expect(job['runs-on']).toBe('ubuntu-24.04-arm');
    expect(job['timeout-minutes']).toBeLessThanOrEqual(30);
    expect(job.permissions).toEqual({ contents: 'read', packages: 'read' });
    const trivySteps = job.steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => step.uses?.startsWith('aquasecurity/trivy-action@'));
    expect(trivySteps).toHaveLength(3);
    expect(trivySteps.map(({ step }) => step.with?.['scan-type'])).toEqual(['fs', 'image', 'image']);
    expect(trivySteps[0].step.if).toBeUndefined();
    expect(trivySteps[0].step.with?.['cache-dir']).toBe('${{ runner.temp }}/trivy-cache');
    const digestsStep = job.steps.find((step) => step.id === 'digests');
    expect(digestsStep?.run).toBeDefined();
    expect(digestsStep!.run!.indexOf('[[ "$worker_digest" =~ ^sha256:[0-9a-f]{64}$ ]]')).toBeLessThan(
      digestsStep!.run!.indexOf('"$WORKER_REPO@$worker_digest"')
    );
    const seedStep = job.steps.find((step) => step.name === 'Seed isolated Trivy cache for image scans');
    expect(seedStep?.id).toBe('seed');
    expect(seedStep?.if).toBe("${{ !cancelled() && steps.digests.outcome == 'success' }}");
    expect(seedStep?.run).toContain('rm -rf "${RUNNER_TEMP:?}/trivy-cache"');
    for (const { step } of trivySteps.slice(1)) {
      expect(step.if).toBe("${{ !cancelled() && steps.digests.outcome == 'success' }}");
      expect(step.with?.['cache-dir']).toBe('${{ runner.temp }}/trivy-image-cache');
      expect(step.with?.cache).toBe(false);
      expect(step.with?.['skip-setup-trivy']).toBe("${{ steps.seed.outputs.trivy_ready == 'true' }}");
    }
    for (const { step } of trivySteps) {
      expect(String(step.with?.['ignore-unfixed'])).toBe('true');
      expect(step.with?.severity).toBe('CRITICAL,HIGH');
      expect(String(step.with?.['exit-code'])).toBe('1');
    }
  });

  it('strips non-db Trivy cache files and removes db-less caches when executing the nightly seed script', () => {
    const seedStep = nightly.jobs.trivy.steps.find((step) => step.name === 'Seed isolated Trivy cache for image scans');
    const script = seedStep?.run ?? '';
    expect(script).not.toBe('');
    const runSeed = (setup: (runnerTemp: string) => void, check: (runnerTemp: string) => void) => {
      const runnerTemp = mkdtempSync(path.join(tmpdir(), 'ec-nightly-trivy-seed-'));
      try {
        setup(runnerTemp);
        const env: Record<string, string | undefined> = { ...process.env, RUNNER_TEMP: runnerTemp };
        delete env.GITHUB_OUTPUT;
        const result = spawnSync('bash', ['-c', script], { env: env as NodeJS.ProcessEnv, encoding: 'utf-8' });
        expect(result.status, result.stderr).toBe(0);
        check(runnerTemp);
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true });
      }
    };
    runSeed(
      (dir) => {
        for (const sub of ['db', 'fanal', 'java-db']) mkdirSync(path.join(dir, 'trivy-cache', sub), { recursive: true });
        writeFileSync(path.join(dir, 'trivy-cache', 'db', 'trivy.db'), 'vuln-db');
        writeFileSync(path.join(dir, 'trivy-cache', 'fanal', 'fanal.db'), 'bloat');
      },
      (dir) => {
        expect(readdirSync(path.join(dir, 'trivy-cache'))).toEqual(['db']);
        expect(readFileSync(path.join(dir, 'trivy-cache', 'db', 'trivy.db'), 'utf-8')).toBe('vuln-db');
        expect(readdirSync(path.join(dir, 'trivy-image-cache'))).toEqual(['db']);
      },
    );
    runSeed(
      (dir) => {
        for (const sub of ['fanal', 'java-db']) mkdirSync(path.join(dir, 'trivy-cache', sub), { recursive: true });
        writeFileSync(path.join(dir, 'trivy-cache', 'java-db', 'trivy-java.db'), 'bloat');
      },
      (dir) => {
        expect(existsSync(path.join(dir, 'trivy-cache'))).toBe(false);
        expect(readdirSync(path.join(dir, 'trivy-image-cache'))).toEqual([]);
      },
    );
    runSeed(
      () => {},
      (dir) => {
        expect(existsSync(path.join(dir, 'trivy-cache'))).toBe(false);
        expect(readdirSync(path.join(dir, 'trivy-image-cache'))).toEqual([]);
      },
    );

    const runSeedWithOutput = (withTrivy: boolean): string => {
      const runnerTemp = mkdtempSync(path.join(tmpdir(), 'ec-nightly-trivy-out-'));
      try {
        const output = path.join(runnerTemp, 'github-output');
        writeFileSync(output, '');
        const binDir = path.join(runnerTemp, 'bin');
        mkdirSync(binDir, { recursive: true });
        const bashPath = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf-8' }).stdout.trim();
        expect(bashPath, 'missing bash').not.toBe('');
        for (const tool of ['rm', 'mkdir', 'cp']) {
          const resolved = spawnSync(bashPath, ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).stdout.trim();
          expect(resolved, `missing ${tool}`).not.toBe('');
          symlinkSync(resolved, path.join(binDir, tool));
        }
        if (withTrivy) {
          const fakeTrivy = path.join(binDir, 'trivy');
          writeFileSync(fakeTrivy, '#!/bin/sh\nexit 0\n');
          chmodSync(fakeTrivy, 0o755);
        }
        const result = spawnSync(bashPath, ['-c', script], {
          env: { PATH: binDir, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: output } as unknown as NodeJS.ProcessEnv,
          encoding: 'utf-8',
        });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, 'utf-8');
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true });
      }
    };
    expect(runSeedWithOutput(true)).toBe('trivy_ready=true\n');
    expect(runSeedWithOutput(false)).toBe('trivy_ready=false\n');
  });

  it('opens no issue and posts no comment: a failing night shows as a failed run in Actions', () => {
    for (const [name, workflow] of [['nightly.yml', nightly], ['regression-corpus.yml', regression]] as const) {
      expect(workflow.jobs.report, name).toBeUndefined();
    }
    expect(existsSync(path.join(WORKFLOWS, 'report-failure.yml'))).toBe(false);
  });

  it('runs the real-world corpus in ten cached shards and gates on their merged report', () => {
    const run = nightly.jobs.realworld;
    expect(run.strategy?.matrix?.shard).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const steps = run.steps.map((step) => step.run ?? step.uses ?? '');
    expect(steps).toContain('npm run bench:realworld -- run --shard ${{ matrix.shard }}/10 --out realworld-shard-${{ matrix.shard }}.json');
    const manifestKey = "realworld-${{ matrix.shard }}-${{ hashFiles('bench/realworld/manifest.json') }}";
    const restore = run.steps.find((step) => String(step.uses).startsWith('actions/cache/restore@'));
    expect(restore?.with?.key).toBe(`${manifestKey}-\${{ github.run_id }}`);
    expect(String(restore?.with?.['restore-keys']).split('\n').filter(Boolean)).toEqual([manifestKey, 'realworld-${{ matrix.shard }}-']);
    expect(run.steps.some((step) => String(step.uses).startsWith('actions/cache@'))).toBe(false);
  });

  it('keeps the files a real-world shard wrote even when the shard fails, and saves nothing when it wrote nothing', () => {
    const steps = nightly.jobs.realworld.steps;
    const indexOf = (predicate: (step: Step) => boolean): number => steps.findIndex(predicate);
    const restoreAt = indexOf((step) => String(step.uses).startsWith('actions/cache/restore@'));
    const markAt = indexOf((step) => step.name === 'Mark the restored corpus cache');
    const runAt = indexOf((step) => step.name === 'Run the corpus shard');
    const writtenAt = indexOf((step) => step.id === 'written');
    const saveAt = indexOf((step) => String(step.uses).startsWith('actions/cache/save@'));
    expect([restoreAt, markAt, runAt, writtenAt, saveAt].every((at, i, all) => at > -1 && (i === 0 || at > all[i - 1]))).toBe(true);
    expect(steps[writtenAt].if).toBe('always()');
    expect(steps[saveAt].if).toBe("always() && steps.written.outputs.any == 'true'");
    expect(String(steps[saveAt].with?.path).split('\n').filter(Boolean)).toEqual(['~/.cache/easyconvert-realworld']);
    expect(steps[saveAt].with?.key).toBe("realworld-${{ matrix.shard }}-${{ hashFiles('bench/realworld/manifest.json') }}-${{ github.run_id }}-${{ github.run_attempt }}");
    const pruneAt = indexOf((step) => step.name === 'Delete the older corpus caches of this shard');
    expect(pruneAt).toBeGreaterThan(saveAt);
    expect(steps[pruneAt].if).toBe(steps[saveAt].if);
    expect(steps[pruneAt].env?.KEEP).toBe(steps[saveAt].with?.key);
    expect(steps[pruneAt].env?.PREFIX).toBe('realworld-${{ matrix.shard }}-');
    expect(nightly.jobs.realworld.permissions).toEqual({ contents: 'read', actions: 'write' });
    const gate = nightly.jobs['realworld-gate'];
    expect(gate.needs).toEqual(['realworld']);
    expect(gate.if).toBe("always() && inputs.ab_base_ref == ''");
    expect(gate.steps.map((step) => step.run ?? '')).toContain('npm run bench:realworld -- merge --out realworld-results realworld-shards/*.json');
  });

  describe('the step that decides whether a real-world shard saves its cache', () => {
    const dirs: string[] = [];
    afterAll(() => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });
    const NOW = Date.now() / 1000;

    interface Outcome {
      /** What the step wrote to GITHUB_OUTPUT. */
      output: string;
      stdout: string;
      /** The files left in the cache directory, which the save step archives whole. */
      left: string[];
    }

    /** Runs the step's script over a cache directory whose files have the given ages in seconds, the restore marker (when there is one) being 100 s old. */
    function runStep(files: Record<string, { content: string; ageSeconds: number }> | null, { marker = true }: { marker?: boolean } = {}): Outcome {
      const home = mkdtempSync(path.join(tmpdir(), 'realworld-cache-'));
      dirs.push(home);
      const cache = path.join(home, '.cache', 'easyconvert-realworld');
      if (files !== null) mkdirSync(path.join(cache, 'nested'), { recursive: true });
      for (const [name, { content, ageSeconds }] of Object.entries(files ?? {})) {
        writeFileSync(path.join(cache, name), content);
        utimesSync(path.join(cache, name), NOW - ageSeconds, NOW - ageSeconds);
      }
      if (marker) {
        writeFileSync(path.join(home, 'realworld-restored'), '');
        utimesSync(path.join(home, 'realworld-restored'), NOW - 100, NOW - 100);
      }
      const output = path.join(home, 'output');
      writeFileSync(output, '');
      const script = nightly.jobs.realworld.steps.find((step) => step.id === 'written')?.run ?? '';
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { env: { PATH: process.env.PATH, HOME: home, RUNNER_TEMP: home, GITHUB_OUTPUT: output } as unknown as NodeJS.ProcessEnv, encoding: 'utf-8' });
      expect(result.status, result.stderr).toBe(0);
      return { output: read(output), stdout: result.stdout, left: files === null ? [] : (readdirSync(cache, { recursive: true }) as string[]).sort() };
    }

    it('saves when a file was replaced by one of the same size after the restore', () => {
      expect(runStep({ 'a.bin': { content: 'old bytes', ageSeconds: 500 }, 'nested/b.bin': { content: 'new bytes', ageSeconds: 5 } }).output).toBe('any=true\n');
    });

    it('saves nothing when every file is older than the restore, or when the only new file is a partial one', () => {
      expect(runStep({ 'a.bin': { content: 'a', ageSeconds: 500 }, 'nested/b.bin': { content: 'b', ageSeconds: 300 } }).output).toBe('');
      expect(runStep({ 'a.bin': { content: 'a', ageSeconds: 500 }, 'nested/b.bin.part': { content: 'half', ageSeconds: 1 } }).output).toBe('');
    });

    it('removes partial files before the save, since the cache action archives the directory whole and its exclusion patterns do not reach below it', () => {
      const { output, left } = runStep({ 'a.bin': { content: 'a', ageSeconds: 5 }, 'nested/b.bin.part': { content: 'half', ageSeconds: 1 }, 'c.part': { content: 'half', ageSeconds: 1 } });
      expect(output).toBe('any=true\n');
      expect(left).toEqual(['a.bin', 'nested']);
    });

    it('saves nothing and says so when the restore marker is missing, instead of hiding the error of the search', () => {
      const { output, stdout } = runStep({ 'a.bin': { content: 'new', ageSeconds: 5 } }, { marker: false });
      expect(output).toBe('');
      expect(stdout).toContain('::warning::');
    });

    it('saves nothing, and does not fail the job, when the shard never created the cache directory', () => {
      expect(runStep(null).output).toBe('');
    });
  });

  it('never queues two nightly runs on top of each other', () => {
    expect(nightly.concurrency).toEqual({ group: 'nightly', 'cancel-in-progress': false });
  });
});

describe('third-party actions', () => {
  const all = [
    ...stepsOf(ci).map(({ job, step }) => ({ where: `ci.yml ${job}`, uses: step.uses })),
    ...stepsOf(e2e).map(({ job, step }) => ({ where: `e2e-browser.yml ${job}`, uses: step.uses })),
    ...stepsOf(nightly).map(({ job, step }) => ({ where: `nightly.yml ${job}`, uses: step.uses })),
    ...stepsOf(regression).map(({ job, step }) => ({ where: `regression-corpus.yml ${job}`, uses: step.uses })),
    ...stepsOf(uptimeWorkflow).map(({ job, step }) => ({ where: `uptime.yml ${job}`, uses: step.uses })),
    ...stepsOf(docsWorkflow).map(({ job, step }) => ({ where: `deploy-docs.yml ${job}`, uses: step.uses })),
    ...stepsOf(probeWorkflow).map(({ job, step }) => ({ where: `production-probe.yml ${job}`, uses: step.uses })),
    ...stepsOf(publishSdkWorkflow).map(({ job, step }) => ({ where: `publish-sdk.yml ${job}`, uses: step.uses })),
    ...stepsOf(rerunWorkflow).map(({ job, step }) => ({ where: `rerun-unacquired.yml ${job}`, uses: step.uses })),
    ...setup.runs.steps.map((step) => ({ where: 'ci-setup', uses: step.uses })),
  ].filter((entry): entry is { where: string; uses: string } => typeof entry.uses === 'string' && !entry.uses.startsWith('./'));

  it('are used somewhere', () => {
    expect(all.length).toBeGreaterThan(10);
  });

  it.each(all.map((entry) => [entry.where, entry.uses] as const))('%s pins %s by a full commit SHA', (_where, uses) => {
    const [, ref] = uses.split('@');
    expect(ref, uses).toMatch(FULL_SHA);
  });

  it('carry the version they pin in a comment', () => {
    for (const text of [ciText, e2eText, nightlyText, regressionText, uptimeText, docsText, probeText, publishSdkText, rerunText, setupText]) {
      const pinned = text.split('\n').map((line) => line.trim().replace(/^- /, '')).filter((line) => line.startsWith('uses:') && !line.startsWith('uses: ./'));
      expect(pinned.length).toBeGreaterThan(0);
      for (const line of pinned) expect(line).toMatch(SHA_PINNED_COMMENT);
    }
  });
});

describe('the runner image of every workflow job', () => {
  const RUNNER_IMAGE = 'ubuntu-24.04';
  const jobs = readdirSync(WORKFLOWS)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .flatMap((file) => {
      const workflow = parse(read(path.join(WORKFLOWS, file))) as Workflow;
      return Object.entries(workflow.jobs).map(([id, job]) => ({ where: `${file} ${id}`, job }));
    });

  const EXPECTED_JOBS_PER_WORKFLOW: Record<string, { runner: number; reusable: number }> = {
    'ci.yml': { runner: 13, reusable: 1 },
    'deploy-docs.yml': { runner: 2, reusable: 0 },
    'deploy-oci.yml': { runner: 6, reusable: 0 },
    'e2e-browser.yml': { runner: 1, reusable: 0 },
    'nightly.yml': { runner: 12, reusable: 1 },
    'production-probe.yml': { runner: 1, reusable: 0 },
    'publish-sdk.yml': { runner: 9, reusable: 0 },
    'regression-corpus.yml': { runner: 3, reusable: 1 },
    'rerun-unacquired.yml': { runner: 1, reusable: 0 },
    'restore-drill.yml': { runner: 1, reusable: 0 },
    'sharp-libvips.yml': { runner: 1, reusable: 0 },
    'soak-test.yml': { runner: 2, reusable: 0 },
    'uptime.yml': { runner: 1, reusable: 0 },
  };

  it('reads every job of every workflow file: 53 on a runner and 3 that call a reusable workflow', () => {
    const actualByFile: Record<string, { runner: number; reusable: number }> = {};
    for (const { where, job } of jobs) {
      const file = where.split(' ')[0];
      actualByFile[file] ??= { runner: 0, reusable: 0 };
      if (job['runs-on'] !== undefined) actualByFile[file].runner += 1;
      if (job.uses !== undefined) actualByFile[file].reusable += 1;
    }
    expect(actualByFile).toEqual(EXPECTED_JOBS_PER_WORKFLOW);
    expect(jobs).toHaveLength(56);
    expect(jobs.filter(({ job }) => job['runs-on'] !== undefined)).toHaveLength(53);
    expect(jobs.filter(({ job }) => job.uses !== undefined)).toHaveLength(3);
  });

  it('points every local uses, of a job and of a step, at a file of this repository (a step names the folder of its action.yml)', () => {
    const targets = jobs.flatMap(({ where, job }) => [
      { where, uses: job.uses },
      ...(job.steps ?? []).map((step) => ({ where, uses: step.uses })),
    ]).filter((entry): entry is { where: string; uses: string } => typeof entry.uses === 'string' && entry.uses.startsWith('./'));
    expect(targets.length).toBeGreaterThan(0);
    const missing = targets
      .filter(({ uses }) => !existsSync(path.join(ROOT, uses.endsWith('.yml') || uses.endsWith('.yaml') ? uses : path.join(uses, 'action.yml'))))
      .map(({ where, uses }) => `${where}: ${uses}`);
    expect(missing).toEqual([]);
  });

  it('gives every job exactly one of a runner and a reusable workflow to call', () => {
    const notExactlyOne = jobs
      .filter(({ job }) => (job['runs-on'] !== undefined) === (job.uses !== undefined))
      .map(({ where, job }) => `${where}: runs-on ${JSON.stringify(job['runs-on'])}, uses ${JSON.stringify(job.uses)}`);
    expect(notExactlyOne).toEqual([]);
  });

  it('keeps every reusable workflow a job calls inside this repository', () => {
    const outside = jobs
      .filter(({ job }) => job.uses !== undefined)
      .filter(({ job }) => !/^\.\/\.github\/workflows\/[^/]+\.ya?ml$/.test(String(job.uses)))
      .map(({ where, job }) => `${where}: ${job.uses}`);
    expect(outside).toEqual([]);
  });

  /**
   * The two jobs of the deploy workflow: the arm64 image build, and the deploy on the runner that is installed on the OCI host. That
   * runner is registered with no default label, so its one label is the only way a job can reach it. The third is the nightly run of the
   * office rows in the worker image of main (docs/policy-decisions.md, entry 386): the image is arm64 only, so the job runs on the arm
   * runner of the same pinned version instead of building an image of the other architecture.
   */
  const OTHER_RUNNERS: Record<string, unknown> = {
    'deploy-oci.yml build': 'ubuntu-24.04-arm',
    'deploy-oci.yml deploy': ['easyconvert-production'],
    'nightly.yml bench-parity-office-image': 'ubuntu-24.04-arm',
    'nightly.yml trivy': 'ubuntu-24.04-arm',
  };

  it(`runs every job that names a runner on ${RUNNER_IMAGE}, except the four jobs named above, so that no gate moves with the hosted latest image`, () => {
    const onOtherImage = jobs
      .filter(({ job }) => job['runs-on'] !== undefined)
      .filter(({ where, job }) => JSON.stringify(job['runs-on']) !== JSON.stringify(OTHER_RUNNERS[where] ?? RUNNER_IMAGE))
      .map(({ where, job }) => `${where}: ${JSON.stringify(job['runs-on'])}`);
    expect(onOtherImage).toEqual([]);
  });
});

describe('the tool setup', () => {
  it('caches the package files and the veraPDF install, keyed on what they were built from', () => {
    const caches = setup.runs.steps.filter((step) => step.uses?.startsWith('actions/cache@'));
    const keys = caches.map((step) => String(step.with?.key));
    expect(keys.some((key) => key.includes('apt-debs') && key.includes('steps.image.outputs.version') && key.includes('steps.image.outputs.dpkg') && key.includes('apt-packages.txt'))).toBe(true);
    const imageStep = setup.runs.steps.find((step) => step.id === 'image');
    expect(imageStep?.run).toContain('dpkg-query -W');
    expect(keys.some((key) => key.includes('verapdf') && key.includes('scripts/install-verapdf.sh'))).toBe(true);
    const aptCache = setup.runs.steps.find((step) => step.id === 'apt-cache');
    expect(aptCache?.with?.['restore-keys']).toBeUndefined();
    const install = setup.runs.steps.find((step) => step.name === 'Install the tools and start the S3 test server');
    const hitVars = Object.entries(install?.env ?? {}).filter(([name]) => name.endsWith('_CACHE_HIT'));
    expect(hitVars.length).toBeGreaterThanOrEqual(7);
    for (const [name, value] of hitVars) {
      expect(value, name).toMatch(/^\$\{\{ steps\.[a-z0-9-]+-cache\.outputs\.cache-hit \}\}$/);
    }
    expect(install?.env?.APT_CACHE_HIT).toBe('${{ steps.apt-cache.outputs.cache-hit }}');
  });

  it('caches the Python wheels by image version and pin file, and installs from them without the network', () => {
    const cache = setup.runs.steps.find((step) => step.name === 'Restore the cached Python wheels');
    expect(cache?.uses?.startsWith('actions/cache@')).toBe(true);
    expect(cache?.with?.path).toBe('${{ runner.temp }}/pip-wheels');
    expect(cache?.with?.key).toBe(
      "pip-wheels-${{ runner.os }}-${{ runner.arch }}-${{ steps.image.outputs.version }}-${{ hashFiles('.github/actions/ci-setup/pip-packages.txt') }}",
    );
    const install = setup.runs.steps.find((step) => step.name === 'Install the tools and start the S3 test server');
    expect(install?.env?.PIP_WHEELS).toBe('${{ runner.temp }}/pip-wheels');
    const script = read(path.join(ROOT, '.github', 'actions', 'ci-setup', 'install-tools.sh'));
    const task = script.slice(script.indexOf('task_pip() {'), script.indexOf('task_apt() {'));
    expect(task).toContain('python3 -m pip download --only-binary=:all: --dest "$pip_wheels" "${pins[@]}"');
    expect(task).toContain('sudo python3 -m pip install --no-index --find-links "$pip_wheels" --break-system-packages --ignore-installed "${pins[@]}"');
    expect(task, 'the download runs as the runner user, so the cache can save the directory').not.toMatch(/sudo python3 -m pip download/);
    expect(task, 'no install path reaches the network').not.toContain('--no-cache-dir');
    expect(task.match(/pip install/g)).toHaveLength(1);
  });

  it('splits release-download tool caches by tool with isolated paths and pin keys (no monolithic cache or stale restore-keys)', () => {
    const caches = setup.runs.steps.filter((step) => step.uses?.startsWith('actions/cache@'));
    expect(caches.some((step) => String(step.with?.key ?? '').startsWith('release-downloads-'))).toBe(false);

    const byName = (name: string): Step => {
      const found = setup.runs.steps.find((step) => step.name === name);
      if (!found) throw new Error(`missing step ${name}`);
      return found;
    };

    const pins = byName('Compute release download cache keys');
    expect(pins.id).toBe('release-pins');
    expect(pins.run).toContain('CALIBRE_(VERSION|SHA256)=');
    expect(pins.run).toContain('EPUBCHECK_(VERSION|SHA256)=');
    expect(pins.run).toContain('LIBREDWG_(VERSION|SHA256)=');

    const expectedCaches: Array<[string, string, string]> = [
      ['Restore the cached calibre download', '${{ runner.temp }}/release-downloads/calibre', 'calibre-downloads-${{ runner.os }}-${{ runner.arch }}-${{ steps.release-pins.outputs.calibre }}'],
      ['Restore the cached EPUBCheck download', '${{ runner.temp }}/release-downloads/epubcheck', 'epubcheck-downloads-${{ runner.os }}-${{ runner.arch }}-${{ steps.release-pins.outputs.epubcheck }}'],
      ['Restore the cached ONNX OCR downloads', '${{ runner.temp }}/release-downloads/onnx-ocr', "onnx-ocr-downloads-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('scripts/install-onnx-ocr-models.sh') }}"],
      ['Restore the cached pandoc download', '${{ runner.temp }}/release-downloads/pandoc', "pandoc-downloads-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('scripts/install-pandoc.sh') }}"],
      ['Restore the cached CLI release downloads', '${{ runner.temp }}/release-downloads/cli', "cli-release-downloads-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('scripts/install-vtracer.sh', 'scripts/install-oxipng.sh', 'scripts/install-vmaf.sh') }}"],
      ['Restore the cached LibreDWG download', '${{ runner.temp }}/release-downloads/libredwg', 'libredwg-downloads-${{ runner.os }}-${{ runner.arch }}-${{ steps.release-pins.outputs.libredwg }}'],
    ];
    for (const [name, expectedPath, expectedKey] of expectedCaches) {
      const step = byName(name);
      expect(step.uses, name).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
      expect(step.with?.path, name).toBe(expectedPath);
      expect(step.with?.key, name).toBe(expectedKey);
      expect(step.with?.['restore-keys'], name).toBeUndefined();
    }

    const install = byName('Install the tools and start the S3 test server');
    expect(install.env?.CALIBRE_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/calibre');
    expect(install.env?.EPUBCHECK_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/epubcheck');
    expect(install.env?.ONNX_OCR_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/onnx-ocr');
    expect(install.env?.PANDOC_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/pandoc');
    expect(install.env?.LIBREDWG_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/libredwg');
    expect(install.env?.VTRACER_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/cli');
    expect(install.env?.OXIPNG_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/cli');
    expect(install.env?.VMAF_DOWNLOADS).toBe('${{ runner.temp }}/release-downloads/cli');
  });

  it('keeps the unprivileged user namespace step first', () => {
    const commands = (setup.runs.steps[0].run ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(commands).toEqual([
      'if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then',
      'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0',
      'fi',
      'unshare -r -n -p --fork true',
    ]);
  });
});

describe('the office suite of the worker image', () => {
  const SETUP_USE = './.github/actions/ci-setup';
  const jobsWithSuite = (workflow: Workflow): Array<[string, Step]> =>
    Object.entries(workflow.jobs).flatMap(([name, job]) =>
      (job.steps ?? []).filter((step) => step.uses === SETUP_USE && step.with?.libreoffice !== undefined && step.with?.libreoffice !== 'false').map((step): [string, Step] => [name, step])
    );
  const setupStep = (name: string): Step => {
    const found = setup.runs.steps.find((step) => step.name === name);
    if (!found) throw new Error(`no step ${name} in the setup action`);
    return found;
  };

  it('is off unless a job asks for it, and the activation is on unless a job declines it', () => {
    expect(setup.inputs?.libreoffice?.default).toBe('false');
    expect(setup.inputs?.libreoffice?.required).toBe(false);
    expect(setup.inputs?.['libreoffice-activate']?.default).toBe('true');
    expect(setupStep('Install the tools and start the S3 test server').env?.LIBREOFFICE_SUITE).toBe('${{ inputs.libreoffice }}');
  });

  it('is installed by the CI jobs and the nightly office benchmark jobs, and by no other job of any workflow', () => {
    expect(jobsWithSuite(ci).map(([name]) => name).sort()).toEqual(['conformance', 'integration', 'parity-quality', 'tests']);
    expect(jobsWithSuite(nightly).map(([name]) => name).sort()).toEqual(['bench', 'bench-ab-speed', 'bench-parity-quality']);
    expect(jobsWithSuite(regression)).toEqual([]);
    const nightlyWiths = (job: string) => (jobsWithSuite(nightly).find(([name]) => name === job) as [string, Step])[1].with;
    expect(nightlyWiths('bench')).toEqual({ libreoffice: 'true', 'libreoffice-activate': 'false' });
    expect(nightlyWiths('bench-parity-quality')).toEqual({ libreoffice: '${{ matrix.libreoffice }}' });
    expect(nightlyWiths('bench-ab-speed')).toEqual({
      libreoffice: "${{ (matrix.family == 'document' || matrix.family == 'data' || matrix.family == 'cad') && 'true' || 'false' }}",
    });
  });

  it('makes the shards, the conformance parts and the integration job meet it (activation left on), so the worker, the tests and their oracles run the one suite', () => {
    const withs = (job: string) => (jobsWithSuite(ci).find(([name]) => name === job) as [string, Step])[1].with;
    expect(withs('tests')).toEqual({ libreoffice: 'true' });
    expect(withs('conformance')).toEqual({ libreoffice: 'true' });
    expect(withs('integration')).toEqual({ 's3-test-server': 'true', libreoffice: 'true' });
    const use = setupStep('Use the office suite of the worker image');
    expect(use.if).toBe("inputs.libreoffice == 'true' && inputs.libreoffice-activate == 'true'");
    expect(use.run).toContain('sudo ln -sf /opt/libreoffice26.8/program/soffice /usr/local/bin/soffice');
    expect(use.run).toContain('echo "SOFFICE_PATH=/opt/libreoffice26.8/program/soffice" >> "$GITHUB_ENV"');
    // It is the last step: every step of the job after the action meets the suite, and the installs before it are done.
    expect(setup.runs.steps[setup.runs.steps.length - 1]).toBe(use);
  });

  it('caches the unpacked install keyed on the pin file, only for the jobs that install it', () => {
    const cache = setupStep('Restore the cached office suite');
    expect(cache.if).toBe("inputs.libreoffice == 'true'");
    expect(String(cache.uses)).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
    expect(cache.with?.path).toBe('/opt/libreoffice26.8');
    expect(cache.with?.key).toBe("libreoffice-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('.github/actions/ci-setup/libreoffice-suite.env') }}");
    expect(setupStep('Prepare the office suite directory').if).toBe("inputs.libreoffice == 'true'");
    expect(setupStep('Install the tools and start the S3 test server').env?.LIBREOFFICE_CACHE_HIT).toBe('${{ steps.libreoffice-cache.outputs.cache-hit }}');
  });
});

describe('the S3 test server', () => {
  const SETUP_USE = './.github/actions/ci-setup';
  const S3_VARIABLES = ['STORAGE_TEST_S3_ENDPOINT', 'STORAGE_TEST_S3_ACCESS_KEY_ID', 'STORAGE_TEST_S3_SECRET_ACCESS_KEY', 'STORAGE_TEST_S3_BUCKET'];
  const PIN_FILE = '.github/actions/ci-setup/s3-test-server-image.txt';
  const IMAGE_PIN = /^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

  /** Jobs whose ci-setup step turns the server on, per workflow. */
  function jobsWithServer(workflow: Workflow): string[] {
    return Object.entries(workflow.jobs)
      .filter(([, job]) => (job.steps ?? []).some((step) => step.uses === SETUP_USE && step.with?.['s3-test-server'] === 'true'))
      .map(([name]) => name);
  }

  const setupStep = (name: string): Step => {
    const found = setup.runs.steps.find((step) => step.name === name);
    if (!found) throw new Error(`no step ${name} in the setup action`);
    return found;
  };

  it('is off unless a job asks for it, and the switch takes only the strings true and false', () => {
    expect(setup.inputs?.['s3-test-server']?.default).toBe('false');
    expect(setup.inputs?.['s3-test-server']?.required).toBe(false);
    const install = setupStep('Install the tools and start the S3 test server');
    expect(install.env?.S3_TEST_SERVER).toBe('${{ inputs.s3-test-server }}');
    expect(install.env?.S3_IMAGE_CACHE_DIR).toBe('${{ runner.temp }}/s3-test-server-image');
  });

  it('is started by the integration job of the pull request workflow and by no other job', () => {
    expect(jobsWithServer(ci)).toEqual(['integration']);
    expect(jobsWithServer(nightly)).toEqual([]);
  });

  it('gives a job the server settings exactly when it starts the server', () => {
    for (const [file, workflow] of [['ci.yml', ci], ['nightly.yml', nightly]] as const) {
      const starting = jobsWithServer(workflow);
      for (const [name, job] of Object.entries(workflow.jobs)) {
        const declared = S3_VARIABLES.filter((variable) => job.env?.[variable] !== undefined);
        expect(declared, `${file} ${name}`).toEqual(starting.includes(name) ? S3_VARIABLES : []);
      }
    }
  });

  it('runs every test file that reads the server in a job that starts it, in strict mode, and in no shard', () => {
    const readers = readdirSync(path.join(ROOT, 'tests'))
      .filter((file) => file.endsWith('.test.ts'))
      .filter((file) => /^\} from '\.\/helpers\/s3-test-server';$|^import .* from '\.\/helpers\/s3-test-server';$/m.test(read(path.join(ROOT, 'tests', file))))
      .map((file) => `tests/${file}`)
      .sort();
    expect(readers.length).toBeGreaterThan(0);
    const sharded = new Set(listShardedTests());
    for (const file of readers) expect(sharded.has(file), `${file} must not be in a shard`).toBe(false);
    const [jobName] = jobsWithServer(ci);
    const steps = ci.jobs[jobName].steps.filter((step) => readers.every((file) => (step.run ?? '').includes(file)));
    expect(steps, 'one step of the integration job runs all of them').toHaveLength(1);
    expect(steps[0].env?.ORACLE_STRICT_MODE).toBe('1');
    expect(steps[0].run).toMatch(/^\s*npx --no-install vitest run /m);
  });

  it('caches the image keyed on the pinned digest, only for the jobs that start the server', () => {
    const cache = setupStep('Restore the cached S3 test server image');
    expect(cache.if).toBe("inputs.s3-test-server == 'true'");
    expect(String(cache.uses)).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
    expect(cache.with?.path).toBe('${{ runner.temp }}/s3-test-server-image');
    expect(cache.with?.key).toBe(`s3-test-server-image-\${{ runner.os }}-\${{ runner.arch }}-\${{ hashFiles('${PIN_FILE}') }}`);
    const pin = read(path.join(ROOT, PIN_FILE)).trim();
    expect(pin).toMatch(IMAGE_PIN);
    expect(read(path.join(ROOT, PIN_FILE))).toBe(`${pin}\n`);
  });

  it('keeps the pin in one place, not in the action or the script', () => {
    const pin = read(path.join(ROOT, PIN_FILE)).trim();
    const [repository] = pin.split(':');
    expect(setupText).not.toContain(repository);
    expect(read(path.join(ROOT, '.github', 'actions', 'ci-setup', 'install-tools.sh'))).not.toContain(repository);
  });

  it('restores the image cache before the tools are installed', () => {
    const names = setup.runs.steps.map((step) => step.name);
    expect(names.indexOf('Restore the cached S3 test server image')).toBeGreaterThan(-1);
    expect(names.indexOf('Restore the cached S3 test server image')).toBeLessThan(names.indexOf('Install the tools and start the S3 test server'));
  });
});

describe('the documentation filter of ci.yml', () => {
  const git = spawnSync('git', ['--version'], { encoding: 'utf-8' });
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
  const available = git.status === 0 && bash.status === 0;
  const script = stepRun(ci, 'changes', 'filter');
  const filterEnv = ci.jobs.changes.env ?? {};
  const temps: string[] = [];

  afterAll(() => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  function run(command: string, args: string[], cwd: string, env: Record<string, string> = {}): string {
    const result = spawnSync(command, args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', ...env } });
    if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  }

  /** A pull request that adds `files` to a base commit; returns what the filter step wrote to GITHUB_OUTPUT. */
  function verdict(files: string[], event = 'pull_request'): string {
    const base = mkdtempSync(path.join(tmpdir(), 'ci-filter-origin-'));
    const checkout = mkdtempSync(path.join(tmpdir(), 'ci-filter-checkout-'));
    temps.push(base, checkout);
    const identity = ['-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid'];
    run('git', ['init', '-q', '-b', 'main'], base);
    run('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], base);
    writeFileSync(path.join(base, 'README.md'), 'base\n');
    run('git', ['add', '.'], base);
    run('git', [...identity, 'commit', '-q', '-m', 'base'], base);
    const baseSha = run('git', ['rev-parse', 'HEAD'], base);
    run('git', ['clone', '-q', base, checkout], base);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
      writeFileSync(path.join(checkout, file), `${file}\n`);
    }
    if (files.length > 0) {
      run('git', ['add', '.'], checkout);
      run('git', [...identity, 'commit', '-q', '-m', 'change'], checkout);
    }
    const output = path.join(checkout, 'github-output.txt');
    writeFileSync(output, '');
    run('bash', ['-c', script], checkout, { ...filterEnv, EVENT_NAME: event, PR_BASE_SHA: baseSha, GITHUB_OUTPUT: output });
    return readFileSync(output, 'utf-8').trim();
  }

  it.skipIf(skipUnless('git and bash', available))('skips the heavy jobs for documentation-only changes', () => {
    expect(verdict(['docs/guide.md'])).toBe('code=false');
    expect(verdict(['README.md', 'docs/deep/page.md', 'CHANGELOG.md'])).toBe('code=false');
    expect(verdict(['docs/diagram.png'])).toBe('code=false');
  });

  it.skipIf(skipUnless('git and bash', available))('runs them as soon as one changed file is not documentation', () => {
    expect(verdict(['docs/guide.md', 'src/lib/registry.ts'])).toBe('code=true');
    expect(verdict(['package.json'])).toBe('code=true');
    expect(verdict(['.github/workflows/ci.yml'])).toBe('code=true');
  });

  it.skipIf(skipUnless('git and bash', available))('treats Markdown that tests, scripts and the benchmark read as code', () => {
    for (const file of ['tests/fixtures/sample.md', 'src/lib/templates/mail.md', 'bench/corpus/PROVENANCE.md', 'scripts/notes.md']) {
      expect(verdict([file]), file).toBe('code=true');
    }
  });

  it.skipIf(skipUnless('git and bash', available))('treats generated documents that drift tests check as code', () => {
    for (const file of ['THIRD_PARTY_NOTICES.md', 'docs/configuration.md', 'docs/configuration.example.env', 'docs/licensing.md']) {
      expect(verdict([file]), file).toBe('code=true');
    }
  });

  it.skipIf(skipUnless('git and bash', available))('fails open: an empty diff and any event but a pull request run everything', () => {
    expect(verdict([])).toBe('code=true');
    expect(verdict(['docs/guide.md'], 'push')).toBe('code=true');
  });
});

describe('the verify gate of ci.yml', () => {
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
  const script = stepRun(ci, 'verify', 'Require every job to pass, or to be skipped for a documentation-only change');

  type JobName =
    | 'changes'
    | 'workflow-lint'
    | 'pin-digest'
    | 'sharp-libvips'
    | 'checks'
    | 'package-tarballs'
    | 'package-runtime-matrix'
    | 'tests'
    | 'conformance'
    | 'integration'
    | 'coverage'
    | 'container';
  /** A pull request that changes no conversion family: the parity jobs are skipped (quality) or say there is nothing to measure (speed). */
  const NO_BENCH = { EVENT_NAME: 'pull_request', BENCH_CHANGED: 'false', HAS_AUTOMERGE_LABEL: 'false', PARITY_QUALITY_RESULT: 'skipped', PARITY_SPEED_RESULT: 'success' };

  function gate(code: string, results: Partial<Record<JobName, string>>, parity: Record<string, string> = NO_BENCH): number {
    const all = {
      changes: 'success',
      'workflow-lint': 'success',
      'pin-digest': 'success',
      'sharp-libvips': 'success',
      checks: 'success',
      'package-tarballs': 'success',
      'package-runtime-matrix': 'success',
      tests: 'success',
      conformance: 'success',
      integration: 'success',
      coverage: 'success',
      container: 'success',
      ...results,
    };
    const defaultScope = code === 'false' ? 'none' : code === 'true' ? 'full' : '';
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        CODE_CHANGED: code,
        TEST_SCOPE: defaultScope,
        CONFORMANCE_RUN: code,
        INTEGRATION_RUN: code,
        COVERAGE_RUN: code,
        SDK_CHANGED: code,
        FEATURE_PACKAGES_CHANGED: code,
        ...parity,
        CHANGES_RESULT: all.changes,
        WORKFLOW_LINT_RESULT: all['workflow-lint'],
        PIN_DIGEST_RESULT: all['pin-digest'],
        SHARP_LIBVIPS_RESULT: all['sharp-libvips'],
        CHECKS_RESULT: all.checks,
        PACKAGE_TARBALLS_RESULT: all['package-tarballs'],
        PACKAGE_RUNTIME_MATRIX_RESULT: all['package-runtime-matrix'],
        TESTS_RESULT: all.tests,
        CONFORMANCE_RESULT: all.conformance,
        INTEGRATION_RESULT: all.integration,
        COVERAGE_RESULT: all.coverage,
        CONTAINER_RESULT: all.container,
      },
    });
    return result.status ?? -1;
  }

  const skippedHeavy = {
    checks: 'skipped',
    'package-tarballs': 'skipped',
    'package-runtime-matrix': 'skipped',
    tests: 'skipped',
    conformance: 'skipped',
    integration: 'skipped',
    coverage: 'skipped',
  };

  it.skipIf(skipUnless('bash', bash.status === 0))('passes when every job succeeded', () => {
    expect(gate('true', {})).toBe(0);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('passes an impact-scoped run when only out-of-scope heavy jobs were skipped', () => {
    expect(
      gate('true', { 'package-tarballs': 'skipped', 'package-runtime-matrix': 'skipped', conformance: 'skipped', integration: 'skipped', coverage: 'skipped' }, {
        ...NO_BENCH,
        TEST_SCOPE: 'scoped',
        CONFORMANCE_RUN: 'false',
        INTEGRATION_RUN: 'false',
        COVERAGE_RUN: 'false',
        SDK_CHANGED: 'false',
        FEATURE_PACKAGES_CHANGED: 'false',
      })
    ).toBe(0);
    expect(
      gate('true', { conformance: 'skipped', integration: 'skipped', coverage: 'skipped' }, {
        ...NO_BENCH,
        TEST_SCOPE: 'scoped',
        CONFORMANCE_RUN: 'false',
        INTEGRATION_RUN: 'false',
        COVERAGE_RUN: 'false',
        SDK_CHANGED: 'true',
        FEATURE_PACKAGES_CHANGED: 'false',
      })
    ).toBe(0);
    expect(
      gate('true', { 'package-tarballs': 'skipped', 'package-runtime-matrix': 'skipped', conformance: 'skipped', coverage: 'skipped' }, {
        ...NO_BENCH,
        TEST_SCOPE: 'scoped',
        CONFORMANCE_RUN: 'false',
        INTEGRATION_RUN: 'true',
        COVERAGE_RUN: 'false',
        SDK_CHANGED: 'false',
        FEATURE_PACKAGES_CHANGED: 'false',
      })
    ).toBe(0);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails on inconsistent scope flags (e.g. coverage without full scope or conformance on docs-only)', () => {
    expect(
      gate('true', { conformance: 'skipped', integration: 'skipped' }, {
        ...NO_BENCH,
        TEST_SCOPE: 'scoped',
        CONFORMANCE_RUN: 'false',
        INTEGRATION_RUN: 'false',
        COVERAGE_RUN: 'true',
      })
    ).toBe(1);
    expect(
      gate('false', { ...skippedHeavy, conformance: 'success' }, {
        ...NO_BENCH,
        TEST_SCOPE: 'none',
        CONFORMANCE_RUN: 'true',
        INTEGRATION_RUN: 'false',
        COVERAGE_RUN: 'false',
      })
    ).toBe(1);
    expect(
      gate('true', { 'package-runtime-matrix': 'skipped', conformance: 'skipped', integration: 'skipped', coverage: 'skipped' }, {
        ...NO_BENCH,
        TEST_SCOPE: 'scoped',
        CONFORMANCE_RUN: 'false',
        INTEGRATION_RUN: 'false',
        COVERAGE_RUN: 'false',
        SDK_CHANGED: 'true',
        FEATURE_PACKAGES_CHANGED: 'false',
      })
    ).toBe(1);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('passes a documentation-only change whose heavy jobs were skipped', () => {
    expect(gate('false', skippedHeavy)).toBe(0);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails when a heavy job was skipped although code changed', () => {
    expect(gate('true', { tests: 'skipped' })).toBe(1);
    expect(gate('true', { coverage: 'skipped' })).toBe(1);
    expect(gate('true', { 'package-runtime-matrix': 'skipped' })).toBe(1);
    expect(gate('true', skippedHeavy)).toBe(1);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails when a heavy job ran after a documentation-only verdict', () => {
    expect(gate('false', { ...skippedHeavy, conformance: 'success' })).toBe(1);
    expect(gate('false', { ...skippedHeavy, coverage: 'success' })).toBe(1);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails on any failed or cancelled job', () => {
    for (const result of ['failure', 'cancelled']) {
      for (const job of ['checks', 'package-tarballs', 'package-runtime-matrix', 'tests', 'conformance', 'integration', 'coverage', 'container', 'changes', 'workflow-lint', 'pin-digest', 'sharp-libvips'] as const) {
        expect(gate('true', { [job]: result }), `${job} ${result}`).toBe(1);
      }
    }
    expect(gate('false', { ...skippedHeavy, 'workflow-lint': 'failure' })).toBe(1);
    expect(gate('false', { ...skippedHeavy, 'pin-digest': 'failure' })).toBe(1);
    expect(gate('false', { ...skippedHeavy, container: 'failure' })).toBe(1);
    expect(gate('false', { ...skippedHeavy, 'sharp-libvips': 'failure' })).toBe(1);
  });

  it.skipIf(skipUnless('bash', bash.status === 0))('fails when the change filter did not produce a verdict', () => {
    expect(gate('', {})).toBe(1);
    expect(gate('false', { ...skippedHeavy, changes: 'failure' })).toBe(1);
  });
});

describe('the pinned 7-Zip the corpus and the speed rows run the product with', () => {
  const PINNED_ACTION = './.github/actions/pinned-7zip';
  const actionText = read(path.join(ROOT, '.github', 'actions', 'pinned-7zip', 'action.yml'));
  const action = parse(actionText) as { inputs: Record<string, { default?: string }>; runs: { steps: Step[] } };
  const actionStep = action.runs.steps[0];
  const dockerArg = (name: string): string => {
    const match = new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(read(path.join(ROOT, 'Dockerfile.worker')));
    if (!match) throw new Error(`Dockerfile.worker has no ARG ${name}`);
    return match[1];
  };
  const pinnedStepIndex = (workflow: Workflow, job: string): number => {
    const index = workflow.jobs[job].steps.findIndex((step) => step.uses === PINNED_ACTION);
    if (index < 0) throw new Error(`no step uses ${PINNED_ACTION} in ${job}`);
    return index;
  };

  it('is the build the worker image ships (it has the RAR decoders the distribution package lacks): same version and digest as Dockerfile.worker', () => {
    const env = actionStep.env as Record<string, string>;
    for (const key of ['SEVEN_ZIP_VERSION', 'SEVEN_ZIP_RELEASE', 'SEVEN_ZIP_SHA256_X64']) {
      expect(env[key], key).toBe(dockerArg(key));
    }
  });

  it('is verified against its digest and its RAR decoder, and exports P7ZIP_PATH only when asked', () => {
    const script = actionStep.run ?? '';
    expect(script).toContain('sha256sum --check --strict');
    expect(script).toContain("grep -q ' Rar5 '");
    expect(script).toMatch(/if \[ "\$\{EXPORT_ENV\}" = "true" \]; then echo "P7ZIP_PATH=.*" >> "\$\{GITHUB_ENV\}"; fi/);
    expect(action.inputs['export-env'].default).toBe('false');
    for (const { step } of stepsOf(ci)) expect(step.env ?? {}, step.name).not.toHaveProperty('SEVEN_ZIP_SHA256_X64');
    for (const { step } of stepsOf(nightly)) expect(step.env ?? {}, step.name).not.toHaveProperty('SEVEN_ZIP_SHA256_X64');
  });

  it('is installed and exported before the corpus runs and before every speed row is timed', () => {
    const jobs: Array<[Workflow, string, string]> = [
      [nightly, 'realworld', 'Run the corpus shard'],
      [nightly, 'bench-parity-speed', 'Run the speed parity benchmark'],
      [nightly, 'bench-ab-speed', 'Measure the speed rows against that commit'],
    ];
    for (const [workflow, job, runName] of jobs) {
      const install = pinnedStepIndex(workflow, job);
      expect(workflow.jobs[job].steps[install].with?.['export-env'], job).toBe('true');
      expect(install, job).toBeLessThan(workflow.jobs[job].steps.findIndex((step) => step.name === runName));
    }
  });

  it('runs the archive suites of the integration job with that build through P7ZIP_PATH only for that step', () => {
    const steps = ci.jobs.integration.steps;
    const install = pinnedStepIndex(ci, 'integration');
    const archive = steps.findIndex((step) => step.name === 'Run archive tests against pinned 7-Zip');
    expect(install).toBeLessThan(archive);
    expect(steps[install].with?.['export-env'] ?? 'false').toBe('false');
    expect((steps[archive].env as Record<string, string>).P7ZIP_PATH).toBe(`\${{ steps.${steps[install].id}.outputs.path }}`);
  });
});

describe('files of the base that a job compares with', () => {
  const MERGE_PARENT = `parent="$(git cat-file -p HEAD | sed -n 's/^parent //p' | head -1)"`;

  it('are read from the first parent of the tested merge, never from the base branch as it is now', () => {
    const readers = stepsOf(ci).filter(({ step }) => /git show "[^"]*:/.test(step.run ?? ''));
    expect(readers.map(({ step }) => step.name)).toEqual(
      expect.arrayContaining([
        'Check the code-smell baseline does not grow against the base branch',
        'Check public API surface SemVer compatibility against the base branch',
        'Read the gap file and the baseline of the base',
      ])
    );
    for (const { job, step } of readers) {
      const script = step.run ?? '';
      expect(script, `${job}: ${step.name}`).toContain(MERGE_PARENT);
      expect(script, `${job}: ${step.name}`).not.toMatch(/git show "origin\//);
    }
  });
});

describe('nightly ab_base_ref validation (#761)', () => {
  it('validates ab_base_ref in nightly.yml before git fetch and passes it after --', () => {
    const baseStep = nightly.jobs['bench-ab-speed'].steps.find((step) => step.id === 'base');
    expect(baseStep?.env?.AB_BASE_REF).toBe('${{ inputs.ab_base_ref }}');
    expect(baseStep?.run).toContain('"$AB_BASE_REF" == -*');
    expect(baseStep?.run).toContain('"$AB_BASE_REF" == *..*');
    expect(baseStep?.run).toContain('^[0-9A-Za-z._/-]{1,256}$');
    expect(baseStep?.run).toContain('git fetch --no-tags --depth=1 origin -- "$AB_BASE_REF"');
  });
});

describe('the uptime workflow', () => {
  const uptime = parse(read(path.join(WORKFLOWS, 'uptime.yml'))) as Workflow & { on: { schedule: { cron: string }[] } };
  const job = uptime.jobs.probe;
  const script = (job.steps ?? []).map((step) => String(step.run ?? '')).join('\n');

  it('probes every 15 minutes off the hour and can be started by hand', () => {
    expect(uptime.on.schedule.map((entry) => entry.cron)).toEqual(['7,22,37,52 * * * *']);
    expect(uptime.on).toHaveProperty('workflow_dispatch');
  });

  it('reads the public readiness probe over HTTPS only, with no secret and read-only permissions', () => {
    expect(uptime.permissions).toEqual({ contents: 'read' });
    expect(job['timeout-minutes']).toBeLessThanOrEqual(5);
    expect(JSON.stringify(job)).toContain('https://convert.aquilaxk.site/api/health');
    expect(script).toContain("--proto '=https'");
    expect(JSON.stringify(uptime)).not.toContain('secrets.');
  });

  it('passes only on 200 with a healthy status, and fails after three tries', () => {
    expect(script).toContain('[ "$code" = "200" ]');
    expect(script).toContain('"status":"healthy"');
    expect(script).toContain('for attempt in 1 2 3');
    expect(script.trimEnd().endsWith('exit 1')).toBe(true);
  });

  it('runs the synthetic public canary probe script against production before the readiness check', () => {
    const steps = job.steps ?? [];
    const canaryIdx = steps.findIndex((step) => step.name === 'Run synthetic public canary probes');
    const readinessIdx = steps.findIndex((step) => step.name === 'Read the readiness probe of production');
    expect(canaryIdx).toBe(1);
    expect(readinessIdx).toBe(2);
    expect(steps[canaryIdx]?.run?.trim()).toBe(
      'node scripts/run-canary-probe.mjs --base-url https://convert.aquilaxk.site --mode public --retries 3 --retry-delay-ms 15000 --max-latency-ms 15000 --timeout-ms 15000'
    );
  });
});

describe('the project page workflow', () => {
  const build = docsWorkflow.jobs.build;
  const deploy = docsWorkflow.jobs.deploy;
  const buildAction = (build.steps ?? []).find((step) => step.uses?.startsWith('withastro/action@'));

  it('starts with no permission, and each job asks only for what it needs', () => {
    expect(docsWorkflow.permissions).toEqual({});
    expect(build.permissions).toEqual({ contents: 'read' });
    expect(deploy.permissions).toEqual({ pages: 'write', 'id-token': 'write' });
    expect(JSON.stringify(docsWorkflow)).not.toContain('secrets.');
  });

  it('runs for a push to main that changes the site, its workflow or the registry stats it reads, and by hand', () => {
    expect(docsWorkflow.on.push.branches).toEqual(['main']);
    expect(docsWorkflow.on.push.paths).toEqual(['docs-site/**', 'docs/generated/registry-stats.json', '.github/workflows/deploy-docs.yml']);
    expect(docsWorkflow.on).toHaveProperty('workflow_dispatch');
    expect(docsWorkflow.on).not.toHaveProperty('pull_request');
  });

  it('refuses any ref but main before it checks out, and checks out the pushed commit without credentials', () => {
    const [guard, checkout] = build.steps ?? [];
    expect(guard.run).toContain('test "$GITHUB_REF" = refs/heads/main');
    expect(checkout.uses).toMatch(/^actions\/checkout@/);
    expect(checkout.with).toMatchObject({ ref: '${{ github.sha }}', 'persist-credentials': false });
  });

  it('builds docs-site with npm from its own lockfile, and publishes one build at a time', () => {
    expect(buildAction?.with).toMatchObject({ path: './docs-site', 'package-manager': 'npm' });
    expect(docsWorkflow.concurrency).toEqual({ group: 'pages', 'cancel-in-progress': false });
    expect(deploy.needs).toBe('build');
    expect(deploy.environment).toMatchObject({ name: 'github-pages' });
    expect(deploy.steps.some((step) => step.uses?.startsWith('actions/deploy-pages@'))).toBe(true);
  });

  it('bounds both jobs with a timeout', () => {
    expect(build['timeout-minutes']).toBeLessThanOrEqual(15);
    expect(deploy['timeout-minutes']).toBeLessThanOrEqual(10);
  });
});

describe('the production probe workflow', () => {
  const probe = probeWorkflow as Workflow & { on: { schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, unknown> } } };
  const job = probe.jobs.probe;
  const steps = job.steps ?? [];
  const byName = (name: string): Step => steps.find((step) => step.name === name) ?? ({} as Step);
  const guarded = steps.filter((step) => step.name !== 'Choose the mode' && step.name !== 'Check for the API key');
  const scratch = mkdtempSync(path.join(tmpdir(), 'probe-mode-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it('runs every day at 19:13 UTC and every Sunday at 17:41 UTC (Monday 02:41 KST), and by hand with mode, pairs, limit and opt-in raw_sync', () => {
    expect(probe.on.schedule.map((entry) => entry.cron)).toEqual(['13 19 * * *', '41 17 * * 0']);
    expect(Object.keys(probe.on.workflow_dispatch.inputs)).toEqual(['mode', 'pairs', 'limit', 'raw_sync']);
    expect(probe.on.workflow_dispatch.inputs.raw_sync).toMatchObject({ type: 'boolean', default: false });
    expect(probe.env?.WEEKLY_CRON).toBe(probe.on.schedule[1].cron);
  });

  it('reads the repository and nothing else, and never lets two runs overlap or cancels one that waits', () => {
    expect(probe.permissions).toEqual({ contents: 'read' });
    expect(probe.concurrency).toEqual({ group: 'production-probe', 'cancel-in-progress': false });
  });

  it('has one job on the pinned runner with a timeout that fits the weekly time cap of 150 minutes', () => {
    expect(Object.keys(probe.jobs)).toEqual(['probe']);
    expect(job['runs-on']).toBe('ubuntu-24.04');
    expect(job['timeout-minutes']).toBeGreaterThan(150);
    expect(job['timeout-minutes']).toBeLessThanOrEqual(240);
  });

  it('hands the secret to the key check and to the probe step only, never to the whole job or to an action', () => {
    expect(JSON.stringify(probe.env ?? {})).not.toContain('secrets.');
    expect(job.env).toBeUndefined();
    const withSecret = steps.filter((step) => JSON.stringify(step).includes('secrets.'));
    expect(withSecret.map((step) => step.name)).toEqual(['Check for the API key', 'Probe production']);
    for (const step of withSecret) expect(step.env).toEqual(expect.objectContaining({ EASYCONVERT_PROD_PROBE_API_KEY: '${{ secrets.EASYCONVERT_PROD_PROBE_API_KEY }}' }));
    expect(byName('Probe production').uses).toBeUndefined();
  });

  it('skips with a notice and a success, not a failure, when the secret is missing: every other step waits for the key check', () => {
    const check = byName('Check for the API key').run ?? '';
    expect(check).toContain('::notice');
    expect(check).not.toMatch(/exit [1-9]/);
    for (const step of guarded) expect(step.if, step.name).toContain("steps.key.outputs.present == 'true'");
  });

  it('keeps the report and the summary whether the gate passed or not, and puts the inputs in env, not in the script', () => {
    expect(byName('Show the report in the job summary').if).toMatch(/^always\(\)/);
    expect(byName('Show the report in the job summary').run).toContain('$GITHUB_STEP_SUMMARY');
    expect(byName('Keep the report').if).toMatch(/^always\(\)/);
    expect(byName('Keep the report').with?.path).toBe('probe-results/');
    expect(JSON.stringify(byName('Probe production').run)).not.toContain('${{');
  });

  it('runs the probe script with strict tools, so a missing reader fails the run, and forwards --raw-sync only when opt-in raw_sync is true', () => {
    const step = byName('Probe production');
    const run = step.run ?? '';
    expect(run).toContain('--strict-tools');
    expect(run.trim().split('\n').at(-1)).toBe('npx tsx bench/production/run.ts "${args[@]}"');
    expect(step.env?.INPUT_RAW_SYNC).toBe('${{ inputs.raw_sync }}');

    const binDir = path.join(scratch, 'probe-bin');
    mkdirSync(binDir, { recursive: true });
    const fakeNpx = path.join(binDir, 'npx');
    writeFileSync(fakeNpx, '#!/bin/sh\nprintf "%s\\n" "$*"\n', { mode: 0o755 });
    const invoke = (rawSync: string): string => {
      const res = spawnSync('bash', ['-c', run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          MODE: 'daily',
          INPUT_PAIRS: '',
          INPUT_LIMIT: '',
          INPUT_RAW_SYNC: rawSync,
          DAILY_CREDIT_BUDGET: '120',
          WEEKLY_CREDIT_BUDGET: '4000',
          OVERRIDE_CREDIT_BUDGET: '',
        },
      });
      expect(res.status, res.stderr).toBe(0);
      return res.stdout.trim();
    };
    expect(invoke('')).not.toContain('--raw-sync');
    expect(invoke('false')).not.toContain('--raw-sync');
    expect(invoke('true')).toContain('--raw-sync');
  });

  it('picks the weekly mode for the Sunday schedule, the input for a manual run and the daily mode otherwise', () => {
    const script = byName('Choose the mode').run ?? '';
    let runs = 0;
    const decide = (event: string, schedule: string, input: string): string => {
      const output = path.join(scratch, `output-${runs++}`);
      const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, EVENT: event, SCHEDULE: schedule, INPUT_MODE: input, WEEKLY_CRON: '41 17 * * 0', GITHUB_OUTPUT: output } });
      return run.status === 0 ? readFileSync(output, 'utf-8').trim() : run.stderr;
    };
    expect(decide('schedule', '41 17 * * 0', '')).toBe('mode=weekly');
    expect(decide('schedule', '13 19 * * *', '')).toBe('mode=daily');
    expect(decide('workflow_dispatch', '', 'weekly')).toBe('mode=weekly');
    expect(decide('workflow_dispatch', '', 'daily')).toBe('mode=daily');
  });
});

describe('the browser E2E workflow triggers', () => {
  const pushTrigger = e2e.on.push as { branches: string[]; paths: string[] };
  const prTrigger = e2e.on.pull_request as { branches: string[]; types: string[]; paths: string[] };
  const scheduleTrigger = e2e.on.schedule as Array<{ cron: string }>;

  it('scopes push and pull request runs to browser, API, web, i18n, and worker inputs and keeps a daily full schedule and manual dispatch', () => {
    expect(pushTrigger.branches).toEqual(['main']);
    expect(prTrigger.branches).toEqual(['main']);
    expect(prTrigger.types).toEqual(['opened', 'synchronize', 'reopened']);
    expect(pushTrigger.paths).toEqual(prTrigger.paths);
    expect(pushTrigger.paths).toEqual(
      expect.arrayContaining(['src/**', 'messages/**', 'public/**', 'docs/legal/**', 'e2e/**', 'playwright.config.ts', 'package.json', 'package-lock.json', '.github/workflows/e2e-browser.yml'])
    );
    expect(scheduleTrigger).toEqual([{ cron: '47 4 * * *' }]);
    expect('workflow_dispatch' in e2e.on).toBe(true);
  });
});

describe('the SDK publish workflow', () => {
  it('starts with empty permissions and runs the nine expected publish pipeline jobs', () => {
    expect(publishSdkWorkflow.permissions).toEqual({});
    expect(Object.keys(publishSdkWorkflow.jobs)).toEqual([
      'verify-and-build',
      'verify-node-matrix',
      'publish-npm-ts',
      'publish-npm-cli',
      'publish-npm-archive',
      'publish-npm-format-signatures',
      'publish-npm-subtitles',
      'publish-npm-mcp',
      'publish-pypi',
    ]);
    const dispatchInputs = (
      publishSdkWorkflow.on.workflow_dispatch as { inputs?: { target?: { options?: string[] } } } | undefined
    )?.inputs;
    expect(dispatchInputs?.target?.options).toContain('npm-mcp');
  });

  it('disables setup-node caching on every Node.js job to prevent cache poisoning in tag-triggered publishing', () => {
    const setupNodeSteps = stepsOf(publishSdkWorkflow).filter(({ step }) => String(step.uses ?? '').startsWith('actions/setup-node@'));
    expect(setupNodeSteps).toHaveLength(8);
    for (const { job, step } of setupNodeSteps) {
      expect(step.with?.cache, `${job}: cache must not be enabled`).toBeUndefined();
      expect(step.with?.['package-manager-cache'], `${job}: package-manager-cache must be false`).toBe(false);
    }
  });

  it('verifies packed npm tarballs across Node 20.0.0, 20, 22, and 24 before any npm publish job runs', () => {
    const matrixJob = publishSdkWorkflow.jobs['verify-node-matrix'];
    expect(matrixJob.needs).toBe('verify-and-build');
    expect(matrixJob.permissions).toEqual({ contents: 'read' });
    expect(matrixJob.strategy?.matrix?.['node-version']).toEqual(['20.0.0', '20', '22', '24']);
    const runSteps = matrixJob.steps.map((step) => step.run ?? '').join('\n');
    expect(runSteps).toContain('node scripts/verify-packages-runtime.mjs');
  });

  it('enforces OIDC Trusted Publishing, provenance, npm environment, and verify-and-build + verify-node-matrix dependencies on every npm publish job', () => {
    const npmJobs = [
      'publish-npm-ts',
      'publish-npm-cli',
      'publish-npm-archive',
      'publish-npm-format-signatures',
      'publish-npm-subtitles',
      'publish-npm-mcp',
    ] as const;
    for (const jobName of npmJobs) {
      const job = publishSdkWorkflow.jobs[jobName];
      expect(job.needs, jobName).toEqual(['verify-and-build', 'verify-node-matrix']);
      expect(job.environment?.name, jobName).toBe('npm');
      expect(job.permissions, jobName).toEqual({ contents: 'read', 'id-token': 'write' });
      const publishStep = job.steps.find((step) => (step.run ?? '').includes('npm publish'));
      expect(publishStep?.run, `${jobName}: npm publish command`).toContain('npm publish --provenance --access public');
      expect(publishStep?.run, `${jobName}: idempotent npm view pre-check`).toContain('npm view "${pkg_name}@${pkg_version}" version --registry https://registry.npmjs.org/');
      expect(publishStep!.run!.indexOf('npm view')).toBeLessThan(publishStep!.run!.indexOf('npm publish'));
    }
    const pushTags = (publishSdkWorkflow.on.push as { tags?: string[] } | undefined)?.tags ?? [];
    expect(pushTags).toEqual(expect.arrayContaining(['sdk-v*', 'packages-v*']));
  });

  it('skips npm publish cleanly when the package version is already published and publishes when absent', () => {
    const cliJob = publishSdkWorkflow.jobs['publish-npm-cli'];
    const publishStep = cliJob.steps.find((step) => (step.run ?? '').includes('npm publish'));
    const script = publishStep?.run ?? '';
    expect(script).not.toBe('');

    const dir = mkdtempSync(path.join(tmpdir(), 'publish-sdk-idempotent-'));
    try {
      const binDir = path.join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'filefairy-cli', version: '1.1.0' }));
      const logFile = path.join(dir, 'npm.log');
      const fakeNpm = path.join(binDir, 'npm');
      writeFileSync(
        fakeNpm,
        [
          '#!/bin/sh',
          'printf "%s\\n" "$*" >> "$FAKE_NPM_LOG"',
          'if [ "$1" = "view" ]; then',
          '  if [ "$FAKE_PUBLISHED" = "match" ]; then printf "1.1.0\\n"; exit 0; fi',
          '  if [ "$FAKE_PUBLISHED" = "empty" ]; then exit 0; fi',
          '  exit 1',
          'fi',
          'exit 0',
        ].join('\n'),
        { mode: 0o755 }
      );
      const runCase = (mode: 'match' | 'empty' | 'missing') => {
        writeFileSync(logFile, '');
        const res = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            NPM_TOKEN: '',
            FAKE_NPM_LOG: logFile,
            FAKE_PUBLISHED: mode,
          },
        });
        expect(res.status, res.stderr).toBe(0);
        return { stdout: res.stdout, calls: readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) };
      };

      const skipped = runCase('match');
      expect(skipped.stdout).toContain('Skipping publish: filefairy-cli@1.1.0 is already published on npm.');
      expect(skipped.calls).toEqual(['view filefairy-cli@1.1.0 version --registry https://registry.npmjs.org/']);

      for (const mode of ['empty', 'missing'] as const) {
        const published = runCase(mode);
        expect(published.calls, mode).toEqual([
          'view filefairy-cli@1.1.0 version --registry https://registry.npmjs.org/',
          'publish --provenance --access public',
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
