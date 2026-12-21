import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { getAllFormats, getAvailableTargetFormats } from '../src/lib/registry';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { typedFailureOf } from '../src/lib/conversion-errors';
import {
  axisCoverageByCategory,
  DIVERSITY_AXES,
  DIVERSITY_MANIFEST_SCHEMA,
  DiversityManifestError,
  MAX_DIVERSITY_ENTRIES,
  MAX_DIVERSITY_MANIFEST_BYTES,
  parseDiversityManifest,
  readDiversityManifest,
  verifyDiversityFiles,
} from '../bench/corpus/diversity';
import { buildDiversitySpecs } from '../bench/corpus/generate-diversity';
import { parseCommand } from '../bench/production/args';
import { classifyFailures, classifyJob, isExpectedTypedError, normalizeFailureSignature, renderClassificationMarkdown } from '../bench/production/classify';
import { ProbeClient } from '../bench/production/client';
import { CLASSIFICATION_SCHEMA, DEFAULT_CREDIT_BUDGET, REPORT_SCHEMA } from '../bench/production/config';
import { emptyBaseline, evaluateGate, updateBaseline } from '../bench/production/gate';
import { type ProbeOptions, runProbe } from '../bench/production/probe';
import { Governor, StopRun } from '../bench/production/protect';
import { renderMarkdown } from '../bench/production/report';
import { diversityCandidates, fixtureCandidates, type DiversitySampleSpec, type SampleCandidate } from '../bench/production/samples';
import type { JobRecord, RunReport } from '../bench/production/types';
import { makeWorkDir, resolveTools, validateOutput, type ProbeTools } from '../bench/production/validate';
import { type ConvertContext, type FakeFormat, type FakeReply, type FakeService, startFakeService } from './helpers/probe-fake-service';

const ROOT = path.resolve(__dirname, '..');
const CORPUS_DIR = path.join(ROOT, 'bench', 'corpus');
const KEY = 'ec_live_diversity_secret_9876543210';
const NO_TOOLS: ProbeTools = { pdfinfo: '', identify: '', magick: '', pdftotext: '', ffmpeg: '', ffprobe: '' };

function fakeClock() {
  const clock = { time: 1_000_000, now: () => clock.time, sleep: async (ms: number) => void (clock.time += ms) };
  return clock;
}

describe('diversity corpus manifest and fixtures', () => {
  const manifest = readDiversityManifest();

  it('validates the committed diversity-manifest.json and matches every committed file on disk', () => {
    expect(manifest.schema).toBe(DIVERSITY_MANIFEST_SCHEMA);
    expect(manifest.axes).toEqual([...DIVERSITY_AXES]);
    expect(manifest.entries.length).toBeGreaterThanOrEqual(52);
    expect(verifyDiversityFiles(manifest, CORPUS_DIR)).toEqual([]);
  });

  it('covers all 13 registry format categories across all 4 variation axes (size, encoding, corrupt, boundary)', () => {
    const registryCategories = [...new Set(getAllFormats().map((def) => def.category))].sort();
    expect(registryCategories).toHaveLength(13);
    const coverage = axisCoverageByCategory(manifest);
    for (const category of registryCategories) {
      const axes = coverage.get(category);
      expect(axes, `category ${category} missing from diversity manifest`).toBeDefined();
      for (const axis of DIVERSITY_AXES) {
        expect(axes!.has(axis), `category ${category} missing axis ${axis}`).toBe(true);
      }
    }
  });

  it('names real registry source formats and advertised target formats for every fixture', () => {
    const knownFormats = new Set(getAllFormats().map((def) => def.id));
    for (const entry of manifest.entries) {
      expect(knownFormats.has(entry.format), `${entry.id}: unknown source ${entry.format}`).toBe(true);
      const targets = getAvailableTargetFormats(entry.format).map((def) => def.id);
      expect(targets, `${entry.id}: ${entry.format}->${entry.sampleTarget} not advertised`).toContain(entry.sampleTarget);
    }
  });

  it('reproduces every committed diversity fixture byte-for-byte deterministically', () => {
    const specs = buildDiversitySpecs();
    const byId = new Map(manifest.entries.map((entry) => [entry.id, entry]));
    expect(specs).toHaveLength(manifest.entries.length);
    for (const spec of specs) {
      const entry = byId.get(spec.id);
      expect(entry, spec.id).toBeDefined();
      const built = spec.build();
      expect(built.length, spec.id).toBe(entry!.bytes);
      expect(createHash('sha256').update(built).digest('hex'), spec.id).toBe(entry!.sha256);
    }
  });

  it('keeps generate-diversity.ts free of native node:zlib compression so fixture bytes stay identical across zlib builds', () => {
    const generatorSource = fs.readFileSync(path.join(CORPUS_DIR, 'generate-diversity.ts'), 'utf8');
    expect(generatorSource).not.toMatch(/from\s+['"](?:node:)?zlib['"]|require\(['"](?:node:)?zlib['"]\)/);
  });

  it('excludes diversity/ fixtures from standard fixtureCandidates so corrupt inputs never stand in as normal samples', () => {
    const standard = fixtureCandidates();
    expect(standard.some((candidate) => candidate.id.startsWith('bench/corpus/diversity/'))).toBe(false);
    const div = diversityCandidates(manifest);
    expect(div).toHaveLength(manifest.entries.length);
    expect(div.some((entry) => entry.axis === 'corrupt' && entry.expectOutcome === 'typed-error')).toBe(true);
  });

  it('fails closed on oversized, path-traversing, or malformed diversity manifests', () => {
    expect(() => parseDiversityManifest(' '.repeat(MAX_DIVERSITY_MANIFEST_BYTES + 1))).toThrow(DiversityManifestError);
    expect(() => parseDiversityManifest('{"schema":99}')).toThrow(DiversityManifestError);

    const base = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
    base.entries[0].file = 'diversity/image/../../etc/passwd';
    expect(() => parseDiversityManifest(JSON.stringify(base))).toThrow(/diversity\/<category>\/<name>/);

    const badStatus = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
    const corrupt = badStatus.entries.find((entry) => entry.expectOutcome === 'typed-error')!;
    corrupt.expectedHttpStatuses = [200];
    expect(() => parseDiversityManifest(JSON.stringify(badStatus))).toThrow(/400, 413, 415, or 422/);

    const validWithStatus = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
    const valid = validWithStatus.entries.find((entry) => entry.expectOutcome === 'valid')!;
    valid.expectedHttpStatuses = [400];
    expect(() => parseDiversityManifest(JSON.stringify(validWithStatus))).toThrow(/must not specify expectedHttpStatuses/);

    const badTotal = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
    badTotal.totalBytes += 1;
    expect(() => parseDiversityManifest(JSON.stringify(badTotal))).toThrow(/totalBytes/);

    const tooMany = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
    tooMany.entries = Array.from({ length: MAX_DIVERSITY_ENTRIES + 1 }, () => manifest.entries[0]);
    expect(() => parseDiversityManifest(JSON.stringify(tooMany))).toThrow(/limit/);
  });
});

describe('real FileFairy engine verification of all 52 diversity fixtures', () => {
  const manifest = readDiversityManifest();
  const categories = [...new Set(manifest.entries.map((entry) => entry.category))].sort();
  const tools = resolveTools();
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-div-storage-'));
  const prevStorageDir = process.env.EASYCONVERT_STORAGE_DIR;

  beforeAll(() => {
    process.env.EASYCONVERT_STORAGE_DIR = stagingDir;
  });

  afterAll(() => {
    if (prevStorageDir === undefined) delete process.env.EASYCONVERT_STORAGE_DIR;
    else process.env.EASYCONVERT_STORAGE_DIR = prevStorageDir;
    fs.rmSync(stagingDir, { recursive: true, force: true });
  });

  it.each(categories)('converts valid fixtures and fails closed on corrupt fixtures for category %s', async (category) => {
    const entries = manifest.entries.filter((entry) => entry.category === category);
    expect(entries).toHaveLength(4);
    for (const entry of entries) {
      const buf = fs.readFileSync(path.join(CORPUS_DIR, entry.file));
      if (entry.expectOutcome === 'valid') {
        const res = await dispatchConversion(buf, entry.format, entry.sampleTarget, { validateMagicBytes: true }, path.basename(entry.file));
        const outBuf = res.buffer ?? (res.filePath ? fs.readFileSync(res.filePath) : Buffer.alloc(0));
        expect(outBuf.length, `${entry.id} produced empty output`).toBeGreaterThan(0);
        const workDir = makeWorkDir();
        try {
          const val = await validateOutput({ buffer: outBuf, target: entry.sampleTarget, mimeType: res.mimeType, emptyInput: false }, tools, workDir);
          expect(val.problem, `${entry.id}: ${val.problem ?? ''}`).toBeNull();
        } finally {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      } else {
        let caught: unknown;
        try {
          await dispatchConversion(buf, entry.format, entry.sampleTarget, { validateMagicBytes: true }, path.basename(entry.file));
        } catch (err) {
          caught = err;
        }
        expect(caught, `${entry.id}: corrupt fixture was unexpectedly accepted`).toBeDefined();
        const tf = typedFailureOf(caught);
        expect(tf, `${entry.id}: threw untyped error ${String(caught)}`).not.toBeNull();
        expect(entry.expectedHttpStatuses, `${entry.id}: status ${tf!.status} (${tf!.code}) not in expected statuses`).toContain(tf!.status);
      }
    }
  });
});

describe('credit budget cap and CLI arguments', () => {
  it('parses --credit-budget and --include-diversity with mode defaults and rejects non-positive budgets', () => {
    expect(parseCommand([]).options).toMatchObject({ creditBudget: DEFAULT_CREDIT_BUDGET.daily, includeDiversity: false });
    expect(parseCommand(['--mode', 'weekly', '--include-diversity']).options).toMatchObject({
      creditBudget: DEFAULT_CREDIT_BUDGET.weekly,
      includeDiversity: true,
    });
    expect(parseCommand(['--credit-budget', '250']).options.creditBudget).toBe(250);
    expect(() => parseCommand(['--credit-budget', '0'])).toThrow(/positive integer/);
    expect(() => parseCommand(['--credit-budget', '-5'])).toThrow(/positive integer/);
  });

  it('stops with StopRun(credit-budget) once cumulative + in-flight cost would exceed creditBudget, even when account balance is high', async () => {
    const clock = fakeClock();
    const gov = new Governor({ timeCapMs: 60 * 60_000, creditReserve: 10, creditBudget: 5, healthy: async () => true, clock });
    gov.succeeded(99_999);
    await gov.admit(2);
    gov.settle(2, true);
    await gov.admit(2);
    gov.settle(2, true);
    expect(gov.creditsSpent).toBe(4);
    await expect(gov.admit(2)).rejects.toMatchObject({ reason: 'credit-budget' });
    expect(gov.stop).toBeInstanceOf(StopRun);
  });

  it('does not double-charge retries and refunds reservation when a job fails without charging', async () => {
    const clock = fakeClock();
    const gov = new Governor({ timeCapMs: 60 * 60_000, creditReserve: 10, creditBudget: 4, healthy: async () => true, clock });
    await gov.admit(2);
    await gov.admit(2, { retry: true });
    await gov.admit(2, { retry: true });
    gov.settle(2, false);
    expect(gov.creditsSpent).toBe(0);
    await gov.admit(4);
    gov.settle(4, true);
    expect(gov.creditsSpent).toBe(4);
    await expect(gov.admit(1)).rejects.toMatchObject({ reason: 'credit-budget' });
  });

  it('prevents two concurrent jobs from racing past creditBudget', async () => {
    const clock = fakeClock();
    const gov = new Governor({ timeCapMs: 60 * 60_000, creditReserve: 10, creditBudget: 3, healthy: async () => true, clock });
    await gov.admit(2);
    await expect(gov.admit(2)).rejects.toMatchObject({ reason: 'credit-budget' });
    gov.settle(2, true);
    expect(gov.creditsSpent).toBe(2);
  });

  it('accounts for minuteSurcharge when settling slow conversions against creditBudget', async () => {
    const clock = fakeClock();
    const gov = new Governor({ timeCapMs: 60 * 60_000, creditReserve: 10, creditBudget: 4, healthy: async () => true, clock });
    await gov.admit(1);
    gov.settle(1, 3); // 1 base + 2 minute surcharge
    expect(gov.creditsSpent).toBe(3);
    await expect(gov.admit(2)).rejects.toMatchObject({ reason: 'credit-budget' });
    expect(gov.stop).toMatchObject({ reason: 'credit-budget' });
  });
});

describe('end-to-end diversity probing, credit-budget stop, and baseline isolation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-div-e2e-'));
  const FORMATS: FakeFormat[] = [
    { id: 'png', category: 'image', targetFormats: ['jpg', 'pdf'] },
    { id: 'jpg', category: 'image', targetFormats: ['png'] },
    { id: 'pdf', category: 'document', targetFormats: [] },
  ];
  let candidates: SampleCandidate[] = [];
  let diversitySpecs: DiversitySampleSpec[] = [];
  let service: FakeService | null = null;

  beforeAll(async () => {
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).png().toBuffer();
    const jpg = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#996633' } }).jpeg().toBuffer();
    const validPath = path.join(dir, 'valid.png');
    const jpgPath = path.join(dir, 'valid.jpg');
    const corruptPath = path.join(dir, 'corrupt.png');
    fs.writeFileSync(validPath, png);
    fs.writeFileSync(jpgPath, jpg);
    fs.writeFileSync(corruptPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xff]));
    candidates = [
      { id: 'valid.png', origin: 'fixture', bytes: png.length, format: 'png', emptyInput: false, path: validPath },
      { id: 'valid.jpg', origin: 'fixture', bytes: jpg.length, format: 'jpg', emptyInput: false, path: jpgPath },
    ];
    diversitySpecs = [
      { id: 'div-png-boundary', category: 'image', source: 'png', target: 'jpg', axis: 'boundary', expectOutcome: 'valid', bytes: png.length, path: validPath },
      {
        id: 'div-png-corrupt',
        category: 'image',
        source: 'png',
        target: 'jpg',
        axis: 'corrupt',
        expectOutcome: 'typed-error',
        expectedHttpStatuses: [400, 415, 422],
        bytes: 7,
        path: corruptPath,
      },
    ];
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterEach(async () => {
    await service?.close();
    service = null;
  });

  const baseOptions: ProbeOptions = {
    mode: 'manual',
    concurrency: 1,
    forceAsync: false,
    cacheDir: dir,
    creditReserve: 5,
    creditBudget: 100,
    timeCapMs: 60 * 60_000,
    pollIntervalMs: 1000,
  };

  it('halts cleanly at creditBudget during a live probe and records spent credits and unrun pairs', async () => {
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, credits: 5000 });
    const report = await runProbe(
      { ...baseOptions, pairs: ['png->jpg', 'png->pdf', 'jpg->png'], creditBudget: 2 },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, commit: 'abc123', clock: fakeClock() }
    );
    expect(report.jobs).toHaveLength(2);
    expect(report.creditsSpent).toBe(2);
    expect(report.creditBudget).toBe(2);
    expect(report.stopped).toMatchObject({ reason: 'credit-budget' });
    expect(report.notRun).toEqual(['jpg->png']);
  });

  it('passes valid + corrupt diversity fixtures when corrupt yields 422, and isolates diversity jobs from baseline.json', async () => {
    const onConvert = (ctx: ConvertContext): FakeReply | undefined =>
      ctx.count === 3 ? { status: 422, json: { code: 'invalid_image', detail: 'truncated IHDR' } } : undefined;
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert });
    const report = await runProbe(
      { ...baseOptions, pairs: ['png->jpg'], includeDiversity: true },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, diversity: diversitySpecs, commit: 'abc123', clock: fakeClock() }
    );
    expect(report.jobs).toHaveLength(3);
    const gate = evaluateGate(report, emptyBaseline());
    expect(gate.pass).toBe(true);

    const classification = classifyFailures(report);
    expect(classification.totals).toEqual({ jobs: 3, ok: 2, expectedTypedErrors: 1, actionableFailures: 0, throttled: 0 });
    expect(classification.byClass['expected-typed-error']).toBe(1);
    expect(classification.byAxis.corrupt).toEqual({ total: 1, passed: 1, failed: 0, throttled: 0 });
    expect(classification.byAxis.boundary).toEqual({ total: 1, passed: 1, failed: 0, throttled: 0 });

    // Baseline must only record standard jobs (1 sample for png->jpg, not 3).
    const baseline = updateBaseline(emptyBaseline(), report);
    expect(baseline.pairs['png->jpg'].samplesMs).toHaveLength(1);

    // Passing expected-typed-error jobs must not be listed under "Jobs that are not ok" in renderMarkdown.
    const probeMd = renderMarkdown(report, gate, emptyBaseline());
    expect(probeMd).toContain('1 expected typed errors, 0 not ok');
    expect(probeMd).not.toContain('## Jobs that are not ok');
  });

  it('scopes diversity jobs to --pairs and --limit and enforces minuteSurcharge in live execution', async () => {
    const extraSpec: DiversitySampleSpec = {
      id: 'div-jpg-other',
      category: 'image',
      source: 'jpg',
      target: 'png',
      axis: 'size',
      expectOutcome: 'valid',
      bytes: candidates[1].bytes,
      path: candidates[1].path!,
    };
    const onConvert = (ctx: ConvertContext): FakeReply | undefined => {
      if (ctx.count === 1) {
        const key = 'slow-1';
        service!.stored.set(key, { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mimeType: 'image/jpeg' });
        return { status: 200, json: { downloadUrl: `/api/storage/file/${key}`, size: 4, mimeType: 'image/jpeg', durationMs: 125_000 } };
      }
      return undefined;
    };
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert });
    // Filter by --pairs png->jpg: must NOT include div-jpg-other (jpg->png).
    // Also job 1 reports durationMs=125_000 -> 1 base + 2 minuteSurcharge = 3 credits, leaving budget=3 exhausted before job 2!
    const report = await runProbe(
      { ...baseOptions, pairs: ['png->jpg'], includeDiversity: true, creditBudget: 3 },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, diversity: [...diversitySpecs, extraSpec], commit: 'abc123', clock: fakeClock() }
    );
    expect(report.planned).toBe(3); // 1 standard + 2 png->jpg diversity (div-jpg-other excluded)
    expect(report.creditsSpent).toBe(3);
    expect(report.stopped).toMatchObject({ reason: 'credit-budget' });
    expect(report.notRun).toEqual(['png->jpg#div-png-boundary', 'png->jpg#div-png-corrupt']);

    // Cap diversity with --limit 1 (no --pairs): at most 1 standard + 1 diversity.
    const limited = await runProbe(
      { ...baseOptions, limit: 1, includeDiversity: true, creditBudget: 20 },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, diversity: [...diversitySpecs, extraSpec], commit: 'abc123', clock: fakeClock() }
    );
    expect(limited.planned).toBe(2);
  });

  it('fails the gate and classifies unexpected-refusal when a corrupt fixture receives a non-permitted 4xx like HTTP 404 or 402', async () => {
    const onConvert = (ctx: ConvertContext): FakeReply | undefined =>
      ctx.count === 3 ? { status: 404, json: { title: 'Not Found', detail: 'route missing' } } : undefined;
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert });
    const report = await runProbe(
      { ...baseOptions, pairs: ['png->jpg'], includeDiversity: true },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, diversity: diversitySpecs, commit: 'abc123', clock: fakeClock() }
    );
    const gate = evaluateGate(report, emptyBaseline());
    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([expect.objectContaining({ kind: 'diversity', subject: 'png->jpg [div-png-corrupt]' })]);
    expect(gate.failures[0].message).toContain('400/415/422');

    const classification = classifyFailures(report);
    expect(classification.totals.expectedTypedErrors).toBe(0);
    expect(classification.totals.actionableFailures).toBe(1);
    expect(classification.byClass['unexpected-refusal']).toBe(1);
  });

  it('fails the gate and classifies corrupt-input-accepted when a corrupt diversity input returns HTTP 200 (and still deletes stored result)', async () => {
    service = await startFakeService({ formats: FORMATS, apiKey: KEY });
    const report = await runProbe(
      { ...baseOptions, pairs: ['png->jpg'], includeDiversity: true },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, diversity: diversitySpecs, commit: 'abc123', clock: fakeClock() }
    );
    expect(service.stored.size).toBe(0);
    const gate = evaluateGate(report, emptyBaseline());
    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([expect.objectContaining({ kind: 'diversity', subject: 'png->jpg [div-png-corrupt]' })]);

    const classification = classifyFailures(report);
    expect(classification.totals.actionableFailures).toBe(1);
    expect(classification.byClass['corrupt-input-accepted']).toBe(1);
    expect(classification.clusters[0].failureClass).toBe('corrupt-input-accepted');
  });

  it('fails the gate and classifies corrupt-input-crashed when a corrupt diversity input triggers HTTP 500', async () => {
    const onConvert = (ctx: ConvertContext): FakeReply | undefined =>
      ctx.count === 3 ? { status: 500, json: { title: 'Internal Error', detail: 'decoder segfault' } } : undefined;
    service = await startFakeService({ formats: FORMATS, apiKey: KEY, onConvert });
    const report = await runProbe(
      { ...baseOptions, pairs: ['png->jpg'], includeDiversity: true },
      { client: new ProbeClient(service.url, KEY), tools: NO_TOOLS, candidates, diversity: diversitySpecs, commit: 'abc123', clock: fakeClock() }
    );
    const gate = evaluateGate(report, emptyBaseline());
    expect(gate.pass).toBe(false);
    expect(gate.failures).toEqual([expect.objectContaining({ kind: 'diversity', subject: 'png->jpg [div-png-corrupt]' })]);
    const classification = classifyFailures(report);
    expect(classification.byClass['corrupt-input-crashed']).toBe(1);
  });
});

describe('failure auto-classification and signature clustering', () => {
  const mkJob = (pair: string, over: Partial<JobRecord> = {}): JobRecord => ({
    pair,
    source: pair.split('->')[0],
    target: pair.split('->')[1],
    family: 'document>document',
    input: { id: 'sample-1', origin: 'corpus', bytes: 2048 },
    verdict: 'ok',
    httpStatus: 200,
    transport: 'sync',
    attempts: 1,
    timing: { uploadMs: 10, convertMs: 50, downloadMs: 5, totalMs: 65 },
    outputBytes: 512,
    mimeType: 'application/pdf',
    validation: { problem: null },
    quality: null,
    deletion: 'deleted',
    creditsRemaining: 900,
    ...over,
  });

  it('normalizes volatile UUIDs, job IDs, timestamps, temp paths, hex digests, and numeric counts', () => {
    const a = normalizeFailureSignature(
      'HTTP 500 job_abc123 failed at 2026-12-20T05:10:11.123Z for 550e8400-e29b-41d4-a716-446655440000 in /tmp/work-111/out.pdf (4096 bytes in 1200 ms, deadbeef0123456789)'
    );
    const b = normalizeFailureSignature(
      'HTTP 500 job_xyz999 failed at 2026-12-21T09:00:00Z for 11111111-2222-3333-4444-555555555555 in /tmp/work-999/other.pdf (8192 bytes in 3400 ms, 0123456789abcdef01)'
    );
    expect(a).toBe(b);
    expect(a).toContain('<uuid>');
    expect(a).toContain('job_<id>');
    expect(a).toContain('<timestamp>');
    expect(a).toContain('<tmp-path>');
    expect(a).toContain('<hex>');
    expect(a).toContain('<n>');
  });

  it('classifies every verdict and clusters repeated signatures deterministically', () => {
    expect(classifyJob(mkJob('a->b', { verdict: 'timeout', httpStatus: 504 }))).toBe('infra-timeout');
    expect(classifyJob(mkJob('a->b', { verdict: 'throttled', httpStatus: 429 }))).toBe('infra-rate-limit');
    expect(classifyJob(mkJob('a->b', { verdict: 'server-error', httpStatus: null }))).toBe('infra-network');
    expect(classifyJob(mkJob('a->b', { verdict: 'server-error', httpStatus: 500 }))).toBe('server-crash');
    expect(classifyJob(mkJob('a->b', { verdict: 'bad-output', httpStatus: 200 }))).toBe('output-invalid');
    expect(classifyJob(mkJob('a->b', { verdict: 'refused', httpStatus: 503, detail: 'HTTP 503 engine_unavailable: missing' }))).toBe('engine-unavailable');
    expect(classifyJob(mkJob('a->b', { verdict: 'refused', httpStatus: 422, detail: 'HTTP 422 invalid' }))).toBe('unexpected-refusal');
    // Corrupt fixture edge classifications: 404/402 outside expectedHttpStatuses, 503 engine_unavailable, network null.
    const corruptInput = { id: 'div-corrupt', origin: 'diversity' as const, bytes: 16, axis: 'corrupt' as const, expectOutcome: 'typed-error' as const, expectedHttpStatuses: [400, 415, 422] };
    expect(isExpectedTypedError(mkJob('a->b', { input: corruptInput, verdict: 'refused', httpStatus: 422 }))).toBe(true);
    expect(isExpectedTypedError(mkJob('a->b', { input: corruptInput, verdict: 'refused', httpStatus: 404 }))).toBe(false);
    expect(classifyJob(mkJob('a->b', { input: corruptInput, verdict: 'refused', httpStatus: 402 }))).toBe('unexpected-refusal');
    expect(classifyJob(mkJob('a->b', { input: corruptInput, verdict: 'refused', httpStatus: 503, detail: 'HTTP 503 engine_unavailable: missing' }))).toBe('engine-unavailable');
    expect(classifyJob(mkJob('a->b', { input: corruptInput, verdict: 'server-error', httpStatus: null }))).toBe('infra-network');

    const report: RunReport = {
      schema: REPORT_SCHEMA,
      mode: 'weekly',
      baseUrl: 'https://convert.aquilaxk.site',
      commit: '1234567890ab',
      startedAt: '2026-12-20T05:00:00.000Z',
      elapsedMs: 1000,
      creditsSpent: 10,
      creditBudget: 4000,
      planned: 5,
      notRun: [],
      notAdvertised: [],
      noSample: [],
      sourceFormats: 5,
      unreachableFormats: [],
      unavailable: [],
      stopped: null,
      tools: {},
      jobs: [
        mkJob('doc->pdf', { verdict: 'server-error', httpStatus: 500, detail: 'HTTP 500 worker crash in /tmp/a/x.pdf (1024 bytes)' }),
        mkJob('docx->pdf', { verdict: 'server-error', httpStatus: 500, detail: 'HTTP 500 worker crash in /tmp/b/y.pdf (2048 bytes)' }),
        mkJob('png->jpg', { verdict: 'timeout', httpStatus: 504, family: 'image>image', detail: 'HTTP 504 gateway timeout | pipe' }),
        mkJob('csv->json', { verdict: 'throttled', httpStatus: 429, family: 'data>data', detail: 'HTTP 429' }),
        mkJob('svg->png', {
          verdict: 'refused',
          httpStatus: 422,
          family: 'vector>image',
          input: { id: 'div-vector-svg-corrupt-xml', origin: 'diversity', bytes: 80, axis: 'corrupt', expectOutcome: 'typed-error' },
          detail: 'HTTP 422 malformed xml',
        }),
      ],
    };

    const classification = classifyFailures(report);
    expect(classification.schema).toBe(CLASSIFICATION_SCHEMA);
    expect(classification.totals).toEqual({ jobs: 5, ok: 0, expectedTypedErrors: 1, actionableFailures: 3, throttled: 1 });
    expect(classification.clusters).toHaveLength(2);
    expect(classification.clusters[0]).toMatchObject({ failureClass: 'server-crash', count: 2, pairs: ['doc->pdf', 'docx->pdf'] });
    expect(classification.clusters[1]).toMatchObject({ failureClass: 'infra-timeout', count: 1, pairs: ['png->jpg'] });

    const md = renderClassificationMarkdown(classification);
    expect(md).toContain('# Failure classification (weekly)');
    expect(md).toContain('Credits spent: 10 / 4000');
    expect(md).toContain('server-crash');
    expect(md).toContain('gateway timeout \\| pipe');
    expect(md).not.toContain(KEY);
  });
});

describe('post-deploy and weekly full QA workflow automation', () => {
  const workflowPath = path.join(ROOT, '.github', 'workflows', 'production-probe.yml');
  const deployWorkflowPath = path.join(ROOT, '.github', 'workflows', 'deploy-oci.yml');
  const workflow = parse(fs.readFileSync(workflowPath, 'utf8')) as {
    on: { workflow_run?: unknown; workflow_dispatch?: { inputs?: Record<string, unknown> } };
    env: Record<string, string>;
    jobs: { probe: { steps: Array<{ name: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }> } };
  };
  const deployWorkflow = parse(fs.readFileSync(deployWorkflowPath, 'utf8')) as {
    jobs: Record<
      string,
      {
        needs?: string | string[];
        if?: string;
        'runs-on'?: string;
        'timeout-minutes'?: number;
        permissions?: Record<string, string>;
        steps: Array<{ name: string; run?: string; env?: Record<string, string> }>;
      }
    >;
  };
  const steps = workflow.jobs.probe.steps;
  const byName = (name: string) => steps.find((step) => step.name === name)!;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-wf-'));
  afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it('avoids dangerous workflow_run triggers in production-probe.yml and declares per-mode credit budgets', () => {
    expect(workflow.on.workflow_run).toBeUndefined();
    expect(workflow.on.workflow_dispatch?.inputs).toHaveProperty('mode');
    expect(byName('Checkout').with?.['persist-credentials']).toBe(false);
    expect(Number(workflow.env.DAILY_CREDIT_BUDGET)).toBe(DEFAULT_CREDIT_BUDGET.daily);
    expect(Number(workflow.env.WEEKLY_CREDIT_BUDGET)).toBe(DEFAULT_CREDIT_BUDGET.weekly);
  });

  it('dispatches production-probe.yml via workflow_dispatch from deploy-oci.yml only after successful main deploys and edge purge', () => {
    const dispatchJob = deployWorkflow.jobs['dispatch-probe'];
    expect(dispatchJob).toBeDefined();
    expect(dispatchJob.needs).toEqual(['deploy', 'purge-edge-cache']);
    expect(dispatchJob.if).toBe(
      "needs.deploy.result == 'success' && needs.purge-edge-cache.result == 'success' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'"
    );
    expect(dispatchJob['runs-on']).toBe('ubuntu-24.04');
    expect(dispatchJob['timeout-minutes']).toBeLessThanOrEqual(10);
    expect(dispatchJob.permissions).toEqual({ actions: 'write' });
    expect(JSON.stringify(dispatchJob)).not.toContain('secrets.');

    const step = dispatchJob.steps[0];
    expect(step?.env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      GITHUB_REPOSITORY: '${{ github.repository }}',
    });
    const script = step?.run ?? '';

    const runDispatch = (failCount: number) => {
      const caseDir = fs.mkdtempSync(path.join(scratch, 'dispatch-'));
      const binDir = path.join(caseDir, 'bin');
      const logFile = path.join(caseDir, 'gh-calls.log');
      const countFile = path.join(caseDir, 'count');
      fs.mkdirSync(binDir);
      const fakeGh = path.join(binDir, 'gh');
      fs.writeFileSync(
        fakeGh,
        `#!/usr/bin/env bash
set -euo pipefail
count=0
if [ -f "${countFile}" ]; then count="$(cat "${countFile}")"; fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
body="$(cat)"
printf 'CALL=%s ARGS=%s BODY=%s\\n' "$count" "$*" "$body" >> "${logFile}"
if [ "$count" -le ${failCount} ]; then
  echo "simulated transient error" >&2
  exit 1
fi
`,
        { mode: 0o755 }
      );
      const res = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          GH_TOKEN: 'stub-token',
          GITHUB_REPOSITORY: 'AquilaXk/easyconvert',
          DISPATCH_RETRY_DELAY_SECONDS: '0',
        },
      });
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, log };
    };

    const ok = runDispatch(0);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.log).toContain('repos/AquilaXk/easyconvert/actions/workflows/production-probe.yml/dispatches');
    expect(ok.log).toContain('BODY={"ref":"main","inputs":{"mode":"weekly"}}');
    expect(ok.log.trim().split('\n')).toHaveLength(1);

    const retried = runDispatch(2);
    expect(retried.status, retried.stderr).toBe(0);
    expect(retried.log.trim().split('\n')).toHaveLength(3);

    const exhausted = runDispatch(3);
    expect(exhausted.status).toBe(1);
    expect(exhausted.stdout).toContain('::error::failed to dispatch production-probe.yml after 3 attempts');
    expect(exhausted.log.trim().split('\n')).toHaveLength(3);
  });

  it('runs weekly mode on workflow_dispatch mode=weekly, passes --credit-budget and --include-diversity, and summarizes failure-classification.md', () => {
    const planScript = byName('Choose the mode').run ?? '';
    const planOut = path.join(scratch, 'plan-dispatch-weekly');
    const planRes = spawnSync('bash', ['-c', planScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'workflow_dispatch',
        SCHEDULE: '',
        INPUT_MODE: 'weekly',
        WEEKLY_CRON: '41 17 * * 0',
        GITHUB_OUTPUT: planOut,
      },
    });
    expect(planRes.status, planRes.stderr).toBe(0);
    expect(fs.readFileSync(planOut, 'utf8').trim()).toBe('mode=weekly');

    const keyScript = byName('Check for the API key').run ?? '';
    const out = path.join(scratch, 'key-missing-out');
    const summary = path.join(scratch, 'key-missing-summary');
    const res = spawnSync('bash', ['-c', keyScript], {
      encoding: 'utf8',
      env: { ...process.env, EASYCONVERT_PROD_PROBE_API_KEY: '', GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(out, 'utf8').trim()).toBe('present=false');

    const probeRun = byName('Probe production').run ?? '';
    expect(probeRun).toContain('--credit-budget');
    expect(probeRun).toContain('--include-diversity');
    expect(byName('Probe production').env?.OVERRIDE_CREDIT_BUDGET).toBe('${{ vars.PROD_PROBE_CREDIT_BUDGET }}');

    const summaryRun = byName('Show the report in the job summary').run ?? '';
    expect(summaryRun).toContain('probe-results/failure-classification.md');
  });
});
