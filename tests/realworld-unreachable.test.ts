import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluate, type JobRecord, MAX_UNAVAILABLE_FILES, MAX_UNAVAILABLE_SHARE, mergeShards, readShard, renderMarkdown, REPORT_SCHEMA, type ShardReport, unavailableOutcome } from '../bench/realworld/report';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-unreachable-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const job = (file: string, verdict: JobRecord['verdict'] = 'ok'): JobRecord => ({ file, source: 'pdf', target: 'txt', verdict, ms: 1 });
const jobsOf = (count: number): JobRecord[] => Array.from({ length: count }, (_, i) => job(`f${i}`));
const down = (count: number): { file: string; reason: string }[] => Array.from({ length: count }, (_, i) => ({ file: `u${i}`, reason: 'ETIMEDOUT' }));
const shardOf = (jobs: JobRecord[], unavailable?: { file: string; reason: string }[]): ShardReport => ({ schema: REPORT_SCHEMA, shard: 0, shards: 1, commit: 'c', jobs, ...(unavailable === undefined ? {} : { unavailable }) });
const writeReport = (name: string, report: unknown): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(report));
  return file;
};

describe('unreachable corpus sources', () => {
  it('round-trips the unavailable list of a shard report and accepts a report without one', () => {
    const report = shardOf(jobsOf(2), down(1));
    expect(readShard(writeReport('with.json', report))).toEqual(report);
    expect(readShard(writeReport('without.json', shardOf(jobsOf(2)))).unavailable).toBeUndefined();
  });

  it('rejects a malformed unavailable list', () => {
    for (const bad of ['x', [{ file: 'a' }], [{ file: '', reason: 'r' }], [null], [{ file: 1, reason: 'r' }]]) {
      expect(() => readShard(writeReport('bad.json', { ...shardOf(jobsOf(1)), unavailable: bad }))).toThrow(/unavailable list/);
    }
  });

  it('passes one unreachable file among many, lists it, and keeps the gate green', () => {
    const jobs = jobsOf(199);
    const shards = [shardOf(jobs, down(1))];
    const outcome = unavailableOutcome(shards, mergeShards(shards));
    expect(outcome).toMatchObject({ pass: true, planned: 200, files: [{ file: 'u0', reason: 'ETIMEDOUT' }] });
    const markdown = renderMarkdown(jobs, evaluate(jobs, null), undefined, outcome);
    expect(markdown).toContain('## Sources unreachable');
    expect(markdown).toContain('| u0 | ETIMEDOUT |');
    expect(markdown).toContain('Gate: **pass**');
  });

  it('fails above the share bound', () => {
    const jobs = jobsOf(98);
    const outcome = unavailableOutcome([shardOf(jobs, down(2))], jobs);
    expect(MAX_UNAVAILABLE_SHARE).toBe(0.01);
    expect(outcome.pass).toBe(false);
    expect(outcome.reason).toMatch(/2 of 100 files were unreachable/);
  });

  it('fails above the file-count bound even when the share is small', () => {
    const jobs = jobsOf(5000);
    expect(unavailableOutcome([shardOf(jobs, down(MAX_UNAVAILABLE_FILES))], jobs).pass).toBe(true);
    const outcome = unavailableOutcome([shardOf(jobs, down(MAX_UNAVAILABLE_FILES + 1))], jobs);
    expect(outcome.pass).toBe(false);
    expect(renderMarkdown(jobs, evaluate(jobs, null), undefined, outcome)).toContain('Gate fails: 11 of 5011 files');
  });

  it('sums the unreachable files of every shard', () => {
    const jobs = jobsOf(1000);
    const shards = [shardOf(jobs.slice(0, 500), down(6)), { ...shardOf(jobs.slice(500), down(5).map((entry) => ({ ...entry, file: `v${entry.file}` }))), shard: 1, shards: 2 }];
    shards[0] = { ...shards[0], shards: 2 };
    expect(unavailableOutcome(shards, mergeShards(shards)).pass).toBe(false);
  });

  it('does not count the missing jobs of an unreachable file as refusal regressions or failures', () => {
    const jobs = jobsOf(40);
    const baseline = { schema: REPORT_SCHEMA, refusalRate: { 'pdf->txt': 0 } };
    expect(evaluate(jobs, baseline)).toMatchObject({ pass: true, fatal: [], refusalRegressions: [] });
  });
});
