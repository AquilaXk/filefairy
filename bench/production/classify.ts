/**
 * Automatic failure classification and root-cause clustering for production QA probe runs.
 *
 * Groups non-passing jobs by deterministic root-cause class and normalized error signature so a full-catalogue
 * (3,100+ pair) or diversity run yields an immediately actionable triage artifact (`failure-classification.json`
 * and `failure-classification.md`) instead of a flat list of hundreds of raw rows.
 *
 * Pattern provenance (behaviour only, no third-party code copied): normalized error-signature clustering
 * (ClusterFuzz fingerprint normalization conventions, Apache-2.0).
 */
import { createHash } from 'node:crypto';
import { ALLOWED_TYPED_ERROR_STATUSES } from '../corpus/diversity';
import { CLASSIFICATION_SCHEMA, type ProbeMode } from './config';
import type { JobRecord, RunReport, StopReason } from './types';

export type FailureClass =
  | 'corrupt-input-accepted'
  | 'corrupt-input-crashed'
  | 'server-crash'
  | 'infra-timeout'
  | 'infra-network'
  | 'engine-unavailable'
  | 'output-invalid'
  | 'unexpected-refusal'
  | 'infra-rate-limit'
  | 'expected-typed-error';

export const ACTIONABLE_FAILURE_CLASSES: ReadonlySet<FailureClass> = new Set<FailureClass>([
  'corrupt-input-accepted',
  'corrupt-input-crashed',
  'server-crash',
  'infra-timeout',
  'infra-network',
  'engine-unavailable',
  'output-invalid',
  'unexpected-refusal',
]);

export interface FailureCluster {
  id: string;
  failureClass: FailureClass;
  signature: string;
  count: number;
  pairs: string[];
  families: string[];
  sampleIds: string[];
  sampleDetail: string;
}

export interface AxisBreakdown {
  total: number;
  passed: number;
  failed: number;
  throttled: number;
}

export interface ClassificationReport {
  schema: number;
  mode: ProbeMode;
  commit: string;
  startedAt: string;
  stopped: { reason: StopReason; message: string } | null;
  creditsSpent: number | null;
  creditBudget: number | null;
  totals: {
    jobs: number;
    ok: number;
    expectedTypedErrors: number;
    actionableFailures: number;
    throttled: number;
  };
  byClass: Partial<Record<FailureClass, number>>;
  byFamily: Record<string, number>;
  byAxis: Record<string, AxisBreakdown>;
  clusters: FailureCluster[];
}

const MAX_SIGNATURE_CHARS = 160;
const MAX_CLUSTER_ROWS = 40;
const MAX_EXAMPLE_PAIRS = 8;

/** Normalizes volatile tokens (UUIDs, hex digests, timestamps, temp paths, byte/time counts) into a stable signature. */
export function normalizeFailureSignature(detail: string | undefined): string {
  if (detail === undefined || detail.trim() === '') return '(no detail)';
  return detail
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\bjob_[A-Za-z0-9_.-]+\b/g, 'job_<id>')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<timestamp>')
    .replace(/\/(?:tmp|var\/folders|private\/var\/folders)\/[^\s'"]+/g, '<tmp-path>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:bytes|B|KiB|MiB|ms|s)\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SIGNATURE_CHARS);
}

/** Returns true when a negative (`typed-error`) fixture received a refusal whose HTTP status is explicitly permitted. */
export function isExpectedTypedError(job: JobRecord): boolean {
  if (job.input.expectOutcome !== 'typed-error' || job.verdict !== 'refused' || job.httpStatus === null) return false;
  const expected = job.input.expectedHttpStatuses;
  return expected !== undefined && expected.length > 0
    ? expected.includes(job.httpStatus)
    : ALLOWED_TYPED_ERROR_STATUSES.has(job.httpStatus);
}

/** Classifies a single job record; returns null when a valid job passed normally (`ok`). */
export function classifyJob(job: JobRecord): FailureClass | null {
  if (job.verdict === 'throttled') return 'infra-rate-limit';

  if (job.input.expectOutcome === 'typed-error') {
    if (isExpectedTypedError(job)) return 'expected-typed-error';
    if (job.verdict === 'ok' || job.verdict === 'bad-output') return 'corrupt-input-accepted';
    if (job.verdict === 'refused') {
      if (job.httpStatus === 503 && (job.detail ?? '').includes('engine_unavailable')) return 'engine-unavailable';
      return 'unexpected-refusal';
    }
    if (job.verdict === 'server-error' && job.httpStatus === null) return 'infra-network';
    return 'corrupt-input-crashed';
  }

  if (job.verdict === 'ok') return null;
  if (job.verdict === 'timeout') return 'infra-timeout';
  if (job.verdict === 'bad-output') return 'output-invalid';
  if (job.verdict === 'refused') {
    if (job.httpStatus === 503 && (job.detail ?? '').includes('engine_unavailable')) return 'engine-unavailable';
    return 'unexpected-refusal';
  }
  return job.httpStatus === null ? 'infra-network' : 'server-crash';
}

function clusterId(failureClass: FailureClass, signature: string): string {
  return createHash('sha256').update(`${failureClass}\u0000${signature}`).digest('hex').slice(0, 12);
}

interface MutableCluster {
  id: string;
  failureClass: FailureClass;
  signature: string;
  count: number;
  pairs: Set<string>;
  families: Set<string>;
  sampleIds: Set<string>;
  sampleDetail: string;
}

/** Classifies every job in `report` in a single pass and returns structured counts and root-cause clusters. */
export function classifyFailures(report: RunReport): ClassificationReport {
  const byClass: Partial<Record<FailureClass, number>> = {};
  const byFamily: Record<string, number> = {};
  const byAxis: Record<string, AxisBreakdown> = {};
  const clusterMap = new Map<string, MutableCluster>();

  let ok = 0;
  let expectedTypedErrors = 0;
  let actionableFailures = 0;
  let throttled = 0;

  for (const job of report.jobs) {
    const axis = job.input.axis ?? 'default';
    const axisRow = (byAxis[axis] ??= { total: 0, passed: 0, failed: 0, throttled: 0 });
    axisRow.total += 1;

    const klass = classifyJob(job);
    if (klass === null) {
      ok += 1;
      axisRow.passed += 1;
      continue;
    }

    byClass[klass] = (byClass[klass] ?? 0) + 1;

    if (klass === 'expected-typed-error') {
      expectedTypedErrors += 1;
      axisRow.passed += 1;
      continue;
    }
    if (klass === 'infra-rate-limit') {
      throttled += 1;
      axisRow.throttled += 1;
      continue;
    }

    actionableFailures += 1;
    axisRow.failed += 1;
    byFamily[job.family] = (byFamily[job.family] ?? 0) + 1;

    const rawDetail = job.detail ?? job.validation?.problem ?? (job.httpStatus === null ? 'no HTTP response' : `HTTP ${job.httpStatus}`);
    const signature = normalizeFailureSignature(rawDetail);
    const id = clusterId(klass, signature);
    const existing = clusterMap.get(id);
    if (existing === undefined) {
      clusterMap.set(id, {
        id,
        failureClass: klass,
        signature,
        count: 1,
        pairs: new Set([job.pair]),
        families: new Set([job.family]),
        sampleIds: new Set([job.input.id]),
        sampleDetail: rawDetail,
      });
    } else {
      existing.count += 1;
      existing.pairs.add(job.pair);
      existing.families.add(job.family);
      existing.sampleIds.add(job.input.id);
    }
  }

  const clusters: FailureCluster[] = [...clusterMap.values()]
    .map((cluster) => ({
      id: cluster.id,
      failureClass: cluster.failureClass,
      signature: cluster.signature,
      count: cluster.count,
      pairs: [...cluster.pairs].sort(),
      families: [...cluster.families].sort(),
      sampleIds: [...cluster.sampleIds].sort(),
      sampleDetail: cluster.sampleDetail,
    }))
    .sort((a, b) => b.count - a.count || a.failureClass.localeCompare(b.failureClass) || a.id.localeCompare(b.id));

  const sortedByFamily = Object.fromEntries(Object.entries(byFamily).sort(([, a], [, b]) => b - a));
  const sortedByAxis = Object.fromEntries(Object.entries(byAxis).sort(([a], [b]) => a.localeCompare(b)));

  return {
    schema: CLASSIFICATION_SCHEMA,
    mode: report.mode,
    commit: report.commit,
    startedAt: report.startedAt,
    stopped: report.stopped,
    creditsSpent: report.creditsSpent ?? null,
    creditBudget: report.creditBudget ?? null,
    totals: {
      jobs: report.jobs.length,
      ok,
      expectedTypedErrors,
      actionableFailures,
      throttled,
    },
    byClass,
    byFamily: sortedByFamily,
    byAxis: sortedByAxis,
    clusters,
  };
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

function mdTable(header: string[], rows: string[][]): string {
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

/** Renders the failure classification report as concise Markdown suitable for `$GITHUB_STEP_SUMMARY` and artifact review. */
export function renderClassificationMarkdown(classification: ClassificationReport): string {
  const { totals } = classification;
  const lines: string[] = [
    `# Failure classification (${classification.mode})`,
    '',
    `- Jobs: ${totals.jobs} total (${totals.ok} ok, ${totals.expectedTypedErrors} expected typed errors, ${totals.actionableFailures} actionable failures, ${totals.throttled} throttled)`,
  ];
  if (classification.creditsSpent !== null || classification.creditBudget !== null) {
    const budgetText = classification.creditBudget === null ? 'unbounded' : String(classification.creditBudget);
    lines.push(`- Credits spent: ${classification.creditsSpent ?? 0} / ${budgetText}`);
  }
  if (classification.stopped !== null) {
    lines.push(`- **Stopped**: ${classification.stopped.reason}: ${classification.stopped.message}`);
  }
  lines.push('');

  const classEntries = Object.entries(classification.byClass).sort(([, a], [, b]) => (b ?? 0) - (a ?? 0));
  if (classEntries.length > 0) {
    lines.push(
      '## Counts by failure class',
      '',
      mdTable(
        ['class', 'actionable', 'count'],
        classEntries.map(([klass, count]) => [klass, ACTIONABLE_FAILURE_CLASSES.has(klass as FailureClass) ? 'yes' : 'no', String(count ?? 0)])
      ),
      ''
    );
  }

  const axisEntries = Object.entries(classification.byAxis);
  if (axisEntries.length > 0) {
    lines.push(
      '## Coverage by sample axis',
      '',
      mdTable(
        ['axis', 'total', 'passed', 'failed', 'throttled'],
        axisEntries.map(([axis, stats]) => [axis, String(stats.total), String(stats.passed), String(stats.failed), String(stats.throttled)])
      ),
      ''
    );
  }

  if (classification.clusters.length > 0) {
    const shown = classification.clusters.slice(0, MAX_CLUSTER_ROWS);
    lines.push(
      '## Actionable failure clusters',
      '',
      mdTable(
        ['cluster', 'class', 'count', 'example pairs', 'signature'],
        shown.map((c) => {
          const pairList = c.pairs.slice(0, MAX_EXAMPLE_PAIRS).join(', ') + (c.pairs.length > MAX_EXAMPLE_PAIRS ? ` (+${c.pairs.length - MAX_EXAMPLE_PAIRS})` : '');
          return [c.id, c.failureClass, String(c.count), pairList, c.signature];
        })
      )
    );
    if (classification.clusters.length > shown.length) {
      lines.push('', `(${classification.clusters.length - shown.length} more clusters in failure-classification.json)`);
    }
    lines.push('');
  } else {
    lines.push('No actionable failures detected.', '');
  }

  return `${lines.join('\n')}\n`;
}
