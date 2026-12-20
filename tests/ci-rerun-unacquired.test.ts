import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  AGGREGATOR_JOB_NAMES,
  classifyRunForRerun,
  fetchAttemptJobs,
  isUnacquiredJob,
  runFromEnv,
} from '../scripts/ci-rerun-unacquired.mjs';

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'rerun-unacquired.yml');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeUnacquiredJob(name: string) {
  return { id: 1001, name, conclusion: 'failure', runner_id: 0, runner_name: '', steps: [] };
}

function makeRealFailedJob(name: string) {
  return {
    id: 1002,
    name,
    conclusion: 'failure',
    runner_id: 42,
    runner_name: 'GitHub Actions 42',
    steps: [
      { name: 'Checkout', status: 'completed', conclusion: 'success' },
      { name: 'Run tests', status: 'completed', conclusion: 'failure' },
    ],
  };
}

function makePassedJob(name: string) {
  return {
    id: 1003,
    name,
    conclusion: 'success',
    runner_id: 43,
    runner_name: 'GitHub Actions 43',
    steps: [{ name: 'Run', status: 'completed', conclusion: 'success' }],
  };
}

describe('isUnacquiredJob', () => {
  it('detects failure with runner_id 0/null and empty or queued-only steps', () => {
    expect(isUnacquiredJob(makeUnacquiredJob('tests (3/8)'))).toBe(true);
    expect(isUnacquiredJob({ name: 'tests (4/8)', conclusion: 'failure', runner_id: null, runner_name: null, steps: [{ status: 'queued', conclusion: null }] })).toBe(true);
  });

  it('rejects jobs that acquired a runner, executed a step, or did not fail', () => {
    expect(isUnacquiredJob(makeRealFailedJob('tests (3/8)'))).toBe(false);
    expect(isUnacquiredJob(makePassedJob('tests (1/8)'))).toBe(false);
    expect(isUnacquiredJob({ name: 'cancelled', conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] })).toBe(false);
    expect(isUnacquiredJob({ name: 'assigned', conclusion: 'failure', runner_id: 99, runner_name: '', steps: [] })).toBe(false);
    expect(isUnacquiredJob({ name: 'named', conclusion: 'failure', runner_id: 0, runner_name: 'runner-1', steps: [] })).toBe(false);
    expect(isUnacquiredJob({ name: 'ran-step', conclusion: 'failure', runner_id: 0, runner_name: '', steps: [{ status: 'completed', conclusion: 'failure' }] })).toBe(false);
  });
});

describe('classifyRunForRerun', () => {
  it('requests rerun when only unacquired jobs failed alongside an aggregator gate job like verify', () => {
    const decision = classifyRunForRerun(
      [makePassedJob('checks'), makeUnacquiredJob('tests (3/8)'), makeRealFailedJob('verify')],
      1,
      3
    );
    expect(decision.shouldRerun).toBe(true);
    expect(decision.reason).toBe('unacquired_runner_only');
    expect(decision.unacquiredJobs).toEqual(['tests (3/8)']);
    expect(decision.aggregatorFailureJobs).toEqual(['verify']);
    expect(decision.realFailureJobs).toEqual([]);
  });

  it('never reruns when a non-aggregator job had a real step failure, even if another job was unacquired', () => {
    const mixed = classifyRunForRerun(
      [makeUnacquiredJob('tests (3/8)'), makeRealFailedJob('checks'), makeRealFailedJob('verify')],
      1,
      3
    );
    expect(mixed.shouldRerun).toBe(false);
    expect(mixed.reason).toBe('mixed_with_real_failure');
    expect(mixed.realFailureJobs).toEqual(['checks']);

    const realOnly = classifyRunForRerun([makeRealFailedJob('tests (1/8)'), makeRealFailedJob('verify')], 1, 3);
    expect(realOnly.shouldRerun).toBe(false);
    expect(realOnly.reason).toBe('no_unacquired_jobs');

    const mixedWithTimeout = classifyRunForRerun(
      [
        makeUnacquiredJob('tests (3/8)'),
        { id: 1004, name: 'tests (1/8)', conclusion: 'timed_out', runner_id: 55, runner_name: 'GitHub Actions 55', steps: [] },
        makeRealFailedJob('verify'),
      ],
      1,
      3
    );
    expect(mixedWithTimeout.shouldRerun).toBe(false);
    expect(mixedWithTimeout.reason).toBe('mixed_with_real_failure');
    expect(mixedWithTimeout.realFailureJobs).toEqual(['tests (1/8)']);

    const aggregatorTimedOut = classifyRunForRerun(
      [
        makeUnacquiredJob('tests (3/8)'),
        { id: 1005, name: 'verify', conclusion: 'timed_out', runner_id: 56, runner_name: 'GitHub Actions 56', steps: [] },
      ],
      1,
      3
    );
    expect(aggregatorTimedOut.shouldRerun).toBe(false);
    expect(aggregatorTimedOut.reason).toBe('mixed_with_real_failure');
    expect(aggregatorTimedOut.realFailureJobs).toEqual(['verify']);
  });

  it('stops rerunning once the attempt cap is reached or inputs are invalid', () => {
    const capped = classifyRunForRerun([makeUnacquiredJob('tests (3/8)')], 3, 3);
    expect(capped.shouldRerun).toBe(false);
    expect(capped.reason).toBe('attempt_limit_reached');

    const invalid = classifyRunForRerun([makeUnacquiredJob('tests (3/8)')], 0, 3);
    expect(invalid.shouldRerun).toBe(false);
    expect(invalid.reason).toBe('invalid_attempt');

    const empty = classifyRunForRerun([], 1, 3);
    expect(empty.shouldRerun).toBe(false);
    expect(empty.reason).toBe('no_jobs');
  });

  it('includes the expected aggregate gate jobs', () => {
    expect([...AGGREGATOR_JOB_NAMES].sort()).toEqual(['gate', 'realworld-gate', 'verify']);
  });
});

describe('runFromEnv and pagination', () => {
  it('fetches paginated jobs and triggers rerun-failed-jobs once for unacquired failures', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const page1 = Array.from({ length: 100 }, (_, i) => makePassedJob(`shard-${i + 1}`));
    const page2 = [makeUnacquiredJob('tests (8/8)'), makeRealFailedJob('verify')];

    const fakeFetch = async (url: string, init?: { method?: string }) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      const parsed = new URL(url);
      if (parsed.searchParams.get('page') === '1') {
        return new Response(JSON.stringify({ total_count: 102, jobs: page1 }), { status: 200 });
      }
      if (parsed.searchParams.get('page') === '2') {
        return new Response(JSON.stringify({ total_count: 102, jobs: page2 }), { status: 200 });
      }
      if (url.endsWith('/rerun-failed-jobs')) {
        return new Response('', { status: 201 });
      }
      return new Response('unexpected', { status: 404 });
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rerun-summary-'));
    tempDirs.push(dir);
    const summaryPath = path.join(dir, 'summary.md');

    const decision = await runFromEnv(
      {
        GITHUB_REPOSITORY: 'AquilaXk/easyconvert',
        WORKFLOW_RUN_ID: '123456',
        WORKFLOW_RUN_ATTEMPT: '1',
        MAX_ATTEMPTS: '3',
        GH_TOKEN: 'test-token',
        WORKFLOW_NAME: 'CI',
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      { fetchImpl: fakeFetch as unknown as typeof fetch, log: () => {} }
    );

    expect(decision.shouldRerun).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      url: 'https://api.github.com/repos/AquilaXk/easyconvert/actions/runs/123456/rerun-failed-jobs',
      method: 'POST',
    });
    const summary = fs.readFileSync(summaryPath, 'utf8');
    expect(summary).toContain('rerun-failed-jobs requested');
    expect(summary).toContain('tests (8/8)');
  });

  it('does not call rerun-failed-jobs when failure is real or attempt limit is reached', async () => {
    let postCalls = 0;
    const fakeFetch = async (url: string, init?: { method?: string }) => {
      if ((init?.method ?? 'GET') === 'POST') postCalls += 1;
      return new Response(JSON.stringify({ total_count: 1, jobs: [makeRealFailedJob('checks')] }), { status: 200 });
    };

    const realDecision = await runFromEnv(
      {
        GITHUB_REPOSITORY: 'AquilaXk/easyconvert',
        WORKFLOW_RUN_ID: '999',
        WORKFLOW_RUN_ATTEMPT: '1',
        MAX_ATTEMPTS: '3',
        GH_TOKEN: 'test-token',
      },
      { fetchImpl: fakeFetch as unknown as typeof fetch, log: () => {} }
    );
    expect(realDecision.shouldRerun).toBe(false);
    expect(postCalls).toBe(0);

    const cappedDecision = await runFromEnv(
      {
        GITHUB_REPOSITORY: 'AquilaXk/easyconvert',
        WORKFLOW_RUN_ID: '999',
        WORKFLOW_RUN_ATTEMPT: '3',
        MAX_ATTEMPTS: '3',
        GH_TOKEN: 'test-token',
      },
      { fetchImpl: fakeFetch as unknown as typeof fetch, log: () => {} }
    );
    expect(cappedDecision.shouldRerun).toBe(false);
    expect(cappedDecision.reason).toBe('attempt_limit_reached');
    expect(postCalls).toBe(0);
  });

  it('throws on malformed env or HTTP failure', async () => {
    const neverFetch = async () => {
      throw new Error('fetch must not be called for invalid env');
    };
    for (const badRepo of ['../bad', 'owner/..', 'owner/.', 'owner/a..b', 'not-a-repo']) {
      await expect(
        runFromEnv(
          { GITHUB_REPOSITORY: badRepo, WORKFLOW_RUN_ID: '1', WORKFLOW_RUN_ATTEMPT: '1', GH_TOKEN: 't' },
          { fetchImpl: neverFetch as unknown as typeof fetch, log: () => {} }
        ),
        badRepo
      ).rejects.toThrow('invalid GITHUB_REPOSITORY');
    }

    const failFetch = async () => new Response('boom', { status: 500 });
    await expect(
      fetchAttemptJobs({ repo: 'a/b', runId: '1', attempt: 1, token: 't', fetchImpl: failFetch as unknown as typeof fetch })
    ).rejects.toThrow('HTTP 500');

    const truncatedFetch = async () =>
      new Response(JSON.stringify({ total_count: 1500, jobs: Array.from({ length: 100 }, (_, i) => makePassedJob(`j-${i}`)) }), { status: 200 });
    await expect(
      fetchAttemptJobs({ repo: 'a/b', runId: '1', attempt: 1, token: 't', fetchImpl: truncatedFetch as unknown as typeof fetch })
    ).rejects.toThrow('MAX_JOB_PAGES');
  });
});

describe('rerun-unacquired.yml workflow contract', () => {
  const wf = parse(fs.readFileSync(WORKFLOW_PATH, 'utf8')) as {
    on: { workflow_run: { workflows: string[]; types: string[] } };
    permissions: Record<string, string>;
    concurrency: { group: string; 'cancel-in-progress': boolean };
    jobs: { rerun: { if: string; 'runs-on': string; 'timeout-minutes': number; steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }> } };
  };

  it('monitors CI/test/nightly workflows while excluding deploy, uptime, soak, and itself', () => {
    expect(wf.on.workflow_run.types).toEqual(['completed']);
    expect(wf.on.workflow_run.workflows).toContain('CI');
    expect(wf.on.workflow_run.workflows).toContain('Nightly');
    expect(wf.on.workflow_run.workflows).not.toContain('Deploy to the OCI host');
    expect(wf.on.workflow_run.workflows).not.toContain('Deploy Docs to GitHub Pages');
    expect(wf.on.workflow_run.workflows).not.toContain('Uptime');
    expect(wf.on.workflow_run.workflows).not.toContain('Rerun unacquired jobs');
  });

  it('bounds reruns to same-repo failures under attempt 3, checks out default branch only without credentials, and uses minimal permissions', () => {
    expect(wf.permissions).toEqual({ contents: 'read', actions: 'write' });
    expect(wf.concurrency).toEqual({ group: 'rerun-unacquired-${{ github.event.workflow_run.id }}', 'cancel-in-progress': false });
    expect(wf.jobs.rerun['runs-on']).toBe('ubuntu-24.04');
    expect(wf.jobs.rerun['timeout-minutes']).toBeLessThanOrEqual(5);
    expect(wf.jobs.rerun.if).toContain("conclusion == 'failure'");
    expect(wf.jobs.rerun.if).toContain('run_attempt < 3');
    expect(wf.jobs.rerun.if).toContain('head_repository.full_name == github.repository');
    const checkout = wf.jobs.rerun.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    expect(checkout?.with?.ref).toBeUndefined();
    expect(checkout?.with?.['sparse-checkout']).toBe('scripts/ci-rerun-unacquired.mjs');
  });
});
