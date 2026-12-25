import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { FAMILIES } from '../bench/report';
import { skipUnless } from './helpers/strict-skip';

/**
 * Wiring of the reference-parity jobs, read from the YAML, and the two shell steps that decide what they do: the step
 * that maps changed paths to benchmark families (run against real git repositories) and the `verify` gate (run
 * against result sets). The rules are written out here: parity-quality runs on a pull request when a conversion family
 * changed; speed parity is no pull request check and runs nightly on main; nothing about speed is ever cached.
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
  uses?: string;
  needs?: string | string[];
  if?: string;
  'timeout-minutes'?: number;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const ROOT = path.resolve(__dirname, '..');
const read = (...parts: string[]): string => readFileSync(path.join(ROOT, ...parts), 'utf-8');
const ci = parse(read('.github', 'workflows', 'ci.yml')) as Workflow;
const nightly = parse(read('.github', 'workflows', 'nightly.yml')) as Workflow;

const stepNamed = (job: Job, name: string): Step => {
  const found = job.steps.find((step) => step.name === name || step.id === name);
  if (!found) throw new Error(`no step ${name}`);
  return found;
};
const runOf = (job: Job, name: string): string => {
  const run = stepNamed(job, name).run;
  if (!run) throw new Error(`step ${name} has no run`);
  return run;
};

const quality = ci.jobs['parity-quality'];

describe('the trigger', () => {
  it('runs on every push to main; no label event starts the pull request workflow', () => {
    expect(ci.on.push).toEqual({ branches: ['main'] });
    const types = (ci.on.pull_request as { types: string[] }).types;
    expect(types).toEqual(['opened', 'synchronize', 'reopened']);
  });

  it('measures speed in no push or pull request workflow', () => {
    const timing = Object.entries(ci.jobs).flatMap(([name, job]) => (job.steps ?? []).filter((step) => (step.run ?? '').includes('--speed-only')).map((step) => `${name}: ${step.name}`));
    expect(timing).toEqual([]);
    expect(Object.keys(ci.jobs).filter((name) => name.includes('speed'))).toEqual([]);
  });
});

describe('parity-quality', () => {
  it('waits for the change filter and the libvips build, and runs only when a conversion family changed', () => {
    expect(quality.needs).toEqual(['changes', 'sharp-libvips']);
    expect(quality.if).toBe("needs.changes.outputs.bench_changed == 'true'");
  });

  it('measures the quality rows of the changed families on the quick subset, in strict oracle mode', () => {
    expect(quality.env?.ORACLE_STRICT_MODE).toBe('1');
    expect(quality.env?.BENCH_FAMILIES).toBe('${{ needs.changes.outputs.bench_families }}');
    expect(runOf(quality, 'bench')).toContain('npm run bench:quality -- --parity --quality-only --quick --family "$REST_FAMILIES"');
    expect(runOf(quality, 'bench')).not.toContain('--speed-only');
    expect(runOf(quality, 'bench-office')).toContain('npm run bench:quality -- --parity --quality-only --quick --family "$OFFICE_SELECTED"');
    expect(runOf(quality, 'bench-office')).not.toContain('--speed-only');
  });

  it('measures the families that start the office suite on the suite of the worker image, against the office baseline and gap file, and the others as before', () => {
    expect(quality.env?.OFFICE_FAMILIES).toBe('document,data,cad');
    const setup = quality.steps.find((step) => step.uses === './.github/actions/ci-setup');
    // Installed for its own step: the others keep the runner's soffice, so the fingerprint of the reference tools is the nightly run's.
    expect(setup?.with).toEqual({ libreoffice: 'true', 'libreoffice-activate': 'false' });
    const office = runOf(quality, 'bench-office');
    expect(office).toContain('export PATH="/opt/libreoffice26.8/program:$PATH" SOFFICE_PATH=/opt/libreoffice26.8/program/soffice');
    expect(office).toContain('--baseline bench/baseline-office-image.json --gaps bench/parity-gaps-office-image.json');
    expect(office).toContain('--base-gaps ab-base-files/parity-gaps-office-image.json --base-baseline ab-base-files/baseline-office-image.json');
    expect(office).toContain('--out bench-results/office-image');
    expect(office).toContain('set +e');
    expect(office).toContain('exit 0');
    const rest = runOf(quality, 'bench');
    expect(rest).toContain('--out bench-results/runner');
    expect(rest).not.toContain('office-image');
    expect(rest).not.toContain('libreoffice26.8');
    expect(stepNamed(quality, 'bench').if).toBe("steps.split.outputs.rest != ''");
    expect(stepNamed(quality, 'bench-office').if).toBe("steps.split.outputs.office != ''");
    // The split decides before either measures, and the fingerprint is read before the office suite is anywhere on the PATH.
    const order = (id: string): number => quality.steps.findIndex((step) => step.id === id);
    expect(order('split')).toBeLessThan(order('bench'));
    expect(order('split')).toBeLessThan(order('bench-office'));
    expect(order('tools')).toBeLessThan(order('bench-office'));
  });

  it('splits the families of a change into the office ones and the rest', () => {
    const script = runOf(quality, 'split');
    const run = (families: string): { office: string; rest: string } => {
      const output = mkdtempSync(path.join(tmpdir(), 'ci-split-'));
      const outputFile = path.join(output, 'out');
      writeFileSync(outputFile, '');
      try {
        const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', env: { ...process.env, BENCH_FAMILIES: families, OFFICE_FAMILIES: 'document,data,cad', GITHUB_OUTPUT: outputFile } });
        expect(result.status).toBe(0);
        const lines = Object.fromEntries(readFileSync(outputFile, 'utf-8').trim().split('\n').map((line) => line.split('=') as [string, string]));
        return { office: lines.office, rest: lines.rest };
      } finally {
        rmSync(output, { recursive: true, force: true });
      }
    };
    expect(run('image,document,pdf-ops,cad,vector')).toEqual({ office: 'document,cad', rest: 'image,pdf-ops,vector' });
    expect(run('data')).toEqual({ office: 'data', rest: '' });
    expect(run('image,raw')).toEqual({ office: '', rest: 'image,raw' });
    // A family whose name only contains an office family is not one.
    expect(run('document-colour')).toEqual({ office: '', rest: 'document-colour' });
  });

  it('measures with the heap bound the service runs with, so a photograph is encoded on the threads the worker leases', () => {
    expect(quality.env?.MALLOC_ARENA_MAX).toBe('2');
  });

  it('backs the quality entries a change adds or edits with the gap file and the baseline of the commit a push replaces, or of the first parent of the tested merge', () => {
    const base = stepNamed(quality, 'base');
    expect(base.run).toContain("git cat-file -p HEAD | sed -n 's/^parent //p'");
    expect(base.env?.PUSH_BEFORE_SHA).toBe('${{ github.event.before }}');
    expect(base.run).toContain('git show "$parent:bench/parity-gaps.json" > ab-base-files/parity-gaps.json');
    expect(base.run).toContain('git show "$parent:bench/baseline.json" > ab-base-files/baseline.json');
    expect(base.env?.EVENT_BASE_SHA).toBe('${{ github.event.pull_request.base.sha }}');
    expect(base.run).toContain('git show "$parent:bench/parity-gaps-office-image.json" > ab-base-files/parity-gaps-office-image.json');
    expect(base.run).toContain('git show "$parent:bench/baseline-office-image.json" > ab-base-files/baseline-office-image.json');
    expect(runOf(quality, 'bench')).toContain('--base-gaps ab-base-files/parity-gaps.json --base-baseline ab-base-files/baseline.json');
    // Read before the measurement, from git alone: no checkout of the base and no dependency of it.
    expect(quality.steps.findIndex((s) => s.id === 'base')).toBeLessThan(quality.steps.findIndex((s) => s.id === 'bench'));
  });

  it('fails a change to a family without bench rows with the instruction to add them', () => {
    const step = stepNamed(quality, 'Require bench rows for every changed conversion family');
    expect(step.if).toBe("env.BENCH_UNMAPPED != ''");
    expect(step.run).toContain('::error::add reference-compared bench rows for $family');
    expect(step.run).toContain('exit 1');
    expect(quality.env?.BENCH_UNMAPPED).toBe('${{ needs.changes.outputs.bench_unmapped }}');
    // It comes first after the checkout, before any install.
    expect(quality.steps.findIndex((s) => s.name === step.name)).toBeLessThan(quality.steps.findIndex((s) => s.name === 'Install dependencies'));
  });

  it('reads the reference cache without writing it: a pull request cannot save into the cache main uses', () => {
    const uses = quality.steps.map((step) => step.uses ?? '');
    expect(uses).toContain('./.github/actions/bench-ref-cache');
    expect(uses.some((u) => /^actions\/cache(\/save)?@/.test(u))).toBe(false);
    const tools = runOf(quality, 'tools');
    expect(tools).toContain('echo "fingerprint=$(npx --no-install tsx bench/run.ts --print-tool-fingerprint)" >> "$GITHUB_OUTPUT"');
    expect(tools).toContain('echo "office-fingerprint=$(PATH="/opt/libreoffice26.8/program:$PATH" SOFFICE_PATH=/opt/libreoffice26.8/program/soffice npx --no-install tsx bench/run.ts --print-tool-fingerprint)" >> "$GITHUB_OUTPUT"');
    const restore = quality.steps.find((step) => step.uses === './.github/actions/bench-ref-cache');
    expect(restore?.with?.fingerprint).toBe('${{ steps.tools.outputs.fingerprint }}');
    expect(restore?.with?.['office-fingerprint']).toBe('${{ steps.tools.outputs.office-fingerprint }}');
    const action = parse(read('.github', 'actions', 'bench-ref-cache', 'action.yml')) as { runs: { steps: Step[] } };
    expect(action.runs.steps.length).toBeGreaterThan(0);
    for (const step of action.runs.steps) {
      expect(step.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
      expect(step.with?.path).toBe('.bench-cache');
      const key = String(step.with?.key);
      const isOffice = key.includes('-office-');
      const expectedInput = isOffice ? 'inputs.office-fingerprint' : 'inputs.fingerprint';
      expect(key).toContain(expectedInput);
      expect(key).toContain("hashFiles('bench/corpus/manifest.json', 'bench/corpus/remote-manifest.json')");
      expect(String(step.with?.['restore-keys'])).toContain(expectedInput);
      if (isOffice) expect(step.if).toBe("inputs.office-fingerprint != ''");
    }
  });

  it('records the benchmark exit code and lets the policy step decide, so one step owns the verdict', () => {
    const bench = runOf(quality, 'bench');
    expect(bench).toContain('set +e');
    expect(bench).toContain('exit 0');
    const policy = quality.steps.find((step) => step.uses?.startsWith('actions/github-script@'));
    expect(policy?.if).toBeUndefined();
    expect(String(policy?.with?.script)).toContain('applyParityVerdict');
    // One verdict per run the job made, each named by the run that was started; a run that left no file fails the step.
    expect(String(policy?.with?.script)).toContain("bench-results/runner/parity-verdict.json");
    expect(String(policy?.with?.script)).toContain("bench-results/office-image/parity-verdict.json");
    expect(policy?.env).toEqual({ REST_FAMILIES: '${{ steps.split.outputs.rest }}', OFFICE_SELECTED: '${{ steps.split.outputs.office }}' });
  });

  it('only reads the repository: it opens no issue and posts no comment', () => {
    expect(quality.permissions).toEqual({ contents: 'read' });
    expect(ci.permissions).toEqual({ contents: 'read' });
  });
});

describe('what the parity jobs add to the actions in use', () => {
  it('pins every action by a full commit SHA with its version in a comment', () => {
    const text = read('.github', 'workflows', 'ci.yml');
    const added = ['parity-quality'].flatMap((name) => ci.jobs[name].steps.map((step) => step.uses).filter((u): u is string => typeof u === 'string' && !u.startsWith('./')));
    expect(added.length).toBeGreaterThan(3);
    for (const uses of added) {
      expect(uses, uses).toMatch(/^[\w./-]+@[0-9a-f]{40}$/);
      expect(text).toMatch(new RegExp(`uses: ${uses.replace(/[/.]/g, '\\$&')} # v\\d+(\\.\\d+)*`));
    }
  });
});

/** The families whose public samples the cache action restores: the four of phase 1 and the eight of phase 2 of #733. */
const SAMPLE_FAMILIES = ['image', 'video', 'audio', 'compression', 'document', 'pdf-ops', 'ebook', 'font', 'cad', 'raw', 'vector', 'data'];
const OFFICE_FAMILIES = ['document', 'data', 'cad'];
const RUNNER_SAMPLE_FAMILIES = SAMPLE_FAMILIES.filter((family) => !OFFICE_FAMILIES.includes(family));
const RUNNER_FAMILIES = FAMILIES.filter((family) => !OFFICE_FAMILIES.includes(family));

describe('the public benchmark samples in the workflows', () => {
  const action = parse(read('.github', 'actions', 'bench-corpora', 'action.yml')) as { runs: { steps: Step[] } };
  const nightlyQuality = nightly.jobs['bench-parity-quality'];
  const nightlySpeed = nightly.jobs['bench-parity-speed'];

  it('restores one directory per family, from the newest cache of the manifest digest, and marks the restore timestamp', () => {
    const restoreSteps = action.runs.steps.slice(0, SAMPLE_FAMILIES.length);
    const markerStep = action.runs.steps[SAMPLE_FAMILIES.length];
    expect(action.runs.steps).toHaveLength(SAMPLE_FAMILIES.length + 1);
    expect(restoreSteps.map((step) => step.with?.path)).toEqual(SAMPLE_FAMILIES.map((family) => `.bench-corpora/${family}`));
    for (const step of restoreSteps) {
      expect(String(step.with?.key)).toContain("hashFiles('bench/corpus/remote-manifest.json')");
      expect(String(step.with?.['restore-keys'])).toContain("hashFiles('bench/corpus/remote-manifest.json')");
      // A manifest edit changes the digest; the family prefix falls back to the newest older cache (files are content-addressed).
      const restoreKeys = String(step.with?.['restore-keys']).trim().split('\n').map((line) => line.trim());
      expect(restoreKeys).toHaveLength(2);
      const [byDigest, byFamily] = restoreKeys;
      expect(byFamily).toBe(byDigest.replace("${{ hashFiles('bench/corpus/remote-manifest.json') }}", ''));
      // The restore takes the newest match, so every key names the kind of job: the speed jobs save a smaller cache later than the quality jobs,
      // and without the scope their cache shadowed the one that holds the Silesia files.
      expect(byFamily).toMatch(/^bench-corpora-[a-z-]+-\$\{\{ inputs\.scope \}\}-$/);
      expect(String(step.with?.key)).toContain('-${{ inputs.scope }}-');
      expect(step.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
    }
    expect(restoreSteps.map((step) => step.if)).toEqual(SAMPLE_FAMILIES.map((family) => `contains(format(',{0},', inputs.families), ',${family},')`));
    expect(markerStep?.shell).toBe('bash');
    expect(markerStep?.env).toEqual({ SCOPE: '${{ inputs.scope }}' });
    expect(markerStep?.run).toBe('touch "$RUNNER_TEMP/bench-corpora-$SCOPE-restored"');
    expect(markerStep?.run).not.toContain('${{');
  });

  it('saves only families with newer files even when a job fails, and prunes older caches after confirming the new key exists', () => {
    const save = parse(read('.github', 'actions', 'bench-corpora-save', 'action.yml')) as { runs: { steps: Step[] } };
    expect(save.runs.steps).toHaveLength(SAMPLE_FAMILIES.length + 2);
    const writtenStep = save.runs.steps[0];
    const saveSteps = save.runs.steps.slice(1, SAMPLE_FAMILIES.length + 1);
    const pruneStep = save.runs.steps[SAMPLE_FAMILIES.length + 1];

    expect(writtenStep.id).toBe('written');
    expect(writtenStep.if).toBe('always()');
    expect(writtenStep.shell).toBe('bash');
    expect(writtenStep.env).toEqual({ FAMILIES: '${{ inputs.families }}', SCOPE: '${{ inputs.scope }}' });
    expect(writtenStep.run).not.toContain('${{');

    expect(saveSteps.map((step) => step.with?.path)).toEqual(SAMPLE_FAMILIES.map((family) => `.bench-corpora/${family}`));
    const restorePrefix = (family: string): string => String(action.runs.steps.find((step) => step.with?.path === `.bench-corpora/${family}`)?.with?.['restore-keys']).trim().split('\n')[0].trim();
    for (const [index, step] of saveSteps.entries()) {
      const family = SAMPLE_FAMILIES[index];
      const underscored = family.replace(/-/g, '_');
      expect(step.id).toBe(`save_${underscored}`);
      expect(step.uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
      // The restore reads by prefix, so the extra tokens of the save key must come after the family and the manifest digest.
      expect(String(step.with?.key).startsWith(restorePrefix(family))).toBe(true);
      expect(String(step.with?.key)).toMatch(/-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}-\$\{\{ github\.job \}\}$/);
      expect(step.if).toBe(`always() && steps.written.outputs.${underscored} == 'true'`);
    }

    expect(pruneStep.name).toBe('Delete older sample caches for updated families');
    expect(pruneStep.if).toBe('always()');
    expect(pruneStep.shell).toBe('bash');
    expect(pruneStep.run).not.toContain('${{');
    expect(pruneStep.env).toMatchObject({
      GH_TOKEN: '${{ github.token }}',
      SCOPE: '${{ inputs.scope }}',
      MANIFEST_HASH: "${{ hashFiles('bench/corpus/remote-manifest.json') }}",
      JOB_ID: '${{ github.job }}',
    });
    for (const family of SAMPLE_FAMILIES) {
      const underscored = family.replace(/-/g, '_');
      expect(pruneStep.env?.[`SAVE_${underscored.toUpperCase()}`]).toBe(`\${{ steps.save_${underscored}.outcome }}`);
    }

    for (const [job, families] of [
      [nightly.jobs['bench-parity-quality'], '${{ matrix.families }}'],
      [nightly.jobs['bench-parity-speed'], RUNNER_SAMPLE_FAMILIES.join(',')],
      [nightly.jobs['bench-parity-office-image'], '${{ env.OFFICE_IMAGE_FAMILIES }}'],
    ] as const) {
      expect(job.permissions?.actions).toBe('write');
      const saved = job.steps.find((step) => step.uses === './.github/actions/bench-corpora-save');
      expect(saved?.if).toBe('always()');
      expect(saved?.with?.families).toBe(families);
      expect(job.steps.indexOf(saved as Step)).toBeGreaterThan(job.steps.findIndex((step) => step.uses === './.github/actions/bench-corpora'));
    }
  });

  describe('bench-corpora-save shell scripts', () => {
    const saveAction = parse(read('.github', 'actions', 'bench-corpora-save', 'action.yml')) as { runs: { steps: Step[] } };
    const writtenScript = saveAction.runs.steps[0].run ?? '';
    const pruneScript = saveAction.runs.steps[saveAction.runs.steps.length - 1].run ?? '';
    const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
    const jq = spawnSync('jq', ['--version'], { encoding: 'utf-8' });
    const dirs: string[] = [];
    afterAll(() => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });

    const NOW = Date.now() / 1000;

    function runWritten(
      families: string,
      filesByFamily: Record<string, Record<string, { content: string; ageSeconds: number }>>,
      { marker = true, scope = 'parity-quality' }: { marker?: boolean; scope?: string } = {}
    ): { output: string; stdout: string; remaining: Record<string, string[]> } {
      const work = mkdtempSync(path.join(tmpdir(), 'bench-corpora-written-'));
      const runnerTemp = path.join(work, 'runner-temp');
      mkdirSync(runnerTemp, { recursive: true });
      dirs.push(work);
      for (const [family, files] of Object.entries(filesByFamily)) {
        const dir = path.join(work, '.bench-corpora', family);
        mkdirSync(dir, { recursive: true });
        for (const [rel, { content, ageSeconds }] of Object.entries(files)) {
          const full = path.join(dir, rel);
          mkdirSync(path.dirname(full), { recursive: true });
          writeFileSync(full, content);
          utimesSync(full, NOW - ageSeconds, NOW - ageSeconds);
        }
      }
      if (marker) {
        const markerPath = path.join(runnerTemp, `bench-corpora-${scope}-restored`);
        writeFileSync(markerPath, '');
        utimesSync(markerPath, NOW - 100, NOW - 100);
      }
      const output = path.join(work, 'github-output');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', writtenScript], {
        cwd: work,
        encoding: 'utf-8',
        env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: output, FAMILIES: families, SCOPE: scope } as unknown as NodeJS.ProcessEnv,
      });
      expect(result.status, result.stderr).toBe(0);
      const remaining: Record<string, string[]> = {};
      for (const family of Object.keys(filesByFamily)) {
        const dir = path.join(work, '.bench-corpora', family);
        remaining[family] = (readdirSync(dir, { recursive: true }) as string[]).sort();
      }
      return { output: readFileSync(output, 'utf-8'), stdout: result.stdout, remaining };
    }

    it.skipIf(skipUnless('bash', bash.status === 0))('marks only families with newer files, maps pdf-ops to pdf_ops, and deletes *.part files', () => {
      const res = runWritten('image,pdf-ops,audio,missing-dir', {
        image: { 'old.jpg': { content: 'old', ageSeconds: 500 }, 'partial.jpg.part': { content: 'half', ageSeconds: 2 } },
        'pdf-ops': { 'sample.pdf': { content: 'new', ageSeconds: 5 }, 'nested/tmp.part': { content: 'half', ageSeconds: 1 } },
        audio: { 'clip.wav': { content: 'old', ageSeconds: 300 } },
      });
      expect(res.output).toBe('pdf_ops=true\n');
      expect(res.remaining.image).toEqual(['old.jpg']);
      expect(res.remaining['pdf-ops']).toEqual(['nested', 'sample.pdf']);
    });

    it.skipIf(skipUnless('bash', bash.status === 0))('fails closed with a warning and emits no outputs when the restore marker is missing', () => {
      const res = runWritten('image,pdf-ops', {
        image: { 'new.jpg': { content: 'new', ageSeconds: 5 } },
        'pdf-ops': { 'new.pdf': { content: 'new', ageSeconds: 5 } },
      }, { marker: false });
      expect(res.output).toBe('');
      expect(res.stdout).toContain('::warning::');
    });

    it.skipIf(skipUnless('bash', bash.status === 0))('exits cleanly with no outputs when FAMILIES is empty', () => {
      const res = runWritten('', {
        image: { 'new.jpg': { content: 'new', ageSeconds: 5 } },
      });
      expect(res.output).toBe('');
    });

    function runPrune(
      saveOutcomes: Record<string, string>,
      cachesByPrefix: Record<string, Array<{ id: number; key: string }>>,
      options: { failDeleteIds?: number[]; failListPrefixes?: string[]; rawResponsesByPrefix?: Record<string, string> } = {}
    ): { status: number; stdout: string; listed: string[]; deleted: string[] } {
      const work = mkdtempSync(path.join(tmpdir(), 'bench-corpora-prune-'));
      const binDir = path.join(work, 'bin');
      mkdirSync(binDir, { recursive: true });
      dirs.push(work);
      const logFile = path.join(work, 'gh.log');
      const stateFile = path.join(work, 'state.json');
      writeFileSync(
        stateFile,
        JSON.stringify({
          cachesByPrefix,
          failDeleteIds: options.failDeleteIds ?? [],
          failListPrefixes: options.failListPrefixes ?? [],
          rawResponsesByPrefix: options.rawResponsesByPrefix ?? {},
        })
      );
      const ghBin = path.join(binDir, 'gh');
      writeFileSync(
        ghBin,
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
  const id = Number(args[3].split('/').pop());
  if (state.failDeleteIds.includes(id)) process.exit(1);
  process.exit(0);
}
if (args[0] === 'api') {
  const url = new URL('https://api.github.com/' + args[1]);
  const prefix = url.searchParams.get('key') || '';
  if (state.failListPrefixes.includes(prefix)) process.exit(1);
  if (Object.hasOwn(state.rawResponsesByPrefix, prefix)) {
    process.stdout.write(state.rawResponsesByPrefix[prefix]);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ actions_caches: state.cachesByPrefix[prefix] || [] }));
  process.exit(0);
}
process.exit(2);
`
      );
      chmodSync(ghBin, 0o755);

      const result = spawnSync('bash', ['-c', pruneScript], {
        cwd: work,
        encoding: 'utf-8',
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          GH_TOKEN: 'stub-token',
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_RUN_ID: '200',
          GITHUB_RUN_ATTEMPT: '1',
          SCOPE: 'parity-quality',
          MANIFEST_HASH: 'deadbeef',
          JOB_ID: 'bench-parity-quality',
          ...saveOutcomes,
        } as unknown as NodeJS.ProcessEnv,
      });
      const lines = (readFileSync(logFile, { encoding: 'utf-8', flag: 'a+' }).trim().split('\n').filter(Boolean)).map((l) => JSON.parse(l) as string[]);
      const listed = lines.filter((a) => a[0] === 'api' && a[1] !== '-X').map((a) => a[1]);
      const deleted = lines.filter((a) => a[0] === 'api' && a[1] === '-X' && a[2] === 'DELETE').map((a) => a[3]);
      return { status: result.status ?? -1, stdout: result.stdout, listed, deleted };
    }

    it.skipIf(skipUnless('bash and jq', bash.status === 0 && jq.status === 0))('deletes older caches only for succeeded saves after verifying the new key is listed', () => {
      const keepPdfOps = 'bench-corpora-pdf-ops-parity-quality-deadbeef-200-1-bench-parity-quality';
      const prefixPdfOps = 'bench-corpora-pdf-ops-parity-quality-';
      const res = runPrune(
        { SAVE_PDF_OPS: 'success', SAVE_IMAGE: 'skipped', SAVE_AUDIO: 'failure' },
        {
          [prefixPdfOps]: [
            { id: 101, key: 'bench-corpora-pdf-ops-parity-quality-oldhash-190-1-bench-parity-quality' },
            { id: 102, key: keepPdfOps },
            { id: 103, key: 'bench-corpora-pdf-ops-parity-quality-deadbeef-199-1-bench-parity-quality' },
          ],
        }
      );
      expect(res.status).toBe(0);
      expect(res.listed).toEqual([`repos/owner/repo/actions/caches?key=${prefixPdfOps}&ref=refs/heads/main&per_page=100`]);
      expect(res.deleted).toEqual(['repos/owner/repo/actions/caches/101', 'repos/owner/repo/actions/caches/103']);
    });

    it.skipIf(skipUnless('bash and jq', bash.status === 0 && jq.status === 0))('fails closed and deletes nothing when the newly saved key is absent from the cache listing', () => {
      const prefixImage = 'bench-corpora-image-parity-quality-';
      const res = runPrune(
        { SAVE_IMAGE: 'success' },
        {
          [prefixImage]: [
            { id: 201, key: 'bench-corpora-image-parity-quality-deadbeef-199-1-bench-parity-quality' },
          ],
        }
      );
      expect(res.status).toBe(0);
      expect(res.deleted).toEqual([]);
      expect(res.stdout).toContain('::warning::skipping cache cleanup for image');
    });

    it.skipIf(skipUnless('bash and jq', bash.status === 0 && jq.status === 0))('warns without failing the job when an individual delete or list call fails', () => {
      const keepImage = 'bench-corpora-image-parity-quality-deadbeef-200-1-bench-parity-quality';
      const prefixImage = 'bench-corpora-image-parity-quality-';
      const prefixAudio = 'bench-corpora-audio-parity-quality-';
      const res = runPrune(
        { SAVE_IMAGE: 'success', SAVE_AUDIO: 'success' },
        {
          [prefixImage]: [
            { id: 301, key: 'bench-corpora-image-parity-quality-deadbeef-198-1-bench-parity-quality' },
            { id: 302, key: keepImage },
            { id: 303, key: 'bench-corpora-image-parity-quality-deadbeef-199-1-bench-parity-quality' },
          ],
        },
        { failDeleteIds: [301], failListPrefixes: [prefixAudio] }
      );
      expect(res.status).toBe(0);
      expect(res.deleted).toEqual(['repos/owner/repo/actions/caches/301', 'repos/owner/repo/actions/caches/303']);
      expect(res.stdout).toContain('::warning::could not delete cache 301');
      expect(res.stdout).toContain('::warning::could not list sample caches for audio');
    });

    it.skipIf(skipUnless('bash and jq', bash.status === 0 && jq.status === 0))('handles keep-only responses and malformed API payloads without deleting caches', () => {
      const keepVideo = 'bench-corpora-video-parity-quality-deadbeef-200-1-bench-parity-quality';
      const prefixVideo = 'bench-corpora-video-parity-quality-';
      const prefixRaw = 'bench-corpora-raw-parity-quality-';
      const res = runPrune(
        { SAVE_VIDEO: 'success', SAVE_RAW: 'success' },
        {
          [prefixVideo]: [{ id: 401, key: keepVideo }],
        },
        { rawResponsesByPrefix: { [prefixRaw]: '{malformed-json' } }
      );
      expect(res.status).toBe(0);
      expect(res.deleted).toEqual([]);
      expect(res.stdout).toContain('::warning::skipping cache cleanup for raw');
    });
  });

  it('names the kind of job in every restore and save, and a job restores the scope it saves', () => {
    const scopeOf = (job: { steps: Step[] }, uses: string): unknown => job.steps.find((step) => step.uses === uses)?.with?.scope;
    for (const [job, scope] of [
      [quality, 'parity-quality'],
      [nightlyQuality, 'parity-quality'],
      [nightlySpeed, 'parity-speed'],
      [nightly.jobs['bench-parity-office-image'], 'office-image'],
    ] as const) {
      expect(scopeOf(job, './.github/actions/bench-corpora'), scope).toBe(scope);
      if (job !== quality) expect(scopeOf(job, './.github/actions/bench-corpora-save'), scope).toBe(scope);
    }
    for (const file of ['bench-corpora', 'bench-corpora-save']) {
      const inputs = (parse(read('.github', 'actions', file, 'action.yml')) as { inputs: Record<string, { required?: boolean }> }).inputs;
      expect(inputs.scope?.required).toBe(true);
    }
  });

  it('is restored before the quick quality run, for the families of the change', () => {
    const restore = quality.steps.find((step) => step.uses === './.github/actions/bench-corpora');
    expect(restore?.with?.families).toBe('${{ env.BENCH_FAMILIES }}');
    expect(quality.steps.indexOf(restore as Step)).toBeLessThan(quality.steps.indexOf(stepNamed(quality, 'bench')));
  });

  it('is left out of the speed comparison with another commit, which times the generated corpus only', () => {
    const ab = nightly.jobs['bench-ab-speed'];
    expect(stepNamed(ab, 'Measure the speed rows against that commit').env?.BENCH_CORPUS_TIER).toBe('pr');
  });

  it('is restored by the nightly parity jobs, which stay in the full tier, while the plain baseline run keeps to the generated corpus', () => {
    for (const [job, families] of [
      [nightlyQuality, '${{ matrix.families }}'],
      [nightlySpeed, RUNNER_SAMPLE_FAMILIES.join(',')],
    ] as const) {
      const restore = job.steps.find((step) => step.uses === './.github/actions/bench-corpora');
      expect(restore?.with?.families).toBe(families);
      expect(job.env?.BENCH_CORPUS_TIER).toBeUndefined();
    }
    const plain = nightly.jobs.bench;
    expect(plain.steps.some((step) => step.uses === './.github/actions/bench-corpora')).toBe(false);
    const plainStep = stepNamed(plain, 'Run the quality benchmark');
    expect(plainStep.env?.BENCH_CORPUS_TIER).toBe('pr');
    expect(plainStep.env?.RUNNER_FAMILIES).toBe(RUNNER_FAMILIES.join(','));
    expect(plainStep.env?.OFFICE_FAMILIES).toBe(OFFICE_FAMILIES.join(','));
    expect(plainStep.run).toContain('npm run bench:quality -- --family "$RUNNER_FAMILIES" --out bench-results/runner');
    expect(plainStep.run).toContain('PATH="/opt/libreoffice26.8/program:$PATH" SOFFICE_PATH=/opt/libreoffice26.8/program/soffice');
    expect(plainStep.run).toContain('--family "$OFFICE_FAMILIES" --baseline bench/baseline-office-image.json --out bench-results/office-image');
    expect(plain['timeout-minutes']).toBe(45);
  });
});

describe('verify', () => {
  it('waits for the quality job and runs whatever its result, and reads no label', () => {
    expect([...(ci.jobs.verify.needs as string[])]).toContain('parity-quality');
    expect(ci.jobs.verify.if).toBe('always()');
    const env = stepNamed(ci.jobs.verify, 'Require every job to pass, or to be skipped for a documentation-only change').env;
    expect(env?.BENCH_CHANGED).toBe('${{ needs.changes.outputs.bench_changed }}');
    expect(env?.PARITY_QUALITY_RESULT).toBe('${{ needs.parity-quality.result }}');
    expect(JSON.stringify(ci.jobs.verify)).not.toContain('labels');
  });
});

describe('the verify gate with the quality job', () => {
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
  const script = runOf(ci.jobs.verify, 'Require every job to pass, or to be skipped for a documentation-only change');

  interface Situation {
    event?: string;
    code?: string;
    sdkChanged?: string;
    featurePackagesChanged?: string;
    packageTarballs?: string;
    packageRuntimeMatrix?: string;
    benchChanged: string;
    quality: string;
    changes?: string;
  }
  function gate(situation: Situation): number {
    const code = situation.code ?? 'true';
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        EVENT_NAME: situation.event ?? 'pull_request',
        CODE_CHANGED: code,
        TEST_SCOPE: code === 'false' ? 'none' : 'full',
        CONFORMANCE_RUN: code,
        INTEGRATION_RUN: code,
        COVERAGE_RUN: code,
        SDK_CHANGED: situation.sdkChanged ?? 'false',
        FEATURE_PACKAGES_CHANGED: situation.featurePackagesChanged ?? 'false',
        BENCH_CHANGED: situation.benchChanged,
        CHANGES_RESULT: situation.changes ?? 'success',
        WORKFLOW_LINT_RESULT: 'success',
        PIN_DIGEST_RESULT: 'success',
        SHARP_LIBVIPS_RESULT: 'success',
        CHECKS_RESULT: code === 'false' ? 'skipped' : 'success',
        PACKAGE_TARBALLS_RESULT: situation.packageTarballs ?? 'skipped',
        PACKAGE_RUNTIME_MATRIX_RESULT: situation.packageRuntimeMatrix ?? 'skipped',
        TESTS_RESULT: code === 'false' ? 'skipped' : 'success',
        CONFORMANCE_RESULT: code === 'false' ? 'skipped' : 'success',
        INTEGRATION_RESULT: code === 'false' ? 'skipped' : 'success',
        COVERAGE_RESULT: code === 'false' ? 'skipped' : 'success',
        CONTAINER_RESULT: 'success',
        PARITY_QUALITY_RESULT: situation.quality,
      },
    });
    return result.status ?? -1;
  }
  const only = it.skipIf(skipUnless('bash', bash.status === 0));

  only('passes a change that touches no conversion family, with quality skipped', () => {
    expect(gate({ benchChanged: 'false', quality: 'skipped' })).toBe(0);
    expect(gate({ code: 'false', benchChanged: 'false', quality: 'skipped' })).toBe(0);
  });

  only('passes a conversion change once quality parity succeeded', () => {
    expect(gate({ benchChanged: 'true', quality: 'success' })).toBe(0);
  });

  only('fails a conversion change whose quality job failed, was cancelled, or was skipped', () => {
    for (const result of ['failure', 'cancelled', 'skipped']) expect(gate({ benchChanged: 'true', quality: result }), result).toBe(1);
  });

  only('fails when parity quality ran although no conversion family changed', () => {
    expect(gate({ benchChanged: 'false', quality: 'success' })).toBe(1);
  });

  only('judges a push to main the same way: parity quality is expected when a conversion family changed', () => {
    expect(gate({ event: 'push', benchChanged: 'false', quality: 'skipped' })).toBe(0);
    expect(gate({ event: 'push', benchChanged: 'true', quality: 'success' })).toBe(0);
    expect(gate({ event: 'push', benchChanged: 'true', quality: 'skipped' })).toBe(1);
  });

  only('fails when the change filter itself failed', () => {
    expect(gate({ changes: 'failure', benchChanged: '', quality: 'skipped' })).toBe(1);
  });

  only('requires package tarballs and runtime matrix to succeed when SDK or feature packages changed', () => {
    for (const flags of [
      { sdkChanged: 'true', featurePackagesChanged: 'false' },
      { sdkChanged: 'false', featurePackagesChanged: 'true' },
      { sdkChanged: 'true', featurePackagesChanged: 'true' },
    ]) {
      expect(gate({ ...flags, packageTarballs: 'success', packageRuntimeMatrix: 'success', benchChanged: 'false', quality: 'skipped' })).toBe(0);
      for (const bad of ['failure', 'cancelled', 'skipped']) {
        expect(gate({ ...flags, packageTarballs: bad, packageRuntimeMatrix: 'success', benchChanged: 'false', quality: 'skipped' }), `tarballs=${bad}`).toBe(1);
        expect(gate({ ...flags, packageTarballs: 'success', packageRuntimeMatrix: bad, benchChanged: 'false', quality: 'skipped' }), `matrix=${bad}`).toBe(1);
      }
    }
    expect(gate({ sdkChanged: 'false', featurePackagesChanged: 'false', packageTarballs: 'success', packageRuntimeMatrix: 'skipped', benchChanged: 'false', quality: 'skipped' })).toBe(1);
    expect(gate({ sdkChanged: 'false', featurePackagesChanged: 'false', packageTarballs: 'skipped', packageRuntimeMatrix: 'success', benchChanged: 'false', quality: 'skipped' })).toBe(1);
  });
});

describe('the step that maps changed paths to families', () => {
  const git = spawnSync('git', ['--version'], { encoding: 'utf-8' });
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf-8' });
  const node = spawnSync('node', ['--version'], { encoding: 'utf-8' });
  const available = git.status === 0 && bash.status === 0 && node.status === 0;
  const script = runOf(ci.jobs.changes, 'families');
  const stepEnv = stepNamed(ci.jobs.changes, 'families').env ?? {};
  const temps: string[] = [];
  afterAll(() => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  function sh(command: string, args: string[], cwd: string, env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(command, args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', ...env } });
    return { status: result.status ?? -1, stdout: result.stdout.trim(), stderr: result.stderr };
  }

  /**
   * A pull request that adds `files` to a base commit that already holds the mapper; returns the step's outputs. With
   * `laterMain`, main gets a commit of those files after the pull request was cut, and the event names that commit as the
   * base: the merge under test was still made with the older one.
   */
  function outputs(files: string[], options: { event?: string; baseSha?: string | null; laterMain?: string[]; unmappedFamily?: string } = {}): { status: number; outputs: Record<string, string> } {
    const origin = mkdtempSync(path.join(tmpdir(), 'ci-families-origin-'));
    const checkout = mkdtempSync(path.join(tmpdir(), 'ci-families-checkout-'));
    temps.push(origin, checkout);
    const identity = ['-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid'];
    sh('git', ['init', '-q', '-b', 'main'], origin);
    sh('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], origin);
    mkdirSync(path.join(origin, 'scripts'), { recursive: true });
    mkdirSync(path.join(origin, 'bench'), { recursive: true });
    cpSync(path.join(ROOT, 'scripts', 'ci-parity-families.mjs'), path.join(origin, 'scripts', 'ci-parity-families.mjs'));
    cpSync(path.join(ROOT, 'bench', 'family-map.json'), path.join(origin, 'bench', 'family-map.json'));
    if (options.unmappedFamily) {
      const mapPath = path.join(origin, 'bench', 'family-map.json');
      const mapJson = JSON.parse(readFileSync(mapPath, 'utf-8')) as { families: Record<string, { bench: string | null }> };
      mapJson.families[options.unmappedFamily] = { bench: null };
      writeFileSync(mapPath, `${JSON.stringify(mapJson, null, 2)}\n`);
    }
    writeFileSync(path.join(origin, 'README.md'), 'base\n');
    sh('git', ['add', '.'], origin);
    sh('git', [...identity, 'commit', '-q', '-m', 'base'], origin);
    const baseSha = sh('git', ['rev-parse', 'HEAD'], origin).stdout;
    sh('git', ['clone', '-q', origin, checkout], origin);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
      writeFileSync(path.join(checkout, file), `${file}\n`);
    }
    if (files.length > 0) {
      sh('git', ['add', '.'], checkout);
      sh('git', [...identity, 'commit', '-q', '-m', 'change'], checkout);
    }
    const output = path.join(checkout, 'github-output.txt');
    writeFileSync(output, '');
    let eventBase = baseSha;
    if (options.laterMain) {
      for (const file of options.laterMain) {
        mkdirSync(path.dirname(path.join(origin, file)), { recursive: true });
        writeFileSync(path.join(origin, file), `${file}\n`);
      }
      sh('git', ['add', '.'], origin);
      sh('git', [...identity, 'commit', '-q', '-m', 'later main'], origin);
      eventBase = sh('git', ['rev-parse', 'HEAD'], origin).stdout;
    }
    const base = options.baseSha === undefined ? eventBase : (options.baseSha ?? '');
    const result = sh('bash', ['-eo', 'pipefail', '-c', script], checkout, { ...stepEnv, EVENT_NAME: options.event ?? 'pull_request', PR_BASE_SHA: base, PUSH_BEFORE_SHA: base, GITHUB_OUTPUT: output });
    const parsed = Object.fromEntries(
      readFileSync(output, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    );
    return { status: result.status, outputs: parsed };
  }
  const only = it.skipIf(skipUnless('git, bash and node', available));

  only('measures the family of a changed conversion file, and nothing for a change outside the conversion code', () => {
    expect(outputs(['src/lib/conversions/zstd-encoder.ts']).outputs).toEqual({ families: 'compression', unmapped: '', changed: 'true' });
    expect(outputs(['src/lib/conversions/openexr-decode.ts']).outputs).toEqual({ families: 'hdr-image', unmapped: '', changed: 'true' });
    expect(outputs(['src/lib/conversions/image.ts', 'src/lib/conversions/media-encoder.ts']).outputs).toEqual({ families: 'image,video,raw,vectorize', unmapped: '', changed: 'true' });
    expect(outputs(['src/app/page.tsx', 'docs/guide.md', 'tests/a.test.ts']).outputs).toEqual({ families: '', unmapped: '', changed: 'false' });
  });

  only('reports a changed family with no bench rows, so the parity jobs can fail it', () => {
    expect(outputs(['src/lib/conversions/openexr-decode.ts'], { unmappedFamily: 'hdr-image' }).outputs).toEqual({ families: '', unmapped: 'hdr-image', changed: 'true' });
    expect(outputs(['src/lib/conversions/openexr-decode.ts', 'src/lib/conversions/ocr.ts'], { unmappedFamily: 'hdr-image' }).outputs).toEqual({ families: 'ocr', unmapped: 'hdr-image', changed: 'true' });
  });

  only('measures every family when the dispatcher changes', () => {
    expect(outputs(['src/lib/conversions/dispatch.ts']).outputs.families).toBe('image,video,audio,ocr,document,compression,pdf-ops,data,ebook,font,cad,raw,vector,vectorize,hdr-image');
  });

  only('fails the job on a conversion file that no rule classifies', () => {
    expect(outputs(['src/lib/conversions/brand-new-engine.ts']).status).not.toBe(0);
  });

  only('compares with the first parent of the tested merge, not with a later main the event names', () => {
    expect(outputs(['src/lib/conversions/zstd-encoder.ts'], { laterMain: ['src/lib/conversions/dispatch.ts'] }).outputs).toEqual({ families: 'compression', unmapped: '', changed: 'true' });
  });

  only('compares a push with the commit it replaces', () => {
    expect(outputs(['src/lib/conversions/zstd-encoder.ts'], { event: 'push' }).outputs).toEqual({ families: 'compression', unmapped: '', changed: 'true' });
    expect(outputs(['docs/guide.md'], { event: 'push' }).outputs).toEqual({ families: '', unmapped: '', changed: 'false' });
  });

  only('fails open without a comparable base commit: a pull request with no base, and a push with no or an all-zero before', () => {
    const everything = { families: 'image,video,audio,ocr,document,compression,pdf-ops,data,ebook,font,cad,raw,vector,vectorize,hdr-image', unmapped: '', changed: 'true' };
    expect(outputs([], { baseSha: null }).outputs).toEqual(everything);
    expect(outputs([], { event: 'push', baseSha: null }).outputs).toEqual(everything);
    expect(outputs([], { event: 'push', baseSha: '0'.repeat(40) }).outputs).toEqual(everything);
  });

  it('is exposed as outputs of the changes job', () => {
    expect(ci.jobs.changes.outputs).toMatchObject({
      bench_families: '${{ steps.families.outputs.families }}',
      bench_unmapped: '${{ steps.families.outputs.unmapped }}',
      bench_changed: '${{ steps.families.outputs.changed }}',
    });
  });
});

describe('the PDF text worker bundle in the nightly speed jobs', () => {
  it('is built before the speed rows are timed, for the commit under test and for the commit to compare with', () => {
    const jobs: Array<[string, string]> = [
      ['bench-parity-speed', 'Run the speed parity benchmark'],
      ['bench-ab-speed', 'Measure the speed rows against that commit'],
    ];
    for (const [name, measure] of jobs) {
      const job = nightly.jobs[name];
      const build = job.steps.findIndex((step) => step.run === 'npm run build:pdf-text-worker');
      expect(build, name).toBeGreaterThan(job.steps.findIndex((step) => step.run === 'npm ci --ignore-scripts'));
      expect(build, name).toBeLessThan(job.steps.findIndex((step) => step.name === measure));
    }
    const compare = nightly.jobs['bench-ab-speed'];
    const base = compare.steps.findIndex((step) => (step.run ?? '').includes('(cd ab-base && npm run build:pdf-text-worker)'));
    expect(base).toBeGreaterThan(compare.steps.findIndex((step) => step.name === 'Check out the commit to compare with'));
    expect(base).toBeLessThan(compare.steps.findIndex((step) => step.name === 'Measure the speed rows against that commit'));
  });
});

describe('the nightly run', () => {
  const quality = nightly.jobs['bench-parity-quality'];
  const speedJob = nightly.jobs['bench-parity-speed'];

  it('runs the full parity benchmark in strict mode: quality covers every family and speed covers the non-office families (office speed runs in bench-parity-office-image)', () => {
    const q = stepNamed(quality, 'Run the quality parity benchmark');
    const s = stepNamed(speedJob, 'Run the speed parity benchmark');
    // The quality half is sharded by family group (below); the shards together measure every family.
    expect(q.run).toContain('npm run bench:quality -- --parity --quality-only --family "$BENCH_FAMILIES" "${extra[@]}"');
    expect(q.run).toContain('--baseline bench/baseline-office-image.json --gaps bench/parity-gaps-office-image.json');
    expect(q.env?.BENCH_FAMILIES).toBe('${{ matrix.families }}');
    expect(q.env?.USE_OFFICE_BASELINE).toBe('${{ matrix.libreoffice }}');
    expect(s.run).toBe('npm run bench:quality -- --parity --speed-only --family "$BENCH_FAMILIES"');
    expect(s.env?.BENCH_FAMILIES).toBe(RUNNER_FAMILIES.join(','));
    for (const step of [q, s]) {
      expect(step.env?.ORACLE_STRICT_MODE).toBe('1');
      expect(step.run).not.toContain('--quick');
    }
  });

  it('measures quality with the heap bound the service runs with, as the speed jobs do', () => {
    expect(stepNamed(quality, 'Run the quality parity benchmark').env?.MALLOC_ARENA_MAX).toBe('2');
  });

  describe('the quality half, sharded by family group', () => {
    const matrix = (quality as unknown as { strategy: { 'fail-fast': boolean; matrix: { include: Array<{ group: string; families: string; libreoffice: string }> } } }).strategy;
    const groups = matrix.matrix.include;

    it('keeps the job name the report job and the artifacts are keyed by, with one shard per group', () => {
      expect(matrix['fail-fast']).toBe(false);
      expect((quality as unknown as { name: string }).name).toBe('bench-parity-quality (${{ matrix.group }})');
      expect(new Set(groups.map((entry) => entry.group)).size).toBe(groups.length);
      expect(quality['timeout-minutes']).toBeLessThanOrEqual(60);
    });

    it('measures every benchmark family in exactly one shard, with document, data and cad on LibreOffice 26.8', () => {
      const measured = groups.flatMap((entry) => entry.families.split(','));
      expect([...measured].sort()).toEqual([...FAMILIES].sort());
      const officeGroups = groups.filter((entry) => entry.libreoffice === 'true');
      expect(officeGroups).toEqual([{ group: 'office', families: 'document,data,cad', libreoffice: 'true' }]);
      const setup = quality.steps.find((step) => step.uses === './.github/actions/ci-setup');
      expect(setup?.with).toEqual({ libreoffice: '${{ matrix.libreoffice }}' });
    });

    it('puts no more than one of the heavy families in a shard', () => {
      for (const entry of groups) {
        const heavy = entry.families.split(',').filter((family) => ['image', 'video', 'raw', 'document', 'compression'].includes(family));
        expect(heavy.length, entry.group).toBeLessThanOrEqual(1);
      }
    });

    it('uploads the report of each shard under a name of its own, since an artifact name can be used once per run', () => {
      const upload = quality.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
      expect(upload?.with?.name).toBe('bench-quality-results-${{ matrix.group }}');
      expect(upload?.if).toBe('always()');
    });

    it('saves the reference measurements of a shard under the key of its group, and the pull request job restores every group', () => {
      const save = quality.steps.find((step) => step.uses?.startsWith('actions/cache/save@'));
      expect(String(save?.with?.key)).toContain('-${{ matrix.group }}-');
      const action = parse(read('.github', 'actions', 'bench-ref-cache', 'action.yml')) as { runs: { steps: Step[] } };
      const [newest, ...perGroup] = action.runs.steps;
      expect(String(newest.with?.['restore-keys'])).toMatch(/inputs\.fingerprint \}\}-\s*$/);
      const restored = perGroup.map((step) => /inputs\.(?:office-)?fingerprint \}\}-([a-z-]+)-\$\{\{ hashFiles/.exec(String(step.with?.key))?.[1]);
      expect(restored).toEqual(groups.map((entry) => entry.group));
      for (const entry of groups) {
        const step = perGroup[groups.indexOf(entry)];
        const inputName = entry.libreoffice === 'true' ? 'inputs.office-fingerprint' : 'inputs.fingerprint';
        expect(String(step.with?.['restore-keys'])).toContain(`${inputName} }}-${entry.group}-`);
      }
    });
  });

  it('can measure the speed rows against another commit in the same pairs, by hand, one shard per family', () => {
    const inputs = (nightly.on as { workflow_dispatch?: { inputs?: Record<string, { default?: string }> } }).workflow_dispatch?.inputs;
    expect(Object.keys(inputs ?? {})).toEqual(['ab_base_ref', 'ab_repeats']);
    expect(inputs?.ab_base_ref?.default).toBe('');
    expect(speedJob.if).toBe("inputs.ab_base_ref == ''");
    const ab = nightly.jobs['bench-ab-speed'];
    expect(ab.if).toBe("inputs.ab_base_ref != ''");
    expect((ab as unknown as { strategy: { matrix: { family: string[] } } }).strategy.matrix.family).toEqual(['image', 'video', 'audio', 'ocr', 'document', 'compression', 'pdf-ops', 'data', 'ebook', 'font', 'cad', 'raw', 'vector', 'vectorize', 'hdr-image']);
    const abSetup = ab.steps.find((step) => step.uses === './.github/actions/ci-setup');
    expect(abSetup?.with?.libreoffice).toBe("${{ (matrix.family == 'document' || matrix.family == 'data' || matrix.family == 'cad') && 'true' || 'false' }}");
    expect(stepNamed(ab, 'Check out the commit to compare with').run).toContain('bash scripts/ab-base-dependencies.sh false');
    const measure = stepNamed(ab, 'Measure the speed rows against that commit');
    expect(measure.env).toMatchObject({ ORACLE_STRICT_MODE: '1', BENCH_BASE_ROOT: 'ab-base', FAMILY: '${{ matrix.family }}' });
    expect(measure.run).toContain('--parity --speed-only --family "$FAMILY" "${extra[@]}"');
    expect(measure.run).toContain('--baseline bench/baseline-office-image.json --gaps bench/parity-gaps-office-image.json');
  });

  it('is the writer of the reference cache, saved even when the benchmark fails', () => {
    const restore = quality.steps.find((step) => step.uses?.startsWith('actions/cache/restore@'));
    const save = quality.steps.find((step) => step.uses?.startsWith('actions/cache/save@'));
    expect(String(restore?.with?.key)).toContain('${{ matrix.group }}');
    expect(restore?.with?.path).toBe('.bench-cache');
    expect(save?.with?.path).toBe('.bench-cache');
    expect(save?.if).toBe('always()');
    expect(String(save?.with?.key)).toContain('github.run_id');
    expect(String(save?.with?.key)).toContain("hashFiles('bench/corpus/manifest.json', 'bench/corpus/remote-manifest.json')");
    expect(JSON.stringify(speedJob)).not.toMatch(/actions\/cache|\.bench-cache/);
  });

  it('keeps timing on a runner of its own, away from the quality measurements', () => {
    expect(speedJob.steps.some((step) => /--quality-only/.test(step.run ?? ''))).toBe(false);
    expect(quality.steps.some((step) => /--speed-only/.test(step.run ?? ''))).toBe(false);
  });

  it('keeps the measured speed ratios as an artifact and lists what a refresh from them would change', () => {
    const upload = speedJob.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with?.name).toBe('bench-speed-results');
    expect(upload?.with?.path).toBe('bench-results/');
    expect(upload?.if).toBe('always()');
    const dryRun = stepNamed(speedJob, 'Show what refreshing the recorded speed ratios would change');
    expect(dryRun.if).toBe('always()');
    expect((dryRun as { 'continue-on-error'?: boolean })['continue-on-error']).toBe(true);
    expect(dryRun.run).toContain('bench/refresh-speed.ts bench-results');
    expect(dryRun.run).not.toContain('--write');
    expect(speedJob.steps.indexOf(dryRun)).toBeLessThan(speedJob.steps.indexOf(upload as Step));
  });
});
