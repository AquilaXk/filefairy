import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseDockerfile } from './helpers/dockerfile';

/**
 * The runtime baseline is Node.js 24 (active LTS) on Debian 13 (trixie), in the worker image, in CI and in the
 * package metadata alike (QA decision 2026-10-10, issues 682 and 679). The expectations are written out here, not
 * read from the files under test, so a file that drifts back to an older runtime fails against this baseline.
 */

const ROOT = path.resolve(__dirname, '..');
const NODE_MAJOR = 24;
const read = (...segments: string[]): string => readFileSync(path.join(ROOT, ...segments), 'utf-8');

const dockerfile = read('Dockerfile.worker');
const stages = parseDockerfile(dockerfile);
const NODE_IMAGE_PIN = /^node:24\.\d+\.\d+-trixie-slim@sha256:[0-9a-f]{64}$/;

describe('Dockerfile.worker base image', () => {
  const declared = /^ARG NODE_IMAGE=(\S+)$/m.exec(dockerfile)?.[1];

  it('pins one exact Node.js 24 trixie-slim tag together with its multi-architecture digest', () => {
    expect(declared, 'ARG NODE_IMAGE declared before the first stage').toMatch(NODE_IMAGE_PIN);
    expect(dockerfile.indexOf('ARG NODE_IMAGE=')).toBeLessThan(dockerfile.indexOf('FROM '));
  });

  it('builds every stage from that single pinned image, the qpdf job runner stage included, except the build of sharp libvips', () => {
    // Eighteen stages: builder, sevenzip, libredwg, cadkit, librawhe, ghostxps, vtracer, quantizr (builds the palette program), oxipng, pandoc, avifenc, cjpegli, ffmpeg, djvulibre, cadconvert, qpdfrunner (compiles the runner against the libc of the runtime image), ocronnx (fetches the pinned OCR models) and runner.
    // sharp's libvips is built in the upstream build container of its own release, pinned by digest, and only its library is copied
    // out (docs/policy-decisions.md, entry 84); the library needs glibc 2.28, which the runtime image has.
    const node = stages.filter((stage) => !stage.name.startsWith('sharplibvips'));
    expect(node.map((stage) => stage.name)).toEqual(['builder', 'sevenzip', 'libredwg', 'cadkit', 'librawhe', 'ghostxps', 'vtracer', 'quantizr', 'oxipng', 'pandoc', 'avifenc', 'cjpegli', 'ffmpeg', 'djvulibre', 'cadconvert', 'qpdfrunner', 'ocronnx', 'runner']);
    expect(node.map((stage) => stage.baseImage)).toEqual(Array(18).fill('${NODE_IMAGE}'));
    const libvips = stages.filter((stage) => stage.name.startsWith('sharplibvips'));
    expect(libvips.map((stage) => stage.name)).toEqual(['sharplibvips-build', 'sharplibvips']);
    expect(libvips[0].baseImage).toMatch(/^rockylinux\/rockylinux:8-ubi-init@sha256:[0-9a-f]{64}$/);
    expect(libvips[1].baseImage).toBe('scratch');
  });

  it('names no Debian 12 release or Node.js 20 base image any more', () => {
    expect(dockerfile).not.toMatch(/bookworm/i);
    expect(dockerfile).not.toMatch(/node:20/);
  });

  it('installs the libavif command-line tools that the worker finds at /usr/bin/avifenc', () => {
    const runner = stages.find((stage) => stage.name === 'runner');
    const install = runner?.instructions.find((instruction) => /apt-get install/.test(instruction.argument));
    expect(install?.argument).toMatch(/\blibavif-bin\b/);
  });
});

describe('package metadata and build targets', () => {
  const manifest = JSON.parse(read('package.json')) as { engines: { node: string }; scripts: Record<string, string> };

  it('requires Node.js 24 or newer', () => {
    expect(manifest.engines.node).toBe(`>=${NODE_MAJOR}.0.0`);
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { engines?: { node?: string } }> };
    expect(lock.packages[''].engines?.node).toBe(`>=${NODE_MAJOR}.0.0`);
    expect(read('.nvmrc').trim()).toBe(String(NODE_MAJOR));
  });

  it('bundles every worker script for Node.js 24', async () => {
    const { BUNDLE_MANIFEST } = await import('../scripts/build-bundles.mjs');
    const workerTargets = Object.entries(BUNDLE_MANIFEST).filter(([, spec]) => spec.groups.includes('worker'));
    expect(workerTargets.length).toBeGreaterThanOrEqual(6);
    expect(manifest.scripts['build:worker']).toContain('scripts/build-bundles.mjs');

    const bundlerSource = read('scripts/build-bundles.mjs');
    expect(bundlerSource).toContain(`target: 'node${NODE_MAJOR}'`);
    expect(bundlerSource).not.toMatch(/target:\s*['"]node(?!24['"])/);

    const inlineEsbuildScripts = Object.entries(manifest.scripts).filter(([, command]) => command.includes('esbuild '));
    for (const [name, command] of inlineEsbuildScripts) {
      expect(command, name).toContain(`--target=node${NODE_MAJOR}`);
      expect(command, name).not.toMatch(/--target=node(?!24)/);
    }
  });
});

describe('CI Node.js setup', () => {
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  const actionDir = path.join(ROOT, '.github', 'actions');
  const workflowFiles = readdirSync(workflowDir)
    .filter((name) => name.endsWith('.yml'))
    .sort()
    .map((name) => path.join(workflowDir, name));
  const actionFiles = readdirSync(actionDir)
    .sort()
    .map((name) => path.join(actionDir, name, 'action.yml'));

  /** Package tarball runtime-compatibility matrix jobs explicitly allowed to vary `node-version`. */
  const ALLOWED_RUNTIME_MATRIX_JOBS: Record<string, readonly string[]> = {
    'workflows/ci.yml:package-runtime-matrix': ['20', '22', '24'],
    'workflows/publish-sdk.yml:verify-node-matrix': ['20.0.0', '20', '22', '24'],
  };

  /** Every `node-version` input of an actions/setup-node step inside one job or action tree. */
  function nodeVersions(node: unknown, found: string[] = []): string[] {
    if (Array.isArray(node)) {
      node.forEach((item) => nodeVersions(item, found));
    } else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      const withInputs = record.with as Record<string, unknown> | undefined;
      if (String(record.uses ?? '').startsWith('actions/setup-node@')) found.push(String(withInputs?.['node-version']));
      Object.values(record).forEach((value) => nodeVersions(value, found));
    }
    return found;
  }

  it('sets up Node.js 24 in every app, worker, CI, and npm publish job while verifying package compatibility matrices on Node 20, 22, and 24', () => {
    const nonMatrixEntries: Array<{ where: string; version: string }> = [];
    const seenMatrixJobs = new Set<string>();

    for (const file of workflowFiles) {
      const rel = `${path.basename(path.dirname(file))}/${path.basename(file)}`;
      const parsed = parse(readFileSync(file, 'utf-8')) as {
        jobs?: Record<string, { strategy?: { matrix?: Record<string, unknown[]> }; steps?: unknown[] }>;
      };
      for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
        const key = `${rel}:${jobName}`;
        const versions = nodeVersions(job);
        const expectedMatrix = ALLOWED_RUNTIME_MATRIX_JOBS[key];
        if (expectedMatrix) {
          seenMatrixJobs.add(key);
          expect(versions, key).toEqual(['${{ matrix.node-version }}']);
          const matrixVersions = (job.strategy?.matrix?.['node-version'] ?? []).map(String);
          expect(matrixVersions, key).toEqual(expectedMatrix);
          expect(matrixVersions, key).toEqual(expect.arrayContaining(['20', '22', '24']));
        } else {
          for (const version of versions) {
            nonMatrixEntries.push({ where: key, version });
          }
        }
      }
    }

    for (const file of actionFiles) {
      const rel = `${path.basename(path.dirname(file))}/${path.basename(file)}`;
      for (const version of nodeVersions(parse(readFileSync(file, 'utf-8')))) {
        nonMatrixEntries.push({ where: rel, version });
      }
    }

    expect([...seenMatrixJobs].sort()).toEqual(Object.keys(ALLOWED_RUNTIME_MATRIX_JOBS).sort());
    expect(nonMatrixEntries.length).toBeGreaterThanOrEqual(15);
    expect(nonMatrixEntries.filter((entry) => entry.version !== String(NODE_MAJOR))).toEqual([]);
  });
});
