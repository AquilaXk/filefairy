import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { MIN_PAIRS_PER_FAMILY, PASS_RATE_TOLERANCE, QUALITY_TOLERANCE, REPORT_SCHEMA, SLOWDOWN_FACTOR, SLOWDOWN_SLACK_MS } from '../bench/production/config';
import { BASELINE_SAMPLES, BaselineError, type Baseline, emptyBaseline, evaluateGate, parseBaseline, sampleBound, updateBaseline } from '../bench/production/gate';
import { renderMarkdown } from '../bench/production/report';
import type { JobRecord, RunReport, Verdict } from '../bench/production/types';
import { MAX_UNAVAILABLE_FILES } from '../bench/realworld/report';

/** The gate against the baseline, the baseline update, and the report the run writes. */

const job = (pair: string, over: Partial<JobRecord> & { convertMs?: number } = {}): JobRecord => {
  const { convertMs = 1000, ...rest } = over;
  return {
    pair, source: pair.split('->')[0], target: pair.split('->')[1], family: 'document>document', input: { id: 'f', origin: 'corpus', bytes: 4000 },
    verdict: 'ok', httpStatus: 200, transport: 'sync', attempts: 1, timing: { uploadMs: 50, convertMs, downloadMs: 20, totalMs: 70 + convertMs },
    outputBytes: 100, mimeType: 'application/pdf', validation: { problem: null }, quality: null, deletion: 'deleted', creditsRemaining: 500, ...rest,
  };
};

const report = (jobs: JobRecord[], over: Partial<RunReport> = {}): RunReport => ({
  schema: REPORT_SCHEMA, mode: 'daily', baseUrl: 'https://convert.example', commit: 'abcdef0123456789', startedAt: '2026-12-05T19:13:00.000Z', elapsedMs: 120_000,
  planned: jobs.length, notRun: [], notAdvertised: [], noSample: [], sourceFormats: jobs.length, unreachableFormats: [], unavailable: [], stopped: null, tools: {}, jobs, ...over,
});

const PAIRS = ['a->b', 'c->d', 'e->f', 'g->h'];
const baselineOf = (jobs = PAIRS.map((pair) => job(pair))): Baseline => updateBaseline(emptyBaseline(), report(jobs));

describe('the baseline', () => {
  it('keeps the verdict, the convert times and the quality of every pair, and sums the families up', () => {
    const baseline = updateBaseline(emptyBaseline(), report([job('a->b', { convertMs: 900, quality: { metric: 'ssim', value: 0.97 } }), job('c->d', { convertMs: 1100 }), job('e->f', { verdict: 'refused', timing: null })]));
    expect(baseline.pairs['a->b']).toEqual({ verdict: 'ok', family: 'document>document', samplesMs: [900], quality: { metric: 'ssim', value: 0.97 } });
    expect(baseline.pairs['e->f']).toMatchObject({ verdict: 'refused', samplesMs: [], quality: null });
    expect(baseline.families['document>document']).toEqual({ pairs: 3, passRate: 2 / 3, p50ConvertMs: 1000 });
  });

  it(`keeps the last ${BASELINE_SAMPLES} convert times of a pair and leaves the pairs a smaller run did not touch`, () => {
    let baseline = baselineOf();
    for (let run = 0; run < BASELINE_SAMPLES + 2; run++) baseline = updateBaseline(baseline, report([job('a->b', { convertMs: 2000 + run })]));
    expect(baseline.pairs['a->b'].samplesMs).toHaveLength(BASELINE_SAMPLES);
    expect(baseline.pairs['a->b'].samplesMs.at(-1)).toBe(2000 + BASELINE_SAMPLES + 1);
    expect(baseline.pairs['c->d'].samplesMs).toEqual([1000]);
  });

  it('does not learn from a throttled job and does not keep the quality of a pair that is not ok', () => {
    const baseline = updateBaseline(baselineOf([job('a->b', { quality: { metric: 'ssim', value: 0.9 } })]), report([job('a->b', { verdict: 'throttled', timing: null }), job('c->d', { verdict: 'bad-output' })]));
    expect(baseline.pairs['a->b'].verdict).toBe('ok');
    expect(baseline.pairs['c->d']).toMatchObject({ verdict: 'bad-output', quality: null });
  });

  it('round-trips through JSON and rejects what is not a baseline', () => {
    const baseline = baselineOf();
    expect(parseBaseline(JSON.stringify(baseline))).toEqual(baseline);
    expect(() => parseBaseline('{"schema":2,"pairs":{},"families":{}}')).toThrow(BaselineError);
    expect(() => parseBaseline(JSON.stringify({ ...baseline, pairs: { x: { verdict: 'ok' } } }))).toThrow(/malformed/);
  });

  it('is the one committed at bench/production/baseline.json: a baseline of schema 1', () => {
    const committed = parseBaseline(fs.readFileSync(path.join(__dirname, '..', 'bench', 'production', 'baseline.json'), 'utf8'));
    expect(committed.schema).toBe(1);
  });
});

describe('the gate', () => {
  it('passes a run that matches the baseline', () => {
    const gate = evaluateGate(report(PAIRS.map((pair) => job(pair, { convertMs: 1100 }))), baselineOf());
    expect(gate).toMatchObject({ pass: true, bootstrap: false, failures: [] });
    expect(gate.families[0]).toMatchObject({ family: 'document>document', pairs: 4, passRate: 1 });
  });

  it.each<Verdict>(['server-error', 'bad-output', 'timeout', 'refused'])('fails a pair that was ok in the baseline and is %s now', (verdict) => {
    const gate = evaluateGate(report([job('a->b', { verdict, httpStatus: verdict === 'refused' ? 422 : 500, timing: null, detail: 'boom' }), ...PAIRS.slice(1).map((pair) => job(pair))]), baselineOf());
    expect(gate.pass).toBe(false);
    expect(gate.failures[0]).toMatchObject({ kind: 'regression', subject: 'a->b' });
    expect(gate.failures[0].message).toContain(verdict);
  });

  it('lets a pair that failed in the baseline fail again, and a pair that is not in the baseline fail', () => {
    const baseline = updateBaseline(emptyBaseline(), report([job('a->b', { verdict: 'bad-output', timing: null }), ...PAIRS.slice(1).map((pair) => job(pair))]));
    const gate = evaluateGate(report([job('a->b', { verdict: 'bad-output', timing: null }), job('new->pair', { verdict: 'server-error', timing: null }), ...PAIRS.slice(1).map((pair) => job(pair))]), baseline);
    expect(gate.failures.filter((failure) => failure.kind === 'regression')).toEqual([]);
  });

  it('does not fail a throttled job: the service protected itself', () => {
    const gate = evaluateGate(report([job('a->b', { verdict: 'throttled', httpStatus: 429, timing: null }), ...PAIRS.slice(1).map((pair) => job(pair))]), baselineOf());
    expect(gate.pass).toBe(true);
    expect(gate.throttled).toEqual(['a->b']);
    expect(gate.families[0].passRate).toBe(1);
  });

  it(`fails a family whose median convert time is more than ${SLOWDOWN_FACTOR} times the baseline's`, () => {
    const slow = evaluateGate(report(PAIRS.map((pair) => job(pair, { convertMs: 1000 * SLOWDOWN_FACTOR * 1.1 }))), baselineOf());
    expect(slow.failures).toEqual([expect.objectContaining({ kind: 'slower', subject: 'document>document' })]);
    expect(slow.families[0].medianRatio).toBeCloseTo(1.65, 2);
    const ok = evaluateGate(report(PAIRS.map((pair) => job(pair, { convertMs: 1000 * SLOWDOWN_FACTOR * 0.95 }))), baselineOf());
    expect(ok.pass).toBe(true);
  });

  it('judges a family by its median, so one slow pair does not fail it', () => {
    const gate = evaluateGate(report([job('a->b', { convertMs: 30_000 }), ...PAIRS.slice(1).map((pair) => job(pair))]), baselineOf());
    expect(gate.pass).toBe(true);
  });

  it(`leaves a family out of the speed check unless ${MIN_PAIRS_PER_FAMILY} of its pairs have a baseline, and gives a pair of milliseconds ${SLOWDOWN_SLACK_MS} ms of slack`, () => {
    const two = evaluateGate(report(PAIRS.slice(0, 2).map((pair) => job(pair, { convertMs: 5000 }))), baselineOf());
    expect(two.pass).toBe(true);
    const quick = baselineOf(PAIRS.map((pair) => job(pair, { convertMs: 40 })));
    expect(evaluateGate(report(PAIRS.map((pair) => job(pair, { convertMs: 40 + SLOWDOWN_SLACK_MS - 10 }))), quick).pass).toBe(true);
    expect(evaluateGate(report(PAIRS.map((pair) => job(pair, { convertMs: 40 + SLOWDOWN_SLACK_MS + 100 }))), quick).pass).toBe(false);
  });

  it('fails a quality score that fell by more than the tolerance of its metric, and not one that fell by less', () => {
    const baseline = baselineOf(PAIRS.map((pair) => job(pair, { quality: { metric: 'ssim', value: 0.98 } })));
    const drop = (by: number) => evaluateGate(report([job('a->b', { quality: { metric: 'ssim', value: 0.98 - by } }), ...PAIRS.slice(1).map((pair) => job(pair, { quality: { metric: 'ssim', value: 0.98 } }))]), baseline);
    expect(drop(QUALITY_TOLERANCE.ssim * 0.9).pass).toBe(true);
    const failed = drop(QUALITY_TOLERANCE.ssim * 1.5);
    expect(failed.failures).toEqual([expect.objectContaining({ kind: 'quality', subject: 'a->b' })]);
    expect(failed.failures[0].message).toContain('tolerance 0.02');
  });

  it('does not compare scores of two different metrics', () => {
    const baseline = baselineOf(PAIRS.map((pair) => job(pair, { quality: { metric: 'ssim', value: 0.98 } })));
    expect(evaluateGate(report(PAIRS.map((pair) => job(pair, { quality: { metric: 'word-f1', value: 0.1 } }))), baseline).pass).toBe(true);
  });

  it(`fails a family whose pass rate fell by more than ${PASS_RATE_TOLERANCE * 100} points, also with pairs the baseline does not know`, () => {
    const more = ['i->j', 'k->l', 'm->n'];
    const gate = evaluateGate(report([...PAIRS.map((pair) => job(pair)), ...more.map((pair) => job(pair, { verdict: 'server-error', timing: null }))]), baselineOf());
    expect(gate.failures.map((failure) => failure.kind)).toEqual(['pass-rate']);
  });

  it.each([
    ['the run stopped', { stopped: { reason: 'consecutive-5xx' as const, message: '5 in a row' } }, /5 in a row/],
    ['pairs did not run', { notRun: ['x->y', 'z->w'] }, /2 planned pairs did not run/],
  ])('fails when %s', (_name, over, message) => {
    const gate = evaluateGate(report(PAIRS.map((pair) => job(pair)), over), baselineOf());
    expect(gate.failures).toEqual([expect.objectContaining({ kind: 'incomplete', message: expect.stringMatching(message) })]);
  });

  it("follows entry 512's bound for unreachable corpus files: at most 1% of the formats and at most 10", () => {
    expect(sampleBound(0, 50)).toEqual({ pass: true, limit: 0.5 });
    expect(sampleBound(1, 50).pass).toBe(false);
    expect(sampleBound(2, 243).pass).toBe(true);
    expect(sampleBound(3, 243).pass).toBe(false);
    expect(sampleBound(11, 5000)).toEqual({ pass: false, limit: MAX_UNAVAILABLE_FILES });
    const gate = evaluateGate(report(PAIRS.map((pair) => job(pair)), { unreachableFormats: ['xyz'], sourceFormats: 50 }), baselineOf());
    expect(gate.failures).toEqual([expect.objectContaining({ kind: 'samples' })]);
  });

  it('is in bootstrap with an empty baseline: only completeness and the corpus bound can fail', () => {
    const bootstrap = evaluateGate(report([job('a->b', { verdict: 'server-error', timing: null })]), emptyBaseline());
    expect(bootstrap).toMatchObject({ pass: true, bootstrap: true });
    expect(evaluateGate(report([job('a->b')], { stopped: { reason: 'time-cap', message: 'late' } }), emptyBaseline()).pass).toBe(false);
  });
});

describe('the report', () => {
  const failing = report([job('a->b', { verdict: 'bad-output', timing: null, detail: 'output bytes do not match pdf | pipe', quality: null }), job('c->d', { quality: { metric: 'word-f1', value: 0.91 } }), job('e->f', { deletion: 'kept' })], { notAdvertised: ['q->r'], stopped: { reason: 'time-cap', message: 'the time cap of 40 min is spent' } });

  it('shows the gate, the counts, the stop, the families and the jobs that are not ok, with table cells escaped', () => {
    const gate = evaluateGate(failing, baselineOf());
    const markdown = renderMarkdown(failing, gate, baselineOf());
    expect(markdown.split('\n').slice(0, 3)).toEqual(['# Production probe: daily', '', 'Gate: **fail**']);
    expect(markdown).toContain('- Jobs: 3 run of 3 planned, 2 ok, 1 not ok, 0 throttled');
    expect(markdown).toContain('**Stopped**: time-cap: the time cap of 40 min is spent');
    expect(markdown).toContain('Results deleted on the server after download: 2 of 3, 1 left to the retention sweep');
    expect(markdown).toContain('Not advertised by the catalogue: q->r');
    expect(markdown).toContain('| document>document | 3 | 67% |');
    expect(markdown).toContain('output bytes do not match pdf \\| pipe');
    expect(markdown).toContain('| c->d | word-f1 | 0.9100 |');
  });

  it('says so when no baseline was read, and passes a clean run', () => {
    const clean = report([job('a->b')]);
    const markdown = renderMarkdown(clean, evaluateGate(clean, emptyBaseline()), emptyBaseline());
    expect(markdown.split('\n')[2]).toBe('Gate: **pass** (no baseline pairs: only completeness and corpus reachability were judged)');
    expect(markdown).toContain('- Baseline: none');
  });

  it('keeps a weekly report small: at most 60 rows per table and a note for the rest', () => {
    const many = report(Array.from({ length: 200 }, (_, i) => job(`s${i}->t${i}`, { verdict: 'refused', httpStatus: 422, timing: null, detail: 'no' })));
    const markdown = renderMarkdown(many, evaluateGate(many, emptyBaseline()), emptyBaseline());
    expect(markdown).toContain('(140 more in the JSON report)');
    expect(markdown.length).toBeLessThan(40_000);
  });
});

describe('--baseline-from-report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-baseline-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('rewrites the baseline from a saved report without sending anything and without a key', () => {
    const saved = report([job('a->b'), job('c->d', { convertMs: 700 })]);
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ schema: REPORT_SCHEMA, gate: {}, report: saved }));
    const baselineFile = path.join(dir, 'baseline.json');
    const env = { ...process.env };
    delete env.EASYCONVERT_PROD_PROBE_API_KEY;
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'bench/production/run.ts', '--baseline-from-report', path.join(dir, 'report.json'), '--baseline', baselineFile], { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8', timeout: 120_000 });
    expect(run.status).toBe(0);
    expect(parseBaseline(fs.readFileSync(baselineFile, 'utf8')).pairs['c->d'].samplesMs).toEqual([700]);
  }, 130_000);
});
