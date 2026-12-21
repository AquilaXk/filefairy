import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EXIT_MALFORMED_INPUT,
  EXIT_POLICY_FAILURE,
  LcovMergeError,
  MAX_INPUT_FILES,
  MAX_PATH_LENGTH,
  MAX_WALK_DEPTH,
  discoverLcovFiles,
  formatMarkdownSummary,
  mergeLcovFiles,
  normalizeSourcePath,
  parseAndMergeLcov,
  serializeLcov,
  summarizeCoverage,
} from '../scripts/ci-merge-lcov.mjs';

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci-merge-lcov.mjs');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRepo(files: string[]): string {
  const repo = makeTempDir('lcov-repo-');
  for (const rel of files) {
    const abs = path.join(repo, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, '// source\n', 'utf8');
  }
  return repo;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeSourcePath', () => {
  it('normalizes relative, checkout-absolute, foreign-runner, and nested src paths to repo-relative POSIX paths', () => {
    const repo = makeFakeRepo(['src/lib/alpha.ts', 'src/nested/src/beta.ts']);
    expect(normalizeSourcePath('src/lib/alpha.ts', { root: repo })).toBe('src/lib/alpha.ts');
    expect(normalizeSourcePath('./src/lib/alpha.ts', { root: repo })).toBe('src/lib/alpha.ts');
    expect(normalizeSourcePath('src\\lib\\alpha.ts', { root: repo })).toBe('src/lib/alpha.ts');
    expect(normalizeSourcePath(path.join(repo, 'src', 'lib', 'alpha.ts'), { root: repo })).toBe('src/lib/alpha.ts');
    expect(
      normalizeSourcePath('/home/runner/work/easyconvert/easyconvert/src/lib/alpha.ts', { root: repo })
    ).toBe('src/lib/alpha.ts');
    expect(
      normalizeSourcePath('/home/runner/work/easyconvert/easyconvert/src/nested/src/beta.ts', { root: repo })
    ).toBe('src/nested/src/beta.ts');
    expect(
      normalizeSourcePath('C:\\work\\easyconvert\\src\\lib\\alpha.ts', { root: repo })
    ).toBe('src/lib/alpha.ts');
  });

  it('accepts package sources under packages/<package>/src/ and still rejects other package paths', () => {
    const repo = makeFakeRepo(['src/lib/alpha.ts', 'packages/filefairy-archive/src/index.ts']);
    expect(normalizeSourcePath('packages/filefairy-archive/src/index.ts', { root: repo })).toBe(
      'packages/filefairy-archive/src/index.ts'
    );
    expect(
      normalizeSourcePath('/home/runner/work/easyconvert/easyconvert/packages/filefairy-archive/src/index.ts', { root: repo })
    ).toBe('packages/filefairy-archive/src/index.ts');
    for (const bad of [
      'packages/filefairy-archive/package.json',
      'packages/filefairy-archive/dist/index.js',
      'packages/filefairy-archive/README.md',
      'packages/a/src',
      'packages/../src/lib/alpha.ts',
    ]) {
      expect(() => normalizeSourcePath(bad, { root: repo }), bad).toThrow(LcovMergeError);
    }
    expect(() => normalizeSourcePath('packages/filefairy-archive/src/index.ts', { root: repo, verifyPaths: true })).not.toThrow();
  });

  it('rejects traversal, paths outside src/, control characters, oversized paths, missing files, and file or directory symlinks', () => {
    const repo = makeFakeRepo(['src/lib/alpha.ts', 'src/realdir/beta.ts']);
    const outside = makeTempDir('lcov-outside-');
    const outsideFile = path.join(outside, 'secret.ts');
    writeFileSync(outsideFile, 'export const x = 1;\n', 'utf8');
    symlinkSync(outsideFile, path.join(repo, 'src', 'lib', 'escape.ts'));
    symlinkSync(path.join(repo, 'src', 'realdir'), path.join(repo, 'src', 'symdir'));

    for (const bad of [
      '',
      '   ',
      'tests/config-schema.test.ts',
      'scripts/ci-merge-lcov.mjs',
      'src/../package.json',
      '../src/lib/alpha.ts',
      '/home/runner/work/repo/src/../../etc/passwd',
      'src/lib/alpha.ts\0.js',
      `src/${'a'.repeat(MAX_PATH_LENGTH)}.ts`,
      '/no/source/prefix/file.ts',
    ]) {
      expect(() => normalizeSourcePath(bad, { root: repo }), bad).toThrow(LcovMergeError);
    }

    let missingErr: unknown;
    try {
      normalizeSourcePath('src/lib/missing.ts', { root: repo, verifyPaths: true });
    } catch (error) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(LcovMergeError);
    expect((missingErr as { exitCode: number }).exitCode).toBe(EXIT_POLICY_FAILURE);

    expect(() => normalizeSourcePath('src/lib/escape.ts', { root: repo, verifyPaths: true })).toThrow(LcovMergeError);
    expect(() => normalizeSourcePath('src/symdir/beta.ts', { root: repo, verifyPaths: true })).toThrow(LcovMergeError);
    expect(normalizeSourcePath('src/lib/missing.ts', { root: repo, verifyPaths: false })).toBe('src/lib/missing.ts');

    const parentWithSrc = makeTempDir('lcov-parent-src-');
    const nestedRepo = path.join(parentWithSrc, 'src', 'repo');
    mkdirSync(path.join(nestedRepo, 'src'), { recursive: true });
    writeFileSync(path.join(nestedRepo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    const realNestedRepo = realpathSync(nestedRepo);
    expect(
      normalizeSourcePath(path.join(realNestedRepo, 'src', 'a.ts'), { root: nestedRepo, verifyPaths: false })
    ).toBe('src/a.ts');
  });
});

describe('parseAndMergeLcov, serializeLcov, and summarizeCoverage', () => {
  it('merges DA, BRDA, and FN/FNDA across shards with duplicate method names, dash branches, checksums, and saturation', () => {
    const repo = makeFakeRepo(['src/a.ts', 'src/b.ts']);
    const shard1 = [
      'TN:',
      'SF:/runner-1/repo/src/a.ts',
      'FN:10,run',
      'FN:50,run',
      'FN:70,parse,with,comma:tag',
      'FNF:3',
      'FNH:1',
      'FNDA:2,run',
      'FNDA:0,run',
      'FNDA:0,parse,with,comma:tag',
      'DA:10,2,deadbeef',
      'DA:11,0',
      `DA:12,${Number.MAX_SAFE_INTEGER - 1}`,
      'LF:3',
      'LH:2',
      'BRDA:10,0,0,-',
      'BRDA:10,0,1,0',
      'BRDA:10,1,0,2',
      'BRDA:10,2,0,-',
      'BRF:4',
      'BRH:1',
      'end_of_record',
      'TN:',
      'SF:src/b.ts',
      'DA:1,0',
      'LF:1',
      'LH:0',
      'end_of_record',
      '',
    ].join('\n');

    const shard2 = [
      'TN:',
      'SF:/runner-2/other/src/a.ts',
      'FN:10,run',
      'FN:50,run',
      'FN:70,parse,with,comma:tag',
      'FNF:3',
      'FNH:2',
      'FNDA:0,run',
      'FNDA:3,run',
      'FNDA:1,parse,with,comma:tag',
      'DA:10,4',
      'DA:11,1',
      'DA:12,50',
      'LF:3',
      'LH:3',
      'BRDA:10,0,0,-',
      'BRDA:10,0,1,5',
      'BRDA:10,1,0,-',
      'BRDA:10,2,0,3',
      'BRF:4',
      'BRH:2',
      'end_of_record',
      '',
    ].join('\n');

    const merged = new Map();
    expect(parseAndMergeLcov(shard1, merged, { label: 's1', root: repo })).toBe(2);
    expect(parseAndMergeLcov(shard2, merged, { label: 's2', root: repo })).toBe(1);

    const out = serializeLcov(merged);
    expect(out).toBe(
      [
        'TN:',
        'SF:src/a.ts',
        'FN:10,run',
        'FN:50,run',
        'FN:70,parse,with,comma:tag',
        'FNF:3',
        'FNH:3',
        'FNDA:2,run',
        'FNDA:3,run',
        'FNDA:1,parse,with,comma:tag',
        'DA:10,6',
        'DA:11,1',
        `DA:12,${Number.MAX_SAFE_INTEGER}`,
        'LF:3',
        'LH:3',
        'BRDA:10,0,0,-',
        'BRDA:10,0,1,5',
        'BRDA:10,1,0,2',
        'BRDA:10,2,0,3',
        'BRF:4',
        'BRH:3',
        'end_of_record',
        'TN:',
        'SF:src/b.ts',
        'FNF:0',
        'FNH:0',
        'DA:1,0',
        'LF:1',
        'LH:0',
        'BRF:0',
        'BRH:0',
        'end_of_record',
        '',
      ].join('\n')
    );

    const summary = summarizeCoverage(merged, 2);
    expect(summary).toEqual({
      shards: 2,
      files: 2,
      coveredFiles: 1,
      lines: { total: 4, covered: 3, pct: 75 },
      functions: { total: 3, covered: 3, pct: 100 },
      branches: { total: 4, covered: 3, pct: 75 },
    });
    expect(formatMarkdownSummary(summary)).toContain('| Lines | 3 | 4 | 75.00% |');
  });

  it('fills in the true FN line number when FNDA arrives in an earlier or later shard than FN, and fails closed on unresolved orphan FNDA', () => {
    const repo = makeFakeRepo(['src/late.ts', 'src/orphan.ts']);
    const mergedLate = new Map();
    parseAndMergeLcov('SF:src/late.ts\nFNDA:4,lateFn\nDA:42,4\nend_of_record\n', mergedLate, { root: repo });
    parseAndMergeLcov('SF:src/late.ts\nFN:42,lateFn\nFNDA:2,lateFn\nDA:42,2\nend_of_record\n', mergedLate, { root: repo });
    expect(serializeLcov(mergedLate)).toBe(
      [
        'TN:',
        'SF:src/late.ts',
        'FN:42,lateFn',
        'FNF:1',
        'FNH:1',
        'FNDA:6,lateFn',
        'DA:42,6',
        'LF:1',
        'LH:1',
        'BRF:0',
        'BRH:0',
        'end_of_record',
        '',
      ].join('\n')
    );

    const mergedAfter = new Map();
    parseAndMergeLcov('SF:src/late.ts\nFN:42,lateFn\nFNDA:2,lateFn\nDA:42,2\nend_of_record\n', mergedAfter, { root: repo });
    parseAndMergeLcov('SF:src/late.ts\nFNDA:4,lateFn\nDA:42,4\nend_of_record\n', mergedAfter, { root: repo });
    expect(serializeLcov(mergedAfter)).toContain('FN:42,lateFn\nFNF:1\nFNH:1\nFNDA:6,lateFn\n');

    const mergedOrphan = new Map();
    parseAndMergeLcov('SF:src/orphan.ts\nFNDA:4,orphanFn\nDA:1,4\nend_of_record\n', mergedOrphan, { root: repo });
    expect(() => serializeLcov(mergedOrphan)).toThrow(/no matching FN declaration/);
    expect(() => summarizeCoverage(mergedOrphan, 1)).toThrow(/no matching FN declaration/);
  });

  it('matches duplicate function names by declaration line even when shards reorder or omit functions', () => {
    const repo = makeFakeRepo(['src/reordered.ts', 'src/subset.ts', 'src/sameline.ts']);

    const reordered = new Map();
    parseAndMergeLcov(
      'SF:src/reordered.ts\nFN:10,run\nFN:50,run\nFNDA:2,run\nFNDA:0,run\nDA:10,2\nDA:50,0\nend_of_record\n',
      reordered,
      { root: repo }
    );
    parseAndMergeLcov(
      'SF:src/reordered.ts\nFN:50,run\nFN:10,run\nFNDA:3,run\nFNDA:0,run\nDA:10,0\nDA:50,3\nend_of_record\n',
      reordered,
      { root: repo }
    );
    expect(serializeLcov(reordered)).toContain('FN:10,run\nFN:50,run\nFNF:2\nFNH:2\nFNDA:2,run\nFNDA:3,run\n');
    expect(summarizeCoverage(reordered, 2).functions).toEqual({ total: 2, covered: 2, pct: 100 });

    const subset = new Map();
    parseAndMergeLcov(
      'SF:src/subset.ts\nFN:10,run\nFN:50,run\nFNDA:2,run\nFNDA:0,run\nDA:10,2\nDA:50,0\nend_of_record\n',
      subset,
      { root: repo }
    );
    parseAndMergeLcov('SF:src/subset.ts\nFN:50,run\nFNDA:3,run\nDA:50,3\nend_of_record\n', subset, { root: repo });
    expect(serializeLcov(subset)).toContain('FN:10,run\nFN:50,run\nFNF:2\nFNH:2\nFNDA:2,run\nFNDA:3,run\n');

    const sameLine = new Map();
    parseAndMergeLcov('SF:src/sameline.ts\nFN:10,cb\nFN:10,cb\nFNDA:1,cb\nFNDA:0,cb\nDA:10,1\nend_of_record\n', sameLine, { root: repo });
    parseAndMergeLcov('SF:src/sameline.ts\nFN:10,cb\nFN:10,cb\nFNDA:0,cb\nFNDA:4,cb\nDA:10,4\nend_of_record\n', sameLine, { root: repo });
    expect(serializeLcov(sameLine)).toContain('FN:10,cb\nFN:10,cb\nFNF:2\nFNH:2\nFNDA:1,cb\nFNDA:4,cb\n');
  });

  it.each([
    ['truncated record', 'SF:src/a.ts\nDA:1,1\n'],
    ['stray end_of_record', 'end_of_record\n'],
    ['nested SF', 'SF:src/a.ts\nSF:src/a.ts\nend_of_record\n'],
    ['DA outside SF', 'DA:1,1\n'],
    ['malformed line without colon', 'SF:src/a.ts\nGARBAGE\nend_of_record\n'],
    ['unsupported record prefix', 'SF:src/a.ts\nBOGUS:123\nend_of_record\n'],
    ['zero DA line', 'SF:src/a.ts\nDA:0,1\nend_of_record\n'],
    ['negative DA hits', 'SF:src/a.ts\nDA:1,-1\nend_of_record\n'],
    ['malformed DA field count', 'SF:src/a.ts\nDA:1,2,3,4\nend_of_record\n'],
    ['empty DA checksum', 'SF:src/a.ts\nDA:1,1,\nend_of_record\n'],
    ['control char in DA checksum', 'SF:src/a.ts\nDA:1,1,\x07bad\nend_of_record\n'],
    ['malformed BRDA field count', 'SF:src/a.ts\nBRDA:1,0,0\nend_of_record\n'],
    ['invalid BRDA taken', 'SF:src/a.ts\nBRDA:1,0,0,abc\nend_of_record\n'],
    ['invalid BRDA block', 'SF:src/a.ts\nBRDA:1,bad block,0,1\nend_of_record\n'],
    ['malformed FN', 'SF:src/a.ts\nFN:10\nend_of_record\n'],
    ['zero FN line', 'SF:src/a.ts\nFN:0,foo\nend_of_record\n'],
    ['malformed FNDA', 'SF:src/a.ts\nFNDA:bad,foo\nend_of_record\n'],
    ['negative LF summary', 'SF:src/a.ts\nLF:-5\nend_of_record\n'],
  ])('fails closed on %s', (_name, payload) => {
    const repo = makeFakeRepo(['src/a.ts']);
    expect(() => parseAndMergeLcov(payload, new Map(), { root: repo })).toThrow(LcovMergeError);
  });
});

describe('sources of the repository outside src/', () => {
  it('reads and drops the record of an SDK source that a test imported, and still refuses traversal', () => {
    const repo = makeFakeRepo(['src/a.ts', 'packages/filefairy-subtitles/src/index.ts']);
    const merged = new Map();
    const payload =
      'SF:sdk/typescript/src/client.ts\nDA:1,4\nBRDA:1,0,0,-2\nend_of_record\n' +
      'SF:packages/filefairy-subtitles/src/index.ts\nDA:1,2\nend_of_record\n' +
      'SF:src/a.ts\nDA:1,1\nend_of_record\n';
    expect(parseAndMergeLcov(payload, merged, { root: repo })).toBe(3);
    expect([...merged.keys()]).toEqual(['packages/filefairy-subtitles/src/index.ts', 'src/a.ts']);
    expect(() => parseAndMergeLcov('SF:sdk/typescript/src/client.ts\nDA:1,-1\nend_of_record\n', new Map(), { root: repo })).toThrow(LcovMergeError);
    expect(() => parseAndMergeLcov('SF:sdk/../../etc/passwd\nDA:1,1\nend_of_record\n', new Map(), { root: repo })).toThrow(LcovMergeError);
  });
});

describe('negative branch counts from V8 block coverage', () => {
  it('merges a negative BRDA taken count as a branch not taken, and keeps negative line hits refused', () => {
    const repo = makeFakeRepo(['src/a.ts']);
    const merged = new Map();
    parseAndMergeLcov('SF:src/a.ts\nDA:1,1\nBRDA:1,0,0,-3\nBRDA:1,0,1,2\nend_of_record\n', merged, { root: repo });
    const branches = [...merged.values()][0].branches;
    expect([...branches.values()].map((b) => b.taken)).toEqual([0, 2]);
    expect(() => parseAndMergeLcov('SF:src/a.ts\nDA:1,-3\nend_of_record\n', new Map(), { root: repo })).toThrow(LcovMergeError);
    expect(() => parseAndMergeLcov('SF:src/a.ts\nBRDA:1,0,0,-\u00313x\nend_of_record\n', new Map(), { root: repo })).toThrow(LcovMergeError);
  });
});

describe('discoverLcovFiles and mergeLcovFiles bounds', () => {
  it('refuses symlinks, excessive directory depth, and more than MAX_INPUT_FILES inputs', () => {
    const dir = makeTempDir('lcov-discover-');
    const target = path.join(dir, 'real.info');
    writeFileSync(target, 'SF:src/a.ts\nDA:1,1\nend_of_record\n', 'utf8');
    symlinkSync(target, path.join(dir, 'link.info'));
    expect(() => discoverLcovFiles(dir)).toThrow(/refusing symlink/);

    const deepRoot = makeTempDir('lcov-deep-');
    let cur = deepRoot;
    for (let i = 0; i <= MAX_WALK_DEPTH + 1; i += 1) {
      cur = path.join(cur, `d${i}`);
      mkdirSync(cur);
    }
    expect(() => discoverLcovFiles(deepRoot)).toThrow(/nesting exceeds/);

    const crowded = makeTempDir('lcov-crowded-');
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(path.join(crowded, `junk-${i}.txt`), 'x', 'utf8');
    }
    expect(() => discoverLcovFiles(crowded, { maxEntries: 5 })).toThrow(/entry count exceeds 5/);

    const repo = makeFakeRepo(['src/a.ts']);
    const tooMany = Array.from({ length: MAX_INPUT_FILES + 1 }, (_, i) => path.join(dir, `f-${i}.info`));
    expect(() => mergeLcovFiles(tooMany, { root: repo })).toThrow(/exceeds/);
  });

  it('fails closed on missing expected shards, empty files, recordless files, and zero covered lines', () => {
    const repo = makeFakeRepo(['src/a.ts']);
    const dir = makeTempDir('lcov-policy-');
    const covered = path.join(dir, 'covered.info');
    const empty = path.join(dir, 'empty.info');
    const noSf = path.join(dir, 'nosf.info');
    const zeroHits = path.join(dir, 'zero.info');

    writeFileSync(covered, 'TN:\nSF:src/a.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n', 'utf8');
    writeFileSync(empty, '', 'utf8');
    writeFileSync(noSf, 'TN:\n', 'utf8');
    writeFileSync(zeroHits, 'TN:\nSF:src/a.ts\nDA:1,0\nLF:1\nLH:0\nend_of_record\n', 'utf8');

    expect(() => mergeLcovFiles([covered], { expected: 2, root: repo })).toThrow(/expected 2 LCOV shard files, found 1/);
    expect(() => mergeLcovFiles([empty], { root: repo })).toThrow(/empty/);
    expect(() => mergeLcovFiles([noSf], { root: repo })).toThrow(/contains no SF records/);
    expect(() => mergeLcovFiles([zeroHits], { root: repo })).toThrow(/zero covered lines/);
  });
});

describe('ci-merge-lcov CLI', () => {
  it('merges shards from --input-dir and writes lcov.info, coverage-summary.json, and Markdown summary', () => {
    const repo = makeFakeRepo(['src/a.ts', 'src/b.ts']);
    const work = makeTempDir('lcov-cli-');
    const inDir = path.join(work, 'shards');
    mkdirSync(inDir, { recursive: true });
    writeFileSync(path.join(inDir, 'lcov-tests-1.info'), 'TN:\nSF:src/a.ts\nDA:1,2\nDA:2,0\nend_of_record\n', 'utf8');
    writeFileSync(path.join(inDir, 'lcov-tests-2.info'), 'TN:\nSF:src/a.ts\nDA:1,1\nDA:2,3\nend_of_record\nTN:\nSF:src/b.ts\nDA:1,0\nend_of_record\n', 'utf8');

    const outLcov = path.join(work, 'out', 'lcov.info');
    const outJson = path.join(work, 'out', 'coverage-summary.json');
    const outMd = path.join(work, 'out', 'summary.md');

    const ok = spawnSync(
      'node',
      [
        SCRIPT,
        '--root',
        repo,
        '--input-dir',
        inDir,
        '--expected',
        '2',
        '--out',
        outLcov,
        '--summary-json',
        outJson,
        '--summary-md',
        outMd,
      ],
      { encoding: 'utf8' }
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('Merged 2 LCOV shard(s) across 2 source files (1 executed)');
    expect(readFileSync(outLcov, 'utf8')).toContain('SF:src/a.ts\nFNF:0\nFNH:0\nDA:1,3\nDA:2,3\nLF:2\nLH:2\n');
    expect(JSON.parse(readFileSync(outJson, 'utf8'))).toEqual({
      shards: 2,
      files: 2,
      coveredFiles: 1,
      lines: { total: 3, covered: 2, pct: 66.67 },
      functions: { total: 0, covered: 0, pct: 100 },
      branches: { total: 0, covered: 0, pct: 100 },
    });
    expect(readFileSync(outMd, 'utf8')).toContain('### Merged LCOV Coverage');

    const wrongCount = spawnSync('node', [SCRIPT, '--root', repo, '--input-dir', inDir, '--expected', '3', '--out', outLcov], {
      encoding: 'utf8',
    });
    expect(wrongCount.status).toBe(EXIT_POLICY_FAILURE);
    expect(wrongCount.stderr).toContain('expected 3 LCOV shard files, found 2');

    const missingOut = spawnSync('node', [SCRIPT, '--input-dir', inDir], { encoding: 'utf8' });
    expect(missingOut.status).toBe(EXIT_MALFORMED_INPUT);
    expect(missingOut.stderr).toContain('--out');

    const emptySummaryMd = spawnSync(
      'node',
      [SCRIPT, '--root', repo, '--input-dir', inDir, '--out', outLcov, '--summary-md', ''],
      { encoding: 'utf8' }
    );
    expect(emptySummaryMd.status).toBe(EXIT_MALFORMED_INPUT);
    expect(emptySummaryMd.stderr).toContain('--summary-md requires a non-empty value');

    const outIsDir = spawnSync('node', [SCRIPT, '--root', repo, '--input-dir', inDir, '--out', work], {
      encoding: 'utf8',
    });
    expect(outIsDir.status).toBe(EXIT_MALFORMED_INPUT);
    expect(outIsDir.stderr).toContain('output path is a directory');

    const symlinkOut = path.join(work, 'out-link.info');
    symlinkSync(outLcov, symlinkOut);
    const outIsSymlink = spawnSync('node', [SCRIPT, '--root', repo, '--input-dir', inDir, '--out', symlinkOut], {
      encoding: 'utf8',
    });
    expect(outIsSymlink.status).toBe(EXIT_MALFORMED_INPUT);
    expect(outIsSymlink.stderr).toContain('refusing symlink output path');
  });
});
