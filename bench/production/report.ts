/** The report of a run: the JSON the workflow keeps as an artifact and the markdown it shows in the job summary. */
import { median } from '../stats';
import { isExpectedTypedError } from './classify';
import type { Baseline, GateResult } from './gate';
import type { JobRecord, RunReport } from './types';

const DETAIL_ROWS = 60;
const SLOWEST_ROWS = 15;

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const ms = (value: number | null | undefined): string => (value === null || value === undefined ? '-' : `${Math.round(value)}`);
const percent = (value: number): string => `${(value * 100).toFixed(0)}%`;

function table(header: string[], rows: string[][]): string {
  return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n');
}

function section(title: string, body: string, shown: number, total: number): string {
  return `## ${title}\n\n${body}${total > shown ? `\n\n(${total - shown} more in the JSON report)` : ''}\n`;
}

const failureRows = (jobs: readonly JobRecord[]): string[][] =>
  jobs.slice(0, DETAIL_ROWS).map((job) => [job.pair, job.verdict, job.httpStatus === null ? '-' : String(job.httpStatus), `${job.input.id} (${job.input.bytes} B)`, job.detail ?? job.validation?.problem ?? '']);

export function renderMarkdown(report: RunReport, gate: GateResult, baseline: Baseline): string {
  const ok = report.jobs.filter((job) => job.verdict === 'ok');
  const expectedTypedErrors = report.jobs.filter(isExpectedTypedError);
  const notOk = report.jobs.filter((job) => job.verdict !== 'ok' && !isExpectedTypedError(job));
  const hasDiversity = report.jobs.some((job) => job.input.origin === 'diversity');
  const deleted = report.jobs.filter((job) => job.deletion === 'deleted').length;
  const kept = report.jobs.filter((job) => job.deletion === 'kept').length;
  const bootstrapNote = hasDiversity
    ? ' (no baseline pairs: completeness, corpus reachability, and diversity expectations were judged)'
    : ' (no baseline pairs: only completeness and corpus reachability were judged)';
  const typedNote = expectedTypedErrors.length > 0 ? `, ${expectedTypedErrors.length} expected typed errors` : '';
  const lines = [
    `# Production probe: ${report.mode}`,
    '',
    `Gate: **${gate.pass ? 'pass' : 'fail'}**${gate.bootstrap ? bootstrapNote : ''}`,
    '',
    `- Target: ${report.baseUrl}, commit ${report.commit.slice(0, 12)}, started ${report.startedAt}, ${(report.elapsedMs / 60_000).toFixed(1)} min`,
    `- Jobs: ${report.jobs.length} run of ${report.planned} planned, ${ok.length} ok${typedNote}, ${notOk.length} not ok, ${gate.throttled.length} throttled`,
    `- Results deleted on the server after download: ${deleted} of ${report.jobs.length}${kept > 0 ? `, ${kept} left to the retention sweep` : ''}`,
    `- Baseline: ${baseline.updatedAt === null ? 'none' : `${Object.keys(baseline.pairs).length} pairs, updated ${baseline.updatedAt}`}`,
  ];
  if (report.creditsSpent !== undefined || report.creditBudget !== undefined) {
    lines.push(`- Credits spent: ${report.creditsSpent ?? 0}${report.creditBudget === undefined ? '' : ` / ${report.creditBudget} budget`}`);
  }
  if (report.stopped !== null) lines.push(`- **Stopped**: ${report.stopped.reason}: ${report.stopped.message}`);
  if (report.notAdvertised.length > 0) lines.push(`- Not advertised by the catalogue: ${report.notAdvertised.join(', ')}`);
  lines.push(`- No sample for ${report.noSample.length} advertised pairs; ${report.unavailable.length} sample files unreachable (${report.unreachableFormats.length} formats without any)`, '');
  if (gate.failures.length > 0) {
    lines.push(section('Gate failures', table(['kind', 'subject', 'detail'], gate.failures.slice(0, DETAIL_ROWS).map((f) => [f.kind, f.subject, f.message])), DETAIL_ROWS, gate.failures.length));
  }
  lines.push(
    section(
      'Families',
      table(['family', 'pairs', 'pass rate', 'p50 convert ms', 'median ratio to baseline'], gate.families.map((f) => [f.family, String(f.pairs), percent(f.passRate), ms(f.p50ConvertMs), f.medianRatio === null ? '-' : f.medianRatio.toFixed(2)])),
      gate.families.length,
      gate.families.length
    )
  );
  if (notOk.length > 0) lines.push(section('Jobs that are not ok', table(['pair', 'verdict', 'HTTP', 'input', 'detail'], failureRows(notOk)), DETAIL_ROWS, notOk.length));
  const slowest = [...ok].sort((a, b) => b.timing!.convertMs - a.timing!.convertMs).slice(0, SLOWEST_ROWS);
  if (slowest.length > 0) {
    lines.push(
      section(
        'Slowest jobs',
        table(['pair', 'input B', 'upload ms', 'convert ms', 'download ms', 'output B'], slowest.map((job) => [job.pair, String(job.input.bytes), ms(job.timing!.uploadMs), ms(job.timing!.convertMs), ms(job.timing!.downloadMs), String(job.outputBytes)])),
        slowest.length,
        slowest.length
      )
    );
  }
  const scored = ok.filter((job) => job.quality !== null).sort((a, b) => a.quality!.value - b.quality!.value);
  if (scored.length > 0) {
    const body = table(['pair', 'metric', 'score'], scored.slice(0, SLOWEST_ROWS).map((job) => [job.pair, job.quality!.metric, job.quality!.value.toFixed(4)]));
    lines.push(section(`Lowest quality scores (${scored.length} scored, median ${median(scored.map((job) => job.quality!.value)).toFixed(4)})`, body, SLOWEST_ROWS, scored.length));
  }
  if (report.notRun.length > 0) lines.push(section('Pairs not run', report.notRun.slice(0, DETAIL_ROWS).join(', '), DETAIL_ROWS, report.notRun.length));
  if (report.unavailable.length > 0) lines.push(section('Sample files unreachable', table(['file', 'reason'], report.unavailable.slice(0, DETAIL_ROWS).map((u) => [u.file, u.reason])), DETAIL_ROWS, report.unavailable.length));
  return `${lines.join('\n')}\n`;
}
