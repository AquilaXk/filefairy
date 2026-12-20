#!/usr/bin/env node
/**
 * Detects GitHub Actions workflow runs that failed solely because one or more jobs
 * were never acquired by a runner (runner_id absent/0 and zero executed steps), and
 * triggers `rerun-failed-jobs` up to MAX_ATTEMPTS.
 *
 * Fail-closed: if any non-aggregator job actually executed steps and failed, or if
 * the attempt limit has been reached, no rerun is requested.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_JOB_PAGES = 10;
const REQUEST_TIMEOUT_MS = 15_000;
const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

function isValidRepo(repo) {
  if (!REPO_PATTERN.test(repo)) return false;
  const [, name] = repo.split('/');
  return name !== '.' && name !== '..' && !repo.includes('..');
}

/**
 * Gate/aggregator jobs that run with `if: always()` and fail solely because an upstream
 * job failed to acquire a runner. Their failure does not mask an unacquired upstream job.
 */
export const AGGREGATOR_JOB_NAMES = new Set(['verify', 'realworld-gate', 'gate']);

const BENIGN_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);

function sanitizeSummaryText(value) {
  return String(value).replace(/[`\r\n]/g, ' ').trim();
}

/**
 * Returns true when a failed job shows the GitHub Actions unacquired-runner signature:
 * conclusion === 'failure', no runner assigned (runner_id absent or 0, runner_name empty),
 * and zero executed steps (empty steps array or all steps still queued with null conclusion).
 */
export function isUnacquiredJob(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.conclusion !== 'failure') return false;
  const hasRunner = typeof job.runner_id === 'number' && job.runner_id > 0;
  const hasRunnerName = typeof job.runner_name === 'string' && job.runner_name.trim() !== '';
  if (hasRunner || hasRunnerName) return false;

  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (steps.length === 0) return true;
  return steps.every((step) => step && step.conclusion == null && (step.status === 'queued' || step.status == null));
}

/**
 * Classifies a completed workflow run attempt to decide whether `rerun-failed-jobs`
 * should be triggered.
 */
export function classifyRunForRerun(jobs, attempt, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
  if (!Number.isInteger(attempt) || attempt < 1) {
    return { shouldRerun: false, reason: 'invalid_attempt', unacquiredJobs: [], realFailureJobs: [], aggregatorFailureJobs: [] };
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 2 || attempt >= maxAttempts) {
    return { shouldRerun: false, reason: 'attempt_limit_reached', unacquiredJobs: [], realFailureJobs: [], aggregatorFailureJobs: [] };
  }
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { shouldRerun: false, reason: 'no_jobs', unacquiredJobs: [], realFailureJobs: [], aggregatorFailureJobs: [] };
  }

  const unacquiredJobs = [];
  const realFailureJobs = [];
  const aggregatorFailureJobs = [];

  for (const job of jobs) {
    if (!job || typeof job !== 'object') {
      realFailureJobs.push('job#invalid');
      continue;
    }
    if (BENIGN_CONCLUSIONS.has(job.conclusion)) continue;
    const name = typeof job.name === 'string' ? job.name : `job#${String(job.id ?? 'unknown')}`;
    if (isUnacquiredJob(job)) {
      unacquiredJobs.push(name);
    } else if (job.conclusion === 'failure' && AGGREGATOR_JOB_NAMES.has(name)) {
      aggregatorFailureJobs.push(name);
    } else {
      realFailureJobs.push(name);
    }
  }

  if (unacquiredJobs.length === 0) {
    return { shouldRerun: false, reason: 'no_unacquired_jobs', unacquiredJobs, realFailureJobs, aggregatorFailureJobs };
  }
  if (realFailureJobs.length > 0) {
    return { shouldRerun: false, reason: 'mixed_with_real_failure', unacquiredJobs, realFailureJobs, aggregatorFailureJobs };
  }
  return { shouldRerun: true, reason: 'unacquired_runner_only', unacquiredJobs, realFailureJobs, aggregatorFailureJobs };
}

function authHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'filefairy-ci-rerun-unacquired',
  };
}

export async function fetchAttemptJobs({ repo, runId, attempt, token, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  const allJobs = [];
  let expectedTotal = null;
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const url = `${apiBase}/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
    const response = await fetchImpl(url, {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`GET ${url} failed with HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    const payload = await response.json();
    const pageJobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
    allJobs.push(...pageJobs);
    if (typeof payload?.total_count === 'number') expectedTotal = payload.total_count;
    if (expectedTotal !== null && allJobs.length >= expectedTotal) return allJobs;
    if (pageJobs.length < 100) {
      if (expectedTotal !== null && allJobs.length < expectedTotal) {
        throw new Error(`incomplete jobs response for run #${runId}: received ${allJobs.length} of ${expectedTotal}`);
      }
      return allJobs;
    }
  }
  if (expectedTotal === null || allJobs.length < expectedTotal) {
    throw new Error(`job listing exceeded MAX_JOB_PAGES (${MAX_JOB_PAGES}) for run #${runId}: fetched ${allJobs.length} of ${expectedTotal ?? 'unknown'}`);
  }
  return allJobs;
}

export async function requestRerunFailedJobs({ repo, runId, token, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  const url = `${apiBase}/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: authHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`POST ${url} failed with HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{ fetchImpl?: typeof fetch; apiBase?: string; log?: (msg: string) => void }} [options]
 */
export async function runFromEnv(env = process.env, { fetchImpl = fetch, apiBase = 'https://api.github.com', log = console.log } = {}) {
  const repo = (env.GITHUB_REPOSITORY ?? '').trim();
  const runId = (env.WORKFLOW_RUN_ID ?? '').trim();
  const attemptRaw = (env.WORKFLOW_RUN_ATTEMPT ?? '').trim();
  const maxAttemptsRaw = (env.MAX_ATTEMPTS ?? String(DEFAULT_MAX_ATTEMPTS)).trim();
  const token = (env.GH_TOKEN ?? '').trim();
  const workflowName = (env.WORKFLOW_NAME ?? 'unknown').trim();

  if (!isValidRepo(repo)) throw new Error(`invalid GITHUB_REPOSITORY: ${JSON.stringify(repo)}`);
  if (!POSITIVE_INT_PATTERN.test(runId)) throw new Error(`invalid WORKFLOW_RUN_ID: ${JSON.stringify(runId)}`);
  if (!POSITIVE_INT_PATTERN.test(attemptRaw)) throw new Error(`invalid WORKFLOW_RUN_ATTEMPT: ${JSON.stringify(attemptRaw)}`);
  if (!POSITIVE_INT_PATTERN.test(maxAttemptsRaw)) throw new Error(`invalid MAX_ATTEMPTS: ${JSON.stringify(maxAttemptsRaw)}`);
  if (!token) throw new Error('GH_TOKEN is required');

  const attempt = Number(attemptRaw);
  const maxAttempts = Number(maxAttemptsRaw);
  if (attempt >= maxAttempts) {
    const decision = classifyRunForRerun([], attempt, maxAttempts);
    log(`skip rerun for ${workflowName} #${runId} (attempt ${attempt}/${maxAttempts}): ${decision.reason}`);
    return decision;
  }

  const jobs = await fetchAttemptJobs({ repo, runId, attempt, token, fetchImpl, apiBase });
  const decision = classifyRunForRerun(jobs, attempt, maxAttempts);
  log(
    `evaluated ${workflowName} #${runId} attempt ${attempt}/${maxAttempts}: ` +
      `decision=${decision.shouldRerun ? 'rerun' : 'skip'} reason=${decision.reason} ` +
      `unacquired=[${decision.unacquiredJobs.join(', ')}] realFailures=[${decision.realFailureJobs.join(', ')}]`
  );

  if (decision.shouldRerun) {
    await requestRerunFailedJobs({ repo, runId, token, fetchImpl, apiBase });
    log(`requested rerun-failed-jobs for ${workflowName} #${runId} (attempt ${attempt} -> ${attempt + 1})`);
  }

  if (env.GITHUB_STEP_SUMMARY) {
    const safeWorkflow = sanitizeSummaryText(workflowName);
    const lines = [
      `### Unacquired runner check: ${safeWorkflow} (#${runId}, attempt ${attempt}/${maxAttempts})`,
      `- Action: **${decision.shouldRerun ? 'rerun-failed-jobs requested' : 'skipped'}** (\`${decision.reason}\`)`,
      `- Unacquired jobs: ${decision.unacquiredJobs.length > 0 ? decision.unacquiredJobs.map((n) => `\`${sanitizeSummaryText(n)}\``).join(', ') : 'none'}`,
      `- Real failed jobs: ${decision.realFailureJobs.length > 0 ? decision.realFailureJobs.map((n) => `\`${sanitizeSummaryText(n)}\``).join(', ') : 'none'}`,
      '',
    ];
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n'), 'utf8');
  }
  return decision;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runFromEnv().catch((error) => {
    console.error(`ci-rerun-unacquired: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
