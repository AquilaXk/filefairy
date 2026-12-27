/**
 * Unified Live Production Full-Test Orchestrator (`npx tsx bench/production/full-run.ts`).
 *
 * Runs all 8 live production verification suites against https://convert.aquilaxk.site (or a target base URL)
 * under shared Governor guardrails (concurrency <= 2, credit reserve & budget, consecutive 5xx breaker,
 * Retry-After backoff, and LIFO resource cleanup):
 *   1. discovery        — health, edge 404 isolation, catalogue/OpenAPI/SEO, fail-closed auth & SSRF (0 credits)
 *   2. convert-deep     — ?raw=true, Idempotency-Key, respond-async, /api/convert(+batch), OCR, PDF/A, customFonts, encrypted PDF
 *   3. tools            — 100% parity (27/27) of /api/tools/** routes with independent CLI validators
 *   4. platform         — capture, v1 jobs & DAGs, tus/direct uploads, archives/inspect, presets, credentials, watched sources, signed URLs, sandbox hashes, webhooks/DLQ
 *   5. openapi-contract — OpenAPI 3.1 schema validation, passive ProbeClient response conformance, and safe active boundary probing (0 credits)
 *   6. clients          — live FileFairy CLI, TypeScript SDK, and MCP Server (stdio + Streamable HTTP)
 *   7. browser          — production-safe Playwright E2E across 5 locales, core pages, and real browser conversions
 *   8. pairs            — bench/production/run.ts (daily ~65 pairs + 52 diversity, or weekly 3,152 pairs + 52 diversity)
 *
 * Exit codes:
 *   0 — all selected suites passed with zero failed cases, zero cleanup errors, and no governor stop
 *   1 — one or more cases failed, cleanup failed, or the governor stopped the run
 *   2 — invalid CLI arguments, missing API key, or failed sample prefetch before execution
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArgumentError, commit, EXIT_ERROR, EXIT_GATE, EXIT_PASS, flag, positiveInt } from '../realworld/cli';
import {
  API_KEY_ENV,
  DEFAULT_CREDIT_RESERVE,
  PRODUCTION_BASE_URL,
  REPORT_SCHEMA,
  TIME_CAP_MS,
  resolveProductionApiKey,
} from './config';
import { isExpectedTypedError, type ClassificationReport } from './classify';
import { ProbeClient, scrubSecret } from './client';
import type { GateResult } from './gate';
import { Governor, StopRun } from './protect';
import {
  deepSamplesCacheDir,
  findDeepSample,
  readDeepSamplesManifest,
  resolveDeepSample,
} from './samples';
import { runClientsSuite } from './suite/clients-live';
import { runConvertDeepSuite } from './suite/convert-deep';
import { runDiscoverySuite } from './suite/discovery-and-security';
import { CleanupRegistry, buildSuiteSummary, readCreditsRemaining } from './suite/helpers';
import { OpenApiResponseObserver, runOpenApiContractSuite } from './suite/openapi-contract';
import { runPlatformSuite } from './suite/platform-v1';
import { runToolsSuite } from './suite/tools-all';
import type { SuiteCaseResult, SuiteContext, SuiteName, SuiteRunSummary } from './suite/types';
import type { RunReport } from './types';

export type FullProfile = 'smoke' | 'standard' | 'full';

export const ALL_SUITE_NAMES: readonly SuiteName[] = [
  'discovery',
  'convert-deep',
  'tools',
  'platform',
  'openapi-contract',
  'clients',
  'browser',
  'pairs',
] as const;

export interface ProfileSpec {
  readonly suites: readonly SuiteName[];
  readonly pairsMode: 'daily' | 'weekly';
  readonly creditBudget: number;
  readonly fetchMode: 'deep-only' | 'all';
  readonly timeCapMs: number;
  readonly description: string;
}

export const DEFAULT_PROFILES: Readonly<Record<FullProfile, ProfileSpec>> = {
  smoke: {
    suites: ['discovery', 'openapi-contract', 'clients'],
    pairsMode: 'daily',
    creditBudget: 100,
    fetchMode: 'deep-only',
    timeCapMs: 20 * 60_000,
    description: 'Fast public contract, OpenAPI 3.1 boundary conformance, security refusal, and CLI/SDK/MCP smoke check',
  },
  standard: {
    suites: ['discovery', 'convert-deep', 'tools', 'platform', 'openapi-contract', 'clients', 'browser', 'pairs'],
    pairsMode: 'daily',
    creditBudget: 350,
    fetchMode: 'deep-only',
    timeCapMs: TIME_CAP_MS.daily + 30 * 60_000,
    description: 'All 8 suites (27 tools, platform/v1, deep convert, OpenAPI 3.1 contract/boundary, CLI/SDK/MCP, browser E2E, daily ~65 pairs + 52 diversity)',
  },
  full: {
    suites: ['discovery', 'convert-deep', 'tools', 'platform', 'openapi-contract', 'clients', 'browser', 'pairs'],
    pairsMode: 'weekly',
    creditBudget: 4500,
    fetchMode: 'all',
    timeCapMs: TIME_CAP_MS.weekly + 45 * 60_000,
    description: 'All 8 suites plus full 333-format / 3,152-pair catalogue and 52 diversity fixtures',
  },
};

export interface FullRunArgs {
  readonly profile: FullProfile;
  readonly suites: readonly SuiteName[];
  readonly fetchSamples: boolean;
  readonly apiKeyEnv?: string;
  readonly baseUrl: string;
  readonly out: string;
  readonly creditBudget: number;
  readonly strictTools: boolean;
  readonly pairsLimit?: number;
  readonly pairs?: string;
  readonly rawSync: boolean;
  readonly dryRun: boolean;
}

export interface LatencyStats {
  readonly count: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
}

export interface PairsArtifactPaths {
  readonly probeJson: string;
  readonly probeMarkdown: string;
  readonly classificationJson: string;
  readonly classificationMarkdown: string;
  readonly gatePass: boolean | null;
  readonly topClusters: readonly {
    readonly failureClass: string;
    readonly count: number;
    readonly signature: string;
  }[];
}

export interface FullRunReport {
  readonly schema: number;
  readonly runId: string;
  readonly commit: string;
  readonly profile: FullProfile;
  readonly baseUrl: string;
  readonly apiKeySource: string;
  readonly strictTools: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly creditBudget: number;
  readonly creditsBefore: number | null;
  readonly creditsAfter: number | null;
  readonly creditsSpent: number | null;
  readonly stopped: { readonly reason: string; readonly message: string } | null;
  readonly totals: {
    readonly suites: number;
    readonly cases: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly cleanupErrors: number;
    readonly latency: LatencyStats;
  };
  readonly suites: readonly SuiteRunSummary[];
  readonly pairsArtifacts?: PairsArtifactPaths;
  readonly browserReportPath?: string;
}

const SUITE_NAME_SET: ReadonlySet<string> = new Set(ALL_SUITE_NAMES);
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_CHILD_CAPTURE_BYTES = 16 * 1024 * 1024;
const CHILD_KILL_GRACE_MS = 2_000;

function formatTimestampForDir(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
}

function validateBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ArgumentError(`--base-url is not a valid URL: ${raw}`);
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ArgumentError('--base-url must not carry credentials');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new ArgumentError('--base-url must use https (http is allowed only for loopback)');
  }
  return parsed.origin;
}

function parseProfile(value: string | undefined): FullProfile {
  if (value === undefined) return 'standard';
  if (value !== 'smoke' && value !== 'standard' && value !== 'full') {
    throw new ArgumentError(`--profile must be smoke, standard, or full (got "${value}")`);
  }
  return value;
}

function parseSuitesList(raw: string): SuiteName[] {
  const tokens = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (tokens.length === 0) {
    throw new ArgumentError(`--suites must list at least one suite (${ALL_SUITE_NAMES.join(',')})`);
  }
  const seen = new Set<SuiteName>();
  const result: SuiteName[] = [];
  for (const token of tokens) {
    if (!SUITE_NAME_SET.has(token)) {
      throw new ArgumentError(`unknown suite "${token}" in --suites (valid: ${ALL_SUITE_NAMES.join(', ')})`);
    }
    const suite = token as SuiteName;
    if (!seen.has(suite)) {
      seen.add(suite);
      result.push(suite);
    }
  }
  return result;
}

/**
 * Pure CLI argument parser for `bench/production/full-run.ts`.
 * Does not mutate `argv` and fails closed on unknown or malformed options.
 */
export function parseFullRunArgs(argv: readonly string[], now: Date = new Date()): FullRunArgs {
  const mutable = [...argv];

  const profile = parseProfile(flag(mutable, '--profile'));
  const spec = DEFAULT_PROFILES[profile];

  const suitesArg = flag(mutable, '--suites');
  const suites = suitesArg !== undefined ? parseSuitesList(suitesArg) : [...spec.suites];

  const apiKeyEnv = flag(mutable, '--api-key-env');
  if (apiKeyEnv !== undefined && !ENV_VAR_NAME_RE.test(apiKeyEnv)) {
    throw new ArgumentError('--api-key-env must be a valid environment variable name');
  }

  const baseUrlRaw = flag(mutable, '--base-url') ?? PRODUCTION_BASE_URL;
  const baseUrl = validateBaseUrl(baseUrlRaw);

  const out = flag(mutable, '--out') ?? path.join('bench-results', `production-full-${formatTimestampForDir(now)}`);
  const creditBudget = positiveInt(flag(mutable, '--credit-budget'), spec.creditBudget, '--credit-budget');

  const pairsLimitRaw = flag(mutable, '--pairs-limit');
  const pairsLimit = pairsLimitRaw !== undefined ? positiveInt(pairsLimitRaw, 1, '--pairs-limit') : undefined;
  const pairs = flag(mutable, '--pairs');
  if (pairs !== undefined && pairs.trim() === '') {
    throw new ArgumentError('--pairs must be a non-empty comma-separated list of source->target pairs');
  }

  let fetchSamples = false;
  let strictTools = true;
  let rawSync = false;
  let dryRun = false;
  const unknown: string[] = [];

  for (const token of mutable) {
    if (token === '--fetch-samples') fetchSamples = true;
    else if (token === '--strict-tools') strictTools = true;
    else if (token === '--no-strict-tools') strictTools = false;
    else if (token === '--raw-sync') rawSync = true;
    else if (token === '--dry-run') dryRun = true;
    else unknown.push(token);
  }

  if (unknown.length > 0) {
    throw new ArgumentError(`unknown arguments: ${unknown.join(' ')}`);
  }

  return {
    profile,
    suites,
    fetchSamples,
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    baseUrl,
    out,
    creditBudget,
    strictTools,
    ...(pairsLimit !== undefined ? { pairsLimit } : {}),
    ...(pairs !== undefined ? { pairs: pairs.trim() } : {}),
    rawSync,
    dryRun,
  };
}

/** Computes p50 and p95 latency (nearest-rank) over non-negative millisecond samples. */
export function computeLatencyStats(durationsMs: readonly number[]): LatencyStats {
  const valid = durationsMs.filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (valid.length === 0) return { count: 0, p50Ms: null, p95Ms: null };
  const percentile = (p: number): number => {
    const idx = Math.min(valid.length - 1, Math.max(0, Math.ceil(valid.length * p) - 1));
    return Math.round(valid[idx]);
  };
  return {
    count: valid.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
  };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1_000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return `${mins}m ${remSec}s`;
}

/**
 * Formats the unified full production report into a concise operator Markdown summary.
 * Optional `secretToScrub` provides defense-in-depth scrubbing in addition to per-suite scrubbing.
 */
export function formatFullReportMarkdown(report: FullRunReport, secretToScrub = ''): string {
  const clean = (text: string): string => (secretToScrub ? scrubSecret(text, secretToScrub) : text);
  const overallPass =
    report.totals.failed === 0 && report.totals.cleanupErrors === 0 && report.stopped === null;

  const lines: string[] = [
    `# Production Full Verification Report (${overallPass ? 'PASS' : 'FAIL'})`,
    '',
    `- **Run ID**: \`${clean(report.runId)}\``,
    `- **Profile**: \`${report.profile}\``,
    `- **Base URL**: \`${clean(report.baseUrl)}\``,
    `- **Commit**: \`${clean(report.commit)}\``,
    `- **API Key Source**: \`${clean(report.apiKeySource)}\``,
    `- **Strict Tools**: \`${report.strictTools}\``,
    `- **Window**: \`${report.startedAt}\` → \`${report.finishedAt}\` (${formatDuration(report.durationMs)})`,
    `- **Credits**: before=${report.creditsBefore ?? 'n/a'}, after=${report.creditsAfter ?? 'n/a'}, spent=${report.creditsSpent ?? 'n/a'} / budget=${report.creditBudget}`,
    `- **Latency (all cases)**: p50=${report.totals.latency.p50Ms !== null ? `${report.totals.latency.p50Ms}ms` : 'n/a'}, p95=${report.totals.latency.p95Ms !== null ? `${report.totals.latency.p95Ms}ms` : 'n/a'} (n=${report.totals.latency.count})`,
  ];

  if (report.stopped !== null) {
    lines.push(`- **Governor Stop**: \`${clean(report.stopped.reason)}\` — ${clean(report.stopped.message)}`);
  }

  lines.push('', '## Suite Summary', '');
  lines.push('| Suite | Status | Pass | Fail | Skip | Cleanup Err | Duration | p50 | p95 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');

  for (const suite of report.suites) {
    const suitePass = suite.failed === 0 && suite.cleanupErrors.length === 0;
    const stats = computeLatencyStats(suite.cases.map((c) => c.durationMs));
    lines.push(
      `| \`${suite.suite}\` | ${suitePass ? 'PASS' : 'FAIL'} | ${suite.passed} | ${suite.failed} | ${suite.skipped} | ${suite.cleanupErrors.length} | ${formatDuration(suite.durationMs)} | ${stats.p50Ms !== null ? `${stats.p50Ms}ms` : '-'} | ${stats.p95Ms !== null ? `${stats.p95Ms}ms` : '-'} |`
    );
  }

  lines.push(
    `| **Total** | **${overallPass ? 'PASS' : 'FAIL'}** | **${report.totals.passed}** | **${report.totals.failed}** | **${report.totals.skipped}** | **${report.totals.cleanupErrors}** | **${formatDuration(report.durationMs)}** | **${report.totals.latency.p50Ms !== null ? `${report.totals.latency.p50Ms}ms` : '-'}** | **${report.totals.latency.p95Ms !== null ? `${report.totals.latency.p95Ms}ms` : '-'}** |`
  );

  const failedCases = report.suites.flatMap((s) => s.cases.filter((c) => c.status === 'fail'));
  lines.push('', `## Failed Cases (${failedCases.length})`, '');
  if (failedCases.length === 0) {
    lines.push('None.');
  } else {
    lines.push('| Suite | Case ID | Title | HTTP | Error | Validator |');
    lines.push('|---|---|---|---:|---|---|');
    for (const c of failedCases) {
      lines.push(
        `| \`${c.suite}\` | \`${escapeMarkdownCell(clean(c.id))}\` | ${escapeMarkdownCell(clean(c.title))} | ${c.httpStatus ?? '-'} | ${escapeMarkdownCell(clean(c.error ?? c.detail ?? '-'))} | ${escapeMarkdownCell(clean(c.validation ?? '-'))} |`
      );
    }
  }

  const skippedCases = report.suites.flatMap((s) => s.cases.filter((c) => c.status === 'skip'));
  lines.push('', `## Skipped Cases (${skippedCases.length})`, '');
  if (skippedCases.length === 0) {
    lines.push('None.');
  } else {
    lines.push('| Suite | Case ID | Title | HTTP | Reason |');
    lines.push('|---|---|---|---:|---|');
    for (const c of skippedCases) {
      lines.push(
        `| \`${c.suite}\` | \`${escapeMarkdownCell(clean(c.id))}\` | ${escapeMarkdownCell(clean(c.title))} | ${c.httpStatus ?? '-'} | ${escapeMarkdownCell(clean(c.detail ?? c.error ?? '-'))} |`
      );
    }
  }

  const cleanupErrors = report.suites.flatMap((s) =>
    s.cleanupErrors.map((err) => ({ suite: s.suite, err }))
  );
  lines.push('', `## Cleanup Errors (${cleanupErrors.length})`, '');
  if (cleanupErrors.length === 0) {
    lines.push('None.');
  } else {
    for (const item of cleanupErrors) {
      lines.push(`- \`${item.suite}\`: ${clean(item.err)}`);
    }
  }

  if (report.pairsArtifacts !== undefined || report.browserReportPath !== undefined) {
    lines.push('', '## Sub-Runner Artifacts', '');
    if (report.browserReportPath !== undefined) {
      lines.push(`- Browser Playwright JSON: \`${clean(report.browserReportPath)}\``);
    }
    if (report.pairsArtifacts !== undefined) {
      const p = report.pairsArtifacts;
      lines.push(`- Pairs probe report: \`${clean(p.probeMarkdown)}\` (\`${clean(p.probeJson)}\`)`);
      lines.push(
        `- Failure classification: \`${clean(p.classificationMarkdown)}\` (\`${clean(p.classificationJson)}\`)`
      );
      if (p.gatePass !== null) {
        lines.push(`- Pairs gate verdict: \`${p.gatePass ? 'PASS' : 'FAIL'}\``);
      }
      if (p.topClusters.length > 0) {
        lines.push('', '### Top Pairs Failure Clusters', '');
        lines.push('| Class | Count | Signature |');
        lines.push('|---|---:|---|');
        for (const cluster of p.topClusters) {
          lines.push(
            `| \`${escapeMarkdownCell(clean(cluster.failureClass))}\` | ${cluster.count} | ${escapeMarkdownCell(clean(cluster.signature))} |`
          );
        }
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

// ---- Subprocess helpers & report parsers -----------------------------------------------------------------------------

interface PlaywrightJsonResult {
  status?: string;
  duration?: number;
  error?: { message?: string; stack?: string };
  errors?: Array<{ message?: string }>;
}

interface PlaywrightJsonTest {
  status?: string;
  results?: PlaywrightJsonResult[];
}

interface PlaywrightJsonSpec {
  title?: string;
  ok?: boolean;
  tests?: PlaywrightJsonTest[];
}

interface PlaywrightJsonSuite {
  title?: string;
  specs?: PlaywrightJsonSpec[];
  suites?: PlaywrightJsonSuite[];
}

interface PlaywrightJsonReport {
  suites?: PlaywrightJsonSuite[];
  errors?: Array<{ message?: string }>;
}

/** Pure parser converting Playwright `--reporter=json` output into a `SuiteRunSummary`. */
export function parsePlaywrightJsonReport(
  rawJson: unknown,
  startedAtIso: string,
  startedMs: number,
  apiKey = ''
): SuiteRunSummary {
  const report = (rawJson ?? {}) as PlaywrightJsonReport;
  const cases: SuiteCaseResult[] = [];
  let idx = 0;

  const visitSuite = (suite: PlaywrightJsonSuite, prefix: string[]): void => {
    const nextPrefix = suite.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite.specs ?? []) {
      const fullTitle = [...nextPrefix, spec.title ?? `spec-${idx + 1}`].join(' > ');
      const tests = spec.tests ?? [];
      if (tests.length === 0) {
        idx += 1;
        cases.push({
          suite: 'browser',
          id: `browser-${idx}`,
          title: fullTitle,
          status: spec.ok === false ? 'fail' : 'skip',
          durationMs: 0,
        });
        continue;
      }
      for (const testItem of tests) {
        idx += 1;
        const attempts = testItem.results ?? [];
        const finalAttempt = attempts[attempts.length - 1];
        const durationMs = attempts.reduce((sum, r) => sum + (typeof r.duration === 'number' ? r.duration : 0), 0);
        const testStatus = testItem.status ?? finalAttempt?.status ?? (spec.ok ? 'expected' : 'unexpected');
        let status: 'pass' | 'fail' | 'skip';
        if (testStatus === 'expected' || testStatus === 'passed' || testStatus === 'flaky') {
          status = 'pass';
        } else if (testStatus === 'skipped') {
          status = 'skip';
        } else {
          status = 'fail';
        }
        const errMessages: string[] = [];
        if (finalAttempt?.error?.message) errMessages.push(finalAttempt.error.message);
        for (const e of finalAttempt?.errors ?? []) {
          if (e.message) errMessages.push(e.message);
        }
        const rawErr = errMessages.join(' | ').replace(/\s+/g, ' ').trim();
        cases.push({
          suite: 'browser',
          id: `browser-${idx}`,
          title: fullTitle,
          status,
          durationMs: Math.round(durationMs),
          ...(status === 'fail' && rawErr ? { error: scrubSecret(rawErr.slice(0, 400), apiKey) } : {}),
          ...(testStatus === 'flaky' ? { detail: 'passed on retry (flaky)' } : {}),
        });
      }
    }
    for (const child of suite.suites ?? []) {
      visitSuite(child, nextPrefix);
    }
  };

  for (const suite of report.suites ?? []) {
    visitSuite(suite, []);
  }

  for (const topError of report.errors ?? []) {
    if (!topError.message) continue;
    idx += 1;
    cases.push({
      suite: 'browser',
      id: `browser-error-${idx}`,
      title: 'Playwright runner top-level error',
      status: 'fail',
      durationMs: 0,
      error: scrubSecret(topError.message.replace(/\s+/g, ' ').trim().slice(0, 400), apiKey),
    });
  }

  return buildSuiteSummary('browser', startedAtIso, startedMs, cases, []);
}

export interface PairsProbeBundle {
  readonly schema?: number;
  readonly gate?: GateResult;
  readonly classification?: ClassificationReport;
  readonly report?: RunReport;
}

/** Pure parser converting `production-probe.json` and `failure-classification.json` into `SuiteRunSummary` + metadata. */
export function parsePairsArtifacts(
  bundle: PairsProbeBundle,
  classificationOverride: ClassificationReport | null,
  artifactPaths: {
    probeJson: string;
    probeMarkdown: string;
    classificationJson: string;
    classificationMarkdown: string;
  },
  startedAtIso: string,
  startedMs: number,
  apiKey = ''
): { summary: SuiteRunSummary; artifacts: PairsArtifactPaths; creditsSpent: number | null } {
  const report = bundle.report;
  const gate = bundle.gate;
  const classification = classificationOverride ?? bundle.classification ?? null;
  const cases: SuiteCaseResult[] = [];
  const cleanupErrors: string[] = [];

  for (const job of report?.jobs ?? []) {
    const isDiversity = job.input.origin === 'diversity';
    const caseId = isDiversity ? `diversity:${job.input.id}:${job.pair}` : `pair:${job.pair}`;
    const title = isDiversity
      ? `Diversity [${job.input.axis ?? 'edge'}] ${job.pair} (${job.input.id})`
      : `Convert ${job.pair} (${job.input.id})`;
    const durationMs = Math.round(job.timing?.totalMs ?? 0);

    let status: 'pass' | 'fail' | 'skip';
    if (job.verdict === 'ok' || isExpectedTypedError(job)) {
      status = 'pass';
    } else if (job.verdict === 'throttled') {
      status = 'skip';
    } else {
      status = 'fail';
    }

    const validationParts: string[] = [];
    if (job.validation?.problem) validationParts.push(`problem=${job.validation.problem}`);
    if (job.quality) validationParts.push(`${job.quality.metric}=${job.quality.value.toFixed(4)}`);
    if (job.outputBytes !== null) validationParts.push(`bytes=${job.outputBytes}`);

    if (job.deletion === 'kept') {
      cleanupErrors.push(`storage cleanup kept output for ${caseId}`);
    }

    cases.push({
      suite: 'pairs',
      id: caseId,
      title,
      status,
      durationMs,
      ...(job.httpStatus !== null ? { httpStatus: job.httpStatus } : {}),
      ...(validationParts.length > 0 ? { validation: scrubSecret(validationParts.join(', '), apiKey) } : {}),
      ...(status === 'fail'
        ? {
            error: scrubSecret(
              job.detail ?? job.validation?.problem ?? `verdict=${job.verdict}`,
              apiKey
            ),
          }
        : job.detail !== undefined
          ? { detail: scrubSecret(job.detail, apiKey) }
          : {}),
    });
  }

  if (gate !== undefined && !gate.pass) {
    for (let i = 0; i < gate.failures.length; i++) {
      const f = gate.failures[i];
      cases.push({
        suite: 'pairs',
        id: `pairs-gate-${f.kind}-${i + 1}`,
        title: `Pairs gate check (${f.kind})`,
        status: 'fail',
        durationMs: 0,
        error: scrubSecret(f.message, apiKey),
      });
    }
  }

  if (report?.stopped !== null && report?.stopped !== undefined) {
    cases.push({
      suite: 'pairs',
      id: `pairs-stopped-${report.stopped.reason}`,
      title: `Pairs runner stopped (${report.stopped.reason})`,
      status: 'fail',
      durationMs: 0,
      error: scrubSecret(report.stopped.message, apiKey),
    });
  }

  const topClusters = (classification?.clusters ?? []).slice(0, 10).map((c) => ({
    failureClass: c.failureClass,
    count: c.count,
    signature: scrubSecret(c.signature, apiKey),
  }));

  return {
    summary: buildSuiteSummary('pairs', startedAtIso, startedMs, cases, cleanupErrors),
    artifacts: {
      ...artifactPaths,
      gatePass: gate?.pass ?? null,
      topClusters,
    },
    creditsSpent: typeof report?.creditsSpent === 'number' ? report.creditsSpent : null,
  };
}

interface SpawnCaptureResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runSubprocess(
  command: string,
  args: readonly string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    streamStderr?: boolean;
    streamStdout?: boolean;
  }
): Promise<SpawnCaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let killedByTimeout = false;

    const timer = setTimeout(() => {
      killedByTimeout = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, CHILD_KILL_GRACE_MS).unref();
    }, opts.timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (opts.streamStdout) process.stdout.write(chunk);
      if (stdoutBytes < MAX_CHILD_CAPTURE_BYTES) {
        const take = chunk.subarray(0, MAX_CHILD_CAPTURE_BYTES - stdoutBytes);
        stdoutChunks.push(take);
        stdoutBytes += take.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (opts.streamStderr) process.stderr.write(chunk);
      if (stderrBytes < MAX_CHILD_CAPTURE_BYTES) {
        const take = chunk.subarray(0, MAX_CHILD_CAPTURE_BYTES - stderrBytes);
        stderrChunks.push(take);
        stderrBytes += take.length;
      }
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (killedByTimeout) {
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\nSubprocess timed out after ${opts.timeoutMs}ms`.trim() });
        return;
      }
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function resolveBin(name: string): string {
  const localBin = path.join(REPO_ROOT, 'node_modules', '.bin', name);
  return fs.existsSync(localBin) ? localBin : name;
}

async function runBrowserSuite(
  args: FullRunArgs,
  outDir: string,
  apiKey: string,
  log: (msg: string) => void
): Promise<{ summary: SuiteRunSummary; reportPath: string }> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(outDir, 'browser-playwright.json');
  if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);

  log(`[browser] Running Playwright E2E against ${args.baseUrl} ...`);
  const playwrightBin = resolveBin('playwright');
  const child = await runSubprocess(
    playwrightBin,
    ['test', 'e2e/production-live.spec.ts', '--reporter=json'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        E2E_BASE_URL: args.baseUrl,
        PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath,
      },
      timeoutMs: 15 * 60_000,
      streamStderr: true,
    }
  );

  let parsedJson: unknown = null;
  if (fs.existsSync(reportPath)) {
    try {
      parsedJson = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch {
      parsedJson = null;
    }
  }
  if (parsedJson === null && child.stdout.trim().startsWith('{')) {
    try {
      parsedJson = JSON.parse(child.stdout);
      fs.writeFileSync(reportPath, `${JSON.stringify(parsedJson, null, 2)}\n`);
    } catch {
      parsedJson = null;
    }
  }

  if (parsedJson === null) {
    const errText = scrubSecret(
      `Playwright exited ${child.exitCode} without valid JSON report: ${(child.stderr || child.stdout).slice(0, 400)}`,
      apiKey
    );
    return {
      summary: buildSuiteSummary(
        'browser',
        startedAt,
        startedMs,
        [
          {
            suite: 'browser',
            id: 'browser-runner',
            title: 'Playwright live browser E2E execution',
            status: 'fail',
            durationMs: Math.round(performance.now() - startedMs),
            error: errText,
          },
        ],
        []
      ),
      reportPath,
    };
  }

  const summary = parsePlaywrightJsonReport(parsedJson, startedAt, startedMs, apiKey);
  if (child.exitCode !== 0 && summary.failed === 0) {
    const extraFail: SuiteCaseResult = {
      suite: 'browser',
      id: 'browser-exit-code',
      title: 'Playwright process exit code',
      status: 'fail',
      durationMs: 0,
      error: scrubSecret(`Playwright exited with code ${child.exitCode}: ${child.stderr.slice(0, 300)}`, apiKey),
    };
    return {
      summary: buildSuiteSummary('browser', startedAt, startedMs, [...summary.cases, extraFail], summary.cleanupErrors),
      reportPath,
    };
  }

  log(`[browser] Finished: ${summary.passed} pass, ${summary.failed} fail, ${summary.skipped} skip (${formatDuration(summary.durationMs)})`);
  return { summary, reportPath };
}

async function runPairsSuite(
  args: FullRunArgs,
  outDir: string,
  apiKey: string,
  remainingCreditBudget: number,
  log: (msg: string) => void
): Promise<{ summary: SuiteRunSummary; artifacts: PairsArtifactPaths; creditsSpent: number | null }> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const pairsOut = path.join(outDir, 'pairs');
  fs.mkdirSync(pairsOut, { recursive: true });

  const artifactPaths = {
    probeJson: path.join(pairsOut, 'production-probe.json'),
    probeMarkdown: path.join(pairsOut, 'production-probe.md'),
    classificationJson: path.join(pairsOut, 'failure-classification.json'),
    classificationMarkdown: path.join(pairsOut, 'failure-classification.md'),
  };

  const pairsMode = DEFAULT_PROFILES[args.profile].pairsMode;
  const cmdArgs: string[] = [
    path.join('bench', 'production', 'run.ts'),
    '--base-url',
    args.baseUrl,
    '--out',
    pairsOut,
    '--credit-budget',
    String(Math.max(1, remainingCreditBudget)),
  ];

  if (args.pairs !== undefined) {
    cmdArgs.push('--pairs', args.pairs);
  } else {
    cmdArgs.push('--mode', pairsMode, '--include-diversity');
  }
  if (args.strictTools) cmdArgs.push('--strict-tools');
  if (args.pairsLimit !== undefined) cmdArgs.push('--limit', String(args.pairsLimit));
  if (args.rawSync) cmdArgs.push('--raw-sync');
  if (args.apiKeyEnv !== undefined) cmdArgs.push('--api-key-env', args.apiKeyEnv);

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    [API_KEY_ENV]: apiKey,
    ...(args.apiKeyEnv !== undefined ? { [args.apiKeyEnv]: apiKey } : {}),
  };

  log(`[pairs] Spawning bench/production/run.ts (${args.pairs ? `pairs=${args.pairs}` : `mode=${pairsMode} + diversity`}, budget=${Math.max(1, remainingCreditBudget)}) ...`);
  const tsxBin = resolveBin('tsx');
  const timeoutMs = args.profile === 'full' ? TIME_CAP_MS.weekly + 15 * 60_000 : TIME_CAP_MS.daily + 15 * 60_000;
  const child = await runSubprocess(tsxBin, cmdArgs, {
    cwd: REPO_ROOT,
    env: childEnv,
    timeoutMs,
    streamStdout: true,
    streamStderr: true,
  });

  if (!fs.existsSync(artifactPaths.probeJson)) {
    const errText = scrubSecret(
      `bench/production/run.ts exited ${child.exitCode} without writing ${artifactPaths.probeJson}: ${child.stderr.slice(0, 400)}`,
      apiKey
    );
    return {
      summary: buildSuiteSummary(
        'pairs',
        startedAt,
        startedMs,
        [
          {
            suite: 'pairs',
            id: 'pairs-runner',
            title: 'Production pairs probe execution',
            status: 'fail',
            durationMs: Math.round(performance.now() - startedMs),
            error: errText,
          },
        ],
        []
      ),
      artifacts: { ...artifactPaths, gatePass: false, topClusters: [] },
      creditsSpent: null,
    };
  }

  const bundle = JSON.parse(fs.readFileSync(artifactPaths.probeJson, 'utf8')) as PairsProbeBundle;
  const classificationOverride = fs.existsSync(artifactPaths.classificationJson)
    ? (JSON.parse(fs.readFileSync(artifactPaths.classificationJson, 'utf8')) as ClassificationReport)
    : null;

  const parsed = parsePairsArtifacts(bundle, classificationOverride, artifactPaths, startedAt, startedMs, apiKey);
  if (child.exitCode !== 0 && parsed.summary.failed === 0) {
    const extraFail: SuiteCaseResult = {
      suite: 'pairs',
      id: 'pairs-exit-code',
      title: 'Pairs runner exit status',
      status: 'fail',
      durationMs: 0,
      error: scrubSecret(`bench/production/run.ts exited with code ${child.exitCode}`, apiKey),
    };
    return {
      ...parsed,
      summary: buildSuiteSummary(
        'pairs',
        startedAt,
        startedMs,
        [...parsed.summary.cases, extraFail],
        parsed.summary.cleanupErrors
      ),
    };
  }

  log(
    `[pairs] Finished: ${parsed.summary.passed} pass, ${parsed.summary.failed} fail, ${parsed.summary.skipped} skip, gate=${parsed.artifacts.gatePass}`
  );
  return parsed;
}

async function runSamplePrefetch(args: FullRunArgs, log: (msg: string) => void): Promise<void> {
  const modeFlag = DEFAULT_PROFILES[args.profile].fetchMode === 'all' ? '--all' : '--deep-only';
  log(`[samples] Running bench/production/fetch-samples.ts ${modeFlag} ...`);
  const tsxBin = resolveBin('tsx');
  const result = await runSubprocess(
    tsxBin,
    [path.join('bench', 'production', 'fetch-samples.ts'), modeFlag],
    {
      cwd: REPO_ROOT,
      env: process.env,
      timeoutMs: 30 * 60_000,
      streamStdout: true,
      streamStderr: true,
    }
  );
  if (result.exitCode !== 0) {
    throw new Error(`fetch-samples.ts ${modeFlag} failed with exit code ${result.exitCode}`);
  }
}

function summarizeLocalDeepSamples(): {
  cacheDir: string;
  internetReady: number;
  internetTotal: number;
  generatedReady: number;
  generatedTotal: number;
  missingIds: string[];
} {
  const manifest = readDeepSamplesManifest();
  const cacheDir = deepSamplesCacheDir();
  let internetReady = 0;
  let generatedReady = 0;
  const missingIds: string[] = [];

  for (const item of manifest.internet) {
    if (findDeepSample(item.id, cacheDir, manifest) !== null) internetReady += 1;
    else missingIds.push(item.id);
  }
  for (const item of manifest.generated) {
    if (findDeepSample(item.id, cacheDir, manifest) !== null) generatedReady += 1;
    else missingIds.push(item.id);
  }

  return {
    cacheDir,
    internetReady,
    internetTotal: manifest.internet.length,
    generatedReady,
    generatedTotal: manifest.generated.length,
    missingIds,
  };
}

function printDryRunPlan(args: FullRunArgs, apiKeySource: string): void {
  const spec = DEFAULT_PROFILES[args.profile];
  const sampleAudit = summarizeLocalDeepSamples();
  const plan = {
    dryRun: true,
    profile: args.profile,
    description: spec.description,
    baseUrl: args.baseUrl,
    outDir: path.resolve(args.out),
    apiKeySource,
    suites: args.suites,
    fetchSamples: args.fetchSamples ? spec.fetchMode : false,
    strictTools: args.strictTools,
    creditBudget: args.creditBudget,
    creditReserve: DEFAULT_CREDIT_RESERVE,
    pairsConfig: args.suites.includes('pairs')
      ? {
          mode: args.pairs ? 'manual' : spec.pairsMode,
          includeDiversity: args.pairs === undefined,
          pairs: args.pairs ?? null,
          limit: args.pairsLimit ?? null,
          rawSync: args.rawSync,
        }
      : null,
    deepSamplesAudit: sampleAudit,
  };
  console.log(JSON.stringify(plan, null, 2));
}

function printUsage(): void {
  console.log(`Usage: npx tsx bench/production/full-run.ts [options]

Options:
  --profile <smoke|standard|full>  Preset profile (default: standard)
  --suites <csv>                   Subset of: ${ALL_SUITE_NAMES.join(',')}
  --fetch-samples                  Run fetch-samples.ts (--deep-only or --all) first
  --api-key-env <VAR>              Explicit API key env var name (env then .env)
  --base-url <URL>                 Target URL (default: ${PRODUCTION_BASE_URL})
  --out <dir>                      Output directory (default: bench-results/production-full-<timestamp>)
  --credit-budget <N>              Max credits to spend (smoke: 100, standard: 350, full: 4500)
  --strict-tools                   Fail if required local CLI validators are missing (default)
  --no-strict-tools                Relax strict local CLI tool requirement
  --pairs <csv>                    Targeted source->target pairs forwarded to pairs runner
  --pairs-limit <N>                Max pairs forwarded to pairs runner
  --raw-sync                       Use inline binary sync transport in pairs runner
  --dry-run                        Print plan, API key source, and local sample audit without network calls
  --help, -h                       Show this help message`);
}

async function executeFullRun(args: FullRunArgs): Promise<number> {
  const log = (msg: string): void => console.log(`[${new Date().toISOString()}] ${msg}`);
  const resolvedKey = resolveProductionApiKey(args.apiKeyEnv);

  if (args.dryRun) {
    printDryRunPlan(args, resolvedKey.source);
    return EXIT_PASS;
  }

  if (args.fetchSamples) {
    await runSamplePrefetch(args, log);
  }

  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const runId = `prod-${Date.now()}`;
  const openApiObserver = args.suites.includes('openapi-contract')
    ? new OpenApiResponseObserver(undefined, { apiKey: resolvedKey.apiKey })
    : undefined;
  const client = new ProbeClient(
    args.baseUrl,
    resolvedKey.apiKey,
    openApiObserver ? { onResponse: (ev) => openApiObserver.observe(ev) } : undefined
  );
  const topCleanup = new CleanupRegistry();

  const governor = new Governor({
    timeCapMs: DEFAULT_PROFILES[args.profile].timeCapMs,
    creditReserve: DEFAULT_CREDIT_RESERVE,
    creditBudget: args.creditBudget,
    healthy: async () => {
      try {
        const res = await client.health();
        return res.status === 200;
      } catch {
        return false;
      }
    },
  });

  const ctx: SuiteContext = {
    baseUrl: client.baseUrl,
    apiKey: resolvedKey.apiKey,
    runId,
    client,
    governor,
    strictTools: args.strictTools,
    deepSamplePath: (id: string) => resolveDeepSample(id).path,
    trackCleanup: (label, fn) => topCleanup.track(label, fn),
    log,
  };

  log(`Starting full production run ${runId} (profile=${args.profile}, suites=${args.suites.join(',')}, keySource=${resolvedKey.source}, budget=${args.creditBudget})`);

  const creditsBefore = await readCreditsRemaining(ctx);
  if (creditsBefore !== null) {
    governor.succeeded(creditsBefore);
    log(`Initial account credits remaining: ${creditsBefore}`);
  } else {
    log('Initial account credits remaining: unavailable (continuing with local budget tracking)');
  }

  const summaries: SuiteRunSummary[] = [];
  let pairsArtifacts: PairsArtifactPaths | undefined;
  let browserReportPath: string | undefined;
  let pairsCreditsSpent: number | null = null;
  let stopped: { reason: string; message: string } | null = null;

  try {
    for (const suiteName of args.suites) {
      if (governor.stop !== null && stopped === null) {
        stopped = {
          reason: governor.stop.reason,
          message: scrubSecret(governor.stop.message, resolvedKey.apiKey),
        };
      }
      if (stopped !== null) {
        const nowIso = new Date().toISOString();
        summaries.push(
          buildSuiteSummary(
            suiteName,
            nowIso,
            performance.now(),
            [
              {
                suite: suiteName,
                id: `${suiteName}-halted`,
                title: `Suite skipped because governor stopped (${stopped.reason})`,
                status: 'fail',
                durationMs: 0,
                error: stopped.message,
              },
            ],
            []
          )
        );
        continue;
      }

      const suiteStartedIso = new Date().toISOString();
      const suiteStartedMs = performance.now();
      try {
        if (suiteName === 'discovery') {
          summaries.push(await runDiscoverySuite(ctx));
        } else if (suiteName === 'convert-deep') {
          summaries.push(await runConvertDeepSuite(ctx));
        } else if (suiteName === 'tools') {
          summaries.push(await runToolsSuite(ctx));
        } else if (suiteName === 'platform') {
          summaries.push(await runPlatformSuite(ctx));
        } else if (suiteName === 'openapi-contract') {
          summaries.push(await runOpenApiContractSuite(ctx, openApiObserver));
        } else if (suiteName === 'clients') {
          summaries.push(await runClientsSuite(ctx));
        } else if (suiteName === 'browser') {
          const browserRes = await runBrowserSuite(args, outDir, resolvedKey.apiKey, log);
          browserReportPath = browserRes.reportPath;
          summaries.push(browserRes.summary);
        } else if (suiteName === 'pairs') {
          const remainingBudget = Math.max(1, args.creditBudget - governor.creditsSpent);
          const pairsRes = await runPairsSuite(args, outDir, resolvedKey.apiKey, remainingBudget, log);
          pairsArtifacts = pairsRes.artifacts;
          pairsCreditsSpent = pairsRes.creditsSpent;
          summaries.push(pairsRes.summary);
        }
      } catch (error) {
        if (error instanceof StopRun) {
          stopped = {
            reason: error.reason,
            message: scrubSecret(error.message, resolvedKey.apiKey),
          };
          summaries.push(
            buildSuiteSummary(
              suiteName,
              suiteStartedIso,
              suiteStartedMs,
              [
                {
                  suite: suiteName,
                  id: `${suiteName}-stop-run`,
                  title: `Suite halted by governor (${error.reason})`,
                  status: 'fail',
                  durationMs: Math.round(performance.now() - suiteStartedMs),
                  error: stopped.message,
                },
              ],
              []
            )
          );
        } else {
          const msg = scrubSecret(error instanceof Error ? error.message : String(error), resolvedKey.apiKey);
          summaries.push(
            buildSuiteSummary(
              suiteName,
              suiteStartedIso,
              suiteStartedMs,
              [
                {
                  suite: suiteName,
                  id: `${suiteName}-unhandled`,
                  title: `Unhandled suite error in ${suiteName}`,
                  status: 'fail',
                  durationMs: Math.round(performance.now() - suiteStartedMs),
                  error: msg,
                },
              ],
              []
            )
          );
        }
      }
    }
  } finally {
    const topCleanupErrors = await topCleanup.runAll(resolvedKey.apiKey, log);
    if (topCleanupErrors.length > 0) {
      const nowIso = new Date().toISOString();
      summaries.push(
        buildSuiteSummary(
          args.suites[args.suites.length - 1] ?? 'discovery',
          nowIso,
          performance.now(),
          [],
          topCleanupErrors
        )
      );
    }
  }

  if (governor.stop !== null && stopped === null) {
    stopped = {
      reason: governor.stop.reason,
      message: scrubSecret(governor.stop.message, resolvedKey.apiKey),
    };
  }

  const creditsAfter = await readCreditsRemaining(ctx);
  const creditsSpent =
    creditsBefore !== null && creditsAfter !== null && creditsBefore >= creditsAfter
      ? creditsBefore - creditsAfter
      : governor.creditsSpent + (pairsCreditsSpent ?? 0);

  const allCases = summaries.flatMap((s) => s.cases);
  const totalPassed = summaries.reduce((sum, s) => sum + s.passed, 0);
  const totalFailed = summaries.reduce((sum, s) => sum + s.failed, 0);
  const totalSkipped = summaries.reduce((sum, s) => sum + s.skipped, 0);
  const totalCleanupErrors = summaries.reduce((sum, s) => sum + s.cleanupErrors.length, 0);

  const report: FullRunReport = {
    schema: REPORT_SCHEMA,
    runId,
    commit: commit(),
    profile: args.profile,
    baseUrl: client.baseUrl,
    apiKeySource: resolvedKey.source,
    strictTools: args.strictTools,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - startedMs),
    creditBudget: args.creditBudget,
    creditsBefore,
    creditsAfter,
    creditsSpent,
    stopped,
    totals: {
      suites: summaries.length,
      cases: allCases.length,
      passed: totalPassed,
      failed: totalFailed,
      skipped: totalSkipped,
      cleanupErrors: totalCleanupErrors,
      latency: computeLatencyStats(allCases.map((c) => c.durationMs)),
    },
    suites: summaries,
    ...(pairsArtifacts !== undefined ? { pairsArtifacts } : {}),
    ...(browserReportPath !== undefined ? { browserReportPath } : {}),
  };

  const jsonPath = path.join(outDir, 'full-report.json');
  const mdPath = path.join(outDir, 'full-report.md');
  const jsonText = scrubSecret(`${JSON.stringify(report, null, 2)}\n`, resolvedKey.apiKey);
  const mdText = formatFullReportMarkdown(report, resolvedKey.apiKey);

  fs.writeFileSync(jsonPath, jsonText, 'utf8');
  fs.writeFileSync(mdPath, mdText, 'utf8');

  console.log(`\n${mdText}`);
  log(`Wrote ${jsonPath} and ${mdPath}`);

  return totalFailed === 0 && totalCleanupErrors === 0 && stopped === null ? EXIT_PASS : EXIT_GATE;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return EXIT_PASS;
  }
  try {
    const args = parseFullRunArgs(argv);
    return await executeFullRun(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`production full-run failed: ${message}`);
    return EXIT_ERROR;
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  void main().then((code) => process.exit(code));
}
